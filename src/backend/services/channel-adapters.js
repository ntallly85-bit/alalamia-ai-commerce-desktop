'use strict';

const { badRequest } = require('../../shared/errors');
const appVersion = require('./app-version');

const CHANNEL_CODES = Object.freeze({ firebase: 'Firebase Cloud Messaging', whatsapp: 'WhatsApp Business API (Meta Cloud)', sms: 'SMS', whatsapp_device: 'WhatsApp التطبيق (إرسال مباشر من الهاتف)' });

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
  constructor({ store, fcmSender, logs, getFcmCampaigns }) {
    this.code = 'firebase';
    this.label = CHANNEL_CODES.firebase;
    this.store = store;
    this.fcmSender = fcmSender;
    this.logs = logs;
    // الجسر يرفض الإرسال الحي بلا plan_id/campaign_id وموافقة؛ لذلك نمرّ بمسار الخطط الرسمي.
    this.getFcmCampaigns = getFcmCampaigns;
  }

  // خطة حقيقية + اعتماد + تأكيد حي ثم إرسال، حتى يكون كل إرسال موثّقًا في سجلات التدقيق.
  async sendThroughPlan({ customerIds, message, employeeId }) {
    const campaigns = this.getFcmCampaigns?.();
    if (!campaigns) throw badRequest('مسار خطط FCM غير مهيأ في هذا الإصدار');
    const employee = Number(employeeId);
    if (!Number.isSafeInteger(employee) || employee <= 0) throw badRequest('هوية الموظف الموافق مطلوبة لإرسال FCM');
    const created = await campaigns.plan({
      title: message.title,
      body: message.body,
      data: message.data || {},
      customerIds,
      idempotencyKey: message.idempotencyKey ? `fcm-quick:${String(message.idempotencyKey).slice(0, 180)}` : null
    }, employee);
    campaigns.approve(created.id, employee);
    const { approvalFingerprint } = campaigns.confirmation(created.id);
    campaigns.confirmLive(created.id, { confirmLive: true, approvalFingerprint }, employee);
    try {
      const sent = await campaigns.send(created.id);
      return { planId: created.id, campaignId: sent?.result?.campaign_id ?? created.id, result: sent?.result || {} };
    } catch (error) {
      // خطة بقيت في طابور المزوّد ليست فشلًا؛ نقرأ النتيجة المحفوظة ونتركها "queued".
      const persisted = campaigns.get(created.id);
      const result = persisted?.result || {};
      const deliveries = Array.isArray(result.deliveries) ? result.deliveries : [];
      const statusOf = (item) => String(item?.status || item?.delivery_status || '').toLowerCase();
      const queued = deliveries.some((item) => ['queued', 'pending', 'processing', 'scheduled'].includes(statusOf(item)));
      const rejected = deliveries.some((item) => (Array.isArray(item?.blockers) && item.blockers.length > 0)
        || ['failed', 'blocked', 'rejected', 'invalid', 'missing'].includes(statusOf(item)));
      if (queued || rejected) return { planId: created.id, campaignId: result.campaign_id ?? created.id, result };
      throw error;
    }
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

  async sendTest({ recipient, message, confirmTest, employeeId }) {
    if (confirmTest !== true) throw badRequest('إرسال اختبار FCM يتطلب تأكيدًا صريحًا');
    if (this.fcmSender?.liveEnabled !== true) return { sent: false, dryRun: true, provider: 'fcm', reason: 'fcm_live_disabled' };
    const customerId = Number(recipient?.customerId);
    if (!Number.isSafeInteger(customerId) || customerId <= 0) throw badRequest('اختبار FCM يتطلب عميل اختبار معتمدًا صراحةً');
    // مسار الخطط يشترط هوية الموظف الموافق؛ الاختبار الصريح بموافقة AI_MANAGE يمرّرها هنا
    // (sendBatch يقرأها من message.approvedBy).
    const approvedBy = Number(employeeId);
    const testMessage = Number.isSafeInteger(approvedBy) && approvedBy > 0 && message?.approvedBy == null
      ? { ...message, approvedBy }
      : message;
    return this.sendBatch({ recipients: [{ customerId, customerKey: `user:${customerId}` }], message: testMessage, task: null });
  }

  async sendBatch({ recipients, message }) {
    const ids = [...new Set(recipients.map((item) => Number(item.customerId)).filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return { sent: false, provider: 'fcm', results: [], reason: 'no_recipients' };
    if (this.fcmSender?.liveEnabled !== true) {
      return { sent: false, dryRun: true, provider: 'fcm', results: recipients.map((item) => ({ customerKey: item.customerKey, status: 'dry_run', providerStatus: 'not_sent' })), reason: 'fcm_live_disabled' };
    }
    const planRun = await this.sendThroughPlan({ customerIds: ids, message, employeeId: message.approvedBy });
    const response = { ...planRun.result, plan_id: planRun.planId, campaign_id: planRun.campaignId };
    const accepted = response?.acceptedByProvider === true;
    const deliveries = Array.isArray(response?.deliveries) ? response.deliveries : [];
    const byCustomer = new Map(deliveries.map((delivery) => [Number(delivery?.customer_id ?? delivery?.customerId), delivery]));
    // Laravel يرجع حالة لكل عميل؛ لا نخلط بين "قبله المزود" و"بقي في الطابور" و"رُفض".
    const mapDelivery = (delivery) => {
      if (!delivery) return { status: accepted ? 'accepted' : 'uncertain', error: accepted ? null : 'لم تُرجع Laravel نتيجة لهذا العميل' };
      const state = String(delivery.status || delivery.delivery_status || '').toLowerCase();
      const blockers = Array.isArray(delivery.blockers) ? delivery.blockers : [];
      if (delivery.accepted === true || ['sent', 'accepted', 'delivered', 'success'].includes(state)) return { status: 'accepted', error: null };
      if (['queued', 'pending', 'processing', 'scheduled'].includes(state)) return { status: 'queued', error: null };
      if (blockers.length) return { status: 'failed', error: blockers.join(',') };
      if (delivery.message_id || delivery.delivery_id) return { status: 'queued', error: null };
      return { status: 'uncertain', error: 'نتيجة غير معروفة من مزود FCM' };
    };
    const results = recipients.map((item) => {
      const delivery = byCustomer.get(Number(item.customerId)) || null;
      const mapped = mapDelivery(delivery);
      return {
        customerKey: item.customerKey,
        status: mapped.status,
        providerMessageId: delivery?.message_id || response?.message_id || null,
        providerStatus: delivery?.status || delivery?.delivery_status || response?.delivery_status || 'unknown',
        error: mapped.error || null
      };
    });
    return {
      sent: results.some((item) => item.status === 'accepted'),
      provider: 'fcm_v1_http',
      providerMessageId: response?.message_id || null,
      providerStatus: response?.delivery_status || 'unknown',
      delivered: false,
      results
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
    // فحص التهيئة يحتاج التوكن داخليًا؛ لا يُعاد في الاستجابة.
    const secrets = new Map(this.channels.listChannels({ includeSecrets: true }).map((channel) => [channel.id, channel]));
    return this.channels.listChannels()
      .filter((channel) => channel.type === 'whatsapp_cloud')
      .map((channel) => {
        const internal = secrets.get(channel.id);
        return {
          id: channel.id,
          name: channel.name,
          phoneNumberId: channel.config?.phoneNumberId || null,
          configured: Boolean(channel.config?.phoneNumberId && internal?.config?.accessToken),
          allowFreeText: channel.config?.allowFreeText === true,
          status: channel.status
        };
      });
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
      requirements: [
        { code: 'whatsapp_phone_number_id', ok: Boolean(selected?.phoneNumberId), label: 'Phone Number ID محفوظ في القناة' },
        { code: 'whatsapp_access_token', ok: Boolean(selected?.configured), label: 'Access Token صالح وقناة نشطة' }
      ],
      detail: configured ? 'WhatsApp Cloud مهيأ؛ القالب المعتمد أو السماح الصريح بالنص الحر مطلوب.' : 'أضف Phone Number ID وAccess Token وفعّل القناة.',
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
    const account = accountId
      ? status.accounts.find((item) => Number(item.id) === Number(accountId))
      : status.accounts.find((item) => item.configured && item.status === 'active');
    if (account?.allowFreeText !== true) {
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
    const channel = this.channels.listChannels({ includeSecrets: true }).find((item) => item.type === 'whatsapp_cloud' && (!accountId || Number(item.id) === Number(accountId)));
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
      const graphVersion = /^v\d{1,2}\.\d$/.test(String(channel.config.graphVersion || '')) ? channel.config.graphVersion : 'v20.0';
      response = await this.fetchImpl(`https://graph.facebook.com/${graphVersion}/${encodeURIComponent(channel.config.phoneNumberId)}/messages`, {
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
    return this.db.all("SELECT id, device_name, app_version, status, approval_status, last_seen_at FROM android_devices WHERE status='active' AND approval_status='approved' ORDER BY id ASC");
  }

  accounts() {
    const configuredDevice = this.channels?.listChannels?.().find((channel) => channel.type === 'sms')?.config?.deviceId;
    return this.devices().map((device) => ({
      id: device.id,
      name: device.device_name,
      appVersion: device.app_version || null,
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
    if (['delivered', 'claimed', 'running', 'started'].includes(command.status)) return { status: 'dispatched', providerStatus: command.status };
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

// واتساب التطبيق: إرسال من رقم الهاتف نفسه — منفصل عن WhatsApp Business API.
class WhatsAppDeviceAdapter extends SmsAdapter {
  constructor(options) {
    super(options);
    this.code = 'whatsapp_device';
    this.label = CHANNEL_CODES.whatsapp_device;
  }

  waitMilliseconds() { return 8000; }

  status(accountId = null) {
    const base = super.status(accountId);
    const minAppVersion = appVersion.minVersionFor('device.send_whatsapp') || appVersion.DEFAULT_MIN_VERSION;
    const selected = accountId ? base.accounts.find((device) => Number(device.id) === Number(accountId)) : base.accounts[0];
    // 'unknown' = لم يُبلّغ الهاتف عن إصداره بعد؛ لا نمنع، لكن نعرض أنه غير متحقق.
    const versionState = selected ? appVersion.supports(selected.appVersion, minAppVersion) : 'unknown';
    const versionOk = versionState !== false;
    // الإصدار القديم يمنع الإرسال الحي فقط؛ يبقى configured حتى تعمل المعاينة والتجريبي.
    const compatible = base.configured && versionOk;
    return {
      ...base,
      code: this.code,
      label: this.label,
      configured: base.configured,
      status: compatible ? 'ready' : (base.configured ? 'outdated_app' : base.status),
      errors: compatible ? [] : [...new Set([...(base.errors || []), ...(base.configured && !versionOk ? ['android_app_outdated'] : [])])],
      capabilities: ['whatsapp_device', 'device_result_reconciliation'],
      requirements: [
        { code: 'whatsapp_active_device', ok: base.accounts.length > 0, label: 'هاتف أندرويد نشط وموافَق عليه' },
        { code: 'whatsapp_recent_connection', ok: base.accounts.some((device) => device.connected), label: 'اتصال حديث خلال 5 دقائق' },
        { code: 'whatsapp_app_version', ok: versionOk, label: `إصدار التطبيق ${minAppVersion} أو أحدث` }
      ],
      minAppVersion,
      appVersion: selected?.appVersion || null,
      detail: compatible
        ? `${base.accounts.length} هاتف جاهز لإرسال واتساب من التطبيق`
        : base.configured && !versionOk
          ? `إصدار التطبيق على الهاتف ${selected?.appVersion || 'غير معروف'} أقدم من ${minAppVersion}؛ إرسال واتساب من التطبيق غير متاح قبل التحديث`
          : 'لا يوجد هاتف أندرويد معتمد لإرسال واتساب من التطبيق'
    };
  }

  validate(message) {
    const status = this.status();
    if (!status.configured) return { ok: false, errors: ['whatsapp_device_not_available'] };
    return { ok: true, message: { body: cleanText(message?.body, 'نص واتساب', 4000) } };
  }

  selectDevice(accountId = null) {
    try {
      return super.selectDevice(accountId);
    } catch (error) {
      throw Object.assign(badRequest('لا يوجد هاتف أندرويد نشط ومعتمد لإرسال واتساب'), { retryable: false, code: error.code });
    }
  }

  // الهاتف يفتح المحادثة بالنص فقط؛ لا ندّعي الإرسال قبل تأكيد المستخدم.
  mapCommand(command) {
    if (!command) return { status: 'failed', error: 'android_command_not_found' };
    const data = command.result?.data || {};
    if (command.status === 'succeeded') {
      if (data.sent === true) return { status: 'sent', providerStatus: 'sent' };
      return {
        status: 'awaiting_user',
        providerStatus: data.opened === true ? 'opened' : data.dispatched === true ? 'dispatched' : 'unknown',
        error: null
      };
    }
    if (command.status === 'failed') {
      const code = String(command.result?.error?.code || '');
      const message = String(command.error || '');
      if (code === 'UNSUPPORTED_CAPABILITY' || /UNSUPPORTED_CAPABILITY/.test(message)) {
        const min = appVersion.minVersionFor('device.send_whatsapp') || appVersion.DEFAULT_MIN_VERSION;
        return { status: 'failed', error: `تطبيق الهاتف لا يدعم إرسال واتساب (إصدار قديم). حدّثه إلى ${min} أو أحدث ثم أعد المحاولة.` };
      }
      if (code === 'BACKGROUND_START_BLOCKED') return { status: 'failed', error: 'منع أندرويد فتح واتساب من الخلفية' };
      return { status: 'failed', error: message || 'فشل فتح واتساب على الهاتف' };
    }
    if (command.status === 'expired') return { status: 'timeout', error: 'انتهت صلاحية الأمر قبل تنفيذه على الهاتف' };
    if (['cancelled', 'rejected'].includes(command.status)) return { status: 'failed', error: command.error || `أمر الهاتف ${command.status}` };
    if (['delivered', 'claimed', 'running', 'started'].includes(command.status)) return { status: 'dispatched', providerStatus: command.status };
    return { status: 'queued', providerStatus: command.status };
  }

  async dispatchOne({ recipient, message, accountId, approvedBy, liveConfirmedBy }) {
    const device = this.selectDevice(accountId);
    const command = await this.capabilities().dispatch({
      capability: 'device.send_whatsapp',
      params: { to: this.normalizePhone(recipient.phone), text: String(recipient.body ?? message.body ?? '').slice(0, 4000), mode: 'intent' },
      deviceId: device.id,
      employeeId: approvedBy || null,
      approvedBy: liveConfirmedBy || approvedBy || null
    });
    return { customerKey: recipient.customerKey, commandId: command.commandId, deviceId: device.id, deviceName: device.device_name, status: 'queued', providerStatus: 'queued' };
  }

  async sendBatch(options) {
    const result = await super.sendBatch(options);
    return { ...result, provider: 'whatsapp_device' };
  }
}

function createChannelAdapterRegistry({ channels, store, fcmSender, logs, fetchImpl, db, getCapabilities, getFcmCampaigns } = {}) {
  const adapters = new Map([
    ['firebase', new FirebaseAdapter({ store, fcmSender, logs, getFcmCampaigns })],
    ['whatsapp', new WhatsAppAdapter({ channels, logs, fetchImpl })],
    ['sms', new SmsAdapter({ channels, db, logs, getCapabilities })],
    ['whatsapp_device', new WhatsAppDeviceAdapter({ channels, db, logs, getCapabilities })]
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

module.exports = { createChannelAdapterRegistry, FirebaseAdapter, WhatsAppAdapter, SmsAdapter, WhatsAppDeviceAdapter, CHANNEL_CODES };
