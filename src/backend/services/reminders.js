'use strict';

const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');
const { fingerprint } = require('./audience');
const { provenance, dataStatus, countStatuses, aggregateStatus } = require('./provenance');

const TYPES = Object.freeze({
  product_repurchase: { label: 'إعادة شراء منتج', customerFacing: true },
  abandoned_cart: { label: 'سلة متروكة', customerFacing: true },
  back_in_stock: { label: 'عودة المخزون', customerFacing: true },
  new_product: { label: 'منتج جديد', customerFacing: true },
  related_product: { label: 'منتج مرتبط بمشترى سابق', customerFacing: true },
  low_stock_alert: { label: 'تنبيه مخزون منخفض', customerFacing: false },
  out_of_stock_alert: { label: 'تنبيه نفاد المخزون', customerFacing: false },
  late_order: { label: 'تأخر طلب', customerFacing: false },
  order_followup: { label: 'متابعة طلب', customerFacing: false },
  offer_expiry: { label: 'انتهاء عرض', customerFacing: true },
  sync_failure: { label: 'فشل مزامنة المتجر', customerFacing: false }
});

const CHANNELS = new Set(['firebase', 'whatsapp', 'sms']);

function parseJson(value, fallback = {}) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function normalize(row) {
  return {
    id: Number(row.id),
    name: row.name,
    type: row.type,
    typeLabel: TYPES[row.type]?.label || row.type,
    status: row.status,
    country: row.country || null,
    channel: row.channel,
    accountId: row.account_id == null ? null : Number(row.account_id),
    params: parseJson(row.params_json),
    message: parseJson(row.message_json),
    schedule: parseJson(row.schedule_json),
    sourcePolicy: parseJson(row.source_policy_json),
    lastRunAt: row.last_run_at || null,
    nextRunAt: row.next_run_at || null,
    createdBy: row.created_by || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function createReminderService({ db, store, audience, preflight, marketingTasks, scheduler, logs } = {}) {
  function list(limit = 100) {
    return db.all('SELECT * FROM reminder_definitions ORDER BY id DESC LIMIT ?', [Math.min(300, Math.max(1, Number(limit) || 100))]).map(normalize);
  }

  function get(id) {
    const row = db.get('SELECT * FROM reminder_definitions WHERE id=?', [Number(id)]);
    if (!row) throw notFound('التذكير غير موجود');
    return normalize(row);
  }

  function save(input = {}, employeeId = null) {
    const id = input.id ? Number(input.id) : null;
    const type = String(input.type || '');
    if (!TYPES[type]) throw badRequest('نوع التذكير غير مدعوم');
    if (TYPES[type].customerFacing === false && input.channel) throw badRequest('تنبيهات المسؤول لا تُرسل كرسائل عملاء');
    const name = String(input.name || '').trim();
    if (!name) throw badRequest('اسم التذكير مطلوب');
    const channel = String(input.channel || '');
    if (!CHANNELS.has(channel)) throw badRequest('قناة التذكير غير مدعومة');
    const message = input.message && typeof input.message === 'object' ? input.message : {};
    if (!String(message.body || '').trim()) throw badRequest('نص رسالة التذكير مطلوب');
    const params = input.params && typeof input.params === 'object' ? input.params : {};
    if (type === 'product_repurchase' && !(Number(params.productId) > 0)) throw badRequest('تذكير إعادة الشراء يتطلب معرّف منتج فعليًا');
    if (type === 'product_repurchase') {
      const days = Number(params.daysSincePurchase ?? 30);
      if (!Number.isFinite(days) || days < 0 || days > 3650) throw badRequest('فترة إعادة الشراء غير صالحة');
      params.daysSincePurchase = days;
    }
    if (type === 'abandoned_cart') {
      const hours = Number(params.minHours ?? 4);
      if (!Number.isFinite(hours) || hours < 1 || hours > 720) throw badRequest('مدة السلة المتروكة غير صالحة');
      params.minHours = hours;
    }
    const at = now();
    const values = [name, type, input.status || 'draft', input.country || null, channel, input.accountId ? Number(input.accountId) : null,
      JSON.stringify(params), JSON.stringify(message), JSON.stringify(input.schedule || {}), JSON.stringify(input.sourcePolicy || {}), employeeId || null, at, at];
    if (id) {
      get(id);
      db.run(`UPDATE reminder_definitions SET name=?, type=?, status=?, country=?, channel=?, account_id=?, params_json=?, message_json=?, schedule_json=?, source_policy_json=?, created_by=COALESCE(created_by, ?), updated_at=? WHERE id=?`,
        [...values.slice(0, 11), at, id]);
      return get(id);
    }
    db.run(`INSERT INTO reminder_definitions (name, type, status, country, channel, account_id, params_json, message_json, schedule_json, source_policy_json, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, values);
    const created = get(db.lastId());
    logs?.info('reminders', 'إنشاء تعريف تذكير', { reminderId: created.id, type, channel });
    return created;
  }

  function remove(id) {
    get(id);
    db.run('DELETE FROM reminder_candidates WHERE reminder_id=?', [Number(id)]);
    db.run('DELETE FROM reminder_definitions WHERE id=?', [Number(id)]);
    return { deleted: true };
  }

  async function preview({ type, productId = null, daysSincePurchase = null, minHours = null, limit = 200 } = {}) {
    if (!TYPES[type]) throw badRequest('نوع التذكير غير مدعوم');
    if (!store?.reminderCandidates) throw badRequest('مصدر بيانات التذكيرات غير متاح');
    const data = await store.reminderCandidates({ type, product_id: productId || undefined, days_since_purchase: daysSincePurchase ?? undefined, min_hours: minHours ?? undefined, limit });
    const candidates = Array.isArray(data.candidates) ? data.candidates : [];
    return {
      type,
      dataStatus: dataStatus(data.data_status, data.data_status === 'unavailable' ? 'unavailable' : 'unverified'),
      reason: data.reason || null,
      source: data.source || 'Laravel',
      generatedAt: data.generated_at || now(),
      summary: data.summary || { total: candidates.length, eligible: candidates.filter((item) => item.eligible === true).length, excluded: candidates.filter((item) => item.eligible !== true).length },
      candidates: candidates.slice(0, Math.min(1000, Math.max(1, Number(limit) || 200))).map((item) => ({
        customerKey: item.customer_key,
        customerId: item.customer_id || null,
        name: item.name || null,
        phone: item.phone ? String(item.phone).replace(/.(?=.{4})/g, '•') : null,
        sourceRecordId: item.source_record_id,
        sourceReference: item.source_reference,
        dataStatus: item.data_status,
        eligible: item.eligible === true,
        exclusionReason: item.exclusion_reason || null,
        evidence: item.evidence || {},
        provenance: item.provenance || null
      })),
      sendAttempted: false
    };
  }

  async function evaluate(id, { limit = 1000 } = {}) {
    const reminder = get(id);
    if (!store?.reminderCandidates) throw badRequest('مصدر بيانات التذكيرات غير متاح');
    const at = now();
    const runStarted = at;
    let data;
    try {
      data = await store.reminderCandidates({
        type: reminder.type,
        product_id: reminder.params.productId || undefined,
        days_since_purchase: reminder.params.daysSincePurchase ?? undefined,
        min_hours: reminder.params.minHours ?? undefined,
        limit
      });
    } catch (error) {
      db.run('INSERT INTO reminder_runs (reminder_id, status, candidate_count, result_json, error, started_at, finished_at) VALUES (?,?,?,?,?,?,?)',
        [reminder.id, 'failed', 0, '{}', String(error.message || error).slice(0, 500), runStarted, now()]);
      throw error;
    }
    const status = dataStatus(data.data_status, data.data_status === 'unavailable' ? 'unavailable' : 'unverified');
    const candidates = Array.isArray(data.candidates) ? data.candidates : [];
    db.run('DELETE FROM reminder_candidates WHERE reminder_id=?', [reminder.id]);
    for (const candidate of candidates) {
      const candidateStatus = dataStatus(candidate.data_status, status);
      const sourceProvenance = provenance({
        sourceSystem: candidate.provenance?.source_system || data.source || 'Laravel',
        sourceRecordId: candidate.source_record_id || candidate.provenance?.source_record_id,
        sourceReference: candidate.source_reference || candidate.provenance?.source_reference,
        fetchedAt: candidate.provenance?.fetched_at || data.generated_at || at,
        verifiedAt: candidate.provenance?.verified_at || data.generated_at || null,
        status: candidateStatus,
        note: candidate.exclusion_reason || data.reason || null
      });
      db.run(`INSERT INTO reminder_candidates (reminder_id, customer_key, customer_id, name, phone, source_record_id, source_reference, evidence_json, provenance_json, data_status, eligible, exclusion_reason, computed_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
        reminder.id, candidate.customer_key, candidate.customer_id || null, candidate.name || null, candidate.phone || null,
        candidate.source_record_id || null, candidate.source_reference || null, JSON.stringify({ ...(candidate.evidence || {}), channels: candidate.channels || null, opt_out: candidate.opt_out || null }),
        JSON.stringify(sourceProvenance), candidateStatus, candidate.eligible === true ? 1 : 0, candidate.exclusion_reason || null, at
      ]);
    }
    const summary = data.summary || {
      total: candidates.length,
      eligible: candidates.filter((item) => item.eligible === true).length,
      excluded: candidates.filter((item) => item.eligible !== true).length
    };
    const result = { dataStatus: status, reason: data.reason || null, source: data.source || 'Laravel', summary };
    db.run('INSERT INTO reminder_runs (reminder_id, status, candidate_count, result_json, started_at, finished_at) VALUES (?,?,?,?,?,?)',
      [reminder.id, status === 'unavailable' ? 'unavailable' : 'completed', candidates.length, JSON.stringify(result), runStarted, now()]);
    db.run('UPDATE reminder_definitions SET last_run_at=?, updated_at=? WHERE id=?', [at, at, reminder.id]);
    const run = db.get('SELECT * FROM reminder_runs WHERE reminder_id=? ORDER BY id DESC LIMIT 1', [reminder.id]);
    logs?.info('reminders', 'تقييم تذكير من مصدر حقيقي', { reminderId: reminder.id, status, total: candidates.length, eligible: summary.eligible });
    return { reminder: get(reminder.id), run: normalizeRun(run), candidates: candidateRows(reminder.id), summary, dataStatus: status, reason: data.reason || null };
  }

  function candidateRows(reminderId, limit = 1000) {
    return db.all('SELECT * FROM reminder_candidates WHERE reminder_id=? ORDER BY eligible DESC, id ASC LIMIT ?', [Number(reminderId), Math.min(5000, Math.max(1, Number(limit) || 1000))]).map((row) => ({
      id: Number(row.id),
      customerKey: row.customer_key,
      customerId: row.customer_id == null ? null : Number(row.customer_id),
      name: row.name,
      phone: row.phone,
      sourceRecordId: row.source_record_id,
      sourceReference: row.source_reference,
      evidence: parseJson(row.evidence_json),
      provenance: parseJson(row.provenance_json),
      dataStatus: row.data_status,
      eligible: row.eligible === 1,
      exclusionReason: row.exclusion_reason,
      computedAt: row.computed_at
    }));
  }

  function normalizeRun(row) {
    if (!row) return null;
    return {
      id: Number(row.id),
      status: row.status,
      candidateCount: Number(row.candidate_count) || 0,
      taskId: row.task_id == null ? null : Number(row.task_id),
      result: parseJson(row.result_json),
      error: row.error || null,
      startedAt: row.started_at,
      finishedAt: row.finished_at || null
    };
  }

  function runs(id, limit = 50) {
    get(id);
    return db.all('SELECT * FROM reminder_runs WHERE reminder_id=? ORDER BY id DESC LIMIT ?', [Number(id), Math.min(200, Math.max(1, Number(limit) || 50))]).map(normalizeRun);
  }

  function audienceFromCandidates(reminder, rows, sourceStatus = null) {
    const at = now();
    const items = rows.filter((row) => row.eligible).map((row) => {
      const isGuest = row.customerKey.startsWith('guest:');
      return {
        customerKey: row.customerKey,
        customerId: row.customerId,
        contactId: null,
        externalType: isGuest ? 'guest' : 'user',
        externalId: isGuest ? null : row.customerId,
        name: row.name,
        phone: row.phone,
        email: null,
        isGuest,
        source: `reminder:${reminder.type}`,
        identitySources: ['reminder_candidate'],
        metrics: row.evidence || {},
        channels: row.evidence?.channels || { firebase: false, whatsapp: Boolean(row.phone), sms: Boolean(row.phone) },
        exclusions: {},
        optOut: row.evidence?.opt_out || { status: 'unknown', source: null, changed_at: null },
        provenance: row.provenance
          ? provenance({
            sourceSystem: row.provenance.source_system,
            sourceRecordId: row.provenance.source_record_id || row.sourceRecordId,
            sourceReference: row.provenance.source_reference || row.sourceReference,
            fetchedAt: row.provenance.fetched_at,
            verifiedAt: row.provenance.verified_at,
            status: row.provenance.data_status,
            note: row.provenance.note
          })
          : provenance({
            sourceSystem: 'Laravel',
            sourceRecordId: row.sourceRecordId,
            sourceReference: row.sourceReference,
            fetchedAt: at,
            verifiedAt: null,
            status: row.dataStatus || 'unverified'
          })
      };
    });
    const eligible = rows.filter((row) => row.eligible);
    const statusCounts = countStatuses(items);
    const aggregate = sourceStatus && sourceStatus !== 'verified' ? sourceStatus : aggregateStatus(statusCounts);
    const verified = aggregate === 'verified';
    return {
      fingerprint: fingerprint({
        reminderId: reminder.id,
        type: reminder.type,
        candidates: eligible
          .map((row) => ({ key: row.customerKey, record: row.sourceRecordId, phone: row.phone, evidence: row.evidence, provenance: row.provenance }))
          .sort((a, b) => String(a.key).localeCompare(String(b.key)) || String(a.record).localeCompare(String(b.record)))
      }),
      mode: 'reminder',
      label: `${reminder.name} (${TYPES[reminder.type]?.label || reminder.type})`,
      source: 'Laravel reminder query',
      generatedAt: at,
      items,
      summary: {
        total: items.length,
        registered: items.filter((item) => !item.isGuest).length,
        guests: items.filter((item) => item.isGuest).length,
        duplicates: 0,
        invalidPhones: items.filter((item) => !item.phone).length,
        perChannel: { firebase: 0, whatsapp: items.filter((item) => item.phone).length, sms: items.filter((item) => item.phone).length },
        excluded: rows.filter((row) => !row.eligible).reduce((acc, row) => { const key = row.exclusionReason || 'excluded'; acc[key] = (acc[key] || 0) + 1; return acc; }, {}),
        dataStatus: statusCounts
      },
      filters: { reminderType: reminder.type },
      definition: { mode: 'reminder', reminderId: reminder.id, type: reminder.type, params: reminder.params },
      sendAttempted: false,
      localOnly: true,
      provenance: provenance({
        sourceSystem: 'Laravel',
        sourceReference: 'crm.reminders.query',
        fetchedAt: at,
        verifiedAt: verified ? at : null,
        status: aggregate,
        note: verified ? null : 'reminder_candidates_contain_non_verified_rows'
      })
    };
  }

  async function prepareTask(id, { mode = 'dry_run', employeeId = null } = {}, options = {}) {
    const reminder = get(id);
    if (TYPES[reminder.type].customerFacing === false) throw badRequest('تنبيهات المسؤول لا تُنشئ مهمة رسائل عملاء');
    const evaluation = await evaluate(reminder.id, { limit: options.limit || 1000 });
    const eligible = evaluation.candidates.filter((row) => row.eligible);
    if (!eligible.length) throw badRequest('لا يوجد مستلمون مؤهلون من مصدر البيانات الحقيقي');
    if (evaluation.dataStatus !== 'verified') throw badRequest(`مصدر التذكيرات غير مؤكد (${evaluation.dataStatus})؛ لا يمكن تجهيز مهمة`);
    if (eligible.some((row) => row.dataStatus !== 'verified')) throw badRequest('بعض المرشحين غير متحققين؛ لا يمكن تجهيز مهمة');
    const audienceData = audienceFromCandidates(reminder, evaluation.candidates, evaluation.dataStatus);
    const preflightData = await preflight.build({ audience: audienceData, channel: reminder.channel, accountId: reminder.accountId, message: reminder.message, employeeId });
    if (preflightData.readiness?.ready !== true) throw badRequest(`ما قبل الإرسال غير جاهز: ${preflightData.readiness.blockers.join('، ')}`);
    const task = await marketingTasks.create({ preflightId: preflightData.id, serviceType: 'reminder', mode, reminderId: reminder.id, eventId: options.eventId || null }, employeeId);
    const latestRun = db.get('SELECT id FROM reminder_runs WHERE reminder_id=? ORDER BY id DESC LIMIT 1', [reminder.id]);
    if (latestRun) db.run('UPDATE reminder_runs SET task_id=? WHERE id=?', [task.id, latestRun.id]);
    return { reminder: get(reminder.id), preflight: preflightData, task, evaluation: { dataStatus: evaluation.dataStatus, summary: evaluation.summary } };
  }

  function schedule(id, { runAt, timezone = 'UTC', mode = 'dry_run' } = {}, employeeId = null) {
    const reminder = get(id);
    if (!scheduler) throw badRequest('Scheduler غير متاح');
    if (!runAt) throw badRequest('موعد التذكير مطلوب');
    if (!['dry_run', 'live'].includes(mode)) throw badRequest('وضع التذكير غير صالح');
    const existing = db.get("SELECT id FROM scheduler_tasks WHERE json_extract(payload,'$.reminderId')=? AND status NOT IN ('cancelled','completed') LIMIT 1", [reminder.id]);
    if (existing) return { reminder, schedulerTask: scheduler.get(existing.id), deduplicated: true };
    const schedulerTask = scheduler.save({
      name: `Reminder ${reminder.type} #${reminder.id}`,
      taskType: 'reminder',
      jobType: 'marketing.reminder.evaluate',
      payload: { reminderId: reminder.id, mode },
      scheduleKind: 'once',
      runAt,
      timezone,
      approvalRequired: false
    }, employeeId);
    db.run("UPDATE reminder_definitions SET status='scheduled', next_run_at=?, updated_at=? WHERE id=?", [runAt, now(), reminder.id]);
    return { reminder: get(reminder.id), schedulerTask };
  }

  async function runScheduled(id, mode = 'dry_run') {
    const result = await prepareTask(id, { mode }, { limit: 1000 });
    return { status: 'prepared', taskId: result.task.id, taskStatus: result.task.status, preflightId: result.preflight.id };
  }

  return { list, get, save, remove, preview, evaluate, candidateRows, runs, prepareTask, schedule, runScheduled, TYPES };
}

module.exports = { createReminderService, TYPES };
