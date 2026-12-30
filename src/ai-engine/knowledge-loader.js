'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_CONFIG_DIR = path.join(__dirname, '..', '..', 'config');

/**
 * محمّل ملفات الشخصية والمعرفة (Markdown) مع كاش وإعادة تحميل تلقائية عند تغيّر mtimeMs.
 * لا يُلقي خطأ إذا كان أي ملف مفقودًا أو غير قابل للقراءة.
 */
function createKnowledgeLoader({
  configDir = DEFAULT_CONFIG_DIR,
  promptFile = null,
  knowledgeDir = null,
  maxChars = 12000
} = {}) {
  const resolvedPromptFile = promptFile || path.join(configDir, 'system-prompt.md');
  const resolvedKnowledgeDir = knowledgeDir || path.join(configDir, 'knowledge');

  // كاش الملفات: مسار الملف -> { mtimeMs, size, content }
  const fileCache = new Map();

  function readCachedFile(filePath) {
    let stat;
    try {
      stat = fs.statSync(filePath);
      if (!stat.isFile()) return null;
    } catch {
      fileCache.delete(filePath);
      return null;
    }

    const cached = fileCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return { content: cached.content, reloaded: false };
    }

    try {
      const content = fs.readFileSync(filePath, 'utf8').trim();
      fileCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, content });
      return { content, reloaded: true };
    } catch {
      fileCache.delete(filePath);
      return null;
    }
  }

  function listKnowledgeFiles() {
    try {
      if (!fs.existsSync(resolvedKnowledgeDir)) return [];
      return fs.readdirSync(resolvedKnowledgeDir)
        .filter((name) => name.toLowerCase().endsWith('.md'))
        .sort()
        .map((name) => path.join(resolvedKnowledgeDir, name));
    } catch {
      return [];
    }
  }

  function load() {
    let reloaded = false;

    const promptEntry = readCachedFile(resolvedPromptFile);
    const systemPrompt = promptEntry?.content || '';
    if (promptEntry?.reloaded) reloaded = true;

    const knowledgeFiles = listKnowledgeFiles();
    const activeSet = new Set([resolvedPromptFile, ...knowledgeFiles]);
    for (const key of fileCache.keys()) {
      if (!activeSet.has(key)) fileCache.delete(key);
    }

    const documents = [];
    for (const filePath of knowledgeFiles) {
      const entry = readCachedFile(filePath);
      if (!entry || !entry.content) continue;
      if (entry.reloaded) reloaded = true;
      documents.push({
        name: path.basename(filePath),
        path: filePath,
        content: entry.content
      });
    }

    const knowledgeText = documents
      .map((doc) => `### ${doc.name}\n${doc.content}`)
      .join('\n\n')
      .slice(0, maxChars);

    return {
      systemPrompt,
      documents,
      knowledgeText,
      reloaded
    };
  }

  function buildPromptLayer() {
    const { systemPrompt, knowledgeText } = load();
    const parts = [];
    if (systemPrompt) {
      parts.push(`\n=== أسلوب خدمة العملاء (config/system-prompt.md) ===\n${systemPrompt}`);
    }
    if (knowledgeText) {
      parts.push(`\n=== ملفات معرفة المتجر المعتمدة (config/knowledge/) ===\n${knowledgeText}`);
    }
    return parts.join('\n');
  }

  function clearCache() {
    fileCache.clear();
  }

  return {
    load,
    buildPromptLayer,
    clearCache,
    promptFile: resolvedPromptFile,
    knowledgeDir: resolvedKnowledgeDir
  };
}

module.exports = { createKnowledgeLoader, DEFAULT_CONFIG_DIR };
