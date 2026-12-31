'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createOfflineEngine } = require('../src/ai-engine/offline');

function fakeTools() {
  return async (name, args) => {
    if (name === 'search_products') {
      return { total: 1, products: [{ id: 7, name: 'هاتف اختبار', unit_price: 100 }] };
    }
    if (name === 'get_cart') return { count: 0, items: [], subtotal: 0 };
    if (name === 'handoff_to_employee') return { status: 'handed_off' };
    return { echo: { name, args } };
  };
}

test('offline engine greets without inventing data', async () => {
  const engine = createOfflineEngine({ tools: fakeTools(), store: {} });
  const reply = await engine.reply('مرحبا');
  assert.match(reply.text, /العالمية/);
  assert.equal(reply.products.length, 0);
});

test('offline engine searches and returns real tool products', async () => {
  const engine = createOfflineEngine({ tools: fakeTools(), store: {} });
  const reply = await engine.reply('أبحث عن هاتف');
  assert.equal(reply.products.length, 1);
  assert.match(reply.text, /هاتف اختبار/);
});

test('offline engine explains empty cart and handoff', async () => {
  const engine = createOfflineEngine({ tools: fakeTools(), store: {} });
  const cart = await engine.reply('أريد إتمام الشراء');
  assert.match(cart.text, /فارغة/);
  const handoff = await engine.reply('أريد موظف');
  assert.equal(handoff.handoff, true);
});

test('offline engine routes clear complaints to a human with a summary', async () => {
  const calls = [];
  const tools = async (name, args) => {
    calls.push({ name, args });
    if (name === 'handoff_to_employee') return { status: 'handed_off' };
    return { echo: { name, args } };
  };
  const engine = createOfflineEngine({ tools, store: {} });
  const reply = await engine.reply('عندي شكوى، الطلب تأخر ولم يصل');
  assert.equal(reply.handoff, true);
  assert.match(reply.text, /شكواك/);
  const handoffCall = calls.find((c) => c.name === 'handoff_to_employee');
  assert.ok(handoffCall, 'expected a handoff tool call');
  assert.match(handoffCall.args.reason, /شكوى العميل/);
});

test('offline engine complaint preview does not perform a real handoff', async () => {
  let handoffs = 0;
  const tools = async (name) => {
    if (name === 'handoff_to_employee') { handoffs += 1; return { status: 'handed_off' }; }
    return {};
  };
  const engine = createOfflineEngine({ tools, store: {}, readOnly: true });
  const reply = await engine.reply('تجربة سيئة جدا، المنتج مكسور');
  assert.equal(handoffs, 0);
  assert.match(reply.text, /معاينة/);
});

test('offline engine simple price question is not treated as a complaint', async () => {
  const engine = createOfflineEngine({ tools: fakeTools(), store: {} });
  const reply = await engine.reply('كم سعر العسل؟');
  assert.notEqual(reply.handoff, true);
});
