'use strict';

const { now } = require('../db');
const { LOG_LEVELS } = require('../../shared/constants');

function createLogService({ db, retentionDays = 30 }) {
  function write(level, source, message, meta) {
    const safeLevel = LOG_LEVELS.includes(level) ? level : 'info';
    const safeMessage = redact(String(message));
    const safeMeta = meta ? redact(meta) : null;
    try {
      db.run('INSERT INTO logs (level, source, message, meta, created_at) VALUES (?,?,?,?,?)',
        [safeLevel, source, safeMessage.slice(0, 2000), safeMeta ? JSON.stringify(safeMeta).slice(0, 8000) : null, now()]);
    } catch (error) {
      console.error('[log]', source, safeMessage, error.message);
    }
    if (safeLevel === 'error') console.error(`[${source}] ${safeMessage}`);
  }

  return {
    debug: (source, message, meta) => write('debug', source, message, meta),
    info: (source, message, meta) => write('info', source, message, meta),
    warn: (source, message, meta) => write('warn', source, message, meta),
    error: (source, message, meta) => write('error', source, message, meta),
    prune() {
      const cutoff = new Date(Date.now() - retentionDays * 86400000).toISOString();
      db.run('DELETE FROM logs WHERE created_at < ?', [cutoff]);
    }
  };
}

const SENSITIVE_KEYS = /pass(word)?|secret|token|api[_-]?key|authorization|session[_-]?data|access[_-]?token/i;

function redact(value) {
  if (typeof value === 'string') {
    return value
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
      .replace(/(secret|token|password|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]');
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SENSITIVE_KEYS.test(key) ? '[REDACTED]' : redact(item)]));
  }
  return value;
}

module.exports = { createLogService };
