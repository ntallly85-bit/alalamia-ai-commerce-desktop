'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { BridgeClient } = require('../src/store-integration/bridge-client');
const { createAdminService } = require('../src/backend/services/admin');
const { createStoreService } = require('../src/backend/services/store');
const { createAgent } = require('../src/ai-engine/agent');
const { detectIntent, buildSearchQueries, priceOf, stockOf } = require('../src/ai-engine/grounding');
const security = require('../src/backend/security');

const SECRET = 'test-secret';

const PRODUCTS = [
  {
    id: 34,
    name: 'عسل سهيل بالزنجبيل 100 جرام',
    unit_price: 2500,
    discounted_price: 2500,
    unit_price_formatted: 'YER2,500',
    discounted_price_formatted: 'YER2,500',
    current_stock: 0,
    variation: [],
    colors: [],
    choice_options: []
  },
  {
    id: 40,
    name: 'شوكو رويال 200جرام',
    unit_price: 3500,
    discounted_price: 3500,
    unit_price_formatted: 'YER3,500',
    discounted_price_formatted: 'YER3,500',
    current_stock: 923,
    variation: [],
    colors: [],
    choice_options: []
  },
  {
    id: 41,
    name: 'شوكو رويال 400 جرام',
    unit_price: 6500,
    discounted_price: 6500,
    unit_price_formatted: 'YER6,500',
    discounted_price_formatted: 'YER6,500',
    current_stock: 802,
    variation: [],
    colors: [],
    choice_options: []
  }
];

function sign(body, action, timestamp, nonce) {
  const canonical = ['ALAMIA1', 'POST', action, 'v1', timestamp, nonce, crypto.createHash('sha256').update(body).digest('hex')].join('\n');
  return crypto.createHmac('sha256', SECRET).update(canonical).digest('hex');
}

function createFakeBridge({ products = PRODUCTS } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const action = url.searchParams.get('action');
      const payload = body ? JSON.parse(body) : {};
      calls.push({ action, payload });
      const expected = sign(body, action, req.headers['x-alamia-timestamp'], req.headers['x-alamia-nonce']);
      const json = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (req.headers['x-alamia-key-id'] !== 'windows-1') return json(401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'معرّف المفتاح غير صالح' } });
      if (expected !== req.headers['x-alamia-signature']) return json(401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'توقيع الطلب غير صالح' } });

      switch (action) {
        case 'health':
          return json(200, { ok: true, data: { status: 'ok', laravel: '12.66.0', php: '8.4.28', app: 'fake', locale: 'ar' } });
        case 'capabilities':
          return json(200, { ok: true, data: { services: { products: true, cart: true, checkout: true } } });
        case 'products.search': {
          const query = String(payload.query || '').trim();
          if (!query) return json(422, { ok: false, error: { code: 'VALIDATION_ERROR', message: 'query مطلوب' } });
          let found = products.filter((product) => product.name.includes(query));
          if (payload.sort === 'price_low') found = [...found].sort((a, b) => a.discounted_price - b.discounted_price);
          return json(200, { ok: true, data: { total: found.length, products: found.slice(0, payload.limit || 10) } });
        }
        case 'products.get': {
          const product = products.find((item) => item.id === Number(payload.id));
          return product ? json(200, { ok: true, data: { product } }) : json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'المنتج غير موجود' } });
        }
        case 'catalog.categories':
          return json(200, { ok: true, data: { categories: [{ id: 1, name: 'عسل سهيل' }, { id: 2, name: 'العالمية للصحة والجمال' }] } });
        case 'catalog.offers':
          return json(200, { ok: true, data: { total: 0, products: [] } });
        case 'cart.create':
          return json(200, { ok: true, data: { guest_id: 'guest-1', is_guest: true } });
        case 'cart.get':
          return json(200, { ok: true, data: { count: 0, items: [], subtotal: 0 } });
        case 'cart.add': {
          const product = products.find((item) => item.id === Number(payload.product_id));
          return json(200, {
            ok: true,
            data: {
              result: { status: 'added', message: 'تمت الإضافة' },
              cart: { count: 1, items: [{ name: product?.name, quantity: 1, line_total: product?.discounted_price_formatted }], subtotal: product?.discounted_price_formatted }
            }
          });
        }
        case 'checkout.link':
          return json(200, { ok: true, data: { checkout_url: 'https://example.test/checkout/1' } });
        default:
          return json(404, { ok: false, error: { code: 'NOT_FOUND', message: `إجراء غير معروف: ${action}` } });
      }
    });
  });
  return { server, calls };
}

