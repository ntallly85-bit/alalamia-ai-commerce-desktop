'use strict';

const { now } = require('../db');
const security = require('../security');
const { ROLES, LOG_LEVELS } = require('../../shared/constants');
const { badRequest, notFound, conflict, forbidden, AppError, ERROR_CODES } = require('../../shared/errors');
const { publicEmployee } = require('./auth');

function createAdminService({ db, config, key, logs, events }) {
  function listEmployees() {
    return db.all(
      `SELECT e.*,
        (SELECT COUNT(*) FROM conversations WHERE assignee_id = e.id AND status != 'closed') AS active_conversations
       FROM employees e ORDER BY e.id ASC`
    ).map((row) => ({ ...publicEmployee(row), activeConversations: row.active_conversations }));
  }

  function getEmployee(id) {
    const row = db.get('SELECT * FROM employees WHERE id = ?', [id]);
    if (!row) throw notFound('الموظف غير موجود');
    return publicEmployee(row);
  }

  function createEmployee({ name, username, password, role, phone }, actor) {
    if (!name || !username || !password) throw badRequest('الاسم واسم المستخدم وكلمة المرور مطلوبة');
    if (!ROLES[role]) throw badRequest('الدور غير صالح');
    if (String(password).length < 8) throw badRequest('كلمة المرور يجب أن تكون 8 أحرف على الأقل');
    const uname = String(username).trim().toLowerCase();
    if (db.get('SELECT id FROM employees WHERE username = ?', [uname])) throw conflict('اسم المستخدم مستخدم بالفعل');
    db.run(
      'INSERT INTO employees (name, username, password_hash, role, status, phone, created_at) VALUES (?,?,?,?,?,?,?)',
      [name, uname, security.hashPassword(password), role, 'active', phone || null, now()]
    );
    const id = db.lastId();
    logs.info('employees', 'إنشاء موظف', { id, by: actor?.id });
    return getEmployee(id);
  }

  function updateEmployee(id, patch, actor) {
    const employee = db.get('SELECT * FROM employees WHERE id = ?', [id]);
    if (!employee) throw notFound('الموظف غير موجود');
    if (patch.role && !ROLES[patch.role]) throw badRequest('الدور غير صالح');
    if (employee.role === 'admin' && patch.role && patch.role !== 'admin') {
      const admins = db.get("SELECT COUNT(*) AS n FROM employees WHERE role = 'admin' AND status = 'active'");
      if (admins.n <= 1) throw forbidden('لا يمكن تغيير دور آخر مدير نشط');
    }
    if (employee.role === 'admin' && patch.status === 'disabled') {
      const admins = db.get("SELECT COUNT(*) AS n FROM employees WHERE role = 'admin' AND status = 'active'");
      if (admins.n <= 1) throw forbidden('لا يمكن تعطيل آخر مدير نشط');
    }
    if (actor && actor.id === id && patch.status === 'disabled') throw forbidden('لا يمكن تعطيل حسابك الحالي');
    db.run(
      'UPDATE employees SET name = ?, role = ?, status = ?, phone = ? WHERE id = ?',
      [patch.name ?? employee.name, patch.role ?? employee.role, patch.status ?? employee.status, patch.phone ?? employee.phone, id]
    );
    if (patch.status === 'disabled') db.run('DELETE FROM sessions WHERE employee_id = ?', [id]);
    logs.info('employees', 'تعديل موظف', { id, by: actor?.id });
    return getEmployee(id);
  }

  function resetPassword(id, actor) {
    const employee = db.get('SELECT * FROM employees WHERE id = ?', [id]);
    if (!employee) throw notFound('الموظف غير موجود');
    const password = security.randomPassword(14);
    db.run('UPDATE employees SET password_hash = ? WHERE id = ?', [security.hashPassword(password), id]);
    db.run('DELETE FROM sessions WHERE employee_id = ?', [id]);
    logs.info('employees', 'إعادة تعيين كلمة مرور', { id, by: actor?.id });
    return { password };
  }

  function roles() {
    return Object.entries(ROLES).map(([key, label]) => ({ key, label }));
  }

  function getGeneralSettings() {
    const saved = readJsonSetting('general') || {};
    return {
      autoStart: !!saved.autoStart,
      minimizeToTray: saved.minimizeToTray !== false,
      language: 'ar'
    };
  }

  function updateGeneralSettings(patch) {
    const current = getGeneralSettings();
    const next = {
      autoStart: patch.autoStart !== undefined ? !!patch.autoStart : current.autoStart,
      minimizeToTray: patch.minimizeToTray !== undefined ? !!patch.minimizeToTray : current.minimizeToTray,
      language: 'ar'
    };
    db.setSetting('general', JSON.stringify(next));
    events.emit('settings.general', next);
    return next;
  }

  function getConnectionSettings() {
    const saved = readJsonSetting('store.connection') || {};
    const merged = { ...config.store, ...saved };
    return {
      baseUrl: merged.baseUrl,
      apiVersion: merged.apiVersion,
      keyId: merged.keyId,
      timeoutMs: merged.timeoutMs,
      retry: merged.retry,
      healthIntervalSec: merged.healthIntervalSec,
      hasSecret: !!db.getSetting('store.secret')
    };
  }

  function updateConnectionSettings(patch) {
    const current = getConnectionSettings();
    const next = {
      baseUrl: patch.baseUrl !== undefined ? String(patch.baseUrl).trim() : current.baseUrl,
      apiVersion: patch.apiVersion || current.apiVersion,
      keyId: patch.keyId !== undefined ? String(patch.keyId).trim() || current.keyId : current.keyId,
      timeoutMs: Number(patch.timeoutMs) || current.timeoutMs,
      retry: patch.retry || current.retry,
      healthIntervalSec: Number(patch.healthIntervalSec) || current.healthIntervalSec
    };
    if (!/^https:\/\//.test(next.baseUrl) && !/^http:\/\/127\.0\.0\.1/.test(next.baseUrl)) {
      throw badRequest('يجب استخدام HTTPS (يُسمح بـ HTTP محلي فقط للاختبار)');
    }
    db.setSetting('store.connection', JSON.stringify(next));
    // Pasted secrets often carry a trailing newline or spaces, which silently breaks the HMAC.
    const secret = patch.secret !== undefined ? String(patch.secret).trim() : '';
    if (secret) {
      db.setSetting('store.secret', security.encryptSecret(secret, key), true);
    }
    events.emit('settings.connection', next);
    logs.info('settings', 'تحديث إعدادات الاتصال', { baseUrl: next.baseUrl, keyId: next.keyId });
    return getConnectionSettings();
  }

  function hasStoreSecret() {
    return !!db.getSetting('store.secret');
  }

  function getStoreSecret() {
    const encrypted = db.getSetting('store.secret');
    if (!encrypted) return null;
    const secret = key ? security.decryptSecret(encrypted, key) : null;
    if (!secret) {
      throw new AppError(
        ERROR_CODES.STORE_SECRET_UNREADABLE,
        'تعذر فك تشفير سر الجسر: مفتاح التشفير المحلي مفقود أو تغيّر. أعد إدخال السر مرة واحدة من الإعدادات ← الاتصال والمتجر.',
        500
      );
    }
    return secret;
  }

  function listAiProviders(includeSecrets = false) {
    return db.all('SELECT * FROM ai_providers ORDER BY priority ASC, id ASC').map((row) => ({
      id: row.id,
      name: row.name,
      type: row.type,
      baseUrl: row.base_url,
      model: row.model,
      enabled: !!row.enabled,
      priority: row.priority,
      params: row.params ? safeJson(row.params) : null,
      hasApiKey: !!row.api_key,
      apiKey: includeSecrets ? security.decryptSecret(row.api_key, key) : undefined,
      createdAt: row.created_at
    }));
  }

  function saveAiProvider(payload) {
    if (!payload.name || !payload.type) throw badRequest('اسم المزود ونوعه مطلوبان');
    if (!['ollama', 'openai_compatible'].includes(payload.type)) throw badRequest('نوع المزود غير مدعوم');
    const encryptedKey = payload.apiKey ? security.encryptSecret(payload.apiKey, key) : null;
    if (payload.id) {
      const existing = db.get('SELECT * FROM ai_providers WHERE id = ?', [payload.id]);
      if (!existing) throw notFound('المزود غير موجود');
      db.run(
        'UPDATE ai_providers SET name=?, type=?, base_url=?, model=?, api_key=?, enabled=?, priority=?, params=? WHERE id=?',
        [payload.name, payload.type, payload.baseUrl || null, payload.model || null,
          encryptedKey || existing.api_key, payload.enabled ? 1 : 0, Number(payload.priority) || 10,
          payload.params ? JSON.stringify(payload.params) : existing.params, payload.id]
      );
      events.emit('ai.providers');
      return listAiProviders().find((p) => p.id === payload.id);
    }
    db.run(
      'INSERT INTO ai_providers (name, type, base_url, model, api_key, enabled, priority, params, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [payload.name, payload.type, payload.baseUrl || null, payload.model || null, encryptedKey,
        payload.enabled ? 1 : 0, Number(payload.priority) || 10,
        payload.params ? JSON.stringify(payload.params) : null, now()]
    );
    events.emit('ai.providers');
    return listAiProviders().find((p) => p.id === db.lastId());
  }

  function deleteAiProvider(id) {
    db.run('DELETE FROM ai_providers WHERE id = ?', [id]);
    events.emit('ai.providers');
  }

  function listLogs({ level, source, limit = 100, offset = 0 } = {}) {
    const where = [];
    const params = [];
    if (level && LOG_LEVELS.includes(level)) { where.push('level = ?'); params.push(level); }
    if (source) { where.push('source = ?'); params.push(source); }
    const items = db.all(
      `SELECT * FROM logs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, Number(limit), Number(offset)]
    ).map((row) => ({ ...row, meta: row.meta ? safeJson(row.meta) : null }));
    const total = db.get(`SELECT COUNT(*) AS n FROM logs ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`, params);
    return { items, total: total?.n || 0 };
  }

  function reportSummary(days = 7) {
    const start = new Date(Date.now() - (days - 1) * 86400000);
    start.setHours(0, 0, 0, 0);
    const daily = [];
    for (let i = 0; i < days; i += 1) {
      const from = new Date(start.getTime() + i * 86400000);
      const to = new Date(from.getTime() + 86400000);
      daily.push({
        date: from.toISOString().slice(0, 10),
        conversations: db.get('SELECT COUNT(*) AS n FROM conversations WHERE created_at >= ? AND created_at < ?', [from.toISOString(), to.toISOString()])?.n || 0,
        messages: db.get('SELECT COUNT(*) AS n FROM messages WHERE created_at >= ? AND created_at < ?', [from.toISOString(), to.toISOString()])?.n || 0,
        aiReplies: db.get("SELECT COUNT(*) AS n FROM messages WHERE role = 'assistant' AND created_at >= ? AND created_at < ?", [from.toISOString(), to.toISOString()])?.n || 0,
        customers: db.get('SELECT COUNT(*) AS n FROM customers WHERE created_at >= ? AND created_at < ?', [from.toISOString(), to.toISOString()])?.n || 0
      });
    }
    const channels = db.all(
      `SELECT ch.name, COUNT(c.id) AS conversations FROM channels ch
       LEFT JOIN conversations c ON c.channel_id = ch.id GROUP BY ch.id ORDER BY conversations DESC`
    );
    const employees = db.all(
      `SELECT e.name, COUNT(c.id) AS assigned FROM employees e
       LEFT JOIN conversations c ON c.assignee_id = e.id AND c.status != 'closed' GROUP BY e.id`
    );
    return { days, daily, channels, employees };
  }

  function reportCsv(days = 7) {
    const report = reportSummary(days);
    const rows = [['التاريخ', 'المحادثات', 'الرسائل', 'الردود الآلية', 'العملاء']];
    report.daily.forEach((row) => rows.push([row.date, row.conversations, row.messages, row.aiReplies, row.customers]));
    return `\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
  }

  function listAiPrompts() {
    const config = readJsonSetting('ai.prompts') || { active: 1, versions: [] };
    const versions = config.versions || [];
    return { active: versions.some((row) => row.version === config.active) ? config.active : null, versions };
  }

  function saveAiPrompt({ content, version, activate }) {
    if (!content || String(content).trim().length < 20) throw badRequest('تعليمات AI قصيرة جدًا');
    const current = listAiPrompts();
    const isNew = !Number(version);
    const nextVersion = Number(version) || (current.versions.reduce((max, row) => Math.max(max, Number(row.version) || 0), 0) + 1);
    const item = { version: nextVersion, content: String(content).trim().slice(0, 20000), updatedAt: now() };
    const versions = [...current.versions.filter((row) => row.version !== nextVersion), item].sort((a, b) => b.version - a.version).slice(0, 20);
    // Only one version is active at a time: saving a new version activates it unless
    // the caller explicitly asks to keep the previous one active.
    const keepActive = activate === false || (activate === undefined && !isNew && current.active !== nextVersion);
    const active = keepActive ? current.active : nextVersion;
    db.setSetting('ai.prompts', JSON.stringify({ active, versions }));
    logs.info('ai', 'حفظ إصدار تعليمات AI', { version: nextVersion, active });
    return listAiPrompts();
  }

  function activateAiPrompt(version) {
    const current = listAiPrompts();
    if (!current.versions.some((row) => row.version === Number(version))) throw notFound('إصدار التعليمات غير موجود');
    db.setSetting('ai.prompts', JSON.stringify({ active: Number(version), versions: current.versions }));
    logs.info('ai', 'تفعيل إصدار تعليمات AI', { version: Number(version) });
    return listAiPrompts();
  }

  function getActiveAiPrompt() {
    const current = listAiPrompts();
    return current.versions.find((row) => row.version === current.active)?.content || null;
  }

  function getActiveAiPromptInfo() {
    const current = listAiPrompts();
    const active = current.versions.find((row) => row.version === current.active) || null;
    return {
      active: current.active || null,
      content: active?.content || null,
      updatedAt: active?.updatedAt || null,
      count: current.versions.length
    };
  }

  function getAiPersona() {
    return readJsonSetting('ai.persona') || { language: 'ar', dialect: 'fusha', tone: 'professional', verbosity: 'concise', customerRules: 'لا تخترع الأسعار أو المخزون أو مواصفات المنتجات.' };
  }

  function saveAiPersona(patch) {
    const current = getAiPersona();
    const next = {
      language: 'ar',
      dialect: ['fusha', 'sanaani', 'adeni', 'gulf', 'egyptian', 'levantine'].includes(patch.dialect) ? patch.dialect : current.dialect,
      tone: ['professional', 'friendly', 'formal'].includes(patch.tone) ? patch.tone : current.tone,
      verbosity: ['concise', 'balanced', 'detailed'].includes(patch.verbosity) ? patch.verbosity : current.verbosity,
      customerRules: String(patch.customerRules ?? current.customerRules).trim().slice(0, 5000)
    };
    db.setSetting('ai.persona', JSON.stringify(next));
    logs.info('ai', 'تحديث شخصية مساعد AI', { dialect: next.dialect, tone: next.tone, verbosity: next.verbosity });
    return next;
  }

  function readJsonSetting(key) {
    const raw = db.getSetting(key);
    if (!raw) return null;
    return safeJson(raw);
  }

  function safeJson(value) {
    try { return JSON.parse(value); } catch { return value; }
  }

  return {
    listEmployees, getEmployee, createEmployee, updateEmployee, resetPassword, roles,
    getGeneralSettings, updateGeneralSettings, getConnectionSettings, updateConnectionSettings,
    getStoreSecret, hasStoreSecret, listAiProviders, saveAiProvider, deleteAiProvider,
    listLogs, reportSummary, reportCsv, listAiPrompts, saveAiPrompt, activateAiPrompt, getActiveAiPrompt, getActiveAiPromptInfo, getAiPersona, saveAiPersona
  };
}

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

module.exports = { createAdminService };
