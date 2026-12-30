'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');

const { Database } = require('../src/backend/db');
const { createApiServer } = require('../src/backend/server');
const { createMessagingService } = require('../src/backend/services/messaging');
const { createChannelsService, migrateChannelSecrets, isEncryptedChannelSecret } = require('../src/backend/services/channels');
const { createCartRecoveryService } = require('../src/campaigns');
const { createWhatsAppEngine } = require('../src/channels/whatsapp');

function signMeta(rawBody, secret) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

async function makeServerEnv({ withWaEngine = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sec-'));
  const db = await new Database(dir, { forceSqlJs: true }).init();
  const key = Buffer.alloc(32, 7);
  const events = new EventEmitter();
  const recordedLogs = [];
  const logs = {
    info: (source, message, meta) => recordedLogs.push({ level: 'info', source, message, meta }),
    warn: (source, message, meta) => recordedLogs.push({ level: 'warn', source, message, meta }),
    error: (source, message, meta) => recordedLogs.push({ level: 'error', source, message, meta })
  };
  const messaging = createMessagingService({ db, logs, events });
  const channels = createChannelsService({ db, key, logs, events });
  const cartRecovery = createCartRecoveryService({ db, logs });
  const whatsapp = withWaEngine
    ? createWhatsAppEngine({ db, channels, messaging, cartRecovery, logs, events, bridge: null })
    : null;

  const services = {
    db,
    logs,
    events,
    messaging,
    channels,
    cartRecovery,
    whatsapp,
    auth: { authenticate: () => null, requirePermission: () => {} },
    admin: { getStoreSecret: () => null }
  };
  const config = { server: { maxBodyBytes: 1048576 } };
  const api = createApiServer({ config, db, services, logs, events });
  const addr = await api.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    db,
    key,
    channels,
    whatsapp,
    recordedLogs,
    cleanup: () => {
      api.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function waPayload(phoneNumberId, text = 'مرحبا') {
  return JSON.stringify({
    entry: [{
      changes: [{
        value: {
          metadata: { phone_number_id: phoneNumberId },
          contacts: [{ wa_id: '967770000111', profile: { name: 'سالم' } }],
          messages: [{ id: `msg-${Date.now()}`, from: '967770000111', type: 'text', text: { body: text } }]
        }
      }]
    }]
  });
}

test('webhook fail-closed: missing appSecret -> 403', async () => {
  const env = await makeServerEnv();
  try {
    env.channels.createChannel({
      name: 'No Secret WA',
      type: 'whatsapp_cloud',
      status: 'active',
      config: { phoneNumberId: '10001', accessToken: 'tok1' }
    });
    const res = await fetch(`${env.baseUrl}/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: waPayload('10001')
    });
    assert.equal(res.status, 403);
  } finally {
    env.cleanup();
  }
});

test('webhook fail-closed: appSecret set but missing signature header -> 403', async () => {
  const env = await makeServerEnv();
  try {
    env.channels.createChannel({
      name: 'Signed WA',
      type: 'whatsapp_cloud',
      status: 'active',
      config: { phoneNumberId: '10002', accessToken: 'tok2', appSecret: 'sec_2' }
    });
    const res = await fetch(`${env.baseUrl}/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: waPayload('10002')
    });
    assert.equal(res.status, 403);
  } finally {
    env.cleanup();
  }
});

test('webhook fail-closed: invalid x-hub-signature-256 -> 403', async () => {
  const env = await makeServerEnv();
  try {
    env.channels.createChannel({
      name: 'Signed WA',
      type: 'whatsapp_cloud',
      status: 'active',
      config: { phoneNumberId: '10003', accessToken: 'tok3', appSecret: 'sec_3' }
    });
    const res = await fetch(`${env.baseUrl}/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': 'sha256=deadbeef' },
      body: waPayload('10003')
    });
    assert.equal(res.status, 403);
  } finally {
    env.cleanup();
  }
});

test('webhook fail-closed: valid x-hub-signature-256 -> 200', async () => {
  const env = await makeServerEnv();
  try {
    env.channels.createChannel({
      name: 'Signed WA',
      type: 'whatsapp_cloud',
      status: 'active',
      config: { phoneNumberId: '10004', accessToken: 'tok4', appSecret: 'sec_4' }
    });
    const raw = waPayload('10004', 'إيقاف');
    const res = await fetch(`${env.baseUrl}/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': signMeta(raw, 'sec_4') },
      body: raw
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
  } finally {
    env.cleanup();
  }
});

test('webhook fail-closed edge case: waEngine=null and missing appSecret -> 403', async () => {
  const env = await makeServerEnv({ withWaEngine: false });
  try {
    env.channels.createChannel({
      name: 'No Engine WA',
      type: 'whatsapp_cloud',
      status: 'active',
      config: { phoneNumberId: '10005', accessToken: 'tok5' }
    });
    const res = await fetch(`${env.baseUrl}/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: waPayload('10005')
    });
    assert.equal(res.status, 403);
  } finally {
    env.cleanup();
  }
});

test('redactUrl: hub.verify_token=SECRET123 is redacted in logs', async () => {
  const env = await makeServerEnv();
  try {
    const res = await fetch(`${env.baseUrl}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=SECRET123&hub.challenge=ch`);
    assert.equal(res.status, 403);
    const serialized = JSON.stringify(env.recordedLogs);
    assert.ok(!serialized.includes('SECRET123'), 'SECRET123 must not appear in logs');
    assert.ok(serialized.includes('REDACTED'), 'logs should contain REDACTED placeholder');
  } finally {
    env.cleanup();
  }
});

test('redactUrl: access_token=XYZ is redacted in logs', async () => {
  const env = await makeServerEnv();
  try {
    const res = await fetch(`${env.baseUrl}/webhooks/whatsapp?access_token=XYZ&phone_number_id=000`);
    assert.equal(res.status, 403);
    const serialized = JSON.stringify(env.recordedLogs);
    assert.ok(!serialized.includes('XYZ'), 'XYZ must not appear in logs');
    assert.ok(serialized.includes('REDACTED'), 'logs should contain REDACTED placeholder');
  } finally {
    env.cleanup();
  }
});

test('redactUrl: normal URL without secrets is preserved unchanged in logs', async () => {
  const env = await makeServerEnv();
  try {
    const res = await fetch(`${env.baseUrl}/webhooks/whatsapp?phone_number_id=12345&hub.mode=subscribe`);
    assert.equal(res.status, 403);
    const warn = env.recordedLogs.find((l) => l.level === 'warn' && l.source === 'server' && l.message === 'طلب مرفوض');
    assert.ok(warn);
    assert.equal(warn.meta.path, '/webhooks/whatsapp?phone_number_id=12345&hub.mode=subscribe');
  } finally {
    env.cleanup();
  }
});

test('storage encryption coverage: DB stores enc:v1:..., getChannel decrypts, migration is idempotent', async () => {
  const env = await makeServerEnv();
  try {
    const ch = env.channels.createChannel({
      name: 'Encrypted WA',
      type: 'whatsapp_cloud',
      status: 'active',
      config: { phoneNumberId: '888', accessToken: 'TOKEN_ABC', appSecret: 'SEC_DEF', verifyToken: 'VER_GHI' }
    });
    const raw = env.db.get('SELECT config FROM channels WHERE id = ?', [ch.id]).config;
    const parsed = JSON.parse(raw);
    assert.equal(isEncryptedChannelSecret(parsed.accessToken), true);
    assert.ok(parsed.accessToken.startsWith('enc:v1:'));
    assert.ok(!raw.includes('TOKEN_ABC'));

    const decrypted = env.channels.getChannel(ch.id);
    assert.equal(decrypted.config.accessToken, 'TOKEN_ABC');
    assert.equal(decrypted.config.appSecret, 'SEC_DEF');
    assert.equal(decrypted.config.verifyToken, 'VER_GHI');

    // Re-running migration on already encrypted data does not double-encrypt
    const res = migrateChannelSecrets(env.db, env.key);
    assert.equal(res.migrated, 0);
    assert.equal(env.db.get('SELECT config FROM channels WHERE id = ?', [ch.id]).config, raw);
  } finally {
    env.cleanup();
  }
});
