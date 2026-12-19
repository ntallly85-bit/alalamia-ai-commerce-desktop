'use strict';

const crypto = require('crypto');
const { AppError, ERROR_CODES } = require('../shared/errors');
const { postJson, probe } = require('./http-transport');

const API_VERSION = 'v1';
const USER_AGENT = 'AlalamiaAI-Windows/1.0';
const WRITE_ACTIONS = new Set(['cart.create', 'cart.add', 'cart.update', 'cart.remove', 'checkout.link', 'products.update', 'products.archive', 'orders.update_status']);

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function newNonce() {
  return crypto.randomBytes(16).toString('hex');
}

function newCorrelationId() {
  return `cor_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}

class BridgeClient {
  constructor({ getConfig, logs, timeoutMs = 20000, connectTimeoutMs = 8000, onStatus }) {
    this.getConfig = getConfig;
    this.logs = logs;
    this.defaultTimeout = timeoutMs;
    this.defaultConnectTimeout = connectTimeoutMs;
    this.onStatus = onStatus;
    this.lastHealth = null;
    this.state = {
      lastCheckAt: null,
      lastSuccessAt: null,
      lastError: null,
      lastErrorStage: null,
      lastStage: null,
      consecutiveFailures: 0,
      versions: { laravel: null, php: null },
      addresses: []
    };
  }

  config() {
    const cfg = this.getConfig() || {};
    if (!cfg.baseUrl || !cfg.keyId || !cfg.secret) {
      const missing = [!cfg.baseUrl && 'عنوان الجسر', !cfg.keyId && 'معرّف المفتاح', !cfg.secret && 'السر'].filter(Boolean).join('، ');
      throw new AppError(ERROR_CODES.BRIDGE_CONFIG, `اتصال المتجر غير مهيأ: ${missing} غير مضبوط.`, 503);
    }
    return cfg;
  }

  sign({ action, body, timestamp, nonce, secret }) {
    const canonical = ['ALAMIA1', 'POST', action, API_VERSION, timestamp, nonce, sha256Hex(body)].join('\n');
    return crypto.createHmac('sha256', secret).update(canonical).digest('hex');
  }

  record(status) {
    this.lastHealth = status;
    this.state.lastCheckAt = status.checkedAt;
    this.state.lastStage = status.stage;
    if (status.ok) {
      this.state.lastSuccessAt = status.checkedAt;
      this.state.consecutiveFailures = 0;
      this.state.lastError = null;
      this.state.lastErrorStage = null;
      if (status.laravel) this.state.versions.laravel = status.laravel;
      if (status.php) this.state.versions.php = status.php;
    } else {
      this.state.consecutiveFailures += 1;
      this.state.lastError = status.error;
      this.state.lastErrorStage = status.stage;
    }
    if (status.addresses) this.state.addresses = status.addresses;
    try { this.onStatus?.(this.status()); } catch { /* persistence must never break a request */ }
  }

  status() {
    return {
      ok: this.lastHealth?.ok ?? null,
      stage: this.state.lastStage,
      lastCheckAt: this.state.lastCheckAt,
      lastSuccessAt: this.state.lastSuccessAt,
      lastError: this.state.lastError,
      lastErrorStage: this.state.lastErrorStage,
      consecutiveFailures: this.state.consecutiveFailures,
      versions: this.state.versions,
      addresses: this.state.addresses
    };
  }

  /** A request that never reached the server is always safe to repeat. */
  retryable(netError, action) {
    if (action === 'notifications.fcm.send') return false;
    if (['dns', 'tcp', 'tls'].includes(netError?.stage)) return true;
    if (WRITE_ACTIONS.has(action)) return false;
    return ['timeout', 'network'].includes(netError?.stage);
  }

  async request(action, payload = {}, options = {}) {
    const cfg = this.config();
    const body = JSON.stringify(payload ?? {});
    const timeoutMs = options.timeoutMs || cfg.timeoutMs || this.defaultTimeout;
    const connectTimeoutMs = options.connectTimeoutMs || cfg.connectTimeoutMs || this.defaultConnectTimeout;
    const retryCfg = { attempts: 3, baseDelayMs: 500, ...(cfg.retry || {}) };
    const fcmSend = action === 'notifications.fcm.send';
    const attempts = fcmSend ? 1 : options.retries !== undefined ? options.retries : retryCfg.attempts;
    const idempotencyKey = options.idempotencyKey || `idem_${crypto.randomBytes(12).toString('hex')}`;
    const correlationId = options.correlationId || newCorrelationId();
    const url = `${cfg.baseUrl}${cfg.baseUrl.includes('?') ? '&' : '?'}action=${encodeURIComponent(action)}&v=${API_VERSION}`;
    let lastError = null;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const nonce = newNonce();
      const signature = this.sign({ action, body, timestamp, nonce, secret: cfg.secret });
      const headers = {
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
      };

      let response;
      try {
        response = await postJson({ url, body, headers, timeoutMs, connectTimeoutMs, noRetries: fcmSend });
      } catch (netError) {
        lastError = new AppError(
          netError.code === 'TIMEOUT' ? ERROR_CODES.UPSTREAM_TIMEOUT : ERROR_CODES.UPSTREAM_UNAVAILABLE,
          `تعذر الوصول إلى الجسر (${netError.code}${netError.address ? ` عند ${netError.address}` : ''})${netError.originalMessage ? `: ${netError.originalMessage}` : ''}`,
          netError.code === 'TIMEOUT' ? 504 : 502,
          { stage: netError.stage, code: netError.code, hint: netError.hint, address: netError.address, attempts: netError.attempts }
        );
        lastError.correlationId = correlationId;
        if (fcmSend) {
          const definitelyNotSubmitted = ['DNS_FAILED', 'TCP_REFUSED', 'TCP_UNREACHABLE'].includes(netError.code);
          lastError.retryable = false;
          lastError.uncertain = !definitelyNotSubmitted;
          lastError.sendAttempted = !definitelyNotSubmitted;
          if (lastError.uncertain) lastError.code = 'UNCERTAIN_EXTERNAL_RESULT';
        }
        this.logs?.warn('bridge', 'فشل النقل إلى الجسر', { action, stage: netError.stage, code: netError.code, address: netError.address });
        if (attempt === attempts - 1 || !this.retryable(netError, action)) {
          this.record({
            ok: false,
            error: lastError.message,
            code: lastError.code,
            stage: netError.stage,
            hint: netError.hint,
            checkedAt: new Date().toISOString(),
            addresses: netError.resolvedAddresses
          });
          throw lastError;
        }
        await this.backoff(retryCfg, attempt);
        continue;
      }

      let data = null;
      try { data = response.text ? JSON.parse(response.text) : null; } catch { data = null; }
      const addresses = response.resolvedAddresses || [`${response.address} (IPv${response.family})`];

      if (response.statusCode < 200 || response.statusCode >= 300 || !data || data.ok !== true) {
        const errCode = data?.error?.code || mapHttpStatus(response.statusCode);
        const errMsg = data?.error?.message || `فشل الاتصال بالجسر (HTTP ${response.statusCode})`;
        const error = new AppError(errCode, errMsg, response.statusCode >= 400 ? response.statusCode : 502, data?.error?.details);
        error.correlationId = data?.correlation_id || correlationId;
        error.stage = 'http';
        if (fcmSend) {
          error.retryable = false;
          const clearRejection = (response.statusCode >= 400 && response.statusCode < 500 && ![408, 409].includes(response.statusCode))
            || (data?.ok === false && ['FCM_PROVIDER_REJECTED', 'VALIDATION_ERROR', 'UNAUTHORIZED', 'FORBIDDEN', 'UPSTREAM_AUTH_ERROR', 'BRIDGE_NOT_CONFIGURED', 'NOT_FOUND'].includes(errCode)
              && response.statusCode < 500);
          error.uncertain = !clearRejection || data?.error?.uncertain === true || data?.error?.details?.uncertain === true
            || ['UNCERTAIN_EXTERNAL_RESULT', 'UPSTREAM_TIMEOUT', 'TIMEOUT'].includes(errCode);
          error.sendAttempted = error.uncertain;
          if (error.uncertain) error.code = 'UNCERTAIN_EXTERNAL_RESULT';
        }
        lastError = error;
        if (!isRetryableStatus(response.statusCode) || attempt === attempts - 1) {
          this.record({ ok: false, error: errMsg, code: errCode, stage: 'http', httpStatus: response.statusCode, checkedAt: new Date().toISOString(), addresses });
          throw error;
        }
        await this.backoff(retryCfg, attempt);
        continue;
      }

      const ok = {
        ok: true,
        status: data.data?.status || 'ok',
        laravel: data.data?.laravel || null,
        php: data.data?.php || null,
        app: data.data?.app || null,
        locale: data.data?.locale || null,
        stage: 'ok',
        httpStatus: response.statusCode,
        durationMs: response.totalMs,
        connectMs: response.connectMs,
        tls: response.tls,
        addresses,
        checkedAt: new Date().toISOString()
      };
      this.record(ok);
      return { data: data.data, meta: data.meta || {}, correlationId: data.correlation_id || correlationId };
    }

    this.record({ ok: false, error: lastError?.message, code: lastError?.code, stage: 'network', checkedAt: new Date().toISOString() });
    throw lastError || new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'تعذر الاتصال بالمتجر', 502);
  }

  async backoff(retryCfg, attempt) {
    const delay = Math.min(5000, (retryCfg.baseDelayMs || 500) * 2 ** attempt) + Math.floor(Math.random() * 200);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }

  async health() {
    try {
      const cfg = this.config();
      const result = await this.request('health', {}, { retries: 1, timeoutMs: Math.min(cfg.timeoutMs || this.defaultTimeout, 10000) });
      return { ok: true, ...result.data, checkedAt: new Date().toISOString(), stage: 'ok' };
    } catch (error) {
      return {
        ok: false,
        error: error.message,
        code: error.details?.code || error.code,
        hint: error.details?.hint || null,
        stage: error.details?.stage || error.stage || 'unknown',
        address: error.details?.address || null,
        checkedAt: new Date().toISOString()
      };
    }
  }

  /** Layered diagnosis: config -> dns -> tcp -> tls -> signed request. */
  async diagnose() {
    const started = Date.now();
    const report = { ok: false, startedAt: new Date(started).toISOString(), steps: [] };
    let cfg;
    try {
      cfg = this.config();
    } catch (error) {
      report.steps.push({ name: 'config', ok: false, code: error.code, error: error.message });
      return report;
    }
    report.baseUrl = cfg.baseUrl;
    report.keyId = cfg.keyId;
    report.steps.push({ name: 'config', ok: true, detail: `${cfg.baseUrl} (key: ${cfg.keyId})` });

    const transport = await probe({ url: cfg.baseUrl, timeoutMs: Math.min(6000, cfg.timeoutMs || 6000) });
    report.steps.push(...transport.steps);
    report.addresses = transport.addresses?.map((item) => `${item.address} (IPv${item.family})`) || [];

    if (!transport.ok) {
      report.durationMs = Date.now() - started;
      const failed = transport.steps.find((step) => !step.ok);
      report.code = failed?.code;
      report.hint = failed?.hint;
      return report;
    }

    const httpStart = Date.now();
    try {
      const result = await this.request('health', {}, { retries: 1, timeoutMs: Math.min(10000, cfg.timeoutMs || 10000) });
      report.steps.push({ name: 'request', ok: true, ms: Date.now() - httpStart, detail: `HTTP ${this.lastHealth?.httpStatus || 200}` });
      report.steps.push({ name: 'auth', ok: true, detail: `التوقيع مقبول (key ${cfg.keyId})` });
      report.steps.push({ name: 'laravel', ok: true, detail: `Laravel ${result.data?.laravel || '—'} · PHP ${result.data?.php || '—'}` });
      report.ok = true;
      report.health = result.data;
      report.durationMs = Date.now() - started;
      return report;
    } catch (error) {
      report.steps.push({
        name: 'request',
        ok: false,
        ms: Date.now() - httpStart,
        code: error.code,
        httpStatus: error.status,
        error: error.message,
        hint: error.details?.hint
      });
      report.code = error.code;
      report.durationMs = Date.now() - started;
      return report;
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
  lowStock(params = {}) { return this.request('products.low_stock', params); }
  listOrders(params = {}) { return this.request('orders.list', params); }
  salesSummary(params = {}) { return this.request('sales.summary', params); }
  productsSales(params = {}) { return this.request('products.sales', params); }
  getOrderStatus(params) { return this.request('orders.status', params); }
  updateProduct(params) { return this.request('products.update', params); }
  archiveProduct(params) { return this.request('products.archive', params); }
  updateOrderStatus(params) { return this.request('orders.update_status', params); }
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

module.exports = { BridgeClient, API_VERSION, sha256Hex, newNonce, newCorrelationId, WRITE_ACTIONS };
