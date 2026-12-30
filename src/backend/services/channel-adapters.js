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

function safeJson(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
      requirements: [
        { code: 'bridge_fcm_send', ok: bridgeReady, label: 'إجراء notifications.fcm.send متاح في جسر Laravel' },
        { code: 'fcm_live_enabled', ok: liveEnabled, label: 'وضع FCM = live مع allowLive = true صراحةً' }
      ],
      detail: liveEnabled
        ? 'FCM Live مفعّل؛ الإرسال الحقيقي يبقى مشروطًا بموافقة الخطة وتأكيد Live.'
        : `وضع FCM الحالي ${this.fcmSender?.mode || 'mock'}; لذلك القناة للمعاينة وDry Run فقط.`,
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
  constructor({ channels, logs, fetchImpl = global.fetch, db = null, getCapabilities = null }) {
    this.code = 'whatsapp';
    this.label = CHANNEL_CODES.whatsapp;
    this.channels = channels;
    this.logs = logs;
    this.fetchImpl = fetchImpl;
    this.db = db;
    this.getCapabilities = getCapabilities;
    this.cursor = 0;
  }

  androidDevices() {
    if (!this.db || !this.getCapabilities) return [];
    return this.db.all("SELECT id, device_name, status, approval_status, last_seen_at FROM android_devices WHERE status='active' AND approval_status='approved' ORDER BY id ASC");
  }

  selectAndroidDevice() {
    const devices = this.androidDevices();
    if (!devices.length) throw Object.assign(badRequest('لا يوجد هاتف أندرويد نشط ومعتمد لإرسال WhatsApp'), { retryable: false });
    return devices[this.cursor++ % devices.length];
  }

  mapCommand(command) {
    if (!command) return { status: 'failed', error: 'android_command_not_found' };
    const data = command.result?.data || {};
    if (command.status === 'succeeded') return { status: 'sent', providerMessageId: data.messageId || null, providerStatus: data.delivery || 'accessibility_clicked' };
    if (command.status === 'failed') {
      return { status: 'failed', error: command.error || 'فشل إرسال WhatsApp على الهاتف' };
    }
    if (['expired', 'cancelled', 'rejected'].includes(command.status)) return { status: 'failed', error: command.error || `أمر الهاتف ${command.status}` };
    return { status: 'queued', providerStatus: command.status };
  }

  async dispatchAndroidOne({ recipient, message, approvedBy, liveConfirmedBy }) {
    const capabilities = this.getCapabilities?.();
    if (!capabilities || typeof capabilities.dispatch !== 'function') {
      throw Object.assign(badRequest('خدمة أوامر الهاتف غير متاحة'), { retryable: false });
    }
    const device = this.selectAndroidDevice();
    const phone = String(recipient.phone || '').trim().replace(/[^\d+]/g, '');
    if (!/^\+?\d{6,15}$/.test(phone)) throw Object.assign(badRequest('رقم الهاتف غير صالح لإرسال WhatsApp'), { retryable: false });
    const command = await capabilities.dispatch({
      capability: 'device.send_whatsapp',
      params: { to: phone, text: String(recipient.body ?? message.body ?? '').slice(0, 4096), app: 'whatsapp_business' },
      deviceId: device.id,
      employeeId: approvedBy || null,
      approvedBy: liveConfirmedBy || approvedBy || null
    });
    return {
      customerKey: recipient.customerKey,
      commandId: command.commandId,
      deviceId: device.id,
      deviceName: device.device_name,
      status: 'queued',
      providerStatus: 'queued'
    };
  }

  async pollAndroidOne(item) {
    if (!item.commandId) return { ...item, status: 'failed', error: 'android_command_id_missing' };
    const capabilities = this.getCapabilities?.();
    if (!capabilities) return { ...item, status: 'failed', error: 'android_capabilities_missing' };
    return { ...item, ...this.mapCommand(capabilities.getCommand(item.commandId)) };
  }

  async reconcileItems(items = []) {
    const capabilities = this.getCapabilities?.();
    if (!capabilities) return [];
    return items.map((item) => {
      if (!item.commandId) return { customerKey: item.customerKey, status: 'failed', error: 'android_command_id_missing' };
      const mapped = this.mapCommand(capabilities.getCommand(item.commandId));
      return { customerKey: item.customerKey, commandId: item.commandId, deviceId: item.deviceId || null, ...mapped };
    });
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

  hasCloudAccount(accountId = null) {
    const accounts = this.accounts();
    const selected = accountId ? accounts.find((account) => Number(account.id) === Number(accountId)) : accounts.find((account) => account.configured && account.status === 'active');
    return Boolean(selected?.configured);
  }

  status(accountId = null) {
    const accounts = this.accounts();
    const selected = accountId ? accounts.find((account) => Number(account.id) === Number(accountId)) : accounts.find((account) => account.configured && account.status === 'active');
    const configured = Boolean(selected?.configured);
    if (configured) {
      return {
        code: this.code,
        label: this.label,
        configured: true,
        status: 'ready',
        errors: [],
        requirements: [
          { code: 'whatsapp_phone_number_id', ok: Boolean(selected?.phoneNumberId), label: 'Phone Number ID محفوظ في القناة' },
          { code: 'whatsapp_access_token', ok: Boolean(selected?.configured), label: 'Access Token صالح وقناة نشطة' }
        ],
        detail: 'WhatsApp Cloud مهيأ؛ القالب المعتمد أو السماح الصريح بالنص الحر مطلوب.',
        capabilities: ['template', 'free_text_when_explicitly_enabled'],
        accounts
      };
    }
    const devices = this.androidDevices();
    if (!accountId && devices.length > 0) {
      return {
        code: this.code,
        label: 'WhatsApp عبر هواتف Android (Accessibility)',
        configured: true,
        status: 'ready',
        errors: [],
        requirements: [
          { code: 'whatsapp_android_device', ok: true, label: 'هاتف أندرويد نشط وموافق عليه (فعّل Accessibility لواتساب)' }
        ],
        detail: `${devices.length} هاتف أندرويد نشط؛ سيتم إرسال الرسائل عبر تطبيق WhatsApp/Business وخدمة Accessibility.`,
        capabilities: ['free_text', 'android_whatsapp', 'device_result_reconciliation'],
        accounts
      };
    }
    return {
      code: this.code,
      label: this.label,
      configured: false,
      status: 'not_configured',
      errors: ['whatsapp_cloud_not_configured'],
      requirements: [
        { code: 'whatsapp_phone_number_id', ok: Boolean(selected?.phoneNumberId), label: 'Phone Number ID محفوظ في القناة' },
        { code: 'whatsapp_access_token', ok: Boolean(selected?.configured), label: 'Access Token صالح وقناة نشطة' }
      ],
      detail: 'أضف Phone Number ID وAccess Token وفعّل القناة، أو اربط هاتف أندرويد وفعّل Accessibility.',
      capabilities: ['template', 'free_text_when_explicitly_enabled'],
      accounts
    };
  }

  validate(message, accountId = null) {
    const status = this.status(accountId);
    if (!status.configured) return { ok: false, errors: ['whatsapp_cloud_not_configured'] };
    if (!this.hasCloudAccount(accountId) && this.androidDevices().length > 0) {
      return { ok: true, message: { body: cleanText(message?.body, 'نص رسالة واتساب', 4096) } };
    }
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
    const account = accountId
      ? status.accounts.find((item) => Number(item.id) === Number(accountId))
      : status.accounts.find((item) => item.configured && item.status === 'active');
    if (account?.allowFreeText !== true) {
      return { ok: false, errors: ['whatsapp_template_required'] };
    }
    return { ok: true, message: { body: cleanText(body, 'نص رسالة واتساب', 4096) } };
  }

  async sendTest({ recipient, message, confirmTest, accountId, employeeId }) {
    if (confirmTest !== true) throw badRequest('إرسال اختبار واتساب يتطلب تأكيدًا صريحًا');
    const phone = recipient?.phone;
    if (!phone) throw badRequest('رقم المسؤول غير مسجل لإرسال الاختبار');
    if (!this.hasCloudAccount(accountId) && this.androidDevices().length > 0) {
      const item = await this.dispatchAndroidOne({ recipient, message, approvedBy: employeeId, liveConfirmedBy: employeeId });
      const deadline = Date.now() + 25000;
      let current = item;
      while (Date.now() < deadline && current.status === 'queued') {
        await sleep(1000);
        current = await this.pollAndroidOne(item);
      }
      return { ...current, provider: 'android_whatsapp' };
    }
    return this.sendOne({ phone, message, accountId });
  }

  async sendBatch({ recipients, message, accountId, task }) {
    if (!this.hasCloudAccount(accountId) && this.androidDevices().length > 0) {
      const results = [];
      for (const recipient of recipients) {
        try {
          results.push(await this.dispatchAndroidOne({ recipient, message, approvedBy: task?.approvedBy, liveConfirmedBy: task?.liveConfirmedBy }));
        } catch (error) {
          results.push({ customerKey: recipient.customerKey, status: error.uncertain ? 'uncertain' : 'failed', error: safeError(error) });
        }
      }
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && results.some((item) => item.status === 'queued')) {
        await sleep(1000);
        for (let index = 0; index < results.length; index += 1) {
          if (results[index].status !== 'queued') continue;
          results[index] = await this.pollAndroidOne(results[index]);
        }
      }
      return {
        sent: results.some((item) => item.status === 'sent'),
        provider: 'android_whatsapp',
        results: results.map((item) => ({
          customerKey: item.customerKey,
          status: item.status,
          commandId: item.commandId || null,
          deviceId: item.deviceId || null,
          deviceName: item.deviceName || null,
          providerMessageId: item.providerMessageId || null,
          providerStatus: item.providerStatus || null,
          error: item.error || null
        }))
      };
    }
    const results = [];
    for (const recipient of recipients) {
      try {
        const result = await this.sendOne({ phone: recipient.phone, message, accountId, body: recipient.body, components: recipient.components });
        results.push({ customerKey: recipient.customerKey, status: 'sent', providerMessageId: result.providerMessageId || null, providerStatus: result.providerStatus || 'accepted' });
      } catch (error) {
        results.push({ customerKey: recipient.customerKey, status: error.uncertain ? 'uncertain' : 'failed', error: safeError(error) });
      }
    }
    return { sent: results.some((item) => item.status === 'sent'), provider: 'whatsapp_cloud', results };
  }

  // `body` is the message rendered for one recipient by quick send; template
  // messages do not carry it (variables are filled by the approved template).
  async sendOne({ phone, message, accountId, body = null, components = null }) {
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
        components: Array.isArray(components) ? components : (Array.isArray(message?.components) ? message.components : [])
      }
    } : {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: String(phone).replace(/[^0-9]/g, ''),
      type: 'text',
      text: { preview_url: false, body: String(body ?? message?.body ?? '').slice(0, 4096) }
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
  constructor({ channels, db, logs, getCapabilities }) {
    this.code = 'sms';
    this.label = 'SMS عبر هواتف Android';
    this.channels = channels;
    this.db = db;
    this.logs = logs;
    this.getCapabilities = getCapabilities;
    this.cursor = 0;
  }

  waitMilliseconds() {
    const seconds = this.channels?.listChannels?.().find((channel) => channel.type === 'sms')?.config?.waitSeconds;
    return Math.min(60000, Math.max(3000, (Number(seconds) || 5) * 1000));
  }

  devices() {
    if (!this.db) return [];
    return this.db.all("SELECT id, device_name, status, approval_status, last_seen_at FROM android_devices WHERE status='active' AND approval_status='approved' ORDER BY id ASC");
  }

  accounts() {
    const configuredDevice = this.channels?.listChannels?.().find((channel) => channel.type === 'sms')?.config?.deviceId;
    return this.devices().map((device) => ({
      id: device.id,
      name: device.device_name,
      status: device.status,
      connected: Boolean(device.last_seen_at && Date.now() - Date.parse(device.last_seen_at) <= 5 * 60 * 1000),
      lastSeenAt: device.last_seen_at || null,
      configured: device.status === 'active' && device.approval_status === 'approved',
      default: configuredDevice ? Number(configuredDevice) === Number(device.id) : false
    }));
  }

  status(accountId = null) {
    const devices = this.accounts();
    const selected = accountId ? devices.find((device) => Number(device.id) === Number(accountId)) : devices[0];
    const configured = Boolean(selected?.configured);
    return {
      code: this.code,
      label: this.label,
      configured,
      status: configured ? 'ready' : 'not_configured',
      errors: configured ? [] : ['android_sms_device_not_available'],
      requirements: [
        { code: 'sms_active_device', ok: devices.length > 0, label: 'هاتف أندرويد نشط وموافَق عليه' },
        { code: 'sms_recent_connection', ok: devices.some((device) => device.connected), label: 'اتصال حديث خلال 5 دقائق' }
      ],
      capabilities: ['android_sms', 'multipart_sms', 'device_result_reconciliation'],
      accounts: devices,
      detail: configured
        ? `${devices.length} هاتف أندرويد نشط ومعتمد؛ ${devices.filter((device) => device.connected).length} متصل حديثًا`
        : 'لا يوجد هاتف أندرويد نشط ومعتمد. اعتمد جهازًا وامنحه صلاحية إرسال SMS.'
    };
  }

  validate(message, accountId = null) {
    const status = this.status(accountId);
    if (!status.configured) return { ok: false, errors: ['android_sms_device_not_available'] };
    return { ok: true, message: { body: cleanText(message?.body, 'نص SMS', 1000) } };
  }

  capabilities() {
    const capabilities = this.getCapabilities?.();
    if (!capabilities || typeof capabilities.dispatch !== 'function') throw Object.assign(badRequest('خدمة أوامر الهاتف غير متاحة'), { retryable: false });
    return capabilities;
  }

  selectDevice(accountId = null) {
    const devices = this.devices();
    if (!devices.length) throw Object.assign(badRequest('لا يوجد هاتف أندرويد نشط ومعتمد لإرسال SMS'), { retryable: false });
    if (accountId) {
      const selected = devices.find((device) => Number(device.id) === Number(accountId));
      if (!selected) throw Object.assign(badRequest('هاتف SMS المحدد غير نشط أو غير معتمد'), { retryable: false });
      return selected;
    }
    const preferred = this.channels?.listChannels?.().find((channel) => channel.type === 'sms')?.config?.deviceId;
    const preferredDevice = preferred ? devices.find((device) => Number(device.id) === Number(preferred)) : null;
    if (preferredDevice) return preferredDevice;
    return devices[this.cursor++ % devices.length];
  }

  normalizePhone(phone) {
    const value = String(phone || '').trim().replace(/[^\d+]/g, '');
    if (!/^\+?\d{6,15}$/.test(value)) throw Object.assign(badRequest('رقم الهاتف غير صالح لإرسال SMS'), { retryable: false });
    return value;
  }

  async dispatchOne({ recipient, message, accountId, approvedBy, liveConfirmedBy }) {
    const device = this.selectDevice(accountId);
    const command = await this.capabilities().dispatch({
      capability: 'device.send_sms',
      params: { to: this.normalizePhone(recipient.phone), text: String(recipient.body ?? message.body ?? '').slice(0, 1000) },
      deviceId: device.id,
      employeeId: approvedBy || null,
      approvedBy: liveConfirmedBy || approvedBy || null
    });
    return {
      customerKey: recipient.customerKey,
      commandId: command.commandId,
      deviceId: device.id,
      deviceName: device.device_name,
      status: 'queued',
      providerStatus: 'queued'
    };
  }

  mapCommand(command) {
    if (!command) return { status: 'failed', error: 'android_command_not_found' };
    const data = command.result?.data || {};
    if (command.status === 'succeeded') return { status: 'sent', providerMessageId: data.messageId || null, providerStatus: data.delivery || 'dispatched' };
    if (command.status === 'failed') {
      const mayHaveSent = command.result?.error?.mayHaveSent === true || /TIMEOUT|mayHaveSent/i.test(String(command.error || ''));
      return { status: mayHaveSent ? 'uncertain' : 'failed', error: command.error || 'فشل إرسال SMS على الهاتف' };
    }
    if (['expired', 'cancelled', 'rejected'].includes(command.status)) return { status: 'failed', error: command.error || `أمر الهاتف ${command.status}` };
    return { status: 'queued', providerStatus: command.status };
  }

  async pollOne(item) {
    if (!item.commandId) return { ...item, status: 'failed', error: 'android_command_id_missing' };
    return { ...item, ...this.mapCommand(this.capabilities().getCommand(item.commandId)) };
  }

  async sendTest({ recipient, message, confirmTest, accountId, employeeId }) {
    if (confirmTest !== true) throw badRequest('إرسال اختبار SMS يتطلب تأكيدًا صريحًا');
    if (!recipient?.phone) throw badRequest('رقم المسؤول غير مسجل لإرسال الاختبار');
    const item = await this.dispatchOne({ recipient, message, accountId, approvedBy: employeeId, liveConfirmedBy: employeeId });
    const deadline = Date.now() + Math.max(25000, this.waitMilliseconds());
    let current = item;
    while (Date.now() < deadline && current.status === 'queued') {
      await sleep(1000);
      current = await this.pollOne(item);
    }
    return { ...current, provider: 'android_sms' };
  }

  async sendBatch({ recipients, message, accountId, task }) {
    const results = [];
    for (const recipient of recipients) {
      try {
        results.push(await this.dispatchOne({ recipient, message, accountId, approvedBy: task?.approvedBy, liveConfirmedBy: task?.liveConfirmedBy }));
      } catch (error) {
        results.push({ customerKey: recipient.customerKey, status: error.uncertain ? 'uncertain' : 'failed', error: safeError(error) });
      }
    }
    const deadline = Date.now() + this.waitMilliseconds();
    while (Date.now() < deadline && results.some((item) => item.status === 'queued')) {
      await sleep(1000);
      for (let index = 0; index < results.length; index += 1) {
        if (results[index].status !== 'queued') continue;
        results[index] = await this.pollOne(results[index]);
      }
    }
    return {
      sent: results.some((item) => item.status === 'sent'),
      provider: 'android_sms',
      results: results.map((item) => ({
        customerKey: item.customerKey,
        status: item.status,
        commandId: item.commandId || null,
        deviceId: item.deviceId || null,
        deviceName: item.deviceName || null,
        providerMessageId: item.providerMessageId || null,
        providerStatus: item.providerStatus || null,
        error: item.error || null
      }))
    };
  }

  async reconcile(task) {
    const rows = this.db.all("SELECT * FROM marketing_recipients WHERE task_id=? AND status='queued' ORDER BY id", [Number(task.id)]);
    const results = [];
    for (const row of rows) {
      const response = safeJson(row.provider_response) || {};
      if (!response.commandId) {
        results.push({ customerKey: row.customer_key, status: 'failed', error: 'android_command_id_missing' });
        continue;
      }
      const mapped = this.mapCommand(this.capabilities().getCommand(response.commandId));
      results.push({ customerKey: row.customer_key, commandId: response.commandId, deviceId: response.deviceId || null, ...mapped });
    }
    return results;
  }

  // Used by quick send, which keeps its own operational log instead of
  // marketing_recipients. Reads the phone's command result only; never re-sends.
  async reconcileItems(items = []) {
    return items.map((item) => {
      if (!item.commandId) return { customerKey: item.customerKey, status: 'failed', error: 'android_command_id_missing' };
      const mapped = this.mapCommand(this.capabilities().getCommand(item.commandId));
      return { customerKey: item.customerKey, commandId: item.commandId, deviceId: item.deviceId || null, ...mapped };
    });
  }

  cancelTask(taskId) {
    const rows = this.db.all("SELECT * FROM marketing_recipients WHERE task_id=? AND status='queued'", [Number(taskId)]);
    for (const row of rows) {
      const response = safeJson(row.provider_response) || {};
      if (!response.commandId) continue;
      try { this.capabilities().cancelCommand(response.commandId, null); } catch { /* terminal */ }
    }
  }
}

function createChannelAdapterRegistry({ channels, store, fcmSender, logs, fetchImpl, db, getCapabilities } = {}) {
  const adapters = new Map([
    ['firebase', new FirebaseAdapter({ store, fcmSender, logs })],
    ['whatsapp', new WhatsAppAdapter({ channels, logs, fetchImpl, db, getCapabilities })],
    ['sms', new SmsAdapter({ channels, db, logs, getCapabilities })]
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
