'use strict';

// Quick send: one explicit, approved, immediate send to a recipient list that is
// resolved from Laravel at send time. It never creates a saved audience
// (audience_groups / audience_snapshots), never creates a campaign or a
// marketing task, and never schedules anything. The only rows it writes are the
// operational log: quick_sends (one per operation) and quick_send_recipients
// (attempted / excluded recipients with their source references and results).

const crypto = require('crypto');
const { now } = require('../db');
const { badRequest, notFound, conflict } = require('../../shared/errors');
const { renderTemplate, productContext } = require('./marketing-preflight');

const SELECTION_MODES = new Set(['single', 'selected', 'group', 'segment', 'product_buyers']);
const RUN_MODES = new Set(['live', 'dry_run']);
const MAX_RECIPIENTS = 1000;
const STALE_SEND_MINUTES = 5;
// أقصى عمر لعملية قبل أن تُغلق نهائيًا؛ منع بقاء "queued" إلى الأبد.
const SEND_TIMEOUT_MINUTES = Math.max(2, Number(process.env.ALALAMIA_QUICK_SEND_TIMEOUT_MINUTES) || 10);
const TERMINAL_STATUSES = new Set(['completed', 'partially_succeeded', 'failed', 'uncertain', 'cancelled']);
const STATUS_LABELS = Object.freeze({
  sending: 'جارٍ التنفيذ',
  awaiting_channel: 'بانتظار حالة القناة',
  completed: 'اكتمل',
  partially_succeeded: 'نجاح جزئي',
  failed: 'فشل',
  uncertain: 'نتيجة غير مؤكدة',
  cancelled: 'ملغى'
});
const RESULT_LABELS = Object.freeze({
  pending: 'لم يُحاول بعد',
  queued: 'بانتظار الهاتف',
  dispatched: 'وصل الأمر إلى الهاتف',
  opened: 'فُتحت المحادثة (لم يُثبت الإرسال)',
  awaiting_user: 'بانتظار تأكيد المستخدم على الهاتف',
  accepted: 'قبله المزود (الوصول غير مثبت)',
  sent: 'قبله المزود (الوصول غير مثبت)',
  failed: 'فشل',
  uncertain: 'غير مؤكد',
  timeout: 'انتهت المهلة دون نتيجة',
  not_sent: 'لم يُرسل',
  dry_run: 'تجريبي — لم يُرسل'
});
// حالات ما زالت تحت التنفيذ: تمنع اعتبار العملية منتهية وتُغلق عند المهلة.
const IN_FLIGHT_STATUSES = new Set(['queued', 'dispatched', 'opened', 'awaiting_user']);
const RECIPIENT_STATUSES = new Set(['pending', 'queued', 'dispatched', 'opened', 'awaiting_user', 'accepted', 'sent', 'failed', 'uncertain', 'timeout', 'not_sent', 'dry_run']);

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  return value;
}

function fingerprint(value) {
  return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

const hasVariables = (text) => /\{\{\s*[a-zA-Z_][a-zA-Z0-9_]*\s*\}\}/.test(String(text || ''));
const templateVariables = (text) => [...String(text || '').matchAll(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g)].map((match) => match[1]);

// نتيجة العملية الكلية تُحسب من حالات المستلمين بعد ترتيبها.
function resolveFinalStatus(counts) {
  const inFlight = (counts.queued || 0) + (counts.dispatched || 0) + (counts.opened || 0) + (counts.awaiting_user || 0);
  if (inFlight > 0) return 'awaiting_channel';
  const done = (counts.accepted || 0) + (counts.sent || 0);
  if (done === counts.eligible && counts.eligible > 0) return 'completed';
  if (done > 0) return 'partially_succeeded';
  if ((counts.uncertain || 0) > 0) return 'uncertain';
  return 'failed';
}

function parseJson(value, fallback = {}) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function optionalNumber(value, field, { min = 0 } = {}) {
  if (value === undefined || value === null || value === '') return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min) throw badRequest(`${field} غير صالح`);
  return number;
}

function positiveIds(value, field = 'معرّفات العملاء') {
  const list = Array.isArray(value) ? value : [];
  const ids = list.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
  if (list.length && ids.length !== list.length) throw badRequest(`${field} يجب أن تكون أرقامًا صحيحة`);
  return [...new Set(ids)];
}

