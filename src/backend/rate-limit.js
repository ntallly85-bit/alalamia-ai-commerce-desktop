'use strict';

const { AppError, ERROR_CODES } = require('../shared/errors');

function createRateLimiter({ windowMs, max, blockMs = windowMs }) {
  const buckets = new Map();
  const timer = setInterval(cleanup, Math.max(60_000, windowMs));
  timer.unref?.();

  function now() {
    return Date.now();
  }

  function current(key) {
    const entry = buckets.get(key);
    if (!entry) return null;
    if (entry.blockedUntil > now()) return entry;
    if (entry.resetAt <= now()) {
      buckets.delete(key);
      return null;
    }
    return entry;
  }

  function consume(key) {
    const normalized = String(key);
    let entry = current(normalized);
    if (!entry) {
      entry = { count: 0, resetAt: now() + windowMs, blockedUntil: 0 };
      buckets.set(normalized, entry);
    }
    if (entry.blockedUntil > now()) {
      throw tooMany(Math.ceil((entry.blockedUntil - now()) / 1000));
    }
    entry.count += 1;
    if (entry.count > max) {
      entry.blockedUntil = now() + blockMs;
      throw tooMany(Math.ceil(blockMs / 1000));
    }
    return { remaining: Math.max(0, max - entry.count), resetAt: entry.resetAt };
  }

  function reset(key) {
    buckets.delete(String(key));
  }

  function cleanup() {
    const timestamp = now();
    for (const [key, entry] of buckets) {
      if (Math.max(entry.resetAt, entry.blockedUntil) <= timestamp) buckets.delete(key);
    }
  }

  return { consume, reset, cleanup, size: () => buckets.size };
}

function tooMany(retryAfterSec) {
  return new AppError(ERROR_CODES.RATE_LIMITED, 'عدد المحاولات كبير. أعد المحاولة لاحقًا.', 429, { retryAfterSec });
}

module.exports = { createRateLimiter };
