'use strict';

const { badRequest } = require('../../shared/errors');

const CHANNEL_CODES = Object.freeze({ firebase: 'Firebase Cloud Messaging', whatsapp: 'WhatsApp Cloud', sms: 'SMS' });

function cleanText(value, field, max) {
  const text = String(value ?? '').trim();
  if (!text) throw badRequest(`${field} مطلوب`);
  if (text.length > max) throw badRequest(`${field} أطول من المسموح`);
  return text;
}

function safeError(error) {
  return String(error?.message || error || 'خطأ غير معروف').slice(0, 300);
}

class FirebaseAdapter {
  constructor({ store, fcmSender, logs }) {
    this.code = 'firebase';
    this.label = CHANNEL_CODES.firebase;
    this.store = store;
    this.fcmSender = fcmSender;
    this.logs = logs;
  }

  status() {
    const liveEnabled = this.fcmSender?.liveEnabled === true;
    const bridgeReady = typeof this.store?.sendFcmCampaign === 'function';
    const errors = [];
    if (!bridgeReady) errors.push('bridge_fcm_send_not_available');
    if (!liveEnabled) errors.push('fcm_live_disabled');
    return {
      code: this.code,
      label: this.label,
      configured: bridgeReady,
      liveEnabled,
      mode: this.fcmSender?.mode || 'mock',
      status: bridgeReady && liveEnabled ? 'ready' : bridgeReady ? 'preview_only' : 'not_configured',
      errors,
      capabilities: ['preview', 'dry_run', 'live_when_enabled'],
      accounts: []
    };
  }

  validate(message) {
    const title = cleanText(message?.title, 'عنوان الإشعار', 120);
    const body = cleanText(message?.body, 'نص الإشعار', 2000);
    if (message?.data != null && (typeof message.data !== 'object' || Array.isArray(message.data))) throw badRequest('بيانات FCM يجب أن تكون كائنًا');
    return { ok: true, message: { title, body, data: message?.data || {} } };
  }

  async sendTest({ recipient, message, confirmTest }) {
    if (confirmTest !== true) throw badRequest('إرسال اختبار FCM يتطلب تأكيدًا صريحًا');
    if (this.fcmSender?.liveEnabled !== true) return { sent: false, dryRun: true, provider: 'fcm', reason: 'fcm_live_disabled' };
    const customerId = Number(recipient?.customerId);
    if (!Number.isSafeInteger(customerId) || customerId <= 0) throw badRequest('اختبار FCM يتطلب عميل اختبار معتمدًا صراحةً');
    return this.sendBatch({ recipients: [{ customerId, customerKey: `user:${customerId}` }], message, task: null });
  }

