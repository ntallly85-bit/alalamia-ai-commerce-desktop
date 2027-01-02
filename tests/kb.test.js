'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const { createKbService } = require('../src/backend/services/kb');

function makeKb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-kb-'));
  return new Database(dir).init().then((db) => {
  const kb = createKbService({ db, logs: { info() {}, warn() {}, error() {} } });
  return { db, kb, dir };
  });
}

test('KB: إنشاء مدخل ونشره واسترجاعه بسؤال العميل', async () => {
  const { db, kb } = await makeKb();
  try {
    const entry = kb.createEntry({
      category: 'usage',
      subcategory: 'شوكو',
      title: 'شوكو — طريقة الاستخدام',
      questionVariants: ['كيف أستخدم شوكو؟', 'طريقة استخدام شوكو'],
      keywords: ['شوكو', 'استخدام'],
      answer: 'يُستخدم شوكو مرة يوميًا بعد الأكل.',
      status: 'published',
    }, { username: 'admin' });
    assert.ok(entry.id > 0);
    assert.deepStrictEqual(entry.questionVariants, ['كيف أستخدم شوكو؟', 'طريقة استخدام شوكو']);

    const hits = kb.retrieve('كيف أستخدم شوكو؟');
    assert.ok(hits.length >= 1);
    assert.strictEqual(hits[0].title, 'شوكو — طريقة الاستخدام');
    assert.match(kb.promptBlock('كيف أستخدم شوكو؟'), /مرة يوميًا/);

    const list = kb.listEntries({ category: 'usage', status: 'published' });
    assert.strictEqual(list.total, 1);
    assert.strictEqual(kb.stats().total, 1);
    assert.strictEqual(kb.stats().questions, 2);
  } finally {
    db.close();
  }
});

test('KB: المسودة لا تظهر في الاسترجاع حتى تُنشر، والأرشفة تخفيها', async () => {
  const { db, kb } = await makeKb();
  try {
    const draft = kb.createEntry({
      category: 'contra', title: 'شوكو — الموانع',
      questionVariants: ['هل شوكو مسموح للحوامل؟'],
      answer: 'لا يُستخدم أثناء الحمل.',
      status: 'draft',
    });
    assert.strictEqual(kb.retrieve('هل شوكو مسموح للحوامل؟').length, 0);

    kb.publishEntry(draft.id);
    assert.ok(kb.retrieve('هل شوكو مسموح للحوامل؟').length >= 1);

    kb.archiveEntry(draft.id);
    assert.strictEqual(kb.retrieve('هل شوكو مسموح للحوامل؟').length, 0);
    assert.strictEqual(kb.getEntry(draft.id).status, 'archived');
  } finally {
    db.close();
  }
});

test('KB: التحديث يزيد الإصدار ويبقي البحث محدثًا عبر FTS', async () => {
  const { db, kb } = await makeKb();
  try {
    const entry = kb.createEntry({
      category: 'shipping', title: 'الشحن لصنعاء',
      answer: 'الشحن داخل صنعاء خلال 24 ساعة.',
    });
    const updated = kb.updateEntry(entry.id, { answer: 'الشحن داخل صنعاء خلال يومين.' });
    assert.strictEqual(updated.version, 2);
    const hits = kb.retrieve('كم مدة الشحن لصنعاء؟');
    assert.ok(hits.length >= 1);
    assert.match(hits[0].answer, /يومين/);
  } finally {
    db.close();
  }
});

test('KB: الاستيراد والتصدير ورفض الفئات غير الصالحة', async () => {
  const { db, kb } = await makeKb();
  try {
    const result = kb.importEntries([
      { category: 'faq', title: 'ساعات العمل', answer: 'السبت إلى الخميس 9 صباحًا حتى 9 مساءً.' },
      { category: 'invalid', title: 'خاطئ', answer: 'x' },
    ]);
    assert.strictEqual(result.created, 1);
    assert.strictEqual(result.failed, 1);
    assert.strictEqual(kb.exportEntries().length, 1);
    assert.throws(() => kb.createEntry({ category: 'nope', title: 'x', answer: 'y' }), /الفئة/);
  } finally {
    db.close();
  }
});

test('KB: انتهاء فترة السريان يخفي المدخل من الاسترجاع', async () => {
  const { db, kb } = await makeKb();
  try {
    kb.createEntry({
      category: 'general', title: 'عرض مؤقت',
      questionVariants: ['عرض خاص'],
      answer: 'عرض منتهٍ.',
      effectiveTo: '2000-01-01T00:00:00.000Z',
    });
    assert.strictEqual(kb.retrieve('عرض خاص').length, 0);
  } finally {
    db.close();
  }
});
