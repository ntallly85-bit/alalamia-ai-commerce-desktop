'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Database } = require('../src/backend/db');
const { normalizeQuestion, hashQuestion, isBlacklisted } = require('../src/ai-engine/faq-cache/normalize');
const { createFaqCache } = require('../src/ai-engine/faq-cache');

async function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-faq-'));
  const db = await new Database(dir).init();
  try {
    await fn(db);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('5 Arabic variations of the same question produce the exact same hash', () => {
  const variants = [
    'ما هي سياسة التوصيل؟',
    'ما هى سِياسَة التوصيل!!',
    'ما   هي سياسه  التوصيل؟',
    'مَا هِيَ سِيَاسَةُ التَّوْصِيل؟',
    'ما هي سياسة التوصيل...'
  ];
  const hashes = variants.map(hashQuestion);
  assert.equal(new Set(hashes).size, 1, `Expected 1 unique hash, got: ${variants.map(normalizeQuestion).join(' | ')}`);
});

test('100% rejection of blacklisted questions and low confidence answers', async () => {
  const sensitiveQuestions = [
    'عندي شكوى على الطلب',
    'أريد استرجاع المنتج',
    'هناك مشكلة في الدفع',
    'ظهر خطأ في التطبيق',
    'نسيت كلمة مرور حسابي',
    'هل أرسل بيانات بطاقة الائتمان؟',
    'أين طلبي رقم 123456؟',
    'حالة الطلب #99887'
  ];

  for (const q of sensitiveQuestions) {
    assert.equal(isBlacklisted(q), true, `Expected blacklisted: ${q}`);
  }

  await withDb(async (db) => {
    const cache = createFaqCache({ db });
    for (const q of sensitiveQuestions) {
      const saved = cache.store({ question: q, answer: 'رد تجريبي', confidence: 0.99 });
      assert.equal(saved, false, `Must never cache blacklisted question: ${q}`);
      assert.equal(cache.lookup(q).hit, false);
    }
    const lowConf = cache.store({ question: 'كم مدة الشحن؟', answer: 'يومان', confidence: 0.5 });
    assert.equal(lowConf, false, 'Must reject confidence < 0.7');
    assert.equal(cache.lookup('كم مدة الشحن؟').hit, false);
  });
});

test('exact hit and semantic hit (>= 0.92) work, and p95 latency is under 100ms', async () => {
  await withDb(async (db) => {
    const cache = createFaqCache({ db });
    const vec = [1, 0, 0, 0];
    assert.equal(
      cache.store({
        question: 'كم مدة التوصيل داخل صنعاء؟',
        answer: 'التوصيل داخل صنعاء خلال 24 ساعة.',
        source: 'knowledge_base',
        confidence: 0.95,
        sourceDocId: 10,
        embedding: vec
      }),
      true
    );

    // Exact hit
    const exact = cache.lookup('كم مده التوصيل داخل صنعاء؟');
    assert.equal(exact.hit, true);
    assert.equal(exact.matchType, 'exact');
    assert.equal(exact.answer, 'التوصيل داخل صنعاء خلال 24 ساعة.');

    // Semantic hit (cosine similarity ~0.99 > 0.92)
    const semantic = cache.lookup('خلال كم يصل الطلب داخل صنعاء؟', { embedding: [0.99, 0.1, 0, 0] });
    assert.equal(semantic.hit, true);
    assert.equal(semantic.matchType, 'semantic');

    // Semantic miss (orthogonal vector = 0.0 < 0.92)
    const miss = cache.lookup('ما هي طرق الدفع المتاحة؟', { embedding: [0, 1, 0, 0] });
    assert.equal(miss.hit, false);

    // p95 latency check over 100 cached lookups
    const times = [];
    for (let i = 0; i < 100; i += 1) {
      const start = performance.now();
      cache.lookup('كم مدة التوصيل داخل صنعاء؟');
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.floor(times.length * 0.95)];
    assert.ok(p95 < 100, `Expected p95 < 100ms, got ${p95.toFixed(2)}ms`);
  });
});

test('invalidation on doc.updated leaves zero stale entries', async () => {
  await withDb(async (db) => {
    const cache = createFaqCache({ db });
    cache.store({ question: 'ما هي أوقات العمل؟', answer: 'من 9 صباحًا حتى 9 مساءً', confidence: 0.9, sourceDocId: 42 });
    cache.store({ question: 'هل يوجد دفع عند الاستلام؟', answer: 'نعم متوفر', confidence: 0.9, sourceDocId: 42 });
    cache.store({ question: 'أين موقع المتجر؟', answer: 'صنعاء', confidence: 0.9, sourceDocId: 99 });

    const removed = cache.invalidateByDoc(42);
    assert.equal(removed, 2);
    assert.equal(cache.lookup('ما هي أوقات العمل؟').hit, false);
    assert.equal(cache.lookup('هل يوجد دفع عند الاستلام؟').hit, false);
    assert.equal(cache.lookup('أين موقع المتجر؟').hit, true);
  });
});

test('hit rate >= 30% on 200 simulated conversations and analytics exposes all 3 metrics', async () => {
  await withDb(async (db) => {
    const cache = createFaqCache({ db });
    const repeated = [
      'كم مدة التوصيل؟',
      'هل يوجد دفع عند الاستلام؟',
      'ما هي أوقات العمل؟',
      'هل التوصيل مجاني؟'
    ];
    for (const q of repeated) {
      cache.store({ question: q, answer: `إجابة: ${q}`, confidence: 0.95, source: 'ai' });
    }

    let hits = 0;
    for (let i = 0; i < 200; i += 1) {
      const question = i % 2 === 0 ? repeated[i % repeated.length] : `سؤال فريد رقم ${i} عن منتج خاص`;
      const result = cache.lookup(question);
      if (result.hit) {
        hits += 1;
      } else {
        cache.recordAiCall();
        if (i % 10 === 1) cache.recordUnanswered(question);
      }
    }
    const rate = hits / 200;
    assert.ok(rate >= 0.3, `Expected hit rate >= 30%, got ${(rate * 100).toFixed(1)}%`);

    const summary = cache.analytics();
    assert.ok(summary.daily.hitRate >= 0.3);
    assert.ok(Array.isArray(summary.topQuestions) && summary.topQuestions.length <= 20 && summary.topQuestions.length > 0);
    assert.ok(Array.isArray(summary.unanswered) && summary.unanswered.length > 0);
  });
});