  async sendBatch({ recipients, message }) {
    const ids = [...new Set(recipients.map((item) => Number(item.customerId)).filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return { sent: false, provider: 'fcm', results: [], reason: 'no_recipients' };
    if (this.fcmSender?.liveEnabled !== true) {
      return { sent: false, dryRun: true, provider: 'fcm', results: recipients.map((item) => ({ customerKey: item.customerKey, status: 'dry_run', providerStatus: 'not_sent' })), reason: 'fcm_live_disabled' };
    }
    const response = await this.store.sendFcmCampaign({
      customerIds: ids,
      title: message.title,
      body: message.body,
      data: message.data || {},
      correlationId: message.correlationId,
      idempotencyKey: message.idempotencyKey,
      approvedBy: message.approvedBy,
      approvedAt: message.approvedAt,
      liveConfirmedBy: message.liveConfirmedBy,
      liveConfirmedAt: message.liveConfirmedAt
    });
    const accepted = response?.acceptedByProvider === true;
    return {
      sent: accepted,
      provider: 'fcm_v1_http',
      providerMessageId: response?.message_id || null,
      providerStatus: response?.delivery_status || 'unknown',
      delivered: false,
      results: recipients.map((item) => ({
        customerKey: item.customerKey,
        status: accepted ? 'accepted' : 'failed',
        providerMessageId: response?.message_id || null,
        providerStatus: response?.delivery_status || 'unknown'
      }))
    };
  }
}

class WhatsAppAdapter {
  constructor({ channels, logs, fetchImpl = global.fetch }) {
    this.code = 'whatsapp';
    this.label = CHANNEL_CODES.whatsapp;
    this.channels = channels;
    this.logs = logs;
    this.fetchImpl = fetchImpl;
  }

  accounts() {
    return this.channels.listChannels()
      .filter((channel) => channel.type === 'whatsapp_cloud')
      .map((channel) => ({
        id: channel.id,
        name: channel.name,
        phoneNumberId: channel.config?.phoneNumberId || null,
        configured: Boolean(channel.config?.phoneNumberId && channel.config?.accessToken),
        allowFreeText: channel.config?.allowFreeText === true,
        status: channel.status
      }));
  }

  status(accountId = null) {
    const accounts = this.accounts();
    const selected = accountId ? accounts.find((account) => Number(account.id) === Number(accountId)) : accounts.find((account) => account.configured && account.status === 'active');
    const configured = Boolean(selected?.configured);
    return {
      code: this.code,
      label: this.label,
      configured,
      status: configured ? 'ready' : 'not_configured',
      errors: configured ? [] : ['whatsapp_cloud_not_configured'],
      capabilities: ['template', 'free_text_when_explicitly_enabled'],
      accounts
    };
  }

  validate(message, accountId = null) {
    const status = this.status(accountId);
    if (!status.configured) return { ok: false, errors: ['whatsapp_cloud_not_configured'] };
    const templateName = String(message?.templateName || '').trim();
    const body = String(message?.body || '').trim();
    if (templateName) {
      return {
        ok: true,
        message: {
          templateName,
          languageCode: String(message?.languageCode || 'ar').trim(),
          components: Array.isArray(message?.components) ? message.components : [],
          body
        }
      };
    }
    if (status.accounts.find((account) => Number(account.id) === Number(accountId))?.allowFreeText !== true) {
      return { ok: false, errors: ['whatsapp_template_required'] };
    }
    return { ok: true, message: { body: cleanText(body, 'نص رسالة واتساب', 4096) } };
  }

  async sendTest({ recipient, message, confirmTest, accountId }) {
    if (confirmTest !== true) throw badRequest('إرسال اختبار واتساب يتطلب تأكيدًا صريحًا');
    const phone = recipient?.phone;
    if (!phone) throw badRequest('رقم المسؤول غير مسجل لإرسال الاختبار');
    return this.sendOne({ phone, message, accountId });
  }

  async sendBatch({ recipients, message, accountId }) {
    const results = [];
    for (const recipient of recipients) {
      try {
        const result = await this.sendOne({ phone: recipient.phone, message, accountId });
        results.push({ customerKey: recipient.customerKey, status: 'sent', providerMessageId: result.providerMessageId || null, providerStatus: result.providerStatus || 'accepted' });
      } catch (error) {
        results.push({ customerKey: recipient.customerKey, status: error.uncertain ? 'uncertain' : 'failed', error: safeError(error) });
      }
    }
    return { sent: results.some((item) => item.status === 'sent'), provider: 'whatsapp_cloud', results };
  }

  async sendOne({ phone, message, accountId }) {
    const channel = this.channels.listChannels().find((item) => item.type === 'whatsapp_cloud' && (!accountId || Number(item.id) === Number(accountId)));
    if (!channel) throw Object.assign(badRequest('قناة WhatsApp Cloud غير مهيأة'), { retryable: false });
    if (!channel.config?.phoneNumberId || !channel.config?.accessToken) throw Object.assign(badRequest('بيانات WhatsApp Cloud غير مكتملة'), { retryable: false });
    const templateName = String(message?.templateName || '').trim();
    if (!templateName && channel.config?.allowFreeText !== true) throw Object.assign(badRequest('رسائل واتساب التسويقية تتطلب قالبًا معتمدًا'), { retryable: false });
    const payload = templateName ? {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: String(phone).replace(/[^0-9]/g, ''),
      type: 'template',
      template: {
        name: templateName,
        language: { code: String(message?.languageCode || 'ar') },
        components: Array.isArray(message?.components) ? message.components : []
      }
    } : {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: String(phone).replace(/[^0-9]/g, ''),
      type: 'text',
      text: { preview_url: false, body: String(message?.body || '').slice(0, 4096) }
    };
    let response;
    try {
      response = await this.fetchImpl(`https://graph.facebook.com/v20.0/${encodeURIComponent(channel.config.phoneNumberId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${channel.config.accessToken}` },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000)
      });
    } catch (error) {
      throw Object.assign(new Error('نتيجة واتساب غير مؤكدة؛ لا تعد الإرسال تلقائيًا'), { uncertain: true, retryable: false, cause: error });
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const definite = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;
      throw Object.assign(new Error(definite ? 'رفض مزود واتساب الرسالة' : 'نتيجة واتساب غير مؤكدة'), { uncertain: !definite, retryable: false, status: response.status });
    }
    return { provider: 'whatsapp_cloud', providerMessageId: data?.messages?.[0]?.id || null, providerStatus: 'accepted' };
  }
}

