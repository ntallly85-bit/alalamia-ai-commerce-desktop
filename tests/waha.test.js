'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { createWahaService, verifyWahaHmac, parseChatIdentity } = require('../src/backend/services/waha');
const { createWahaManager } = require('../electron/waha/waha-manager');
const { createChannelsService } = require('../src/backend/services/channels');

const quietLogs = { info() {}, warn() {}, error() {} };

// Official WAHA docs test vector: body {"event":"message","session":"default","engine":"WEBJS"},
// secret "my-secret-key" -> HMAC-SHA512 hex below.
const DOCS_BODY = '{"event":"message","session":"default","engine":"WEBJS"}';
const DOCS_SIG = '208f8a55dde9e05519e898b10b89bf0d0b3b0fdf11fdbf09b6b90476301b98d8097c462b2b17a6ce93b6b47a136cf2e78a33a63f6752c2c1631777076153fa89';

function fakeFetch(responses) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url, options });
    const next = responses.shift() || { ok: true, status: 200, json: async () => ({}) };
    return { ok: next.ok ?? true, status: next.status ?? 200, json: async () => next.body || {} };
  };
  impl.calls = calls;
  return impl;
}

test('HMAC-SHA512 يطابق متجه توثيق WAHA الرسمي', () => {
  assert.equal(verifyWahaHmac(DOCS_BODY, DOCS_SIG, 'my-secret-key'), true);
  assert.equal(verifyWahaHmac(DOCS_BODY, DOCS_SIG.toUpperCase(), 'my-secret-key'), true);
});

test('HMAC يرفض التوقيع الخاطئ والسر الخاطئ والقيم الناقصة', () => {
  assert.equal(verifyWahaHmac(DOCS_BODY, 'deadbeef', 'my-secret-key'), false);
  assert.equal(verifyWahaHmac(DOCS_BODY, DOCS_SIG, 'wrong-secret'), false);
  assert.equal(verifyWahaHmac('', DOCS_SIG, 'my-secret-key'), false);
  assert.equal(verifyWahaHmac(DOCS_BODY, '', 'my-secret-key'), false);
  assert.equal(verifyWahaHmac(DOCS_BODY, DOCS_SIG, ''), false);
  assert.equal(verifyWahaHmac(`${DOCS_BODY} `, DOCS_SIG, 'my-secret-key'), false);
});

test('verifyWebhook يرمي 403 عند غياب السر أو فساد التوقيع ويقبل الصحيح', () => {
  const noSecret = createWahaService({ webhookSecret: '' });
  assert.throws(() => noSecret.verifyWebhook({ rawBody: DOCS_BODY, signature: DOCS_SIG }), (e) => e.status === 403);
  const svc = createWahaService({ webhookSecret: 'my-secret-key' });
  assert.throws(() => svc.verifyWebhook({ rawBody: DOCS_BODY, signature: 'bad' }), (e) => e.status === 403);
  assert.equal(svc.verifyWebhook({ rawBody: DOCS_BODY, signature: DOCS_SIG }), true);
});

test('parseChatIdentity يعالج @c.us و@lid والأرقام العارية', () => {
  assert.deepEqual(parseChatIdentity('967771234567@c.us'), { phone: '967771234567', chatId: '967771234567@c.us', isLid: false });
  const lid = parseChatIdentity('12345678901234@lid');
  assert.equal(lid.phone, '');
  assert.equal(lid.chatId, '12345678901234@lid');
  assert.equal(lid.isLid, true);
  assert.equal(parseChatIdentity('').chatId, '');
  assert.equal(parseChatIdentity(null).chatId, '');
});

test('parseWebhook يحوّل رسالة @lid واردة إلى معلمات handleInbound', () => {
  const svc = createWahaService({});
  const parsed = svc.parseWebhook({
    event: 'message', session: 'main', engine: 'NOWEB',
    payload: { id: 'msg-1', from: '99887766554433@lid', fromMe: false, body: 'مرحبا، أريد الاستفسار', _data: { notifyName: 'عميل' } }
  });
  assert.ok(parsed);
  assert.equal(parsed.text, 'مرحبا، أريد الاستفسار');
  assert.equal(parsed.name, 'عميل');
  assert.equal(parsed.phone, '99887766554433@lid');
  assert.equal(parsed.meta.source, 'waha');
  assert.equal(parsed.meta.isLid, true);
  assert.deepEqual(parsed.meta.messageIds, ['msg-1']);
});

