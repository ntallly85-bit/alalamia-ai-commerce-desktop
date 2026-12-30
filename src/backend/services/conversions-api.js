'use strict';

const crypto = require('crypto');
const security = require('../security');
const { badRequest, AppError, ERROR_CODES } = require('../../shared/errors');

const nowIso = () => new Date().toISOString();
const DEFAULT_VERSION = 'v20.0';

function sha256(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return text ? crypto.createHash('sha256').update(text).digest('hex') : null;
}

// ميتا تقبل الرقم الدولي بدون + أو 00، ويُرسل مُجزّأً.
function normalisePhone(value) {
  const digits = String(value ?? '').replace(/[^\d]/g, '');
  return digits ? digits.replace(/^00/, '') : null;
}

function createConversionsApiService({ db, key, logs, fetchImpl }) {
  const httpFetch = fetchImpl || fetch;

  function row() {
    return db.get('SELECT * FROM meta_capi_settings WHERE id = 1');
  }

  function getSettings() {
    const current = row();
    if (!current) {
      return { configured: false, enabled: false, pixelId: '', graphVersion: DEFAULT_VERSION, testEventCode: '', hasAccessToken: false, updatedAt: null };
    }
    return {
      configured: Boolean(current.pixel_id && current.access_token),
      enabled: Boolean(current.enabled),
      pixelId: current.pixel_id || '',
      graphVersion: current.graph_version || DEFAULT_VERSION,
      testEventCode: current.test_event_code || '',
      hasAccessToken: Boolean(current.access_token),
      updatedAt: current.updated_at || null
    };
  }

  function saveSettings({ enabled, pixelId, accessToken, testEventCode, graphVersion } = {}) {
    const previous = row();
    const nextPixel = pixelId === undefined ? (previous?.pixel_id || '') : String(pixelId).trim();
    if (nextPixel && !/^\d{6,25}$/.test(nextPixel)) throw badRequest('Pixel ID يجب أن يكون رقمًا من 6 إلى 25 خانة');

    let storedToken = previous?.access_token || null;
    if (accessToken !== undefined && String(accessToken).trim() !== '') {
      storedToken = security.encryptSecret(String(accessToken).trim(), key);
    }
    if (storedToken && !security.decryptSecret(storedToken, key)) storedToken = null;

    const version = /^v\d{1,2}\.\d$/.test(String(graphVersion || '')) ? String(graphVersion) : (previous?.graph_version || DEFAULT_VERSION);
    const nextEnabled = enabled === undefined ? Boolean(previous?.enabled) : Boolean(enabled);
    if (nextEnabled && (!nextPixel || !storedToken)) throw badRequest('لتفعيل Conversions API تحتاج Pixel ID وAccess Token');

    const timestamp = nowIso();
    if (previous) {
      db.run(
        'UPDATE meta_capi_settings SET enabled = ?, pixel_id = ?, access_token = ?, test_event_code = ?, graph_version = ?, updated_at = ? WHERE id = 1',
        [nextEnabled ? 1 : 0, nextPixel || null, storedToken, String(testEventCode || '').trim() || null, version, timestamp]
      );
    } else {
      db.run(
        'INSERT INTO meta_capi_settings (id, enabled, pixel_id, access_token, test_event_code, graph_version, updated_at) VALUES (1,?,?,?,?,?,?)',
        [nextEnabled ? 1 : 0, nextPixel || null, storedToken, String(testEventCode || '').trim() || null, version, timestamp]
      );
    }
    return getSettings();
  }

  function logEvent({ eventId, eventName, status, value, currency, response, error }) {
    db.run(
      'INSERT INTO meta_capi_events (event_id, event_name, status, value, currency, response_json, error, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [eventId, eventName, status, value ?? null, currency ?? null, response ? JSON.stringify(response).slice(0, 4000) : null, error ? String(error).slice(0, 500) : null, nowIso()]
    );
  }

  async function sendEvent({ eventName, eventTime, userData = {}, customData = {}, eventId, actionSource = 'website' } = {}) {
    const current = row();
    if (!current || !current.enabled) throw badRequest('تكامل Conversions API غير مفعّل');
    const token = security.decryptSecret(current.access_token, key);
    if (!token || !current.pixel_id) throw badRequest('بيانات Conversions API غير مكتملة');

    const name = String(eventName || '').trim();
    if (!/^[A-Za-z][A-Za-z0-9_]{1,39}$/.test(name)) throw badRequest('اسم الحدث غير صالح');

    const email = sha256(userData.email);
    const phone = normalisePhone(userData.phone);
    const externalId = sha256(userData.externalId);
    if (!email && !phone && !externalId && !userData.clientIp) {
      throw badRequest('يلزم معرّف مستخدم واحد على الأقل: بريد أو هاتف أو معرّف خارجي');
    }

    const payloadUserData = {
      ...(email ? { em: [email] } : {}),
      ...(phone ? { ph: [sha256(phone)] } : {}),
      ...(externalId ? { external_id: [externalId] } : {}),
      ...(userData.clientIp ? { client_ip_address: String(userData.clientIp) } : {}),
      ...(userData.userAgent ? { client_user_agent: String(userData.userAgent).slice(0, 300) } : {}),
      ...(userData.fbc ? { fbc: String(userData.fbc) } : {}),
      ...(userData.fbp ? { fbp: String(userData.fbp) } : {})
    };

    const id = String(eventId || crypto.randomUUID());
    const existing = db.get('SELECT id FROM meta_capi_events WHERE event_id = ? AND status = ?', [id, 'sent']);
    if (existing) return { ok: true, duplicate: true, eventId: id };

    const body = {
      data: [{
        event_name: name,
        event_time: Number(eventTime) > 0 ? Math.floor(Number(eventTime)) : Math.floor(Date.now() / 1000),
        event_id: id,
        action_source: String(actionSource || 'website'),
        user_data: payloadUserData,
        ...(Object.keys(customData).length ? { custom_data: customData } : {})
      }],
      ...(current.test_event_code ? { test_event_code: current.test_event_code } : {})
    };

    const version = current.graph_version || DEFAULT_VERSION;
    let response;
    try {
      response = await httpFetch(`https://graph.facebook.com/${version}/${encodeURIComponent(current.pixel_id)}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, access_token: token }),
        signal: AbortSignal.timeout(15000)
      });
    } catch (error) {
      logEvent({ eventId: id, eventName: name, status: 'unknown', value: customData.value, currency: customData.currency, error: error.message });
      logs.error('meta-capi', 'نتيجة غير مؤكدة من ميتا', { error: error.message });
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'نتيجة غير مؤكدة من ميتا؛ لا تعد الإرسال تلقائيًا', 502);
    }

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = data?.error?.message || `فشل إرسال الحدث (${response.status})`;
      logEvent({ eventId: id, eventName: name, status: 'failed', value: customData.value, currency: customData.currency, response: data, error: message });
      logs.error('meta-capi', 'فشل إرسال حدث إلى ميتا', { status: response.status, error: message });
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, message, 502);
    }

    logEvent({ eventId: id, eventName: name, status: 'sent', value: customData.value, currency: customData.currency, response: data });
    return { ok: true, eventId: id, eventsReceived: data?.events_received ?? null, fbtraceId: data?.fbtrace_id || null, testMode: Boolean(current.test_event_code) };
  }

  function listEvents({ limit = 50 } = {}) {
    return {
      items: db.all('SELECT * FROM meta_capi_events ORDER BY id DESC LIMIT ?', [Math.min(200, Math.max(1, Number(limit) || 50))])
        .map((event) => ({
          id: event.id,
          eventId: event.event_id,
          eventName: event.event_name,
          status: event.status,
          value: event.value,
          currency: event.currency,
          error: event.error || null,
          createdAt: event.created_at
        }))
    };
  }

  return { getSettings, saveSettings, sendEvent, listEvents };
}

module.exports = { createConversionsApiService, sha256, normalisePhone };
