'use strict';

const crypto = require('crypto');
const { now } = require('../db');
const security = require('../security');
const { badRequest, notFound, AppError, ERROR_CODES } = require('../../shared/errors');
const { CHANNEL_TYPES } = require('../../shared/constants');
const { GRAPH_VERSION } = require('../../channels/whatsapp/constants');

const CHANNEL_SECRET_FIELDS = ['accessToken', 'appSecret', 'verifyToken'];
const ENC_PREFIX = 'enc:';
const SECRET_MASK = '***';

/** إخفاء الحقول السرية من استجابة API دون المساس بالبيانات الداخلية. */
function maskChannelSecrets(channel) {
  if (!channel || typeof channel !== 'object') return channel;
  const cfg = channel.config && typeof channel.config === 'object' ? { ...channel.config } : {};
  for (const field of CHANNEL_SECRET_FIELDS) {
    const hasValue = typeof cfg[field] === 'string' && cfg[field].length > 0;
    const cap = field[0].toUpperCase() + field.slice(1);
    cfg[`has${cap}`] = hasValue;
    if (hasValue) cfg[field] = SECRET_MASK;
  }
  return { ...channel, config: cfg };
}

function isEncryptedChannelSecret(value) {
  return typeof value === 'string' && value.startsWith(`${ENC_PREFIX}v1:`);
}

function encryptChannelSecrets(config, key) {
  if (!config || typeof config !== 'object' || Array.isArray(config) || !key) return config;
  const out = { ...config };
  for (const field of CHANNEL_SECRET_FIELDS) {
    const value = out[field];
    if (typeof value === 'string' && value.length > 0 && !isEncryptedChannelSecret(value)) {
      out[field] = `${ENC_PREFIX}${security.encryptSecret(value, key)}`;
    }
  }
  return out;
}

function decryptChannelSecrets(config, key) {
  if (!config || typeof config !== 'object' || Array.isArray(config) || !key) return config;
  const out = { ...config };
  for (const field of CHANNEL_SECRET_FIELDS) {
    const value = out[field];
    if (isEncryptedChannelSecret(value)) {
      const decrypted = security.decryptSecret(value.slice(ENC_PREFIX.length), key);
      if (decrypted !== null) out[field] = decrypted;
    }
  }
  return out;
}

/**
 * Idempotently encrypts plaintext WhatsApp/channel secrets in existing DB rows.
 * Safe to run on every startup; already-encrypted `enc:v1:...` values are skipped.
 */
function migrateChannelSecrets(db, key) {
  if (!db || !key) return { scanned: 0, migrated: 0 };
  const rows = db.all('SELECT id, config FROM channels WHERE config IS NOT NULL');
  let migrated = 0;
  for (const row of rows) {
    let parsed;
    try { parsed = JSON.parse(row.config); } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const encrypted = encryptChannelSecrets(parsed, key);
    const serializedBefore = JSON.stringify(parsed);
    const serializedAfter = JSON.stringify(encrypted);
    if (serializedBefore !== serializedAfter) {
      db.run('UPDATE channels SET config = ? WHERE id = ?', [serializedAfter, row.id]);
      migrated += 1;
    }
  }
  return { scanned: rows.length, migrated };
}

