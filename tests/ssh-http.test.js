'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Server } = require('ssh2');
const { start } = require('../src/backend');

const PASSWORD = 'HttpSecret1!';
let app;
let base;
let token;
let sshServer;
let sshPort;

function hostKey() {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
  return privateKey;
}

function startSshServer() {
  const server = new Server({ hostKeys: [hostKey()] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => (ctx.method === 'password' && ctx.username === 'deploy' && ctx.password === PASSWORD ? ctx.accept() : ctx.reject(['password'])));
    client.on('ready', () => client.on('session', (accept) => {
      const session = accept();
      session.on('exec', (accept, _reject, info) => {
        const stream = accept();
        const output = { whoami: 'deploy\n', uptime: ' 10:00:00 up 5 days\n', 'uname -a': 'Linux store 6.1 x86_64\n', 'df -h': '/dev/sda1 50G 20G 30G 40% /\n', 'free -m': 'Mem: 4000 1000 3000\n' }[info.command];
        if (output === undefined) { stream.exit(127); stream.end('not found\n'); return; }
        stream.exit(0);
        stream.end(output);
      });
    }));
  });
  server.on('clientError', () => {});
  server.on('error', () => {});
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

async function call(route, { method = 'GET', body } = {}) {
  const response = await fetch(base + route, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, json: payload };
}

test.before(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-ssh-http-'));
  process.env.ALALAMIA_ADMIN_PASSWORD = 'SshHttpPass1!';
  app = await start({ dataDir, port: 0, backgroundEnabled: false });
  base = `http://127.0.0.1:${app.address.port}`;
  const login = await call('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'SshHttpPass1!' } });
  token = login.json.data.token;
  ({ server: sshServer, port: sshPort } = await startSshServer());
});

test.after(async () => {
  app?.stop();
  await new Promise((resolve) => sshServer?.close(() => resolve()));
});

test('ssh http: connection lifecycle never leaks secrets and requires trust before running', async () => {
  const empty = await call('/api/ai/environments');
  const sshData = empty.json.data.items.find((item) => item.id === 'ssh');
  assert.equal(sshData.available, false);

  const created = await call('/api/ssh/connections', {
    method: 'POST',
    body: { name: 'خادم المتجر', host: '127.0.0.1', port: sshPort, username: 'deploy', authType: 'password', secret: PASSWORD }
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const connection = created.json.data;
  assert.equal(connection.hasSecret, true);
  assert.equal(JSON.stringify(created.json).includes(PASSWORD), false);

  const listed = await call('/api/ssh/connections');
  assert.equal(listed.json.data.items.length, 1);
  assert.equal(JSON.stringify(listed.json).includes(PASSWORD), false);

  const untrustedRun = await call(`/api/ssh/connections/${connection.id}/exec`, { method: 'POST', body: { command: 'uptime' } });
  assert.equal(untrustedRun.status, 409);
  assert.match(untrustedRun.json.error.message, /بصمة/);

  const tested = await call(`/api/ssh/connections/${connection.id}/test`, { method: 'POST' });
  assert.equal(tested.json.data.ok, true, JSON.stringify(tested.json));
  const fingerprint = tested.json.data.fingerprint;
  assert.match(fingerprint, /^SHA256:/);
  assert.equal(tested.json.data.connection.fingerprintTrusted, false);

  const trusted = await call(`/api/ssh/connections/${connection.id}/trust`, { method: 'POST', body: { fingerprint } });
  assert.equal(trusted.json.data.fingerprintTrusted, true);

  const executed = await call(`/api/ssh/connections/${connection.id}/exec`, { method: 'POST', body: { command: 'uptime' } });
  assert.equal(executed.json.data.ok, true);
  assert.match(executed.json.data.stdout, /up 5 days/);

  const runs = await call(`/api/ssh/connections/${connection.id}/runs`);
  assert.equal(runs.json.data.items[0].command, 'uptime');

  const envAfter = await call('/api/ai/environments');
  const sshAfter = envAfter.json.data.items.find((item) => item.id === 'ssh');
  assert.equal(sshAfter.available, true);
  assert.equal(sshAfter.connected, true);

  const removed = await call(`/api/ssh/connections/${connection.id}`, { method: 'DELETE' });
  assert.equal(removed.json.data.ok, true);
});

test('ssh http: assistant plans a real diagnosis instead of claiming an unavailable feature', async () => {
  const created = await call('/api/ssh/connections', {
    method: 'POST',
    body: { name: 'prod', host: '127.0.0.1', port: sshPort, username: 'deploy', authType: 'password', secret: PASSWORD }
  });
  const id = created.json.data.id;

  const noConnectionYet = await call('/api/ai/chat', { method: 'POST', body: { text: 'افحص خادم المتجر عبر SSH', execute: false } });
  assert.equal(noConnectionYet.status, 200);
  const text = JSON.stringify(noConnectionYet.json);
  assert.match(text, /ssh|SSH/);
  assert.equal(/غير متاح في هذا الإصدار/.test(text), false, 'SSH is no longer hardcoded as unsupported');

  const plan = await call('/api/ai/chat/route', { method: 'POST', body: { capability: 'ssh.exec', params: { connectionId: id, command: 'uptime' }, execute: false } });
  assert.equal(plan.json.data.approval, true);
  assert.equal(plan.json.data.capability, 'ssh.exec');

  const diagnosis = await call('/api/ai/chat/route', { method: 'POST', body: { capability: 'ssh.diagnose', params: { connectionId: id }, execute: false } });
  assert.equal(diagnosis.json.data.approval, false);
  assert.equal(diagnosis.json.data.executor, 'ssh');
});

test('ssh http: an explicit command becomes an approval-gated plan, never an immediate run', async () => {
  const created = await call('/api/ssh/connections', {
    method: 'POST',
    body: { name: 'approval', host: '127.0.0.1', port: sshPort, username: 'deploy', authType: 'password', secret: PASSWORD }
  });
  const id = created.json.data.id;
  const runsBefore = (await call(`/api/ssh/connections/${id}/runs`)).json.data.items.length;

  const response = await call('/api/ai/chat', { method: 'POST', body: { text: 'نفذ uptime على خادم approval عبر SSH', execute: true } });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  const text = JSON.stringify(response.json.data);
  assert.match(text, /ssh\.exec/);
  assert.match(text, /موافق/, 'assistant must ask for approval');
  const runsAfter = (await call(`/api/ssh/connections/${id}/runs`)).json.data.items.length;
  assert.equal(runsAfter, runsBefore, 'no command runs before the admin approves the plan');
});
