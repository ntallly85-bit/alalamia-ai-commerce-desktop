'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start } = require('../src/backend');

test('HTTP FCM approval and queue/schedule remain safe without independent live consent', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-http-'));
  process.env.ALALAMIA_HOST = '127.0.0.1';
  process.env.ALALAMIA_ADMIN_PASSWORD = 'IsolatedFcmTest1!';
  const app = await start({ dataDir: dir, port: 0, backgroundEnabled: false });
  t.after(() => { app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.address.port}`;
  let sends = 0;
  app.services.store.sendFcmCampaign = async () => { sends++; throw new Error('No external sends allowed'); };
  app.services.store.customerNotificationTargets = async (ids) => ({
    targets: ids.map((id) => ({ customer_id: id, token_count: 1, eligible: true, opt_out: false })),
    token_count: ids.length, eligible_customer_count: ids.length, token_status: 'registered_unverified'
  });
  async function api(route, method = 'GET', body, token) {
    const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  const login = await api('/api/auth/login', 'POST', { username: 'admin', password: 'IsolatedFcmTest1!' });
  const token = login.body.data.token;
  app.services.admin.createEmployee({ name: 'دعم', username: 'fcm-support', password: 'IsolatedSupport1!', role: 'support' });
  const support = (await api('/api/auth/login', 'POST', { username: 'fcm-support', password: 'IsolatedSupport1!' })).body.data.token;
  const plan = await api('/api/notifications/fcm/plan', 'POST', { title: 'اختبار FCM للحساب 7', body: 'اختبار آمن دون إرسال', customerIds: [7], idempotencyKey: 'http-fixture-7' }, token);
  assert.equal(plan.status, 200);
  const id = plan.body.data.id;
  const prefix = `/api/notifications/fcm/plans/${id}`;
  assert.equal((await api(prefix + '/approve', 'POST', {}, token)).status, 200);
  const confirmation = await api(prefix + '/confirmation', 'GET', undefined, token);
  assert.equal(confirmation.body.data.customerCount, 1);
  assert.deepEqual(confirmation.body.data.customerIds, [7]);
  assert.equal(confirmation.body.data.channel, 'FCM');
  assert.equal(confirmation.body.data.liveEnabled, false);
  assert.equal((await api(prefix + '/confirm-live', 'POST', { confirmLive: true, approvalFingerprint: confirmation.body.data.approvalFingerprint }, support)).status, 403);
  assert.equal((await api(prefix + '/confirm-live', 'POST', { confirmLive: false, approvalFingerprint: confirmation.body.data.approvalFingerprint }, token)).status, 400);
  const confirmed = await api(prefix + '/confirm-live', 'POST', { confirmLive: true, approvalFingerprint: confirmation.body.data.approvalFingerprint }, token);
  assert.equal(confirmed.status, 200);
  assert.ok(confirmed.body.data.liveConfirmedAt);
  assert.equal(app.services.execution.list().length, 0);
  assert.equal(app.services.scheduler.list().length, 0);
  const live = await api(prefix + '/schedule', 'POST', { mode: 'live', runAt: '2026-12-20T10:00:00Z' }, token);
  assert.equal(live.status, 400);
  const dry = await api(prefix + '/schedule', 'POST', { mode: 'dry_run', runAt: '2026-12-20T10:00:00Z' }, token);
  assert.equal(dry.status, 200);
  assert.equal(dry.body.data.task.jobType, 'notifications.fcm.simulate');
  assert.equal(dry.body.data.mode, 'dry_run');
  const queue = await api(prefix + '/queue-simulation', 'POST', {}, token);
  const repeat = await api(prefix + '/queue-simulation', 'POST', {}, token);
  assert.equal(queue.body.data.id, repeat.body.data.id);
  const preflight = await api(prefix + '/preflight', 'GET', undefined, token);
  assert.equal(preflight.body.data.onlyAccount7, true);
  assert.equal(preflight.body.data.sendAttempted, false);
  assert.equal((await api(prefix + '/schedule', 'POST', { mode: 'live', runAt: '2026-12-20T10:00:00Z' }, support)).status, 403);
  assert.equal((await api('/api/scheduler/tasks', 'POST', { name: 'unauthorized live job', jobType: 'notifications.fcm.send', payload: { planId: id }, runAt: '2026-12-20T10:00:00Z' }, support)).status, 403);
  assert.equal(sends, 0);
  assert.equal(app.background.isRunning(), false);
});
