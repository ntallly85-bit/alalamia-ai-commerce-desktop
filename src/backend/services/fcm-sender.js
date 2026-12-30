'use strict';

const { badRequest } = require('../../shared/errors');

const SAFE_MODES = new Set(['mock', 'dry_run', 'live']);

function createFcmSender({ logs, mode = 'mock', allowLive = false, store } = {}) {
  // الوضع قابل للتغيير وقت التشغيل من لوحة التحكم دون إعادة تشغيل الخادم.
  const state = { mode: 'mock', liveEnabled: false };

  function setConfig({ mode: nextMode = state.mode, allowLive: nextAllowLive } = {}) {
    const clean = String(nextMode || 'mock').toLowerCase();
    if (!SAFE_MODES.has(clean)) throw badRequest('وضع FCM غير مسموح؛ استخدم mock أو dry_run أو live');
    const allow = nextAllowLive === undefined ? state.liveEnabled : nextAllowLive === true;
    state.mode = clean;
    state.liveEnabled = clean === 'live' && allow === true;
    return config();
  }

  function config() {
    return { mode: state.mode, liveEnabled: state.liveEnabled, allowLive: state.liveEnabled };
  }

  setConfig({ mode, allowLive });

  function reject(message) {
    return Object.assign(badRequest(message), { uncertain: false, retryable: false, sendAttempted: false });
  }

  async function sendLive(plan) {
    // Keep local simulation synchronous; only the provider path is asynchronous.
    const result = await store.sendFcmCampaign({
      customerIds: plan.audience?.customerIds || plan.customerIds || [],
      title: plan.title, body: plan.body, data: plan.data || {},
      planId: plan.planId ?? plan.plan_id ?? plan.id,
      campaignId: plan.campaignId ?? plan.campaign_id ?? plan.id,
      correlationId: plan.correlationId ?? plan.correlation_id,
      idempotencyKey: plan.idempotencyKey,
      approvedBy: plan.approvedBy ?? plan.approved_by,
      approvedAt: plan.approvedAt ?? plan.approved_at,
      liveConfirmedBy: plan.liveConfirmedBy,
      liveConfirmedAt: plan.liveConfirmedAt
    });
    logs?.info('fcm_sender', 'تنفيذ FCM حقيقي عبر Laravel Bridge', {
      planId: plan.planId ?? plan.plan_id ?? plan.id ?? null,
      correlationId: result?.correlationId || null,
      provider: result?.provider, successes: result?.successes, failures: result?.failures
    });
    return result;
  }

  function send(plan, { dryRun = state.mode === 'dry_run' || (state.mode === 'live' && !state.liveEnabled) } = {}) {
    if (!plan || typeof plan !== 'object') throw reject('خطة FCM مطلوبة');
    if (plan.approvalStatus !== 'approved') throw reject('إرسال FCM يتطلب موافقة الخطة أولًا');
    if (dryRun === false && state.mode === 'live') {
      if (!state.liveEnabled) throw reject('الإرسال الحقيقي يتطلب allowLive=true صراحةً');
      if (!store?.sendFcmCampaign) throw reject('مسار الإرسال الحقيقي عبر الجسر غير مهيأ');
      return sendLive(plan);
    }
    const result = {
      provider: 'mock-fcm',
      mode: state.mode === 'dry_run' || state.mode === 'live' || dryRun === true ? 'dry_run' : 'mock',
      sendAttempted: false,
      acceptedByProvider: false,
      delivered: false,
      wouldTarget: Number(plan.tokenCount) || 0,
      successes: 0,
      failures: 0,
      note: 'محاكاة محلية؛ لم يتم الاتصال بـ Firebase ولم تُرسل رسالة.'
    };
    logs?.info('fcm_sender', 'تنفيذ FCM آمن دون اتصال خارجي', {
      planId: plan.id || null,
      mode: result.mode,
      wouldTarget: result.wouldTarget
    });
    return result;
  }

  return {
    send, setConfig, config,
    get mode() { return state.mode; },
    get liveEnabled() { return state.liveEnabled; }
  };
}

module.exports = { createFcmSender };
