'use strict';

/**
 * مجمّع رسائل العميل المتتالية (Message Debouncer) لتوليد رد واحد متكامل.
 * - الافتراضي: 4 ثوانٍ انتظار، حد أقصى 10 ثوانٍ، و0 للتعطيل الفوري (مناسب للاختبارات).
 * - ينظّف جميع المؤقتات عند الإغلاق عبر destroy().
 */
function createMessageDebouncer({ delayMs = 4000, maxWaitMs = 10000 } = {}) {
  const safeDelay = Math.max(0, Number(delayMs) || 0);
  const safeMaxWait = Math.max(safeDelay, Number(maxWaitMs) || 10000);

  // مفتاح التجميع -> { texts: [], timer, firstAt, resolvers: [] }
  const buckets = new Map();

  function flush(key, handler) {
    const bucket = buckets.get(key);
    if (!bucket) return;
    buckets.delete(key);
    if (bucket.timer) clearTimeout(bucket.timer);

    const combinedText = bucket.texts.filter(Boolean).join('\n');
    const context = {
      count: bucket.texts.length,
      texts: bucket.texts,
      combinedText,
      lastPayload: bucket.lastPayload
    };

    Promise.resolve()
      .then(() => handler(context))
      .then((result) => {
        for (const r of bucket.resolvers) r.resolve(result);
      })
      .catch((error) => {
        for (const r of bucket.resolvers) r.reject(error);
      });
  }

  function enqueue(key, text, handler, payload = null) {
    if (safeDelay === 0) {
      return Promise.resolve().then(() => handler({
        count: 1,
        texts: [text],
        combinedText: String(text || ''),
        lastPayload: payload
      }));
    }

    return new Promise((resolve, reject) => {
      const nowMs = Date.now();
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { texts: [], timer: null, firstAt: nowMs, resolvers: [], lastPayload: payload };
        buckets.set(key, bucket);
      }
      bucket.texts.push(String(text || '').trim());
      bucket.lastPayload = payload;
      bucket.resolvers.push({ resolve, reject });

      if (bucket.timer) clearTimeout(bucket.timer);
      const elapsed = nowMs - bucket.firstAt;
      const remainingMax = Math.max(0, safeMaxWait - elapsed);
      const waitFor = Math.min(safeDelay, remainingMax);

      bucket.timer = setTimeout(() => flush(key, handler), waitFor);
      bucket.timer.unref?.();
    });
  }

  function pendingCount() {
    return buckets.size;
  }

  function destroy() {
    for (const bucket of buckets.values()) {
      if (bucket.timer) clearTimeout(bucket.timer);
      for (const r of bucket.resolvers) {
        r.resolve({ cancelled: true, replied: false });
      }
    }
    buckets.clear();
  }

  return { enqueue, pendingCount, destroy, delayMs: safeDelay, maxWaitMs: safeMaxWait };
}

module.exports = { createMessageDebouncer };
