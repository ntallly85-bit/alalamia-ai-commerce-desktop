'use strict';

const crypto = require('crypto');
const { AppError, ERROR_CODES } = require('../shared/errors');

const API_VERSION = 'v1';
const USER_AGENT = 'AlalamiaAI-Windows/1.0';

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function newNonce() {
  return crypto.randomBytes(16).toString('hex');
}

function newCorrelationId() {
  return `cor_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * Store bridge client.
 * Every request is signed:
 *   ALAMIA1\nPOST\n{action}\nv1\n{timestamp}\n{nonce}\n{sha256(body)}
 * Config is read lazily so connection settings can change without restarting.
 */
class BridgeClient {
  constructor({ getConfig, logs, timeoutMs = 20000, fetchImpl }) {
    this.getConfig = getConfig;
    this.logs = logs;
    this.defaultTimeout = timeoutMs;
    this.fetch = fetchImpl || globalThis.fetch;
    this.lastHealth = null;
  }

  config() {
    const cfg = this.getConfig() || {};
    if (!cfg.baseUrl || !cfg.keyId || !cfg.secret) {
      throw new AppError(ERROR_CODES.BRIDGE_CONFIG, 'اتصال المتجر غير مهيأ. أدخل عنوان الجسر ومعرّف المفتاح والسر في الإعدادات.', 503);
    }
    return cfg;
  }

  sign({ action, body, timestamp, nonce, secret }) {
    const canonical = ['ALAMIA1', 'POST', action, API_VERSION, timestamp, nonce, sha256Hex(body)].join('\n');
    return crypto.createHmac('sha256', secret).update(canonical).digest('hex');
  }

  async request(action, payload = {}, options = {}) {
    const cfg = this.config();
    const body = JSON.stringify(payload ?? {});
    const timeoutMs = options.timeoutMs || cfg.timeoutMs || this.defaultTimeout;
    const retryCfg = { attempts: 3, baseDelayMs: 500, ...(cfg.retry || {}) };
    const attempts = options.retries !== undefined ? options.retries : retryCfg.attempts;
    const idempotencyKey = options.idempotencyKey || `idem_${crypto.randomBytes(12).toString('hex')}`;
    const correlationId = options.correlationId || newCorrelationId();
    let lastError = null;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const nonce = newNonce();
      const signature = this.sign({ action, body, timestamp, nonce, secret: cfg.secret });
      const url = `${cfg.baseUrl}${cfg.baseUrl.includes('?') ? '&' : '?'}action=${encodeURIComponent(action)}&v=${API_VERSION}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await this.fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'User-Agent': USER_AGENT,
            'X-Alamia-Key-Id': cfg.keyId,
            'X-Alamia-Timestamp': timestamp,
            'X-Alamia-Nonce': nonce,
            'X-Alamia-Signature': signature,
            'X-Alamia-Content-SHA256': sha256Hex(body),
            'X-Alamia-Idempotency-Key': idempotencyKey,
            'X-Correlation-Id': correlationId
          },
          body,
          signal: controller.signal
        });
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch {
          data = null;
        }
        if (!res.ok || !data || data.ok !== true) {
          const errCode = data?.error?.code || mapHttpStatus(res.status);
          const errMsg = data?.error?.message || `فشل الاتصال بالجسر (HTTP ${res.status})`;
          const error = new AppError(errCode, errMsg, res.status >= 400 ? res.status : 502, data?.error?.details);
          error.correlationId = data?.correlation_id || correlationId;
          if (!isRetryableStatus(res.status) || attempt === attempts - 1) throw error;
          lastError = error;
        } else {
          this.lastHealth = { ok: true, at: new Date().toISOString(), action };
          return { data: data.data, meta: data.meta || {}, correlationId: data.correlation_id || correlationId };
        }
      } catch (error) {
        if (error instanceof AppError && !isRetryableStatus(error.status) && error.status < 500) throw error;
        lastError = normalizeNetworkError(error);
        if (attempt === attempts - 1) break;
      } finally {
        clearTimeout(timer);
      }
      const delay = retryCfg.baseDelayMs * 2 ** attempt + Math.floor(Math.random() * 200);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    this.lastHealth = { ok: false, at: new Date().toISOString(), error: lastError?.message };
    this.logs?.warn('bridge', 'فشل طلب الجسر بعد المحاولات', { action, error: lastError?.message });
    throw lastError || new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'تعذر الاتصال بالمتجر', 502);
  }

  async health() {
    try {
      const result = await this.request('health', {}, { retries: 1, timeoutMs: 8000 });
      return { ok: true, ...result.data, checkedAt: new Date().toISOString() };
    } catch (error) {
      return { ok: false, error: error.message, code: error.code, checkedAt: new Date().toISOString() };
    }
  }

  capabilities() { return this.request('capabilities'); }
  searchProducts(params) { return this.request('products.search', params); }
  getProduct(id) { return this.request('products.get', { id }); }
  similarProducts(id) { return this.request('products.similar', { id }); }
  listCategories() { return this.request('catalog.categories'); }
  listBrands(params = {}) { return this.request('catalog.brands', params); }
  listVendors(params = {}) { return this.request('catalog.vendors', params); }
  listOffers(params = {}) { return this.request('catalog.offers', params); }
  createCart(params = {}) { return this.request('cart.create', params); }
  getCart(guestId) { return this.request('cart.get', { guest_id: guestId }); }
  addToCart(guestId, productId, quantity = 1, color = null, options = {}) {
    return this.request('cart.add', {
      guest_id: guestId,
      product_id: productId,
      quantity,
      color: color || undefined,
      options: options.options || {},
      variations: options.variations || undefined,
      buy_now: Boolean(options.buy_now)
    }, { idempotencyKey: options.idempotencyKey });
  }
  updateCartQuantity(guestId, itemId, quantity, options = {}) {
    return this.request('cart.update', { guest_id: guestId, item_id: itemId, quantity }, options);
  }
  removeCartItem(guestId, itemId, options = {}) {
    return this.request('cart.remove', { guest_id: guestId, item_id: itemId }, options);
  }
  checkoutLink(guestId, params = {}) {
    return this.request('checkout.link', { guest_id: guestId, ...params }, { idempotencyKey: params.idempotencyKey });
  }
  getOrderStatus(params) { return this.request('orders.status', params); }
}

function mapHttpStatus(status) {
  if (status === 401 || status === 403) return ERROR_CODES.UPSTREAM_AUTH;
  if (status === 404) return ERROR_CODES.NOT_FOUND;
  if (status === 409) return ERROR_CODES.BRIDGE_REPLAY;
  if (status === 429) return ERROR_CODES.RATE_LIMITED;
  if (status >= 500) return ERROR_CODES.UPSTREAM_UNAVAILABLE;
  return ERROR_CODES.UPSTREAM_UNAVAILABLE;
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

function normalizeNetworkError(error) {
  if (error?.name === 'AbortError') {
    return new AppError(ERROR_CODES.UPSTREAM_TIMEOUT, 'انتهت مهلة الاتصال بالجسر', 504);
  }
  if (error instanceof AppError) return error;
  return new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, `تعذر الوصول إلى الجسر: ${error?.message || 'خطأ شبكة'}`, 502);
}

module.exports = { BridgeClient, API_VERSION, sha256Hex, newNonce, newCorrelationId };
