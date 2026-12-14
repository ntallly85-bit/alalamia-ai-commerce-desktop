'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const { Database } = require('../src/backend/db');
const security = require('../src/backend/security');
const { createChannelsService } = require('../src/backend/services/channels');
const { createAuthService } = require('../src/backend/services/auth');
const { createRateLimiter } = require('../src/backend/rate-limit');
const { createApiServer } = require('../src/backend/server');

const logs = { debug() {}, info() {}, warn() {}, error() {} };

async function setupDb(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = await new Database(dir).init();
  return { dir, db };
}

test('default server binding is localhost and UDP discovery is opt-in', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'default.json'), 'utf8'));
  assert.equal(config.server.host, '127.0.0.1');
  assert.equal(config.server.discoveryEnabled, false);
});

test('channel secrets are encrypted at rest and masked in public responses', async () => {
  const { db } = await setupDb('alalamia-p0-channels-');
  const key = Buffer.alloc(32, 5);
  const svc = createChannelsService({ db, key, logs, events: { emit() {} } });

  const created = svc.createChannel({
    name: 'WhatsApp',
    type: 'whatsapp_cloud',
    config: {
      phoneNumberId: '123456',
      accessToken: 'token-value-123',
      appSecret: 'app-secret-456',
      verifyToken: 'verify-token-789'
    }
  });

  assert.equal(created.config.accessToken, undefined);
  assert.equal(created.config.appSecret, undefined);
  assert.equal(created.config.verifyToken, undefined);
  assert.equal(created.config.hasAccessToken, true);
  assert.equal(created.config.hasAppSecret, true);
  assert.equal(created.config.hasVerifyToken, true);

  const raw = db.get('SELECT config FROM channels WHERE id = ?', [created.id]).config;
  assert.doesNotMatch(raw, /token-value-123|app-secret-456|verify-token-789/);
  assert.match(raw, /v1:/);

  const internal = svc.getChannel(created.id);
  assert.equal(internal.config.accessToken, 'token-value-123');
  assert.equal(internal.config.appSecret, 'app-secret-456');
  assert.equal(internal.config.verifyToken, 'verify-token-789');

  const updated = svc.updateChannel(created.id, {
    name: 'WhatsApp Updated',
    config: { phoneNumberId: '123456', accessToken: '', appSecret: '', verifyToken: '' }
  });
  assert.equal(updated.config.hasAccessToken, true);
  assert.equal(svc.getChannel(created.id).config.accessToken, 'token-value-123');

  const listed = svc.listChannels().find((item) => item.id === created.id);
  assert.equal(listed.config.accessToken, undefined);
  assert.equal(listed.config.hasAccessToken, true);
  db.close();
});

test('legacy plaintext channel secrets are migrated on service start', async () => {
  const { db } = await setupDb('alalamia-p0-legacy-');
  db.run(
    'INSERT INTO channels (name, type, status, config, created_at) VALUES (?,?,?,?,?)',
    ['Legacy', 'whatsapp_cloud', 'active', JSON.stringify({ phoneNumberId: 'legacy-1', accessToken: 'legacy-token' }), new Date().toISOString()]
  );
  const key = Buffer.alloc(32, 6);
  const svc = createChannelsService({ db, key, logs, events: { emit() {} } });
  const raw = db.get('SELECT config FROM channels WHERE id = 1').config;
  assert.doesNotMatch(raw, /legacy-token/);
  assert.match(raw, /v1:/);
  assert.equal(svc.getChannel(1).config.accessToken, 'legacy-token');
  db.close();
});

test('rate limiter blocks excess attempts and resets on success', () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 2, blockMs: 60_000 });
  limiter.consume('user');
  limiter.consume('user');
  assert.throws(() => limiter.consume('user'), /عدد المحاولات كبير/);
  limiter.reset('user');
  assert.doesNotThrow(() => limiter.consume('user'));
});

test('initial admin password file is removed after first successful login', async () => {
  const { dir, db } = await setupDb('alalamia-p0-password-');
  const passwordFile = path.join(dir, 'INITIAL_ADMIN_PASSWORD.txt');
  assert.equal(fs.existsSync(passwordFile), true);
  db.run('UPDATE employees SET password_hash = ? WHERE username = ?', [security.hashPassword('AdminPass1!'), 'admin']);
  const auth = createAuthService({
    db,
    config: { server: { sessionHours: 12 } },
    logs,
    events: { emit() {} },
    dataDir: dir
  });
  auth.login('admin', 'AdminPass1!');
  assert.equal(fs.existsSync(passwordFile), false);
  db.close();
});

test('HTTP responses include security headers', async () => {
  const events = new EventEmitter();
  const api = createApiServer({
    config: { server: { maxBodyBytes: 1024 * 1024, discoveryEnabled: false } },
    services: {
      auth: {}, admin: { getStoreSecret: () => null }, deviceAuth: {}, pushTokens: {}, sync: {},
      androidData: {}, androidMessages: {}, devices: {}, messaging: {}, store: {}, tasks: {},
      channels: {}, backup: {}, bridge: {}, commandCenter: {}, automation: {},
      bridgeStatus: () => ({}), diagnostics: () => ({})
    },
    logs,
    events,
    db: {}
  });
  const address = await api.listen(0, '127.0.0.1');
  const response = await fetch(`http://127.0.0.1:${address.port}/`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  api.close();
});

test('WhatsApp webhook fails closed when appSecret is not configured', async () => {
  const { db } = await setupDb('alalamia-p0-webhook-');
  const channels = createChannelsService({ db, key: Buffer.alloc(32, 7), logs, events: { emit() {} } });
  channels.createChannel({ name: 'WA', type: 'whatsapp_cloud', config: { phoneNumberId: 'wa-1' } });
  const events = new EventEmitter();
  const api = createApiServer({
    config: { server: { maxBodyBytes: 1024 * 1024, discoveryEnabled: false } },
    services: {
      auth: {}, admin: { getStoreSecret: () => null }, deviceAuth: {}, pushTokens: {}, sync: {},
      androidData: {}, androidMessages: {}, devices: {}, messaging: {}, store: {}, tasks: {},
      channels, backup: {}, bridge: {}, commandCenter: {}, automation: {},
      channelManager: { handleInbound: async () => ({}) },
      bridgeStatus: () => ({}), diagnostics: () => ({})
    },
    logs,
    events,
    db
  });
  const address = await api.listen(0, '127.0.0.1');
  const response = await fetch(`http://127.0.0.1:${address.port}/webhooks/whatsapp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: 'wa-1' }, messages: [] } }] }] })
  });
  assert.equal(response.status, 503);
  const payload = await response.json();
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, 'BRIDGE_NOT_CONFIGURED');
  api.close();
  db.close();
});
