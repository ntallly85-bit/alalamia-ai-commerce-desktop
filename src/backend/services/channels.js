'use strict';

const crypto = require('crypto');
const { now } = require('../db');
const security = require('../security');
const { badRequest, notFound, AppError, ERROR_CODES } = require('../../shared/errors');
const { CHANNEL_TYPES } = require('../../shared/constants');

function createChannelsService({ db, key, logs, events }) {
  const SECRET_FIELDS = ['accessToken', 'appSecret', 'verifyToken'];

  function protectConfig(config = {}) {
    const out = { ...config };
    for (const field of SECRET_FIELDS) {
      const value = out[field];
      delete out[`has${field.charAt(0).toUpperCase()}${field.slice(1)}`];
      if (value === undefined || value === null || value === '') {
        delete out[field];
        continue;
      }
      const text = String(value);
      out[field] = text.startsWith('v1:') || !key ? text : security.encryptSecret(text, key);
    }
    return out;
  }

  function decryptConfig(config = {}) {
    const out = { ...config };
    for (const field of SECRET_FIELDS) {
      const value = out[field];
      if (typeof value !== 'string' || !value.startsWith('v1:')) continue;
      const decrypted = key ? security.decryptSecret(value, key) : null;
      if (decrypted === null) delete out[field];
      else out[field] = decrypted;
    }
    return out;
  }

  function publicConfig(config = {}) {
    const out = { ...config };
    for (const field of SECRET_FIELDS) {
      const flag = `has${field.charAt(0).toUpperCase()}${field.slice(1)}`;
      out[flag] = Boolean(out[field]);
      delete out[field];
    }
    return out;
  }

  function mapChannel(row, includeSecrets) {
    const config = row.config ? safeJson(row.config) : {};
    return {
      id: row.id,
      name: row.name,
      type: row.type,
      typeLabel: CHANNEL_TYPES[row.type] || row.type,
      status: row.status,
      config: includeSecrets ? decryptConfig(config) : publicConfig(config),
      createdAt: row.created_at,
      accounts: []
    };
  }

  function attachAccounts(channels) {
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

  function listChannelsInternal() {
    return attachAccounts(db.all('SELECT * FROM channels ORDER BY id ASC').map((row) => mapChannel(row, true)));
  }

  function listChannels() {
    return attachAccounts(db.all('SELECT * FROM channels ORDER BY id ASC').map((row) => mapChannel(row, false)));
  }

  function getChannel(id) {
    const row = db.get('SELECT * FROM channels WHERE id = ?', [Number(id)]);
    return row ? mapChannel(row, true) : null;
  }

  function getChannelPublic(id) {
    const row = db.get('SELECT * FROM channels WHERE id = ?', [Number(id)]);
    return row ? mapChannel(row, false) : null;
  }

  function findWhatsAppChannel(phoneNumberId) {
    if (!phoneNumberId) return null;
    return listChannelsInternal().find((c) => c.type === 'whatsapp_cloud' && c.config?.phoneNumberId === String(phoneNumberId)) || null;
  }

  function migrateLegacySecrets() {
    if (!key) return;
    let migrated = 0;
    for (const row of db.all('SELECT * FROM channels')) {
      const config = row.config ? safeJson(row.config) : null;
      if (!config || typeof config !== 'object') continue;
      let changed = false;
      const next = { ...config };
      for (const field of SECRET_FIELDS) {
        const value = next[field];
        if (typeof value === 'string' && value && !value.startsWith('v1:')) {
          next[field] = security.encryptSecret(value, key);
          changed = true;
        }
      }
      if (changed) {
        db.run('UPDATE channels SET config = ? WHERE id = ?', [JSON.stringify(next), row.id]);
        migrated += 1;
      }
    }
    if (migrated) logs?.info('channels', 'تشفير أسرار القنوات القديمة', { migrated });
  }

  function createChannel({ name, type, config, status }) {
    if (!name || !CHANNEL_TYPES[type]) throw badRequest('اسم القناة ونوعها مطلوبان');
    if (type === 'whatsapp_web') status = status || 'pending_approval';
    if (type === 'android_future') status = status || 'pending_approval';
    db.run('INSERT INTO channels (name, type, status, config, created_at) VALUES (?,?,?,?,?)',
      [name, type, status || 'inactive', config ? JSON.stringify(protectConfig(config)) : null, now()]);
    events.emit('channels.changed');
    return getChannelPublic(db.lastId());
  }

  function mergeConfig(existingRaw, patch = {}) {
    const existing = existingRaw ? safeJson(existingRaw) : {};
    const next = { ...existing, ...patch };
    for (const field of SECRET_FIELDS) {
      if (patch[field] === undefined || patch[field] === null || patch[field] === '') {
        if (existing[field] !== undefined) next[field] = existing[field];
        else delete next[field];
      }
    }
    return protectConfig(next);
  }

  function updateChannel(id, patch) {
    const channel = db.get('SELECT * FROM channels WHERE id = ?', [id]);
    if (!channel) throw notFound('القناة غير موجودة');
    if (patch.type && !CHANNEL_TYPES[patch.type]) throw badRequest('نوع القناة غير صالح');
    db.run('UPDATE channels SET name = ?, status = ?, config = ? WHERE id = ?', [
      patch.name ?? channel.name,
      patch.status ?? channel.status,
      patch.config !== undefined ? JSON.stringify(mergeConfig(channel.config, patch.config)) : channel.config,
      id
    ]);
    events.emit('channels.changed');
    return getChannelPublic(id);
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
    return getChannelPublic(channelId);
  }

  function updateAccount(id, patch) {
    const account = db.get('SELECT * FROM whatsapp_accounts WHERE id = ?', [id]);
    if (!account) throw notFound('الحساب غير موجود');
    db.run('UPDATE whatsapp_accounts SET phone = ?, label = ?, status = ? WHERE id = ?',
      [patch.phone ?? account.phone, patch.label ?? account.label, patch.status ?? account.status, id]);
    return getChannelPublic(account.channel_id);
  }

  function deleteAccount(id) {
    const account = db.get('SELECT * FROM whatsapp_accounts WHERE id = ?', [id]);
    if (!account) throw notFound('الحساب غير موجود');
    db.run('DELETE FROM whatsapp_accounts WHERE id = ?', [id]);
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

  function verifyWebhookSignature(rawBody, signature, appSecret) {
    if (!signature || !appSecret) return false;
    const expected = `sha256=${crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
    return security.safeEqual(expected, signature);
  }

  function verifyVerifyToken(channel, token) {
    const expected = channel?.config?.verifyToken;
    return Boolean(expected) && security.safeEqual(expected, String(token || ''));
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

  migrateLegacySecrets();

  return {
    listChannels, listChannelsInternal, getChannel, getChannelPublic, findWhatsAppChannel,
    createChannel, updateChannel, deleteChannel,
    addAccount, updateAccount, deleteAccount, testChannel, sendText,
    verifyWebhookSignature, verifyVerifyToken, parseWhatsAppWebhook
  };
}

module.exports = { createChannelsService };
