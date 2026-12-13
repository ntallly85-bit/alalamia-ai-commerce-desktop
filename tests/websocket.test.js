'use strict';

const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('events');
const WebSocket = require('ws');
const { createApiServer } = require('../src/backend/server');

test('dashboard WebSocket uses the HTTP server and authenticates the employee token', async () => {
  const events = new EventEmitter();
  const warnings = [];
  const services = {
    auth: { authenticate: (token) => { if (token !== 'valid-token') throw new Error('جلسة غير صالحة'); return { id: 1, name: 'مدير الاختبار' }; } },
    admin: { getStoreSecret: () => null },
    deviceAuth: { authenticateSession: () => { throw new Error('not used'); } },
    pushTokens: {}, sync: {}, androidData: {}, androidMessages: {}, devices: {},
    bridgeStatus: () => ({}), messaging: {}, store: {}, tasks: {}, channels: {}, backup: {},
    bridge: {}, commandCenter: {}, automation: {}, diagnostics: () => ({})
  };
  const api = createApiServer({
    config: { server: { maxBodyBytes: 1024 * 1024 } },
    services,
    logs: { warn: (...args) => warnings.push(args), error: () => {} },
    events,
    db: {}
  });
  const address = await api.listen(0, '127.0.0.1');
  const url = `ws://127.0.0.1:${address.port}/ws?token=valid-token`;
  const client = new WebSocket(url);
  const hello = await new Promise((resolve, reject) => {
    client.once('message', (message) => resolve(JSON.parse(message.toString())));
    client.once('error', reject);
  });
  assert.equal(hello.event, 'hello');
  client.close();

  const rejected = new WebSocket(`ws://127.0.0.1:${address.port}/ws?token=bad-token`);
  const closeCode = await new Promise((resolve, reject) => {
    rejected.once('close', (code) => resolve(code));
    rejected.once('error', reject);
  });
  assert.equal(closeCode, 1008);
  assert.ok(warnings.length >= 1);
  api.close();
});
