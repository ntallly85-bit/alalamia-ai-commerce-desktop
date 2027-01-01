'use strict';

const crypto = require('crypto');
const nowIso = () => new Date().toISOString();
const security = require('../security');
const { badRequest, notFound, AppError, ERROR_CODES } = require('../../shared/errors');
const { CHANNEL_TYPES } = require('../../shared/constants');

const SECRET_CONFIG_FIELDS = ['accessToken', 'verifyToken', 'appSecret'];
const META_GRAPH_VERSION = 'v20.0';
const META_LABELS = Object.freeze({
  whatsappBusinessAccountId: 'WABA ID',
  phoneNumberId: 'Phone Number ID',
  accessToken: 'Access Token',
  verifyToken: 'Verify Token',
  appSecret: 'App Secret'
});

// بيانات Meta تُطبّع قبل الحفظ: إزالة الفراغات وضبط إصدار Graph API.
function normalizeMetaConfig(config) {
  const out = { ...(config || {}) };
  for (const field of ['whatsappBusinessAccountId', 'phoneNumberId', 'displayPhoneNumber', 'verifyToken', 'appSecret']) {
    if (out[field] !== undefined && out[field] !== null) out[field] = String(out[field]).trim();
  }
  const version = String(out.graphVersion || '').trim();
  out.graphVersion = /^v\d{1,2}\.\d$/.test(version) ? version : META_GRAPH_VERSION;
  return out;
}

// الحد الأدنى للإرسال: معرّف الرقم والتوكن؛ الباقي يُنبَّه عليه لأنه لازم للويب هوك.
function assertMetaConfig(config) {
  const cfg = normalizeMetaConfig(config);
  const missing = ['phoneNumberId', 'accessToken'].filter((field) => !cfg[field]).map((field) => META_LABELS[field]);
  if (missing.length) throw badRequest(`بيانات الربط مع Meta ناقصة: ${missing.join('، ')}`);
  return cfg;
}

function metaWarnings(config) {
  const cfg = config || {};
  const warnings = [];
  if (!cfg.verifyToken) warnings.push('Verify Token غير مضبوط: لن يعمل التحقق من الويب هوك');
  if (!cfg.appSecret) warnings.push('App Secret غير مضبوط: سيُرفض أي ويب هوك غير موقّع');
  if (!cfg.whatsappBusinessAccountId) warnings.push('WABA ID غير مضبوط: لا يمكن إدارة القوالب والحساب');
  return warnings;
}

