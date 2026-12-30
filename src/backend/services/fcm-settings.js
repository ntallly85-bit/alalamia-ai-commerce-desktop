'use strict';

const fs = require('fs');
const { badRequest } = require('../../shared/errors');

const MODES = ['mock', 'dry_run', 'live'];

// إعدادات إشعارات Firebase: تُحفظ في config.json المحلي وتُطبّق فورًا دون إعادة تشغيل.
function createFcmSettingsService({ db, sender, config, logs, bridgeReady = false } = {}) {
  const file = config.__localFile;

  function readLocal() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
  }

  function tokenCount() {
    const row = db.get("SELECT COUNT(*) AS n FROM android_device_push_tokens t JOIN android_devices d ON d.id = t.device_id WHERE d.status='active' AND d.approval_status='approved'");
    return Number(row?.n) || 0;
  }

  function snapshot() {
    const state = sender.config();
    const tokens = tokenCount();
    return {
      ...state,
      modes: MODES,
      bridgeReady: bridgeReady === true,
      pushTokens: tokens,
      ready: bridgeReady === true && tokens > 0,
      liveActive: state.mode === 'live' && state.liveEnabled === true,
      configFile: file
    };
  }

  function update({ mode, allowLive } = {}, employeeId = null) {
    if (mode !== undefined && !MODES.includes(String(mode))) throw badRequest('وضع FCM غير مسموح؛ استخدم mock أو dry_run أو live');
    if (allowLive !== undefined && typeof allowLive !== 'boolean') throw badRequest('allowLive يجب أن يكون صحيحًا أو خطأً');
    const next = sender.setConfig({ mode: mode === undefined ? sender.mode : mode, allowLive });
    const local = readLocal();
    local.notifications = { ...(local.notifications || {}), fcm: { mode: next.mode, allowLive: next.liveEnabled } };
    try {
      fs.writeFileSync(file, JSON.stringify(local, null, 2));
    } catch (error) {
      sender.setConfig(next);
      throw badRequest(`تعذر حفظ إعدادات Firebase: ${error.message}`);
    }
    logs?.info('fcm_settings', 'تحديث إعدادات إشعارات Firebase', { mode: next.mode, liveEnabled: next.liveEnabled, employeeId });
    return snapshot();
  }

  return { snapshot, update };
}

module.exports = { createFcmSettingsService, FCM_MODES: MODES };