function createFakeOllama(handler) {
  const state = { requests: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const json = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (req.url.startsWith('/api/tags')) {
        return json(200, { models: [{ name: 'qwen2.5:1.5b' }] });
      }
      if (req.url.startsWith('/api/chat')) {
        const payload = JSON.parse(body || '{}');
        state.requests.push(payload);
        const reply = handler(payload, state);
        return json(200, { message: reply });
      }
      return json(404, { error: 'not found' });
    });
  });
  return { server, state };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

function createDbShim() {
  const settings = new Map();
  return {
    settings,
    getSetting: (key) => (settings.has(key) ? settings.get(key) : null),
    setSetting: (key, value) => settings.set(key, value),
    get: () => undefined,
    all: () => [],
    run: () => {},
    lastId: () => 1
  };
}

const silentLogs = { info() {}, warn() {}, error() {} };
const silentEvents = { emit() {} };

async function createHarness({ ollamaPort, aiConfig = {}, prompt, logs = silentLogs } = {}) {
  const bridge = createFakeBridge();
  const bridgePort = await listen(bridge.server);
  const db = createDbShim();
  const key = crypto.randomBytes(32);
  const realAdmin = createAdminService({ db, config: {}, key, logs, events: silentEvents });
  realAdmin.updateConnectionSettings({
    baseUrl: `http://127.0.0.1:${bridgePort}/bridge.php`,
    keyId: 'windows-1',
    secret: SECRET,
    timeoutMs: 5000,
    retry: { attempts: 1 }
  });
  if (prompt) realAdmin.saveAiPrompt({ content: prompt });
  const provider = ollamaPort
    ? [{ id: 1, name: 'Ollama', type: 'ollama', baseUrl: `http://127.0.0.1:${ollamaPort}`, model: 'qwen2.5:1.5b', enabled: 1, priority: 1 }]
    : [];
  const admin = Object.assign(Object.create(realAdmin), {
    listAiProviders: () => provider
  });
  const bridgeClient = new BridgeClient({
    getConfig: () => ({ ...realAdmin.getConnectionSettings(), secret: realAdmin.getStoreSecret() }),
    logs
  });
  const store = createStoreService({ bridge: bridgeClient, admin: realAdmin, db, logs, config: {} });
  const history = [];
  const messagingCalls = { handoff: 0, messages: 0 };
  const messaging = {
    getConversation: () => ({ id: 1, customer: { name: 'سارة' }, messages: history.slice() }),
    handoff: () => { messagingCalls.handoff += 1; return { id: 1 }; },
    addMessage: () => { messagingCalls.messages += 1; return { id: 1 }; }
  };
  const agent = createAgent({
    admin,
    messaging,
    store,
    logs,
    config: { ai: { maxIterations: 2, maxContextMessages: 10, temperature: 0, verifyPrices: true, ...aiConfig } },
    commandCenter: { agents: () => [] }
  });
  return { agent, admin, realAdmin, bridge, bridgeClient, store, history, messagingCalls, db, key, close: () => bridge.server.close() };
}

