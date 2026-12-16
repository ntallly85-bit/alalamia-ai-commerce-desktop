'use strict';

const { badRequest } = require('../../shared/errors');

const SAFE_MODES = new Set(['mock', 'dry_run']);

function createFcmSender({ logs, mode = 'mock', allowLive = false } = {}) {
  const configuredMode = String(mode || 'mock').toLowerCase();
  if (!SAFE_MODES.has(configuredMode) && !(configuredMode === 'live' && allowLive === true)) {
    throw badRequest('وضع FCM غير مسموح؛ استخدم mock أو dry_run');
  }

  function send(plan, { dryRun = configuredMode !== 'live' } = {}) {
    if (!plan || typeof plan !== 'object') throw badRequest('خطة FCM مطلوبة');
    if (plan.approvalStatus !== 'approved') throw badRequest('إرسال FCM يتطلب موافقة الخطة أولًا');
    const requestedLive = configuredMode === 'live' && dryRun === false;
    if (requestedLive && allowLive !== true) throw badRequest('الإرسال الحقيقي لـ FCM معطل');

    const result = {
      provider: requestedLive ? 'fcm-live-disabled' : 'mock-fcm',
      mode: requestedLive ? 'live' : (configuredMode === 'dry_run' || dryRun ? 'dry_run' : 'mock'),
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

  return { send, mode: configuredMode, liveEnabled: configuredMode === 'live' && allowLive === true };
}

module.exports = { createFcmSender };