test('parseWebhook يستخرج رقم الهاتف من @c.us', () => {
  const svc = createWahaService({});
  const parsed = svc.parseWebhook({
    event: 'message', session: 'main', engine: 'WEBJS',
    payload: { id: 'm2', from: '967700000001@c.us', fromMe: false, body: 'طلب جديد' }
  });
  assert.equal(parsed.phone, '967700000001');
  assert.equal(parsed.meta.chatId, '967700000001@c.us');
});

test('parseWebhook يتجاهل fromMe وغير الرسائل والجسم الفارغ', () => {
  const svc = createWahaService({});
  const base = { id: 'x', from: '967700000001@c.us', body: 'نص' };
  assert.equal(svc.parseWebhook({ event: 'message', payload: { ...base, fromMe: true } }), null);
  assert.equal(svc.parseWebhook({ event: 'session.status', payload: base }), null);
  assert.equal(svc.parseWebhook({ event: 'message', payload: { ...base, fromMe: false, body: '   ' } }), null);
  assert.equal(svc.parseWebhook({ event: 'message', payload: { ...base, fromMe: false, body: undefined } }), null);
  assert.equal(svc.parseWebhook(null), null);
  assert.equal(svc.parseWebhook({ event: 'message' }), null);
});

test('sendText يرسل POST /api/sendText مع X-Api-Key ويطبعّ الأرقام العارية إلى @c.us', async () => {
  const fetchImpl = fakeFetch([{ ok: true, body: { id: 'out-1' } }]);
  const svc = createWahaService({ baseUrl: 'http://127.0.0.1:3000', apiKey: 'test-key', session: 'main', fetchImpl });
  const result = await svc.sendText('967771234567', 'أهلًا بك');
  assert.equal(result.sent, true);
  assert.equal(result.provider, 'waha');
  assert.equal(result.messageId, 'out-1');
  assert.equal(fetchImpl.calls.length, 1);
  const call = fetchImpl.calls[0];
  assert.equal(call.url, 'http://127.0.0.1:3000/api/sendText');
  assert.equal(call.options.method, 'POST');
  assert.equal(call.options.headers['X-Api-Key'], 'test-key');
  assert.deepEqual(JSON.parse(call.options.body), { session: 'main', chatId: '967771234567@c.us', text: 'أهلًا بك' });
});

test('sendText يبقي chatId الكامل كما هو (@lid / @c.us) ويربط خطأ WAHA بـ 502', async () => {
  const fetchImpl = fakeFetch([{ ok: true, body: {} }, { ok: false, status: 422, body: { message: 'bad chatId' } }]);
  const svc = createWahaService({ apiKey: 'k', fetchImpl });
  await svc.sendText('123@lid', 'رد');
  assert.equal(JSON.parse(fetchImpl.calls[0].options.body).chatId, '123@lid');
  await assert.rejects(() => svc.sendText('967700000001@c.us', 'رد'), (e) => e.status === 502 && /bad chatId/.test(e.message));
});

test('sendText يقصّ النص عند 4096 حرفًا', async () => {
  const fetchImpl = fakeFetch([{ ok: true, body: {} }]);
  const svc = createWahaService({ fetchImpl });
  await svc.sendText('967700000001@c.us', 'x'.repeat(5000));
  assert.equal(JSON.parse(fetchImpl.calls[0].options.body).text.length, 4096);
});

