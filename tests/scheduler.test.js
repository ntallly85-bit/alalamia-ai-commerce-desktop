'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const { createExecutionEngine } = require('../src/backend/services/execution-engine');
const { createScheduler } = require('../src/backend/services/scheduler');

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-scheduler-'));
  const db = await new Database(dir).init();
  let current = new Date('2026-01-15T10:00:00.000Z');
  const clock = () => new Date(current);
  const calls = [];
  const execution = createExecutionEngine({ db, handlers: { mock: async (payload) => { calls.push(payload); return { ok: true }; } } });
  const scheduler = createScheduler({ db, execution, clock, workerId: 'worker-a' });
  return { db, execution, scheduler, calls, clock, advance: (ms) => { current = new Date(current.getTime() + ms); }, close: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('schedules a fixed-time task and creates one central Job', async () => {
  const f = await fixture();
  try {
    const task = f.scheduler.save({ name: 'fixed', jobType: 'mock', payload: { source: 'fixed' }, scheduleKind: 'once', runAt: '2026-01-15T09:00:00.000Z' });
    f.execution.start(); f.scheduler.start();
    const tick = f.scheduler.tick();
    assert.equal(tick.results[0].status, 'queued');
    assert.equal(f.db.get('SELECT COUNT(*) AS n FROM execution_jobs').n, 1);
    await f.execution.process();
    assert.equal(f.calls.length, 1);
    assert.equal(f.scheduler.get(task.id).status, 'completed');
  } finally { f.close(); }
});

test('recurring task advances and remains durable after restart', async () => {
  const f = await fixture();
  try {
    const task = f.scheduler.save({ name: 'hourly', jobType: 'mock', payload: {}, scheduleKind: 'interval', intervalMinutes: 60 });
    f.execution.start(); f.scheduler.start();
    f.scheduler.runNow(task.id);
    assert.equal(f.scheduler.tick().processed, 1);
    const after = f.scheduler.get(task.id);
    assert.equal(after.status, 'active');
    assert.ok(after.nextRunAt);
    f.scheduler.stop();
    const restarted = createScheduler({ db: f.db, execution: f.execution, clock: f.clock, workerId: 'worker-b' });
    restarted.start();
    assert.equal(restarted.status().running, true);
    assert.equal(restarted.get(task.id).nextRunAt, after.nextRunAt);
    restarted.stop();
  } finally { f.close(); }
});

test('two scheduler workers cannot enqueue the same due task twice', async () => {
  const f = await fixture();
  try {
    const task = f.scheduler.save({ name: 'once', jobType: 'mock', scheduleKind: 'once', runAt: '2026-01-15T09:00:00.000Z' });
    const other = createScheduler({ db: f.db, execution: f.execution, clock: f.clock, workerId: 'worker-b' });
    f.execution.start(); f.scheduler.start(); other.start();
    f.scheduler.tick(); other.tick();
    assert.equal(f.db.get('SELECT COUNT(*) AS n FROM execution_jobs').n, 1);
    assert.equal(f.scheduler.get(task.id).status, 'completed');
    other.stop();
  } finally { f.close(); }
});

test('pause, resume, update, run now and cancel are durable', async () => {
  const f = await fixture();
  try {
    const task = f.scheduler.save({ name: 'managed', jobType: 'mock', scheduleKind: 'daily', timeOfDay: '12:00', timezone: 'Asia/Riyadh' });
    assert.equal(f.scheduler.pause(task.id).status, 'paused');
    assert.equal(f.scheduler.resume(task.id).status, 'active');
    const updated = f.scheduler.save({ id: task.id, name: 'updated', jobType: 'mock', scheduleKind: 'daily', timeOfDay: '13:00', timezone: 'Asia/Riyadh' });
    assert.equal(updated.name, 'updated');
    assert.equal(updated.timezone, 'Asia/Riyadh');
    assert.ok(f.scheduler.runNow(task.id).nextRunAt);
    assert.equal(f.scheduler.cancel(task.id).status, 'cancelled');
  } finally { f.close(); }
});

test('approval-required task never enters Queue before approval', async () => {
  const f = await fixture();
  try {
    const task = f.scheduler.save({ name: 'campaign', jobType: 'mock', scheduleKind: 'once', runAt: '2026-01-15T09:00:00.000Z', approvalRequired: true });
    f.execution.start(); f.scheduler.start();
    const blocked = f.scheduler.tick();
    assert.equal(blocked.processed, 0);
    assert.equal(f.scheduler.get(task.id).status, 'awaiting_approval');
    assert.equal(f.db.get('SELECT COUNT(*) AS n FROM execution_jobs').n, 0);
    f.scheduler.approve(task.id);
    f.scheduler.runNow(task.id);
    assert.equal(f.scheduler.tick().results[0].status, 'queued');
  } finally { f.close(); }
});

test('IANA timezone converts local daily time and handles DST gap/repeated hour', async () => {
  const f = await fixture();
  try {
    const riyadh = f.scheduler.save({ name: 'riyadh', jobType: 'mock', scheduleKind: 'daily', timeOfDay: '14:00', timezone: 'Asia/Riyadh' });
    assert.equal(new Date(riyadh.nextRunAt).getUTCHours(), 11);
    const dst = createScheduler({ db: f.db, execution: f.execution, clock: () => new Date('2026-03-07T12:00:00.000Z'), workerId: 'dst-worker' });
    const gap = dst.save({ name: 'dst-gap', jobType: 'mock', scheduleKind: 'daily', timeOfDay: '02:30', timezone: 'America/New_York' });
    assert.equal(gap.nextRunAt, '2026-03-08T07:00:00.000Z');
    const repeated = createScheduler({ db: f.db, execution: f.execution, clock: () => new Date('2026-10-31T12:00:00.000Z'), workerId: 'repeat-worker' });
    const fall = repeated.save({ name: 'dst-repeat', jobType: 'daily', scheduleKind: 'daily', timeOfDay: '01:30', timezone: 'America/New_York' });
    assert.equal(fall.nextRunAt, '2026-11-01T05:30:00.000Z');
  } finally { f.close(); }
});
