'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { start } = require('../src/backend');
const { createAiSettingsService } = require('../src/backend/services/ai-settings');
const { orderProviders } = require('../src/ai-engine/providers');

let app;
let base;
let token;
let ollama;
let ollamaPort;
let ollamaCalls;

function mockOllama() {
  return http.createServer((req, res) => {
    ollamaCalls.push(req.url);
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [
        { name: 'qwen2.5:1.5b', size: 986000000, modified_at: '2026-01-02T10:00:00Z', details: { family: 'qwen2', parameter_size: '1.5B', quantization_level: 'Q4_K_M' } },
        { name: 'llama3.1:8b', size: 4900000000, modified_at: '2026-01-03T10:00:00Z', details: { family: 'llama' } }
      ] }));
      return;
    }
    if (req.url === '/api/chat') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        const hasTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          message: hasTools
            ? { role: 'assistant', content: '', tool_calls: [{ function: { name: 'echo_number', arguments: { number: 7 } } }] }
            : { role: 'assistant', content: 'جاهز' },
          prompt_eval_count: 5,
          eval_count: 2
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
}

test.before(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-ai-settings-'));
  process.env.ALALAMIA_ADMIN_PASSWORD = 'AiSettingsPass1!';
  app = await start({ dataDir, port: 0, backgroundEnabled: false });
  for (const provider of app.services.admin.listAiProviders()) {
    app.services.admin.deleteAiProvider(provider.id);
  }
  base = `http://127.0.0.1:${app.address.port}`;
  const login = await call('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'AiSettingsPass1!' } });
  token = login.json.data.token;
  ollamaCalls = [];
  ollama = mockOllama();
  await new Promise((resolve) => ollama.listen(0, '127.0.0.1', resolve));
  ollamaPort = ollama.address().port;
});

test.after(() => {
  app?.stop();
  ollama?.close();
});

async function call(route, { method = 'GET', body } = {}) {
  const response = await fetch(base + route, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, json: payload };
}

test('ai settings service keeps current defaults, validates values and applies them to the live config', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-ai-settings-unit-'));
  const { Database } = require('../src/backend/db');
  const db = await new Database(dir).init();
  const config = { ai: { enabled: true, provider: 'auto', maxIterations: 6, maxContextMessages: 24, temperature: 0.3 } };
  const settings = createAiSettingsService({ db, config });
  assert.deepEqual(
    { enabled: settings.get().enabled, provider: settings.get().provider, maxIterations: settings.get().maxIterations, maxContextMessages: settings.get().maxContextMessages, temperature: settings.get().temperature },
    { enabled: true, provider: 'auto', maxIterations: 6, maxContextMessages: 24, temperature: 0.3 }
  );
  assert.throws(() => settings.save({ temperature: 5 }), /temperature/);
  assert.throws(() => settings.save({ maxContextMessages: 2 }), /maxContextMessages/);
  assert.throws(() => settings.save({ provider: 99 }), /غير مسجل/);
  const saved = settings.save({ temperature: 0.7, maxIterations: 8, maxContextMessages: 40, retries: 2 });
  assert.equal(saved.temperature, 0.7);
  assert.equal(config.ai.temperature, 0.7, 'agent must read the saved value');
  assert.equal(config.ai.maxIterations, 8);
  assert.equal(settings.get().maxContextMessages, 40);
  const record = settings.recordTest({ providerId: 3, provider: 'Ollama', model: 'qwen2.5:1.5b', ok: false, error: 'غير متاح', steps: [{ key: 'reachable', ok: false, detail: 'x' }] });
  assert.equal(record.ok, false);
  assert.equal(settings.testLog().length, 1);
  assert.equal(settings.providerStatus().get(3).error, 'غير متاح');
  db.close();
});

test('provider ordering honours the primary provider and never includes disabled providers', () => {
  const rows = [
    { id: 1, type: 'ollama', enabled: true, model: 'qwen2.5:1.5b', priority: 5 },
    { id: 2, type: 'openai_compatible', enabled: true, model: 'local', baseUrl: 'http://127.0.0.1:1234/v1', priority: 1 },
    { id: 3, type: 'ollama', enabled: false, model: 'llama3.1:8b', priority: 0 }
  ];
  assert.deepEqual(orderProviders(rows, 'auto').map((row) => row.id), [2, 1]);
  assert.deepEqual(orderProviders(rows, 1).map((row) => row.id), [1, 2]);
  assert.deepEqual(orderProviders(rows, 3).map((row) => row.id), [2, 1], 'a disabled provider is never primary');
});

