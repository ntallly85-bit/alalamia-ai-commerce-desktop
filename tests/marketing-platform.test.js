'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createStoreService } = require('../src/backend/services/store');

const quietLogs = { info() {}, warn() {}, error() {} };

function service() {
  const calls = [];
  const bridge = {
    request: async (action, payload) => {
      calls.push({ action, payload });
      return { data: { entity: payload.entity, items: [], total: 0 } };
    }
  };
  const store = createStoreService({ bridge, admin: {}, db: {}, logs: quietLogs, config: {} });
  return { store, calls };
}

test('حالة قاعدة منصة التسويق تُقرأ عبر إجراء الجسر marketing.status', async () => {
  const { store, calls } = service();
  const result = await store.marketingPlatformStatus();
  assert.strictEqual(calls[0].action, 'marketing.status');
  assert.strictEqual(result.source, 'قاعدة منصة التسويق');
});

test('قائمة كيان تمرر الكيان والحد ويقصّ الحد الأعلى إلى 100', async () => {
  const { store, calls } = service();
  await store.marketingPlatformList('templates', { status: 'active', limit: 5000 });
  assert.deepStrictEqual(calls[0], { action: 'marketing.list', payload: { entity: 'templates', limit: 100, status: 'active' } });
});

test('الحد الافتراضي 20 عند تمرير صفر ولا يُرسل مرشح الحالة إن كان فارغًا', async () => {
  const { store, calls } = service();
  await store.marketingPlatformList('campaigns', { status: '', limit: 0 });
  assert.deepStrictEqual(calls[0].payload, { entity: 'campaigns', limit: 20 });
});

test('الكيان غير المعروف يُرفض قبل الوصول إلى الجسر', async () => {
  const { store, calls } = service();
  await assert.rejects(() => store.marketingPlatformList('users', {}), /كيان منصة التسويق غير معروف/);
  assert.strictEqual(calls.length, 0);
});
