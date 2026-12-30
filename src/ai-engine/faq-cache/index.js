'use strict';

const { normalizeQuestion, hashQuestion, isBlacklisted } = require('./normalize');
const { lookupQuestion, cosineSimilarity, bumpMetric, todayKey, SEMANTIC_THRESHOLD } = require('./lookup');
const { storeEntry, invalidateByDoc, recordUnanswered, getAnalytics, MIN_CONFIDENCE } = require('./store');

function createFaqCache({ db, events } = {}) {
  const api = {
    normalize: normalizeQuestion,
    hash: hashQuestion,
    isBlacklisted,
    lookup: (question, options) => lookupQuestion(db, question, options),
    store: (entry) => storeEntry(db, entry),
    storeAsync: (entry) => {
      const timer = setTimeout(() => {
        try { storeEntry(db, entry); } catch { /* ignore async cache write error */ }
      }, 0);
      timer.unref?.();
    },
    invalidateByDoc: (docId) => invalidateByDoc(db, docId),
    recordAiCall: () => bumpMetric(db, 'ai_calls'),
    recordUnanswered: (question) => recordUnanswered(db, question),
    analytics: (day) => getAnalytics(db, day)
  };

  if (events && typeof events.on === 'function') {
    events.on('doc.updated', (payload) => {
      const docId = payload?.docId ?? payload?.id ?? payload;
      if (docId !== null && docId !== undefined) {
        api.invalidateByDoc(docId);
      }
    });
  }

  return api;
}

module.exports = {
  createFaqCache,
  normalizeQuestion,
  hashQuestion,
  isBlacklisted,
  cosineSimilarity,
  SEMANTIC_THRESHOLD,
  MIN_CONFIDENCE,
  todayKey
};