test('environments report real availability, including honest Windows and SSH unavailability', async () => {
  const response = await call('/api/ai/environments');
  assert.equal(response.status, 200);
  const environments = response.json.data.items;
  const byId = Object.fromEntries(environments.map((item) => [item.id, item]));
  assert.equal(byId.desktop.available, true);
  assert.equal(byId.termux.available, false);
  assert.match(byId.termux.reason, /لا يوجد عامل Termux/);
  assert.equal(byId.windows.available, process.platform === 'win32');
  if (process.platform === 'win32') assert.equal(byId.windows.reason, null);
  else assert.match(byId.windows.reason, /لا يوجد عامل Windows/);
  assert.equal(byId.ssh.available, false);
  assert.match(byId.ssh.reason, /SSH/);
  assert.deepEqual(byId.ssh.items, []);
  assert.equal(byId.store.available, false);
  assert.match(byId.store.reason, /جسر المتجر غير مهيأ/);
});

test('environment resolution picks the environment named by the request and explains the reason', async () => {
  const termux = await call('/api/ai/environments/resolve', { method: 'POST', body: { text: 'افحص مشروع Desktop في Termux' } });
  assert.equal(termux.json.data.environment, 'termux');
  assert.equal(termux.json.data.available, false);
  const ssh = await call('/api/ai/environments/resolve', { method: 'POST', body: { text: 'افحص خادم المتجر عبر SSH' } });
  assert.equal(ssh.json.data.environment, 'ssh');
  assert.match(ssh.json.data.reason, /SSH/);
  const unknown = await call('/api/ai/environments/resolve', { method: 'POST', body: { text: 'مرحبًا' } });
  assert.equal(unknown.json.data.environment, null);
  assert.equal(unknown.json.data.needsChoice, true);
});

test('a registered Termux worker becomes a real available environment with its reported tools', async () => {
  const device = app.services.devices.register({ deviceUuid: 'termux-env-001', deviceName: 'Termux env worker', appVersion: 'termux-worker/1.0', platform: 'android' }).device;
  app.services.devices.approve(device.id, { id: 1 });
  const environments = await call('/api/ai/environments');
  const termux = environments.json.data.items.find((item) => item.id === 'termux');
  assert.equal(termux.available, true);
  assert.equal(termux.items.length, 1);
  assert.equal(termux.items[0].name, 'Termux env worker');
  assert.equal(termux.items[0].connected, true, 'registration records a fresh last-seen timestamp');
  const resolved = await call('/api/ai/environments/resolve', { method: 'POST', body: { text: 'افحص حالة عامل Termux' } });
  assert.equal(resolved.json.data.environment, 'termux');
  assert.equal(resolved.json.data.available, true);
});

test('AI settings HTTP route persists validated performance values and rejects invalid ones', async () => {
  const before = await call('/api/ai/settings');
  assert.equal(before.status, 200);
  assert.equal(before.json.data.settings.maxIterations, 6);
  assert.equal(before.json.data.settings.maxContextMessages, 24);
  assert.equal(before.json.data.settings.temperature, 0.3);
  const invalid = await call('/api/ai/settings', { method: 'PUT', body: { temperature: 9 } });
  assert.equal(invalid.status, 400);
  const saved = await call('/api/ai/settings', { method: 'PUT', body: { temperature: 0.2, maxContextMessages: 30, retries: 0, maxOutputTokens: 256 } });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.data.settings.temperature, 0.2);
  assert.equal(app.config.ai.temperature, 0.2);
  assert.equal(app.services.aiSettings.get().maxContextMessages, 30);
  const after = await call('/api/ai/settings');
  assert.equal(after.json.data.settings.maxOutputTokens, 256);
});

test('provider models are discovered from the real Ollama endpoint and marked installed', async () => {
  const created = await call('/api/ai/providers', { method: 'POST', body: {
    name: 'Ollama local', type: 'ollama', baseUrl: `http://127.0.0.1:${ollamaPort}`, model: 'qwen2.5:1.5b', enabled: true, priority: 1
  } });
  assert.equal(created.status, 200);
  const providerId = created.json.data.id;
  const models = await call(`/api/ai/providers/${providerId}/models`);
  assert.equal(models.status, 200);
  assert.equal(models.json.data.ok, true);
  assert.deepEqual(models.json.data.models.map((model) => model.name), ['qwen2.5:1.5b', 'llama3.1:8b']);
  assert.equal(models.json.data.models[0].active, true);
  assert.equal(models.json.data.models[1].active, false);
  const missing = await call('/api/ai/providers/999/models');
  assert.equal(missing.status, 404);
  const modelsOfMissing = await call(`/api/ai/providers/${providerId}/models`);
  assert.equal(modelsOfMissing.json.data.ok, true);
  assert.ok(ollamaCalls.includes('/api/tags'));
});

