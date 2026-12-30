'use strict';

const DEFAULT_DAILY_LIMIT = 1000;

function dayKey(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function createRateLimiter({ db, dailyLimit = DEFAULT_DAILY_LIMIT } = {}) {
  const limit = Math.max(1, Number(dailyLimit) || DEFAULT_DAILY_LIMIT);

  function bucketKey(senderKey = 'default', day = dayKey()) {
    return `${String(senderKey || 'default')}:${String(day || dayKey())}`;
  }

  function remaining(senderKey = 'default', day = dayKey()) {
    const row = db.get('SELECT sent_count FROM cart_rate_limits WHERE bucket_key = ?', [bucketKey(senderKey, day)]);
    const used = Number(row?.sent_count || 0);
    return Math.max(0, limit - used);
  }

  function canSend(senderKey = 'default', day = dayKey()) {
    return remaining(senderKey, day) > 0;
  }

  function tryConsume(senderKey = 'default', day = dayKey()) {
    const key = bucketKey(senderKey, day);
    const nowIso = new Date().toISOString();
    return db.transaction(() => {
      db.run(
        `INSERT INTO cart_rate_limits (bucket_key, sent_count, updated_at)
         VALUES (?, 0, ?)
         ON CONFLICT(bucket_key) DO NOTHING`,
        [key, nowIso]
      );
      const row = db.get('SELECT sent_count FROM cart_rate_limits WHERE bucket_key = ?', [key]);
      if (Number(row?.sent_count || 0) >= limit) return false;
      db.run('UPDATE cart_rate_limits SET sent_count = sent_count + 1, updated_at = ? WHERE bucket_key = ?', [nowIso, key]);
      return true;
    });
  }

  return { remaining, canSend, tryConsume, limit };
}

module.exports = { createRateLimiter, DEFAULT_DAILY_LIMIT, dayKey };
