'use strict';

const { badRequest } = require('../../shared/errors');

function sessionIdOf(value) {
  const id = String(value || 'default').trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw badRequest('معرف جلسة التسويق غير صالح');
  return id;
}

function parseJson(value, fallback = {}) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function createMarketingContext({ db } = {}) {
  function key(sessionId) { return `marketing.ai.context.${sessionIdOf(sessionId)}`; }
  function get(sessionId = 'default') { return parseJson(db.getSetting(key(sessionId)), {}) || {}; }
  function set(sessionId, context) { db.setSetting(key(sessionId), JSON.stringify(context || {})); }
  return { get, set, key, sessionIdOf };
}

module.exports = { createMarketingContext, sessionIdOf };
