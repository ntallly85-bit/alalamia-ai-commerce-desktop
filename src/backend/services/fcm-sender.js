'use strict';

const { badRequest } = require('../../shared/errors');

const SAFE_MODES = new Set(['mock', 'dry_run']);

function createFcmSender({ logs, mode = 'mock' } = {}) {
  const configuredMode = String(mode || 'mock').toLowerCase();
  if (!SAFE_MODES.has(configuredMode)) {
    throw badRequest('وضع FCM غير مسموح؛ استخدم mock أو dry_run');
  }

  function send(plan, { dryRun = configuredMode !== 'live' } = {}) {
    if (!plan || typeof plan !== 'object') throw badRequest('خطة FCM مطلوبة');
    if (plan.approvalStatus !== 'approved') throw badRequest('إرسال FCM يتطلب موافقة الخطة أولًا');
    const result = {
      provider: 'mock-fcm',
      mode: configuredMode === 'dry_run' || dryRun ? 'dry_run' : 'mock',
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

  return { send, mode: configuredMode, liveEnabled: false };
}

module.exports = { createFcmSender };