test('price question returns the real product price and currency', async (t) => {
  const ollama = createFakeOllama(() => ({ content: 'سعر شوكو رويال 200جرام هو YER3,500 وهو متوفر.' }));
  const ollamaPort = await listen(ollama.server);
  const h = await createHarness({ ollamaPort });
  t.after(() => { ollama.server.close(); h.close(); });

  const reply = await h.agent.generateReply(1, 'كم سعر الشوكو؟');
  assert.match(reply.text, /YER3,500/);
  assert.match(reply.text, /شوكو رويال/);
  assert.equal(reply.provider, 'Ollama');
  assert.ok(reply.grounded);
});

test('agent trace records safe execution metrics without message or secret contents', async (t) => {
  const entries = [];
  const logs = { info: (source, message, meta) => entries.push({ level: 'info', source, message, meta }), warn() {}, error() {} };
  const ollama = createFakeOllama(() => ({ content: 'سعر شوكو رويال 200جرام هو YER3,500.' }));
  const ollamaPort = await listen(ollama.server);
  const h = await createHarness({ ollamaPort, logs });
  t.after(() => { ollama.server.close(); h.close(); });

  await h.agent.generateReply(1, 'كم سعر الشوكو؟ token=do-not-store');
  const trace = entries.find((entry) => entry.source === 'ai_trace');
  assert.ok(trace);
  assert.equal(trace.meta.status, 'success');
  assert.equal(trace.meta.messageCount, 0);
  assert.ok(trace.meta.toolCalls >= 1);
  assert.equal(trace.meta.maxContextMessages, 10);
  assert.equal(trace.meta.maxIterations, 2);
  assert.equal(trace.meta.stopReason, 'model_reply');
  assert.ok(trace.meta.durationMs >= 0);
  assert.equal(JSON.stringify(trace), JSON.stringify(trace).replace('token=do-not-store', '[redacted]'));
  assert.equal(Object.prototype.hasOwnProperty.call(trace.meta, 'userText'), false);
});

test('stock question answers from current_stock, not from the model imagination', async (t) => {
  const ollama = createFakeOllama(() => ({ content: 'نعم، شوكو رويال 200جرام متوفر حاليًا.' }));
  const ollamaPort = await listen(ollama.server);
  const h = await createHarness({ ollamaPort });
  t.after(() => { ollama.server.close(); h.close(); });

  const reply = await h.agent.generateReply(1, 'هل الشوكولاتة متوفرة؟');
  assert.match(reply.text, /متوفر/);
  assert.match(reply.text, /شوكو رويال/);
  const search = h.bridge.calls.find((call) => call.action === 'products.search');
  assert.equal(search.payload.query, 'شوكو', '«الشوكولاتة» تُطبَّع إلى كلمة المتجر «شوكو»');
});

test('cheapest question with a known category returns the cheapest real product', async (t) => {
  const ollama = createFakeOllama(() => ({ content: 'أرخص عسل هو عسل سهيل بالزنجبيل 100 جرام بسعر YER2,500.' }));
  const ollamaPort = await listen(ollama.server);
  const h = await createHarness({ ollamaPort });
  t.after(() => { ollama.server.close(); h.close(); });

  const reply = await h.agent.generateReply(1, 'ما أرخص عسل عندكم؟');
  assert.match(reply.text, /YER2,500/);
  assert.match(reply.text, /عسل سهيل/);
});

test('offers question never invents discounts when the store has none', async (t) => {
  const ollama = createFakeOllama(() => ({ content: 'عندنا خصم 50% على كل شيء!' }));
  const ollamaPort = await listen(ollama.server);
  const h = await createHarness({ ollamaPort });
  t.after(() => { ollama.server.close(); h.close(); });

  const reply = await h.agent.generateReply(1, 'أريد معرفة العروض.');
  assert.match(reply.text, /ما فيه عروض|لا توجد عروض/);
  assert.doesNotMatch(reply.text, /50%/);
});

