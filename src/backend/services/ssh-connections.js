'use strict';

const crypto = require('crypto');
const net = require('net');
const { Client } = require('ssh2');
const security = require('../security');
const { now } = require('../db');
const { badRequest, notFound, conflict, AppError, ERROR_CODES } = require('../../shared/errors');

const MAX_OUTPUT = 200 * 1024;
const STORED_OUTPUT = 4000;
const EXEC_TIMEOUT_MS = 20000;
const READY_TIMEOUT_MS = 15000;
const FRESH_MS = 10 * 60 * 1000;

// Read-only diagnostics. Anything else needs allowCustom plus an approval.
const ALLOWED_COMMANDS = [
  /^uptime$/,
  /^uname -a$/,
  /^whoami$/,
  /^df -h$/,
  /^free -m$/,
  /^node -v$/,
  /^npm -v$/,
  /^git --version$/,
  /^php -v$/,
  /^cat \/etc\/os-release$/,
  /^systemctl (?:status|is-active) [A-Za-z0-9_.@-]{1,64}$/,
  /^pm2 (?:list|status)$/,
  /^docker ps$/,
  /^ls -la(?: [\w./~-]{1,200})?$/
];

const DIAGNOSTICS = [
  { key: 'uptime', command: 'uptime', label: 'مدة التشغيل والحمل' },
  { key: 'system', command: 'uname -a', label: 'النظام والمعمارية' },
  { key: 'disk', command: 'df -h', label: 'مساحة القرص' },
  { key: 'memory', command: 'free -m', label: 'الذاكرة' }
];

