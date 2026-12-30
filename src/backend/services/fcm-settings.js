'use strict';

const fs = require('fs');
const { badRequest } = require('../../shared/errors');

const MODES = ['mock', 'dry_run', 'live'];

// إعدادات إشعارات Firebase لعملاء المتجر: تُحفظ في config.json وتُطبّق فورًا دون إعادة تشغيل.
// التوكنات ملك لعملاء المتجر في Laravel Notification Center، وليست لتطبيق الإدارة.
function createFcmSettingsService({ db, sender, config, logs, bridgeReady = false, store = null, storeCustomers = null } = {}) {
  const file = config.__localFile;

  function readLocal() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
  }

  function snapshot() {
    const state = sender.config();
    return {
      ...state,
      modes: MODES,
      bridgeReady: bridgeReady === true,
      ready: bridgeReady === true,
      liveActive: state.mode === 'live' && state.liveEnabled === true,
      configFile: file
    };
  }

  // فحص توكنات عملاء المتجر عبر الجسر: عيّنة من العملاء المسجلين فقط.
  async function probe({ limit = 25 } = {}) {
    if (!bridgeReady || !store?.customerNotificationTargets) throw badRequest('جسر المتجر غير مهيأ لفحص توكنات العملاء');
    if (!storeCustomers?.list) throw badRequest('قائمة عملاء المتجر غير متاحة');
    const size = Math.min(50, Math.max(1, Number(limit) || 25));
    const page = await storeCustomers.list({ page: 1, pageSize: size, registeredOnly: true, force: true });
    const customers = (page.items || []).filter((item) => Number.isInteger(Number(item.id)) && Number(item.id) > 0);
    if (!customers.length) return { checked: 0, withTokens: 0, eligible: 0, customers: [] };
    const data = await store.customerNotificationTargets(customers.map((item) => Number(item.id)));
    const targets = Array.isArray(data?.targets) ? data.targets : [];
    const byId = new Map(targets.map((target) => [Number(target.customer_id), target]));
    const rows = customers.map((item) => {
      const target = byId.get(Number(item.id)) || {};
      return {
        customerId: Number(item.id),
        name: item.name || '',
        tokenCount: Number(target.token_count) || 0,
        eligible: target.eligible === true,
        tokenStatus: target.token_status || 'unknown'
      };
    });
    return {
      checked: rows.length,
      withTokens: rows.filter((row) => row.tokenCount > 0).length,
      eligible: rows.filter((row) => row.eligible).length,
      customers: rows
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

  return { snapshot, update, probe };
}

module.exports = { createFcmSettingsService, FCM_MODES: MODES };
