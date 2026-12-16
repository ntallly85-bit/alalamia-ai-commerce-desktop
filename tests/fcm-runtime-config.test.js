'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const { loadConfig } = require('../src/backend/config');
const security = require('../src/backend/security');
const { auditRuntime } = require('../scripts/audit-fcm-runtime');

function temp(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-config-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
function writeConfig(dir, fcm) { fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ notifications: { fcm } })); }

test('fresh Desktop defaults are mock with live disabled', (t) => {
  const dir = temp(t);
  const c = loadConfig({ dataDir: dir });
  assert.equal(c.notifications.fcm.mode, 'mock');
  assert.equal(c.notifications.fcm.allowLive, false);
});
for (const [name, fcm, expected] of [
  ['mode alone', { mode: 'live' }, false],
  ['allowLive alone', { allowLive: true }, false],
  ['string allowLive', { mode: 'live', allowLive: 'true' }, false],
  ['explicit local live', { mode: 'live', allowLive: true }, true],
  ['dry run', { mode: 'dry_run', allowLive: true }, false],
  ['unknown mode', { mode: 'INVALID', allowLive: true }, false]
]) {
  test(`FCM runtime configuration: ${name}`, (t) => {
    const dir = temp(t);
    writeConfig(dir, fcm);
    const before = fs.readFileSync(path.join(dir, 'config.json'));
    assert.equal(loadConfig({ dataDir: dir }).notifications.fcm.allowLive, expected);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'config.json')), before);
  });
}

test('invalid local config fails closed; unsafe defaults cannot authorize live', (t) => {
  const dir = temp(t);
  const unsafeDefaults = path.join(dir, 'defaults.json');
  fs.writeFileSync(unsafeDefaults, JSON.stringify({ notifications: { fcm: { mode: 'live', allowLive: true } } }));
  writeConfig(dir, {});
  assert.equal(loadConfig({ dataDir: dir, defaultsPath: unsafeDefaults }).notifications.fcm.allowLive, false);
  fs.writeFileSync(path.join(dir, 'config.json'), '{invalid');
  assert.equal(loadConfig({ dataDir: dir, defaultsPath: unsafeDefaults }).notifications.fcm.mode, 'mock');
});

test('read-only runtime audit refuses absent actual files and never creates a data directory', async (t) => {
  const dir = path.join(temp(t), 'absent');
  const report = await auditRuntime({ dataDir: dir });
  assert.equal(report.sendAttempted, false);
  assert.equal(report.readyForLiveTest, false);
  assert.equal(fs.existsSync(dir), false);
});

test('runtime audit uses only read actions, preserves files and never outputs secrets/tokens', async (t) => {
  const dir = temp(t);
  writeConfig(dir, { mode: 'live', allowLive: true });
  const db = await new Database(dir).init();
  const key = Buffer.alloc(32, 17);
  fs.writeFileSync(path.join(dir, '.machine.key'), key);
  const secret = 'isolated-fixture-secret-never-output';
  db.setSetting('store.secret', security.encryptSecret(secret, key), true);
  db.close();
  const files = ['config.json', 'alalamia.db', '.machine.key'];
  const before = files.map((file) => fs.readFileSync(path.join(dir, file)));
  const actions = [];
  const report = await auditRuntime({ dataDir: dir, bridgeFactory: () => ({ request: async (action, payload) => {
    actions.push(action);
    if (action === 'health') return { data: { status: 'ok' } };
    if (action === 'capabilities') return { data: { actions: ['notifications.fcm.send'], key_scopes: ['notifications.fcm.send'] } };
    assert.deepEqual(payload.customer_ids, [7]);
    return { data: { targets: [{ customer_id: 7, token_count: 1, eligible: true, opt_out: false, token: 'fixture-token-never-output' }], token_status: 'active' } };
  } }) });
  assert.deepEqual(actions, ['health', 'capabilities', 'crm.customers.notification_targets']);
  assert.equal(report.readinessChecksPassed, true);
  assert.equal(report.readyForLiveTest, false);
  assert.equal(report.sendAttempted, false);
  assert.equal(JSON.stringify(report).includes(secret), false);
  assert.equal(JSON.stringify(report).includes('fixture-token-never-output'), false);
  files.forEach((file, index) => assert.deepEqual(fs.readFileSync(path.join(dir, file)), before[index]));
});