test('status يرجع STOPPED عند غياب العملية وneedsQr عند SCAN_QR_CODE', async () => {
  const down = createWahaService({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.deepEqual(await down.status(), { up: false, status: 'STOPPED', needsQr: false });

  const fetchImpl = fakeFetch([
    { ok: true, body: {} },
    { ok: true, body: { name: 'main', status: 'SCAN_QR_CODE', me: null } }
  ]);
  const svc = createWahaService({ fetchImpl, logs: quietLogs });
  const st = await svc.status();
  assert.equal(st.up, true);
  assert.equal(st.status, 'SCAN_QR_CODE');
  assert.equal(st.needsQr, true);
});

test('getQrBase64 يقرأ {mimetype,data} من استجابة JSON', async () => {
  const fetchImpl = fakeFetch([{ ok: true, body: { mimetype: 'image/png', data: 'QUJD' } }]);
  const svc = createWahaService({ fetchImpl });
  assert.deepEqual(await svc.getQrBase64(), { mimetype: 'image/png', data: 'QUJD' });
  assert.match(fetchImpl.calls[0].url, /\/api\/main\/auth\/qr$/);
});

// Regression (live-verified): index.js injects locally-persisted secrets
// after construction via `waha.apiKey = ...`. The service used to close over
// the constructor param, so requests kept sending the old empty key, WAHA
// answered 401, status() degraded to UNKNOWN and no QR was ever issued.
test('حقن apiKey/webhookSecret بعد الإنشاء ينعكس على الطلبات فورًا', async () => {
  const fetchImpl = fakeFetch([
    { ok: true, body: {} },
    { ok: true, body: { name: 'main', status: 'SCAN_QR_CODE', me: null } },
    { ok: true, body: { mimetype: 'image/png', data: 'QUJD' } }
  ]);
  const svc = createWahaService({ fetchImpl, logs: quietLogs });
  svc.apiKey = 'injected-key';
  svc.webhookSecret = 'injected-secret';
  const st = await svc.status();
  assert.equal(st.status, 'SCAN_QR_CODE');
  assert.equal(st.needsQr, true);
  assert.equal(fetchImpl.calls[1].options.headers['X-Api-Key'], 'injected-key');
  // Injected secret is active: a bad signature is rejected (403) instead of
  // the "secret not configured" path taken with the old empty secret.
  assert.throws(() => svc.verifyWebhook({ rawBody: DOCS_BODY, signature: 'bad' }), (e) => e.status === 403 && /توقيع/.test(e.message));
  const qr = await svc.getQrBase64();
  assert.equal(qr.data, 'QUJD');
  assert.equal(fetchImpl.calls[2].options.headers['X-Api-Key'], 'injected-key');
});

// --- channels service: whatsapp_web branch (reply-only) ---

function buildChannelsDb() {
  const channels = [];
  let seq = 0;
  return {
    channels,
    all(sql) { return /FROM channels/.test(sql) ? channels.map((r) => ({ ...r })) : []; },
    get(sql, params) { return /FROM channels WHERE id = \?/.test(sql) ? channels.find((r) => r.id === Number(params[0])) || null : null; },
    run(sql, params) {
      if (/^INSERT INTO channels/.test(sql)) channels.push({ id: ++seq, name: params[0], type: params[1], status: params[2], config: params[3], created_at: params[4] });
      else if (/^UPDATE channels/.test(sql)) { const row = channels.find((i) => i.id === Number(params[3])); if (row) Object.assign(row, { name: params[0], status: params[1], config: params[2] }); }
    },
    lastId() { return channels.at(-1)?.id || null; }
  };
}

test('قناة whatsapp_web: sendText يفوّض إلى خدمة WAHA ويستخدم wahaChatId عند توفره', async () => {
  const sent = [];
  const stubWaha = {
    async status() { return { up: true, status: 'WORKING', needsQr: false }; },
    async sendText(chatId, text) { sent.push({ chatId, text }); return { sent: true, provider: 'waha', messageId: 'w1' }; }
  };
  const db = buildChannelsDb();
  const channels = createChannelsService({ db, key: crypto.randomBytes(32), logs: quietLogs, events: { emit() {} }, waha: stubWaha });
  const created = channels.createChannel({ name: 'WAHA', type: 'whatsapp_web', config: { wahaChatId: '555@lid' } });
  assert.equal(created.status, 'pending_approval');
  const result = await channels.sendText(created, '967700000001@c.us', 'رد العميل');
  assert.equal(result.provider, 'waha');
  assert.deepEqual(sent, [{ chatId: '555@lid', text: 'رد العميل' }]);
  const test = await channels.testChannel(created.id);
  assert.equal(test.ok, true);
});

test('قناة whatsapp_web بدون خدمة WAHA: testChannel يفشل بهدوء وsendText يرمي 503', async () => {
  const db = buildChannelsDb();
  const channels = createChannelsService({ db, key: crypto.randomBytes(32), logs: quietLogs, events: { emit() {} } });
  const created = channels.createChannel({ name: 'WAHA', type: 'whatsapp_web', config: {} });
  const test = await channels.testChannel(created.id);
  assert.equal(test.ok, false);
  await assert.rejects(() => channels.sendText(created, '967700000001', 'نص'), (e) => e.status === 503);
});

test('قناة whatsapp_web: sendText بدون chatId يرمي 400', async () => {
  const stubWaha = { async sendText() { return { sent: true }; } };
  const db = buildChannelsDb();
  const channels = createChannelsService({ db, key: crypto.randomBytes(32), logs: quietLogs, events: { emit() {} }, waha: stubWaha });
  const created = channels.createChannel({ name: 'WAHA', type: 'whatsapp_web', config: {} });
  await assert.rejects(() => channels.sendText(created, '', 'نص'), (e) => e.status === 400);
});

// --- waha manager: graceful when entrypoint missing ---

test('waha-manager: entrypoint مفقود => ensure يرجع entrypoint-missing دون رمي', async () => {
  const manager = createWahaManager({
    userDataDir: '/tmp/waha-test-userdata',
    wahaEntry: '/nonexistent/path/waha-entry.js',
    apiKey: 'k', webhookSecret: 's', webhookUrl: 'http://127.0.0.1:4711/webhooks/waha',
    logger: quietLogs,
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
  });
  const result = await manager.ensure();
  assert.equal(result.up, false);
  assert.equal(result.reason, 'entrypoint-missing');
  assert.equal(manager.isRunning(), false);
  assert.deepEqual(await manager.stop(), { stopped: false });
});

// --- backend waha-manager (src/backend/services/waha-manager.js) ---
// Same lifecycle, now owned by the backend so QR pairing works headless
// (Termux) without Electron. Verified live 2026-12-31 against a real
// WAHA NOWEB build: session reached SCAN_QR_CODE.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWahaManager: createBackendWahaManager } = require('../src/backend/services/waha-manager');

test('backend waha-manager: entrypoint موجود بلا node_modules => deps-missing دون رمي', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'waha-pkg-'));
  try {
    fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist', 'main.js'), '// fake waha entry\n');
    const manager = createBackendWahaManager({
      userDataDir: root,
      wahaEntry: path.join(root, 'dist', 'main.js'),
      apiKey: 'k', webhookSecret: 's', webhookUrl: 'http://127.0.0.1:4711/webhooks/waha',
      logger: quietLogs,
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
    });
    const result = await manager.ensure();
    assert.equal(result.up, false);
    assert.equal(result.reason, 'deps-missing');
    assert.equal(manager.isRunning(), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('backend waha-manager: ping ناجح => ensure يفحص الجلسة دون spawn', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, method: options?.method || 'GET' });
    if (/\/ping$/.test(url)) return { ok: true, status: 200, json: async () => ({ message: 'pong' }) };
    if (/\/api\/sessions$/.test(url) && (!options?.method || options.method === 'GET')) {
      return { ok: true, status: 200, json: async () => [{ name: 'main', status: 'WORKING' }] };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const manager = createBackendWahaManager({
    userDataDir: '/tmp/waha-test-userdata',
    wahaEntry: '/nonexistent/dist/main.js',
    apiKey: 'k', webhookSecret: 's', webhookUrl: 'http://127.0.0.1:4711/webhooks/waha',
    logger: quietLogs,
    fetchImpl
  });
  const result = await manager.ensure();
  assert.equal(result.up, true);
  assert.equal(result.spawned, false);
  assert.equal(manager.isRunning(), false);
  assert.ok(calls.some((c) => /\/ping$/.test(c.url)), 'ping probed');
  assert.ok(calls.some((c) => /\/api\/sessions$/.test(c.url)), 'session list probed');
});

test('listSessions discovers sessions tolerantly and never throws', async () => {
  const svc = createWahaService({ fetchImpl: fakeFetch([{ body: [{ name: 'default', status: 'WORKING', me: { pushName: 'المتجر' } }] }]) });
  const rows = await svc.listSessions();
  assert.deepEqual(rows, [{ name: 'default', status: 'WORKING', me: { pushName: 'المتجر' } }]);
  const bad = createWahaService({ fetchImpl: fakeFetch([{ ok: false, status: 404, body: {} }]) });
  assert.deepEqual(await bad.listSessions(), []);
  const weird = createWahaService({ fetchImpl: fakeFetch([{ body: { hello: 'world' } }]) });
  assert.deepEqual(await weird.listSessions(), []);
});
