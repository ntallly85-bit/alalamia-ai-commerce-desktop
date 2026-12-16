'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeText, splitRequests, parseQuantity, analyzeMessage, createDialogueStore } = require('../src/ai-engine/dialogue');

function settingsDb() {
  const values = new Map();
  return { getSetting: (key) => values.get(key), setSetting: (key, value) => values.set(key, value) };
}

test('shared Arabic normalization preserves numeric values and understands quantity dialects', () => {
  assert.equal(normalizeText('أُرِيدُ ٣ قِطَعـة'), 'اريد 3 قطعه');
  assert.equal(parseQuantity('خليها ٣'), 3);
  assert.equal(parseQuantity('أريد قطعتين'), 2);
  assert.equal(parseQuantity('عدد ٥'), 5);
  assert.equal(parseQuantity('3 pieces'), 3);
  assert.equal(parseQuantity('٣ قطع'), 3);
  assert.equal(parseQuantity('المنتج الأول'), null);
  assert.equal(parseQuantity('الكميه 0'), 0); // Dispatcher, not the parser, must reject invalid values.
});

test('explicit composite requests split without splitting product names or SMS bodies', () => {
  assert.deepEqual(splitRequests('اعرض طلبات اليوم ثم حلل مبيعات الأسبوع'), ['اعرض طلبات اليوم', 'حلل مبيعات الأسبوع']);
  assert.deepEqual(splitRequests('اعرض المخزون وابحث عن منتجات'), ['اعرض المخزون', 'ابحث عن منتجات']);
  assert.deepEqual(splitRequests('أرسل SMS النص: مرحبا ثم شكرا'), ['أرسل SMS النص: مرحبا ثم شكرا']);
  assert.deepEqual(splitRequests('ابحث عن صابون وماء ورد'), ['ابحث عن صابون وماء ورد']);
});

test('analysis retains correction, selection, budget and Arabic period entities', () => {
  const result = analyzeMessage('لا، أقصد المنتج الثاني وخليها ٣ قطع');
  assert.equal(result.isCorrection, true);
  assert.equal(result.slots.selectionIndex, 1);
  assert.equal(result.slots.quantity, 3);
  assert.equal(analyzeMessage('ميزانيتي 200').slots.maxPrice, 200);
  assert.equal(analyzeMessage('اعرض آخر ١٤ يوم').slots.days, 14);
  assert.equal(analyzeMessage('تمام').isConfirmation, true);
  assert.equal(analyzeMessage('ابدأ من جديد').isReset, true);
});

test('persisted dialogue state survives service recreation and isolates roles, owners and sessions', () => {
  const db = settingsDb();
  const one = createDialogueStore({ db });
  const state = one.load('admin', 7, 'one');
  state.goal = 'زيادة المبيعات';
  state.slots.days = 7;
  one.save('admin', 7, 'one', state);
  const two = createDialogueStore({ db });
  assert.equal(two.load('admin', 7, 'one').goal, 'زيادة المبيعات');
  assert.equal(two.load('admin', 8, 'one').goal, null);
  assert.equal(two.load('customer', 7, 'one').goal, null);
  assert.equal(two.load('admin', 7, 'two').goal, null);
  const copy = two.load('admin', 7, 'one');
  copy.slots.days = 30;
  assert.equal(two.load('admin', 7, 'one').slots.days, 7);
});

test('expired state drops pending actions rather than resuming old intent silently', () => {
  const db = settingsDb();
  const store = createDialogueStore({ db, ttlMs: 1000 });
  const state = store.load('admin', 1);
  state.pending = { capability: 'store.products.archive', params: { id: 2 } };
  store.save('admin', 1, 'default', state);
  const original = db.getSetting('dialogue.v1:admin:1:default');
  const expired = JSON.parse(original);
  expired.updatedAt = new Date(Date.now() - 2000).toISOString();
  db.setSetting('dialogue.v1:admin:1:default', JSON.stringify(expired));
  assert.equal(store.load('admin', 1).expired, true);
  assert.equal(store.load('admin', 1).pending, null);
});

test('messages on one context are serialized and failures do not poison its queue', async () => {
  const store = createDialogueStore({ db: settingsDb() });
  const seen = [];
  const first = store.run('customer', 1, 'default', async (state) => {
    await new Promise((resolve) => setTimeout(resolve, 15));
    state.slots.quantity = 2;
    store.save('customer', 1, 'default', state);
    seen.push('first');
  });
  const second = store.run('customer', 1, 'default', async (state) => {
    assert.equal(state.slots.quantity, 2);
    seen.push('second');
    throw new Error('expected failure');
  });
  await first;
  await assert.rejects(second, /expected failure/);
  await store.run('customer', 1, 'default', () => seen.push('third'));
  assert.deepEqual(seen, ['first', 'second', 'third']);
});

test('reset clears only its own context and bounded history truncates oversized turns', () => {
  const store = createDialogueStore({ db: settingsDb() });
  for (const owner of [1, 2]) {
    const state = store.load('customer', owner);
    state.slots.quantity = owner;
    state.history = Array.from({ length: 80 }, (_, i) => ({ role: 'user', text: 'x'.repeat(4500), i }));
    assert.throws(() => store.save('customer', owner, 'default', state), /too large/);
    state.history = Array.from({ length: 80 }, (_, i) => ({ role: 'user', text: `turn-${i}`, i }));
    store.save('customer', owner, 'default', state);
  }
  assert.equal(store.load('customer', 1).history.length, 60);
  assert.equal(store.load('customer', 1).history[0].i, 20);
  store.reset('customer', 1);
  assert.deepEqual(store.load('customer', 1).slots, {});
  assert.equal(store.load('customer', 2).slots.quantity, 2);
  assert.throws(() => store.load('root', 1), /scope/);
});
