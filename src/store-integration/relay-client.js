'use strict';

const crypto = require('crypto');
const { AppError, ERROR_CODES } = require('../shared/errors');

const API_VERSION = 'v1';
const ACTIONS = new Set(['wa.events.claim', 'wa.events.ack']);

/**
 * عميل جسر واتساب (relay) على السيرفر. الاستقبال من Meta يبقى على السيرفر،
 * والديسكتوب يسحب الأحداث الموقّعة ويعالجها ثم يؤكدها.
 */
function createRelayClient({ getConfig, logs, fetchImpl } = {}) {
  const doFetch = fetchImpl || ((...args) => fetch(...args));

  function config() {
    const cfg = getConfig?.() || {};
    if (cfg.enabled !== true) {
      throw new AppError(ERROR_CODES.BRIDGE_CONFIG, 'جسر واتساب (relay) غير مفعّل', 503);
    }
    if (!cfg.baseUrl || !cfg.keyId || !cfg.secret) {
      const missing = [!cfg.baseUrl && 'baseUrl', !cfg.keyId && 'keyId', !cfg.secret && 'secret'].filter(Boolean).join('، ');
      throw new AppError(ERROR_CODES.BRIDGE_CONFIG, `إعداد relay ناقص: ${missing}`, 503);
    }
    return cfg;
  }

  function sign({ action, body, timestamp, nonce, secret }) {
    const bodyHash = crypto.createHash('sha256').update(body).digest('hex');
    const canonical = ['ALAMIA1', 'POST', action, API_VERSION, timestamp, nonce, bodyHash].join('\n');
    return crypto.createHmac('sha256', secret).update(canonical).digest('hex');
  }

  async function request(action, payload = {}, { timeoutMs = 20000 } = {}) {
    if (!ACTIONS.has(action)) {
      throw new AppError(ERROR_CODES.VALIDATION, `إجراء relay غير مدعوم: ${action}`, 400);
    }
    const cfg = config();
    const body = JSON.stringify(payload ?? {});
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomBytes(16).toString('hex');
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': 'AlalamiaAI-Windows/1.0',
      'X-Alamia-Key-Id': cfg.keyId,
      'X-Alamia-Timestamp': timestamp,
      'X-Alamia-Nonce': nonce,
      'X-Alamia-Signature': sign({ action, body, timestamp, nonce, secret: cfg.secret }),
      'X-Alamia-Content-SHA256': crypto.createHash('sha256').update(body).digest('hex')
    };
    const url = `${cfg.baseUrl}${cfg.baseUrl.includes('?') ? '&' : '?'}action=${encodeURIComponent(action)}&v=${API_VERSION}`;

    let response;
    try {
      response = await doFetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, `تعذر الوصول إلى relay واتساب: ${error.message}`, 502);
    }
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!response.ok || !data || data.ok !== true) {
      const code = data?.error?.code || 'RELAY_ERROR';
      const message = data?.error?.message || `فشل relay واتساب (HTTP ${response.status})`;
      throw new AppError(code, message, response.status >= 400 ? response.status : 502);
    }
    return data.data || {};
  }

  async function claim() {
    const data = await request('wa.events.claim', {});
    return data?.event || null;
  }

  async function ack(id, delivered) {
    return request('wa.events.ack', { id: Number(id), delivered: Boolean(delivered) });
  }

  /** سحب حدث واحد ومعالجته ثم تأكيده؛ التأكيد بالفشل يترك الحدث للإعادة. */
  async function pollOnce({ onEvent } = {}) {
    const event = await claim();
    if (!event) return { claimed: false };
    let delivered = true;
    let result = null;
    let error = null;
    try {
      result = (await onEvent?.(event)) ?? null;
    } catch (cause) {
      delivered = false;
      error = cause.message;
      logs?.warn('relay', 'فشل معالجة حدث واتساب', { id: event.id, error });
    }
    try {
      await ack(event.id, delivered);
    } catch (cause) {
      logs?.warn('relay', 'فشل تأكيد حدث واتساب', { id: event.id, error: cause.message });
    }
    return { claimed: true, id: event.id, delivered, result, error };
  }

  function status() {
    const cfg = getConfig?.() || {};
    return {
      enabled: cfg.enabled === true,
      configured: Boolean(cfg.baseUrl && cfg.keyId && cfg.secret),
      baseUrl: cfg.baseUrl || null
    };
  }

  return { claim, ack, pollOnce, status, sign };
}

module.exports = { createRelayClient, API_VERSION };
