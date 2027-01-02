'use strict';

/**
 * Phase 7.2 — WAHA (WhatsApp HTTP API) integration, reply-only policy.
 *
 * WAHA runs as a local subprocess (spawned by Electron main via waha-manager,
 * or manually during development). This service is the HTTP client + webhook
 * verifier + inbound adapter:
 *  - sendText: POST /api/sendText with X-Api-Key (used by the whatsapp_web
 *    channel branch in channels.js). Policy: this channel only REPlies to
 *    inbound messages (see docs/waha/ANALYSIS.md §4.1) — initiation is
 *    blocked here and in channels.sendText.
 *  - verifyWebhook: HMAC-SHA512 over the raw body, timing-safe compare.
 *  - parseWebhook: WAHA envelope -> { phone, name, text, meta } for
 *    channelManager.handleInbound, with @lid handling and fromMe filtering.
 */

const crypto = require('crypto');
const security = require('../security');
const { AppError, ERROR_CODES } = require('../../shared/errors');

function timingSafeEqualHex(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyWahaHmac(rawBody, signatureHex, secret) {
  if (!rawBody || !signatureHex || !secret) return false;
  const expected = crypto.createHmac('sha512', String(secret)).update(rawBody).digest('hex');
  return timingSafeEqualHex(expected, String(signatureHex).toLowerCase());
}

/** Convert a WAHA chatId/from into a phone-ish identity + reply target. */
function parseChatIdentity(from) {
  const raw = String(from || '').trim();
  if (!raw) return { phone: '', chatId: '', isLid: false };
  const at = raw.lastIndexOf('@');
  const local = at >= 0 ? raw.slice(0, at) : raw;
  const domain = at >= 0 ? raw.slice(at + 1) : '';
  const digits = local.replace(/[^\d]/g, '');
  const isLid = domain === 'lid';
  // For @lid the local part is an opaque id, not a phone number; keep it as the
  // conversation key and reply to the exact same chatId. Phone stays empty
  // until LID->phone resolution (contacts API) is wired.
  return { phone: isLid ? '' : digits, chatId: raw, isLid };
}

function createWahaService({ baseUrl, apiKey: initialApiKey, webhookSecret: initialWebhookSecret, session = 'main', logs, fetchImpl } = {}) {
  const doFetch = fetchImpl || ((...args) => fetch(...args));
  const base = String(baseUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  // Mutable credentials: index.js may inject locally-persisted secrets after
  // construction (waha.apiKey = ...). Closing over the constructor params
  // would silently keep sending the old (empty) key — WAHA then answers 401
  // and status() degrades to UNKNOWN with no QR. Keep them on `service`.
  let apiKey = initialApiKey || '';
  let webhookSecret = initialWebhookSecret || '';

  async function request(path, { method = 'GET', body, accept } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['X-Api-Key'] = apiKey;
    if (accept) headers.Accept = accept;
    const res = await doFetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000)
    });
    return res;
  }

  async function ping() {
    try {
      const res = await request('/ping');
      return res.ok;
    } catch { return false; }
  }

  async function getStatus() {
    const res = await request(`/api/sessions/${encodeURIComponent(session)}`);
    if (!res.ok) throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, `WAHA session status failed (${res.status})`, 502);
    const data = await res.json().catch(() => ({}));
    return { name: data.name || session, status: data.status || 'UNKNOWN', me: data.me || null };
  }

  async function getQrBase64() {
    const res = await request(`/api/${encodeURIComponent(session)}/auth/qr`, { accept: 'application/json' });
    if (!res.ok) throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, `WAHA QR fetch failed (${res.status})`, 502);
    const data = await res.json().catch(() => ({}));
    if (!data.data) throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'WAHA QR unavailable', 502);
    return { mimetype: data.mimetype || 'image/png', data: data.data };
  }

  async function listSessions() {
    // Discovery only: official WAHA exposes GET /api/sessions; WAHA-Go may
    // differ. Never assume — return [] when the shape is unknown so the
    // dashboard still works, and never delete/modify any session here.
    try {
      const res = await request('/api/sessions');
      if (!res.ok) return [];
      const data = await res.json().catch(() => null);
      const rows = Array.isArray(data) ? data : (data?.sessions || data?.data || []);
      if (!Array.isArray(rows)) return [];
      return rows.map((row) => ({
        name: row.name || row.session || row.id || null,
        status: row.status || 'UNKNOWN',
        me: row.me || null
      })).filter((row) => row.name);
    } catch { return []; }
  }

  async function sendSeen(chatId, messageIds) {
    const res = await request('/api/sendSeen', {
      method: 'POST',
      body: { session, chatId, ...(messageIds?.length ? { messageIds } : {}) }
    });
    return res.ok;
  }

  async function sendText(chatId, text) {
    let target = String(chatId || '').trim();
    if (/^\+?\d{6,20}$/.test(target)) target = `${target.replace(/^\+/, '')}@c.us`;
    const res = await request('/api/sendText', {
      method: 'POST',
      body: { session, chatId: target, text: String(text).slice(0, 4096) }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, data?.message || `WAHA sendText failed (${res.status})`, 502);
    }
    return { sent: true, provider: 'waha', messageId: data?.id || data?._data?.id?.id || null };
  }

  /**
   * Parse a verified WAHA webhook envelope into handleInbound params.
   * Returns null for non-message events, fromMe echoes, media-only, or empty text.
   */
  function parseWebhook(envelope) {
    if (!envelope || envelope.event !== 'message') return null;
    const payload = envelope.payload || {};
    if (payload.fromMe === true) return null;
    const text = String(payload.body || '').trim();
    if (!text) return null;
    const { phone, chatId, isLid } = parseChatIdentity(payload.from);
    if (!chatId) return null;
    const name = payload._data?.notifyName || payload._data?.pushName || null;
    return {
      phone: phone || chatId,
      name,
      text,
      meta: {
        source: 'waha',
        providerMessageId: payload.id || null,
        chatId,
        isLid,
        session: envelope.session || session,
        engine: envelope.engine || null,
        messageIds: payload.id ? [payload.id] : []
      }
    };
  }

  function verifyWebhook({ rawBody, signature }) {
    if (!webhookSecret) throw new AppError(ERROR_CODES.FORBIDDEN, 'WAHA webhook secret غير مضبوط؛ رُفض الطلب', 403);
    if (!verifyWahaHmac(rawBody, signature, webhookSecret)) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'توقيع WAHA Webhook غير صالح', 403);
    }
    return true;
  }

  const service = {
    ping, getStatus, getQrBase64, listSessions, sendSeen, sendText, parseWebhook, verifyWebhook,
    baseUrl: base, session,
    // Credentials are read through these accessors so post-construction
    // injection (index.js local secrets file) takes effect immediately.
    get apiKey() { return apiKey; },
    set apiKey(value) { apiKey = value || ''; },
    get webhookSecret() { return webhookSecret; },
    set webhookSecret(value) { webhookSecret = value || ''; },
    // status helper shared by server routes + IPC
    async status() {
      const up = await ping();
      if (!up) return { up: false, status: 'STOPPED', needsQr: false };
      try {
        const s = await getStatus();
        return { up: true, status: s.status, needsQr: s.status === 'SCAN_QR_CODE', me: s.me };
      } catch (error) {
        logs?.warn?.('waha', 'تعذر قراءة حالة جلسة WAHA', { error: error.message });
        return { up: true, status: 'UNKNOWN', needsQr: false };
      }
    }
  };
  return service;
}

module.exports = { createWahaService, verifyWahaHmac, parseChatIdentity };
