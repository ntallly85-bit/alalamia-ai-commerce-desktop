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