function normalizeSelection(input) {
  const selection = input?.audience && typeof input.audience === 'object' ? input.audience : null;
  if (!selection) throw badRequest('تحديد المستلمين مطلوب (عميل واحد، عملاء محددون، مجموعة محفوظة، أو شريحة ديناميكية)');
  const mode = String(selection.mode || '');
  if (!SELECTION_MODES.has(mode)) throw badRequest('نوع اختيار المستلمين غير مدعوم للإرسال السريع');
  const pageSize = Math.min(MAX_RECIPIENTS, Math.max(1, Number(input.pageSize) || MAX_RECIPIENTS));
  const clean = { mode, limit: pageSize, pageSize, page: 1 };
  if (mode === 'single') {
    const ids = positiveIds(selection.customerIds);
    const keys = [...new Set((Array.isArray(selection.customerKeys) ? selection.customerKeys : []).map(String).filter(Boolean))];
    if (ids.length === 1) clean.customerIds = ids;
    else if (!ids.length && keys.length === 1) clean.customerKeys = keys;
    else throw badRequest('اختيار عميل واحد يتطلب عميلًا واحدًا محددًا');
  } else if (mode === 'selected') {
    const ids = positiveIds(selection.customerIds);
    const keys = [...new Set((Array.isArray(selection.customerKeys) ? selection.customerKeys : []).map(String).filter(Boolean))];
    if (!ids.length && !keys.length) throw badRequest('اختر عميلًا واحدًا على الأقل');
    clean.customerIds = ids;
    clean.customerKeys = keys;
  } else if (mode === 'group') {
    const groupId = Number(selection.groupId);
    if (!Number.isSafeInteger(groupId) || groupId <= 0) throw badRequest('اختر مجموعة محفوظة');
    clean.groupId = groupId;
  } else if (mode === 'segment') {
    const segment = String(selection.segment || '').trim();
    if (!segment) throw badRequest('اختر شريحة ديناميكية أو شريحة مخصصة بشروطها');
    clean.segment = segment;
    if (selection.filters && typeof selection.filters === 'object') clean.filters = selection.filters;
    if (selection.rules && typeof selection.rules === 'object') clean.rules = selection.rules;
  } else if (mode === 'product_buyers') {
    const productId = Number(selection.productId);
    if (!Number.isSafeInteger(productId) || productId <= 0) throw badRequest('اختيار مشتري منتج يتطلب منتجًا حقيقيًا من المتجر');
    clean.productId = productId;
  }
  return clean;
}

