'use strict';

const { now } = require('../../backend/db');
const { badRequest, notFound } = require('../../shared/errors');

const POSITIVE_WORDS = ['شكرا', 'شكراً', 'ممتاز', 'رائع', 'حلو', 'جميل', 'ممتازة', 'تسلم', 'يعطيك العافية', 'كفو', 'مشكور', 'مبسوط', 'رهيب', 'مضبوط'];
const NEGATIVE_WORDS = ['سيء', 'سيئ', 'غالي', 'تأخر', 'تاخر', 'مشكلة', 'خربان', 'معطل', 'زعلان', 'غاضب', 'سيء جدا', 'نصب', 'احتيال', 'شكوى', 'بلاغ', 'استرجاع', 'رفض', 'فاشل', 'مقرف'];

function normalizeArabic(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[؟،؛.!?,;:()[\]{}"'«»]/g, ' ')
    .replace(/[^\u0600-\u06FFa-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function jaccardSimilarity(a, b) {
  const sa = new Set(normalizeArabic(a).split(' ').filter((w) => w.length > 1));
  const sb = new Set(normalizeArabic(b).split(' ').filter((w) => w.length > 1));
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter += 1;
  return inter / (sa.size + sb.size - inter);
}

function createExperienceAiService({ db, settings, store, logs, events, fetchImpl = global.fetch }) {
  // ---------------------------------------------------------------------------
  // 1. Sentiment Analysis & Escalation
  // ---------------------------------------------------------------------------
  function analyzeSentiment(text, conversationId = null) {
    const cfg = settings.get().sentiment;
    const norm = normalizeArabic(text);
    const escalationKeywords = (cfg.escalationKeywords || []).map(normalizeArabic).filter(Boolean);
    const hasEscalationKeyword = escalationKeywords.some((kw) => kw && norm.includes(kw));

    let pos = 0;
    let neg = 0;
    for (const w of POSITIVE_WORDS) if (norm.includes(normalizeArabic(w))) pos += 1;
    for (const w of NEGATIVE_WORDS) if (norm.includes(normalizeArabic(w))) neg += 1;

    let label = 'neutral';
    if (hasEscalationKeyword || neg > pos) label = 'negative';
    else if (pos > neg) label = 'positive';

    let recentNegativeCount = 0;
    if (conversationId) {
      const recent = db.all(
        `SELECT sentiment FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY id DESC LIMIT 4`,
        [Number(conversationId)]
      );
      recentNegativeCount = recent.filter((r) => r.sentiment === 'negative').length + (label === 'negative' ? 1 : 0);
    }

    const shouldEscalate = Boolean(
      cfg.enabled && (hasEscalationKeyword || recentNegativeCount >= (Number(cfg.negativeThreshold) || 2))
    );
    const alert = shouldEscalate ? '⚠️ عميل غاضب' : null;
    return { sentiment: label, hasEscalationKeyword, recentNegativeCount, shouldEscalate, alert };
  }

  function saveMessageSentiment(messageId, sentiment) {
    if (!messageId || !sentiment) return;
    try {
      db.run('UPDATE messages SET sentiment = ? WHERE id = ?', [String(sentiment), Number(messageId)]);
    } catch { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // 2. Self-Learning FAQ Candidates
  // ---------------------------------------------------------------------------
  function recordFaqCandidate({ question, suggestedAnswer = null, conversationId = null }) {
    const cfg = settings.get().faqLearning;
    if (!cfg.enabled) return null;
    const clean = String(question || '').trim();
    if (clean.length < 8) return null;
    const norm = normalizeArabic(clean);
    if (!norm) return null;

    const threshold = Number(cfg.similarityThreshold) || 0.85;
    const existing = db.all("SELECT * FROM faq_candidates WHERE status = 'pending' ORDER BY id DESC LIMIT 200");
    let matched = null;
    let bestScore = 0;
    for (const row of existing) {
      const score = row.question_normalized === norm ? 1 : jaccardSimilarity(norm, row.question_normalized);
      if (score >= threshold && score > bestScore) {
        bestScore = score;
        matched = row;
      }
    }

    const ts = now();
    if (matched) {
      db.run(
        'UPDATE faq_candidates SET ask_count = ask_count + 1, suggested_answer = COALESCE(?, suggested_answer), updated_at = ? WHERE id = ?',
        [suggestedAnswer, ts, matched.id]
      );
      return db.get('SELECT * FROM faq_candidates WHERE id = ?', [matched.id]);
    }
    db.run(
      `INSERT INTO faq_candidates (question_text, question_normalized, suggested_answer, ask_count, status, sample_conversation_id, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'pending', ?, ?, ?)`,
      [clean.slice(0, 500), norm.slice(0, 500), suggestedAnswer ? String(suggestedAnswer).slice(0, 2000) : null, conversationId, ts, ts]
    );
    return db.get('SELECT * FROM faq_candidates WHERE id = ?', [db.lastId()]);
  }

  function listFaqCandidates(status = 'pending', limit = 50) {
    const minAsk = Number(settings.get().faqLearning.minAskCount) || 1;
    if (status === 'all') {
      return db.all('SELECT * FROM faq_candidates ORDER BY ask_count DESC, id DESC LIMIT ?', [Math.min(200, Number(limit) || 50)]);
    }
    return db.all(
      'SELECT * FROM faq_candidates WHERE status = ? AND ask_count >= ? ORDER BY ask_count DESC, id DESC LIMIT ?',
      [status, status === 'pending' ? Math.max(1, minAsk) : 1, Math.min(200, Number(limit) || 50)]
    );
  }

  function approveFaqCandidate(id, { answer = null } = {}) {
    const row = db.get('SELECT * FROM faq_candidates WHERE id = ?', [Number(id)]);
    if (!row) throw notFound('السؤال المرشح غير موجود');
    const finalAnswer = String(answer || row.suggested_answer || '').trim();
    if (!finalAnswer) throw badRequest('الإجابة مطلوبة لاعتماد السؤال');
    const ts = now();
    db.run(
      `INSERT INTO knowledge_documents (title, kind, content, created_at, updated_at) VALUES (?, 'faq', ?, ?, ?)`,
      [row.question_text.slice(0, 120), `س: ${row.question_text}\nج: ${finalAnswer}`, ts, ts]
    );
    const docId = db.lastId();
    db.run("UPDATE faq_candidates SET status='approved', suggested_answer=?, approved_doc_id=?, updated_at=? WHERE id=?", [finalAnswer, docId, ts, row.id]);
    return { approved: true, candidateId: row.id, knowledgeDocId: docId };
  }

  function rejectFaqCandidate(id) {
    db.run("UPDATE faq_candidates SET status='rejected', updated_at=? WHERE id=?", [now(), Number(id)]);
    return { rejected: true, candidateId: Number(id) };
  }

  // ---------------------------------------------------------------------------
  // 3. Personalization (after N orders, default 3)
  // ---------------------------------------------------------------------------
  function rebuildCustomerPreferences(phone) {
    const cfg = settings.get().personalization;
    if (!cfg.enabled) return null;
    const clean = String(phone || '').replace(/[^\d]/g, '');
    if (!clean) return null;

    const orders = db.all(
      'SELECT amount, payment_status, payload_json FROM store_orders ORDER BY id DESC LIMIT 500'
    ).filter((o) => {
      try {
        const p = JSON.parse(o.payload_json || '{}');
        const op = String(p.customer_phone || p.phone || p.customer?.phone || '').replace(/[^\d]/g, '');
        return op && (op === clean || op.endsWith(clean) || clean.endsWith(op));
      } catch { return false; }
    });

    const minOrders = Number(cfg.minOrdersForProfile) || 3;
    if (orders.length < minOrders) return null;

    const totalSpent = orders.reduce((s, o) => s + (Number(o.amount) || 0), 0);
    const avg = totalSpent / orders.length;
    const priceBand = avg >= 200000 ? 'high' : avg >= 50000 ? 'mid' : 'budget';
    const catCounts = new Map();
    const brandCounts = new Map();
    for (const o of orders) {
      try {
        const p = JSON.parse(o.payload_json || '{}');
        for (const item of p.items || []) {
          if (item.category) catCounts.set(item.category, (catCounts.get(item.category) || 0) + 1);
          if (item.brand) brandCounts.set(item.brand, (brandCounts.get(item.brand) || 0) + 1);
        }
      } catch { /* ignore */ }
    }
    const topCategories = [...catCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k);
    const topBrands = [...brandCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k);
    const ts = now();
    db.run(
      `INSERT INTO customer_preferences (phone, orders_count, total_spent, favorite_categories_json, favorite_brands_json, price_band, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(phone) DO UPDATE SET
         orders_count=excluded.orders_count, total_spent=excluded.total_spent,
         favorite_categories_json=excluded.favorite_categories_json, favorite_brands_json=excluded.favorite_brands_json,
         price_band=excluded.price_band, updated_at=excluded.updated_at`,
      [clean, orders.length, totalSpent, JSON.stringify(topCategories), JSON.stringify(topBrands), priceBand, ts]
    );
    return getCustomerPreferences(clean);
  }

  function getCustomerPreferences(phone) {
    const clean = String(phone || '').replace(/[^\d]/g, '');
    const row = db.get('SELECT * FROM customer_preferences WHERE phone = ?', [clean]);
    if (!row) return null;
    return {
      phone: row.phone,
      ordersCount: row.orders_count,
      totalSpent: Number(row.total_spent) || 0,
      favoriteCategories: JSON.parse(row.favorite_categories_json || '[]'),
      favoriteBrands: JSON.parse(row.favorite_brands_json || '[]'),
      priceBand: row.price_band,
      preferredPayment: row.preferred_payment,
      preferredDialect: row.preferred_dialect,
      updatedAt: row.updated_at
    };
  }

  // ---------------------------------------------------------------------------
  // 4. Bounded Smart Negotiation
  // ---------------------------------------------------------------------------
  function evaluateNegotiation({ conversationId, phone, text }) {
    const cfg = settings.get().negotiation;
    if (!cfg.enabled) return { triggered: false };
    const norm = normalizeArabic(text);
    const triggers = (cfg.triggerKeywords || []).map(normalizeArabic).filter(Boolean);
    const triggered = triggers.some((kw) => kw && norm.includes(kw));
    if (!triggered) return { triggered: false };

    const pctMatch = String(text || '').match(/(\d{1,2})\s*%/);
    const requestedPercent = pctMatch ? Number(pctMatch[1]) : null;
    const cap = Number(cfg.maxDiscountPercent) || 10;
    const maxAttempts = Number(cfg.maxAttempts) || 3;

    let session = db.get('SELECT * FROM wa_negotiation_sessions WHERE conversation_id = ?', [Number(conversationId)]);
    const attempts = (Number(session?.attempts) || 0) + 1;
    const ts = now();

    let status = 'active';
    let escalate = false;
    let offeredPercent = Math.min(cap, requestedPercent || Math.max(2, Math.floor(cap / 2)));
    let message;

    if ((requestedPercent != null && requestedPercent > cap) || attempts > maxAttempts) {
      status = 'escalated';
      escalate = true;
      offeredPercent = cap;
      message = `بخصوص طلب الخصم (${requestedPercent ? `${requestedPercent}%` : 'الخاص'})، الحد الآلي لديّ هو ${cap}%. سأحوّلك الآن لموظف المبيعات لمراجعة أفضل عرض لك.`;
    } else {
      message = `أهلاً بك! أستطيع تقديم خصم خاص يصل إلى ${offeredPercent}% لهذا الطلب (الحد الأقصى الآلي ${cap}%). هل تود إتمام الطلب بهذا العرض؟`;
    }

    if (session) {
      db.run(
        `UPDATE wa_negotiation_sessions SET attempts=?, max_offered_percent=?, status=?, last_request_percent=?, updated_at=? WHERE conversation_id=?`,
        [attempts, Math.max(Number(session.max_offered_percent) || 0, offeredPercent), status, requestedPercent, ts, Number(conversationId)]
      );
    } else {
      db.run(
        `INSERT INTO wa_negotiation_sessions (conversation_id, customer_phone, attempts, max_offered_percent, status, last_request_percent, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [Number(conversationId), String(phone || ''), attempts, offeredPercent, status, requestedPercent, ts]
      );
    }

    return { triggered: true, attempts, cap, requestedPercent, offeredPercent, escalate, message };
  }

  // ---------------------------------------------------------------------------
  // 5. Arabic Voice (STT / TTS) Adapter
  // ---------------------------------------------------------------------------
  async function transcribeAudio({ buffer, mimeType = 'audio/ogg' }) {
    const cfg = settings.get().voice;
    if (!cfg.enabled || !cfg.sttEnabled) return { ok: false, reason: 'stt_disabled' };
    if (!buffer || !buffer.length) return { ok: false, reason: 'empty_audio' };
    if (cfg.sttEndpoint) {
      const form = new FormData();
      form.append('file', new Blob([buffer], { type: mimeType }), 'voice.ogg');
      form.append('language', cfg.language || 'ar');
      form.append('model', 'whisper-1');
      const res = await fetchImpl(cfg.sttEndpoint, { method: 'POST', body: form, signal: AbortSignal.timeout(30000) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, reason: 'stt_failed', error: data?.error?.message || res.statusText };
      return { ok: true, text: String(data.text || '').trim(), provider: cfg.sttProvider };
    }
    return { ok: false, reason: 'stt_endpoint_not_configured' };
  }

  // ---------------------------------------------------------------------------
  // 6. Visual Search Adapter
  // ---------------------------------------------------------------------------
  async function visualSearch({ imageDescription = '', mediaId = null }) {
    const cfg = settings.get().visualSearch;
    if (!cfg.enabled) return { ok: false, reason: 'visual_search_disabled', products: [] };
    const maxResults = Math.min(5, Math.max(3, Number(cfg.maxResults) || 4));
    const query = String(imageDescription || '').trim();
    if (query && store?.searchProducts) {
      try {
        const res = await store.searchProducts({ query, limit: maxResults });
        return { ok: true, products: (res?.products || []).slice(0, maxResults), mediaId };
      } catch (err) {
        logs?.warn?.('whatsapp_visual', 'تعذر البحث في الكتالوج من الصورة', { error: err.message });
      }
    }
    return { ok: false, reason: 'vision_provider_not_configured', products: [], mediaId };
  }

  return {
    normalizeArabic,
    jaccardSimilarity,
    analyzeSentiment,
    saveMessageSentiment,
    recordFaqCandidate,
    listFaqCandidates,
    approveFaqCandidate,
    rejectFaqCandidate,
    rebuildCustomerPreferences,
    getCustomerPreferences,
    evaluateNegotiation,
    transcribeAudio,
    visualSearch
  };
}

module.exports = { createExperienceAiService, normalizeArabic, jaccardSimilarity };
