'use strict';

const crypto = require('crypto');
const nowIso = () => new Date().toISOString();
const security = require('../security');
const { badRequest, notFound, AppError, ERROR_CODES } = require('../../shared/errors');
const { CHANNEL_TYPES } = require('../../shared/constants');

const SECRET_CONFIG_FIELDS = ['accessToken', 'verifyToken', 'appSecret'];

function createChannelsService({ db, key, logs, events }) {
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

  function listChannels({ includeSecrets = false } = {}) {
    const channels = db.all('SELECT * FROM channels ORDER BY id ASC').map((row) => ({
      id: row.id,
      name: row.name,
      type: row.type,
      typeLabel: CHANNEL_TYPES[row.type] || row.type,
      status: row.status,
      config: row.config ? (includeSecrets ? decodeConfig(row.config) : sanitizeConfig(decodeConfig(row.config))) : {},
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
      const cfg = channel.config || {};
      if (!cfg.phoneNumberId || !cfg.accessToken || !cfg.verifyToken) {
        return { ok: false, message: 'بيانات WhatsApp Cloud غير مكتملة (phoneNumberId / accessToken / verifyToken)' };
      }
      try {
        const res = await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(cfg.phoneNumberId)}?fields=verified_name,display_phone_number`, {
          headers: { Authorization: `Bearer ${cfg.accessToken}` },
          signal: AbortSignal.timeout(10000)
        });
        const data = await res.json().catch(() => ({}));
        return res.ok
          ? { ok: true, message: `متصل: ${data.verified_name || data.display_phone_number || 'رقم WhatsApp'}` }
          : { ok: false, message: data?.error?.message || `فشل الاتصال (${res.status})` };
      } catch (error) {
        return { ok: false, message: `تعذر الاتصال: ${error.message}` };
      }
    }
    if (channel.type === 'whatsapp_web') {
      return { ok: false, message: 'قناة WhatsApp Web تتطلب تشغيل مكوّن الربط المنفصل وموافقتك الصريحة قبل التفعيل' };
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
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'قناة WhatsApp Web غير مفعّلة بعد موافقة المستخدم', 503);
    }
    throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'نوع القناة لا يدعم الإرسال', 503);
  }

  async function sendWhatsAppCloud(channel, toPhone, text) {
    const cfg = channel.config || {};
    if (!cfg.phoneNumberId || !cfg.accessToken) {
      throw new AppError(ERROR_CODES.BRIDGE_CONFIG, 'بيانات WhatsApp Cloud غير مكتملة', 503);
    }
    const res = await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(cfg.phoneNumberId)}/messages`, {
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
  function verifyWebhookRequest({ rawBody, signature, channel }) {
    const secret = channel?.config?.appSecret;
    if (!secret) throw new AppError(ERROR_CODES.FORBIDDEN, 'قناة WhatsApp غير مهيأة بمفتاح appSecret؛ رُفض الطلب', 403);
    if (!verifyWebhookSignature(rawBody, signature, secret)) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'توقيع Webhook غير صالح', 403);
    }
    return true;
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
    addAccount, updateAccount, deleteAccount, testChannel, sendText,
    verifyWebhookSignature, verifyWebhookRequest, parseWhatsAppWebhook
  };
}

module.exports = { createChannelsService };
