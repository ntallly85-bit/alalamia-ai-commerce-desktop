'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createKnowledgeLoader } = require('../src/ai-engine/knowledge-loader');

function makeTempConfigDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-kloader-'));
  const knowledgeDir = path.join(dir, 'knowledge');
  fs.mkdirSync(knowledgeDir, { recursive: true });
  return {
    dir,
    knowledgeDir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

test('loads default project prompt and knowledge markdown files', () => {
  const loader = createKnowledgeLoader();
  const data = loader.load();
  assert.ok(data.systemPrompt.length > 0);
  assert.ok(data.documents.some((d) => d.name === 'store-info.md'));
  assert.ok(data.documents.some((d) => d.name === 'policies.md'));
  const layer = loader.buildPromptLayer();
  assert.match(layer, /أسلوب خدمة العملاء/);
  assert.match(layer, /ملفات معرفة المتجر المعتمدة/);
});

test('caches unchanged files and reloads automatically on modification', async () => {
  const env = makeTempConfigDir();
  try {
    const promptPath = path.join(env.dir, 'system-prompt.md');
    const policyPath = path.join(env.knowledgeDir, 'policies.md');
    fs.writeFileSync(promptPath, 'نسخة أولى', 'utf8');
    fs.writeFileSync(policyPath, 'استرجاع 7 أيام', 'utf8');

    const loader = createKnowledgeLoader({ configDir: env.dir });

    const first = loader.load();
    assert.equal(first.reloaded, true);
    assert.equal(first.systemPrompt, 'نسخة أولى');
    assert.match(first.knowledgeText, /7 أيام/);

    // القراءة الثانية بدون تعديل تستخدم الكاش
    const second = loader.load();
    assert.equal(second.reloaded, false);

    // تعديل الملف مع ضمان اختلاف وقت التعديل (mtimeMs)
    const future = new Date(Date.now() + 2000);
    fs.writeFileSync(policyPath, 'استرجاع 14 يومًا', 'utf8');
    fs.utimesSync(policyPath, future, future);

    const third = loader.load();
    assert.equal(third.reloaded, true);
    assert.match(third.knowledgeText, /14 يومًا/);
  } finally {
    env.cleanup();
  }
});

test('handles missing prompt and knowledge directory gracefully', () => {
  const env = makeTempConfigDir();
  try {
    const missingLoader = createKnowledgeLoader({
      configDir: path.join(env.dir, 'does-not-exist')
    });
    const data = missingLoader.load();
    assert.equal(data.systemPrompt, '');
    assert.equal(data.documents.length, 0);
    assert.equal(data.knowledgeText, '');
    assert.equal(missingLoader.buildPromptLayer(), '');
  } finally {
    env.cleanup();
  }
});