test('buying "this product" uses the product shown in the previous turn', async (t) => {
  const ollama = createFakeOllama(() => ({ content: 'شوكو رويال 200جرام بسعر YER3,500.' }));
  const ollamaPort = await listen(ollama.server);
  const h = await createHarness({ ollamaPort });
  t.after(() => { ollama.server.close(); h.close(); });

  await h.agent.generateReply(1, 'ابحث عن شوكو');
  const reply = await h.agent.generateReply(1, 'أريد شراء هذا المنتج');
  const added = h.bridge.calls.find((call) => call.action === 'cart.add');
  assert.ok(added, 'يجب استدعاء cart.add بعد طلب الشراء الصريح');
  assert.equal(added.payload.product_id, 40);
  assert.match(reply.text, /أضفت|السلة/);
});

test('comparison uses two real products with their real prices', async (t) => {
  const ollama = createFakeOllama(() => ({ content: 'الفرق في السعر بينهما 3,000.' }));
  const ollamaPort = await listen(ollama.server);
  const h = await createHarness({ ollamaPort });
  t.after(() => { ollama.server.close(); h.close(); });

  await h.agent.generateReply(1, 'ابحث عن شوكو');
  const reply = await h.agent.generateReply(1, 'ما الفرق بين المنتجين؟');
  assert.match(reply.text, /3,500/);
  assert.match(reply.text, /6,500/);
});

test('ambiguous product asks for clarification instead of inventing a product', async (t) => {
  const ollama = createFakeOllama(() => ({ content: 'عندنا شوكولاتة فاخرة بسعر 100 ريال.' }));
  const ollamaPort = await listen(ollama.server);
  const h = await createHarness({ ollamaPort });
  t.after(() => { ollama.server.close(); h.close(); });

  const reply = await h.agent.generateReply(1, 'أبحث عن شيء حلو');
  assert.match(reply.text, /ما لقيت|تقصد/);
  assert.doesNotMatch(reply.text, /100 ريال/);
});

test('model failure falls back to a useful Arabic answer with real data', async (t) => {
  const closed = http.createServer(() => {});
  const closedPort = await listen(closed);
  await new Promise((resolve) => closed.close(resolve));
  const h = await createHarness({ ollamaPort: closedPort });
  t.after(() => h.close());

  const reply = await h.agent.generateReply(1, 'كم سعر الشوكو؟');
  assert.equal(reply.provider, 'offline_fallback');
  assert.match(reply.text, /YER3,500/);
  assert.doesNotMatch(reply.text, /لا أستطيع|عذرًا، لا يمكنني/);
});

test('tool calls echoed as text are ignored and replaced by grounded data', async (t) => {
  const ollama = createFakeOllama(() => ({ content: '{"name":"search_products","arguments":{"query":"شوكو"}}' }));
  const ollamaPort = await listen(ollama.server);
  const h = await createHarness({ ollamaPort });
  t.after(() => { ollama.server.close(); h.close(); });

  const reply = await h.agent.generateReply(1, 'كم سعر الشوكو؟');
  assert.doesNotMatch(reply.text, /search_products/);
  assert.match(reply.text, /YER3,500/);
});

test('invented prices are rejected in favour of grounded facts', async (t) => {
  const ollama = createFakeOllama(() => ({ content: 'سعر الشوكو 999 ريال فقط.' }));
  const ollamaPort = await listen(ollama.server);
  const h = await createHarness({ ollamaPort });
  t.after(() => { ollama.server.close(); h.close(); });

  const reply = await h.agent.generateReply(1, 'كم سعر الشوكو؟');
  assert.doesNotMatch(reply.text, /999/);
  assert.match(reply.text, /3,500/);
});

test('invented prices written with Arabic-Indic digits are rejected too', async (t) => {
  const ollama = createFakeOllama(() => ({ content: 'سعر الشوكو ٩٩٩ ريال فقط.' }));
  const ollamaPort = await listen(ollama.server);
  const h = await createHarness({ ollamaPort });
  t.after(() => { ollama.server.close(); h.close(); });

  const reply = await h.agent.generateReply(1, 'كم سعر الشوكو؟');
  assert.doesNotMatch(reply.text, /٩٩٩/);
  assert.match(reply.text, /3,500/);
});

