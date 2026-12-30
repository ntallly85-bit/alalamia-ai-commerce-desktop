'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createKnowledgeLoader, DEFAULT_SPECS, PROJECT_ROOT } = require('../src/ai-engine/knowledge-loader');

function makeTempRoot(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-knowledge-'));
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

const SPECS = [
  { key: 'persona', label: 'الشخصية', file: 'config/system-prompt.md' },
  { key: 'store', label: 'المتجر', file: 'config/knowledge/store-info.md' },
  { key: 'policies', label: 'السياسات', file: 'config/knowledge/policies.md' }
];

test('يحمّل ملفات المعرفة الافتراضية للمشروع', () => {
  const loader = createKnowledgeLoader({ rootDir: PROJECT_ROOT });
  const block = loader.load();
  assert.match(block, /ملفات معرفة المتجر/);
  assert.match(block, /العالمية/);
  assert.match(block, /الدفع عند الاستلام/);
  assert.match(block, /الاسترجاع/);
});

test('يعرض الأقسام الموجودة فقط مع عناوينها', () => {
  const root = makeTempRoot({ 'config/knowledge/policies.md': '# سياسات\nالضمان سنة واحدة.' });
  const loader = createKnowledgeLoader({ rootDir: root, specs: SPECS });
  const sections = loader.sections();
  assert.strictEqual(sections.length, 3);
  assert.deepStrictEqual(sections.map((section) => section.missing), [true, true, false]);
  const block = loader.load();
  assert.match(block, /السياسات \(config\/knowledge\/policies\.md\)/);
  assert.doesNotMatch(block, /الشخصية \(/);
  assert.doesNotMatch(block, /المتجر \(/);
  assert.match(block, /الضمان سنة واحدة\./);
});

test('لا يرمي خطأ عند غياب كل الملفات ويعيد نصًا فارغًا', () => {
  const root = makeTempRoot();
  const loader = createKnowledgeLoader({ rootDir: root, specs: SPECS });
  assert.strictEqual(loader.load(), '');
});

test('يستخدم الكاش ولا يعيد قراءة الملف دون تغيير', () => {
  const root = makeTempRoot({ 'config/system-prompt.md': 'شخصية المتجر' });
  let reads = 0;
  const fsImpl = {
    statSync: fs.statSync,
    readFileSync: (...args) => {
      reads += 1;
      return fs.readFileSync(...args);
    }
  };
  const loader = createKnowledgeLoader({ rootDir: root, specs: SPECS, fsImpl });
  const first = loader.load();
  const second = loader.load();
  assert.strictEqual(first, second);
  assert.strictEqual(reads, 1);
});

test('يعيد التحميل تلقائيًا عند تعديل الملف', () => {
  const root = makeTempRoot({ 'config/system-prompt.md': 'الإصدار الأول' });
  const loader = createKnowledgeLoader({ rootDir: root, specs: SPECS });
  assert.match(loader.load(), /الإصدار الأول/);

  const target = path.join(root, 'config/system-prompt.md');
  fs.writeFileSync(target, 'الإصدار الثاني المعدّل');
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(target, future, future);

  const reloaded = loader.load();
  assert.match(reloaded, /الإصدار الثاني المعدّل/);
  assert.doesNotMatch(reloaded, /الإصدار الأول/);
});

test('يهمل ملفًا أنشئ بعد أول تحميل ثم يلتقطه عند ظهوره', () => {
  const root = makeTempRoot();
  const loader = createKnowledgeLoader({ rootDir: root, specs: SPECS });
  assert.strictEqual(loader.load(), '');
  const full = path.join(root, 'config/knowledge/store-info.md');
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, 'التوصيل داخل صنعاء يومان.');
  assert.match(loader.load(), /التوصيل داخل صنعاء يومان\./);
});

test('يقص النص عند تجاوز الحد الأقصى', () => {
  const root = makeTempRoot({ 'config/system-prompt.md': 'س'.repeat(500) });
  const loader = createKnowledgeLoader({ rootDir: root, specs: SPECS, maxChars: 120 });
  const block = loader.load();
  assert.ok(block.length <= 120, `الطول ${block.length} يتجاوز الحد`);
  assert.match(block, /تم قص بقية ملفات المعرفة/);
});

test('يزيل BOM ويوحّد أسطر Windows', () => {
  const root = makeTempRoot({ 'config/system-prompt.md': '\uFEFFسطر أول\r\nسطر ثاني\r\n' });
  const loader = createKnowledgeLoader({ rootDir: root, specs: SPECS });
  const [section] = loader.sections();
  assert.strictEqual(section.content, 'سطر أول\nسطر ثاني');
});

test('يعيد reload تصفير الكاش', () => {
  const root = makeTempRoot({ 'config/system-prompt.md': 'قديم' });
  const loader = createKnowledgeLoader({ rootDir: root, specs: SPECS });
  loader.load();
  const target = path.join(root, 'config/system-prompt.md');
  fs.writeFileSync(target, 'جديد');
  fs.utimesSync(target, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  loader.reload();
  assert.match(loader.load(), /جديد/);
});

test('agent.js يدمج طبقة المعرفة داخل buildSystemPrompt ويحتفظ بقواعد منع الهلوسة', () => {
  const source = fs.readFileSync(path.join(PROJECT_ROOT, 'src/ai-engine/agent.js'), 'utf8');
  assert.match(source, /require\('\.\/knowledge-loader'\)/);
  assert.match(source, /const knowledgeLoader = createKnowledgeLoader/);
  assert.match(source, /const fileKnowledge = knowledgeLoader\.load\(\)/);
  assert.match(source, /function verifyReplyText/);
  assert.match(source, /FINAL_RULES/);
  assert.strictEqual(DEFAULT_SPECS.length, 3);
});
