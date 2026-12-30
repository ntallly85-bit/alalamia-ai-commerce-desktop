'use strict';

const FORGET_DAYS = 30;

function normalizePhone(phone) {
  return String(phone || '').trim().replace(/[\s()-]/g, '');
}

function createConsentStore({ db, forgetDays = FORGET_DAYS } = {}) {
  function setConsent(phone, optedIn) {
    const clean = normalizePhone(phone);
    if (!clean) return false;
    const nowIso = new Date().toISOString();
    db.run(
      `INSERT INTO cart_marketing_consent (customer_phone, opted_in, updated_at, ignore_count, cooldown_until)
       VALUES (?, ?, ?, 0, NULL)
       ON CONFLICT(customer_phone) DO UPDATE SET
         opted_in = excluded.opted_in,
         updated_at = excluded.updated_at,
         cooldown_until = CASE WHEN excluded.opted_in = 1 THEN NULL ELSE cart_marketing_consent.cooldown_until END`,
      [clean, optedIn ? 1 : 0, nowIso]
    );
    return true;
  }

  function recordNoReply(phone, nowMs = Date.now()) {
    const clean = normalizePhone(phone);
    if (!clean) return null;
    const nowIso = new Date(nowMs).toISOString();
    const row = db.get('SELECT * FROM cart_marketing_consent WHERE customer_phone = ?', [clean]);
    const nextCount = (Number(row?.ignore_count) || 0) + 1;
    const cooldownUntil = nextCount >= 2 ? new Date(nowMs + forgetDays * 86400000).toISOString() : (row?.cooldown_until || null);
    db.run(
      `INSERT INTO cart_marketing_consent (customer_phone, opted_in, updated_at, ignore_count, cooldown_until)
       VALUES (?, 1, ?, ?, ?)
       ON CONFLICT(customer_phone) DO UPDATE SET
         ignore_count = excluded.ignore_count,
         cooldown_until = excluded.cooldown_until,
         updated_at = excluded.updated_at`,
      [clean, nowIso, nextCount, cooldownUntil]
    );
    return { ignoreCount: nextCount, cooldownUntil };
  }

  function resetIgnores(phone) {
    const clean = normalizePhone(phone);
    if (!clean) return;
    db.run(
      'UPDATE cart_marketing_consent SET ignore_count = 0, cooldown_until = NULL, updated_at = ? WHERE customer_phone = ?',
      [new Date().toISOString(), clean]
    );
  }

  function canMessage(phone, nowMs = Date.now()) {
    const clean = normalizePhone(phone);
    if (!clean) return { allowed: false, reason: 'invalid_phone' };
    const row = db.get('SELECT * FROM cart_marketing_consent WHERE customer_phone = ?', [clean]);
    if (!row) return { allowed: true, reason: null };
    if (Number(row.opted_in) === 0) return { allowed: false, reason: 'opted_out' };
    if (row.cooldown_until && Date.parse(row.cooldown_until) > nowMs) {
      return { allowed: false, reason: 'forget_cooldown' };
    }
    return { allowed: true, reason: null };
  }

  return { setConsent, recordNoReply, resetIgnores, canMessage, normalizePhone };
}

module.exports = { createConsentStore, normalizePhone, FORGET_DAYS };
