'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createMetaLeadsService } = require('../src/backend/services/meta-leads');

function service(data) {
  const calls = [];
  const bridge = {
    request: async (action, payload) => {
      calls.push({ action, payload });
      return { data };
    }
  };
  return { leads: createMetaLeadsService({ bridge }), calls };
}

test('قائمة العملاء المحتملين تُقرأ عبر الجسر وتُحوَّل لحقول عربية واضحة', async () => {
  const { leads, calls } = service({
    items: [{
      id: 7, leadgen_id: 'lg-1', page_id: 'p-1', form_id: 'f-1', ad_id: 'a-1',
      full_name: 'أحمد', email: 'a@b.com', phone: '967777000111',
      status: 'ready', error: null, created_time: '1767000000', created_at: '2026-12-30 10:00:00'
    }],
    total: 1,
    counts: [{ status: 'ready', n: 1 }],
    table_ready: true
  });

  const result = await leads.list({ status: 'ready', limit: 20 });
  assert.strictEqual(calls[0].action, 'meta.leads.list');
  assert.deepStrictEqual(calls[0].payload, { limit: 20, status: 'ready' });
  assert.strictEqual(result.items[0].fullName, 'أحمد');
  assert.strictEqual(result.items[0].leadgenId, 'lg-1');
  assert.strictEqual(result.items[0].status, 'ready');
  assert.strictEqual(result.total, 1);
  assert.deepStrictEqual(result.counts, [{ status: 'ready', n: 1 }]);
  assert.strictEqual(result.tableReady, true);
  assert.strictEqual(result.source, 'قاعدة منصة التسويق');
});

test('الحد الأقصى 200 والأدنى 1 ولا يُرسل مرشح حالة فارغ', async () => {
  const { leads, calls } = service({ items: [] });
  await leads.list({ limit: 5000 });
  assert.deepStrictEqual(calls[0].payload, { limit: 200 });
  await leads.list({ limit: 0, status: '' });
  assert.deepStrictEqual(calls[1].payload, { limit: 50 });
});

test('غياب الجدول يُعلن صراحة أن الجدول غير جاهز بدل الفشل', async () => {
  const { leads } = service({ items: [], total: 0, counts: [], table_ready: false });
  const result = await leads.list({});
  assert.strictEqual(result.tableReady, false);
  assert.deepStrictEqual(result.items, []);
});

test('أخطاء الجسر تُمرَّر للمتصل', async () => {
  const bridge = { request: async () => { throw new Error('تعذر الوصول إلى الجسر'); } };
  const leads = createMetaLeadsService({ bridge });
  await assert.rejects(() => leads.list({}), /تعذر الوصول إلى الجسر/);
});
