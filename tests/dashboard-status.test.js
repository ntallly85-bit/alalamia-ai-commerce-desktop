'use strict';

process.env.ALALAMIA_ADMIN_PASSWORD = 'dashboard-pass-123';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const WebSocket = require('ws');

const { start } = require('../src/backend');

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

function createFakeBridge() {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: { status: 'ok', laravel: '12.66.0', php: '8.4.28' } }));
    });
  });
  return server;
}

function createFakeOllama() {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const json = (data) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (req.url.startsWith('/api/tags')) return json({ models: [{ name: 'qwen2.5:1.5b' }] });
      if (req.url.startsWith('/api/chat')) return json({ message: { content: 'جاهز' } });
      return json({});
    });
  });
  return server;
}

async function startBackend(t, { dataDir, port } = {}) {
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-dash-'));
  const app = await start({ dataDir: dir, port: port || await freePort() });
  const base = `http://127.0.0.1:${app.address.port}`;
  if (!dataDir) {
    t.after(() => {
      try { app.stop(); } catch { /* already stopped */ }
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }
  return { app, base, dir };
}

async function httpJson(base, route, { method = 'GET', token, body } = {}) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, data: payload.data ?? payload };
}

async function login(base) {
  const response = await httpJson(base, '/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'dashboard-pass-123' }
  });
  assert.equal(response.status, 200);
  return response.data.token;
}

async function openDashboardWs(base, token) {
  const url = base.replace('http://', 'ws://');
  const ws = new WebSocket(`${url}/ws?token=${encodeURIComponent(token)}`);
  const events = { opened: false, hello: null, error: null, closed: null };
  ws.on('open', () => { events.opened = true; });
  ws.on('message', (raw) => {
    try {
      const parsed = JSON.parse(raw.toString());
      if (parsed.event === 'hello') events.hello = parsed.data;
    } catch { /* ignore */ }
  });
  ws.on('error', (error) => { events.error = error.message; });
  ws.on('close', (code) => { events.closed = code; });
  await new Promise((resolve) => setTimeout(resolve, 700));
  return { ws, events };
}

async function configureBridge(base, token, { baseUrl, secret = 'test-secret' }) {
  return httpJson(base, '/api/settings/connection', {
    method: 'PUT',
    token,
    body: { baseUrl, keyId: 'windows-1', secret, timeoutMs: 3000, retry: { attempts: 1 } }
  });
}

async function waitForPortFree(port, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const free = await new Promise((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(false));
      probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
    if (free) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`المنفذ ${port} ما زال مشغولًا`);
}

test('dashboard WebSocket stays connected instead of being aborted by the device socket', async (t) => {
  const { base } = await startBackend(t);
  const token = await login(base);

  const { ws, events } = await openDashboardWs(base, token);
  t.after(() => ws.close());

  assert.equal(events.opened, true, 'قناة التحديث الفوري يجب أن تفتح');
  assert.ok(events.hello?.user, 'يجب استلام رسالة hello بعد المصادقة');
  assert.equal(events.error, null, 'لا يجوز أن يفسد خادم WebSocket الثاني الاتصال');
  assert.equal(events.closed, null);
  assert.equal(ws.readyState, WebSocket.OPEN, 'الاتصال يجب أن يبقى مفتوحًا');
});

