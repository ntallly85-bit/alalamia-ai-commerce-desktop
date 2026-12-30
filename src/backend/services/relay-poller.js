'use strict';

const nowIso = () => new Date().toISOString();

// سحب دوري لرسائل واتساب الواردة من جسر السيرفر، مع إيقاف نظيف عند الإغلاق.
function createRelayPoller({ relay, pollOnce, logs, intervalMs = 20000, maxBatch = 5 }) {
  let timer = null;
  let running = false;
  let closed = false;
  const state = { lastRunAt: null, lastError: null, lastResult: null, processed: 0, runs: 0 };

  async function tick() {
    if (running || closed) return { skipped: true };
    running = true;
    try {
      for (let index = 0; index < maxBatch; index += 1) {
        const result = await pollOnce();
        state.runs += 1;
        state.lastRunAt = nowIso();
        state.lastResult = result || null;
        if (result?.claimed) state.processed += 1;
        if (!result?.claimed) break;
      }
      state.lastError = null;
      return { ok: true };
    } catch (error) {
      state.lastError = error.message;
      logs?.warn('relay-poller', 'دورة سحب فاشلة', { error: error.message });
      return { ok: false, error: error.message };
    } finally {
      running = false;
    }
  }

  function start() {
    if (closed) throw new Error('المُسحاب مُغلق');
    if (!relay?.status?.().configured) throw new Error('جسر واتساب غير مهيأ (baseUrl/keyId/secret)');
    if (timer) return status();
    timer = setInterval(() => { void tick(); }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    void tick();
    return status();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    return status();
  }

  function status() {
    return { running: Boolean(timer), intervalMs, maxBatch, ...state };
  }

  function close() {
    stop();
    closed = true;
  }

  return { start, stop, status, tick, close };
}

module.exports = { createRelayPoller };
