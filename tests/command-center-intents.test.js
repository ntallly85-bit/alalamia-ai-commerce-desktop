'use strict';

process.env.ALALAMIA_ADMIN_PASSWORD = 'test-admin-pass';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');

const { start } = require('../src/backend');
const security = require('../src/backend/security');
const { now } = require('../src/backend/db');
const { parseModelOutput, readModelFields, classifyCommand } = require('../src/ai-engine/command-intents');

function createFakeOllama(replyFor) {
  const state = { calls: 0 };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const send = (status, data) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (req.url.startsWith('/api/tags')) return send(200, { models: [{ name: 'qwen2.5:1.5b' }] });
      if (req.url.startsWith('/api/chat')) {
        state.calls += 1;
        const payload = JSON.parse(body || '{}');
        const content = typeof replyFor === 'function' ? replyFor(payload, state) : replyFor;
        return send(200, { message: { content } });
      }
      return send(404, { error: 'not found' });
    });
  });
  return { server, state };
}

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function listenOnRandomPort(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

async function createBackend(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-cc-'));
  const app = await start({ dataDir: dir, port: await freePort() });
  for (const provider of app.services.admin.listAiProviders()) {
    app.services.admin.deleteAiProvider(provider.id);
  }
  t.after(() => {
    try { app.stop(); } catch { /* already stopped */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { app, base: `http://127.0.0.1:${app.address.port}` };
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

function seedStore(app) {
  app.services.store.listOffers = async () => ({ products: [] });
  app.services.store.listCategories = async () => ({ categories: [{ name: 'عسل' }] });
  app.services.store.searchProducts = async () => ({
    products: [{ id: 11, name: 'عسل سهيل الطبيعي', price: 5000, currency: 'YER', current_stock: 12 }],
    total: 1
  });
  app.services.store.health = async () => ({ ok: true, laravel: '12.66.0', php: '8.4.28', latencyMs: 42 });
}

function seedConversation(app) {
  const customer = app.services.messaging.upsertCustomer({ name: 'سالم العمري', phone: '967711111111', channelId: null });
  const conversation = app.services.messaging.findOrCreateConversation({ customerId: customer.id });
  app.services.messaging.addMessage(conversation.id, 'user', 'متى يوصل طلبي؟');
  return conversation;
}

function addOllamaProvider(app, baseUrl) {
  return app.services.admin.saveAiProvider({
    name: 'Ollama محلي',
    type: 'ollama',
    baseUrl,
    model: 'qwen2.5:1.5b',
    enabled: true,
    priority: 1
  });
}

test('local engine understands and executes the ten required admin commands', async (t) => {
  const { app } = await createBackend(t);
  seedStore(app);
  seedConversation(app);
  app.services.admin.saveAiPrompt({ content: 'أنت مساعد متجر العالمية. لا تخترع الأسعار أو المخزون خارج بيانات المتجر.' });

  const cases = [
    ['حلل مبيعات اليوم.', 'sales_analysis', 'completed'],
    ['اعرض أفضل المنتجات.', 'top_products', 'completed'],
    ['ما أكثر المنتجات مبيعاً؟', 'top_products', 'completed'],
    ['اعرض رسائل العملاء التي لم يتم الرد عليها.', 'unanswered_messages', 'completed'],
    ['راجع أداء الوكلاء.', 'agents_review', 'completed'],
    ['أعطني تقرير الأسبوع.', 'weekly_report', 'completed'],
    ['ما حالة النظام؟', 'system_status', 'completed'],
    ['افحص اتصال المتجر.', 'bridge_check', 'completed'],
    ['أوقف المساعد مؤقتاً.', 'pause_ai', 'awaiting_approval'],
    ['اعرض سياسة الأسعار.', 'price_policy', 'completed']
  ];

  for (const [text, intent, status] of cases) {
    const command = await app.services.commandCenter.submit({ text, employeeId: 1 });
    assert.equal(command.intent, intent, `intent for: ${text}`);
    assert.equal(command.status, status, `status for: ${text}`);
    assert.ok(command.result, `result for: ${text}`);
    assert.ok(String(command.result.summary || command.result.message || '').length > 10, `message for: ${text}`);
    assert.equal(command.result.understanding, 'deterministic', `understanding for: ${text}`);
    assert.match(String(command.result.notice || ''), /محلل الأوامر المحلي/, `notice for: ${text}`);
  }

  const sales = await app.services.commandCenter.submit({ text: 'حلل مبيعات اليوم.', employeeId: 1 });
  assert.match(sales.result.summary, /محادثة/);
  assert.equal(sales.result.data.period.days, 1);

  const products = await app.services.commandCenter.submit({ text: 'ما أكثر المنتجات مبيعاً؟', employeeId: 1 });
  assert.equal(products.result.data.total, 1);
  assert.match(products.result.summary, /عسل سهيل/);

  const unanswered = await app.services.commandCenter.submit({ text: 'اعرض رسائل العملاء التي لم يتم الرد عليها.', employeeId: 1 });
  assert.ok(unanswered.result.data.total >= 1);
  assert.match(unanswered.result.summary, /سالم العمري/);

  const bridge = await app.services.commandCenter.submit({ text: 'افحص اتصال المتجر.', employeeId: 1 });
  assert.equal(bridge.result.ok, true);
  assert.match(bridge.result.summary, /12\.66\.0/);
});

test('Arabic phrase variants resolve to the same intents', async (t) => {
  const { app } = await createBackend(t);
  seedStore(app);

  const salesPhrases = [
    'حلل مبيعات اليوم.',
    'أعطني تحليل مبيعات اليوم.',
    'كيف كانت مبيعاتنا اليوم؟',
    'أريد تقرير مبيعات اليوم.',
    'اعرض أداء المبيعات اليوم.',
    'كم بعنا اليوم؟'
  ];
  for (const text of salesPhrases) {
    assert.equal((await app.services.commandCenter.understand(text)).intent, 'sales_analysis', text);
  }

  for (const text of ['اعرض أكثر المنتجات مبيعاً.', 'ما المنتجات التي تحقق أعلى مبيعات؟', 'أعطني أفضل المنتجات أداءً.']) {
    assert.equal((await app.services.commandCenter.understand(text)).intent, 'top_products', text);
  }

  const weekly = await app.services.commandCenter.understand('حلل مبيعات الأسبوع');
  assert.equal(weekly.intent, 'sales_analysis');
  assert.equal(weekly.days, 7);

  const monthly = await app.services.commandCenter.understand('تقرير الشهر');
  assert.equal(monthly.intent, 'sales_analysis');
  assert.equal(monthly.days, 30);
});

test('model JSON is parsed after fences, extra text, single quotes and truncation', () => {
  const samples = [
    '{"intent":"sales_analysis","confidence":0.9}',
    '```json\n{"intent":"top_products","confidence":0.8}\n```',
    'النتيجة هي: {"intent":"pause_ai","confidence":"0.7",} شكراً',
    "{'intent':'weekly_report','confidence':0.6}",
    '{"intent":"sales_analysis","confidence":0.4',
    '“intent”: “bridge_check”, “confidence”: “85%”'
  ];
  const parsed = samples.map((sample) => parseModelOutput(sample));
  assert.ok(parsed.every((item) => item.ok), JSON.stringify(parsed.map((item) => item.strategy)));
  const fields = parsed.map((item) => readModelFields(item.value));
  assert.equal(fields[0].intent, 'sales_analysis');
  assert.equal(fields[1].intent, 'top_products');
  assert.equal(fields[2].intent, 'pause_ai');
  assert.equal(fields[2].confidence, 0.7);
  assert.equal(fields[3].intent, 'weekly_report');
  assert.equal(fields[4].confidence, 0.4);
  assert.equal(fields[5].intent, 'bridge_check');
  assert.equal(fields[5].confidence, 0.85);
  assert.equal(parseModelOutput('لا أفهم').ok, false);
});

test('model aliases and alternate field names are accepted', () => {
  const fields = readModelFields({ type: 'best_sellers', score: '0.82', timeframe: 'week' });
  assert.equal(fields.intent, 'top_products');
  assert.equal(fields.confidence, 0.82);
  assert.equal(fields.period.days, 7);
  assert.equal(readModelFields({ action: 'stop_ai', probability: 90 }).intent, 'pause_ai');
  assert.equal(readModelFields({ command: 'system', confidence: 0.5 }).intent, 'system_status');
});

test('invalid model JSON falls back to the local engine after one retry', async (t) => {
  const { app } = await createBackend(t);
  seedStore(app);
  const fake = createFakeOllama('لا أستطيع الإجابة بصيغة JSON');
  const port = await listenOnRandomPort(fake.server);
  t.after(() => fake.server.close());
  addOllamaProvider(app, `http://127.0.0.1:${port}`);

  const command = await app.services.commandCenter.submit({ text: 'حلل مبيعات اليوم.', employeeId: 1 });
  assert.equal(command.intent, 'sales_analysis');
  assert.equal(command.status, 'completed');
  assert.equal(command.result.understanding, 'deterministic');
  assert.match(command.result.notice, /محلل الأوامر المحلي/);
  assert.ok(fake.state.calls >= 2, 'the model must be retried before falling back');
});

test('low model confidence never rejects a clear command', async (t) => {
  const { app } = await createBackend(t);
  seedStore(app);
  const fake = createFakeOllama('{"intent":"sales_analysis","confidence":0.2}');
  const port = await listenOnRandomPort(fake.server);
  t.after(() => fake.server.close());
  addOllamaProvider(app, `http://127.0.0.1:${port}`);

  const command = await app.services.commandCenter.submit({ text: 'حلل مبيعات اليوم.', employeeId: 1 });
  assert.equal(command.status, 'completed');
  assert.equal(command.intent, 'sales_analysis');
  assert.ok(command.result.confidence >= 0.8);
});

test('model unsupported or clarification answers cannot override a clear command', async (t) => {
  const { app } = await createBackend(t);
  seedStore(app);
  const fake = createFakeOllama((payload, state) => (state.calls === 1
    ? '{"intent":"unsupported","confidence":0.95}'
    : '{"intent":"unsupported","confidence":0.95,"needs_clarification":true,"question":"أي شيء؟"}'));
  const port = await listenOnRandomPort(fake.server);
  t.after(() => fake.server.close());
  addOllamaProvider(app, `http://127.0.0.1:${port}`);

  const command = await app.services.commandCenter.submit({ text: 'اعرض أكثر المنتجات مبيعاً.', employeeId: 1 });
  assert.equal(command.status, 'completed');
  assert.equal(command.intent, 'top_products');
});

test('model clarification on a clear command is ignored', async (t) => {
  const { app } = await createBackend(t);
  seedStore(app);
  const fake = createFakeOllama('{"intent":"sales_analysis","confidence":0.9,"needs_clarification":true,"question":"أي فترة؟"}');
  const port = await listenOnRandomPort(fake.server);
  t.after(() => fake.server.close());
  addOllamaProvider(app, `http://127.0.0.1:${port}`);

  const command = await app.services.commandCenter.submit({ text: 'حلل مبيعات اليوم.', employeeId: 1 });
  assert.equal(command.status, 'completed');
  assert.equal(command.intent, 'sales_analysis');
});

test('repaired JSON with surrounding prose becomes a hybrid understanding', async (t) => {
  const { app } = await createBackend(t);
  seedStore(app);
  const fake = createFakeOllama('بالتأكيد: {"intent":"sales_analysis","confidence":0.9,}');
  const port = await listenOnRandomPort(fake.server);
  t.after(() => fake.server.close());
  addOllamaProvider(app, `http://127.0.0.1:${port}`);

  const understood = await app.services.commandCenter.understand('حلل مبيعات اليوم.');
  assert.equal(understood.intent, 'sales_analysis');
  assert.equal(understood.understanding, 'hybrid');
  assert.equal(understood.notice, null);
});

test('Ollama being down does not stop the command center', async (t) => {
  const { app } = await createBackend(t);
  seedStore(app);
  addOllamaProvider(app, 'http://127.0.0.1:9');

  const command = await app.services.commandCenter.submit({ text: 'ما حالة النظام؟', employeeId: 1 });
  assert.equal(command.status, 'completed');
  assert.equal(command.intent, 'system_status');
  assert.equal(command.result.understanding, 'deterministic');
});

test('only genuinely ambiguous commands ask for clarification', async (t) => {
  const { app } = await createBackend(t);
  seedStore(app);

  const vague = await app.services.commandCenter.submit({ text: 'اعرض لي شيئاً.', employeeId: 1 });
  assert.equal(vague.status, 'needs_clarification');
  assert.match(vague.result.message, /ماذا تريد/);

  const clear = await app.services.commandCenter.submit({ text: 'اعرض سياسة الأسعار.', employeeId: 1 });
  assert.equal(clear.status, 'completed');
});

test('mutating commands keep the approval gate and execute only after approval', async (t) => {
  const { app } = await createBackend(t);
  seedStore(app);
  const conversation = seedConversation(app);

  const command = await app.services.commandCenter.submit({ text: 'أوقف المساعد مؤقتاً.', employeeId: 1 });
  assert.equal(command.status, 'awaiting_approval');
  const pending = app.services.commandCenter.approvals().find((row) => row.command_id === command.id && row.status === 'pending');
  assert.ok(pending, 'approval row must exist');

  const after = app.services.commandCenter.approve(command.id, 1);
  assert.equal(after.status, 'completed');
  assert.equal(app.db.get('SELECT ai_enabled FROM conversations WHERE id = ?', [conversation.id]).ai_enabled, 0);
});

test('a user without ai.manage cannot submit commands over HTTP', async (t) => {
  const { app, base } = await createBackend(t);
  app.db.run(
    'INSERT INTO employees (name, username, password_hash, role, status, created_at) VALUES (?,?,?,?,?,?)',
    ['دعم فني', 'support1', security.hashPassword('support-pass'), 'support', 'active', now()]
  );

  const admin = await httpJson(base, '/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'test-admin-pass' } });
  assert.equal(admin.status, 200);
  const support = await httpJson(base, '/api/auth/login', { method: 'POST', body: { username: 'support1', password: 'support-pass' } });
  assert.equal(support.status, 200);

  const denied = await httpJson(base, '/api/ai/commands', { method: 'POST', token: support.data.token, body: { text: 'حلل مبيعات اليوم.' } });
  assert.equal(denied.status, 403);

  const allowed = await httpJson(base, '/api/ai/commands', { method: 'POST', token: admin.data.token, body: { text: 'حلل مبيعات اليوم.' } });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.data.status, 'completed');
});

test('classification exposes intent, period and the read/write policy split', () => {
  const weekly = classifyCommand('أعطني تقرير الأسبوع');
  assert.equal(weekly.type, 'weekly_report');
  assert.equal(weekly.period.days, 7);
  const monthly = classifyCommand('تقرير الشهر');
  assert.equal(monthly.type, 'sales_analysis');
  assert.equal(monthly.period.days, 30);
  const policyRead = classifyCommand('اعرض سياسة الأسعار');
  assert.equal(policyRead.type, 'price_policy');
  assert.equal(policyRead.approval, false);
  const policyWrite = classifyCommand('امنع تأكيد أسعار غير موجودة');
  assert.equal(policyWrite.type, 'price_policy');
  assert.equal(policyWrite.approval, true);
});

test('numeric parameters (result limit and custom days) are extracted and used', async (t) => {
  const { app } = await createBackend(t);
  const many = Array.from({ length: 10 }, (_, index) => ({
    id: index + 1,
    name: `منتج ${index + 1}`,
    price: 1000 + index,
    currency: 'YER',
    current_stock: 5
  }));
  app.services.store.listOffers = async ({ limit }) => ({ products: many.slice(0, limit) });
  app.services.store.listCategories = async () => ({ categories: [] });
  app.services.store.searchProducts = async () => ({ products: [] });

  const understood = await app.services.commandCenter.understand('اعرض أفضل 3 منتجات');
  assert.equal(understood.intent, 'top_products');
  assert.equal(understood.limit, 3);

  const products = await app.services.commandCenter.submit({ text: 'اعرض أفضل 3 منتجات', employeeId: 1 });
  assert.equal(products.result.data.total, 3);

  const sales = await app.services.commandCenter.submit({ text: 'حلل مبيعات آخر 3 أيام', employeeId: 1 });
  assert.equal(sales.intent, 'sales_analysis');
  assert.equal(sales.result.data.period.days, 3);
});


test('safe automations accept monitoring intents and reject policy changes', async (t) => {
  const { app } = await createBackend(t);
  seedStore(app);

  const bridge = app.services.automation.save({ name: 'فحص دوري', commandText: 'افحص اتصال المتجر', intervalMinutes: 60, enabled: true }, 1);
  assert.equal(bridge.enabled, true);
  const status = app.services.automation.save({ name: 'حالة النظام', commandText: 'ما حالة النظام؟', intervalMinutes: 60, enabled: true }, 1);
  assert.equal(status.enabled, true);
  const policyView = app.services.automation.save({ name: 'عرض السياسة', commandText: 'اعرض سياسة الأسعار', intervalMinutes: 60, enabled: true }, 1);
  assert.equal(policyView.enabled, true);

  assert.throws(
    () => app.services.automation.save({ name: 'تعديل السياسة', commandText: 'امنع تأكيد أسعار غير موجودة', intervalMinutes: 60 }, 1),
    /الآمنة فقط/
  );
  assert.throws(
    () => app.services.automation.save({ name: 'إيقاف', commandText: 'أوقف المساعد مؤقتاً', intervalMinutes: 60 }, 1),
    /الآمنة فقط/
  );

  const run = await app.services.automation.run(bridge.id, 1);
  assert.equal(run.intent, 'bridge_check');
  assert.equal(run.status, 'completed');
});