function safeJson(value, fallback = null) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function fingerprintOf(key) {
  return `SHA256:${crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

function validateHost(value) {
  const host = String(value || '').trim();
  if (!host || host.length > 253) throw badRequest('عنوان المضيف غير صالح');
  if (/[\s/@\\]/.test(host) || host.includes('://')) throw badRequest('أدخل اسم المضيف أو IP فقط دون بروتوكول أو مستخدم');
  if (!/^[A-Za-z0-9.-]+$/.test(host) && !/^[0-9a-fA-F:]+$/.test(host)) throw badRequest('عنوان المضيف غير صالح');
  return host;
}

function validateCommand(command, allowCustom) {
  const text = String(command || '').trim();
  if (!text || text.length > 500) throw badRequest('الأمر مطلوب وبحد أقصى 500 حرف');
  if (/[\u0000-\u001f\u007f]/.test(text)) throw badRequest('الأمر يحتوي محارف غير مسموحة');
  if (ALLOWED_COMMANDS.some((pattern) => pattern.test(text))) return { command: text, allowlisted: true };
  if (!allowCustom) {
    throw badRequest('هذا الأمر ليس ضمن أوامر التشخيص المسموحة. فعّل «أوامر مخصصة» لهذا الاتصال لاستخدام أوامر أخرى بعد الموافقة.');
  }
  return { command: text, allowlisted: false };
}

function createSshConnectionsService({ db, key, logs } = {}) {
  function encrypt(value) {
    if (!value) return null;
    if (!key) throw new AppError(ERROR_CODES.CONFLICT, 'مفتاح التشفير المحلي غير متاح؛ لا يمكن حفظ بيانات اعتماد SSH', 409);
    return security.encryptSecret(value, key);
  }

  function decrypt(value) {
    if (!value) return null;
    return key ? security.decryptSecret(value, key) : null;
  }

  function row(id) {
    const item = db.get('SELECT * FROM ssh_connections WHERE id = ?', [Number(id)]);
    if (!item) throw notFound('اتصال SSH غير موجود');
    return item;
  }

  /** Never returns secrets, only their presence. */
  function present(item) {
    return {
      id: item.id,
      name: item.name,
      host: item.host,
      port: item.port,
      username: item.username,
      authType: item.auth_type,
      hasSecret: Boolean(item.secret_enc),
      hasPassphrase: Boolean(item.passphrase_enc),
      fingerprint: item.host_fingerprint || null,
      fingerprintTrusted: item.fingerprint_trusted === 1,
      enabled: item.enabled === 1,
      allowCustom: item.allow_custom === 1,
      status: item.status,
      lastTestAt: item.last_test_at || null,
      lastOkAt: item.last_ok_at || null,
      lastError: item.last_error || null,
      createdAt: item.created_at,
      updatedAt: item.updated_at
    };
  }

  function list() {
    return db.all('SELECT * FROM ssh_connections ORDER BY id ASC').map(present);
  }

  function get(id) {
    return present(row(id));
  }

  function save(payload = {}, id = null) {
    const current = id ? row(id) : null;
    const name = String(payload.name ?? current?.name ?? '').trim();
    if (!name || name.length > 80) throw badRequest('اسم الاتصال مطلوب وبحد أقصى 80 حرفًا');
    const host = validateHost(payload.host ?? current?.host);
    const port = Number(payload.port ?? current?.port ?? 22);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw badRequest('منفذ SSH غير صالح');
    const username = String(payload.username ?? current?.username ?? '').trim();
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(username)) throw badRequest('اسم المستخدم غير صالح');
    const authType = String(payload.authType ?? current?.auth_type ?? 'key');
    if (!['key', 'password'].includes(authType)) throw badRequest('طريقة المصادقة يجب أن تكون key أو password');
    const secret = typeof payload.secret === 'string' && payload.secret.length ? payload.secret : null;
    if (secret && secret.length > 20000) throw badRequest('بيانات الاعتماد أطول من المسموح');
    if (!current && !secret) throw badRequest('أدخل مفتاحًا خاصًا أو كلمة مرور للاتصال');
    const passphrase = typeof payload.passphrase === 'string' && payload.passphrase.length ? payload.passphrase : null;
    const enabled = payload.enabled === undefined ? (current ? current.enabled === 1 : true) : payload.enabled === true || payload.enabled === 1 || payload.enabled === 'true';
    const allowCustom = payload.allowCustom === undefined ? (current ? current.allow_custom === 1 : false) : payload.allowCustom === true || payload.allowCustom === 1 || payload.allowCustom === 'true';
    const timestamp = now();

    if (current) {
      const changedTarget = current.host !== host || current.port !== port || current.username !== username;
      db.run(
        `UPDATE ssh_connections SET name=?, host=?, port=?, username=?, auth_type=?, secret_enc=?, passphrase_enc=?,
          enabled=?, allow_custom=?, status=?, host_fingerprint=?, fingerprint_trusted=?, last_error=?, updated_at=? WHERE id=?`,
        [name, host, port, username, authType, secret ? encrypt(secret) : current.secret_enc, passphrase ? encrypt(passphrase) : current.passphrase_enc,
          enabled ? 1 : 0, allowCustom ? 1 : 0, changedTarget ? 'unknown' : current.status,
          changedTarget ? null : current.host_fingerprint, changedTarget ? 0 : current.fingerprint_trusted,
          changedTarget ? null : current.last_error, timestamp, current.id]
      );
      logs?.info('ssh', 'تحديث اتصال SSH', { connectionId: current.id, changedTarget });
      return get(current.id);
    }

    db.run(
      `INSERT INTO ssh_connections (name, host, port, username, auth_type, secret_enc, passphrase_enc, enabled, allow_custom, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [name, host, port, username, authType, encrypt(secret), encrypt(passphrase), enabled ? 1 : 0, allowCustom ? 1 : 0, 'unknown', timestamp, timestamp]
    );
    const created = { id: db.lastId() };
    logs?.info('ssh', 'إضافة اتصال SSH', { connectionId: created.id, host, port, username, authType });
    return get(created.id);
  }

  function remove(id) {
    const item = row(id);
    db.run('DELETE FROM ssh_runs WHERE connection_id = ?', [item.id]);
    db.run('DELETE FROM ssh_connections WHERE id = ?', [item.id]);
    logs?.info('ssh', 'حذف اتصال SSH', { connectionId: item.id });
    return { ok: true, id: item.id };
  }

  function tcpProbe(host, port, timeoutMs = 6000) {
    return new Promise((resolve) => {
      const started = Date.now();
      const socket = net.connect({ host, port });
      const done = (result) => { socket.destroy(); resolve({ ...result, latencyMs: Date.now() - started }); };
      socket.setTimeout(timeoutMs);
      socket.once('connect', () => done({ ok: true }));
      socket.once('timeout', () => done({ ok: false, error: 'انتهت مهلة الاتصال بالمنفذ' }));
      socket.once('error', (error) => done({ ok: false, error: error.message }));
    });
  }

  function open(item, { expectFingerprint = null } = {}) {
    return new Promise((resolve, reject) => {
      const client = new Client();
      let observed = null;
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        client.removeAllListeners();
        client.end();
        error.fingerprint = observed;
        reject(error);
      };
      client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
        finish(prompts.map(() => decrypt(item.secret_enc) || ''));
      });
      client.on('ready', () => {
        if (settled) return;
        settled = true;
        resolve({ client, fingerprint: observed });
      });
      client.on('error', (error) => fail(error));
      client.connect({
        host: item.host,
        port: item.port,
        username: item.username,
        password: item.auth_type === 'password' ? decrypt(item.secret_enc) || undefined : undefined,
        privateKey: item.auth_type === 'key' ? decrypt(item.secret_enc) || undefined : undefined,
        passphrase: decrypt(item.passphrase_enc) || undefined,
        readyTimeout: READY_TIMEOUT_MS,
        keepaliveInterval: 5000,
        tryKeyboard: true,
        hostVerifier: (hostKey) => {
          observed = fingerprintOf(hostKey);
          if (expectFingerprint && expectFingerprint !== observed) return false;
          return true;
        }
      });
    });
  }

  function execOn(client, command, timeoutMs = EXEC_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      let stdout = '';
      let stderr = '';
      let finished = false;
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        try { client.end(); } catch { /* ignore */ }
        reject(new AppError(ERROR_CODES.UPSTREAM_TIMEOUT, 'انتهت مهلة تنفيذ الأمر على الخادم', 504));
      }, timeoutMs);
      client.exec(command, (error, stream) => {
        if (error) {
          clearTimeout(timer);
          if (finished) return;
          finished = true;
          reject(error);
          return;
        }
        stream.on('data', (chunk) => {
          if (stdout.length < MAX_OUTPUT) stdout += chunk.toString('utf8');
        });
        stream.stderr.on('data', (chunk) => {
          if (stderr.length < MAX_OUTPUT) stderr += chunk.toString('utf8');
        });
        stream.on('close', (code) => {
          clearTimeout(timer);
          if (finished) return;
          finished = true;
          resolve({ exitCode: typeof code === 'number' ? code : null, stdout: stdout.slice(0, MAX_OUTPUT), stderr: stderr.slice(0, MAX_OUTPUT), durationMs: Date.now() - started });
        });
      });
    });
  }

  function recordRun(connectionId, command, outcome, actorId) {
    db.run(
      `INSERT INTO ssh_runs (connection_id, command, exit_code, duration_ms, ok, stdout, stderr, error, created_by, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [connectionId, command, outcome.exitCode ?? null, outcome.durationMs ?? null, outcome.ok ? 1 : 0,
        (outcome.stdout || '').slice(0, STORED_OUTPUT), (outcome.stderr || '').slice(0, STORED_OUTPUT), outcome.error || null, actorId || null, now()]
    );
  }

  function markStatus(id, status, error = null) {
    const timestamp = now();
    db.run('UPDATE ssh_connections SET status=?, last_test_at=?, last_ok_at=CASE WHEN ? THEN ? ELSE last_ok_at END, last_error=?, updated_at=? WHERE id=?',
      [status, timestamp, status === 'ready' ? 1 : 0, timestamp, error, timestamp, Number(id)]);
  }

  async function test(id) {
    const item = row(id);
    const steps = [];
    const started = Date.now();
    const tcp = await tcpProbe(item.host, item.port);
    steps.push({ key: 'tcp', label: 'الوصول إلى المضيف والمنفذ', ok: tcp.ok, latencyMs: tcp.latencyMs, detail: tcp.ok ? `${item.host}:${item.port}` : tcp.error });
    if (!tcp.ok) {
      markStatus(item.id, 'unreachable', tcp.error);
      return { ok: false, connection: get(item.id), steps, error: tcp.error, latencyMs: Date.now() - started };
    }

    const expected = item.fingerprint_trusted === 1 ? item.host_fingerprint : null;
    let client = null;
    let observed = null;
    try {
      const opened = await open(item, { expectFingerprint: expected });
      client = opened.client;
      observed = opened.fingerprint;
    } catch (error) {
      observed = observed || error.fingerprint || null;
      const mismatch = expected && observed && expected !== observed;
      const message = mismatch
        ? `بصمة مفتاح المضيف تغيّرت. المتوقع ${expected} والملاحظ ${observed}. لم يُرسل أي أمر.`
        : /verification failed|handshake|Host denied/i.test(error.message) && expected
          ? 'تعذر التحقق من بصمة مفتاح المضيف؛ قد يكون الخادم مختلفًا عن المعتمد.'
          : error.message;
      steps.push({ key: 'handshake', label: 'المصادقة وفتح الجلسة', ok: false, latencyMs: null, detail: message });
      markStatus(item.id, mismatch ? 'hostkey_mismatch' : 'auth_failed', message);
      return { ok: false, connection: get(item.id), steps, error: message, latencyMs: Date.now() - started };
    }

    steps.push({ key: 'handshake', label: 'المصادقة وفتح الجلسة', ok: true, latencyMs: null, detail: `${item.username}@${item.host}` });
    const pinned = item.fingerprint_trusted === 1;
    steps.push({
      key: 'hostkey', label: 'بصمة مفتاح المضيف', ok: pinned && item.host_fingerprint === observed,
      latencyMs: null,
      detail: pinned ? (item.host_fingerprint === observed ? 'مطابقة للبصمة المعتمدة' : `غير مطابقة: ${observed}`) : `لم تُعتمد بعد: ${observed}`
    });

    try {
      const probe = await execOn(client, 'whoami', 8000);
      const who = String(probe.stdout || '').trim();
      const ok = probe.exitCode === 0 && who.length > 0;
      steps.push({ key: 'exec', label: 'تنفيذ أمر تحقق', ok, latencyMs: probe.durationMs, detail: ok ? `المستخدم: ${who}` : (probe.stderr || 'لم يُعد الخادم ناتجًا') });
      db.run('UPDATE ssh_connections SET host_fingerprint=?, last_test_at=?, last_ok_at=CASE WHEN ? THEN ? ELSE last_ok_at END, last_error=?, status=?, updated_at=? WHERE id=?',
        [observed, now(), ok ? 1 : 0, now(), ok ? null : 'فشل أمر التحقق', ok ? (pinned ? 'ready' : 'untrusted_hostkey') : 'failed', now(), item.id]);
      return { ok, connection: get(item.id), steps, fingerprint: observed, latencyMs: Date.now() - started };
    } catch (error) {
      steps.push({ key: 'exec', label: 'تنفيذ أمر تحقق', ok: false, latencyMs: null, detail: error.message });
      markStatus(item.id, 'failed', error.message);
      return { ok: false, connection: get(item.id), steps, fingerprint: observed, error: error.message, latencyMs: Date.now() - started };
    } finally {
      try { client.end(); } catch { /* ignore */ }
    }
  }

  function trust(id, fingerprint) {
    const item = row(id);
    const value = String(fingerprint || '').trim();
    if (!value) throw badRequest('أرسل بصمة مفتاح المضيف التي تريد اعتمادها');
    if (item.host_fingerprint !== value) throw conflict('البصمة غير مطابقة للبصمة الملاحظة في آخر اختبار');
    db.run('UPDATE ssh_connections SET fingerprint_trusted=1, status=?, updated_at=? WHERE id=?', ['ready', now(), item.id]);
    logs?.info('ssh', 'اعتماد بصمة مفتاح مضيف SSH', { connectionId: item.id, fingerprint: value });
    return get(item.id);
  }

  async function exec(id, command, { actorId = null, confirm = false } = {}) {
    const item = row(id);
    if (item.enabled !== 1) throw conflict('الاتصال معطّل');
    if (item.fingerprint_trusted !== 1 || !item.host_fingerprint) {
      throw new AppError(ERROR_CODES.CONFLICT, 'لم تُعتمد بصمة مفتاح المضيف بعد. اختبر الاتصال ثم اعتمد البصمة قبل التنفيذ.', 409);
    }
    const checked = validateCommand(command, item.allow_custom === 1);
    if (!checked.allowlisted && confirm !== true) {
      throw badRequest('الأمر المخصص يحتاج تأكيدًا صريحًا قبل التنفيذ');
    }
    let client = null;
    try {
      const opened = await open(item, { expectFingerprint: item.host_fingerprint });
      client = opened.client;
      const outcome = await execOn(client, checked.command);
      const ok = outcome.exitCode === 0;
      recordRun(item.id, checked.command, { ...outcome, ok }, actorId);
      db.run('UPDATE ssh_connections SET status=?, last_ok_at=?, last_error=?, updated_at=? WHERE id=?',
        [ok ? 'ready' : 'failed', ok ? now() : item.last_ok_at, ok ? null : (outcome.stderr || 'انتهى الأمر بحالة غير ناجحة'), now(), item.id]);
      logs?.info('ssh', 'تنفيذ أمر SSH', { connectionId: item.id, allowlisted: checked.allowlisted, exitCode: outcome.exitCode, ok });
      return { ok, connection: get(item.id), command: checked.command, allowlisted: checked.allowlisted, ...outcome };
    } catch (error) {
      const message = /verification failed|Host denied/i.test(error.message)
        ? 'بصمة مفتاح المضيف غير مطابقة للبصمة المعتمدة؛ أُلغي التنفيذ.'
        : error.message;
      recordRun(item.id, checked.command, { ok: false, error: message, durationMs: null }, actorId);
      db.run('UPDATE ssh_connections SET status=?, last_error=?, updated_at=? WHERE id=?', ['failed', message, now(), item.id]);
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, `فشل تنفيذ SSH: ${message}`, 502);
    } finally {
      try { client?.end(); } catch { /* ignore */ }
    }
  }

  async function diagnose(id, { actorId = null } = {}) {
    const sections = [];
    for (const entry of DIAGNOSTICS) {
      try {
        const result = await exec(id, entry.command, { actorId });
        sections.push({ key: entry.key, label: entry.label, command: entry.command, ok: result.ok, output: result.stdout.trim(), error: result.ok ? null : (result.stderr.trim() || null) });
      } catch (error) {
        sections.push({ key: entry.key, label: entry.label, command: entry.command, ok: false, output: '', error: error.message });
      }
    }
    const connection = get(id);
    const ok = sections.some((section) => section.ok);
    return {
      ok,
      connection: { id: connection.id, name: connection.name, host: connection.host, username: connection.username },
      sections,
      report: [`تشخيص الخادم ${connection.name} (${connection.username}@${connection.host})`]
        .concat(sections.map((section) => `${section.ok ? '✓' : '✕'} ${section.label}: ${section.ok ? section.output.split('\n')[0] : section.error}`))
        .join('\n')
    };
  }

  function runs(id, limit = 20) {
    const item = row(id);
    return db.all('SELECT id, command, exit_code, duration_ms, ok, stdout, stderr, error, created_by, created_at FROM ssh_runs WHERE connection_id = ? ORDER BY id DESC LIMIT ?', [item.id, Math.min(Number(limit) || 20, 100)])
      .map((row_) => ({ id: row_.id, command: row_.command, exitCode: row_.exit_code, durationMs: row_.duration_ms, ok: row_.ok === 1, stdout: row_.stdout, stderr: row_.stderr, error: row_.error, createdBy: row_.created_by, createdAt: row_.created_at }));
  }

  function summary() {
    const items = list();
    const enabled = items.filter((item) => item.enabled);
    return {
      total: items.length,
      enabled: enabled.length,
      ready: enabled.filter((item) => item.status === 'ready').length,
      pendingTrust: enabled.filter((item) => item.fingerprint && !item.fingerprintTrusted).length
    };
  }

  return { list, get, save, remove, test, trust, exec, diagnose, runs, summary, ALLOWED_COMMANDS: ALLOWED_COMMANDS.map((pattern) => pattern.source), FRESH_MS };
}

module.exports = { createSshConnectionsService, ALLOWED_COMMANDS, DIAGNOSTICS };
