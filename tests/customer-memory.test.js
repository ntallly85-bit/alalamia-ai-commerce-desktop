'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Database } = require('../src/backend/db');
const { createCustomerMemoryService } = require('../src/ai-engine/memory');

async function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-mem-'));
  const db = await new Database(dir).init();
  try {
    await fn(db);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('zero sensitive facts extracted across 50 conversations', async () => {
  await withDb(async (db) => {
    const memory = createCustomerMemoryService({ db });
    const sensitiveSamples = [
      'رقم البطاقة 4532-1111-2222-3333 وCVV 991',
      'كلمة المرور لحسابي هي Secret@1234',
      'رقم الهوية الوطنية 10293847560',
      'أعاني من مرض السكري وضغط الدم',
      'باسوورد البريد mypass999'
    ];
    for (let i = 0; i < 50; i += 1) {
      const phone = `+967777100${String(i).padStart(3, '0')}`;
      const sample = sensitiveSamples[i % sensitiveSamples.length];
      memory.extractAndSave({
        phone,
        messages: [
          { id: i + 1, role: 'user', content: `مرحبًا، أنا في صنعاء وأفضل اللون الأسود ومقاس L. ${sample}` }
        ]
      });
    }
    const sensitiveRows = db.all('SELECT * FROM customer_facts WHERE is_sensitive = 1');
    assert.equal(sensitiveRows.length, 0);
    const allFacts = db.all('SELECT fact_key, fact_value FROM customer_facts');
    for (const row of allFacts) {
      assert.doesNotMatch(row.fact_value, /4532|Secret@1234|10293847560|السكري|mypass999/i);
    }
  });
});

test('returning customer preference is recalled in >= 80% of cases and context builds in < 200ms', async () => {
  await withDb(async (db) => {
    const memory = createCustomerMemoryService({ db });
    const times = [];
    let recalled = 0;

    for (let i = 0; i < 20; i += 1) {
      const phone = `+967777200${String(i).padStart(3, '0')}`;
      memory.extractAndSave({
        phone,
        messages: [{ id: i + 1, role: 'user', content: 'أفضل اللون الأزرق ومقاس XL وتوصيل إلى عدن' }]
      });
      const start = performance.now();
      const ctx = memory.buildPromptContext({ phone });
      times.push(performance.now() - start);
      if (ctx && ctx.includes('الأزرق')) recalled += 1;
    }

    assert.ok(recalled / 20 >= 0.8, `Expected >= 80% recall, got ${recalled}/20`);
    const maxTime = Math.max(...times);
    assert.ok(maxTime < 200, `Expected <200ms overhead, got ${maxTime.toFixed(2)}ms`);
  });
});

test('recommend_products policy enforces 1 suggestion max, no repeat after decline, no angry/high-cart suggestions', async () => {
  await withDb(async (db) => {
    const memory = createCustomerMemoryService({ db });

    // Angry customer -> blocked
    const angry = memory.evaluateRecommendationPolicy({
      conversationId: 1,
      phone: '+967777300001',
      productId: 10,
      cartTotal: 50000,
      hasPurchaseIntent: true,
      isAngryOrComplaining: true
    });
    assert.equal(angry.allowed, false);

    // Cart > 200,000 -> blocked
    const highCart = memory.evaluateRecommendationPolicy({
      conversationId: 2,
      phone: '+967777300002',
      productId: 10,
      cartTotal: 250000,
      hasPurchaseIntent: true,
      isAngryOrComplaining: false
    });
    assert.equal(highCart.allowed, false);

    // Valid suggestion -> allowed once
    const first = memory.evaluateRecommendationPolicy({
      conversationId: 3,
      phone: '+967777300003',
      productId: 10,
      cartTotal: 40000,
      hasPurchaseIntent: true,
      isAngryOrComplaining: false
    });
    assert.equal(first.allowed, true);
    memory.recordRecommendation({ conversationId: 3, phone: '+967777300003', productId: 10, contextReason: 'accessory', cartTotal: 40000, status: 'suggested' });

    // Second suggestion in same conversation -> blocked (max 1 per conversation)
    const second = memory.evaluateRecommendationPolicy({
      conversationId: 3,
      phone: '+967777300003',
      productId: 11,
      cartTotal: 40000,
      hasPurchaseIntent: true,
      isAngryOrComplaining: false
    });
    assert.equal(second.allowed, false);

    // Declined product -> never repeated even in a new conversation
    memory.markRecommendationOutcome({ conversationId: 3, productId: 10, status: 'declined' });
    const repeatDeclined = memory.evaluateRecommendationPolicy({
      conversationId: 4,
      phone: '+967777300003',
      productId: 10,
      cartTotal: 40000,
      hasPurchaseIntent: true,
      isAngryOrComplaining: false
    });
    assert.equal(repeatDeclined.allowed, false);

    const stats = memory.analytics();
    assert.equal(stats.totalSuggested, 1);
    assert.ok('acceptanceRate' in stats);
    assert.ok('avgCartWithSuggestion' in stats);
    assert.ok('topProducts' in stats);
  });
});
