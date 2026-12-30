'use strict';

const { createFactsRepo } = require('./facts-repo');
const { extractFactsFromMessages, containsSensitiveData } = require('./extract');
const { formatCustomerMemoryContext } = require('./context');

const MAX_CART_FOR_RECOMMENDATION = 200_000;

function createCustomerMemoryService({ db } = {}) {
  const repo = createFactsRepo({ db });

  function extractAndSave({ phone, storeId = 'default', messages = [] } = {}) {
    if (!db || !phone) return [];
    const extracted = extractFactsFromMessages(messages);
    for (const f of extracted) {
      if (containsSensitiveData(f.factValue)) continue;
      repo.upsertFact({ phone, storeId, ...f });
    }
    const allFacts = repo.getFacts(phone, storeId);
    if (allFacts.length) {
      const summaryText = allFacts.slice(0, 4).map((f) => `${f.fact_key}: ${f.fact_value}`).join('، ').slice(0, 200);
      repo.upsertSummary({ phone, storeId, summary: summaryText });
    }
    return extracted;
  }

  function extractAsync(params) {
    const timer = setTimeout(() => {
      try { extractAndSave(params); } catch { /* ignore async memory error */ }
    }, 0);
    timer.unref?.();
  }

  function buildPromptContext({ phone, storeId = 'default' } = {}) {
    if (!db || !phone) return '';
    const summary = repo.getSummary(phone, storeId);
    const facts = repo.getFacts(phone, storeId);
    return formatCustomerMemoryContext({ summary, facts });
  }

  function evaluateRecommendationPolicy({
    conversationId,
    phone = null,
    productId,
    cartTotal = 0,
    hasPurchaseIntent = false,
    isAngryOrComplaining = false
  } = {}) {
    if (!hasPurchaseIntent) return { allowed: false, reason: 'no_purchase_intent' };
    if (isAngryOrComplaining) return { allowed: false, reason: 'customer_angry_or_complaining' };
    if (Number(cartTotal) > MAX_CART_FOR_RECOMMENDATION) return { allowed: false, reason: 'cart_exceeds_limit' };
    if (db && conversationId) {
      const existingInConv = db.get(
        'SELECT id FROM recommendation_events WHERE conversation_id = ? LIMIT 1',
        [Number(conversationId)]
      );
      if (existingInConv) return { allowed: false, reason: 'max_one_per_conversation' };
    }
    if (db && phone && productId) {
      const declined = db.get(
        "SELECT id FROM recommendation_events WHERE phone = ? AND product_id = ? AND status = 'declined' LIMIT 1",
        [repo.normalizePhone(phone), Number(productId)]
      );
      if (declined) return { allowed: false, reason: 'previously_declined' };
    }
    return { allowed: true, reason: null };
  }

  function recordRecommendation({ conversationId = null, phone = null, productId, contextReason = 'accessory', cartTotal = 0, status = 'suggested' } = {}) {
    if (!db) return null;
    db.run(
      `INSERT INTO recommendation_events (conversation_id, phone, product_id, context_reason, cart_total, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [conversationId ? Number(conversationId) : null, phone ? repo.normalizePhone(phone) : null, Number(productId), String(contextReason), Number(cartTotal) || 0, String(status), new Date().toISOString()]
    );
    return db.lastId();
  }

  function markRecommendationOutcome({ conversationId, productId, status }) {
    if (!db) return;
    db.run(
      'UPDATE recommendation_events SET status = ? WHERE conversation_id = ? AND product_id = ?',
      [String(status), Number(conversationId), Number(productId)]
    );
  }

  function analytics() {
    if (!db) {
      return { totalSuggested: 0, accepted: 0, acceptanceRate: 0, avgCartWithSuggestion: 0, avgCartWithoutSuggestion: 0, topProducts: [], memoryUsedConversations: 0 };
    }
    const events = db.all('SELECT product_id, cart_total, status FROM recommendation_events');
    const totalSuggested = events.length;
    const accepted = events.filter((e) => e.status === 'accepted').length;
    const avgCartWithSuggestion = totalSuggested > 0
      ? Math.round(events.reduce((s, e) => s + (Number(e.cart_total) || 0), 0) / totalSuggested)
      : 0;
    const topProducts = db.all(
      `SELECT product_id AS productId, COUNT(*) AS suggestedCount,
              SUM(CASE WHEN status = 'accepted' THEN 1 ELSE 0 END) AS acceptedCount
       FROM recommendation_events
       GROUP BY product_id
       ORDER BY acceptedCount DESC, suggestedCount DESC
       LIMIT 10`
    );
    const profiles = db.get('SELECT COUNT(*) AS n FROM customer_profile_summary');
    return {
      totalSuggested,
      accepted,
      acceptanceRate: totalSuggested > 0 ? accepted / totalSuggested : 0,
      avgCartWithSuggestion,
      avgCartWithoutSuggestion: 0,
      topProducts,
      memoryUsedConversations: Number(profiles?.n || 0)
    };
  }

  return {
    repo,
    extractAndSave,
    extractAsync,
    buildPromptContext,
    evaluateRecommendationPolicy,
    recordRecommendation,
    markRecommendationOutcome,
    analytics
  };
}

module.exports = { createCustomerMemoryService, MAX_CART_FOR_RECOMMENDATION };