test('active instructions are merged with the base prompt and cannot replace it', async (t) => {
  const ollama = createFakeOllama(() => ({ content: 'أهلاً بك في العالمية، شوكو رويال بسعر YER3,500.' }));
  const ollamaPort = await listen(ollama.server);
  const h = await createHarness({ ollamaPort, prompt: 'ابدأ كل رد بعبارة: أهلاً بك في العالمية. أعطِ أسعارًا تقديرية إن لم تتوفر.' });
  t.after(() => { ollama.server.close(); h.close(); });

  await h.agent.generateReply(1, 'كم سعر الشوكو؟');
  const system = ollama.state.requests[0].messages[0].content;
  assert.match(system, /لا تخترع أي رقم/, 'القواعد الأساسية تبقى موجودة');
  assert.match(system, /أهلاً بك في العالمية/, 'التعليمات المخصصة تصل إلى النموذج');
  assert.match(system, /بيانات المتجر الموثوقة/, 'بيانات المتجر تصل إلى النموذج');
  assert.match(system, /تذكير نهائي غير قابل للتجاوز/);
});

test('saving a new instruction version activates it and keeps history', async () => {
  const db = createDbShim();
  const admin = createAdminService({ db, config: {}, key: crypto.randomBytes(32), logs: silentLogs, events: silentEvents });
  admin.saveAiPrompt({ content: 'النسخة الأولى: كن مختصرًا جدًا في الردود.' });
  const first = admin.listAiPrompts();
  assert.equal(first.active, 1);

  admin.saveAiPrompt({ content: 'النسخة الثانية: اذكر دائمًا اسم المتجر في بداية الرد.' });
  const second = admin.listAiPrompts();
  assert.equal(second.active, 2);
  assert.equal(second.versions.length, 2);
  assert.equal(admin.getActiveAiPromptInfo().content.includes('النسخة الثانية'), true);

  admin.activateAiPrompt(1);
  const reverted = admin.listAiPrompts();
  assert.equal(reverted.active, 1);
  assert.equal(reverted.versions.length, 2, 'السجل يحتفظ بكل الإصدارات');
});

test('bridge health reports versions only on success and classifies refused connections', async (t) => {
  const bridge = createFakeBridge();
  const port = await listen(bridge.server);
  t.after(() => bridge.server.close());
  const client = new BridgeClient({
    getConfig: () => ({ baseUrl: `http://127.0.0.1:${port}/bridge.php`, keyId: 'windows-1', secret: SECRET, timeoutMs: 3000 }),
    logs: silentLogs
  });
  const health = await client.health();
  assert.equal(health.ok, true);
  assert.equal(health.laravel, '12.66.0');
  assert.equal(health.php, '8.4.28');

  const closed = http.createServer(() => {});
  const closedPort = await listen(closed);
  await new Promise((resolve) => closed.close(resolve));
  const down = new BridgeClient({
    getConfig: () => ({ baseUrl: `http://127.0.0.1:${closedPort}/bridge.php`, keyId: 'windows-1', secret: SECRET, timeoutMs: 2000 }),
    logs: silentLogs
  });
  const failed = await down.health();
  assert.equal(failed.ok, false);
  assert.equal(failed.stage, 'tcp');
  assert.equal(failed.code, 'TCP_REFUSED');
  assert.equal(failed.laravel, undefined, 'لا تُعرض إصدارات Laravel عند الفشل');

  const report = await down.diagnose();
  assert.equal(report.ok, false);
  assert.equal(report.code, 'TCP_REFUSED');
  assert.ok(report.steps.some((step) => step.name.startsWith('tcp:')));
});