function createChannelsService({ db, key, logs, events, fetchImpl = global.fetch }) {
  function listChannels() {
    const channels = db.all('SELECT * FROM channels ORDER BY id ASC').map((row) => ({
      id: row.id,
      name: row.name,
      type: row.type,
      typeLabel: CHANNEL_TYPES[row.type] || row.type,
      status: row.status,
      config: row.config ? decryptChannelSecrets(safeJson(row.config), key) : {},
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

  function getChannel(id) {
    return listChannels().find((c) => c.id === Number(id)) || null;
  }

  function createChannel({ name, type, config, status }) {
    if (!name || !CHANNEL_TYPES[type]) throw badRequest('اسم القناة ونوعها مطلوبان');
    if (type === 'whatsapp_web') status = status || 'pending_approval';
    if (type === 'android_future') status = status || 'pending_approval';
    db.run('INSERT INTO channels (name, type, status, config, created_at) VALUES (?,?,?,?,?)',
      [name, type, status || 'inactive', config ? JSON.stringify(encryptChannelSecrets(config, key)) : null, now()]);
    events.emit('channels.changed');
    return getChannel(db.lastId());
  }

  function updateChannel(id, patch) {
    const channel = db.get('SELECT * FROM channels WHERE id = ?', [id]);
    if (!channel) throw notFound('القناة غير موجودة');
    if (patch.type && !CHANNEL_TYPES[patch.type]) throw badRequest('نوع القناة غير صالح');
    let nextConfig = channel.config;
    if (patch.config !== undefined) {
      const existingCfg = channel.config ? safeJson(channel.config) : {};
      const mergedCfg = { ...patch.config };
      // عند إرسال القيمة المقنّعة '***' من الواجهة، نُبقي السر المشفّر الحالي كما هو
      for (const field of CHANNEL_SECRET_FIELDS) {
        if (mergedCfg[field] === SECRET_MASK && existingCfg && existingCfg[field]) {
          mergedCfg[field] = existingCfg[field];
        }
      }
      nextConfig = JSON.stringify(encryptChannelSecrets(mergedCfg, key));
    }
    db.run('UPDATE channels SET name = ?, status = ?, config = ? WHERE id = ?', [
      patch.name ?? channel.name,
      patch.status ?? channel.status,
      nextConfig,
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
      [channelId, phone, label || null, 'inactive', sessionData ? security.encryptSecret(sessionData, key) : null, now()]);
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

  function requireWhatsAppCloudChannel(id) {
    const channel = getChannel(id);
    if (!channel) throw notFound('القناة غير موجودة');
    if (channel.type !== 'whatsapp_cloud') throw badRequest('القناة ليست WhatsApp Cloud');
    return channel;
  }

  function requireGraphConfig(channel, { requireBusinessAccount = false } = {}) {
    const cfg = channel.config || {};
    if (!cfg.phoneNumberId || !cfg.accessToken || (requireBusinessAccount && !cfg.businessAccountId)) {
      throw new AppError(ERROR_CODES.BRIDGE_CONFIG, requireBusinessAccount
        ? 'أدخل Phone Number ID وWABA ID وAccess Token لقناة WhatsApp Cloud'
        : 'بيانات WhatsApp Cloud غير مكتملة', 503);
    }
    return cfg;
  }

  async function getWhatsAppCloudStatus(id) {
    const channel = requireWhatsAppCloudChannel(id);
    const cfg = requireGraphConfig(channel);
    const fields = 'id,verified_name,display_phone_number,quality_rating,platform_type,code_verification_status';
    const url = `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(cfg.phoneNumberId)}?fields=${fields}`;
    let response;
    try {
      response = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${cfg.accessToken}` },
        signal: AbortSignal.timeout(10000)
      });
    } catch (error) {
      logs?.warn?.('channels', 'تعذر الاتصال ببيانات رقم WhatsApp في Meta', { channelId: channel.id, error: error.message });
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'تعذر الاتصال بـ Meta Graph API', 502);
    }
    let data;
    try { data = await response.json(); } catch {
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'استجابة Meta Graph API غير صالحة', 502);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'استجابة Meta Graph API غير صالحة', 502);
    }
    if (!response.ok) {
      logs?.warn?.('channels', 'رفض Meta Graph API قراءة حالة رقم WhatsApp', { channelId: channel.id, status: response.status, providerCode: data.error?.code || null });
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, `رفض Meta Graph API قراءة حالة WhatsApp (HTTP ${response.status})`, 502);
    }
    if (String(data.id || '') !== String(cfg.phoneNumberId)) {
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'لم تؤكد Meta هوية رقم WhatsApp المطلوب', 502);
    }
    return {
      channelId: channel.id,
      channelName: channel.name,
      channelStatus: channel.status,
      connected: true,
      phoneNumberId: cfg.phoneNumberId,
      verifiedName: data.verified_name || null,
      displayPhoneNumber: data.display_phone_number || null,
      qualityRating: data.quality_rating || null,
      platformType: data.platform_type || null,
      codeVerificationStatus: data.code_verification_status || null,
      source: 'Meta Graph API'
    };
  }

  async function listWhatsAppTemplates(id, { limit = 20, after = null } = {}) {
    const channel = requireWhatsAppCloudChannel(id);
    const cfg = requireGraphConfig(channel, { requireBusinessAccount: true });
    if (!/^\d{1,40}$/.test(String(cfg.businessAccountId))) throw badRequest('WABA ID غير صالح');
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
    const cursor = after == null ? '' : String(after).trim();
    if (cursor.length > 256) throw badRequest('مؤشر صفحات قوالب Meta أطول من المسموح');

    const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(cfg.businessAccountId)}/message_templates`);
    url.searchParams.set('fields', 'id,name,status,category,language');
    url.searchParams.set('limit', String(safeLimit));
    if (cursor) url.searchParams.set('after', cursor);

    let response;
    try {
      response = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${cfg.accessToken}` },
        signal: AbortSignal.timeout(10000)
      });
    } catch (error) {
      logs?.warn?.('channels', 'تعذر قراءة قوالب WhatsApp من Meta', { channelId: channel.id, error: error.message });
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'تعذر الاتصال بـ Meta Graph API', 502);
    }
    let data;
    try { data = await response.json(); } catch {
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'استجابة Meta Graph API غير صالحة', 502);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'استجابة Meta Graph API غير صالحة', 502);
    }
    if (!response.ok) {
      logs?.warn?.('channels', 'رفض Meta Graph API قراءة قوالب WhatsApp', { channelId: channel.id, status: response.status, providerCode: data.error?.code || null });
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, `رفض Meta Graph API قراءة قوالب WhatsApp (HTTP ${response.status})`, 502);
    }
    if (!Array.isArray(data.data)) throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'استجابة قوالب Meta Graph API غير مكتملة', 502);
    const items = (Array.isArray(data.data) ? data.data : []).map((item) => ({
      id: item.id || null,
      name: item.name || null,
      status: item.status || null,
      category: item.category || null,
      language: item.language || null
    }));
    return {
      channelId: channel.id,
      businessAccountId: cfg.businessAccountId,
      total: items.length,
      items,
      paging: {
        after: typeof data.paging?.cursors?.after === 'string' ? data.paging.cursors.after : null,
        hasMore: Boolean(data.paging?.next)
      },
      source: 'Meta Graph API'
    };
  }

  async function testChannel(id) {
    const channel = getChannel(id);
    if (!channel) throw notFound('القناة غير موجودة');
    if (channel.type === 'manual') return { ok: true, message: 'القناة اليدوية تعمل محليًا' };
    if (channel.type === 'whatsapp_cloud') {
      const cfg = channel.config || {};
      if (!cfg.phoneNumberId || !cfg.accessToken || !cfg.verifyToken) {
        return { ok: false, message: 'بيانات WhatsApp Cloud غير مكتملة (phoneNumberId / accessToken / verifyToken)' };
      }
      try {
        const status = await getWhatsAppCloudStatus(id);
        return { ok: true, message: `متصل: ${status.verifiedName || status.displayPhoneNumber || 'رقم WhatsApp'}` };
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
      return sendWhatsAppCloud(channel, toPhone, text);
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
    const res = await fetchImpl(`https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(cfg.phoneNumberId)}/messages`, {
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
    getWhatsAppCloudStatus, listWhatsAppTemplates,
    verifyWebhookSignature, parseWhatsAppWebhook
  };
}

module.exports = {
  createChannelsService,
  encryptChannelSecrets,
  decryptChannelSecrets,
  maskChannelSecrets,
  isEncryptedChannelSecret,
  migrateChannelSecrets,
  CHANNEL_SECRET_FIELDS,
  SECRET_MASK
};
