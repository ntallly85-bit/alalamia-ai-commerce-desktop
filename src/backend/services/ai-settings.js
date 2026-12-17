'use strict';

const { badRequest } = require('../../shared/errors');

const SETTING_KEY = 'ai.settings';
const TEST_LOG_KEY = 'ai.testLog';
const TEST_LOG_LIMIT = 20;

const LIMITS = Object.freeze({
  maxIterations: { min: 1, max: 12 },
  maxContextMessages: { min: 4, max: 100 },
  temperature: { min: 0, max: 2 },
  timeoutMs: { min: 5000, max: 600000 },
  retries: { min: 0, max: 3 },
  maxOutputTokens: { min: 0, max: 8192 }
});

function createAiSettingsService({ db, config }) {
  function defaults() {
    const base = config.ai || {};
    return {
      enabled: base.enabled !== false,
      provider: base.provider ?? 'auto',
      maxIterations: Number(base.maxIterations) || 6,
      maxContextMessages: Number(base.maxContextMessages) || 24,
      temperature: Number.isFinite(Number(base.temperature)) ? Number(base.temperature) : 0.3,
      timeoutMs: Number(base.timeoutMs) || 120000,
      retries: Number.isFinite(Number(base.retries)) ? Number(base.retries) : 1,
      maxOutputTokens: Number(base.maxOutputTokens) || 0
    };
  }

  function readStored() {
    try { return JSON.parse(db.getSetting(SETTING_KEY) || 'null') || {}; } catch { return {}; }
  }

  function providerIds() {
    return db.all('SELECT id FROM ai_providers ORDER BY id ASC').map((row) => row.id);
  }

  function normalizeProvider(value) {
    if (value === undefined) return undefined;
    const text = String(value).trim();
    if (!text || text === 'auto') return 'auto';
    const id = Number(text);
    if (!Number.isInteger(id) || id <= 0) throw badRequest('المزود الرئيسي يجب أن يكون auto أو رقم مزود مسجل');
    if (!providerIds().includes(id)) throw badRequest('المزود المحدد غير مسجل');
    return id;
  }

  function validate(patch, current) {
    const next = { ...current };
    if (patch.enabled !== undefined) next.enabled = patch.enabled === true || patch.enabled === 'true' || patch.enabled === 1 || patch.enabled === 'on';
    const provider = normalizeProvider(patch.provider);
    if (provider !== undefined) next.provider = provider;
    for (const [key, range] of Object.entries(LIMITS)) {
      if (patch[key] === undefined || patch[key] === null || patch[key] === '') continue;
      const value = Number(patch[key]);
      if (!Number.isFinite(value)) throw badRequest(`${key} يجب أن يكون رقمًا`);
      if (key !== 'temperature' && !Number.isInteger(value)) throw badRequest(`${key} يجب أن يكون عددًا صحيحًا`);
      if (value < range.min || value > range.max) throw badRequest(`${key} خارج النطاق المسموح (${range.min}–${range.max})`);
      next[key] = value;
    }
    return next;
  }

  function get() {
    return { ...defaults(), ...readStored() };
  }

  function apply() {
    const settings = get();
    // The agent and command center read config.ai directly, so persist the same
    // resolved values into the shared config object instead of duplicating rules.
    config.ai = { ...(config.ai || {}), ...settings };
    return settings;
  }

  function save(patch = {}) {
    const next = validate(patch, get());
    db.setSetting(SETTING_KEY, JSON.stringify(next));
    return apply();
  }

  function testLog() {
    try {
      const items = JSON.parse(db.getSetting(TEST_LOG_KEY) || '[]');
      return Array.isArray(items) ? items : [];
    } catch { return []; }
  }

  function recordTest(entry = {}) {
    const items = testLog();
    const record = {
      at: new Date().toISOString(),
      providerId: entry.providerId ?? null,
      provider: entry.provider || null,
      model: entry.model || null,
      deep: entry.deep === true,
      ok: entry.ok === true,
      latencyMs: Number.isFinite(Number(entry.latencyMs)) ? Number(entry.latencyMs) : null,
      error: entry.error ? String(entry.error).slice(0, 500) : null,
      steps: Array.isArray(entry.steps)
        ? entry.steps.slice(0, 8).map((step) => ({
          key: step.key || null,
          label: step.label || null,
          ok: step.ok === true ? true : step.ok === false ? false : null,
          latencyMs: Number.isFinite(Number(step.latencyMs)) ? Number(step.latencyMs) : null,
          detail: step.detail ? String(step.detail).slice(0, 300) : null
        }))
        : []
    };
    db.setSetting(TEST_LOG_KEY, JSON.stringify([record, ...items].slice(0, TEST_LOG_LIMIT)));
    return record;
  }

  function providerStatus() {
    const latest = new Map();
    for (const entry of testLog()) {
      if (entry.providerId == null || latest.has(entry.providerId)) continue;
      latest.set(entry.providerId, entry);
    }
    return latest;
  }

  /**
   * Seeds the local Ollama provider described by the installation only once,
   * and only when no provider exists. Discovery and tests still decide whether
   * the model is actually installed.
   */
  function seedLocalProvider() {
    if (db.getSetting('ai.provider.seeded')) return null;
    const count = db.get('SELECT COUNT(*) AS n FROM ai_providers')?.n || 0;
    let created = null;
    if (count === 0) {
      db.run(`INSERT INTO ai_providers (name, type, base_url, model, api_key, enabled, priority, params, created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`,
        ['Ollama المحلي', 'ollama', 'http://127.0.0.1:11434', 'qwen2.5:1.5b', null, 1, 1, null, new Date().toISOString()]);
      created = db.get('SELECT id FROM ai_providers WHERE id = ?', [db.lastId()])?.id || null;
    }
    db.setSetting('ai.provider.seeded', '1');
    return created;
  }

  apply();
  return { get, save, apply, defaults, testLog, recordTest, providerStatus, seedLocalProvider, limits: LIMITS, settingKey: SETTING_KEY };
}

module.exports = { createAiSettingsService, LIMITS, TEST_LOG_LIMIT };