test('local server is up while the bridge is down, and each status stays separate', async (t) => {
  const { base } = await startBackend(t);
  const token = await login(base);
  const { ws, events } = await openDashboardWs(base, token);
  t.after(() => ws.close());

  const health = await httpJson(base, '/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.status, 'ok');

  const bridge = await httpJson(base, '/api/bridge/status', { token });
  assert.equal(bridge.data.configured, false);
  assert.equal(bridge.data.connected, false, 'الجسر غير مهيأ يجب ألا يظهر متصلًا');

  const diagnostics = await httpJson(base, '/api/diagnostics', { token });
  assert.equal(diagnostics.status, 200);
  assert.equal(diagnostics.data.bridge.connected, false);

  assert.equal(events.opened, true);
  assert.equal(ws.readyState, WebSocket.OPEN, 'الخادم المحلي يبقى متصلًا رغم تعطل الجسر');
});

test('Ollama can be ready while the bridge is down', async (t) => {
  const ollama = createFakeOllama();
  const ollamaPort = await listen(ollama);
  t.after(() => ollama.close());

  const { app, base } = await startBackend(t);
  const token = await login(base);
  const [seeded] = app.services.admin.listAiProviders();
  app.services.admin.saveAiProvider({
    id: seeded.id,
    name: 'Ollama محلي',
    type: 'ollama',
    baseUrl: `http://127.0.0.1:${ollamaPort}`,
    model: 'qwen2.5:1.5b',
    enabled: true,
    priority: 1
  });

  const ai = await httpJson(base, '/api/ai/status', { token });
  assert.equal(ai.data.ollama.ok, true);
  assert.equal(ai.data.model.ready, true);

  const bridge = await httpJson(base, '/api/bridge/status', { token });
  assert.equal(bridge.data.connected, false);

  const { ws, events } = await openDashboardWs(base, token);
  t.after(() => ws.close());
  assert.equal(events.opened, true);
  assert.equal(events.error, null);
});

test('a temporary bridge failure is reported alone and recovers without touching the WebSocket', async (t) => {
  const bridgeServer = createFakeBridge();
  const bridgePort = await listen(bridgeServer);
  t.after(() => bridgeServer.close());

  const { base } = await startBackend(t);
  const token = await login(base);
  const { ws, events } = await openDashboardWs(base, token);
  t.after(() => ws.close());

  await configureBridge(base, token, { baseUrl: 'http://127.0.0.1:9/bridge.php' });
  const failed = await httpJson(base, '/api/bridge/check', { method: 'POST', token });
  assert.equal(failed.data.ok, false);
  const afterFailure = await httpJson(base, '/api/bridge/status', { token });
  assert.equal(afterFailure.data.connected, false);
  assert.equal(ws.readyState, WebSocket.OPEN, 'فشل فحص الجسر لا يغيّر حالة الخادم المحلي');

  await configureBridge(base, token, { baseUrl: `http://127.0.0.1:${bridgePort}/bridge.php` });
  const recovered = await httpJson(base, '/api/bridge/check', { method: 'POST', token });
  assert.equal(recovered.data.ok, true);
  const afterRecovery = await httpJson(base, '/api/bridge/status', { token });
  assert.equal(afterRecovery.data.connected, true);
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal(events.closed, null);
});

test('the dashboard reconnects after a server restart without a page reload', async (t) => {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-dash-restart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const first = await startBackend(t, { dataDir: dir, port });
  const token = await login(first.base);
  const initial = await openDashboardWs(first.base, token);
  assert.equal(initial.events.opened, true);
  initial.ws.close();

  first.app.stop();
  await waitForPortFree(port);

  const second = await startBackend(t, { dataDir: dir, port });
  t.after(() => { try { second.app.stop(); } catch { /* already stopped */ } });

  const reconnected = await openDashboardWs(second.base, token);
  t.after(() => reconnected.ws.close());
  assert.equal(reconnected.events.opened, true, 'الرمز نفسه يجب أن يعمل بعد إعادة التشغيل');
  assert.equal(reconnected.events.error, null);
  assert.equal(reconnected.ws.readyState, WebSocket.OPEN);
});

test('unknown upgrade paths do not disturb the dashboard socket', async (t) => {
  const { base } = await startBackend(t);
  const token = await login(base);
  const url = base.replace('http://', 'ws://');

  const unknown = new WebSocket(`${url}/not-a-socket`);
  const unknownClosed = await new Promise((resolve) => {
    unknown.on('close', resolve);
    unknown.on('error', () => resolve('error'));
    setTimeout(() => resolve('timeout'), 1500);
  });
  assert.notEqual(unknownClosed, undefined);

  const { ws, events } = await openDashboardWs(base, token);
  t.after(() => ws.close());
  assert.equal(events.opened, true);
  assert.equal(events.error, null);
  assert.equal(ws.readyState, WebSocket.OPEN);
});

test('an unauthenticated socket is rejected cleanly without affecting the server', async (t) => {
  const { base } = await startBackend(t);
  const url = base.replace('http://', 'ws://');

  const ws = new WebSocket(`${url}/ws?token=invalid`);
  const code = await new Promise((resolve) => {
    ws.on('close', resolve);
    ws.on('error', () => { /* close follows */ });
    setTimeout(() => resolve('timeout'), 1500);
  });
  assert.equal(code, 1008);

  const health = await httpJson(base, '/health');
  assert.equal(health.status, 200);
});
