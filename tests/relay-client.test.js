'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { createRelayClient } = require('../src/store-integration/relay-client');

const quietLogs = { info() {}, warn() {}, error() {} };

function mockFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options, body: options.body, headers: options.headers });
    const next = responses.shift();
    if (!next) throw new Error('طلب غير متوقع');
    return { ok: next.status < 400, status: next.status, text: async () => JSON.stringify(next.body) };
  };
  return { fetchImpl, calls };
}

const config = {
  enabled: true,
  baseUrl: 'https://alalamia.shop/whatsapp-webhook-relay.php',
  keyId: 'relay-1',
  secret: 'x'.repeat(48)
};

test('يوقّع الطلب بنفس صيغة relay على السيرفر', () => {
  const client = createRelayClient({ getConfig: () => config, logs: quietLogs });
  const body = JSON.stringify({ id: 7, delivered: true });
  const timestamp = '1767000000';
  const nonce = 'a'.repeat(32);
  const bodyHash = crypto.createHash('sha256').update(body).digest('hex');
  const canonical = ['ALAMIA1', 'POST', 'wa.events.ack', 'v1', timestamp, nonce, bodyHash].join('\n');
  const expected = crypto.createHmac('sha256', config.secret).update(canonical).digest('hex');
  assert.strictEqual(client.sign({ action: 'wa.events.ack', body, timestamp, nonce, secret: config.secret }), expected);
});

test('يسحب حدثًا ويؤكده بعد المعالجة الناجحة', async () => {
  const event = { id: 12, body: '{"entry":[]}', signature: 'sha256=abc', attempt: 1 };
  const { fetchImpl, calls } = mockFetch([
    { status: 200, body: { ok: true, data: { event } } },
    { status: 200, body: { ok: true, data: { acked: true } } }
  ]);
  const client = createRelayClient({ getConfig: () => config, logs: quietLogs, fetchImpl });
  const handled = [];
  const result = await client.pollOnce({ onEvent: async (item) => { handled.push(item.id); return { messages: 2 }; } });

  assert.deepStrictEqual(handled, [12]);
  assert.strictEqual(result.delivered, true);
  assert.deepStrictEqual(result.result, { messages: 2 });

  assert.match(calls[0].url, /action=wa\.events\.claim&v=v1$/);
  assert.strictEqual(calls[0].headers['X-Alamia-Key-Id'], 'relay-1');
  assert.match(calls[0].headers['X-Alamia-Nonce'], /^[a-f0-9]{32}$/);
  assert.match(calls[0].headers['X-Alamia-Signature'], /^[a-f0-9]{64}$/);
  assert.match(calls[0].headers['X-Alamia-Timestamp'], /^\d{10}$/);
  assert.strictEqual(calls[1].body, JSON.stringify({ id: 12, delivered: true }));
});

test('يؤكد بالفشل عندما ترمي المعالجة خطأ ليعيد السيرفر المحاولة', async () => {
  const { fetchImpl, calls } = mockFetch([
    { status: 200, body: { ok: true, data: { event: { id: 5, body: '{}' } } } },
    { status: 200, body: { ok: true, data: {} } }
  ]);
  const client = createRelayClient({ getConfig: () => config, logs: quietLogs, fetchImpl });
  const result = await client.pollOnce({ onEvent: async () => { throw new Error('قناة غير معروفة'); } });
  assert.strictEqual(result.delivered, false);
  assert.match(result.error, /قناة غير معروفة/);
  assert.strictEqual(calls[1].body, JSON.stringify({ id: 5, delivered: false }));
});

test('يعيد claimed=false عندما لا توجد أحداث', async () => {
  const { fetchImpl } = mockFetch([{ status: 200, body: { ok: true, data: { event: null } } }]);
  const client = createRelayClient({ getConfig: () => config, logs: quietLogs, fetchImpl });
  assert.deepStrictEqual(await client.pollOnce({ onEvent: async () => ({}) }), { claimed: false });
});

test('يرفض العمل عندما يكون relay غير مفعّل أو ناقص الإعداد', async () => {
  const disabled = createRelayClient({ getConfig: () => ({ enabled: false }), logs: quietLogs });
  await assert.rejects(() => disabled.claim(), (error) => error.status === 503 && /غير مفعّل/.test(error.message));
  assert.deepStrictEqual(disabled.status(), { enabled: false, configured: false, baseUrl: null });

  const incomplete = createRelayClient({ getConfig: () => ({ enabled: true, baseUrl: config.baseUrl }), logs: quietLogs });
  await assert.rejects(() => incomplete.claim(), (error) => error.status === 503 && /keyId/.test(error.message));
});

test('يمرّر أخطاء relay برمزها وحالتها', async () => {
  const { fetchImpl } = mockFetch([{ status: 503, body: { ok: false, error: { code: 'QUEUE_FULL' } } }]);
  const client = createRelayClient({ getConfig: () => config, logs: quietLogs, fetchImpl });
  await assert.rejects(() => client.claim(), (error) => error.code === 'QUEUE_FULL' && error.status === 503);
});
