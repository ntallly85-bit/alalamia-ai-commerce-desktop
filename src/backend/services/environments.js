'use strict';

const os = require('os');
const { AppError, ERROR_CODES } = require('../../shared/errors');

const FRESH_MS = 5 * 60 * 1000;
const TERMUX_PREFIX = 'termux-worker/';
const WINDOWS_PREFIX = 'windows-agent/';

function parseJson(value, fallback = null) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function normalizeArabic(text) {
  return String(text || '')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[إأآا]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Reports the execution environments that really exist on this installation.
 * Nothing is advertised as available without a registered worker, device or
 * bridge configuration behind it.
 */
function createEnvironmentsService({ db, admin, aiSettings, ssh, bridgeStatus, listCapabilities, agent }) {
  function capabilityList() {
    try { return listCapabilities?.() || []; } catch { return []; }
  }

  function capabilitiesFor(executor) {
    return capabilityList()
      .filter((item) => {
        if (executor === 'termux') return String(item.id).startsWith('worker.termux.');
        if (executor === 'android') return String(item.id).startsWith('device.');
        if (executor === 'ssh') return String(item.id).startsWith('ssh.');
        if (executor === 'windows') return String(item.id).startsWith('windows.');
        if (executor === 'desktop') return !String(item.id).startsWith('device.') && !String(item.id).startsWith('worker.termux.') && !String(item.id).startsWith('ssh.') && !String(item.id).startsWith('windows.');
        return false;
      })
      .map((item) => ({ id: item.id, name: item.name, risk: item.risk, approval: item.approval, available: item.available !== false }));
  }

  function registeredDevices() {
    return db.all(`SELECT id, device_uuid, device_name, platform, app_version, os_version, status, approval_status,
      last_seen_at, updated_at FROM android_devices ORDER BY id ASC`)
      .filter((row) => row.status === 'active' && row.approval_status === 'approved');
  }

  function lastResult(deviceId, capability) {
    const row = db.get(`SELECT result, finished_at, error FROM android_commands
      WHERE device_id = ? AND capability = ? AND status = 'succeeded'
      ORDER BY finished_at DESC LIMIT 1`, [Number(deviceId), capability]);
    return row ? { data: parseJson(row.result), at: row.finished_at } : null;
  }

  function freshTimestamp(value) {
    if (!value) return false;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && Date.now() - parsed <= FRESH_MS;
  }

  function presence(row) {
    if (!row.last_seen_at) return 'unknown';
    return Date.now() - Date.parse(row.last_seen_at) <= FRESH_MS ? 'fresh' : 'stale';
  }

  function termuxEnvironment() {
    const rows = registeredDevices().filter((row) => String(row.app_version || '').startsWith(TERMUX_PREFIX));
    const items = rows.map((row) => {
      const status = lastResult(row.id, 'worker.termux.status');
      const data = status?.data?.data || null;
      return {
        id: row.id,
        name: row.device_name,
        appVersion: row.app_version,
        osVersion: row.os_version || null,
        lastSeenAt: row.last_seen_at || null,
        presence: presence(row),
        connected: presence(row) === 'fresh',
        runtime: data?.runtime || null,
        platform: data?.platform || null,
        architecture: data?.architecture || null,
        home: data?.home || null,
        cwd: data?.cwd || null,
        tools: data?.tools || null,
        homeDirectories: Array.isArray(data?.homeDirectories) ? data.homeDirectories.slice(0, 20) : [],
        statusCheckedAt: status?.at || null,
        projectRoots: Array.isArray(data?.homeDirectories) ? data.homeDirectories.slice(0, 20) : []
      };
    });
    return {
      id: 'termux',
      name: 'Termux / Android Shell',
      description: 'عامل Termux معتمد ينفذ القدرات المسجلة فقط (حالة النظام وفحص ملفات المشروع) دون Shell عام.',
      executor: 'termux',
      available: items.length > 0,
      connected: items.some((item) => item.connected),
      reason: items.length
        ? (items.some((item) => item.connected) ? null : 'عامل Termux مسجل لكنه غير متصل الآن؛ ستنتظر الأوامر حتى يرسل نبضة.')
        : 'لا يوجد عامل Termux معتمد. شغّل scripts/termux-worker.js على الهاتف واعتمده من صفحة أجهزة Android.',
      items,
      capabilities: capabilitiesFor('termux')
    };
  }

  function androidEnvironment() {
    const rows = registeredDevices().filter((row) => !String(row.app_version || '').startsWith(TERMUX_PREFIX)
      && !String(row.app_version || '').startsWith(WINDOWS_PREFIX));
    const items = rows.map((row) => {
      const status = lastResult(row.id, 'device.status');
      const data = status?.data?.data || null;
      return {
        id: row.id,
        name: row.device_name,
        appVersion: row.app_version || null,
        osVersion: row.os_version || null,
        lastSeenAt: row.last_seen_at || null,
        presence: presence(row),
        connected: presence(row) === 'fresh',
        battery: data?.battery || null,
        network: data?.network || null,
        statusCheckedAt: status?.at || null
      };
    });
    return {
      id: 'android',
      name: 'هاتف Android',
      description: 'تطبيق Android المعتمد ينفذ قدرات الجهاز المسجلة (الحالة، فتح تطبيق، SMS).',
      executor: 'android',
      available: items.length > 0,
      connected: items.some((item) => item.connected),
      reason: items.length
        ? (items.some((item) => item.connected) ? null : 'الجهاز مسجل لكن آخر نبضة قديمة؛ قد تتأخر النتائج حتى يتصل.')
        : 'لا يوجد جهاز Android معتمد. سجّل الجهاز واعتمده من صفحة أجهزة Android.',
      items,
      capabilities: capabilitiesFor('android')
    };
  }

  function desktopEnvironment() {
    const items = [{
      id: 'desktop',
      name: 'خدمات سطح المكتب',
      platform: process.platform,
      runtime: process.version,
      host: os.hostname()
    }];
    return {
      id: 'desktop',
      name: 'سطح المكتب (خدمات محلية)',
      description: 'قدرات المتجر وقاعدة البيانات والتقارير تعمل داخل التطبيق نفسه عبر الجسر والخدمات المسجلة.',
      executor: 'desktop',
      available: true,
      connected: true,
      reason: null,
      items,
      capabilities: capabilitiesFor('desktop')
    };
  }

  function windowsEnvironment() {
    const rows = registeredDevices().filter((row) => String(row.app_version || '').startsWith(WINDOWS_PREFIX));
    const items = rows.map((row) => ({
      id: row.id,
      name: row.device_name,
      appVersion: row.app_version,
      lastSeenAt: row.last_seen_at || null,
      presence: presence(row),
      connected: presence(row) === 'fresh'
    }));
    const isWin = process.platform === 'win32';
    if (isWin && !items.length) {
      items.push({
        id: 'windows-local',
        name: 'Windows CMD المحلي',
        appVersion: `windows-local/${process.version}`,
        lastSeenAt: new Date().toISOString(),
        presence: 'fresh',
        connected: true
      });
    }
    return {
      id: 'windows',
      name: 'Windows CMD',
      description: 'تنفيذ أوامر Windows CMD على الجهاز المحلي عبر قدرة windows.exec (يتطلب موافقة صريحة من لوحة التحكم قبل التنفيذ).',
      executor: 'windows',
      available: isWin || items.length > 0,
      connected: items.some((item) => item.connected),
      reason: isWin || items.length
        ? null
        : 'غير متاح: يعمل فقط على نظام Windows.',
      items,
      capabilities: capabilitiesFor('windows')
    };
  }

  function sshEnvironment() {
    const rows = ssh?.list?.() || [];
    const items = rows.map((row) => ({
      id: row.id,
      name: row.name,
      host: row.host,
      port: row.port,
      username: row.username,
      authType: row.authType,
      fingerprint: row.fingerprint,
      fingerprintTrusted: row.fingerprintTrusted,
      enabled: row.enabled,
      allowCustom: row.allowCustom,
      connected: row.enabled && row.status === 'ready' && freshTimestamp(row.lastOkAt),
      status: row.status,
      lastTestAt: row.lastTestAt,
      lastOkAt: row.lastOkAt,
      lastError: row.lastError
    }));
    const enabled = items.filter((item) => item.enabled);
    const connected = enabled.filter((item) => item.connected);
    const untrusted = enabled.filter((item) => item.fingerprint && !item.fingerprintTrusted);
    return {
      id: 'ssh',
      name: 'SSH',
      description: 'تشغيل أوامر تشخيص للقراءة فقط على خوادم معتمدة بعد التحقق من بصمة مفتاح المضيف؛ لا أوامر قبل الموافقة.',
      executor: 'ssh',
      available: enabled.length > 0,
      connected: connected.length > 0,
      reason: enabled.length === 0
        ? (rows.length ? 'كل اتصالات SSH معطّلة. فعّل اتصالًا من إدارة اتصالات SSH.' : 'لا توجد اتصالات SSH محفوظة. أضف اتصالًا واختبره واعتمد بصمة مفتاح المضيف قبل أي تنفيذ.')
        : connected.length > 0 ? null
          : untrusted.length
            ? 'الاتصال موجود لكن بصمة مفتاح المضيف لم تُعتمد بعد؛ اختبر الاتصال ثم اعتمد البصمة.'
            : enabled.some((item) => item.status === 'unknown')
              ? 'الاتصال مسجل ولم يُختبر بعد؛ اختبر الاتصال ثم اعتمد بصمة مفتاح المضيف.'
              : 'لا يوجد اتصال SSH ناجح حديثًا؛ اختبر الاتصال لعرض سبب الفشل.',
      items,
      capabilities: capabilitiesFor('ssh')
    };
  }

  function storeEnvironment() {
    let status = {};
    try { status = bridgeStatus?.() || {}; } catch { status = {}; }
    return {
      id: 'store',
      name: 'جسر المتجر (Laravel)',
      description: 'قراءة المنتجات والطلبات والمبيعات من المتجر عبر الجسر الموقّع.',
      executor: 'desktop',
      available: status.configured === true,
      connected: status.connected === true,
      reason: status.configured !== true
        ? 'جسر المتجر غير مهيأ. أضف عنوان الجسر والسر من صفحة الاتصال والجسر.'
        : status.connected === true ? null : `الجسر مهيأ لكن الاتصال غير ناجح: ${status.lastError || status.stage || 'سبب غير معروف'}`,
      items: [{ id: 'bridge', baseUrl: status.baseUrl || null, keyId: status.keyId || null, stage: status.stage || null, lastSuccessAt: status.lastSuccessAt || null, lastError: status.lastError || null }],
      capabilities: capabilitiesFor('desktop').filter((item) => String(item.id).startsWith('store.'))
    };
  }

  function aiEnvironment() {
    const settings = aiSettings?.get?.() || { enabled: true, provider: 'auto' };
    const providers = (admin?.listAiProviders?.() || []).filter((row) => row.enabled && row.model);
    const primaryId = Number(settings.provider);
    const primary = Number.isInteger(primaryId) ? providers.find((row) => row.id === primaryId) : null;
    let connected = null;
    try {
      const status = agent?.status?.();
      if (status && typeof status.then !== 'function' && Array.isArray(status.providers)) {
        connected = status.providers.some((provider) => provider?.enabled && provider?.ok) === true;
      }
    } catch {
      connected = null;
    }
    return {
      id: 'ai',
      name: 'مزود الذكاء الاصطناعي',
      description: 'تحليل الطلبات وتوليد الردود عبر المزود الرئيسي ثم البدائل المفعّلة.',
      executor: 'desktop',
      available: settings.enabled !== false && providers.length > 0,
      connected,
      reason: settings.enabled === false
        ? 'الذكاء الاصطناعي معطّل من إعدادات الذكاء؛ يُستخدم محلل الأوامر المحلي فقط.'
        : providers.length ? (connected === true ? null : 'المزود مُهيّأ؛ استخدم اختبار الاتصال للتأكد من توفره قبل الاعتماد عليه.')
          : 'لا يوجد مزود مفعّل بنموذج محدد. أضف مزودًا من إعدادات الذكاء الاصطناعي.',
      items: providers.map((row) => ({
        id: row.id,
        name: row.name,
        type: row.type,
        model: row.model,
        priority: row.priority,
        primary: primary ? row.id === primary.id : false
      })),
      capabilities: []
    };
  }

  function list() {
    return [termuxEnvironment(), androidEnvironment(), desktopEnvironment(), windowsEnvironment(), sshEnvironment(), storeEnvironment(), aiEnvironment()];
  }

  function get(id) {
    return list().find((item) => item.id === String(id)) || null;
  }

  /** A single device for a device-scoped environment, or null when ambiguous. */
  function deviceFor(environmentId) {
    const environment = get(environmentId);
    if (!environment || !['termux', 'android', 'windows'].includes(environment.id)) return null;
    return environment.items.length === 1 ? environment.items[0] : null;
  }

  function assertAvailable(environmentId) {
    const environment = get(environmentId);
    if (!environment) throw new AppError(ERROR_CODES.VALIDATION, `بيئة التنفيذ ${environmentId} غير معروفة`, 400);
    if (!environment.available) throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, environment.reason || `بيئة ${environment.name} غير متاحة`, 503);
    return environment;
  }

  const KEYWORDS = [
    { id: 'termux', words: ['termux', 'ترمكس', 'تيرمكس', 'ترموكس'] },
    { id: 'ssh', words: ['ssh', 'خادم', 'سيرفر', 'server', 'انتاج', 'production', 'vps'] },
    { id: 'windows', words: ['windows', 'ويندوز', 'cmd', 'powershell'] },
    { id: 'android', words: ['هاتف', 'الهاتف', 'جهاز', 'الجهاز', 'بطاريه', 'بطارية', 'اندرويد', 'android', 'phone', 'sms'] },
    { id: 'store', words: ['متجر', 'المتجر', 'مبيعات', 'طلبات', 'منتج', 'منتجات', 'مخزون', 'ايراد', 'تقرير', 'عميل', 'عملاء', 'store', 'sales', 'orders'] },
    { id: 'ai', words: ['ollama', 'اولاما', 'نموذج', 'النموذج', 'مزود', 'المزود', 'ذكاء', 'ai', 'model'] }
  ];

  function resolve(text) {
    const normalized = normalizeArabic(text);
    if (!normalized) return { environment: null, available: false, reason: 'لم يُرسل نص للتحليل', candidates: [], needsChoice: false };
    const matches = KEYWORDS
      .map((entry) => ({ id: entry.id, hits: entry.words.filter((word) => normalized.includes(normalizeArabic(word))).length }))
      .filter((entry) => entry.hits > 0)
      .sort((a, b) => b.hits - a.hits);
    const environments = list();
    const candidates = matches.map((match) => {
      const environment = environments.find((item) => item.id === match.id);
      return environment ? { id: environment.id, name: environment.name, available: environment.available, connected: environment.connected, reason: environment.reason, hits: match.hits } : null;
    }).filter(Boolean);
    const chosen = candidates[0] || null;
    if (!chosen) {
      return {
        environment: null,
        available: false,
        reason: 'لم أحدد البيئة من النص. اختر بيئة التنفيذ يدويًا أو حدد الجهاز أو الخادم المقصود.',
        candidates: environments.filter((item) => item.available).map((item) => ({ id: item.id, name: item.name, available: true, connected: item.connected })),
        needsChoice: true
      };
    }
    const environment = environments.find((item) => item.id === chosen.id);
    return {
      environment: environment.id,
      name: environment.name,
      available: environment.available,
      connected: environment.connected,
      reason: environment.reason || `اخترت ${environment.name} لأن الطلب يذكر ${chosen.hits > 1 ? 'أكثر من مؤشر' : 'مؤشرًا'} يخصها.`,
      candidates: candidates.map(({ id, name, available, connected }) => ({ id, name, available, connected })),
      needsChoice: candidates.filter((item) => item.available).length > 1
    };
  }

  return { list, get, resolve, deviceFor, assertAvailable, FRESH_MS };
}

module.exports = { createEnvironmentsService, normalizeArabic };
