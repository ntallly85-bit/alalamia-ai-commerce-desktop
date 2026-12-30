'use strict';

const { normalizeQuestion, hashQuestion, isBlacklisted } = require('./normalize');
const { bumpMetric, todayKey } = require('./lookup');

const MIN_CONFIDENCE = 0.7;
const ALLOWED_SOURCES = new Set(['ai', 'human', 'knowledge_base']);

function storeEntry(db, {
  question,
  answer,
  source = 'ai',
  confidence = 0,
  sourceDocId = null,
  embedding = null,
  expiresAt = null
} = {}) {
  if (!db) return false;
  const qText = String(question || '').trim();
  const aText = String(answer || '').trim();
  if (!qText || !aText) return false;
  if (isBlacklisted(qText)) return false;
  const conf = Number(confidence);
  if (!Number.isFinite(conf) || conf < MIN_CONFIDENCE) return false;

  const normalized = normalizeQuestion(qText);
  if (!normalized) return false;
  const qHash = hashQuestion(qText);
  const safeSource = ALLOWED_SOURCES.has(source) ? source : 'ai';
  const embJson = Array.isArray(embedding) && embedding.length ? JSON.stringify(embedding) : null;
  const nowIso = new Date().toISOString();

  db.run(
    `INSERT INTO faq_cache
       (question_hash, question_text, question_normalized, answer_text, answer_source, confidence, source_doc_id, embedding, hit_count, created_at, last_hit_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?)
     ON CONFLICT(question_hash) DO UPDATE SET
       question_text = excluded.question_text,
       question_normalized = excluded.question_normalized,
       answer_text = excluded.answer_text,
       answer_source = excluded.answer_source,
       confidence = excluded.confidence,
       source_doc_id = excluded.source_doc_id,
       embedding = COALESCE(excluded.embedding, faq_cache.embedding),
       expires_at = excluded.expires_at`,
    [qHash, qText, normalized, aText, safeSource, conf, sourceDocId ?? null, embJson, nowIso, expiresAt ?? null]
  );
  return true;
}

function invalidateByDoc(db, sourceDocId) {
  if (!db || sourceDocId === null || sourceDocId === undefined) return 0;
  const before = db.get('SELECT COUNT(*) AS n FROM faq_cache WHERE source_doc_id = ?', [Number(sourceDocId)]);
  db.run('DELETE FROM faq_cache WHERE source_doc_id = ?', [Number(sourceDocId)]);
  return Number(before?.n || 0);
}

function recordUnanswered(db, question, day = todayKey()) {
  if (!db) return;
  const text = String(question || '').trim().slice(0, 200);
  if (!text) return;
  bumpMetric(db, null, day);
  const row = db.get('SELECT unanswered_json FROM faq_cache_metrics WHERE day = ?', [day]);
  let list = [];
  try { list = JSON.parse(row?.unanswered_json || '[]'); } catch { list = []; }
  if (!Array.isArray(list)) list = [];
  if (!list.includes(text)) {
    list.unshift(text);
    list = list.slice(0, 50);
    db.run('UPDATE faq_cache_metrics SET unanswered_json = ? WHERE day = ?', [JSON.stringify(list), day]);
  }
}

function getAnalytics(db, day = todayKey()) {
  if (!db) {
    return { daily: { day, totalQueries: 0, exactHits: 0, semanticHits: 0, misses: 0, aiCalls: 0, hitRate: 0 }, topQuestions: [], unanswered: [] };
  }
  const m = db.get('SELECT * FROM faq_cache_metrics WHERE day = ?', [day]) || {
    day, total_queries: 0, exact_hits: 0, semantic_hits: 0, misses: 0, ai_calls: 0, unanswered_json: '[]'
  };
  const total = Number(m.total_queries) || 0;
  const hits = (Number(m.exact_hits) || 0) + (Number(m.semantic_hits) || 0);
  let unanswered = [];
  try { unanswered = JSON.parse(m.unanswered_json || '[]'); } catch { unanswered = []; }
  const topQuestions = db.all(
    `SELECT question_text AS question, answer_source AS source, hit_count AS hitCount, confidence, last_hit_at AS lastHitAt
     FROM faq_cache
     ORDER BY hit_count DESC, id DESC
     LIMIT 20`
  );
  return {
    daily: {
      day: m.day || day,
      totalQueries: total,
      exactHits: Number(m.exact_hits) || 0,
      semanticHits: Number(m.semantic_hits) || 0,
      misses: Number(m.misses) || 0,
      aiCalls: Number(m.ai_calls) || 0,
      hitRate: total > 0 ? hits / total : 0
    },
    topQuestions,
    unanswered: Array.isArray(unanswered) ? unanswered : []
  };
}

module.exports = { storeEntry, invalidateByDoc, recordUnanswered, getAnalytics, MIN_CONFIDENCE };
