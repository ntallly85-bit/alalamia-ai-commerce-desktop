'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { Database } = require('../src/backend/db');
const { createConversionsApiService, sha256 } = require('../src/backend/services/conversions-api');

const quietLogs = { info() {}, warn() {}, error() {} };

async function fixture(t, responder) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-capi-'));
  const db = await new Database(dir).init();
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (responder) return responder(url, options);
    return { ok: true, json: async () => ({ events_received: 1, fbtrace_id: 'trace-1' }) };
  };
  const service = createConversionsApiService({ db, key: crypto.randomBytes(32), logs: quietLogs, fetchImpl });
  t.after(() => db.close());
  return { db, service, calls };
}

test('الإعداد الافتراضي غير مهيأ ويُفعّل فقط بـPixel ID والتوكن', async (t) => {
  const { service } = await fixture(t);
  const initial = service.getSettings();
  assert.strictEqual(initial.configured, false);
  assert.strictEqual(initial.enabled, false);
  assert.throws(() => service.saveSettings({ enabled: true, pixelId: '123456789' }), /Pixel ID وAccess Token/);
  assert.throws(() => service.saveSettings({ enabled: true, pixelId: 'abc', accessToken: 'tok' }), /Pixel ID/);

  const saved = service.saveSettings({ enabled: true, pixelId: '1234567890', accessToken: 'EAAG-secret', testEventCode: 'TEST12345', graphVersion: 'v22.0' });
  assert.strictEqual(saved.enabled, true);
  assert.strictEqual(saved.configured, true);
  assert.strictEqual(saved.hasAccessToken, true);
  assert.strictEqual(saved.accessToken, undefined);
  assert.strictEqual(saved.graphVersion, 'v22.0');
  assert.strictEqual(saved.testEventCode, 'TEST12345');

  const internal = service.getSettings();
  assert.strictEqual(internal.accessToken, undefined);
});

test('إرسال حدث يجزّئ البريد والهاتف ويضيف Test Event Code', async (t) => {
  const { service, calls } = await fixture(t);
  service.saveSettings({ enabled: true, pixelId: '1234567890', accessToken: 'EAAG-secret', testEventCode: 'TEST12345', graphVersion: 'v21.0' });

  const result = await service.sendEvent({
    eventName: 'Purchase',
    userData: { email: 'Customer@Example.com', phone: '+967 777 000 111' },
    customData: { value: 15000, currency: 'YER' },
    eventId: 'order-1024'
  });

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.eventsReceived, 1);
  assert.strictEqual(result.fbtraceId, 'trace-1');
  assert.strictEqual(result.testMode, true);

  assert.match(calls[0].url, /graph\.facebook\.com\/v21\.0\/1234567890\/events/);
  const body = JSON.parse(calls[0].options.body);
  assert.strictEqual(body.access_token, 'EAAG-secret');
  assert.strictEqual(body.test_event_code, 'TEST12345');
  const event = body.data[0];
  assert.strictEqual(event.event_name, 'Purchase');
  assert.strictEqual(event.event_id, 'order-1024');
  assert.strictEqual(event.action_source, 'website');
  assert.deepStrictEqual(event.user_data.em, [sha256('customer@example.com')]);
  assert.deepStrictEqual(event.user_data.ph, [sha256('967777000111')]);
  assert.strictEqual(event.user_data.email, undefined);
  assert.deepStrictEqual(event.custom_data, { value: 15000, currency: 'YER' });
  assert.ok(event.event_time > 0);
});

test('التكرار بنفس event_id لا يُرسل مرتين', async (t) => {
  const { service, calls } = await fixture(t);
  service.saveSettings({ enabled: true, pixelId: '1234567890', accessToken: 'EAAG-secret' });

  await service.sendEvent({ eventName: 'Purchase', userData: { phone: '967777000111' }, eventId: 'dup-1' });
  const again = await service.sendEvent({ eventName: 'Purchase', userData: { phone: '967777000111' }, eventId: 'dup-1' });
  assert.strictEqual(again.duplicate, true);
  assert.strictEqual(calls.length, 1);
});

test('الحدث غير المفعّل أو بلا معرّف مستخدم يُرفض قبل الاتصال', async (t) => {
  const { service, calls } = await fixture(t);
  await assert.rejects(() => service.sendEvent({ eventName: 'Purchase', userData: { phone: '967777000111' } }), /غير مفعّل/);

  service.saveSettings({ enabled: true, pixelId: '1234567890', accessToken: 'EAAG-secret' });
  await assert.rejects(() => service.sendEvent({ eventName: 'Purchase', userData: {} }), /معرّف مستخدم/);
  await assert.rejects(() => service.sendEvent({ eventName: 'bad name!', userData: { phone: '967777000111' } }), /اسم الحدث غير صالح/);
  assert.strictEqual(calls.length, 0);
});

test('فشل ميتا يُسجَّل في السجل ويُرفع كخطأ', async (t) => {
  const { service } = await fixture(t, async () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'Invalid parameter' } }) }));
  service.saveSettings({ enabled: true, pixelId: '1234567890', accessToken: 'EAAG-secret' });

  await assert.rejects(
    () => service.sendEvent({ eventName: 'Purchase', userData: { phone: '967777000111' }, customData: { value: 500, currency: 'YER' } }),
    /Invalid parameter/
  );
  const events = service.listEvents({ limit: 5 }).items;
  assert.strictEqual(events[0].status, 'failed');
  assert.match(events[0].error, /Invalid parameter/);
  assert.strictEqual(events[0].value, 500);
});

test('السجل يعيد الأحداث الناجحة والفاشلة بالترتيب الأحدث أولًا', async (t) => {
  const { service } = await fixture(t);
  service.saveSettings({ enabled: true, pixelId: '1234567890', accessToken: 'EAAG-secret' });
  await service.sendEvent({ eventName: 'ViewContent', userData: { externalId: 'guest-1' }, eventId: 'e-1' });
  await service.sendEvent({ eventName: 'AddToCart', userData: { externalId: 'guest-1' }, eventId: 'e-2' });
  const items = service.listEvents({ limit: 10 }).items;
  assert.deepStrictEqual(items.map((item) => item.eventName), ['AddToCart', 'ViewContent']);
  assert.ok(items.every((item) => item.status === 'sent'));
});
