'use strict';

const crypto = require('crypto');
const { AppError, ERROR_CODES } = require('../shared/errors');
const { postJson } = require('./http-transport');

const API_VERSION = 'v1';
const USER_AGENT = 'AlalamiaAI-Windows/1.0';

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function deriveOpsBaseUrl(baseUrl) {
  const parsed = new URL(String(baseUrl || '').trim());
  if (/ai-agent-bridge\.php$/i.test(parsed.pathname)) {
    parsed.pathname = parsed.pathname.replace(/ai-agent-bridge\.php$/i, 'ops-bridge.php');
  } else if (parsed.pathname.endsWith('/')) {
    parsed.pathname += 'ops-bridge.php';
  } else {
    parsed.pathname = parsed.pathname.replace(/[^/]*$/, 'ops-bridge.php');
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

class OpsBridgeClient {
  constructor({ getConfig, logs, timeoutMs = 20000, connectTimeoutMs = 8000 }) {
    this.getConfig = getConfig;
    this.logs = logs;
    this.timeoutMs = timeoutMs;
    this.connectTimeoutMs = connectTimeoutMs;
  }

  config() {
    const cfg = this.getConfig() || {};
    if (!cfg.baseUrl || !cfg.keyId || !cfg.secret) {
      throw new AppError(ERROR_CODES.BRIDGE_CONFIG, 'اتصال جسر العمليات غير مهيأ', 503);
    }
    return cfg;
  }

  sign(action, body, timestamp, nonce, secret) {
    const canonical = ['ALAMIA1', 'POST', action, API_VERSION, timestamp, nonce, sha256Hex(body)].join('\n');
    return crypto.createHmac('sha256', secret).update(canonical).digest('hex');
  }

  async request(action, payload = {}) {
    const cfg = this.config();
    const body = JSON.stringify(payload || {});
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomBytes(16).toString('hex');
    const signature = this.sign(action, body, timestamp, nonce, cfg.secret);
    const url = `${cfg.baseUrl}${cfg.baseUrl.includes('?') ? '&' : '?'}action=${encodeURIComponent(action)}&v=${API_VERSION}`;
    let response;
    try {
      response = await postJson({
        url,
        body,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': USER_AGENT,
          'X-Alamia-Key-Id': cfg.keyId,
          'X-Alamia-Timestamp': timestamp,
          'X-Alamia-Nonce': nonce,
          'X-Alamia-Signature': signature,
          'X-Alamia-Content-SHA256': sha256Hex(body),
          'X-Alamia-Idempotency-Key': `ops_${crypto.randomBytes(12).toString('hex')}`
        },
        timeoutMs: cfg.timeoutMs || this.timeoutMs,
        connectTimeoutMs: cfg.connectTimeoutMs || this.connectTimeoutMs,
        noRetries: true
      });
    } catch (error) {
      this.logs?.warn('ops-bridge', 'فشل الوصول إلى جسر العمليات', { action, stage: error.stage, code: error.code });
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, `تعذر الوصول إلى جسر العمليات (${error.code || 'NETWORK_ERROR'})`, 502);
    }

    let data = null;
    try { data = response.text ? JSON.parse(response.text) : null; } catch { data = null; }
    if (response.statusCode < 200 || response.statusCode >= 300 || !data || data.ok !== true) {
      const message = data?.error?.message || `فشل جسر العمليات (HTTP ${response.statusCode})`;
      throw new AppError(data?.error?.code || ERROR_CODES.UPSTREAM_UNAVAILABLE, message, response.statusCode >= 400 ? response.statusCode : 502);
    }
    return data.data;
  }

  snapshot() { return this.request('ops.inventory.snapshot'); }
  stats() { return this.request('ops.inventory.stats'); }
  movements(filters = {}) { return this.request('ops.inventory.movements', filters); }
  backInStock(filters = {}) { return this.request('ops.inventory.back_in_stock', filters); }
  restockDemand(productId = null) { return this.request('ops.inventory.restock_demand', { product_id: productId }); }
  unnotified(productId = null, limit = 100) { return this.request('ops.inventory.unnotified', { product_id: productId, limit }); }
  notifications(limit = 100) { return this.request('ops.inventory.notifications', { limit }); }
  markNotified(movementId, restockCustomerId, status = 'recorded') {
    return this.request('ops.inventory.mark_notified', { movement_id: movementId, restock_customer_id: restockCustomerId, status });
  }
  calendarSources(enabledOnly = false) { return this.request('ops.calendar.sources', { enabled_only: enabledOnly }); }
  saveCalendarSource(payload) { return this.request('ops.calendar.save_source', payload); }
  calendarEvents(filters = {}) { return this.request('ops.calendar.events', filters); }
  syncCalendar(sourceId) { return this.request('ops.calendar.sync', { source_id: sourceId }); }
  confirmCalendarEvent(eventId, sourceUrl, employeeId = null) {
    return this.request('ops.calendar.confirm_event', { event_id: eventId, source_url: sourceUrl, employee_id: employeeId });
  }
}

module.exports = { OpsBridgeClient, deriveOpsBaseUrl };