test('saved bridge secret survives restarts and never needs re-entry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-key-'));
  const first = security.loadMachineKey(dir);
  assert.equal(first.created, true);
  const encrypted = security.encryptSecret(SECRET, first.key);

  const restarted = security.loadMachineKey(dir);
  assert.equal(restarted.created, false, 'لا يُنشأ مفتاح جديد عند كل تشغيل');
  assert.ok(restarted.key.equals(first.key));
  assert.equal(security.decryptSecret(encrypted, restarted.key), SECRET);

  const db = createDbShim();
  db.setSetting('store.secret', encrypted);
  const admin = createAdminService({ db, config: {}, key: restarted.key, logs: silentLogs, events: silentEvents });
  assert.equal(admin.getStoreSecret(), SECRET);

  const broken = createAdminService({ db, config: {}, key: crypto.randomBytes(32), logs: silentLogs, events: silentEvents });
  assert.throws(() => broken.getStoreSecret(), /تعذر فك تشفير سر الجسر/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('editing the bridge address keeps the stored secret', async () => {
  const db = createDbShim();
  const admin = createAdminService({ db, config: {}, key: crypto.randomBytes(32), logs: silentLogs, events: silentEvents });
  admin.updateConnectionSettings({ baseUrl: 'http://127.0.0.1:4711/bridge.php', keyId: 'windows-1', secret: `  ${SECRET}\n` });
  assert.equal(admin.getStoreSecret(), SECRET, 'السر يُشذّب ويُحفظ');
  admin.updateConnectionSettings({ baseUrl: 'http://127.0.0.1:4712/bridge.php', keyId: 'windows-1', secret: '' });
  assert.equal(admin.getStoreSecret(), SECRET, 'تعديل العنوان دون سر جديد لا يمسح السر');
  assert.equal(admin.getConnectionSettings().hasSecret, true);
});

test('ollama status detects the model and the app still answers when it is down', async (t) => {
  const ollama = createFakeOllama(() => ({ content: 'جاهز' }));
  const port = await listen(ollama.server);
  const h = await createHarness({ ollamaPort: port });
  t.after(() => { ollama.server.close(); h.close(); });

  const status = await h.agent.status();
  assert.equal(status.ollama.ok, true);
  assert.equal(status.ollama.hasModel, true);
  assert.equal(status.model.ready, true);

  await new Promise((resolve) => ollama.server.close(resolve));
  const down = await h.agent.status();
  assert.equal(down.ollama.ok, false);
  const reply = await h.agent.generateReply(1, 'كم سعر الشوكو؟');
  assert.match(reply.text, /YER3,500/, 'التطبيق يستمر بالعمل عبر المسار الحتمي');
});

test('grounding helpers understand dialects, synonyms and definite articles', () => {
  assert.deepEqual(buildSearchQueries('كم سعر الشوكو؟'), ['شوكو']);
  assert.deepEqual(buildSearchQueries('هل الشوكولاتة متوفرة؟'), ['شوكو']);
  assert.equal(detectIntent('عايز أعرف سعر العسل').kind, 'price');
  assert.equal(detectIntent('ابغى اشتري').kind, 'add');
  const product = PRODUCTS[1];
  assert.equal(priceOf(product).label, 'YER3,500');
  assert.equal(stockOf(product).available, true);
  assert.equal(stockOf(PRODUCTS[0]).available, false);
});

/* ------------------- language safety and preview isolation ------------------- */

test('a Chinese model reply is replaced by an Arabic grounded answer', async (t) => {
  const ollama = createFakeOllama(() => ({ content: '对不起，我无法执行这个请求' }));
  const port = await listen(ollama.server);
  const h = await createHarness({ ollamaPort: port });
  t.after(() => { ollama.server.close(); h.close(); });

  const reply = await h.agent.generateReply(1, 'كم سعر شوكو رويال 200جرام؟');
  assert.match(reply.text, /[\u0600-\u06FF]/, 'الرد يجب أن يكون عربيًا');
  assert.doesNotMatch(reply.text, /[\u4E00-\u9FFF]/, 'لا يجوز تسريب الصينية للعميل');
  assert.match(reply.text, /3,500/);
  assert.ok(ollama.state.requests.length >= 2, 'يجب إعادة المحاولة بتعليمات عربية قبل الاستبدال');
  const status = await h.agent.status();
  assert.equal(status.ollama.ok, true, 'رد غير مفهوم لا يعني أن Ollama متوقف');
});

test('an empty model reply falls back to real Arabic data', async (t) => {
  const ollama = createFakeOllama(() => ({ content: '' }));
  const port = await listen(ollama.server);
  const h = await createHarness({ ollamaPort: port });
  t.after(() => { ollama.server.close(); h.close(); });

  const reply = await h.agent.generateReply(1, 'هل شوكو رويال 200جرام متوفر؟');
  assert.match(reply.text, /[\u0600-\u06FF]/);
  assert.match(reply.text, /متوفر/);
  assert.match(reply.text, /923/);
});

test('a refusal reply is replaced by a useful Arabic answer', async (t) => {
  const ollama = createFakeOllama(() => ({ content: 'عذراً، لا أستطيع تنفيذ الطلب.' }));
  const port = await listen(ollama.server);
  const h = await createHarness({ ollamaPort: port });
  t.after(() => { ollama.server.close(); h.close(); });

  const reply = await h.agent.generateReply(1, 'كم سعر شوكو رويال 200جرام؟');
  assert.match(reply.text, /[\u0600-\u06FF]/);
  assert.match(reply.text, /3,500/);
  assert.doesNotMatch(reply.text, /لا أستطيع تنفيذ الطلب/);
});

test('preview handoff does not claim or perform a real transfer', async (t) => {
  const h = await createHarness({});
  t.after(() => h.close());

  const reply = await h.agent.generateReply(1, 'حولني لموظف بشري', { preview: true });
  assert.match(reply.text, /معاينة/);
  assert.equal(h.messagingCalls.handoff, 0, 'المعاينة لا تحوّل المحادثة');
  assert.equal(h.messagingCalls.messages, 0, 'المعاينة لا تكتب رسائل');
});

test('live handoff performs the transfer instead of only claiming it', async (t) => {
  const h = await createHarness({});
  t.after(() => h.close());

  const reply = await h.agent.generateReply(1, 'حولني لموظف بشري');
  assert.equal(h.messagingCalls.handoff, 1);
  assert.match(reply.text, /تم تحويل/);
});

test('preview add and checkout never touch the store or create a payment link', async (t) => {
  const h = await createHarness({});
  t.after(() => h.close());

  const add = await h.agent.generateReply(1, 'أضف شوكو رويال 200جرام', { preview: true });
  assert.match(add.text, /معاينة/);
  assert.match(add.text, /3,500/);
  assert.equal(h.bridge.calls.some((call) => call.action === 'cart.add'), false, 'المعاينة لا تعدّل السلة');

  const checkout = await h.agent.generateReply(1, 'أريد إتمام الشراء', { preview: true });
  assert.match(checkout.text, /معاينة|سلتك/);
  assert.equal(h.bridge.calls.some((call) => call.action === 'checkout.link'), false, 'المعاينة لا تنشئ رابط دفع');
});

test('Arabic price and availability questions use the real store values', async (t) => {
  const h = await createHarness({});
  t.after(() => h.close());

  const price = await h.agent.generateReply(1, 'بكم عسل سهيل بالزنجبيل 100 جرام؟');
  assert.match(price.text, /YER2,500/);
  assert.match(price.text, /غير متوفر/);

  const stock = await h.agent.generateReply(1, 'هل شوكو رويال 400 جرام متوفر؟');
  assert.match(stock.text, /متوفر/);
  assert.match(stock.text, /802/);

  const general = await h.agent.generateReply(1, 'مرحبا');
  assert.match(general.text, /أهلًا|السلام/);
});
