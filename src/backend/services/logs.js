'use strict';

const { now } = require('../db');
const { LOG_LEVELS } = require('../../shared/constants');

function createLogService({ db, retentionDays = 30 }) {
  function write(level, source, message, meta) {
    const safeLevel = LOG_LEVELS.includes(level) ? level : 'info';
    try {
      db.run('INSERT INTO logs (level, source, message, meta, created_at) VALUES (?,?,?,?,?)',
        [safeLevel, source, String(message).slice(0, 2000), meta ? JSON.stringify(meta).slice(0, 8000) : null, now()]);
    } catch (error) {
      console.error('[log]', source, message, error.message);
    }
    if (safeLevel === 'error') console.error(`[${source}] ${message}`);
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

module.exports = { createLogService };