class SmsAdapter {
  constructor({ channels, logs, fetchImpl = global.fetch }) {
    this.code = 'sms';
    this.label = CHANNEL_CODES.sms;
    this.channels = channels;
    this.logs = logs;
    this.fetchImpl = fetchImpl;
  }

  accounts() {
    return this.channels.listChannels()
      .filter((channel) => channel.type === 'sms')
      .map((channel) => ({
        id: channel.id,
        name: channel.name,
        provider: channel.config?.provider || null,
        senderId: channel.config?.senderId || null,
        configured: Boolean(channel.config?.provider && channel.config?.endpoint && channel.config?.apiKey && channel.config?.senderId),
        status: channel.status
      }));
  }

  status(accountId = null) {
    const accounts = this.accounts();
    const selected = accountId ? accounts.find((account) => Number(account.id) === Number(accountId)) : accounts.find((account) => account.configured && account.status === 'active');
    const configured = Boolean(selected?.configured);
    return {
      code: this.code,
      label: this.label,
      configured,
      status: configured ? 'ready' : 'not_configured',
      errors: configured ? [] : ['sms_provider_not_configured'],
      capabilities: ['generic_http_provider'],
      accounts
    };
  }

  validate(message, accountId = null) {
    const status = this.status(accountId);
    if (!status.configured) return { ok: false, errors: ['sms_provider_not_configured'] };
    return { ok: true, message: { body: cleanText(message?.body, 'نص SMS', 1600) } };
  }

  async sendTest({ recipient, message, confirmTest, accountId }) {
    if (confirmTest !== true) throw badRequest('إرسال اختبار SMS يتطلب تأكيدًا صريحًا');
    if (!recipient?.phone) throw badRequest('رقم المسؤول غير مسجل لإرسال الاختبار');
    return this.sendOne({ phone: recipient.phone, message, accountId });
  }

  async sendBatch({ recipients, message, accountId }) {
    const results = [];
    for (const recipient of recipients) {
      try {
        const result = await this.sendOne({ phone: recipient.phone, message, accountId });
        results.push({ customerKey: recipient.customerKey, status: 'sent', providerMessageId: result.providerMessageId || null, providerStatus: 'accepted' });
      } catch (error) {
        results.push({ customerKey: recipient.customerKey, status: error.uncertain ? 'uncertain' : 'failed', error: safeError(error) });
      }
    }
    return { sent: results.some((item) => item.status === 'sent'), provider: 'sms_generic_http', results };
  }

  async sendOne({ phone, message, accountId }) {
    const channel = this.channels.listChannels().find((item) => item.type === 'sms' && (!accountId || Number(item.id) === Number(accountId)));
    if (!channel) throw Object.assign(badRequest('مزود SMS غير مهيأ'), { retryable: false });
    const cfg = channel.config || {};
    if (!cfg.provider || !cfg.endpoint || !cfg.apiKey || !cfg.senderId) throw Object.assign(badRequest('مزود SMS غير مهيأ؛ حدد المزود وبياناته أولًا'), { retryable: false });
    let response;
    try {
      response = await this.fetchImpl(cfg.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({ to: String(phone).replace(/[^0-9]/g, ''), message: String(message?.body || '').slice(0, 1600), sender: cfg.senderId }),
        signal: AbortSignal.timeout(15000)
      });
    } catch (error) {
      throw Object.assign(new Error('نتيجة SMS غير مؤكدة؛ لا تعد الإرسال تلقائيًا'), { uncertain: true, retryable: false, cause: error });
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const definite = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;
      throw Object.assign(new Error(definite ? 'رفض مزود SMS الرسالة' : 'نتيجة SMS غير مؤكدة'), { uncertain: !definite, retryable: false, status: response.status });
    }
    return { provider: cfg.provider, providerMessageId: data?.id || data?.message_id || null, providerStatus: 'accepted' };
  }
}

function createChannelAdapterRegistry({ channels, store, fcmSender, logs, fetchImpl } = {}) {
  const adapters = new Map([
    ['firebase', new FirebaseAdapter({ store, fcmSender, logs })],
    ['whatsapp', new WhatsAppAdapter({ channels, logs, fetchImpl })],
    ['sms', new SmsAdapter({ channels, logs, fetchImpl })]
  ]);
  function get(code) {
    const adapter = adapters.get(String(code || ''));
    if (!adapter) throw badRequest('قناة الإرسال غير مدعومة');
    return adapter;
  }
  function list() {
    return [...adapters.values()].map((adapter) => adapter.status());
  }
  return { get, list, adapters };
}

module.exports = { createChannelAdapterRegistry, FirebaseAdapter, WhatsAppAdapter, SmsAdapter, CHANNEL_CODES };
