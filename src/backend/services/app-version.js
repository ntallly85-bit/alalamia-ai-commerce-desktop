'use strict';

// توافق إصدارات تطبيق الأندرويد مع قدرات الخادم:
// يمنع إدراج أمر سيفشل لاحقًا على الهاتف بالخطأ UNSUPPORTED_CAPABILITY.
const MIN_APP_VERSIONS = Object.freeze({
  // 1.3.0 و1.3.1 تحملان الأمر لكن قائمة التحقق الموقّعة ترفضه؛ أول إصدار يعمل فعليًا 1.3.2.
  'device.send_whatsapp': '1.3.2'
});

const DEFAULT_MIN_VERSION = '1.3.2';

function parse(value) {
  const match = String(value || '').trim().match(/^v?(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
}

// يقارن إصدارين؛ يعيد -1/0/1 أو null إذا تعذّر تحليل أحدهما.
function compare(left, right) {
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] > b[index]) return 1;
    if (a[index] < b[index]) return -1;
  }
  return 0;
}

// supported: true | false | 'unknown' (إصدار غير مُبلَّغ بعد).
function supports(appVersion, minVersion) {
  const min = minVersion || DEFAULT_MIN_VERSION;
  const result = compare(appVersion, min);
  if (result === null) return 'unknown';
  return result >= 0;
}

function minVersionFor(capabilityId) {
  return MIN_APP_VERSIONS[String(capabilityId || '')] || null;
}

module.exports = { MIN_APP_VERSIONS, DEFAULT_MIN_VERSION, parse, compare, supports, minVersionFor };
