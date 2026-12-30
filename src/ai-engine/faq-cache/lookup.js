'use strict';

const { normalizeQuestion, hashQuestion } = require('./normalize');

const SEMANTIC_THRESHOLD = 0.92;

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function todayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function bumpMetric(db, field, day = todayKey()) {
  if (!db) return;
  db.run(
    `INSERT INTO faq_cache_metrics (day, total_queries, exact_hits, semantic_hits, misses, ai_calls, unanswered_json)
     VALUES (?, 0, 0, 0, 0, 0, '[]')
     ON CONFLICT(day) DO NOTHING`,
    [day]
  );
  if (['total_queries', 'exact_hits', 'semantic_hits', 'misses', 'ai_calls'].includes(field)) {
    db.run(`UPDATE faq_cache_metrics SET ${field} = ${field} + 1 WHERE day = ?`, [day]);
  }
}

function lookupQuestion(db, question, { embedding = null, semanticThreshold = SEMANTIC_THRESHOLD } = {}) {
  if (!db) return { hit: false, matchType: 'miss' };
  const normalized = normalizeQuestion(question);
  if (!normalized) return { hit: false, matchType: 'miss' };
  const qHash = hashQuestion(question);
  const nowIso = new Date().toISOString();

  bumpMetric(db, 'total_queries');

  // 1. Exact hash match
  const exact = db.get(
    `SELECT * FROM faq_cache
     WHERE question_hash = ? AND (expires_at IS NULL OR expires_at > ?)
     LIMIT 1`,
    [qHash, nowIso]
  );
  if (exact) {
    db.run(
      'UPDATE faq_cache SET hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?',
      [nowIso, exact.id]
    );
    bumpMetric(db, 'exact_hits');
    return {
      hit: true,
      matchType: 'exact',
      id: exact.id,
      answer: exact.answer_text,
      source: exact.answer_source,
      confidence: exact.confidence,
      sourceDocId: exact.source_doc_id,
      similarity: 1
    };
  }

  // 2. Semantic match when an embedding vector is supplied
  if (Array.isArray(embedding) && embedding.length > 0) {
    const candidates = db.all(
      `SELECT id, answer_text, answer_source, confidence, source_doc_id, embedding
       FROM faq_cache
       WHERE embedding IS NOT NULL AND (expires_at IS NULL OR expires_at > ?)`
      , [nowIso]
    );
    let best = null;
    let bestScore = 0;
    for (const row of candidates) {
      let vec = null;
      try { vec = JSON.parse(row.embedding); } catch { continue; }
      const score = cosineSimilarity(embedding, vec);
      if (score >= semanticThreshold && score > bestScore) {
        best = row;
        bestScore = score;
      }
    }
    if (best) {
      db.run(
        'UPDATE faq_cache SET hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?',
        [nowIso, best.id]
      );
      bumpMetric(db, 'semantic_hits');
      return {
        hit: true,
        matchType: 'semantic',
        id: best.id,
        answer: best.answer_text,
        source: best.answer_source,
        confidence: best.confidence,
        sourceDocId: best.source_doc_id,
        similarity: bestScore
      };
    }
  }

  bumpMetric(db, 'misses');
  return { hit: false, matchType: 'miss' };
}

module.exports = { lookupQuestion, cosineSimilarity, bumpMetric, todayKey, SEMANTIC_THRESHOLD };
