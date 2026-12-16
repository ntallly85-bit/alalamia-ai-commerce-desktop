'use strict';

const crypto = require('crypto');
const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');

function fingerprint(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function cleanText(value, field, max) {
  const text = String(value || '').trim();
  if (!text) throw badRequest(`${field} مطلوب`);
  if (text.length > max) throw badRequest(`${field} أطول من المسموح`);
  return text;
}

function createFcmCampaignsService({ db, store, purchaseSegments, logs, sender, scheduler } = {}) {
  async function preview({ title, body, imageUrl = null, deepLink = null, data = {}, segment = 'custom', days = 60, minTotal = 0, productId = null, conditions = {}, limit = 500 } = {}) {
    const subject = cleanText(title, 'عنوان الإشعار', 120);
    const content = cleanText(body, 'نص الإشعار', 2000);
    if (imageUrl && String(imageUrl).length > 1000) throw badRequest('رابط الصورة طويل جدًا');
    if (deepLink && String(deepLink).length > 1000) throw badRequest('الرابط الداخلي طويل جدًا');
    if (data && (typeof data !== 'object' || Array.isArray(data) || JSON.stringify(data).length > 8000)) throw badRequest('بيانات الإشعار غير صالحة أو كبيرة جدًا');

    await purchaseSegments.refresh({ limit: 5000 });
    const audience = purchaseSegments.preview({ segment, days, minTotal, productId, conditions, limit: Math.min(500, Math.max(1, Number(limit) || 500)) });
    const customerIds = audience.items.map((item) => item.customerId).filter(Boolean);
    const targets = await store.customerNotificationTargets(customerIds);
    const snapshot = { subject, content, imageUrl: imageUrl || null, deepLink: deepLink || null, data: data || {}, audience: audience.conditions, customerIds, targets: { tokenCount: targets.token_count, eligibleCustomerCount: targets.eligible_customer_count } };
    const previewId = fingerprint(snapshot);
    return {
      previewId, localOnly: true, sendAttempted: false, requiresApproval: true,
      content: { title: subject, body: content, imageUrl: imageUrl || null, deepLink: deepLink || null, data: data || {} },
      audience: { segment, conditions: audience.conditions, customerCount: customerIds.length, eligibleCustomerCount: targets.eligible_customer_count, tokenCount: targets.token_count, tokenStatus: targets.token_status, registryEnabled: targets.registry_enabled, source: `${audience.source} + ${targets.source}` },
      customerIds, staleIfInputsChange: true
    };
  }

  function get(id) {
    const row = db.get('SELECT * FROM notification_campaign_plans WHERE id = ?', [Number(id)]);
    if (!row) throw notFound('خطة إشعار FCM غير موجودة');
    return normalize(row);
  }

  async function plan(input = {}, employeeId = null) {
    const previewData = input.preview || await preview(input);
    if (previewData.localOnly !== true || previewData.sendAttempted === true) throw badRequest('المعاينة غير صالحة للإشعار المحلي');
    const created = now();
    db.run(`INSERT INTO notification_campaign_plans
      (preview_id, title, body, image_url, deep_link, data_json, audience_json, customer_count, token_count, scheduled_at, status, approval_status, provider_mode, result_json, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
      previewData.previewId, previewData.content.title, previewData.content.body, previewData.content.imageUrl, previewData.content.deepLink,
      JSON.stringify(previewData.content.data || {}), JSON.stringify({ segment: previewData.audience.segment, conditions: previewData.audience.conditions, customerIds: previewData.customerIds }),
      previewData.audience.customerCount, previewData.audience.tokenCount, input.scheduledAt || null, 'awaiting_approval', 'pending', 'mock', '{}', created, created
    ]);
    logs?.info('fcm_campaigns', 'إنشاء خطة إشعار FCM محلية', { planId: db.lastId(), previewId: previewData.previewId, employeeId: employeeId || null });
    return get(db.lastId());
  }

  function approve(id, employeeId) {
    const plan = get(id);
    if (plan.status !== 'awaiting_approval') throw badRequest('الخطة ليست بانتظار الموافقة');
    const at = now();
    db.run("UPDATE notification_campaign_plans SET status='approved', approval_status='approved', approved_by=?, approved_at=?, updated_at=? WHERE id=?", [Number(employeeId) || null, at, at, Number(id)]);
    return get(id);
  }

  function simulate(id) {
    const plan = get(id);
    if (plan.approvalStatus !== 'approved') throw badRequest('المحاكاة تتطلب موافقة الخطة أولًا');
    const result = sender
      ? sender.send(plan, { dryRun: true })
      : { provider: 'mock-fcm', mode: 'dry_run', sendAttempted: false, acceptedByProvider: false, delivered: false, wouldTarget: plan.tokenCount, successes: 0, failures: 0, note: 'محاكاة محلية؛ لم يتم الاتصال بـ Firebase ولم تُرسل رسالة.' };
    const at = now();
    db.run("UPDATE notification_campaign_plans SET status='simulated', result_json=?, updated_at=? WHERE id=?", [JSON.stringify(result), at, Number(id)]);
    return get(id);
  }

  async function send(id) {
    const plan = get(id);
    if (plan.approvalStatus !== 'approved') throw badRequest('الإرسال الحقيقي يتطلب موافقة الخطة أولًا');
    if (!sender?.liveEnabled) throw badRequest('الإرسال الحقيقي غير مفعّل في إعدادات Desktop');
    const result = await sender.send(plan, { dryRun: false });
    const at = now();
    db.run("UPDATE notification_campaign_plans SET status='sent', result_json=?, updated_at=? WHERE id=?", [JSON.stringify(result), at, Number(id)]);
    logs?.info('fcm_campaigns', 'إرسال FCM حقيقي عبر الجسر', { planId: plan.id, provider: result.provider, successes: result.successes, failures: result.failures });
    return get(id);
  }

  function schedule(id, { runAt = null, timezone = 'UTC' } = {}, employeeId = null) {
    if (!scheduler) throw badRequest('Scheduler غير متاح');
    const plan = get(id);
    if (plan.approvalStatus !== 'approved') throw badRequest('جدولة FCM تتطلب موافقة الخطة أولًا');
    const scheduledAt = runAt || plan.scheduledAt;
    if (!scheduledAt) throw badRequest('موعد جدولة FCM مطلوب');
    const existing = scheduler.list(200).find((task) => task.jobType === 'notifications.fcm.send' && Number(task.payload?.planId) === plan.id && task.status !== 'cancelled');
    if (existing) return { plan, task: existing, mode: 'dry_run', deduplicated: true };
    const task = scheduler.save({
      name: `FCM Dry Run #${plan.id}`,
      taskType: 'campaign',
      jobType: 'notifications.fcm.send',
      payload: { planId: plan.id },
      scheduleKind: 'once',
      runAt: scheduledAt,
      timezone,
      approvalRequired: false
    }, employeeId);
    logs?.info('fcm_campaigns', 'جدولة FCM Dry Run', { planId: plan.id, taskId: task.id, employeeId: employeeId || null });
    return { plan, task, mode: 'dry_run' };
  }

  function list(limit = 50) { return db.all('SELECT * FROM notification_campaign_plans ORDER BY id DESC LIMIT ?', [Math.min(100, Math.max(1, Number(limit) || 50))]).map(normalize); }

  function normalize(row) {
    return { id: row.id, previewId: row.preview_id, title: row.title, body: row.body, imageUrl: row.image_url || null, deepLink: row.deep_link || null,
      data: JSON.parse(row.data_json || '{}'), audience: JSON.parse(row.audience_json || '{}'), customerCount: row.customer_count, tokenCount: row.token_count,
      scheduledAt: row.scheduled_at || null, status: row.status, approvalStatus: row.approval_status, approvedBy: row.approved_by || null, approvedAt: row.approved_at || null,
      providerMode: row.provider_mode, result: JSON.parse(row.result_json || '{}'), createdAt: row.created_at, updatedAt: row.updated_at };
  }

  return { preview, plan, approve, schedule, simulate, send, get, list };
}

module.exports = { createFcmCampaignsService };
