'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const { createExecutionEngine } = require('../src/backend/services/execution-engine');

async function fixture(handlers = {}, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-execution-'));
  const db = await new Database(dir).init();
  const engine = createExecutionEngine({ db, handlers, lockSeconds: options.lockSeconds || 120 });
  return { db, engine, dir, close: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

function past() { return new Date(Date.now() - 1000).toISOString(); }

 test('idempotency returns one durable job', async () => {
  const f = await fixture();
  try {
    const a = f.engine.enqueue('test', { value: 1 }, { idempotencyKey: 'same-key' });
    const b = f.engine.enqueue('test', { value: 1 }, { idempotencyKey: 'same-key' });
    assert.equal(a.id, b.id);
    assert.equal(f.db.get('SELECT COUNT(*) AS n FROM execution_jobs').n, 1);
  } finally { f.close(); }
});

test('claim locks a job once', async () => {
  const f = await fixture();
  try {
    const job = f.engine.enqueue('test', {}, { runAt: past() });
    assert.ok(f.engine.claim(job.id));
    assert.equal(f.engine.claim(job.id), null);
    assert.equal(f.engine.get(job.id).status, 'processing');
  } finally { f.close(); }
});

test('retry uses exponential backoff and eventually creates a dead letter', async () => {
  const f = await fixture({ fail: async () => { throw new Error('mock failure'); } });
  try {
    const job = f.engine.enqueue('fail', {}, { runAt: past(), maxAttempts: 2 });
    f.engine.start();
    const first = await f.engine.process();
    assert.equal(first.results[0].status, 'retrying');
    const stored = f.engine.get(job.id);
    assert.ok(stored.next_run_at);
    f.db.run("UPDATE execution_jobs SET next_run_at=? WHERE id=?", [past(), job.id]);
    const second = await f.engine.process();
    assert.equal(second.results[0].status, 'failed');
    assert.equal(f.engine.deadLetters().length, 1);
  } finally { f.close(); }
});

test('uncertain result is terminal and is not auto-retried', async () => {
  const f = await fixture({ uncertain: async () => { const e = new Error('external result unknown'); e.code = 'UNCERTAIN_EXTERNAL_RESULT'; throw e; } });
  try {
    const job = f.engine.enqueue('uncertain', {}, { runAt: past() });
    f.engine.start();
    const result = await f.engine.process();
    assert.equal(result.results[0].status, 'uncertain');
    assert.equal(f.engine.due().length, 0);
    assert.equal(f.engine.deadLetters().length, 0);
    assert.equal(f.engine.retry(job.id).status, 'pending');
  } finally { f.close(); }
});

test('stale processing jobs recover and can be cancelled', async () => {
  const f = await fixture({}, { lockSeconds: 30 });
  try {
    const job = f.engine.enqueue('test', {}, { runAt: past() });
    f.engine.claim(job.id);
    f.db.run("UPDATE execution_jobs SET locked_at=? WHERE id=?", [new Date(Date.now() - 60000).toISOString(), job.id]);
    assert.equal(f.engine.recoverStale(), 1);
    assert.equal(f.engine.get(job.id).status, 'retrying');
    assert.equal(f.engine.cancel(job.id).status, 'cancelled');
  } finally { f.close(); }
});
