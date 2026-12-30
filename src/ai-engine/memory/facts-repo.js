'use strict';

function normalizePhone(phone) {
  return String(phone || '').trim().replace(/[\s()-]/g, '');
}

function createFactsRepo({ db } = {}) {
  function upsertFact({ phone, storeId = 'default', factType, factKey, factValue, confidence = 0.85, source = 'conversation', sourceMessageId = null, expiresAt = null }) {
    const cleanPhone = normalizePhone(phone);
    if (!cleanPhone || !factType || !factKey || !factValue) return false;
    const nowIso = new Date().toISOString();
    db.run(
      `INSERT INTO customer_facts
         (phone, store_id, fact_type, fact_key, fact_value, confidence, source, source_message_id, first_seen_at, last_confirmed_at, expires_at, is_sensitive)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(phone, store_id, fact_type, fact_key) DO UPDATE SET
         fact_value = excluded.fact_value,
         confidence = excluded.confidence,
         source = excluded.source,
         source_message_id = COALESCE(excluded.source_message_id, customer_facts.source_message_id),
         last_confirmed_at = excluded.last_confirmed_at,
         expires_at = excluded.expires_at`,
      [cleanPhone, storeId, factType, factKey, String(factValue).slice(0, 200), Number(confidence) || 0.85, source, sourceMessageId, nowIso, nowIso, expiresAt]
    );
    return true;
  }

  function getFacts(phone, storeId = 'default') {
    const cleanPhone = normalizePhone(phone);
    if (!cleanPhone) return [];
    const nowIso = new Date().toISOString();
    return db.all(
      `SELECT * FROM customer_facts
       WHERE phone = ? AND store_id = ? AND is_sensitive = 0
         AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY last_confirmed_at DESC`,
      [cleanPhone, storeId, nowIso]
    );
  }

  function upsertSummary({ phone, storeId = 'default', summary, topCategories = [], avgOrderValue = 0, lifetimeOrders = 0, lastOrderAt = null }) {
    const cleanPhone = normalizePhone(phone);
    if (!cleanPhone) return false;
    const nowIso = new Date().toISOString();
    db.run(
      `INSERT INTO customer_profile_summary
         (phone, store_id, summary, top_categories, avg_order_value, lifetime_orders, last_order_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(phone, store_id) DO UPDATE SET
         summary = excluded.summary,
         top_categories = excluded.top_categories,
         avg_order_value = excluded.avg_order_value,
         lifetime_orders = excluded.lifetime_orders,
         last_order_at = excluded.last_order_at,
         updated_at = excluded.updated_at`,
      [cleanPhone, storeId, String(summary || '').slice(0, 200), JSON.stringify(topCategories || []), Number(avgOrderValue) || 0, Number(lifetimeOrders) || 0, lastOrderAt, nowIso]
    );
    return true;
  }

  function getSummary(phone, storeId = 'default') {
    const cleanPhone = normalizePhone(phone);
    if (!cleanPhone) return null;
    return db.get('SELECT * FROM customer_profile_summary WHERE phone = ? AND store_id = ?', [cleanPhone, storeId]);
  }

  return { upsertFact, getFacts, upsertSummary, getSummary, normalizePhone };
}

module.exports = { createFactsRepo, normalizePhone };
