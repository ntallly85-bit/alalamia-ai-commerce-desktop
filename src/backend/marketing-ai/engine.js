'use strict';

const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');
const { parseMarketingRequest } = require('./intent');
const { createMarketingContext, sessionIdOf } = require('./context');
const { readinessForMode, mergeIntent, planSummary } = require('./planner');
const {
  STATES, assertTransition, requireEmployee, approvalFingerprint, assertNoInventedNumbers,
  assertApprovals, assertLiveConfirmation, isExpired
} = require('./policies');
const { createDataIntelligence } = require('./data-intelligence');
const { createProductIntelligence } = require('./product-intelligence');
const { createAudienceIntelligence } = require('./audience-intelligence');
const { createContentStudio } = require('./content-studio');
const { createChannelIntelligence } = require('./channel-intelligence');
const { createPerformance } = require('./performance');
const { createOptimizer } = require('./optimizer');

function parseJson(value, fallback = {}) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function createMarketingAiEngine({ db, audience, preflight, marketingTasks, adapters, store, templates, logs, config = {} } = {}) {
  const settings = config.marketingAi || {};
  const marketingContext = createMarketingContext({ db });
  const approvalTtlMinutes = Math.max(1, Number(settings.approvalTtlMinutes) || 60);
  const maxRecipients = Math.max(1, Number(settings.maxRecipients) || 5000);
  const defaultMode = ['dry_run', 'live'].includes(settings.defaultMode) ? settings.defaultMode : 'dry_run';
  const dataIntelligence = createDataIntelligence({ store, logs });
  const productIntelligence = createProductIntelligence({ store, logs });
  const audienceIntelligence = createAudienceIntelligence({ audience, preflight, logs });
  const contentStudio = createContentStudio({ templates, logs });
  const channelIntelligence = createChannelIntelligence({ adapters });
  const performance = createPerformance({ store, marketingTasks, logs });
  const optimizer = createOptimizer();

  function audit(planId, action, actorType, actorId, details = {}) {
    db.run('INSERT INTO marketing_ai_decisions (plan_id, session_id, action, actor_type, actor_id, details_json, created_at) VALUES (?,?,?,?,?,?,?)', [
      planId == null ? null : Number(planId), details.sessionId || null, action, actorType,
      actorId == null ? null : Number(actorId), JSON.stringify(details), now()
    ]);
  }

  function normalize(row) {
    if (!row) return null;
    const plan = parseJson(row.plan_json);
    return {
      id: Number(row.id),
      sessionId: row.session_id,
      state: row.state,
      goal: row.goal,
      requestText: row.request_text,
      intent: parseJson(row.intent_json),
      plan,
      summary: plan.summary || null,
      mode: plan.mode || 'dry_run',
      warnings: plan.warnings || [],
      schedule: plan.schedule || null,
      audience: parseJson(row.audience_json),
      product: parseJson(row.product_json),
      content: parseJson(row.content_json),
      channel: parseJson(row.channel_json),
      missing: parseJson(row.missing_json, []),
      provenance: parseJson(row.provenance_json),
      approvalFingerprint: row.approval_fingerprint || null,
      approvalExpiresAt: row.approval_expires_at || null,
      approvedBy: row.approved_by == null ? null : Number(row.approved_by),
      approvedAt: row.approved_at || null,
      contentApprovedBy: row.content_approved_by == null ? null : Number(row.content_approved_by),
      contentApprovedAt: row.content_approved_at || null,
      liveConfirmedBy: row.live_confirmed_by == null ? null : Number(row.live_confirmed_by),
      liveConfirmedAt: row.live_confirmed_at || null,
      liveFingerprint: row.live_fingerprint || null,
      executionTaskId: row.execution_task_id == null ? null : Number(row.execution_task_id),
      executionKey: row.execution_key || null,
      result: parseJson(row.result_json),
      createdBy: row.created_by == null ? null : Number(row.created_by),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  function get(id) {
    const row = db.get('SELECT * FROM marketing_ai_plans WHERE id=?', [Number(id)]);
    if (!row) throw notFound('خطة التسويق الذكية غير موجودة');
    return normalize(row);
  }

  function list(limit = 50) {
    return db.all('SELECT * FROM marketing_ai_plans ORDER BY id DESC LIMIT ?', [Math.min(200, Math.max(1, Number(limit) || 50))]).map(normalize);
  }

  function decisions(planId, limit = 100) {
    return db.all('SELECT * FROM marketing_ai_decisions WHERE plan_id=? ORDER BY id DESC LIMIT ?', [Number(planId), Math.min(200, Math.max(1, Number(limit) || 100))])
      .map((row) => ({ ...row, details: parseJson(row.details_json) }));
  }

  function currentFingerprint(plan) {
    const items = Array.isArray(plan.audience?.eligible) && plan.audience.eligible.length
      ? plan.audience.eligible
      : (plan.audience?.items || []);
    return approvalFingerprint({
      channel: plan.channel?.code || plan.intent?.channel || null,
      accountId: plan.channel?.accountId || null,
      audience: { items, eligibleCount: plan.audience?.eligibleCount ?? items.length },
      content: plan.content?.content || {},
      product: plan.product?.product || null,
      offer: plan.product?.offer || null,
      template: plan.content?.template || null,
      mode: plan.mode || 'dry_run'
    });
  }

  async function buildPlanData({ intent, previous = null, employeeId = null, requestText = '', overrides = {} } = {}) {
    const mode = overrides.mode || previous?.mode || defaultMode;
    const missing = [...(intent.missing || [])];
    const warnings = [];
    const provenance = { sources: {}, fetchedAt: now(), dataStatus: 'unknown' };

    let productState = previous?.product || { available: true, query: intent.productQuery || null, product: null, offer: null, source: 'Laravel' };
    if (intent.productQuery && (!previous?.product?.product || previous?.product?.query !== intent.productQuery)) {
      productState = await productIntelligence.resolve(intent.productQuery);
      provenance.sources.product = productState.source;
    }
    if (intent.offer) productState.offer = productIntelligence.verifyOffer(productState.product, intent.offer);
    if (intent.productQuery && !productState.product) {
      missing.push('product');
      warnings.push('المنتج غير موجود في بيانات Laravel؛ لا يمكن اعتماد سعر أو مخزون.');
    }
    if (productState.offer && productState.offer.verified !== true) {
      warnings.push('الخصم المطلوب غير مثبت في بيانات Laravel؛ سيُعرض كاقتراح غير معتمد فقط.');
    }

    let audienceState = previous?.audience || null;
    if (intent.audience && (!previous?.audience || JSON.stringify(previous.intent?.audience) !== JSON.stringify(intent.audience))) {
      const built = await audienceIntelligence.build(intent.audience);
      if (!built.available) {
        missing.push('audience_data');
        warnings.push(`تعذر جلب الجمهور من Laravel: ${built.reason}`);
      } else {
        audienceState = {
          mode: built.audience.mode,
          label: built.audience.label,
          fingerprint: built.audience.fingerprint,
          summary: built.audience.summary,
          items: built.audience.items,
          source: built.audience.source,
          provenance: built.audience.provenance,
          consent: built.consent,
          eligible: [],
          eligibleCount: 0,
          excludedCount: 0,
          readiness: { ready: false, blockers: ['preflight_not_run'] }
        };
        provenance.sources.audience = built.audience.source;
      }
    }
    if (!audienceState) missing.push('audience');

    let channelState = previous?.channel || null;
    if (intent.channel && (!previous?.channel || previous.channel.code !== intent.channel)) {
      const status = channelIntelligence.status(intent.channel, overrides.accountId || null);
      channelState = {
        code: intent.channel,
        accountId: overrides.accountId ? Number(overrides.accountId) : null,
        configured: status.configured === true,
        status: status.status,
        liveEnabled: status.liveEnabled === true,
        errors: status.errors || [],
        label: status.label,
        source: status.source
      };
      provenance.sources.channel = status.source;
    }
    if (!channelState) missing.push('channel');

    let contentState = null;
    if (overrides.content) {
      contentState = { content: overrides.content, template: null, facts: {}, warnings: [], sendAttempted: false, requiresApproval: true };
      assertNoInventedNumbers(overrides.content, productState.product, productState.offer?.verified ? productState.offer : null);
    } else if (channelState && audienceState && !missing.includes('product')) {
      try {
        contentState = contentStudio.draft({
          channel: channelState.code,
          product: productState.product,
          audience: audienceState,
          goal: intent.goal || 'sales',
          offer: productState.offer,
          templateId: overrides.templateId || null
        });
        warnings.push(...(contentState.warnings || []));
      } catch (error) {
        missing.push('content');
        warnings.push(`تعذر إنشاء المحتوى: ${error.message}`);
      }
    }

    let analysis = null;
    if (audienceState && channelState && contentState) {
      analysis = await audienceIntelligence.analyze({
        audience: audienceState,
        channel: channelState.code,
        accountId: channelState.accountId,
        message: contentState.content,
        employeeId
      });
      if (!analysis.available) {
        missing.push('preflight');
        warnings.push(`تعذر تشغيل ما قبل الإرسال: ${analysis.reason}`);
      } else {
        audienceState = {
          ...audienceState,
          eligible: analysis.eligible,
          eligibleCount: analysis.eligibleCount,
          excludedCount: analysis.excludedCount,
          excluded: analysis.excluded,
          consent: analysis.consent,
          preflightId: analysis.preflight.id,
          snapshotId: analysis.snapshotId,
          readiness: analysis.readiness,
          source: analysis.source
        };
        provenance.sources.preflight = analysis.source;
        const blocking = readinessForMode(analysis.readiness, mode);
        if (!blocking.ready) {
          missing.push(...blocking.blockers.map((blocker) => `preflight:${blocker}`));
          warnings.push(...blocking.blockers);
        }
      }
    }

    if (audienceState && audienceState.eligibleCount > maxRecipients) {
      missing.push('audience:max_recipients');
      warnings.push(`عدد المستلمين ${audienceState.eligibleCount} يتجاوز الحد ${maxRecipients}`);
    }

    const statuses = audienceState?.summary?.dataStatus || {};
    const statusKeys = Object.keys(statuses).filter((key) => Number(statuses[key]) > 0);
    provenance.dataStatus = statusKeys.length === 1 ? statusKeys[0] : (statusKeys.length ? 'mixed' : 'unknown');
    provenance.sources.sales = 'Laravel on demand';

    const plan = {
      summary: planSummary({ intent, audience: audienceState, channel: channelState, product: productState.product }),
      mode,
      schedule: intent.schedule || null,
      warnings: [...new Set(warnings)],
      offerStatus: productState.offer?.status || null,
      approvalRequired: true,
      aiApproved: false,
      sendAttempted: false
    };
    const state = missing.length ? STATES.NEEDS_CLARIFICATION : STATES.READY_FOR_REVIEW;
    return { plan, intent, audience: audienceState, product: productState, content: contentState, channel: channelState, missing: [...new Set(missing)], provenance, state };
  }

  function insertPlan({ sessionId, requestText, data, employeeId }) {
    const at = now();
    db.run(`INSERT INTO marketing_ai_plans
      (session_id, state, goal, request_text, intent_json, plan_json, audience_json, product_json, content_json, channel_json, missing_json, provenance_json, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
      sessionId, data.state, data.intent.goal || null, requestText || '', JSON.stringify(data.intent), JSON.stringify(data.plan),
      JSON.stringify(data.audience || {}), JSON.stringify(data.product || {}), JSON.stringify(data.content || {}),
      JSON.stringify(data.channel || {}), JSON.stringify(data.missing), JSON.stringify(data.provenance), employeeId || null, at, at
    ]);
    return get(db.lastId());
  }

  function updatePlanRow(id, data, employeeId, { keepApprovals = false } = {}) {
    const at = now();
    const values = [
      data.state, data.intent.goal || null, JSON.stringify(data.intent), JSON.stringify(data.plan),
      JSON.stringify(data.audience || {}), JSON.stringify(data.product || {}), JSON.stringify(data.content || {}),
      JSON.stringify(data.channel || {}), JSON.stringify(data.missing), JSON.stringify(data.provenance), at, Number(id)
    ];
    if (keepApprovals) {
      db.run(`UPDATE marketing_ai_plans SET state=?, goal=?, intent_json=?, plan_json=?, audience_json=?, product_json=?, content_json=?, channel_json=?, missing_json=?, provenance_json=?, updated_at=? WHERE id=?`, values);
    } else {
      db.run(`UPDATE marketing_ai_plans SET state=?, goal=?, intent_json=?, plan_json=?, audience_json=?, product_json=?, content_json=?, channel_json=?, missing_json=?, provenance_json=?, approval_fingerprint=NULL, approval_expires_at=NULL, approved_by=NULL, approved_at=NULL, content_approved_by=NULL, content_approved_at=NULL, live_confirmed_by=NULL, live_confirmed_at=NULL, live_fingerprint=NULL, updated_at=? WHERE id=?`,
        [...values.slice(0, 10), at, Number(id)]);
    }
    audit(id, keepApprovals ? 'plan.rebuilt' : 'plan.updated', 'employee', employeeId, { state: data.state, missing: data.missing });
    return get(id);
  }

  async function createPlan({ text = '', sessionId = 'default', employeeId = null, overrides = {} } = {}) {
    const session = sessionIdOf(sessionId);
    const context = marketingContext.get(session);
    const previous = context.planId ? get(context.planId) : null;
    const parsed = parseMarketingRequest(text, { plan: previous });
    if (parsed.kind === 'follow_up') {
      return { kind: 'follow_up', action: parsed.action, planId: parsed.planId, plan: get(parsed.planId), requiresExplicitApproval: true };
    }
    if (parsed.kind !== 'campaign') {
      return { kind: parsed.kind || 'unknown', missing: parsed.missing || ['goal'], clarification: 'حدد الهدف والجمهور والقناة قبل إنشاء الخطة.', sendAttempted: false };
    }
    const intent = mergeIntent(previous?.intent || {}, parsed, overrides);
    const data = await buildPlanData({ intent, previous: null, employeeId, requestText: text, overrides });
    const plan = insertPlan({ sessionId: session, requestText: text, data, employeeId });
    audit(plan.id, 'plan.created', 'ai', null, { state: plan.state, missing: plan.missing, sessionId: session, aiApproved: false });
    marketingContext.set(session, { planId: plan.id, lastText: text, updatedAt: now() });
    return { kind: 'campaign', plan, sendAttempted: false };
  }

  async function updatePlan(id, patch = {}, employeeId = null) {
    const current = get(id);
    const intent = mergeIntent(current.intent, {}, {
      audience: patch.audience || current.intent.audience,
      channel: patch.channel || current.intent.channel,
      goal: patch.goal || current.intent.goal,
      productQuery: patch.productQuery || current.intent.productQuery,
      offer: patch.offer || current.intent.offer,
      schedule: patch.schedule || current.intent.schedule
    });
    const data = await buildPlanData({
      intent, previous: current, employeeId, requestText: current.requestText,
      overrides: { mode: patch.mode || current.mode, content: patch.content || null, templateId: patch.templateId || null, accountId: patch.accountId || null }
    });
    return updatePlanRow(id, data, employeeId, { keepApprovals: false });
  }

  async function clarify(id, text, employeeId = null) {
    const current = get(id);
    const parsed = parseMarketingRequest(text, { plan: current });
    const intent = mergeIntent(current.intent, parsed, {});
    const data = await buildPlanData({ intent, previous: current, employeeId, requestText: `${current.requestText || ''}\n${text}`.trim(), overrides: { mode: current.mode } });
    audit(id, 'plan.clarified', 'employee', employeeId, { text });
    return updatePlanRow(id, data, employeeId, { keepApprovals: false });
  }

  function submit(id, employeeId = null) {
    const current = get(id);
    assertTransition(current.state, STATES.AWAITING_APPROVAL);
    db.run('UPDATE marketing_ai_plans SET state=?, updated_at=? WHERE id=?', [STATES.AWAITING_APPROVAL, now(), current.id]);
    audit(current.id, 'plan.submitted', 'employee', employeeId, { state: STATES.AWAITING_APPROVAL });
    return get(id);
  }

  function requireState(current, state, message) {
    if (current.state !== state) throw badRequest(message || `الحالة الحالية ${current.state} لا تسمح بهذا الإجراء`);
  }

  function maybeApprove(current, employeeId) {
    if (!current.approvedBy || !current.contentApprovedBy) {
      db.run('UPDATE marketing_ai_plans SET state=?, updated_at=? WHERE id=?', [STATES.AWAITING_APPROVAL, now(), current.id]);
      return get(current.id);
    }
    const fingerprint = currentFingerprint(current);
    const expiresAt = new Date(Date.now() + approvalTtlMinutes * 60000).toISOString();
    db.run('UPDATE marketing_ai_plans SET state=?, approval_fingerprint=?, approval_expires_at=?, live_confirmed_by=NULL, live_confirmed_at=NULL, live_fingerprint=NULL, updated_at=? WHERE id=?',
      [STATES.APPROVED, fingerprint, expiresAt, now(), current.id]);
    audit(current.id, 'plan.approved', 'employee', employeeId, { fingerprint, expiresAt, aiApproved: false });
    return get(current.id);
  }

  function approvePlan(id, employeeId) {
    const employee = requireEmployee(employeeId);
    const current = get(id);
    requireState(current, STATES.AWAITING_APPROVAL, 'أرسل الخطة للاعتماد أولًا');
    const at = now();
    db.run('UPDATE marketing_ai_plans SET approved_by=?, approved_at=?, updated_at=? WHERE id=?', [employee, at, at, current.id]);
    audit(current.id, 'plan.plan_approved', 'employee', employee, { stage: 'plan' });
    return maybeApprove(get(id), employee);
  }

  function approveContent(id, employeeId) {
    const employee = requireEmployee(employeeId);
    const current = get(id);
    requireState(current, STATES.AWAITING_APPROVAL, 'أرسل الخطة للاعتماد أولًا');
    if (!readinessForMode(current.audience?.readiness, current.mode).ready) throw badRequest('ما قبل الإرسال غير جاهز؛ لا يمكن اعتماد المحتوى والجمهور');
    const at = now();
    db.run('UPDATE marketing_ai_plans SET content_approved_by=?, content_approved_at=?, updated_at=? WHERE id=?', [employee, at, at, current.id]);
    audit(current.id, 'plan.content_approved', 'employee', employee, { stage: 'content_audience_channel' });
    return maybeApprove(get(id), employee);
  }

  function confirmation(id) {
    const current = get(id);
    return {
      planId: current.id,
      approvalFingerprint: currentFingerprint(current),
      approvalExpiresAt: current.approvalExpiresAt,
      state: current.state,
      mode: current.mode,
      channel: current.channel?.code || null,
      audience: current.audience?.label || null,
      eligibleCount: current.audience?.eligibleCount || 0,
      content: current.content?.content || null,
      product: current.product?.product || null,
      offer: current.product?.offer || null,
      approvedBy: current.approvedBy,
      contentApprovedBy: current.contentApprovedBy,
      liveConfirmedBy: current.liveConfirmedBy,
      warning: 'الاعتماد لا يمنح إذن الإرسال. الإرسال الحي يتطلب تأكيدًا مستقلًا، والذكاء الاصطناعي لا يعتمد أي موافقة.',
      aiApproved: false,
      sendAttempted: false
    };
  }

  function confirmLive(id, { confirmLive = false, approvalFingerprint: supplied = null } = {}, employeeId) {
    const employee = requireEmployee(employeeId);
    const current = get(id);
    requireState(current, STATES.APPROVED, 'اعتمد الخطة والمحتوى أولًا');
    const fingerprint = currentFingerprint(current);
    assertApprovals(current, fingerprint);
    if (current.mode !== 'live') throw badRequest('وضع الخطة تجريبي؛ لا يحتاج تأكيد إرسال حي');
    if (confirmLive !== true || supplied !== fingerprint) throw badRequest('تأكيد صريح مستقل للإرسال الحي والبصمة الحالية مطلوبان');
    const at = now();
    db.run('UPDATE marketing_ai_plans SET live_confirmed_by=?, live_confirmed_at=?, live_fingerprint=?, updated_at=? WHERE id=?', [employee, at, fingerprint, at, current.id]);
    audit(current.id, 'plan.live_confirmed', 'employee', employee, { fingerprint });
    return get(current.id);
  }

  async function execute(id, employeeId) {
    const employee = requireEmployee(employeeId);
    let current = get(id);
    if (['executing', 'completed'].includes(current.state) && current.executionKey) {
      const key = `marketing-ai:${current.id}:${current.approvalFingerprint}`;
      if (current.executionKey === key) return { deduplicated: true, plan: current, taskId: current.executionTaskId, result: current.result };
      throw badRequest('سبق تنفيذ الخطة ببصمة مختلفة؛ أنشئ خطة جديدة');
    }
    requireState(current, STATES.APPROVED, 'الخطة غير معتمدة للتنفيذ');
    let fingerprint = currentFingerprint(current);
    assertApprovals(current, fingerprint);
    if (current.mode === 'live') assertLiveConfirmation(current, fingerprint);
    if (!marketingTasks) throw badRequest('نظام الحملات الحالي غير متاح');

    let freshAudience = current.audience;
    if (current.intent?.audience) {
      const built = await audienceIntelligence.build(current.intent.audience);
      if (!built.available) throw badRequest(`تعذر تحديث الجمهور من Laravel: ${built.reason}`);
      freshAudience = { ...current.audience, ...built.audience, eligible: [], eligibleCount: 0, readiness: { ready: false, blockers: ['preflight_not_run'] } };
    }
    let freshProduct = current.product;
    if (current.product?.product?.id) {
      try {
        const raw = await store.getProduct(Number(current.product.product.id));
        const product = productIntelligence.mapProduct(raw);
        freshProduct = { ...current.product, product, available: true, query: current.product.query || product.name };
        freshProduct.offer = productIntelligence.verifyOffer(product, current.product.offer);
      } catch (error) {
        throw badRequest(`تعذر تحديث المنتج من Laravel: ${error.message}`);
      }
    }

    const analysis = await audienceIntelligence.analyze({
      audience: freshAudience,
      channel: current.channel?.code,
      accountId: current.channel?.accountId || null,
      message: current.content?.content || {},
      employeeId: employee
    });
    const readiness = readinessForMode(analysis.readiness, current.mode);
    if (!analysis.available || !readiness.ready) throw badRequest(`ما قبل الإرسال غير جاهز: ${readiness.blockers.join('، ')}`);
    if (analysis.eligibleCount > maxRecipients) throw badRequest(`عدد المستلمين ${analysis.eligibleCount} يتجاوز الحد ${maxRecipients}`);
    const refreshed = {
      ...current,
      product: freshProduct,
      audience: { ...freshAudience, eligible: analysis.eligible, eligibleCount: analysis.eligibleCount, preflightId: analysis.preflight.id, snapshotId: analysis.snapshotId }
    };
    fingerprint = currentFingerprint(refreshed);
    if (fingerprint !== current.approvalFingerprint) {
      db.run(`UPDATE marketing_ai_plans SET state=?, audience_json=?, product_json=?, approval_fingerprint=NULL, approval_expires_at=NULL, approved_by=NULL, approved_at=NULL, content_approved_by=NULL, content_approved_at=NULL, live_confirmed_by=NULL, live_confirmed_at=NULL, live_fingerprint=NULL, updated_at=? WHERE id=?`,
        [STATES.DRAFT, JSON.stringify(refreshed.audience), JSON.stringify(freshProduct), now(), current.id]);
      audit(current.id, 'plan.invalidated_by_laravel_change', 'system', null, { previousFingerprint: current.approvalFingerprint, currentFingerprint: fingerprint });
      throw badRequest('تغيرت بيانات الجمهور أو المنتج أو المخزون في Laravel؛ أُبطلت الموافقة وأعيدت الخطة إلى المسودة');
    }
    assertApprovals(current, fingerprint);
    if (current.mode === 'live') assertLiveConfirmation(current, fingerprint);

    const executionKey = `marketing-ai:${current.id}:${fingerprint}`;
    const existing = db.get('SELECT * FROM marketing_ai_plans WHERE execution_key=?', [executionKey]);
    if (existing) return { deduplicated: true, plan: normalize(existing), taskId: existing.execution_task_id, result: parseJson(existing.result_json) };

    const task = await marketingTasks.create({
      preflightId: analysis.preflight.id,
      message: current.content.content,
      channel: current.channel.code,
      accountId: current.channel.accountId || null,
      mode: current.mode,
      serviceType: 'campaign',
      provenance: current.provenance,
      scheduledAt: current.schedule?.at || null
    }, employee);
    const approvedTask = marketingTasks.approve(task.id, employee);
    if (current.mode === 'live') marketingTasks.confirmLive(task.id, { confirmLive: true, approvalFingerprint: approvedTask.fingerprint }, employee);
    const queued = marketingTasks.enqueue(task.id, employee);
    const result = { taskId: task.id, jobId: queued.job?.id || null, mode: current.mode, sendAttempted: false, note: 'أُدرجت المهمة في نظام الحملات الحالي؛ الإرسال الفعلي ينفذه العامل وليس محرك الذكاء الاصطناعي.' };
    db.run('UPDATE marketing_ai_plans SET state=?, execution_task_id=?, execution_key=?, result_json=?, updated_at=? WHERE id=?',
      [STATES.EXECUTING, task.id, executionKey, JSON.stringify(result), now(), current.id]);
    audit(current.id, 'plan.queued', 'employee', employee, { taskId: task.id, jobId: queued.job?.id || null, mode: current.mode, fingerprint });
    return { deduplicated: false, plan: get(current.id), task: queued.task, job: queued.job, result };
  }

  function syncExecution(id, employeeId = null) {
    const current = get(id);
    if ([STATES.COMPLETED, STATES.CANCELLED].includes(current.state)) return current;
    if (!current.executionTaskId || !marketingTasks) return current;
    const task = marketingTasks.get(current.executionTaskId);
    const mapped = {
      completed: STATES.COMPLETED,
      failed: STATES.FAILED,
      partially_succeeded: STATES.FAILED,
      uncertain: STATES.FAILED,
      cancelled: STATES.FAILED
    }[task.status] || (['queued', 'running', 'scheduled', 'approved'].includes(task.status) ? STATES.EXECUTING : current.state);
    if (mapped !== current.state) {
      assertTransition(current.state, mapped);
      const result = { ...current.result, taskStatus: task.status, taskResult: task.result || null, syncedAt: now() };
      db.run('UPDATE marketing_ai_plans SET state=?, result_json=?, updated_at=? WHERE id=?', [mapped, JSON.stringify(result), now(), current.id]);
      audit(current.id, 'plan.execution_synced', 'system', employeeId, { taskId: task.id, taskStatus: task.status, state: mapped });
    }
    return get(current.id);
  }

  function cancel(id, employeeId = null) {
    const current = get(id);
    if ([STATES.COMPLETED, STATES.CANCELLED].includes(current.state)) throw badRequest('الخطة منتهية أو ملغاة');
    assertTransition(current.state, STATES.CANCELLED);
    if (current.executionTaskId && marketingTasks) {
      try { marketingTasks.cancel(current.executionTaskId, employeeId); } catch { /* terminal task */ }
    }
    db.run('UPDATE marketing_ai_plans SET state=?, updated_at=? WHERE id=?', [STATES.CANCELLED, now(), current.id]);
    audit(current.id, 'plan.cancelled', 'employee', employeeId, {});
    return get(current.id);
  }

  function clonePlan(id, employeeId = null) {
    const source = get(id);
    const at = now();
    const state = source.missing?.length ? STATES.NEEDS_CLARIFICATION : STATES.READY_FOR_REVIEW;
    db.run(`INSERT INTO marketing_ai_plans
      (session_id, state, goal, request_text, intent_json, plan_json, audience_json, product_json, content_json, channel_json, missing_json, provenance_json, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
      source.sessionId, state, source.goal, source.requestText, JSON.stringify(source.intent),
      JSON.stringify({ ...source.plan, warnings: [...(source.warnings || []), 'نسخة جديدة من خطة سابقة؛ الموافقات القديمة غير مفعّلة.'] }),
      JSON.stringify(source.audience), JSON.stringify(source.product), JSON.stringify(source.content),
      JSON.stringify(source.channel), JSON.stringify(source.missing), JSON.stringify(source.provenance), employeeId || null, at, at
    ]);
    const newId = db.lastId();
    audit(newId, 'plan.cloned', 'employee', employeeId, { sourcePlanId: source.id });
    return get(newId);
  }

  function understand({ text, sessionId = 'default' } = {}) {
    const session = sessionIdOf(sessionId);
    const context = marketingContext.get(session);
    const plan = context.planId ? get(context.planId) : null;
    return { ...parseMarketingRequest(text, { plan }), context: { sessionId: session, planId: plan?.id || null } };
  }

  function context(sessionId = 'default') {
    const session = sessionIdOf(sessionId);
    const stored = marketingContext.get(session);
    return { sessionId: session, ...stored, plan: stored.planId ? get(stored.planId) : null };
  }

  function capabilities() {
    return {
      engine: 'Alalamia Marketing AI Engine v1.0',
      components: ['planner', 'data-intelligence', 'audience-intelligence', 'product-intelligence', 'content-studio', 'channel-intelligence', 'performance', 'optimizer', 'context', 'policies'],
      phases: [
        { phase: 1, name: 'engine, Arabic intent, context, planner, Laravel grounding' },
        { phase: 2, name: 'audience, product, sales and channel intelligence' },
        { phase: 3, name: 'content studio and templates' },
        { phase: 4, name: 'performance analytics and reports' },
        { phase: 5, name: 'optimizer, recommendations and experiments' }
      ],
      guarantees: [
        'AI never sends and never approves',
        'live execution requires plan approval, content approval and independent live confirmation',
        'approval fingerprint invalidates on audience/content/product/channel/mode change',
        'opt-out and eligibility are enforced by preflight, not by AI',
        'accepted is not delivered'
      ],
      limits: { approvalTtlMinutes, maxRecipients, defaultMode, sendAttempted: false }
    };
  }

  async function intelligence({ days = 7, productQuery = null, lowStockThreshold = 5 } = {}) {
    const [sales, products, channels, lowStock] = await Promise.all([
      dataIntelligence.sales({ days }),
      productQuery ? productIntelligence.search(productQuery, 10) : Promise.resolve({ available: true, items: [], source: 'Laravel' }),
      Promise.resolve(channelIntelligence.recommend()),
      dataIntelligence.lowStock({ threshold: lowStockThreshold, limit: 20 })
    ]);
    return { sales, products, channels, lowStock, optimizer: optimizer.recommend({ performance: sales }) };
  }

  return {
    createPlan, updatePlan, clarify, submit, approvePlan, approveContent, confirmation, confirmLive, execute, syncExecution, cancel, clonePlan,
    get, list, decisions, understand, context, capabilities, intelligence, currentFingerprint,
    dataIntelligence, productIntelligence, audienceIntelligence, contentStudio, channelIntelligence, performance, optimizer
  };
}

module.exports = { createMarketingAiEngine };
