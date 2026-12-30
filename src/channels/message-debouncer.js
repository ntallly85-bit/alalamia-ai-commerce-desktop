'use strict';

const DEFAULT_DELAY_MS = 4000;
const DEFAULT_MAX_WAIT_MS = 10000;

/**
 * يجمع رسائل العميل المتتالية في رد واحد: كل رسالة جديدة تؤجل الإرسال
 * حتى يسكت العميل، مع سقف زمني حتى لا يتأخر الرد كثيرًا.
 * delayMs = 0 يعطّل التجميع (المستخدم في الاختبارات والمسارات المباشرة).
 */
function createMessageDebouncer(options = {}) {
  const delayMs = Number.isFinite(Number(options.delayMs)) ? Math.max(0, Number(options.delayMs)) : DEFAULT_DELAY_MS;
  const maxWaitMs = Math.max(delayMs, Number.isFinite(Number(options.maxWaitMs)) ? Number(options.maxWaitMs) : DEFAULT_MAX_WAIT_MS);
  const timers = options.timers || { setTimeout, clearTimeout };
  const clock = options.now || Date.now;
  const onError = typeof options.onError === 'function' ? options.onError : () => {};
  const pending = new Map();

  function finish(key) {
    const entry = pending.get(key);
    if (!entry) return null;
    pending.delete(key);
    timers.clearTimeout(entry.timer);
    const merged = entry.texts.join('\n');
    Promise.resolve()
      .then(() => entry.onFlush(merged, { key, count: entry.texts.length }))
      .catch((error) => onError(error, { key, text: merged }));
    return merged;
  }

  return {
    delayMs,
    maxWaitMs,
    isEnabled() {
      return delayMs > 0;
    },
    push(key, text, onFlush) {
      const value = String(text ?? '').trim();
      if (!delayMs || !value) return { buffered: false, count: 0, waitMs: 0 };
      let entry = pending.get(key);
      if (entry) {
        timers.clearTimeout(entry.timer);
      } else {
        entry = { texts: [], firstAt: clock(), timer: null, onFlush };
        pending.set(key, entry);
      }
      if (typeof onFlush === 'function') entry.onFlush = onFlush;
      entry.texts.push(value);
      // السقف الزمني يُحسب من أول رسالة في النافذة، لا من آخرها.
      const waited = clock() - entry.firstAt;
      const waitMs = Math.max(0, Math.min(delayMs, maxWaitMs - waited));
      entry.timer = timers.setTimeout(() => finish(key), waitMs);
      return { buffered: true, count: entry.texts.length, waitMs };
    },
    flushNow(key) {
      return finish(key);
    },
    cancel(key) {
      const entry = pending.get(key);
      if (!entry) return false;
      pending.delete(key);
      timers.clearTimeout(entry.timer);
      return true;
    },
    close() {
      const dropped = pending.size;
      for (const entry of pending.values()) timers.clearTimeout(entry.timer);
      pending.clear();
      return { dropped };
    },
    pendingCount() {
      return pending.size;
    },
    pendingKeys() {
      return [...pending.keys()];
    }
  };
}

module.exports = { createMessageDebouncer, DEFAULT_DELAY_MS, DEFAULT_MAX_WAIT_MS };
