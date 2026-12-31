'use strict';

const crypto = require('crypto');
const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');
const { aggregateFcmResult } = require('./fcm-result');

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  return value;
}
function fingerprint(value) { return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex'); }
function cleanText(value, field, max) {
  const text = String(value || '').trim();
  if (!text) throw badRequest(`${field} مطلوب`);
  if (text.length > max) throw badRequest(`${field} أطول من المسموح`);
  return text;
}
function idsOf(value) {
  if (!Array.isArray(value) || !value.length || value.length > 500) throw badRequest('الجمهور يجب أن يحتوي على 1 إلى 500 حساب');
  const ids = value.map(Number);
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw badRequest('معرفات العملاء غير صالحة');
  return [...new Set(ids)].sort((a, b) => a - b);
}
function binding(plan) {
  return fingerprint({ title: plan.title, body: plan.body, imageUrl: plan.imageUrl, deepLink: plan.deepLink, data: plan.data,
    audience: plan.audience, customerCount: plan.customerCount, tokenCount: plan.tokenCount });
}
// Never store raw provider payloads: they may contain credentials or device tokens.
function safeResult(result = {}, correlationId = null) {
  const aggregate = aggregateFcmResult(result);
  return {
    provider: typeof result.provider === 'string' ? result.provider : null,
    mode: aggregate.mode, dry_run: aggregate.dry_run,
    sendAttempted: aggregate.send_attempted,
    acceptedByProvider: aggregate.accepted_by_provider,
    delivered: false, delivery_status: 'unknown',
    provider_delivery_status: aggregate.delivery_status,
    delivered_at_present: aggregate.delivered_at_present,
    read_at_present: aggregate.read_at_present,
    delivery_count: aggregate.delivery_count,
    provider_attempt_status: aggregate.attempt_status,
    successes: aggregate.successes, failures: aggregate.failures,
    customers_total: aggregate.customers_total, succeeded_customers: aggregate.succeeded_customers,
    failed_customers: aggregate.failed_customers, blocked_customers: aggregate.blocked_customers,
    uncertain_customers: aggregate.uncertain_customers, partial: aggregate.partial,
    status: aggregate.status, uncertain: aggregate.uncertain,
    plan_id: result.plan_id ?? null, campaign_id: result.campaign_id ?? null,
    message_id: aggregate.message_id,
    delivery_id: aggregate.delivery_id,
    // نتيجة كل عميل كما أعادها Laravel؛ بلا توكنات أو أسرار.
    deliveries: Array.isArray(result.deliveries) ? result.deliveries.map((item) => ({
      customer_id: Number(item?.customer_id ?? item?.customerId) || null,
      status: item?.status || item?.delivery_status || null,
      delivery_status: item?.delivery_status || null,
      blockers: Array.isArray(item?.blockers) ? item.blockers : [],
      message_id: item?.message_id ?? null,
      accepted: item?.accepted === true
    })) : [],
    correlation_id: correlationId || result.correlation_id || result.correlationId || null,
    attempt_status: aggregate.attempt_status
  };
}

function createFcmCampaignsService({ db, store, purchaseSegments, logs, sender, scheduler } = {}) {
  async function preview({ title, body, imageUrl = null, deepLink = null, data = {}, customerIds = null, segment = 'custom', days = 60, minTotal = 0, productId = null, conditions = {}, limit = 500 } = {}) {
    const subject = cleanText(title, 'عنوان الإشعار', 120);
    const content = cleanText(body, 'نص الإشعار', 2000);
    if (imageUrl && String(imageUrl).length > 1000) throw badRequest('رابط الصورة طويل جدًا');
    if (deepLink && String(deepLink).length > 1000) throw badRequest('الرابط الداخلي طويل جدًا');
    if (!data || typeof data !== 'object' || Array.isArray(data) || JSON.stringify(data).length > 8000) throw badRequest('بيانات الإشعار غير صالحة أو كبيرة جدًا');
    let audience;
    let ids;
    if (customerIds !== null) {
      ids = idsOf(customerIds);
      segment = segment && segment !== 'custom' ? cleanText(segment, 'اسم الشريحة', 100) : 'explicit_accounts';
      const selected = purchaseSegments?.validateRules ? purchaseSegments.validateRules(conditions) : conditions;
      audience = { conditions: { ...selected, customerIds: ids }, source: 'Snapshot لحسابات محددة صراحة' };
    } else {
      await purchaseSegments.refresh({ limit: 5000 });
      audience = purchaseSegments.preview({ segment, days, minTotal, productId, conditions, limit: Math.min(500, Math.max(1, Number(limit) || 500)) });
      ids = idsOf(audience.items.map((item) => item.customerId).filter(Boolean));
    }
    const targets = await store.customerNotificationTargets(ids);
    const snapshot = { subject, content, imageUrl: imageUrl || null, deepLink: deepLink || null, data, audience: audience.conditions, customerIds: ids,
      targets: { tokenCount: Number(targets.token_count) || 0, eligibleCustomerCount: Number(targets.eligible_customer_count) || 0 } };
    return {
      previewId: fingerprint(snapshot), localOnly: true, sendAttempted: false, requiresApproval: true,
      content: { title: subject, body: content, imageUrl: imageUrl || null, deepLink: deepLink || null, data },
      audience: { segment, conditions: audience.conditions, customerCount: ids.length, eligibleCustomerCount: snapshot.targets.eligibleCustomerCount,
        tokenCount: snapshot.targets.tokenCount, tokenStatus: targets.token_status, registryEnabled: targets.registry_enabled, source: `${audience.source} + ${targets.source}` },
      customerIds: ids, staleIfInputsChange: true
    };
  }
  function get(id) {
    const row = db.get('SELECT * FROM notification_campaign_plans WHERE id = ?', [Number(id)]);
    if (!row) throw notFound('خطة إشعار FCM غير موجودة');
    return normalize(row);
  }
  async function plan(input = {}, employeeId = null) {
    // A client-provided preview is not an authority. Recompute its counts and inputs.
    const supplied = input.preview;
    const source = supplied ? { ...supplied.content, segment: supplied.audience?.segment,
      conditions: supplied.audience?.conditions, customerIds: supplied.customerIds } : input;
    const previewData = await preview(source);
    const creationKey = input.idempotencyKey == null ? null : cleanText(input.idempotencyKey, 'مفتاح إنشاء الخطة', 200);
    if (creationKey) {
      const existing = db.get('SELECT * FROM notification_campaign_plans WHERE creation_key=?', [creationKey]);
      if (existing) {
        if (existing.preview_id !== previewData.previewId) throw badRequest('مفتاح إنشاء الخطة مستخدم مع محتوى أو جمهور مختلف');
        return normalize(existing);
      }
    }
    const created = now();
    db.run(`INSERT INTO notification_campaign_plans
      (preview_id, title, body, image_url, deep_link, data_json, audience_json, customer_count, token_count, scheduled_at, status, approval_status, provider_mode, result_json, created_at, updated_at, creation_key)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [previewData.previewId, previewData.content.title, previewData.content.body,
      previewData.content.imageUrl, previewData.content.deepLink, JSON.stringify(previewData.content.data),
      JSON.stringify({ segment: previewData.audience.segment, conditions: previewData.audience.conditions, customerIds: previewData.customerIds }),
      previewData.audience.customerCount, previewData.audience.tokenCount, input.scheduledAt || null, 'awaiting_approval', 'pending', 'mock', '{}', created, created, creationKey]);
    const id = db.lastId();
    logs?.info('fcm_campaigns', 'إنشاء خطة إشعار FCM محلية', { planId: id, campaignId: id, previewId: previewData.previewId, employeeId: employeeId || null });
    return get(id);
  }
  function requireEmployee(employeeId) {
    if (!Number.isSafeInteger(Number(employeeId)) || Number(employeeId) <= 0) throw badRequest('هوية الموظف الموافق مطلوبة');
    return Number(employeeId);
  }
  function approve(id, employeeId) {
    const current = get(id);
    const employee = requireEmployee(employeeId);
    if (!['awaiting_approval', 'approved', 'simulated'].includes(current.status)) throw badRequest('الخطة ليست قابلة للموافقة');
    const at = now();
    const hash = binding(current);
    db.run("UPDATE notification_campaign_plans SET status='approved', approval_status='approved', approved_by=?, approved_at=?, approved_fingerprint=?, live_fingerprint=NULL, live_confirmed_by=NULL, live_confirmed_at=NULL, updated_at=? WHERE id=?", [employee, at, hash, at, current.id]);
    db.flush?.();
    logs?.info('fcm_approval', 'اعتماد محتوى وجمهور الخطة؛ ليس إذنًا للإرسال الحقيقي', { planId: current.id, campaignId: current.id, employeeId: employee, approvedAt: at, approvalFingerprint: hash });
    return get(id);
  }
  // إلغاء خطة معتمدة لم تُنفذ بعد: يزيلها من منع التكرار دون حذف سجلها أو
  // المساس بأي محاولة إرسال مسجلة. الخطط المنفذة/الجارية لا تُلغى هنا.
  function cancel(id, employeeId) {
    const current = get(id);
    const employee = requireEmployee(employeeId);
    const cancellable = ['awaiting_approval', 'approved', 'simulated'].includes(current.status);
    if (!cancellable) throw badRequest('الخطة ليست قابلة للإلغاء في حالتها الحالية');
    const attempt = db.get('SELECT id FROM notification_campaign_attempts WHERE plan_id=?', [current.id]);
    if (attempt) throw badRequest('الخطة لها محاولة إرسال مسجلة؛ لا تُلغى');
    const at = now();
    db.run("UPDATE notification_campaign_plans SET status='cancelled', approval_status='cancelled', live_fingerprint=NULL, live_confirmed_by=NULL, live_confirmed_at=NULL, updated_at=? WHERE id=?", [at, current.id]);
    db.flush?.();
    logs?.info('fcm_approval', 'إلغاء خطة إشعار FCM قبل التنفيذ', { planId: current.id, campaignId: current.id, previousStatus: current.status, employeeId: employee });
    return get(id);
  }
  function requireApproval(current) {
    if (current.approvalStatus !== 'approved' || !current.approvedBy || current.approvedFingerprint !== binding(current)) throw badRequest('موافقة الخطة غير موجودة أو تغير محتوى الحملة أو الجمهور؛ أعد الموافقة');
  }
  function confirmation(id) {
    const current = get(id);
    return { planId: current.id, campaignId: current.id, approvalFingerprint: binding(current), campaignName: `FCM #${current.id}`,
      title: current.title, body: current.body, customerCount: current.customerCount, tokenCount: current.tokenCount,
      segment: current.audience.segment, channel: 'FCM', customerIds: current.audience.customerIds, mode: 'live',
      warning: 'إرسال حقيقي إلى أجهزة العملاء؛ إنشاء الخطة أو معاينتها أو اعتمادها أو جدولتها لا يمنح إذن الإرسال. قبول Firebase لا يثبت الوصول أو القراءة.',
      approvedBy: current.approvedBy, approvedAt: current.approvedAt, liveConfirmedBy: current.liveConfirmedBy,
      liveConfirmedAt: current.liveConfirmedAt, liveEnabled: sender?.liveEnabled === true, status: current.status };
  }
  function confirmLive(id, { confirmLive = false, approvalFingerprint = null } = {}, employeeId) {
    const current = get(id);
    requireApproval(current);
    const employee = requireEmployee(employeeId);
    if (!['approved', 'simulated'].includes(current.status)) throw badRequest('الخطة ليست قابلة لتأكيد الإرسال');
    if (confirmLive !== true || approvalFingerprint !== binding(current)) throw badRequest('تأكيد صريح مستقل للإرسال الحقيقي والبصمة الحالية مطلوبان');
    const at = now();
    db.run('UPDATE notification_campaign_plans SET live_fingerprint=?, live_confirmed_by=?, live_confirmed_at=?, updated_at=? WHERE id=?', [approvalFingerprint, employee, at, at, current.id]);
    db.flush?.();
    logs?.info('fcm_approval', 'تأكيد مستقل للإرسال الحقيقي إلى أجهزة العملاء', { planId: current.id, campaignId: current.id,
      customerCount: current.customerCount, segment: current.audience.segment, channel: 'FCM', employeeId: employee, approvedAt: at, approvalFingerprint });
    return get(id);
  }
  function requireLiveApproval(current) {
    requireApproval(current);
    if (!current.liveConfirmedBy || !current.liveConfirmedAt || current.liveFingerprint !== binding(current)) throw badRequest('الإرسال الحقيقي يتطلب تأكيدًا صريحًا مستقلًا للجمهور والمحتوى الحاليين');
  }
  function simulate(id, { mode = 'dry_run' } = {}) {
    const current = get(id);
    requireApproval(current);
    if (!['mock', 'dry_run'].includes(mode)) throw badRequest('المحاكاة تدعم mock أو dry_run فقط');
    if (!['approved', 'simulated'].includes(current.status)) throw badRequest('لا يمكن محاكاة خطة سبق تنفيذها');
    // Deliberately no async transport in this path, even when the sender is live.
    const result = { provider: 'mock-fcm', mode, sendAttempted: false, acceptedByProvider: false, delivered: false,
      delivery_status: 'unknown', wouldTarget: current.tokenCount, successes: 0, failures: 0, note: 'محاكاة محلية دون اتصال بـ Firebase.' };
    db.run("UPDATE notification_campaign_plans SET status='simulated', provider_mode=?, result_json=?, updated_at=? WHERE id=?", [mode, JSON.stringify(result), now(), current.id]);
    return get(id);
  }
  async function preflight(id) {
    const current = get(id);
    const ids = idsOf(current.audience.customerIds);
    const result = await store.customerNotificationTargets(ids);
    const targets = Array.isArray(result.targets) ? result.targets : [];
    const checks = ids.map((customerId) => {
      const target = targets.find((item) => Number(item.customer_id) === customerId);
      return { customerId, tokenPresent: Number(target?.token_count) > 0, tokenStatus: result.token_status || 'unknown',
        tokenActiveVerified: target?.token_status === 'active' || result.token_status === 'active',
        optOut: typeof target?.opt_out === 'boolean' ? target.opt_out : 'unknown',
        eligible: target?.eligible === true };
    });
    return { planId: current.id, campaignId: current.id, customerIds: ids, customerCount: ids.length,
      onlyAccount7: ids.length === 1 && ids[0] === 7, checks,
      ready: checks.every((check) => check.eligible && check.tokenPresent && check.tokenActiveVerified && check.optOut === false),
      duplicatePlans: db.all("SELECT id, audience_json, status FROM notification_campaign_plans WHERE id<>? AND status IN ('approved','sending','uncertain') AND (live_fingerprint IS NOT NULL OR status IN ('sending','uncertain'))", [current.id])
        .filter((row) => JSON.parse(row.audience_json || '{}').customerIds?.some((customerId) => ids.includes(Number(customerId))))
        .map((row) => ({ planId: row.id, status: row.status })),
      sendAttempted: false, note: 'وجود Token مسجل لا يثبت أنه نشط. Opt-out غير مثبت يمنع Live.' };
  }
  async function send(id) {
    let current = get(id);
    const previous = db.get('SELECT * FROM notification_campaign_attempts WHERE plan_id=?', [current.id]);
    if (previous) {
      if (['sending', 'uncertain'].includes(previous.status)) {
        const error = badRequest('نتيجة الإرسال غير مؤكدة؛ يمنع التكرار التلقائي قبل التحقق');
        error.uncertain = true;
        throw error;
      }
      return { ...current, deduplicated: true };
    }
    // Legacy successful plans have no attempt row; never re-arm them during migration.
    if (!['approved', 'simulated'].includes(current.status)) throw badRequest('الخطة نُفذت سابقًا أو غير قابلة للإرسال');
    requireLiveApproval(current);
    if (sender?.liveEnabled !== true) throw badRequest('الإرسال الحقيقي غير مفعّل صراحة في إعدادات Desktop');
    const check = await preflight(id);
    if (!check.ready) throw badRequest('فحص الجمهور لم يثبت Token وغياب Opt-out لكل حساب؛ يمنع الإرسال الحقيقي');
    if (check.duplicatePlans.length) throw badRequest('توجد خطة أخرى نشطة لنفس الجمهور؛ راجع منع التكرار قبل الإرسال');
    // Recheck after the asynchronous preflight and persist before contacting the provider.
    current = get(id);
    requireLiveApproval(current);
    if (!['approved', 'simulated'].includes(current.status)) throw badRequest('الخطة تغيرت أثناء الفحص');
    const correlationId = crypto.randomUUID();
    const idempotencyKey = `fcm-plan:${current.id}:live`;
    db.transaction(() => {
      db.run("INSERT INTO notification_campaign_attempts (plan_id,idempotency_key,correlation_id,status,started_at) VALUES (?,?,?,'sending',?)", [current.id, idempotencyKey, correlationId, now()]);
      db.run("UPDATE notification_campaign_plans SET status='sending', provider_mode='live', updated_at=? WHERE id=?", [now(), current.id]);
    });
    db.flush?.();
    try {
      const response = await sender.send({ ...current, correlationId, idempotencyKey }, { dryRun: false });
      const result = safeResult(response, correlationId);
      result.plan_id = current.id;
      result.campaign_id = response?.campaign_id ?? current.id;
      const status = result.acceptedByProvider ? (result.failures ? 'partial' : 'accepted') : (result.failures ? 'failed' : 'uncertain');
      result.attempt_status = status;
      finish(current.id, status, result);
      if (status === 'uncertain') {
        const error = badRequest('لا توجد نتيجة Provider مؤكدة؛ يمنع إعادة الإرسال تلقائيًا');
        error.uncertain = true;
        // النتيجة سُجلت بالفعل في finish؛ لا تدهسها في معالج الخطأ.
        error.planPersisted = true;
        throw error;
      }
      return get(id);
    } catch (error) {
      if (error.planPersisted === true) throw error;
      const status = error.dryRun === true ? 'dry_run' : (error.uncertain === false ? 'failed' : 'uncertain');
      finish(current.id, status, { ...safeResult(error.fcmResult || {}, correlationId), plan_id: current.id, campaign_id: current.id, attempt_status: status, errorCode: error.code || 'FCM_RESULT_UNKNOWN' });
      error.uncertain = status === 'uncertain';
      throw error;
    }
  }
  function finish(id, status, result) {
    const at = now();
    db.transaction(() => {
      db.run('UPDATE notification_campaign_attempts SET status=?, result_json=?, finished_at=? WHERE plan_id=?', [status, JSON.stringify(result), at, id]);
      db.run('UPDATE notification_campaign_plans SET status=?, result_json=?, updated_at=? WHERE id=?', [status, JSON.stringify(result), at, id]);
    });
    db.flush?.();
    logs?.info('fcm_campaigns', 'نتيجة محاولة FCM؛ الوصول والقراءة غير مثبتين', { planId: id, campaignId: result.campaign_id,
      correlationId: result.correlation_id, messageId: result.message_id, deliveryId: result.delivery_id, status,
      provider: result.provider, successes: result.successes, failures: result.failures });
  }
  function schedule(id, { runAt = null, timezone = 'UTC', mode = 'dry_run' } = {}, employeeId = null) {
    if (!scheduler) throw badRequest('Scheduler غير متاح');
    const current = get(id);
    requireApproval(current);
    if (!['mock', 'dry_run', 'live'].includes(mode)) throw badRequest('وضع الجدولة غير صالح');
    if (!['approved', 'simulated'].includes(current.status)) throw badRequest('الخطة غير قابلة للجدولة أو سبق تنفيذها');
    if (mode === 'live') {
      requireLiveApproval(current);
      if (sender?.liveEnabled !== true) throw badRequest('Live غير مفعّل صراحة في إعدادات Desktop');
    }
    const scheduledAt = runAt || current.scheduledAt;
    if (!scheduledAt) throw badRequest('موعد جدولة FCM مطلوب');
    const jobType = mode === 'live' ? 'notifications.fcm.send' : 'notifications.fcm.simulate';
    // Do not reclassify or re-arm any old task. The plan guard protects legacy send jobs.
    const existingRow = db.get("SELECT id FROM scheduler_tasks WHERE json_extract(payload,'$.planId')=? AND status<>'cancelled' ORDER BY id LIMIT 1", [current.id]);
    if (existingRow) {
      const existing = scheduler.get(existingRow.id);
      if (existing.jobType !== jobType || existing.payload.mode !== mode) throw badRequest('توجد مهمة لهذه الخطة بوضع مختلف؛ لا يتم تحويلها تلقائيًا');
      return { plan: current, task: existing, mode, deduplicated: true };
    }
    const label = mode === 'live' ? 'FCM Live Campaign' : mode === 'mock' ? 'FCM Mock' : 'FCM Dry Run';
    const task = scheduler.save({ name: `${label} #${current.id}`, taskType: 'campaign', jobType,
      payload: { planId: current.id, mode }, scheduleKind: 'once', runAt: scheduledAt, timezone, approvalRequired: false }, employeeId);
    logs?.info('fcm_campaigns', `جدولة ${label}`, { planId: current.id, taskId: task.id, mode, employeeId: employeeId || null });
    return { plan: current, task, mode };
  }
  function list(limit = 50) { return db.all('SELECT * FROM notification_campaign_plans ORDER BY id DESC LIMIT ?', [Math.min(100, Math.max(1, Number(limit) || 50))]).map(normalize); }
  function normalize(row) {
    return { id: row.id, previewId: row.preview_id, title: row.title, body: row.body, imageUrl: row.image_url || null, deepLink: row.deep_link || null,
      data: JSON.parse(row.data_json || '{}'), audience: JSON.parse(row.audience_json || '{}'), customerCount: row.customer_count, tokenCount: row.token_count,
      scheduledAt: row.scheduled_at || null, status: row.status, approvalStatus: row.approval_status, approvedBy: row.approved_by || null, approvedAt: row.approved_at || null,
      approvedFingerprint: row.approved_fingerprint || null, liveFingerprint: row.live_fingerprint || null,
      liveConfirmedBy: row.live_confirmed_by || null, liveConfirmedAt: row.live_confirmed_at || null,
      providerMode: row.provider_mode, result: JSON.parse(row.result_json || '{}'), createdAt: row.created_at, updatedAt: row.updated_at };
  }
  return { preview, plan, approve, cancel, confirmation, confirmLive, preflight, schedule, simulate, send, get, list };
}

module.exports = { createFcmCampaignsService };
