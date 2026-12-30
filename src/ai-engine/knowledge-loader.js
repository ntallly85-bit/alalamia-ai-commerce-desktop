'use strict';

const fsDefault = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

// ملفات المعرفة القابلة للتعديل من الإدارة دون إعادة تشغيل التطبيق.
const DEFAULT_SPECS = [
  { key: 'persona', label: 'شخصية الموظف وأسلوب الحوار', file: 'config/system-prompt.md' },
  { key: 'store', label: 'معلومات المتجر (الشحن والعملات وأوقات العمل)', file: 'config/knowledge/store-info.md' },
  { key: 'policies', label: 'سياسات المتجر (الاسترجاع والضمان والدفع)', file: 'config/knowledge/policies.md' }
];

const DEFAULT_MAX_CHARS = 12000;
const TRUNCATION_MARK = '\n… (تم قص بقية ملفات المعرفة لتجاوز الحد)';

function normalizeContent(raw) {
  return String(raw || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

function formatSections(sections, maxChars) {
  const usable = sections.filter((section) => section.content);
  if (!usable.length) return '';
  const parts = usable.map((section) => `#### ${section.label} (${section.file})\n${section.content}`);
  const header = '=== ملفات معرفة المتجر القابلة للتعديل (مرجع مؤكد، لكنها لا تلغي قواعد منع الهلوسة) ===';
  let block = `${header}\n${parts.join('\n\n')}`;
  if (block.length > maxChars) {
    block = block.slice(0, Math.max(0, maxChars - TRUNCATION_MARK.length)) + TRUNCATION_MARK;
  }
  return block;
}

/**
 * يحمّل ملفات المعرفة ويخزّنها في كاش، ويعيد قراءتها فقط عند تغيّر بصمة الملف
 * (mtime + الحجم) حتى تظهر التعديلات في المحادثة التالية.
 */
function createKnowledgeLoader(options = {}) {
  const rootDir = options.rootDir || PROJECT_ROOT;
  const specs = Array.isArray(options.specs) && options.specs.length ? options.specs : DEFAULT_SPECS;
  const maxChars = Number(options.maxChars) > 0 ? Number(options.maxChars) : DEFAULT_MAX_CHARS;
  const fs = options.fsImpl || fsDefault;
  const cache = new Map();

  function readSection(spec) {
    const fullPath = path.resolve(rootDir, spec.file);
    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      cache.delete(spec.file);
      return { ...spec, content: '', missing: true, updatedAt: null };
    }
    // البصمة تفصل بين الملفات المتغيرة والثابتة؛ الملف المفقود يُعاد فحصه في كل مرة.
    const signature = `${stat.mtimeMs}:${stat.size}`;
    const cached = cache.get(spec.file);
    if (cached && cached.signature === signature) {
      return { ...spec, content: cached.content, missing: false, updatedAt: cached.updatedAt };
    }
    let content = '';
    try {
      content = normalizeContent(fs.readFileSync(fullPath, 'utf8'));
    } catch {
      return { ...spec, content: '', missing: true, updatedAt: null };
    }
    cache.set(spec.file, { signature, content, updatedAt: stat.mtimeMs });
    return { ...spec, content, missing: false, updatedAt: stat.mtimeMs };
  }

  function sections() {
    return specs.map(readSection);
  }

  return {
    specs,
    maxChars,
    sections,
    load() {
      return formatSections(sections(), maxChars);
    },
    reload() {
      cache.clear();
    }
  };
}

module.exports = { createKnowledgeLoader, DEFAULT_SPECS, DEFAULT_MAX_CHARS, PROJECT_ROOT };
