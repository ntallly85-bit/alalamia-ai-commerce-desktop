'use strict';

const crypto = require('crypto');
const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');

const SERVICE_TYPES = new Set(['quick', 'campaign', 'occasion', 'reminder']);
const MODES = new Set(['mock', 'dry_run', 'live']);

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  return value;
}

function fingerprint(value) {
  return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

function parseJson(value, fallback = {}) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function createMarketingTasksService({ db, execution, scheduler, audience, preflight, adapters, logs } = {}) {
  function taskFingerprint({ snapshotFingerprint, message, channel, accountId }) {
    return fingerprint({ snapshotFingerprint, message, channel, accountId: accountId ? Number(accountId) : null });
  }

  async function create(input = {}, employeeId = null) {
    const serviceType = String(input.serviceType || 'campaign');
    if (!SERVICE_TYPES.has(serviceType)) throw badRequest('نوع خدمة التسويق غير مدعوم');
    const mode = String(input.mode || 'dry_run');
    if (!MODES.has(mode)) throw badRequest('وضع التنفيذ غير مدعوم');
    let preflightData;
    let audienceData;
    if (input.preflightId) {
      preflightData = preflight.get(input.preflightId);
      audienceData = loadSnapshotAudience(preflightData.snapshotId);
      if (input.message && preflight.messageHash(input.message) !== preflightData.report?.message?.hash) throw badRequest('الرسالة لا تطابق تقرير ما قبل الإرسال');
    } else {
      audienceData = await audience.build(input.audience || {});
      preflightData = await preflight.build({
        audience: audienceData,
        channel: input.channel,
        accountId: input.accountId || null,
        message: input.message || {},
        productId: input.message?.productId || null,
        employeeId
      });
      if (preflightData.readiness.ready !== true) throw badRequest(`ما قبل الإرسال غير جاهز: ${preflightData.readiness.blockers.join('، ')}`);
    }
    const report = preflightData.report || preflightData;
    const blockers = report.readiness?.blockers || [];
    const dryRunChannelBlockers = new Set(['channel_not_configured', 'channel_preview_only']);
    const hardBlockers = mode === 'live' ? [...blockers] : blockers.filter((blocker) => !dryRunChannelBlockers.has(blocker));
    const dataStatusCounts = report.audience?.dataStatus || {};
    const nonVerifiedStatuses = Object.entries(dataStatusCounts)
      .filter(([status, count]) => status !== 'verified' && Number(count) > 0)
      .map(([status]) => status);
    if (!nonVerifiedStatuses.length && report.audience?.provenance?.data_status && report.audience.provenance.data_status !== 'verified') {
      nonVerifiedStatuses.push(report.audience.provenance.data_status);
    }
    for (const status of nonVerifiedStatuses) {
      const blocker = `audience_data_${status}`;
      if (!hardBlockers.includes(blocker)) hardBlockers.push(blocker);
    }
    if (hardBlockers.length) throw badRequest(`تقرير ما قبل الإرسال غير جاهز: ${hardBlockers.join('، ')}`);
    const channel = typeof report.channel === 'string' ? report.channel : report.channel?.code;
    const accountId = preflightData.accountId ?? report.channel?.accountId ?? null;
    const message = preflightData.message;
    const snapshotId = preflightData.snapshotId ?? report.audience?.snapshotId;
    const eligible = Array.isArray(preflightData.eligible) ? preflightData.eligible : Array.isArray(report.eligible) ? report.eligible : [];
    const adapterStatus = adapters.get(channel).status(accountId);
    if (mode === 'live' && adapterStatus.status !== 'ready') throw badRequest(`قناة ${channel} غير مهيأة للإرسال الحقيقي`);
    const at = now();
    const taskProvenance = input.provenance || report.audience?.provenance || preflightData.report?.audience?.provenance || {};
    db.run(`INSERT INTO marketing_tasks (execution_job_id, service_type, snapshot_id, preflight_id, channel, account_id, mode, message_json, status, approval_status, scheduled_at, result_json, reminder_id, event_id, provenance_json, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
      null, serviceType, Number(snapshotId), Number(preflightData.id), channel, accountId ? Number(accountId) : null, mode,
      JSON.stringify(message), 'awaiting_approval', 'pending', input.scheduledAt || null, '{}',
      input.reminderId ? Number(input.reminderId) : null, input.eventId ? Number(input.eventId) : null, JSON.stringify(taskProvenance), employeeId || null, at, at
    ]);
    const id = db.lastId();
    for (const recipient of eligible) {
      db.run('INSERT INTO marketing_recipients (task_id, customer_key, phone, name, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?)', [id, recipient.customerKey, recipient.phone || null, recipient.name || null, 'pending', at, at]);
    }
    audit(id, 'task.created', employeeId, { serviceType, channel, mode, snapshotId: Number(snapshotId), preflightId: Number(preflightData.id) });
    logs?.info('marketing_tasks', 'إنشاء مهمة تسويق مركزية', { taskId: id, serviceType, channel, mode, recipients: eligible.length });
    return get(id);
  }

  function get(id) {
    const row = db.get('SELECT * FROM marketing_tasks WHERE id=?', [Number(id)]);
    if (!row) throw notFound('مهمة التسويق غير موجودة');
    const recipients = db.all('SELECT * FROM marketing_recipients WHERE task_id=? ORDER BY id', [Number(id)]);
    return normalize(row, recipients);
  }

  function list(limit = 50) {
    return db.all('SELECT * FROM marketing_tasks ORDER BY id DESC LIMIT ?', [Math.min(200, Math.max(1, Number(limit) || 50))]).map((row) => normalize(row, []));
  }

  function approve(id, employeeId) {
    const task = get(id);
    if (!['awaiting_approval', 'approved'].includes(task.status)) throw badRequest('المهمة غير قابلة للموافقة');
    const at = now();
    db.run("UPDATE marketing_tasks SET status='approved', approval_status='approved', approved_by=?, approved_at=?, updated_at=? WHERE id=?", [Number(employeeId), at, at, task.id]);
    audit(task.id, 'task.approved', employeeId, { fingerprint: task.fingerprint });
    logs?.info('marketing_tasks', 'اعتماد مهمة تسويق؛ ليس إذنًا بالإرسال الحقيقي', { taskId: task.id, employeeId: Number(employeeId) });
    return get(task.id);
  }

  function confirmLive(id, { confirmLive = false, approvalFingerprint = null } = {}, employeeId) {
    const task = get(id);
    if (task.mode !== 'live') throw badRequest('التأكيد المستقل مطلوب فقط للإرسال الحقيقي');
    if (task.approvalStatus !== 'approved') throw badRequest('اعتمد المهمة أولًا');
    if (confirmLive !== true || approvalFingerprint !== task.fingerprint) throw badRequest('تأكيد صريح مستقل وبصمة حالية مطلوبان');
    const at = now();
    db.run('UPDATE marketing_tasks SET live_confirmed_by=?, live_confirmed_at=?, updated_at=? WHERE id=?', [Number(employeeId), at, at, task.id]);
    audit(task.id, 'task.live_confirmed', employeeId, { fingerprint: task.fingerprint });
    return get(task.id);
  }

  function schedule(id, { runAt = null, timezone = 'UTC', mode = null } = {}, employeeId) {
    const task = get(id);
    if (!scheduler) throw badRequest('Scheduler غير متاح');
    if (!['approved', 'scheduled'].includes(task.status)) throw badRequest('اعتمد المهمة قبل الجدولة');
    const selectedMode = mode || task.mode;
    if (!MODES.has(selectedMode)) throw badRequest('وضع الجدولة غير صالح');
    if (selectedMode === 'live' && task.mode !== 'live') throw badRequest('لا يمكن ترقية مهمة اختبار إلى Live أثناء الجدولة');
    if (selectedMode === 'live' && (!task.liveConfirmedBy || task.approvalStatus !== 'approved')) throw badRequest('الإرسال الحقيقي يتطلب تأكيدًا مستقلًا');
    if (!runAt) throw badRequest('موعد الجدولة مطلوب');
    const existing = db.get("SELECT id FROM scheduler_tasks WHERE json_extract(payload,'$.taskId')=? AND status<>'cancelled' ORDER BY id LIMIT 1", [task.id]);
    if (existing) return { task: get(task.id), schedulerTask: scheduler.get(existing.id), deduplicated: true };
    const schedulerTask = scheduler.save({
      name: `Marketing ${selectedMode} #${task.id}`,
      taskType: task.serviceType,
      jobType: 'marketing.send',
      payload: { taskId: task.id, mode: selectedMode },
      scheduleKind: 'once',
      runAt,
      timezone,
      approvalRequired: false
    }, employeeId);
    db.run("UPDATE marketing_tasks SET status='scheduled', scheduled_at=?, updated_at=? WHERE id=?", [runAt, now(), task.id]);
    audit(task.id, 'task.scheduled', employeeId, { runAt, timezone, mode: selectedMode, schedulerTaskId: schedulerTask.id });
    return { task: get(task.id), schedulerTask, mode: selectedMode };
  }

  function enqueue(id, employeeId) {
    const task = get(id);
    if (task.status === 'cancelled') throw badRequest('المهمة ملغاة');
    if (task.approvalStatus !== 'approved') throw badRequest('اعتمد المهمة قبل التنفيذ');
    if (task.mode === 'live' && !task.liveConfirmedBy) throw badRequest('الإرسال الحقيقي يتطلب تأكيدًا مستقلًا');
    const job = execution.enqueue('marketing.send', { taskId: task.id, mode: task.mode }, { idempotencyKey: `marketing:task:${task.id}` });
    db.run("UPDATE marketing_tasks SET execution_job_id=?, status='queued', updated_at=? WHERE id=?", [job.id, now(), task.id]);
    audit(task.id, 'task.queued', employeeId, { jobId: job.id, mode: task.mode });
    return { task: get(task.id), job };
  }

  async function execute(taskId) {
    const task = get(taskId);
    if (task.status === 'cancelled') return { status: 'cancelled', sendAttempted: false };
    if (task.approvalStatus !== 'approved') throw Object.assign(badRequest('المهمة غير معتمدة'), { retryable: false, sendAttempted: false });
    if (task.mode === 'live' && !task.liveConfirmedBy) throw Object.assign(badRequest('الإرسال الحقيقي يتطلب تأكيدًا مستقلًا'), { retryable: false, sendAttempted: false });
    const adapter = adapters.get(task.channel);
    const adapterStatus = adapter.status(task.accountId);
    if (task.mode === 'live' && adapterStatus.status !== 'ready') throw Object.assign(badRequest(`القناة غير مهيأة: ${adapterStatus.errors.join('، ')}`), { retryable: false, sendAttempted: false });

    const snapshot = loadSnapshotAudience(task.snapshotId);
    const snapshotByKey = new Map((snapshot.items || []).map((item) => [item.customerKey, item]));
    const pending = task.recipients.filter((item) => item.status === 'pending').map((item) => ({
      ...item,
      phone: item.phone || snapshotByKey.get(item.customerKey)?.phone || null,
      name: item.name || snapshotByKey.get(item.customerKey)?.name || null
    }));
    if (task.mode !== 'live') {
      for (const recipient of pending) updateRecipient(task.id, recipient.customerKey, { status: 'dry_run', providerStatus: 'not_sent' });
      const result = { mode: task.mode, sendAttempted: false, provider: null, results: pending.map((item) => ({ customerKey: item.customerKey, status: 'dry_run' })) };
      finish(task.id, 'completed', result);
      return { status: 'succeeded', result };
    }
    if (pending.length === 0) {
      const previous = task.result || {};
      return { status: previous.status === 'partially_succeeded' ? 'partially_succeeded' : 'succeeded', result: { ...previous, deduplicated: true } };
    }
    let response;
    try {
      response = await adapter.sendBatch({
        recipients: pending,
        message: {
          ...task.message,
          approvedBy: task.approvedBy,
          approvedAt: task.approvedAt,
          liveConfirmedBy: task.liveConfirmedBy,
          liveConfirmedAt: task.liveConfirmedAt,
          correlationId: `marketing-task-${task.id}`,
          idempotencyKey: `marketing:task:${task.id}:live`
        },
        accountId: task.accountId,
        task
      });
    } catch (error) {
      const uncertain = error?.uncertain === true;
      for (const recipient of pending) updateRecipient(task.id, recipient.customerKey, { status: uncertain ? 'uncertain' : 'failed', error: String(error.message || error).slice(0, 500) });
      finish(task.id, uncertain ? 'uncertain' : 'failed', { mode: 'live', sendAttempted: true, error: String(error.message || error).slice(0, 500) });
      throw error;
    }
    const results = Array.isArray(response?.results) ? response.results : [];
    for (const result of results) {
      const status = result.status === 'sent' || result.status === 'accepted' ? 'sent' : result.status === 'queued' ? 'queued' : result.status === 'uncertain' ? 'uncertain' : 'failed';
      updateRecipient(task.id, result.customerKey, {
        status,
        providerMessageId: result.providerMessageId || null,
        providerStatus: result.providerStatus || null,
        error: result.error || null,
        providerResponse: result.commandId ? JSON.stringify({ commandId: result.commandId, deviceId: result.deviceId || null, deviceName: result.deviceName || null }) : undefined
      });
    }
    const queued = results.filter((item) => item.status === 'queued').length;
    const uncertain = results.some((item) => item.status === 'uncertain');
    const sent = results.filter((item) => item.status === 'sent' || item.status === 'accepted').length;
    const status = queued > 0 ? 'running' : uncertain ? 'uncertain' : sent === pending.length ? 'completed' : sent > 0 ? 'partially_succeeded' : 'failed';
    const result = { mode: 'live', sendAttempted: true, provider: response?.provider || null, providerMessageId: response?.providerMessageId || null, providerStatus: response?.providerStatus || 'unknown', delivered: false, sent, queued, failed: pending.length - sent - queued, uncertain: results.filter((item) => item.status === 'uncertain').length, results };
    finish(task.id, status, result);
    if (status === 'running') enqueueSmsReconcile(task.id);
    if (uncertain) return { status: 'uncertain', uncertain: true, result };
    if (queued > 0) return { status: 'succeeded', result };
    return { status: status === 'completed' ? 'succeeded' : status === 'partially_succeeded' ? 'partially_succeeded' : 'failed', result };
  }

  function cancel(id, employeeId) {
    const task = get(id);
    const adapter = adapters.get(task.channel);
    if (typeof adapter.cancelTask === 'function') adapter.cancelTask(task.id);
    if (['completed', 'cancelled'].includes(task.status)) throw badRequest('المهمة منتهية أو ملغاة');
    if (task.execution_job_id) {
      try { execution.cancel(task.execution_job_id); } catch { /* terminal job */ }
    }
    const scheduled = db.get("SELECT id FROM scheduler_tasks WHERE json_extract(payload,'$.taskId')=? AND status NOT IN ('cancelled','completed') ORDER BY id LIMIT 1", [task.id]);
    if (scheduled) {
      try { scheduler.cancel(scheduled.id); } catch { /* already terminal */ }
    }
    db.run("UPDATE marketing_tasks SET status='cancelled', updated_at=? WHERE id=?", [now(), task.id]);
    audit(task.id, 'task.cancelled', employeeId, {});
    return get(task.id);
  }

  function retry(id, employeeId) {
    const task = get(id);
    if (task.status !== 'failed') throw badRequest('إعادة المحاولة مسموحة للمهام الفاشلة فقط');
    db.run("UPDATE marketing_recipients SET status='pending', error=NULL, provider_response=NULL, updated_at=? WHERE task_id=? AND status='failed'", [now(), task.id]);
    const job = execution.enqueue('marketing.send', { taskId: task.id, mode: task.mode }, { idempotencyKey: `marketing:task:${task.id}:retry:${Date.now()}` });
    db.run("UPDATE marketing_tasks SET status='queued', execution_job_id=?, updated_at=? WHERE id=?", [job.id, now(), task.id]);
    audit(task.id, 'task.retried', employeeId, { jobId: job.id });
    return { task: get(task.id), job };
  }

  function finish(id, status, result) {
    db.run('UPDATE marketing_tasks SET status=?, result_json=?, updated_at=? WHERE id=?', [status, JSON.stringify(result), now(), id]);
    audit(id, 'task.executed', null, { status, sendAttempted: result.sendAttempted === true, sent: result.sent ?? 0 });
    logs?.info('marketing_tasks', 'نتيجة تنفيذ مهمة تسويق', { taskId: id, status, sendAttempted: result.sendAttempted === true, provider: result.provider || null });
  }

  function updateRecipient(taskId, customerKey, patch) {
    const current = db.get('SELECT * FROM marketing_recipients WHERE task_id=? AND customer_key=?', [taskId, customerKey]);
    if (!current) return;
    db.run('UPDATE marketing_recipients SET status=?, provider_message_id=?, provider_status=?, error=?, provider_response=?, attempts=attempts+1, sent_at=?, delivered_at=NULL, read_at=NULL, updated_at=? WHERE id=?', [
      patch.status ?? current.status,
      patch.providerMessageId ?? current.provider_message_id,
      patch.providerStatus ?? current.provider_status,
      patch.error ?? current.error,
      patch.providerResponse ?? current.provider_response,
      patch.status === 'sent' ? now() : current.sent_at,
      now(),
      current.id
    ]);
  }

  function enqueueSmsReconcile(taskId, delayMs = 45000) {
    if (!execution) return null;
    const runAt = new Date(Date.now() + delayMs).toISOString();
    return execution.enqueue('marketing.sms.reconcile', { taskId: Number(taskId) }, {
      runAt,
      idempotencyKey: `marketing:sms:reconcile:${Number(taskId)}:${Math.floor(Date.now() / delayMs)}`
    });
  }

  async function reconcileSms(taskId) {
    const task = get(taskId);
    if (task.status === 'cancelled') return { status: 'cancelled' };
    if (task.status !== 'running') return { status: 'not_running', taskStatus: task.status };
    const adapter = adapters.get(task.channel);
    if (typeof adapter.reconcile !== 'function') return { status: 'unsupported' };
    const results = await adapter.reconcile(task);
    for (const result of results) {
      updateRecipient(task.id, result.customerKey, {
        status: result.status === 'sent' ? 'sent' : result.status === 'queued' ? 'queued' : result.status === 'uncertain' ? 'uncertain' : 'failed',
        providerMessageId: result.providerMessageId || null,
        providerStatus: result.providerStatus || null,
        error: result.error || null,
        providerResponse: result.commandId ? JSON.stringify({ commandId: result.commandId, deviceId: result.deviceId || null }) : undefined
      });
    }
    const recipients = db.all('SELECT * FROM marketing_recipients WHERE task_id=?', [task.id]);
    const sent = recipients.filter((item) => item.status === 'sent').length;
    const queued = recipients.filter((item) => item.status === 'queued').length;
    const uncertain = recipients.filter((item) => item.status === 'uncertain').length;
    const failed = recipients.filter((item) => item.status === 'failed').length;
    const result = { mode: 'live', sendAttempted: true, provider: 'android_sms', sent, queued, failed, uncertain, delivered: false, reconciledAt: now(), results };
    if (queued > 0) {
      db.run('UPDATE marketing_tasks SET result_json=?, updated_at=? WHERE id=?', [JSON.stringify(result), now(), task.id]);
      enqueueSmsReconcile(task.id);
      return { status: 'running', result };
    }
    const status = uncertain > 0 ? 'uncertain' : sent === recipients.length ? 'completed' : sent > 0 ? 'partially_succeeded' : 'failed';
    finish(task.id, status, result);
    return { status: status === 'completed' ? 'succeeded' : status === 'partially_succeeded' ? 'partially_succeeded' : status };
  }

  function loadSnapshotAudience(snapshotId) {
    const row = db.get('SELECT * FROM audience_snapshots WHERE id=?', [Number(snapshotId)]);
    if (!row) throw notFound('نسخة الجمهور غير موجودة');
    const members = db.all('SELECT * FROM audience_snapshot_members WHERE snapshot_id=? ORDER BY id', [Number(snapshotId)]);
    return {
      fingerprint: row.fingerprint,
      mode: row.mode,
      label: row.label,
      source: row.source,
      definition: parseJson(row.definition_json),
      summary: parseJson(row.summary_json),
      items: members.map((member) => ({
        customerKey: member.customer_key,
        customerId: member.customer_id == null ? null : Number(member.customer_id),
        contactId: member.contact_id == null ? null : Number(member.contact_id),
        externalType: member.external_type,
        externalId: member.external_id,
        name: member.name,
        phone: member.phone,
        email: member.email,
        isGuest: member.is_guest === 1,
        source: member.source,
        metrics: parseJson(member.metrics_json),
        channels: parseJson(member.channels_json),
        exclusions: parseJson(member.exclusions_json),
        optOut: parseJson(member.opt_out_json),
        provenance: parseJson(member.provenance_json)
      }))
    };
  }

  function normalize(row, recipients) {
    const message = parseJson(row.message_json);
    const result = parseJson(row.result_json);
    return {
      id: Number(row.id),
      executionJobId: row.execution_job_id == null ? null : Number(row.execution_job_id),
      serviceType: row.service_type,
      reminderId: row.reminder_id == null ? null : Number(row.reminder_id),
      eventId: row.event_id == null ? null : Number(row.event_id),
      provenance: parseJson(row.provenance_json),
      snapshotId: Number(row.snapshot_id),
      preflightId: Number(row.preflight_id),
      channel: row.channel,
      accountId: row.account_id == null ? null : Number(row.account_id),
      mode: row.mode,
      message,
      status: row.status,
      approvalStatus: row.approval_status,
      approvedBy: row.approved_by,
      approvedAt: row.approved_at,
      liveConfirmedBy: row.live_confirmed_by,
      liveConfirmedAt: row.live_confirmed_at,
      scheduledAt: row.scheduled_at,
      result,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      fingerprint: taskFingerprint({
        snapshotFingerprint: db.get('SELECT fingerprint FROM audience_snapshots WHERE id=?', [row.snapshot_id])?.fingerprint || '',
        message,
        channel: row.channel,
        accountId: row.account_id
      }),
      recipients: recipients.map((recipient) => ({
        customerKey: recipient.customer_key,
        phone: recipient.phone || null,
        name: recipient.name || null,
        status: recipient.status,
        providerMessageId: recipient.provider_message_id,
        providerStatus: recipient.provider_status,
        providerResponse: parseJson(recipient.provider_response, null),
        error: recipient.error,
        attempts: Number(recipient.attempts) || 0,
        sentAt: recipient.sent_at,
        deliveredAt: recipient.delivered_at,
        readAt: recipient.read_at
      }))
    };
  }

  function audit(taskId, action, employeeId, details) {
    db.run('INSERT INTO marketing_audit (task_id, action, employee_id, details_json, created_at) VALUES (?,?,?,?,?)', [
      taskId == null ? null : Number(taskId), action, employeeId == null ? null : Number(employeeId), JSON.stringify(details || {}), now()
    ]);
  }

  function auditList(taskId, limit = 100) {
    return db.all('SELECT * FROM marketing_audit WHERE task_id=? ORDER BY id DESC LIMIT ?', [Number(taskId), Math.min(200, Math.max(1, Number(limit) || 100))]).map((row) => ({ ...row, details: parseJson(row.details_json) }));
  }

  return { create, get, list, approve, confirmLive, schedule, enqueue, execute, reconcileSms, cancel, retry, auditList, SERVICE_TYPES, MODES };
}

module.exports = { createMarketingTasksService, SERVICE_TYPES, MODES };