function createChannelsService({ db, key, logs, events, waha }) {
  // الأسرار تُفكّ عند القراءة الداخلية فقط، وتُشفّر عند الحفظ. القيم القديمة غير المشفرة تُقرأ كما هي.
  function decryptValue(value) {
    if (value === undefined || value === null || value === '') return '';
    if (!String(value).startsWith('v1:')) return String(value);
    const plain = key ? security.decryptSecret(value, key) : null;
    return plain === null ? '' : plain;
  }

  function decodeConfig(raw) {
    const config = raw ? safeJson(raw) : {};
    if (!config || typeof config !== 'object') return {};
    const out = { ...config };
    for (const field of SECRET_CONFIG_FIELDS) {
      if (out[field]) out[field] = decryptValue(out[field]);
    }
    return out;
  }

  function encodeConfig(config, previous = {}) {
    const out = { ...(config || {}) };
    for (const field of SECRET_CONFIG_FIELDS) {
      const value = out[field];
      if (value === undefined || value === null || value === '') {
        if (previous[field]) out[field] = previous[field];
        else delete out[field];
        continue;
      }
      if (String(value).startsWith('v1:')) continue;
      out[field] = key ? security.encryptSecret(String(value), key) : String(value);
    }
    return out;
  }

  function sanitizeConfig(config) {
    const out = { ...(config || {}) };
    for (const field of SECRET_CONFIG_FIELDS) {
      if (!(field in out)) continue;
      out[`has${field[0].toUpperCase()}${field.slice(1)}`] = Boolean(out[field]);
      delete out[field];
    }
    return out;
  }

  function buildChannelConfig(row, includeSecrets) {
    const raw = row.config ? decodeConfig(row.config) : {};
    const config = row.type === 'whatsapp_cloud' ? normalizeMetaConfig(raw) : raw;
    if (includeSecrets) return config;
    const safe = sanitizeConfig(config);
    if (row.type === 'whatsapp_cloud') safe.metaWarnings = metaWarnings(config);
    return safe;
  }

  function listChannels({ includeSecrets = false } = {}) {
    const channels = db.all('SELECT * FROM channels ORDER BY id ASC').map((row) => ({
      id: row.id,
      name: row.name,
      type: row.type,
      typeLabel: CHANNEL_TYPES[row.type] || row.type,
      status: row.status,
      config: buildChannelConfig(row, includeSecrets),
      createdAt: row.created_at,
      accounts: []
    }));
    const accounts = db.all('SELECT * FROM whatsapp_accounts ORDER BY id ASC');
    for (const account of accounts) {
      const channel = channels.find((c) => c.id === account.channel_id);
      if (channel) {
        channel.accounts.push({
          id: account.id,
          phone: account.phone,
          label: account.label,
          status: account.status,
          hasSession: !!account.session_data
        });
      }
    }
    return channels;
  }

  function getChannel(id, options = {}) {
    return listChannels(options).find((c) => c.id === Number(id)) || null;
  }

  function createChannel({ name, type, config, status }) {
    if (!name || !CHANNEL_TYPES[type]) throw badRequest('اسم القناة ونوعها مطلوبان');
    if (type === 'whatsapp_web') status = status || 'pending_approval';
    if (type === 'android_future') status = status || 'pending_approval';
    if (type === 'whatsapp_cloud') config = assertMetaConfig(config);
    db.run('INSERT INTO channels (name, type, status, config, created_at) VALUES (?,?,?,?,?)',
      [name, type, status || 'inactive', config ? JSON.stringify(encodeConfig(config)) : null, nowIso()]);
    events.emit('channels.changed');
    return getChannel(db.lastId());
  }

  function updateChannel(id, patch) {
    const channel = db.get('SELECT * FROM channels WHERE id = ?', [id]);
    if (!channel) throw notFound('القناة غير موجودة');
    if (patch.type && !CHANNEL_TYPES[patch.type]) throw badRequest('نوع القناة غير صالح');
    const previous = decodeConfig(channel.config);
    if (patch.config !== undefined && (patch.type || channel.type) === 'whatsapp_cloud') {
      // الحقول السرية الفارغة تعني الإبقاء على القيمة المحفوظة
      const merged = { ...previous, ...patch.config };
      for (const field of SECRET_CONFIG_FIELDS) if (!merged[field]) merged[field] = previous[field];
      assertMetaConfig(merged);
      patch = { ...patch, config: normalizeMetaConfig(patch.config) };
    }
    db.run('UPDATE channels SET name = ?, status = ?, config = ? WHERE id = ?', [
      patch.name ?? channel.name,
      patch.status ?? channel.status,
      patch.config !== undefined ? JSON.stringify(encodeConfig(patch.config, previous)) : channel.config,
      id
    ]);
    events.emit('channels.changed');
    return getChannel(id);
  }

  function deleteChannel(id) {
    const channel = db.get('SELECT * FROM channels WHERE id = ?', [id]);
    if (!channel) throw notFound('القناة غير موجودة');
    const used = db.get('SELECT COUNT(*) AS n FROM conversations WHERE channel_id = ?', [id]);
    if (used.n > 0) throw badRequest('لا يمكن حذف قناة مرتبطة بمحادثات. أوقفها بدلًا من ذلك.');
    db.run('DELETE FROM whatsapp_accounts WHERE channel_id = ?', [id]);
    db.run('DELETE FROM channels WHERE id = ?', [id]);
    events.emit('channels.changed');
  }

  function addAccount(channelId, { phone, label, sessionData }) {
    const channel = db.get('SELECT * FROM channels WHERE id = ?', [channelId]);
    if (!channel) throw notFound('القناة غير موجودة');
    if (!phone) throw badRequest('رقم الهاتف مطلوب');
    db.run('INSERT INTO whatsapp_accounts (channel_id, phone, label, status, session_data, created_at) VALUES (?,?,?,?,?,?)',
      [channelId, phone, label || null, 'inactive', sessionData ? security.encryptSecret(sessionData, key) : null, nowIso()]);
    return getChannel(channelId);
  }

  function updateAccount(id, patch) {
    const account = db.get('SELECT * FROM whatsapp_accounts WHERE id = ?', [id]);
    if (!account) throw notFound('الحساب غير موجود');
    db.run('UPDATE whatsapp_accounts SET phone = ?, label = ?, status = ? WHERE id = ?',
      [patch.phone ?? account.phone, patch.label ?? account.label, patch.status ?? account.status, id]);
    return getChannel(account.channel_id);
  }

  function deleteAccount(id) {
    const account = db.get('SELECT * FROM whatsapp_accounts WHERE id = ?', [id]);
    if (!account) throw notFound('الحساب غير موجود');
    db.run('DELETE FROM whatsapp_accounts WHERE id = ?', [id]);
  }

  async function testChannel(id) {
    const channel = getChannel(id, { includeSecrets: true });
    if (!channel) throw notFound('القناة غير موجودة');
    if (channel.type === 'manual') return { ok: true, message: 'القناة اليدوية تعمل محليًا' };
    if (channel.type === 'whatsapp_cloud') {
      const cfg = normalizeMetaConfig(channel.config || {});
      // الاتصال والإرسال يحتاجان phoneNumberId + accessToken فقط؛ verifyToken يلزم
      // للويب هوك فقط، فلا يُفشل اختبار الاتصال عند غيابه بل يُنبَّه عليه.
      if (!cfg.phoneNumberId || !cfg.accessToken) {
        return { ok: false, message: 'بيانات WhatsApp Cloud غير مكتملة (phoneNumberId / accessToken)' };
      }
      const base = `https://graph.facebook.com/${cfg.graphVersion}`;
      const auth = { Authorization: `Bearer ${cfg.accessToken}` };
      try {
        const res = await fetch(`${base}/${encodeURIComponent(cfg.phoneNumberId)}?fields=verified_name,display_phone_number,quality_rating`, {
          headers: auth,
          signal: AbortSignal.timeout(10000)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) return { ok: false, message: data?.error?.message || `فشل الاتصال (${res.status})` };
        let waba = null;
        if (cfg.whatsappBusinessAccountId) {
          const wabaRes = await fetch(`${base}/${encodeURIComponent(cfg.whatsappBusinessAccountId)}?fields=name,id`, {
            headers: auth,
            signal: AbortSignal.timeout(10000)
          });
          waba = await wabaRes.json().catch(() => null);
          if (wabaRes.ok === false) waba = null;
        }
        const warnings = metaWarnings(cfg);
        return {
          ok: true,
          message: `متصل: ${data.verified_name || data.display_phone_number || 'رقم WhatsApp'}${waba?.name ? ` — ${waba.name}` : ''}${warnings.length ? ` — تنبيه: ${warnings.join('؛ ')}` : ''}`,
          details: {
            graphVersion: cfg.graphVersion,
            verifiedName: data.verified_name || null,
            displayPhoneNumber: data.display_phone_number || null,
            qualityRating: data.quality_rating || null,
            wabaName: waba?.name || null,
            warnings
          }
        };
      } catch (error) {
        return { ok: false, message: `تعذر الاتصال: ${error.message}` };
      }
    }
    if (channel.type === 'whatsapp_web') {
      if (!waha) return { ok: false, message: 'خدمة WAHA غير مهيأة في هذا التثبيت' };
      const status = await waha.status();
      if (!status.up) return { ok: false, message: 'عملية WAHA غير مشغّلة' };
      return { ok: status.status === 'WORKING', message: status.status === 'WORKING' ? 'WAHA متصلة (WORKING)' : `حالة جلسة WAHA: ${status.status}${status.needsQr ? ' — يلزم مسح QR' : ''}` };
    }
    if (channel.type === 'sms') {
      const devices = db.all("SELECT id, device_name, last_seen_at FROM android_devices WHERE status='active' AND approval_status='approved' ORDER BY id ASC");
      if (!devices.length) return { ok: false, message: 'لا يوجد هاتف أندرويد نشط ومعتمد لإرسال SMS. اعتمد جهازًا وامنحه صلاحية إرسال SMS.' };
      return { ok: true, message: `SMS جاهز عبر ${devices.length} هاتف أندرويد: ${devices.map((device) => `#${device.id} ${device.device_name}`).join('، ')}` };
    }
    return { ok: false, message: 'هذه القناة غير قابلة للاختبار في المرحلة الحالية' };
  }

  async function sendText(channel, toPhone, text) {
    if (!channel) throw new AppError(ERROR_CODES.VALIDATION, 'المحادثة غير مرتبطة بقناة', 400);
    if (channel.type === 'manual') {
      return { sent: true, provider: 'manual', messageId: `manual-${Date.now()}` };
    }
    if (channel.type === 'whatsapp_cloud') {
      // الإرسال يحتاج الأسرار، فتُقرأ القناة داخليًا مع فك التشفير.
      const full = (channel.id ? getChannel(channel.id, { includeSecrets: true }) : null) || channel;
      return sendWhatsAppCloud(full, toPhone, text);
    }
    if (channel.type === 'whatsapp_web') {
      // Phase 7.2 — WAHA reply-only: this branch is reached only from
      // channelManager replies to inbound messages (owner policy 2027-01-01).
      // Marketing initiation must never route here; it stays on Cloud API.
      if (!waha) throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'خدمة WAHA غير مهيأة في هذا التثبيت', 503);
      const chatId = String(channel.config?.wahaChatId || toPhone || '');
      if (!chatId) throw new AppError(ERROR_CODES.VALIDATION, 'معرّف محادثة WAHA (chatId) مطلوب للرد', 400);
      return waha.sendText(chatId, text);
    }
    throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'نوع القناة لا يدعم الإرسال', 503);
  }

  async function sendWhatsAppCloud(channel, toPhone, text) {
    const cfg = normalizeMetaConfig(channel.config || {});
    if (!cfg.phoneNumberId || !cfg.accessToken) {
      throw new AppError(ERROR_CODES.BRIDGE_CONFIG, 'بيانات WhatsApp Cloud غير مكتملة', 503);
    }
    const res = await fetch(`https://graph.facebook.com/${cfg.graphVersion}/${encodeURIComponent(cfg.phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.accessToken}` },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: String(toPhone).replace(/[^\d]/g, ''),
        type: 'text',
        text: { body: String(text).slice(0, 4096) }
      }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      logs.error('channels', 'فشل إرسال رسالة WhatsApp', { status: res.status, error: data?.error?.message });
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, data?.error?.message || 'فشل إرسال الرسالة', 502);
    }
    return { sent: true, provider: 'whatsapp_cloud', messageId: data?.messages?.[0]?.id || null };
  }

  // رفض أي طلب webhook بلا appSecret أو بتوقيع غير صحيح (403).
  function requireCloudChannel(id) {
    const channel = getChannel(id, { includeSecrets: true });
    if (!channel) throw notFound('القناة غير موجودة');
    if (channel.type !== 'whatsapp_cloud') throw badRequest('هذه القناة لا تدعم قوالب واتساب');
    return channel;
  }

  // قوالب واتساب المعتمدة من ميتا (تُقرأ من WABA، لا تُنشأ من التطبيق).
  async function listTemplates(id, { status, limit = 100 } = {}) {
    const channel = requireCloudChannel(id);
    const cfg = normalizeMetaConfig(channel.config || {});
    if (!cfg.whatsappBusinessAccountId) throw badRequest('WABA ID مطلوب لعرض القوالب');
    if (!cfg.accessToken) throw badRequest('Access Token مطلوب لعرض القوالب');
    const params = new URLSearchParams({
      fields: 'id,name,status,language,category,components,quality_score',
      limit: String(Math.min(200, Math.max(1, Number(limit) || 100)))
    });
    if (status) params.set('status', String(status));
    const res = await fetch(`https://graph.facebook.com/${cfg.graphVersion}/${encodeURIComponent(cfg.whatsappBusinessAccountId)}/message_templates?${params}`, {
      headers: { Authorization: `Bearer ${cfg.accessToken}` },
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      logs.error('channels', 'فشل جلب قوالب واتساب', { status: res.status, error: data?.error?.message });
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, data?.error?.message || 'تعذر جلب قوالب واتساب', 502);
    }
    const items = (data.data || []).map((template) => ({
      id: template.id,
      name: template.name,
      status: template.status,
      language: template.language,
      category: template.category,
      quality: template.quality_score?.score || null,
      approved: template.status === 'APPROVED',
      variables: (template.components || [])
        .flatMap((component) => component.example?.body_text?.[0] || [])
        .length
    }));
    return { items, total: items.length, approved: items.filter((item) => item.approved).length };
  }

  // إرسال قالب معتمد فقط: لا يُسمح بنص حر في الرسائل التسويقية.
  async function sendTemplate(id, phone, { name, language = 'ar', components = [] } = {}) {
    const channel = requireCloudChannel(id);
    const cfg = normalizeMetaConfig(channel.config || {});
    const templateName = String(name || '').trim();
    const recipient = String(phone || '').replace(/[^\d]/g, '');
    if (!templateName) throw badRequest('اسم القالب مطلوب');
    if (!/^\d{6,20}$/.test(recipient)) throw badRequest('رقم المستلم غير صالح');
    if (!cfg.phoneNumberId || !cfg.accessToken) throw badRequest('بيانات WhatsApp Cloud غير مكتملة');
    if (components.length && !Array.isArray(components)) throw badRequest('مكوّنات القالب غير صالحة');
    const res = await fetch(`https://graph.facebook.com/${cfg.graphVersion}/${encodeURIComponent(cfg.phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.accessToken}` },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: recipient,
        type: 'template',
        template: {
          name: templateName,
          language: { code: String(language || 'ar') },
          ...(components.length ? { components } : {})
        }
      }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      logs.error('channels', 'فشل إرسال قالب واتساب', { status: res.status, error: data?.error?.message });
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, data?.error?.message || 'فشل إرسال القالب', 502);
    }
    return {
      sent: true,
      provider: 'whatsapp_cloud',
      messageId: data?.messages?.[0]?.id || null,
      template: { name: templateName, language: String(language || 'ar') },
      recipient
    };
  }

  function verifyWebhookRequest({ rawBody, signature, channel }) {
    const secret = channel?.config?.appSecret;
    if (!secret) throw new AppError(ERROR_CODES.FORBIDDEN, 'قناة WhatsApp غير مهيأة بمفتاح appSecret؛ رُفض الطلب', 403);
    if (!verifyWebhookSignature(rawBody, signature, secret)) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'توقيع Webhook غير صالح', 403);
    }
    return true;
  }

  // Interactive list reply (Meta). Reply-only phase: callers must only invoke
  // this inside the 24h customer-service window opened by an inbound message;
  // outside that window Meta would require a paid template, which this phase
  // deliberately never sends without the owner's explicit approval.
  async function sendInteractiveList(channel, toPhone, payload) {
    const full = (channel?.id ? getChannel(channel.id, { includeSecrets: true }) : null) || channel;
    if (!full || full.type !== 'whatsapp_cloud') throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'القائمة التفاعلية متاحة لقنوات WhatsApp Cloud فقط', 503);
    const cfg = normalizeMetaConfig(full.config || {});
    if (!cfg.phoneNumberId || !cfg.accessToken) {
      throw new AppError(ERROR_CODES.BRIDGE_CONFIG, 'بيانات WhatsApp Cloud غير مكتملة', 503);
    }
    if (!payload || payload.type !== 'interactive' || !payload.interactive) {
      throw badRequest('حمولة قائمة تفاعلية صالحة مطلوبة');
    }
    const res = await fetch(`https://graph.facebook.com/${cfg.graphVersion}/${encodeURIComponent(cfg.phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.accessToken}` },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: String(toPhone).replace(/[^\d]/g, ''),
        recipient_type: 'individual',
        ...payload
      }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      logs.error('channels', 'فشل إرسال قائمة WhatsApp التفاعلية', { status: res.status, error: data?.error?.message });
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, data?.error?.message || 'فشل إرسال القائمة التفاعلية', 502);
    }
    return { sent: true, provider: 'whatsapp_cloud', messageId: data?.messages?.[0]?.id || null };
  }

  function verifyWebhookSignature(rawBody, signature, appSecret) {
    if (!signature || !appSecret) return false;
    const expected = `sha256=${crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
    return security.safeEqual(expected, signature);
  }

  function parseWhatsAppWebhook(payload) {
    const out = [];
    for (const entry of payload?.entry || []) {
      for (const change of entry.changes || []) {
        const value = change.value || {};
        const phoneNumberId = value?.metadata?.phone_number_id;
        for (const msg of value.messages || []) {
          if (msg.type !== 'text') continue;
          out.push({
            phoneNumberId,
            from: msg.from,
            text: msg.text?.body || '',
            name: value?.contacts?.[0]?.profile?.name || null,
            providerMessageId: msg.id
          });
        }
      }
    }
    return out;
  }

  function safeJson(value) {
    try { return JSON.parse(value); } catch { return value; }
  }

  return {
    listChannels, getChannel, createChannel, updateChannel, deleteChannel,
    addAccount, updateAccount, deleteAccount, testChannel, sendText, sendInteractiveList, listTemplates, sendTemplate,
    verifyWebhookSignature, verifyWebhookRequest, parseWhatsAppWebhook
  };
}

module.exports = { createChannelsService };