test('connection test distinguishes reachability, model presence and generation, and is recorded', async () => {
  const providers = await call('/api/ai/providers');
  const provider = providers.json.data.items.find((item) => item.name === 'Ollama local');
  const shallow = await call('/api/ai/test', { method: 'POST', body: { providerId: provider.id } });
  assert.equal(shallow.status, 200);
  assert.equal(shallow.json.data.ok, true);
  assert.deepEqual(shallow.json.data.steps.map((step) => [step.key, step.ok]), [
    ['reachable', true], ['model', true], ['generate', true], ['tools', null]
  ]);
  const deep = await call('/api/ai/test', { method: 'POST', body: { providerId: provider.id, deep: true } });
  assert.equal(deep.json.data.steps.find((step) => step.key === 'tools').ok, true);
  const log = await call('/api/ai/tests');
  assert.ok(log.json.data.items.length >= 2);
  assert.equal(log.json.data.items[0].ok, true);
  assert.equal(log.json.data.providerStatus[String(provider.id)].model, 'qwen2.5:1.5b');
});

test('prompt testing uses the active provider without executing any admin action', async () => {
  const result = await call('/api/ai/prompts/test', { method: 'POST', body: { content: 'أنت مساعد إداري عربي. أجب باختصار ووضوح.', text: 'ماذا تستطيع أن تفعل؟' } });
  assert.equal(result.status, 200);
  assert.equal(result.json.data.ok, true);
  assert.equal(result.json.data.reply, 'جاهز');
  assert.equal(result.json.data.model, 'qwen2.5:1.5b');
  const short = await call('/api/ai/prompts/test', { method: 'POST', body: { content: 'قصير' } });
  assert.equal(short.json.data.ok, false);
});

test('admin chat reports unavailable SSH/Windows instead of pretending to execute', async () => {
  const ssh = await call('/api/ai/chat', { method: 'POST', body: { text: 'افحص خادم المتجر عبر SSH', sessionId: 'env-ssh' } });
  assert.equal(ssh.status, 200);
  assert.equal(ssh.json.data.state, 'needs_clarification');
  assert.match(ssh.json.data.reply, /SSH/);
  const windows = await call('/api/ai/chat', { method: 'POST', body: { text: 'افحص مشروع على Windows CMD', sessionId: 'env-windows' } });
  assert.equal(windows.json.data.state, 'needs_clarification');
  assert.match(windows.json.data.reply, /Windows/);
});

test('choosing an incompatible environment blocks execution with a real reason', async () => {
  const response = await call('/api/ai/chat', { method: 'POST', body: { text: 'افحص حالة عامل Termux', environment: 'android', sessionId: 'env-mismatch' } });
  assert.equal(response.status, 200);
  assert.equal(response.json.data.state, 'needs_clarification');
  assert.match(response.json.data.reply, /عامل Termux/);
});

test('a termux project scan request is planned with the automatic environment and asks for a real path', async () => {
  const response = await call('/api/ai/chat', { method: 'POST', body: { text: 'افحص مشروع Desktop في Termux', environment: 'auto', sessionId: 'env-auto' } });
  assert.equal(response.status, 200);
  assert.equal(response.json.data.state, 'needs_clarification');
  assert.match(response.json.data.reply, /مسار المشروع/);
  assert.equal(response.json.data.dialogue.autoEnvironment, 'termux');
  assert.equal(response.json.data.dialogue.environment, 'auto');
});

test('a termux project scan executes through the real worker and returns the actual file list', async () => {
  const project = fs.mkdtempSync(path.join(os.homedir(), 'alalamia-scan-'));
  fs.writeFileSync(path.join(project, 'app.js'), 'console.log(1)\n');
  fs.mkdirSync(path.join(project, 'node_modules'));
  fs.writeFileSync(path.join(project, 'node_modules', 'ignored.js'), 'x');
  const uuid = 'termux-scan-001';
  const device = app.services.devices.register({ deviceUuid: uuid, deviceName: 'Termux scan worker', appVersion: 'termux-worker/1.0', platform: 'android' }).device;
  const approval = app.services.devices.approve(device.id, { id: 1 });
  const paired = app.services.devices.pair(uuid, approval.pairingCode);
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-scan-state-')), 'state.json');
  const { createTermuxWorker } = require('../scripts/termux-worker');
  const worker = createTermuxWorker({ baseUrl: base, deviceUuid: uuid, credential: paired.credential, stateFile });
  await worker.connect();
  const relative = path.relative(os.homedir(), project);
  const command = await app.services.executionRouter.submit({ capability: 'worker.termux.project.scan', params: { path: relative }, deviceId: device.id, employeeId: 1 });
  assert.equal(command.status, 'queued');
  const outcome = await worker.runOnce();
  assert.equal(outcome.processed, 1);
  const finished = app.services.commandCenter.get(command.id);
  assert.equal(finished.state, 'completed_verified');
  const data = finished.result.data.data;
  assert.equal(data.worker, 'termux');
  assert.deepEqual(data.files.map((file) => file.path), ['app.js']);
  assert.match(finished.result.summary, /app\.js/);
  fs.rmSync(project, { recursive: true, force: true });
});

test('the worker rejects project paths outside its home directory', () => {
  const { scanProject } = require('../scripts/termux-worker');
  assert.throws(() => scanProject({ path: '/etc' }), /outside the worker home|does not exist/);
});
