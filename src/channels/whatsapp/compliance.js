'use strict';

const { now } = require('../../backend/db');

const WINDOW_24H_MS = 24 * 60 * 60 * 1000;

function normalizePhone(phone) {
  return String(phone || '').trim().replace(/[^\d+]/g, '').replace(/^\+/, '');
}

function createComplianceService({ db, settings, logs }) {
  function isStopKeyword(text) {
    const clean = String(text || '').trim().toLowerCase();
    if (!clean) return false;
    const cfg = settings.get().security;
    const keywords = Array.isArray(cfg.stopKeywords) ? cfg.stopKeywords : ['إيقاف', 'stop'];
    return keywords.some((kw) => clean === String(kw).trim().toLowerCase());
  }

  function setOptIn(phone, optedIn, { source = 'webhook', reason = null } = {}) {
    const clean = normalizePhone(phone);
    if (!clean) return false;
    const ts = now();
    db.run(
      `INSERT INTO whatsapp_opt_ins (phone, opted_in, source, reason, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(phone) DO UPDATE SET
         opted_in = excluded.opted_in,
         source = excluded.source,
         reason = excluded.reason,
         updated_at = excluded.updated_at`,
      [clean, optedIn ? 1 : 0, source, reason, ts]
    );
    // Keep cart_marketing_consent in sync when table exists
    try {
      db.run(
        `INSERT INTO cart_marketing_consent (customer_phone, opted_in, updated_at, ignore_count, cooldown_until)
         VALUES (?, ?, ?, 0, NULL)
         ON CONFLICT(customer_phone) DO UPDATE SET
           opted_in = excluded.opted_in,
           updated_at = excluded.updated_at`,
        [clean, optedIn ? 1 : 0, ts]
      );
    } catch { /* optional table in minimal tests */ }
    logs?.info?.('whatsapp_compliance', optedIn ? 'تسجيل موافقة عميل' : 'إيقاف رسائل تسويقية لعميل', { phone: clean, source });
    return true;
  }

  function getOptIn(phone) {
    const clean = normalizePhone(phone);
    if (!clean) return null;
    const row = db.get('SELECT * FROM whatsapp_opt_ins WHERE phone = ?', [clean]);
    if (!row) return null;
    return { phone: row.phone, optedIn: Number(row.opted_in) === 1, source: row.source, reason: row.reason, updatedAt: row.updated_at };
  }

  function hasExplicitOptIn(phone) {
    const record = getOptIn(phone);
    if (record) return record.optedIn;
    const clean = normalizePhone(phone);
    try {
      const legacy = db.get('SELECT opted_in FROM cart_marketing_consent WHERE customer_phone = ?', [clean]);
      if (legacy) return Number(legacy.opted_in) === 1;
    } catch { /* ignore */ }
    // Inbound conversation customers are implicitly eligible for service replies;
    // marketing requires documented opt-in when enforce flag is on.
    return false;
  }

  function isWithin24HourWindow(phone, nowMs = Date.now()) {
    const clean = normalizePhone(phone);
    if (!clean) return false;
    const row = db.get(
      `SELECT COALESCE(c.last_inbound_at, MAX(m.created_at)) AS last_in
       FROM conversations c
       JOIN customers cu ON cu.id = c.customer_id
       LEFT JOIN messages m ON m.conversation_id = c.id AND m.role = 'user'
       WHERE REPLACE(REPLACE(cu.phone, '+', ''), ' ', '') = ?
       GROUP BY c.id
       ORDER BY last_in DESC LIMIT 1`,
      [clean]
    );
    if (!row?.last_in) return false;
    const lastMs = Date.parse(row.last_in);
    return Number.isFinite(lastMs) && (nowMs - lastMs) <= WINDOW_24H_MS;
  }

  function canSend({ phone, messageType = 'text', category = 'service', nowMs = Date.now() }) {
    const cfg = settings.get().security;
    const clean = normalizePhone(phone);
    if (!clean) return { allowed: false, reason: 'invalid_phone' };

    const optIn = getOptIn(clean);
    if (optIn && !optIn.optedIn && category === 'marketing') {
      return { allowed: false, reason: 'opted_out' };
    }

    if (category === 'marketing' && cfg.requireOptInForMarketing && !hasExplicitOptIn(clean)) {
      return { allowed: false, reason: 'opt_in_required' };
    }

    if (messageType !== 'template' && cfg.enforce24HourWindow && !isWithin24HourWindow(clean, nowMs)) {
      return { allowed: false, reason: 'outside_24h_window' };
    }

    return { allowed: true, reason: null };
  }

  return {
    normalizePhone,
    isStopKeyword,
    setOptIn,
    getOptIn,
    hasExplicitOptIn,
    isWithin24HourWindow,
    canSend
  };
}

module.exports = { createComplianceService, normalizePhone, WINDOW_24H_MS };
