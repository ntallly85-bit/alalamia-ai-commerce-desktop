'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { start } = require('../src/backend');
const { createTermuxWorker, verifyCommand, backendUrl, readStatus } = require('../scripts/termux-worker');
const run = promisify(execFile);

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-termux-contract-'));
  process.env.ALALAMIA_HOST = '127.0.0.1';
  process.env.ALALAMIA_ADMIN_PASSWORD = 'TermuxRouterTest1!';
  const app = await start({ dataDir: path.join(dir, 'db'), port: 0, backgroundEnabled: false });
  t.after(() => { app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.address.port}`;
  const uuid = 'termux-test-001';
  const device = app.services.devices.register({ deviceUuid: uuid, deviceName: 'Termux contract worker', appVersion: 'termux-worker/1.0', platform: 'android' }).device;
  const approval = app.services.devices.approve(device.id, { id: 1 });
  const paired = app.services.devices.pair(uuid, approval.pairingCode);
  const stateFile = path.join(dir, 'worker', 'state.json');
  const options = { baseUrl: base, deviceUuid: uuid, credential: paired.credential, stateFile };
  const worker = createTermuxWorker(options);
  await worker.connect();
  return { ...app, dir, base, uuid, stateFile, options, worker, device, credential: paired.credential };
}

test('router/real process: chat -> signed queue -> standalone worker -> verified result -> correlated Terminal', async (t) => {
  const app = await setup(t);
  const response = await app.services.adminDialogue.send({ text: 'افحص حالة عامل Termux', employeeId: 1, sessionId: 'worker-chat' });
  assert.equal(response.status, 'queued');
  assert.equal(app.services.executionRouter.route({ capability: 'worker.termux.status', params: {} }).executor, 'termux');
  const child = await run(process.execPath, [path.join(__dirname, '../scripts/termux-worker.js'), '--once'], { env: { ...process.env, ALALAMIA_BACKEND_URL: app.base, ALALAMIA_DEVICE_UUID: app.uuid, ALALAMIA_DEVICE_CREDENTIAL: app.credential, ALALAMIA_WORKER_STATE: app.stateFile } });
  assert.equal(JSON.parse(child.stdout).processed, 1);
  assert.equal(child.stdout.includes(app.credential), false);
  const command = app.services.commandCenter.get(response.id);
  assert.equal(command.state, 'completed_verified');
  assert.equal(command.result.data.data.worker, 'termux');
  assert.equal(command.result.data.data.platform, process.platform);
  assert.equal(command.result.data.data.runtime, process.version);
  const logs = app.services.logs.chat(1, 'worker-chat').items;
  assert.ok(logs.some((row) => row.meta?.output?.data?.runtime === process.version));
  assert.equal(app.services.logs.chat(1, 'other-chat').items.length, 0);
  if (process.platform !== 'win32') assert.equal(fs.statSync(app.stateFile).mode & 0o077, 0);
  assert.equal(app.services.execution.list().length, 0, 'worker must not create a second execution engine');
});

test('router: Termux and Android have distinct compatible executors and unknown capabilities are rejected', async (t) => {
  const app = await setup(t);
  assert.throws(() => app.services.executionRouter.route({ capability: 'device.send_sms', params: { to: '0501234567', text: 'test' }, deviceId: app.device.id }), /نوع منفذ/);
  assert.throws(() => app.services.executionRouter.route({ capability: 'ssh.unknown', params: {} }), /غير مسجلة/);
  assert.equal(app.services.capabilities.list().find((item) => item.id === 'ssh.exec').approval, true, 'SSH commands require approval');
  assert.equal(app.services.capabilities.list().find((item) => item.id === 'ssh.diagnose').approval, false);
  const items = app.services.capabilities.list();
  assert.equal(new Set(items.map((item) => item.id)).size, items.length);
  const phone = app.services.devices.register({ deviceUuid: 'android-phone-001', deviceName: 'Android test agent', appVersion: '0.1.0' }).device;
  app.services.devices.approve(phone.id, { id: 1 });
  app.services.capabilities.rotateCommandKey(phone.id);
  assert.equal(app.services.executionRouter.route({ capability: 'device.status', params: {}, deviceId: phone.id }).executor, 'android');
  assert.throws(() => app.services.executionRouter.route({ capability: 'worker.termux.status', params: {}, deviceId: phone.id }), /نوع منفذ/);
  assert.equal(app.services.executionRouter.route({ capability: 'store.orders.today', params: { days: 1 } }).executor, 'desktop');
});

test('worker: signatures, device, parameter hash, expiry and allowlist are checked before execution', async (t) => {
  const app = await setup(t);
  await app.services.executionRouter.submit({ capability: 'worker.termux.status', params: {}, deviceId: app.device.id, employeeId: 1 });
  const envelope = app.services.capabilities.pullForDevice(app.device.id).items[0];
  const state = JSON.parse(fs.readFileSync(app.stateFile));
  assert.ok(verifyCommand(envelope, app.device.id, state.commandSecret));
  assert.throws(() => verifyCommand({ ...envelope, signature: '0'.repeat(64) }, app.device.id, state.commandSecret), /signature/);
  assert.throws(() => verifyCommand({ ...envelope, params: { command: 'shell' } }, app.device.id, state.commandSecret), /hash/);
  assert.throws(() => verifyCommand({ ...envelope, expiresAt: '2000-01-01T00:00:00Z' }, app.device.id, state.commandSecret), /expiry/);
  assert.throws(() => verifyCommand(envelope, app.device.id + 1, state.commandSecret), /device/);
  assert.throws(() => verifyCommand({ ...envelope, capability: 'device.send_sms' }, app.device.id, state.commandSecret), /allowlisted/);
  assert.throws(() => backendUrl('http://example.com'), /HTTPS/);
  assert.throws(() => backendUrl('https://user:pass@example.com'), /credentials/);
});

test('worker: uncertain result submission survives restart and is reconciled without replaying execution', async (t) => {
  const app = await setup(t);
  let executions = 0;
  let loseFirstResult = true;
  const worker = createTermuxWorker({ ...app.options, execute: () => { executions += 1; return readStatus(); }, fetchImpl: async (url, options) => {
    const response = await fetch(url, options);
    if (url.endsWith('/result') && loseFirstResult) { loseFirstResult = false; throw Error('Lost response after accepted POST'); }
    return response;
  } });
  const command = await app.services.executionRouter.submit({ capability: 'worker.termux.status', params: {}, deviceId: app.device.id, employeeId: 1 });
  await assert.rejects(() => worker.runOnce(), /Lost response/);
  assert.equal(executions, 1);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(app.stateFile)).outbox).length, 1);
  const restarted = createTermuxWorker({ ...app.options, execute: () => { executions += 1; return readStatus(); } });
  await restarted.runOnce();
  assert.equal(executions, 1);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(app.stateFile)).outbox).length, 0);
  assert.equal(app.services.commandCenter.get(command.id).state, 'completed_verified');
});

test('scheduler: native task runs through the one queue, emits real contextual output and fails honestly', async (t) => {
  const app = await setup(t);
  app.services.store.listOrders = async () => ({ orders: [{ id: 91 }], source: 'scheduled-contract-fixture' });
  const task = app.services.scheduler.save({ name: 'scheduled read', jobType: 'admin.command', payload: { text: 'اعرض طلبات اليوم', employeeId: 1, sessionId: 'scheduler-chat' }, scheduleKind: 'once', runAt: new Date(Date.now() - 1000).toISOString() }, 1);
  app.services.scheduler.start();
  app.services.execution.start();
  app.services.scheduler.tick();
  const processed = await app.services.execution.process();
  assert.equal(processed.results[0].status, 'succeeded');
  assert.equal(app.services.scheduler.get(task.id).runCount, 1);
  assert.ok(app.services.logs.chat(1, 'scheduler-chat').items.some((row) => row.meta?.output?.orders?.[0]?.id === 91));
  app.services.store.listOrders = async () => { throw Error('Fixture read unavailable'); };
  app.services.execution.enqueue('admin.command', { text: 'اعرض طلبات اليوم', employeeId: 1, sessionId: 'scheduler-chat' });
  assert.equal((await app.services.execution.process()).results[0].status, 'failed');
});

test('worker: interrupted journal is not re-executed and expired results cannot complete a command', async (t) => {
  const app = await setup(t);
  const command = await app.services.executionRouter.submit({ capability: 'worker.termux.status', params: {}, deviceId: app.device.id, employeeId: 1 });
  const envelope = app.services.capabilities.pullForDevice(app.device.id).items[0];
  const state = JSON.parse(fs.readFileSync(app.stateFile));
  state.journal[envelope.id] = { fingerprint: verifyCommand(envelope, app.device.id, state.commandSecret), nonce: envelope.nonce, status: 'processing' };
  fs.writeFileSync(app.stateFile, JSON.stringify(state), { mode: 0o600 });
  let executions = 0;
  const restarted = createTermuxWorker({ ...app.options, execute: () => { executions += 1; return readStatus(); } });
  await restarted.runOnce();
  assert.equal(executions, 0);
  assert.equal(app.services.commandCenter.get(command.id).status, 'failed');
  const expired = await app.services.executionRouter.submit({ capability: 'worker.termux.status', params: {}, deviceId: app.device.id, employeeId: 1 });
  const id = expired.result.commandId;
  app.db.run('UPDATE android_commands SET expires_at=? WHERE id=?', ['2000-01-01T00:00:00Z', id]);
  const late = app.services.capabilities.reportResult(app.device.id, id, { status: 'succeeded', result: readStatus() });
  assert.equal(late.status, 'expired');
  assert.equal(app.services.commandCenter.get(expired.id).status, 'failed');
});
