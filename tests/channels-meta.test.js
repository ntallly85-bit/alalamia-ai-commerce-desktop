'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { createChannelsService } = require('../src/backend/services/channels');

const quietLogs = { info() {}, warn() {}, error() {} };

function buildChannelsDb() {
  const channels = [];
  const accounts = [];
  let seq = 0;
  return {
    channels,
    all(sql) {
      if (/FROM channels/.test(sql)) return channels.map((row) => ({ ...row }));
      if (/FROM whatsapp_accounts/.test(sql)) return accounts.map((row) => ({ ...row }));
      return [];
    },
    get(sql, params) {
      if (/FROM channels WHERE id = \?/.test(sql)) return channels.find((row) => row.id === Number(params[0])) || null;
      return null;
    },
    run(sql, params) {
      if (/^INSERT INTO channels/.test(sql)) {
        channels.push({ id: ++seq, name: params[0], type: params[1], status: params[2], config: params[3], created_at: params[4] });
      } else if (/^UPDATE channels/.test(sql)) {
        const row = channels.find((item) => item.id === Number(params[3]));
        if (row) Object.assign(row, { name: params[0], status: params[1], config: params[2] });
      }
    },
    lastId() { return channels.at(-1)?.id || null; }
  };
}

function service() {
  const db = buildChannelsDb();
  const channels = createChannelsService({ db, key: crypto.randomBytes(32), logs: quietLogs, events: { emit() {} } });
  return { db, channels };
}

function withFetch(handler, fn) {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, options) => { calls.push({ url, options }); return handler(url, options); };
  return Promise.resolve(fn(calls)).finally(() => { global.fetch = original; });
}

test('يرفض إنشاء قناة WhatsApp Cloud بدون معرّف الرقم أو التوكن', () => {
  const { channels } = service();
  assert.throws(() => channels.createChannel({ name: 'WA', type: 'whatsapp_cloud', config: {} }), /Phone Number ID/);
  assert.throws(() => channels.createChannel({ name: 'WA', type: 'whatsapp_cloud', config: { phoneNumberId: 'pn-1' } }), /Access Token/);
});

test('يحفظ بيانات Meta كاملة ويطبّعها ويخفي الأسرار', () => {
  const { db, channels } = service();
  const created = channels.createChannel({
    name: 'واتساب العالمية', type: 'whatsapp_cloud', status: 'active',
    config: {
      whatsappBusinessAccountId: ' 102290129340398 ',
      phoneNumberId: ' 106540352242922 ',
      displayPhoneNumber: '+967 777 000 111',
      accessToken: 'EAAG-token',
      verifyToken: 'verify-me',
      appSecret: 'app-secret',
      allowFreeText: false
    }
  });

  assert.strictEqual(created.config.phoneNumberId, '106540352242922');
  assert.strictEqual(created.config.whatsappBusinessAccountId, '102290129340398');
  assert.strictEqual(created.config.graphVersion, 'v20.0');
  assert.strictEqual(created.config.hasAccessToken, true);
  assert.strictEqual(created.config.hasVerifyToken, true);
  assert.strictEqual(created.config.hasAppSecret, true);
  assert.strictEqual(created.config.accessToken, undefined);
  assert.deepStrictEqual(created.config.metaWarnings, []);

  const stored = db.channels[0].config;
  assert.match(stored, /v1:/);
  assert.doesNotMatch(stored, /EAAG-token|verify-me|app-secret/);

  const internal = channels.getChannel(created.id, { includeSecrets: true });
  assert.strictEqual(internal.config.accessToken, 'EAAG-token');
  assert.strictEqual(internal.config.verifyToken, 'verify-me');
});

test('ينبّه على بيانات Meta الناقصة اللازمة للويب هوك', () => {
  const { channels } = service();
  const created = channels.createChannel({
    name: 'WA ناقصة', type: 'whatsapp_cloud',
    config: { phoneNumberId: 'pn-1', accessToken: 'token' }
  });
  assert.deepStrictEqual(created.config.metaWarnings, [
    'Verify Token غير مضبوط: لن يعمل التحقق من الويب هوك',
    'App Secret غير مضبوط: سيُرفض أي ويب هوك غير موقّع',
    'WABA ID غير مضبوط: لا يمكن إدارة القوالب والحساب'
  ]);
});

test('اختبار القناة يستخدم إصدار Graph المضبوط ويقرأ بيانات WABA', async () => {
  const { channels } = service();
  const created = channels.createChannel({
    name: 'WA', type: 'whatsapp_cloud', status: 'active',
    config: {
      whatsappBusinessAccountId: 'waba-9', phoneNumberId: 'pn-9',
      accessToken: 'tok', verifyToken: 'v', appSecret: 's', graphVersion: 'v22.0'
    }
  });

  await withFetch((url) => {
    if (url.includes('pn-9')) return { ok: true, json: async () => ({ verified_name: 'العالمية', display_phone_number: '+967 777', quality_rating: 'GREEN' }) };
    return { ok: true, json: async () => ({ id: 'waba-9', name: 'Alalamia WABA' }) };
  }, async (calls) => {
    const result = await channels.testChannel(created.id);
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /العالمية/);
    assert.match(result.message, /Alalamia WABA/);
    assert.strictEqual(result.details.graphVersion, 'v22.0');
    assert.strictEqual(result.details.wabaName, 'Alalamia WABA');
    assert.match(calls[0].url, /graph\.facebook\.com\/v22\.0\/pn-9/);
    assert.match(calls[1].url, /graph\.facebook\.com\/v22\.0\/waba-9/);
    assert.strictEqual(calls[0].options.headers.Authorization, 'Bearer tok');
  });
});

test('الإرسال يستخدم إصدار Graph المحفوظ', async () => {
  const { channels } = service();
  const created = channels.createChannel({
    name: 'WA', type: 'whatsapp_cloud', status: 'active',
    config: { phoneNumberId: 'pn-7', accessToken: 'tok', verifyToken: 'v', graphVersion: 'v21.0' }
  });
  const internal = channels.getChannel(created.id, { includeSecrets: true });

  await withFetch(() => ({ ok: true, json: async () => ({ messages: [{ id: 'wamid.1' }] }) }), async (calls) => {
    const sent = await channels.sendText(internal, '+967777000111', 'مرحبًا');
    assert.strictEqual(sent.sent, true);
    assert.strictEqual(sent.messageId, 'wamid.1');
    assert.match(calls[0].url, /graph\.facebook\.com\/v21\.0\/pn-7\/messages/);
  });
});

test('تعديل القناة بأسرار فارغة يبقي القيم المحفوظة ويرفض مسح المعرّف', () => {
  const { channels } = service();
  const created = channels.createChannel({
    name: 'WA', type: 'whatsapp_cloud', status: 'active',
    config: { phoneNumberId: 'pn-3', accessToken: 'tok-3', verifyToken: 'v-3', appSecret: 's-3' }
  });

  channels.updateChannel(created.id, {
    config: { phoneNumberId: 'pn-3', accessToken: '', verifyToken: '', appSecret: '', whatsappBusinessAccountId: 'waba-3' }
  });
  const internal = channels.getChannel(created.id, { includeSecrets: true });
  assert.strictEqual(internal.config.accessToken, 'tok-3');
  assert.strictEqual(internal.config.appSecret, 's-3');
  assert.strictEqual(internal.config.whatsappBusinessAccountId, 'waba-3');

  assert.throws(
    () => channels.updateChannel(created.id, { config: { phoneNumberId: '', accessToken: 'tok-3' } }),
    /Phone Number ID/
  );
});