function createQuickSendService({ db, audience, preflight, adapters, templates = null, execution = null, logs } = {}) {
  async function resolveContext(input = {}, employeeId = null) {
    const runMode = String(input.mode || 'live');
    if (!RUN_MODES.has(runMode)) throw badRequest('وضع الإرسال السريع غير مدعوم');
    // Live send over rows the source does not mark verified is allowed only with an
    // explicit operator acknowledgement; it is part of the preview fingerprint.
    const acknowledgeDataStatus = runMode === 'live' && input.acknowledgeDataStatus === true;
    const selection = normalizeSelection(input);
    let template = null;
    if (input.templateKey) {
      if (!templates?.getByKey) throw badRequest('خدمة القوالب غير متاحة');
      template = templates.getByKey(String(input.templateKey));
      if (template.status && template.status !== 'active') throw badRequest('القالب غير مفعّل');
    }
    const inputMessage = input.message && typeof input.message === 'object' ? input.message : {};
    const channel = String(input.channel || template?.channel || '');
    if (!channel) throw badRequest('اختر قناة الإرسال');
    if (template && template.channel && template.channel !== channel) throw badRequest(`القالب مخصص لقناة ${template.channel} وليس ${channel}`);
    const message = {
      title: String(inputMessage.title || '').trim(),
      body: String(inputMessage.body || '').trim() || (template ? String(template.body || '') : ''),
      templateName: String(inputMessage.templateName || '').trim(),
      languageCode: String(inputMessage.languageCode || 'ar').trim(),
      ...(Array.isArray(inputMessage.components) ? { components: inputMessage.components } : {})
    };
    if (!message.body && !message.templateName) throw badRequest('اكتب نص الرسالة أو اختر قالبًا قبل المعاينة');
    const productId = input.productId !== undefined && input.productId !== null && input.productId !== '' ? Number(input.productId) : null;
    if (productId !== null && (!Number.isSafeInteger(productId) || productId <= 0)) throw badRequest('اختر منتجًا حقيقيًا من قائمة المتجر');
    const hasAccountId = input.accountId !== undefined && input.accountId !== null && input.accountId !== '';
    const accountId = hasAccountId ? Number(input.accountId) : null;
    if (hasAccountId && (!Number.isSafeInteger(accountId) || accountId <= 0)) throw badRequest('معرّف حساب القناة غير صالح؛ اختر حسابًا من القائمة');
    // Single-by-key (e.g. a guest row picked from the real Laravel list) is resolved by the same specific-mode query.
    const audienceData = await audience.build(selection.mode === 'single' && !selection.customerIds?.length ? { ...selection, mode: 'selected' } : selection);
    const matching = Number(audienceData.summary?.matchingTotal ?? audienceData.summary?.total ?? 0);
    const fetched = Number(audienceData.summary?.pageCount ?? audienceData.items.length);
    const report = await preflight.build({
      audience: audienceData,
      channel,
      accountId,
      message,
      employeeId,
      productId,
      persist: false,
      fullLists: true,
      allowUnverifiedData: acknowledgeDataStatus
    });
    const blockers = [...(report.readiness?.blockers || [])];
    // The Laravel audience module truncates at the requested limit and returns no
    // pagination, so a full page cannot be proven complete.
    if (matching > fetched || fetched >= selection.pageSize) blockers.push('audience_truncated');
    const dataStatusBlockers = [...(report.dataStatusBlockers || [])];
    const itemsByKey = new Map(audienceData.items.map((item) => [item.customerKey, item]));
    const templateText = channel === 'firebase' ? `${message.title || ''}\n${message.body || ''}` : String(message.body || '');
    const bodyText = channel === 'firebase' ? null : String(message.body || '');
    const context = productContext(report.product);
    const waVariables = channel === 'whatsapp' && message.templateName ? templateVariables(message.body) : [];
    const extraWaComponents = Array.isArray(message.components) ? message.components.filter((component) => component?.type !== 'body') : [];
    const suppliedWaVariables = channel === 'whatsapp' && message.templateName && hasVariables(JSON.stringify(message.components || []));
    const extraWaVariables = channel === 'whatsapp' && message.templateName && hasVariables(JSON.stringify(extraWaComponents));
    const unresolvedWaComponentVariables = extraWaVariables || (suppliedWaVariables && !waVariables.length);
    const waTemplateMappingValid = !unresolvedWaComponentVariables && (!waVariables.length || Boolean(
      template?.channel === 'whatsapp' && template.body === message.body &&
      JSON.stringify([...new Set(template.variables || [])].sort()) === JSON.stringify([...new Set(waVariables)].sort())
    ));
    if ((waVariables.length && !waTemplateMappingValid) || unresolvedWaComponentVariables) blockers.push('whatsapp_template_mapping_required');
    const eligible = (report.eligible || []).map((entry) => {
      const item = itemsByKey.get(entry.customerKey) || {};
      const rendered = renderTemplate(templateText, item, context);
      const body = bodyText === null ? null : renderTemplate(bodyText, item, context);
      const templateComponents = waVariables.length && waTemplateMappingValid
        ? [
          ...(Array.isArray(message.components) ? message.components.filter((component) => component?.type === 'header') : []),
          { type: 'body', parameters: waVariables.map((variable) => ({ type: 'text', text: renderTemplate(`{{${variable}}}`, item, context).rendered })) },
          ...extraWaComponents.filter((component) => component?.type !== 'header')
        ]
        : (Array.isArray(message.components) ? message.components : []);
      return { recipient: item, rendered: rendered.rendered, body: body ? body.rendered : null, missing: rendered.missing, templateComponents };
    });
    if (eligible.some((entry) => entry.missing.length > 0)) blockers.push('missing_variables');
    const excluded = (report.excludedItems || []).map((entry) => ({ recipient: itemsByKey.get(entry.customerKey) || { customerKey: entry.customerKey }, reason: entry.reason, detail: entry.detail || null }));
    const approvedMessage = { ...message, ...(productId ? { productId } : {}), ...(template ? { templateKey: template.templateKey } : {}) };
    const previewHash = fingerprint({
      selection,
      channel,
      accountId: accountId || null,
      message: approvedMessage,
      productId: productId || null,
      dataStatusAcknowledged: acknowledgeDataStatus,
      eligible: eligible.map((entry) => ({
        customerKey: entry.recipient.customerKey,
        customerId: entry.recipient.customerId ?? null,
        contactId: entry.recipient.contactId ?? null,
        phone: entry.recipient.phone ?? null,
        rendered: entry.rendered,
        body: entry.body,
        missing: entry.missing
      })).sort((a, b) => String(a.customerKey).localeCompare(String(b.customerKey))),
      excluded: excluded.map((entry) => `${entry.recipient.customerKey}:${entry.reason}:${entry.detail || ''}`).sort(),
      dataStatus: audienceData.summary?.dataStatus || null
    });
    return {
      runMode, selection, channel, accountId, message: approvedMessage, template, productId, product: report.product || null,
      audienceData, report, blockers: [...new Set(blockers)], dataStatusBlockers, acknowledgeDataStatus, previewHash, eligible, excluded, templateText, context
    };
  }

  function publicPreview(ctx) {
    const report = ctx.report;
    return {
      previewHash: ctx.previewHash,
      mode: ctx.runMode,
      channel: report.channel,
      sendType: ctx.productId ? 'product' : 'message',
      product: ctx.product,
      template: ctx.template ? { key: ctx.template.templateKey, name: ctx.template.name, channel: ctx.template.channel, variables: ctx.template.variables || [], body: ctx.template.body } : null,
      message: { title: ctx.message.title, body: ctx.message.body, templateName: ctx.message.templateName, languageCode: ctx.message.languageCode },
      selection: { mode: ctx.selection.mode, label: ctx.audienceData.label, source: ctx.audienceData.source },
      audience: {
        total: report.audience?.matchingTotal ?? 0,
        fetched: report.audience?.pageCount ?? 0,
        registered: report.audience?.registered ?? 0,
        guests: report.audience?.guests ?? 0,
        duplicates: report.audience?.duplicates ?? 0,
        invalidPhones: report.audience?.invalidPhones ?? 0,
        dataStatus: report.audience?.dataStatus || null,
        rulesAppliedLocally: report.audience?.rulesAppliedLocally === true,
        provenance: report.audience?.provenance || null
      },
      eligibleCount: ctx.eligible.length,
      excludedCount: ctx.excluded.length,
      excluded: report.excluded || {},
      eligible: ctx.eligible.slice(0, 200).map((entry) => ({ customerKey: entry.recipient.customerKey, name: entry.recipient.name || null, phone: entry.recipient.phone || null, isGuest: entry.recipient.isGuest === true })),
      excludedItems: ctx.excluded.slice(0, 200).map((entry) => ({ customerKey: entry.recipient.customerKey, name: entry.recipient.name || null, phone: entry.recipient.phone || null, reason: entry.reason, detail: entry.detail })),
      consent: report.consent || null,
      // FCM is sent as one provider call for the whole list; variables stay raw.
      fcmVariablesRaw: ctx.channel === 'firebase' && hasVariables(`${ctx.message.title}\n${ctx.message.body}`),
      preview: { items: ctx.eligible.slice(0, 50).map((entry) => ({ customerKey: entry.recipient.customerKey, name: entry.recipient.name || null, content: entry.rendered, missing: entry.missing, templateComponents: entry.templateComponents })), missingVariables: [...new Set([...report.preview?.missingVariables || [], ...ctx.eligible.flatMap((entry) => entry.missing)])] },
      readiness: {
        ready: ctx.blockers.length === 0,
        blockers: ctx.blockers,
        dataStatusBlockers: ctx.dataStatusBlockers,
        requiresDataAcknowledgement: ctx.dataStatusBlockers.length > 0 && !ctx.acknowledgeDataStatus,
        dataStatusAcknowledged: ctx.acknowledgeDataStatus && ctx.dataStatusBlockers.length > 0
      },
      sendAttempted: false,
      storedAudience: false,
      storedCampaign: false,
      generatedAt: now()
    };
  }

  async function preview(input = {}, employeeId = null) {
    const ctx = await resolveContext(input, employeeId);
    return publicPreview(ctx);
  }

  async function send(input = {}, employeeId = null) {
    const employee = Number(employeeId);
    if (!Number.isSafeInteger(employee) || employee <= 0) throw badRequest('هوية منفّذ الإرسال مطلوبة');
    // الإرسال السريع الافتراضي مباشر: لا خطوة موافقة منفصلة، وتبقى فحوص الجاهزية والاستبعادات.
    const direct = String(input.approvalMode || input.approval_mode || '').toLowerCase() === 'direct';
    if (!direct && input.confirm !== true) throw badRequest('لا يُرسل شيء قبل موافقة صريحة على المعاينة النهائية');
    const approvalHash = String(input.approvalFingerprint || input.previewHash || '');
    if (!direct && !/^[a-f0-9]{64}$/.test(approvalHash)) throw badRequest('بصمة المعاينة النهائية مطلوبة قبل الإرسال');
    const ctx = await resolveContext(input, employee);
    if (!direct && ctx.previewHash !== approvalHash) throw conflict('تغيّر المستلمون أو وجهات التواصل أو الاستبعادات أو الرسالة منذ المعاينة؛ أعد المعاينة ووافق عليها من جديد');
    if (ctx.runMode === 'live' && ctx.dataStatusBlockers.length && !ctx.acknowledgeDataStatus) throw badRequest('بيانات المصدر غير متحققة؛ أكّد الإرسال رغم ذلك صراحةً من المعاينة ثم وافق');
    if (ctx.runMode === 'live' && ctx.blockers.length) throw badRequest(`المعاينة غير جاهزة للإرسال: ${ctx.blockers.join('، ')}`);
    const adapter = adapters.get(ctx.channel);
    if (ctx.runMode === 'live' && adapter.status(ctx.accountId).status !== 'ready') {
      const channelStatus = adapter.status(ctx.accountId);
      throw badRequest(`القناة ${ctx.channel} غير مهيأة للإرسال المباشر${channelStatus.detail ? `: ${channelStatus.detail}` : ''}`, { errors: channelStatus.errors || [] });
    }

    const contentFingerprint = fingerprint({
      selection: ctx.selection, channel: ctx.channel, accountId: ctx.accountId || null, message: ctx.message,
      productId: ctx.productId || null, previewHash: ctx.previewHash, mode: ctx.runMode, dataStatusAcknowledged: ctx.acknowledgeDataStatus
    });
    const idempotencyKey = input.idempotencyKey
      ? `client:${String(input.idempotencyKey).trim().slice(0, 200)}`
      : `${direct ? 'direct' : 'preview'}:${ctx.previewHash}:${ctx.runMode}`;
    if (input.idempotencyKey && idempotencyKey === 'client:') throw badRequest('مفتاح التكرار فارغ');
    const existing = db.get('SELECT * FROM quick_sends WHERE idempotency_key=?', [idempotencyKey]);
    if (existing) {
      if (existing.fingerprint !== contentFingerprint) throw conflict('مفتاح التكرار مستخدم لطلب مختلف؛ أنشئ معاينة جديدة');
      return { send: get(existing.id), deduplicated: true, sendAttempted: true };
    }

    const operationId = crypto.randomUUID();
    const at = now();
    try {
      db.run(`INSERT INTO quick_sends (operation_id, idempotency_key, fingerprint, preview_hash, channel, account_id, send_type, product_id, product_json, message_json, message_text, template_json, variables_json, selection_json, selection_label, selection_source, mode, status, approval_hash, approved_by, approved_at, counts_json, created_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
        operationId, idempotencyKey, contentFingerprint, ctx.previewHash, ctx.channel, ctx.accountId || null,
        ctx.productId ? 'product' : 'message', ctx.productId || null, JSON.stringify(ctx.product || {}),
        JSON.stringify(ctx.message), ctx.templateText, JSON.stringify(ctx.template ? { key: ctx.template.templateKey, name: ctx.template.name, channel: ctx.template.channel, variables: ctx.template.variables || [], body: ctx.template.body } : {}),
        JSON.stringify({ template: ctx.template ? ctx.template.templateKey : null, context: ctx.context, missing: ctx.report.preview?.missingVariables || [] }),
        JSON.stringify(ctx.selection), ctx.audienceData.label || null, ctx.audienceData.source || null, ctx.runMode, 'sending',
        ctx.previewHash, employee, at, JSON.stringify({ eligible: ctx.eligible.length, excluded: ctx.excluded.length }), employee, at, at
      ]);
    } catch (error) {
      if (/UNIQUE/i.test(String(error?.message || ''))) {
        const raced = db.get('SELECT * FROM quick_sends WHERE idempotency_key=?', [idempotencyKey]);
        if (raced) {
          if (raced.fingerprint !== contentFingerprint) throw conflict('مفتاح التكرار مستخدم لطلب مختلف');
          return { send: get(raced.id), deduplicated: true, sendAttempted: true };
        }
      }
      throw error;
    }
    const id = Number(db.lastId());
    for (const entry of ctx.eligible) insertRecipient(id, entry, 'eligible', null, at);
    for (const entry of ctx.excluded) insertRecipient(id, { recipient: entry.recipient, rendered: null, missing: [] }, 'excluded', entry.reason, at);
    db.flush?.();
    logs?.info('quick_send', 'بدأ تنفيذ إرسال سريع بعد موافقة صريحة', { sendId: id, operationId, channel: ctx.channel, mode: ctx.runMode, eligible: ctx.eligible.length, excluded: ctx.excluded.length, productId: ctx.productId || null, employeeId: employee, dataStatusAcknowledged: ctx.acknowledgeDataStatus });
    recordEvent(id, 'created', {
      actor: { type: 'employee', employeeId: employee },
      to: 'sending',
      detail: { channel: ctx.channel, mode: ctx.runMode, accountId: ctx.accountId || null, eligible: ctx.eligible.length, excluded: ctx.excluded.length, deadlineMinutes: SEND_TIMEOUT_MINUTES }
    });

    if (ctx.runMode === 'dry_run') {
      db.run("UPDATE quick_send_recipients SET status='dry_run', updated_at=? WHERE send_id=? AND eligibility='eligible'", [now(), id]);
      finish(id, 'completed', { mode: 'dry_run', sendAttempted: false, provider: null, dataStatusAcknowledged: false });
      return { send: get(id), deduplicated: false, sendAttempted: false };
    }

    const outbound = {
      ...ctx.message,
      approvedBy: employee,
      approvedAt: at,
      liveConfirmedBy: employee,
      liveConfirmedAt: at,
      correlationId: `quick-send-${operationId}`,
      idempotencyKey: `quick-send:${operationId}:live`
    };
    let response;
    try {
      response = await adapter.sendBatch({
        // `body` is the message rendered for this recipient ({{name}}, {{product_name}}...);
        // adapters that send free text per recipient use it, others ignore it.
        recipients: ctx.eligible.map((entry) => ({ customerKey: entry.recipient.customerKey, customerId: entry.recipient.customerId, phone: entry.recipient.phone, name: entry.recipient.name, body: entry.body, components: entry.templateComponents })),
        message: outbound,
        accountId: ctx.accountId,
        task: { approvedBy: employee, liveConfirmedBy: employee }
      });
    } catch (error) {
      const uncertain = error?.uncertain === true;
      const reason = String(error?.message || error || 'فشل الإرسال').slice(0, 500);
      db.run("UPDATE quick_send_recipients SET status=?, failure_reason=?, attempts=attempts+1, updated_at=? WHERE send_id=? AND eligibility='eligible' AND status='pending'", [uncertain ? 'uncertain' : 'failed', reason, now(), id]);
      finish(id, uncertain ? 'uncertain' : 'failed', { mode: 'live', sendAttempted: true, error: reason, dataStatusAcknowledged: ctx.acknowledgeDataStatus });
      logs?.warn('quick_send', 'فشل قناة الإرسال السريع؛ لا إعادة تلقائية', { sendId: id, uncertain, error: reason });
      return { send: get(id), deduplicated: false, sendAttempted: true, error: reason };
    }
    const results = Array.isArray(response?.results) ? response.results : [];
    for (const result of results) {
      const row = db.get('SELECT * FROM quick_send_recipients WHERE send_id=? AND customer_key=?', [id, String(result.customerKey || '')]);
      if (!row || row.eligibility !== 'eligible') continue;
      const status = RECIPIENT_STATUSES.has(result.status) ? result.status : 'failed';
      const refs = {
        ...(result.commandId ? { commandId: result.commandId } : {}),
        ...(result.deviceId ? { deviceId: result.deviceId } : {}),
        ...(result.deviceName ? { deviceName: result.deviceName } : {})
      };
      if (row.status !== status) {
        recordEvent(id, 'recipient_updated', {
          actor: { type: 'employee', employeeId: employee },
          from: row.status,
          to: status,
          detail: { customerKey: row.customer_key, providerStatus: result.providerStatus || null, commandId: result.commandId || null }
        });
      }
      db.run(`UPDATE quick_send_recipients SET status=?, failure_reason=?, provider_message_id=?, provider_status=?, provider_refs_json=?, attempts=attempts+1, sent_at=?, updated_at=? WHERE id=?`, [
        status,
        (status === 'failed' || status === 'uncertain') && result.error ? String(result.error).slice(0, 500) : (status === 'failed' ? 'رفض المزود الرسالة' : null),
        result.providerMessageId || null,
        result.providerStatus || null,
        JSON.stringify(refs),
        status === 'sent' || status === 'accepted' ? now() : null,
        now(),
        row.id
      ]);
    }
    db.run("UPDATE quick_send_recipients SET status='uncertain', failure_reason='لم يرجع المزود نتيجة لهذا المستلم؛ لا إعادة تلقائية', attempts=attempts+1, updated_at=? WHERE send_id=? AND eligibility='eligible' AND status='pending'", [now(), id]);
    const counts = recipientCounts(id);
    const providerRefs = {
      provider: response?.provider || null,
      providerMessageId: response?.providerMessageId || null,
      providerStatus: response?.providerStatus || null,
      correlationId: outbound.correlationId,
      channelIdempotencyKey: outbound.idempotencyKey
    };
    const status = resolveFinalStatus(counts);
    finish(id, status, { mode: 'live', sendAttempted: true, ...providerRefs, dataStatusAcknowledged: ctx.acknowledgeDataStatus });
    if (status === 'awaiting_channel') enqueueReconcile(id);
    logs?.info('quick_send', 'انتهى تنفيذ الإرسال السريع', { sendId: id, status, ...counts });
    return { send: get(id), deduplicated: false, sendAttempted: true };
  }

  function insertRecipient(sendId, entry, eligibility, reason, at) {
    const recipient = entry.recipient || {};
    const provenance = recipient.provenance || {};
    db.run(`INSERT OR IGNORE INTO quick_send_recipients (send_id, customer_key, customer_id, contact_id, external_type, name, phone, source_system, source_record_id, source_reference, data_status, eligibility, exclusion_reason, status, rendered_text, missing_variables_json, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
      sendId, String(recipient.customerKey), recipient.customerId ?? null, recipient.contactId ?? null, recipient.externalType || null,
      recipient.name || null, recipient.phone || null, provenance.source_system || null, provenance.source_record_id || recipient.customerKey || null,
      provenance.source_reference || null, provenance.data_status || null, eligibility, reason || null,
      eligibility === 'eligible' ? 'pending' : 'not_sent', entry.rendered || null, JSON.stringify(entry.missing || []), at, at
    ]);
  }

  function recordEvent(sendId, type, { actor = null, from = null, to = null, detail = {} } = {}) {
    try {
      db.run('INSERT INTO quick_send_events (send_id, at, actor_json, type, status_before, status_after, detail_json) VALUES (?,?,?,?,?,?,?)', [
        Number(sendId), now(), JSON.stringify(actor || { type: 'system' }), type, from || null, to || null, JSON.stringify(detail || {})
      ]);
    } catch (error) {
      logs?.warn('quick_send', 'تعذر تسجيل حدث العملية', { sendId, type, error: error.message });
    }
  }

  function eventsOf(sendId, limit = 50) {
    return db.all('SELECT * FROM quick_send_events WHERE send_id=? ORDER BY id DESC LIMIT ?', [Number(sendId), Number(limit)]).map((row) => ({
      at: row.at,
      type: row.type,
      actor: parseJson(row.actor_json, {}),
      statusBefore: row.status_before,
      statusAfter: row.status_after,
      detail: parseJson(row.detail_json, {})
    })).reverse();
  }

  function recipientCounts(sendId) {
    const rows = db.all('SELECT eligibility, status, COUNT(*) AS n FROM quick_send_recipients WHERE send_id=? GROUP BY eligibility, status', [Number(sendId)]);
    const counts = { eligible: 0, excluded: 0, pending: 0, queued: 0, dispatched: 0, opened: 0, awaiting_user: 0, accepted: 0, sent: 0, failed: 0, uncertain: 0, timeout: 0, not_sent: 0, dry_run: 0 };
    for (const row of rows) {
      const n = Number(row.n) || 0;
      if (row.eligibility === 'eligible') counts.eligible += n;
      else counts.excluded += n;
      if (Object.hasOwn(counts, row.status)) counts[row.status] += n;
    }
    return counts;
  }

  function finish(id, status, extra = {}) {
    const counts = recipientCounts(id);
    const previous = db.get('SELECT status FROM quick_sends WHERE id=?', [Number(id)]);
    const summary = {
      eligible: counts.eligible,
      excluded: counts.excluded,
      accepted: counts.accepted,
      sent: counts.sent,
      queued: counts.queued,
      dispatched: counts.dispatched,
      opened: counts.opened,
      awaitingUser: counts.awaiting_user,
      failed: counts.failed,
      uncertain: counts.uncertain,
      timeout: counts.timeout,
      notSent: counts.not_sent,
      dryRun: counts.dry_run,
      delivered: false,
      deliveredCount: 0,
      deliveryTracked: false,
      deliveryNote: 'قبول المزود لا يعني وصول الرسالة؛ لا توجد إيصالات تسليم مسجلة',
      ...extra
    };
    const at = now();
    db.run('UPDATE quick_sends SET status=?, counts_json=?, result_json=?, provider_refs_json=?, error=?, completed_at=?, updated_at=? WHERE id=?', [
      status, JSON.stringify(summary), JSON.stringify({ status, ...summary }), JSON.stringify({
        provider: summary.provider || null, providerMessageId: summary.providerMessageId || null,
        providerStatus: summary.providerStatus || null, correlationId: summary.correlationId || null, channelIdempotencyKey: summary.channelIdempotencyKey || null
      }), summary.error ? String(summary.error).slice(0, 500) : null, status === 'awaiting_channel' ? null : at, at, Number(id)
    ]);
    db.flush?.();
    if (!previous || previous.status !== status) {
      recordEvent(id, status === 'awaiting_channel' ? 'awaiting_result' : 'status_changed', {
        from: previous?.status || null,
        to: status,
        detail: { counts, ...(summary.error ? { error: String(summary.error).slice(0, 300) } : {}) }
      });
    }
  }

  function recoverStaleSends() {
    const stale = db.all(`SELECT id FROM quick_sends
      WHERE status='sending' AND julianday(updated_at) < julianday('now', '-${STALE_SEND_MINUTES} minutes')`);
    for (const row of stale) {
      const at = now();
      db.run(`UPDATE quick_send_recipients SET status='uncertain',
        failure_reason='انقطع تنفيذ العملية بعد حجزها؛ قد تكون الرسالة وصلت للمزود، ولا إعادة تلقائية', attempts=attempts+1, updated_at=?
        WHERE send_id=? AND eligibility='eligible' AND status='pending'`, [at, Number(row.id)]);
      finish(Number(row.id), 'uncertain', {
        mode: 'live', sendAttempted: true,
        error: 'انقطع التنفيذ بعد بدء العملية؛ تحقق من حالة القناة قبل أي إجراء يدوي'
      });
      logs?.warn('quick_send', 'استعادة سجل إرسال عالق كحالة غير مؤكدة دون إعادة الإرسال', { sendId: Number(row.id) });
    }
    return stale.length;
  }

  // إغلاق العمليات التي تجاوزت المهلة: لا تبقى أي عملية "queued" للأبد.
  function finalizeExpired() {
    const expired = db.all(`SELECT id, status FROM quick_sends
      WHERE status IN ('sending','awaiting_channel') AND julianday(created_at) < julianday('now', '-${SEND_TIMEOUT_MINUTES} minutes')`);
    for (const row of expired) {
      const at = now();
      const stuck = db.all("SELECT id FROM quick_send_recipients WHERE send_id=? AND status IN ('pending','queued','dispatched','opened','awaiting_user')", [Number(row.id)]);
      for (const recipient of stuck) {
        db.run('UPDATE quick_send_recipients SET status=?, failure_reason=?, updated_at=? WHERE id=?', [
          'timeout', `انتهت مهلة ${SEND_TIMEOUT_MINUTES} دقيقة دون نتيجة من القناة؛ لا إعادة إرسال تلقائية`, at, recipient.id
        ]);
      }
      const counts = recipientCounts(row.id);
      const status = resolveFinalStatus(counts);
      finish(row.id, status === 'awaiting_channel' ? 'failed' : status, {
        mode: db.get('SELECT mode FROM quick_sends WHERE id=?', [Number(row.id)])?.mode || 'live',
        sendAttempted: true,
        timedOut: true,
        timeoutMinutes: SEND_TIMEOUT_MINUTES,
        error: `انتهت مهلة انتظار نتيجة القناة بعد ${SEND_TIMEOUT_MINUTES} دقيقة؛ الحالة النهائية محسوبة من نتائج المستلمين`
      });
      logs?.warn('quick_send', 'أُغلقت عملية إرسال سريع بعد انتهاء المهلة', { sendId: Number(row.id), previousStatus: row.status, status, stuck: stuck.length });
    }
    return expired.length;
  }

  function enqueueReconcile(sendId, delayMs = 45000) {
    if (!execution?.enqueue) return null;
    try {
      return execution.enqueue('marketing.quick_send.reconcile', { sendId: Number(sendId) }, {
        runAt: new Date(Date.now() + delayMs).toISOString(),
        idempotencyKey: `quick-send:reconcile:${Number(sendId)}:${Math.floor(Date.now() / delayMs)}`
      });
    } catch (error) {
      logs?.warn('quick_send', 'تعذر جدولة قراءة حالة القناة', { sendId, error: error.message });
      return null;
    }
  }

  async function reconcile(sendId, employeeId = null) {
    const send = get(sendId);
    if (send.status !== 'awaiting_channel') return { status: send.status, send, changed: false };
    if (send.deadlinePassed === true) {
      finalizeExpired();
      const after = get(sendId);
      return { status: after.status, send: after, changed: true, timedOut: true };
    }
    const adapter = adapters.get(send.channel);
    if (typeof adapter.reconcileItems !== 'function') return { status: send.status, send, changed: false, unsupported: true };
    const waiting = db.all("SELECT * FROM quick_send_recipients WHERE send_id=? AND status IN ('queued','dispatched','opened','awaiting_user')", [send.id]);
    const results = await adapter.reconcileItems(waiting.map((row) => ({
      customerKey: row.customer_key,
      commandId: parseJson(row.provider_refs_json, {}).commandId || null,
      deviceId: parseJson(row.provider_refs_json, {}).deviceId || null
    })));
    const updates = [];
    for (const result of results) {
      const status = RECIPIENT_STATUSES.has(result.status) ? result.status : 'failed';
      const row = db.get('SELECT * FROM quick_send_recipients WHERE send_id=? AND customer_key=?', [send.id, String(result.customerKey || '')]);
      if (!row) continue;
      if (row.status !== status) {
        recordEvent(send.id, 'recipient_updated', {
          actor: Number.isSafeInteger(Number(employeeId)) && Number(employeeId) > 0 ? { type: 'employee', employeeId: Number(employeeId) } : { type: 'system' },
          from: row.status,
          to: status,
          detail: { customerKey: row.customer_key, providerStatus: result.providerStatus || null, error: result.error ? String(result.error).slice(0, 200) : null }
        });
      }
      db.run('UPDATE quick_send_recipients SET status=?, failure_reason=?, provider_message_id=COALESCE(?, provider_message_id), provider_status=?, sent_at=?, updated_at=? WHERE id=?', [
        status, (status === 'failed' || status === 'uncertain') && result.error ? String(result.error).slice(0, 500) : (status === 'failed' ? 'فشل الهاتف' : null), result.providerMessageId || null,
        result.providerStatus || null, status === 'sent' ? now() : row.sent_at, now(), row.id
      ]);
      updates.push({
        customerKey: row.customer_key,
        status,
        providerMessageId: result.providerMessageId || null,
        providerStatus: result.providerStatus || null,
        error: result.error ? String(result.error).slice(0, 300) : null
      });
    }
    const counts = recipientCounts(send.id);
    const status = resolveFinalStatus(counts);
    const reconciledAt = now();
    const employee = Number(employeeId);
    const reconcileEvents = [
      ...(Array.isArray(send.result?.reconcileEvents) ? send.result.reconcileEvents : []),
      {
        at: reconciledAt,
        actor: Number.isSafeInteger(employee) && employee > 0 ? { type: 'employee', employeeId: employee } : { type: 'system' },
        statusBefore: send.status,
        statusAfter: status,
        updates
      }
    ];
    finish(send.id, status, { mode: 'live', sendAttempted: true, reconciledAt, reconcileEvents, provider: send.result?.provider || null, dataStatusAcknowledged: send.result?.dataStatusAcknowledged === true });
    if (status === 'awaiting_channel') enqueueReconcile(send.id);
    return { status, send: get(send.id), changed: true };
  }

  function get(id) {
    const row = db.get('SELECT * FROM quick_sends WHERE id=?', [Number(id)]);
    if (!row) throw notFound('سجل الإرسال السريع غير موجود');
    const recipients = db.all('SELECT * FROM quick_send_recipients WHERE send_id=? ORDER BY eligibility ASC, id ASC', [row.id]).map((recipient) => ({
      customerKey: recipient.customer_key,
      customerId: recipient.customer_id == null ? null : Number(recipient.customer_id),
      contactId: recipient.contact_id == null ? null : Number(recipient.contact_id),
      externalType: recipient.external_type,
      name: recipient.name,
      phone: recipient.phone,
      eligibility: recipient.eligibility,
      status: recipient.status,
      statusLabel: RESULT_LABELS[recipient.status] || recipient.status,
      exclusionReason: recipient.exclusion_reason,
      failureReason: recipient.failure_reason,
      providerMessageId: recipient.provider_message_id,
      providerStatus: recipient.provider_status,
      providerRefs: parseJson(recipient.provider_refs_json, {}),
      renderedText: recipient.rendered_text,
      missingVariables: parseJson(recipient.missing_variables_json, []),
      attempts: Number(recipient.attempts) || 0,
      sentAt: recipient.sent_at,
      deliveredAt: recipient.delivered_at ? recipient.delivered_at : null,
      source: {
        system: recipient.source_system,
        recordId: recipient.source_record_id,
        reference: recipient.source_reference,
        dataStatus: recipient.data_status
      }
    }));
    const createdAt = Date.parse(row.created_at) || Date.now();
    const deadlineAt = new Date(createdAt + SEND_TIMEOUT_MINUTES * 60 * 1000).toISOString();
    return {
      id: Number(row.id),
      operationId: row.operation_id,
      channel: row.channel,
      accountId: row.account_id == null ? null : Number(row.account_id),
      sendType: row.send_type,
      productId: row.product_id == null ? null : Number(row.product_id),
      product: parseJson(row.product_json, {}),
      message: parseJson(row.message_json, {}),
      messageText: row.message_text,
      template: parseJson(row.template_json, {}),
      variables: parseJson(row.variables_json, {}),
      selection: parseJson(row.selection_json, {}),
      selectionLabel: row.selection_label,
      selectionSource: row.selection_source,
      mode: row.mode,
      status: row.status,
      statusLabel: STATUS_LABELS[row.status] || row.status,
      approvalHash: row.approval_hash,
      previewHash: row.preview_hash,
      approvedBy: row.approved_by,
      approvedAt: row.approved_at,
      counts: parseJson(row.counts_json, {}),
      result: parseJson(row.result_json, {}),
      providerRefs: parseJson(row.provider_refs_json, {}),
      error: row.error,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
      deadlineAt,
      deadlineMinutes: SEND_TIMEOUT_MINUTES,
      deadlinePassed: !TERMINAL_STATUSES.has(row.status) && Date.now() > Date.parse(deadlineAt),
      events: eventsOf(row.id, 50),
      recipients,
      // Operational audit only: this is not a saved audience and cannot be reused as one.
      storedAudience: false,
      storedCampaign: false
    };
  }

  function list(limit = 50) {
    return db.all('SELECT * FROM quick_sends ORDER BY id DESC LIMIT ?', [Math.min(200, Math.max(1, Number(limit) || 50))]).map((row) => ({
      id: Number(row.id),
      operationId: row.operation_id,
      channel: row.channel,
      accountId: row.account_id == null ? null : Number(row.account_id),
      sendType: row.send_type,
      productId: row.product_id == null ? null : Number(row.product_id),
      productName: parseJson(row.product_json, {}).name || null,
      mode: row.mode,
      status: row.status,
      statusLabel: STATUS_LABELS[row.status] || row.status,
      selectionLabel: row.selection_label,
      selectionMode: parseJson(row.selection_json, {}).mode || null,
      counts: parseJson(row.counts_json, {}),
      approvedBy: row.approved_by,
      approvedAt: row.approved_at,
      createdBy: row.created_by,
      createdAt: row.created_at,
      completedAt: row.completed_at,
      messageText: String(row.message_text || '').slice(0, 160),
      error: row.error
    }));
  }

  recoverStaleSends();
  return { preview, send, get, list, reconcile, recoverStaleSends, finalizeExpired, eventsOf, SELECTION_MODES, RUN_MODES, RESULT_LABELS, STATUS_LABELS, TERMINAL_STATUSES, IN_FLIGHT_STATUSES, SEND_TIMEOUT_MINUTES, MAX_RECIPIENTS };
}

module.exports = { createQuickSendService, normalizeSelection, RESULT_LABELS, STATUS_LABELS };
