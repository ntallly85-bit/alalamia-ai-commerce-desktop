'use strict';

const crypto = require('crypto');
const security = require('../security');
const { now } = require('../db');
const { badRequest, notFound, unauthorized, conflict, AppError, ERROR_CODES } = require('../../shared/errors');
const appVersion = require('./app-version');

const ANDROID_APPS = Object.freeze({
  whatsapp: 'com.whatsapp',
  whatsapp_business: 'com.whatsapp.w4b',
  settings: 'com.android.settings',
  camera: 'com.android.camera',
  chrome: 'com.android.chrome',
  browser: 'com.android.chrome'
});

function validateParams(spec, params) {
  const input = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  const output = {};
  for (const [name, rule] of Object.entries(spec || {})) {
    const raw = input[name];
    if (raw === undefined || raw === null || raw === '') {
      if (rule.required) throw badRequest(`الحقل ${name} مطلوب`);
      if (Object.prototype.hasOwnProperty.call(rule, 'default')) output[name] = rule.default;
      continue;
    }
    if (rule.type === 'string') {
      const value = String(raw).trim();
      if (!value) throw badRequest(`الحقل ${name} مطلوب`);
      if (value.length > (rule.max || 2000)) throw badRequest(`الحقل ${name} أطول من المسموح`);
      output[name] = value;
    } else if (rule.type === 'phone') {
      const value = String(raw).replace(/[\s()-]/g, '');
      if (!/^\+?\d{6,15}$/.test(value)) throw badRequest('رقم الهاتف غير صالح');
      output[name] = value;
    } else if (rule.type === 'integer') {
      const value = Number(raw);
      if (!Number.isInteger(value) || value < (rule.min ?? 0) || value > (rule.max ?? 1000000000)) throw badRequest(`الحقل ${name} غير صالح`);
      output[name] = value;
    } else if (rule.type === 'number') {
      const value = Number(raw);
      if (!Number.isFinite(value) || value < (rule.min ?? 0) || value > (rule.max ?? 1000000000)) throw badRequest(`الحقل ${name} غير صالح`);
      output[name] = value;
    } else if (rule.type === 'enum') {
      const value = String(raw).trim();
      if (!rule.values.includes(value)) throw badRequest(`قيمة ${name} غير مدعومة`);
      output[name] = value;
    } else if (rule.type === 'boolean') {
      output[name] = raw === true || raw === 1 || raw === '1' || raw === 'true';
    } else if (rule.type === 'object') {
      if (typeof raw !== 'object' || Array.isArray(raw)) throw badRequest(`الحقل ${name} يجب أن يكون كائنًا`);
      output[name] = raw;
    } else if (rule.type === 'array') {
      if (!Array.isArray(raw) || raw.length === 0) throw badRequest(`الحقل ${name} يجب أن يكون مصفوفة غير فارغة`);
      if (raw.length > (rule.maxItems || 50)) throw badRequest(`الحقل ${name} أطول من المسموح`);
      output[name] = raw;
    } else if (rule.type === 'package') {
      const value = String(raw).trim();
      if (!/^[a-zA-Z][a-zA-Z0-9._]{2,100}$/.test(value)) throw badRequest('اسم حزمة التطبيق غير صالح');
      output[name] = value;
    } else {
      throw badRequest(`نوع الحقل ${name} غير معروف`);
    }
  }
  return output;
}

const CAPABILITIES = [
  {
    id: 'worker.termux.status', scope: 'android', name: 'حالة عامل Termux',
    description: 'حالة Node والنظام والذاكرة من عامل Termux المعتمد؛ لا تنفيذ Shell أو SSH.',
    risk: 'low', approval: false, ttlSeconds: 120, inputs: {},
    plan: ['توجيه إلى عامل Termux المعتمد', 'قراءة حالة النظام الفعلية', 'التحقق من النتيجة'],
    verify: (result) => result?.ok === true && result.data?.worker === 'termux' && typeof result.data.runtime === 'string'
  },
  {
    id: 'worker.termux.project.scan', scope: 'android', name: 'فحص مشروع في Termux',
    description: 'قراءة قائمة ملفات مشروع داخل مجلد Home لعامل Termux، دون تنفيذ Shell أو تعديل أي ملف.',
    risk: 'low', approval: false, ttlSeconds: 180,
    inputs: {
      path: { type: 'string', required: true, max: 500 },
      maxFiles: { type: 'integer', min: 1, max: 500, default: 200 }
    },
    plan: ['التحقق من أن المسار داخل Home العامل', 'قراءة أسماء الملفات وأحجامها', 'إرجاع النتيجة دون تعديل أي ملف'],
    verify: (result) => Boolean(result?.ok === true && result.data?.worker === 'termux' && Array.isArray(result.data?.files))
  },
  {
    id: 'ssh.diagnose', scope: 'desktop', name: 'تشخيص خادم عبر SSH',
    description: 'تشغيل أوامر تشخيص للقراءة فقط (uptime, uname, df, free) عبر اتصال SSH معتمد بعد التحقق من بصمة المضيف.',
    risk: 'low', approval: false, ttlSeconds: 180,
    inputs: { connectionId: { type: 'integer', required: true, min: 1 } },
    plan: ['التحقق من الاتصال وبصمة مفتاح المضيف', 'تشغيل أوامر القراءة فقط', 'تجميع التقرير والتحقق من النتائج'],
    verify: (result) => Boolean(result?.ok === true && Array.isArray(result.sections)),
    async execute({ params, services }) {
      if (!services.ssh) throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'خدمة SSH غير مهيأة في هذا التشغيل', 503);
      return services.ssh.diagnose(params.connectionId);
    }
  },
  {
    id: 'ssh.exec', scope: 'desktop', name: 'تنفيذ أمر على خادم SSH',
    description: 'تنفيذ أمر واحد على اتصال SSH معتمد. الأوامر المخصصة تحتاج تفعيلها للاتصال وموافقة إدارية قبل التنفيذ.',
    risk: 'medium', approval: true, ttlSeconds: 120,
    inputs: {
      connectionId: { type: 'integer', required: true, min: 1 },
      command: { type: 'string', required: true, max: 500 }
    },
    plan: ['التحقق من بصمة مفتاح المضيف', 'التحقق من أن الأمر مسموح', 'تنفيذ الأمر على الخادم', 'عرض المخرجات ورمز الخروج'],
    verify: (result) => Boolean(result && typeof result.ok === 'boolean' && typeof result.exitCode !== 'undefined'),
    async execute({ params, services }) {
      if (!services.ssh) throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'خدمة SSH غير مهيأة في هذا التشغيل', 503);
      return services.ssh.exec(params.connectionId, params.command);
    }
  },
  {
    id: 'device.status',
    scope: 'android',
    name: 'حالة الهاتف',
    description: 'البطارية والشبكة والتخزين وإصدار النظام وحالة الشاشة.',
    risk: 'low',
    approval: false,
    inputs: {},
    ttlSeconds: 120,
    plan: ['إرسال طلب الحالة إلى الهاتف', 'انتظار نتيجة الهاتف', 'التحقق من بيانات البطارية والشبكة'],
    verify: (result) => Boolean(result && result.ok === true && result.data && result.data.battery)
  },
  {
    id: 'device.status.all',
    scope: 'desktop',
    name: 'حالة الأجهزة المتصلة',
    description: 'قراءة الأجهزة المسجلة وحالتها الحالية من قاعدة بيانات النظام.',
    risk: 'low',
    approval: false,
    inputs: {},
    plan: ['قراءة الأجهزة المسجلة', 'تجميع الحالة الحالية لكل جهاز', 'عرض الأجهزة وحالة الاعتماد والاتصال'],
    verify: (result) => Boolean(result && Array.isArray(result.devices)),
    async execute({ services }) {
      const devices = services.db.all(`SELECT id, device_uuid, device_name, status, approval_status,
        last_seen_at, updated_at FROM android_devices ORDER BY id ASC`).map((device) => ({
        id: device.id,
        uuid: device.device_uuid,
        name: device.device_name,
        status: device.status,
        approvalStatus: device.approval_status,
        lastSeenAt: device.last_seen_at || null,
        updatedAt: device.updated_at || null,
        connected: device.status === 'active' && device.approval_status === 'approved',
        presence: device.last_seen_at
          ? (Date.now() - Date.parse(device.last_seen_at) <= 5 * 60 * 1000 ? 'fresh' : 'stale')
          : 'unknown'
      }));
      return { devices, total: devices.length, source: 'قاعدة بيانات الأجهزة' };
    }
  },
  {
    id: 'device.open_app',
    scope: 'android',
    name: 'فتح تطبيق على الهاتف',
    description: 'فتح تطبيق محدد عبر Intent رسمي، دون تحكم عام في الواجهة.',
    risk: 'low',
    approval: false,
    inputs: {
      app: { type: 'enum', values: Object.keys(ANDROID_APPS) },
      package: { type: 'package' }
    },
    ttlSeconds: 120,
    plan: ['تحديد حزمة التطبيق', 'إرسال الأمر إلى الهاتف', 'التحقق من إطلاق التطبيق'],
    verify: (result) => Boolean(result && result.ok === true && result.data && result.data.launched === true)
  },
  {
    id: 'device.send_sms',
    scope: 'android',
    name: 'إرسال SMS من الهاتف',
    description: 'إرسال رسالة نصية عبر شريحة الهاتف بعد موافقة صريحة من لوحة التحكم.',
    risk: 'high',
    approval: true,
    inputs: {
      to: { type: 'phone', required: true },
      text: { type: 'string', required: true, max: 1000 }
    },
    ttlSeconds: 600,
    plan: ['التحقق من الرقم والنص', 'طلب موافقة من لوحة التحكم', 'إرسال الأمر إلى الهاتف', 'تسجيل نتيجة الإرسال الفعلية'],
    verify: (result) => Boolean(result && result.ok === true && result.data && (result.data.dispatched === true || result.data.sent === true))
  },
  {
    // واتساب التطبيق (من الهاتف) منفصل عن WhatsApp Business API: يُرسل من رقم الهاتف نفسه.
    id: 'device.send_whatsapp',
    scope: 'android',
    // الحد الأدنى يُقرأ من خريطة app-version لتفادي تكرار الرقم في مكانين؛ يُفحص قبل إدراج الأمر.
    minAppVersion: appVersion.minVersionFor('device.send_whatsapp'),
    name: 'إرسال واتساب من الهاتف (التطبيق)',
    description: 'يفتح واتساب على الهاتف برقم المستلم ونص جاهز، بلا علاقة بـ WhatsApp Business API.',
    risk: 'high',
    approval: true,
    inputs: {
      to: { type: 'phone', required: true },
      text: { type: 'string', required: true, max: 4000 },
      mode: { type: 'string', required: false, max: 20 },
      package: { type: 'string', required: false, max: 60 }
    },
    ttlSeconds: 600,
    plan: ['التحقق من الرقم والنص', 'إرسال الأمر إلى هاتف التطبيق', 'فتح محادثة واتساب بالنص الجاهز', 'تسجيل نتيجة الإرسال من الهاتف'],
    verify: (result) => Boolean(result && result.ok === true && result.data && (result.data.dispatched === true || result.data.opened === true || result.data.sent === true))
  },
  {
    id: 'store.products.search',
    scope: 'desktop',
    name: 'البحث عن منتجات',
    description: 'بحث حقيقي في كتالوج المتجر عبر الجسر.',
    risk: 'low',
    approval: false,
    inputs: {
      query: { type: 'string', required: true, max: 120 },
      limit: { type: 'integer', min: 1, max: 20, default: 10 }
    },
    plan: ['قراءة كتالوج المتجر', 'تنفيذ البحث', 'عرض النتائج مع مصدرها'],
    verify: (result) => Boolean(result && Array.isArray(result.products)),
    async execute({ params, services }) {
      const data = await services.store.searchProducts({ query: params.query, limit: params.limit });
      return { ...data, source: 'جسر المتجر' };
    }
  },
  {
    id: 'store.products.get',
    scope: 'desktop',
    name: 'تفاصيل منتج',
    description: 'قراءة منتج واحد وسعره ومخزونه من المتجر.',
    risk: 'low',
    approval: false,
    inputs: { id: { type: 'integer', required: true, min: 1 } },
    plan: ['قراءة المنتج من الجسر', 'التحقق من وجوده', 'عرض السعر والمخزون'],
    verify: (result) => Boolean(result && result.product),
    async execute({ params, services }) {
      const data = await services.store.getProduct(params.id);
      return { ...data, source: 'جسر المتجر' };
    }
  },
  {
    id: 'store.products.low_stock',
    scope: 'desktop',
    name: 'منتجات منخفضة المخزون',
    description: 'المنتجات التي وصل مخزونها إلى حد معين، من بيانات المتجر الفعلية.',
    risk: 'low',
    approval: false,
    inputs: {
      threshold: { type: 'integer', min: 0, max: 1000, default: 5 },
      limit: { type: 'integer', min: 1, max: 50, default: 20 }
    },
    plan: ['قراءة المخزون من المتجر', 'تصفية المنتجات عند الحد أو أقل', 'عرض القائمة مع تغطية الفحص'],
    verify: (result) => Boolean(result && Array.isArray(result.items)),
    async execute({ params, services }) {
      return services.store.lowStock(params);
    }
  },
  {
    id: 'store.products.sales',
    scope: 'desktop',
    name: 'أفضل المنتجات مبيعًا',
    description: 'المنتجات الأكثر مبيعًا خلال فترة من بيانات المتجر الفعلية.',
    risk: 'low',
    approval: false,
    inputs: {
      days: { type: 'integer', min: 1, max: 366, default: 30 },
      limit: { type: 'integer', min: 1, max: 200, default: 20 }
    },
    plan: ['قراءة مبيعات المنتجات من جسر المتجر', 'ترتيب النتائج حسب قيمة المبيعات', 'عرض الفترة والعملة'],
    verify: (result) => Boolean(result && Array.isArray(result.products)),
    async execute({ params, services }) {
      return services.store.productsSales(params);
    }
  },
  {
    id: 'store.orders.today',
    scope: 'desktop',
    name: 'طلبات اليوم',
    description: 'قراءة الطلبات من مصدر المتجر إن كان متاحًا.',
    risk: 'low',
    approval: false,
    inputs: {
      days: { type: 'integer', min: 1, max: 90, default: 1 },
      limit: { type: 'integer', min: 1, max: 50, default: 20 }
    },
    plan: ['قراءة الطلبات من مصدر المتجر', 'تصفية الفترة', 'عرض الحالات والمبالغ'],
    verify: (result) => Boolean(result && Array.isArray(result.orders)),
    async execute({ params, services }) {
      return services.store.listOrders(params);
    }
  },
  {
    id: 'store.sales.summary',
    scope: 'desktop',
    name: 'ملخص المبيعات والإيرادات',
    description: 'مبيعات فعلية من مصدر المتجر، وليست نشاط محادثات.',
    risk: 'low',
    approval: false,
    inputs: { days: { type: 'integer', min: 1, max: 90, default: 7 } },
    plan: ['قراءة الطلبات المكتملة', 'تجميع المبالغ حسب اليوم', 'عرض الإيراد والمصدر'],
    verify: (result) => Boolean(result && Array.isArray(result.daily)),
    async execute({ params, services }) {
      return services.store.salesSummary(params);
    }
  },
  {
    // Phase 3 Task 1 (read-only): revenue from the store bridge only. No cost
    // fields exist anywhere in the bridge/store data, so net profit cannot be
    // computed honestly — the result says so explicitly instead of inventing it.
    id: 'finance.profit_summary',
    scope: 'desktop',
    name: 'ملخص الإيرادات والربحية (تقديري)',
    description: 'إيرادات فعلية من مصدر المتجر مع إعلان صريح: لا توجد بيانات تكلفة شراء، فصافي الربح غير قابل للحساب.',
    risk: 'low',
    approval: false,
    inputs: { days: { type: 'integer', min: 1, max: 90, default: 7 } },
    plan: ['قراءة ملخص مبيعات المتجر', 'عرض الإيراد اليومي', 'إعلان غياب بيانات التكلفة صراحة'],
    verify: (result) => Boolean(result && Array.isArray(result.daily)),
    async execute({ params, services }) {
      const summary = await services.store.salesSummary(params);
      return {
        ...summary,
        profit: null,
        profitComputable: false,
        limitation: 'لا توجد حقول تكلفة شراء (cost_price) في بيانات الجسر/المتجر، لذا لا يمكن حساب صافي الربح. الإيراد المعروض فعلي من المتجر، وأي رقم ربح سيكون مخترعًا.'
      };
    }
  },
  {
    id: 'notifications.fcm.preview',
    scope: 'desktop',
    name: 'معاينة إشعار FCM للعملاء',
    description: 'حساب العملاء والأجهزة المؤهلة وعرض محتوى الإشعار دون اتصال بـ Firebase أو إرسال.',
    risk: 'low',
    approval: false,
    inputs: {
      title: { type: 'string', required: true, max: 120 },
      body: { type: 'string', required: true, max: 2000 },
      segment: { type: 'enum', values: ['all', 'vip', 'repeat', 'inactive', 'one_time', 'product_buyers', 'cart_abandoners', 'custom'], default: 'custom' },
      productId: { type: 'integer', min: 1, max: 1000000000 },
      limit: { type: 'integer', min: 1, max: 500, default: 500 }
    },
    plan: ['تحديد جمهور Purchase Intelligence', 'قراءة عدد الرموز المؤهلة من Laravel دون كشفها', 'عرض المحتوى والموعد دون إرسال'],
    verify: (result) => Boolean(result && result.localOnly === true && result.sendAttempted === false && result.audience && Number.isInteger(result.audience.tokenCount)),
    async execute({ params, services }) {
      return services.fcmCampaigns.preview(params);
    }
  },
  {
    id: 'crm.customers.search',
    scope: 'desktop',
    name: 'البحث عن عميل',
    description: 'بحث في عملاء النظام المحلي (الاسم أو الهاتف).',
    risk: 'low',
    approval: false,
    inputs: {
      query: { type: 'string', required: true, max: 120 },
      limit: { type: 'integer', min: 1, max: 50, default: 20 }
    },
    plan: ['قراءة عملاء قاعدة البيانات المحلية', 'تنفيذ البحث', 'عرض النتائج'],
    verify: (result) => Boolean(result && Array.isArray(result.items)),
    async execute({ params, services }) {
      const data = services.messaging.listCustomers({ q: params.query, limit: params.limit });
      return { ...data, source: 'قاعدة بيانات النظام' };
    }
  },
  {
    id: 'crm.customers.segment_preview',
    scope: 'desktop',
    name: 'معاينة شريحة عملاء شرائية',
    description: 'تحديث مؤشرات العملاء من الجسر ثم عرض عدد المطابقين وعينة مموهة محليًا، دون إرسال أو تعديل إنتاج.',
    risk: 'low',
    approval: false,
    inputs: {
      segment: { type: 'enum', values: ['vip', 'repeat', 'inactive', 'one_time', 'product_buyers', 'cart_abandoners', 'custom'], default: 'custom' },
      productId: { type: 'integer', min: 1, max: 1000000000 },
      days: { type: 'integer', min: 1, max: 3650, default: 60 },
      minTotal: { type: 'number', min: 0, max: 1000000000, default: 0 },
      limit: { type: 'integer', min: 1, max: 500, default: 100 }
    },
    plan: ['قراءة مؤشرات العملاء من الجسر', 'تخزين المؤشرات محليًا مع منع التكرار', 'عرض العدد وعينة هواتف مموهة'],
    verify: (result) => Boolean(result && result.safePreview === true && Array.isArray(result.items) && Number.isInteger(result.total)),
    async execute({ params, services }) {
      await services.purchaseSegments.refresh({ limit: 5000 });
      return services.purchaseSegments.preview(params);
    }
  },
  {
    id: 'crm.customers.insights',
    scope: 'desktop',
    name: 'مؤشرات العملاء الشرائية',
    description: 'قراءة مؤشرات العملاء من Laravel وتحديث نسخة SQLite المحلية دون كتابة في المصدر أو إرسال.',
    risk: 'low',
    approval: false,
    inputs: { limit: { type: 'integer', min: 1, max: 5000, default: 5000 } },
    plan: ['استدعاء إجراء crm.customers.insights القراءة فقط', 'تحديث المؤشرات المحلية مع upsert حسب customer_id', 'إرجاع عدد السجلات ومصدرها'],
    verify: (result) => Boolean(result && Number.isInteger(result.count) && result.count >= 0),
    async execute({ params, services }) {
      return services.purchaseSegments.refresh(params);
    }
  },

  {
    id: 'marketing.audience.preview',
    scope: 'desktop',
    name: 'معاينة جمهور تسويقي حقيقي',
    description: 'يبني الجمهور من Laravel بشرط AND/OR وفلاتر فعلية ويعيد العدد والاستبعادات دون إرسال.',
    risk: 'low',
    approval: false,
    inputs: {
      mode: { type: 'enum', values: ['all', 'customers', 'guests', 'segment', 'product_buyers', 'inactive', 'repeat', 'cart_abandoners', 'high_value'], default: 'all' },
      segment: { type: 'enum', values: ['vip', 'repeat', 'inactive', 'one_time', 'product_buyers', 'cart_abandoners', 'registered_no_orders', 'custom'], default: 'custom' },
      productId: { type: 'integer', min: 1, max: 1000000000 },
      minSpend: { type: 'number', min: 0, max: 1000000000 },
      limit: { type: 'integer', min: 1, max: 1000, default: 200 },
      filters: { type: 'object' },
      rules: { type: 'object' }
    },
    plan: ['استدعاء crm.audience.query من Laravel', 'تطبيق شروط AND/OR على بيانات حقيقية', 'إرجاع العدد والاستبعادات والمصدر دون إرسال'],
    verify: (result) => Boolean(result && Number.isInteger(result.total) && result.sendAttempted === false),
    async execute({ params, services }) {
      if (!services.audience) throw badRequest('خدمة الجمهور غير متاحة');
      const data = await services.audience.build({ mode: params.mode, segment: params.segment, productId: params.productId, minSpend: params.minSpend, limit: params.limit, filters: params.filters || {}, rules: params.rules || {} });
      return {
        total: data.summary.matchingTotal ?? data.summary.total,
        matchingTotal: data.summary.matchingTotal ?? data.summary.total,
        pageCount: data.summary.pageCount ?? data.summary.total,
        registered: data.summary.registered,
        guests: data.summary.guests,
        excluded: data.summary.excluded,
        dataStatus: data.summary.dataStatus,
        pagination: data.pagination,
        source: data.source,
        provenance: data.provenance,
        sample: data.items.slice(0, 20).map((item) => ({ customerKey: item.customerKey, name: item.name, phone: item.phone ? String(item.phone).replace(/.(?=.{4})/g, '•') : null, ordersCount: item.metrics.ordersCount, totalSpent: item.metrics.totalSpent, lastOrderAt: item.metrics.lastOrderAt, dataStatus: item.provenance?.data_status })),
        sendAttempted: false
      };
    }
  },
  {
    id: 'marketing.reminders.candidates',
    scope: 'desktop',
    name: 'مرشحو تذكير من بيانات حقيقية',
    description: 'يقرأ الطلبات أو السلال الفعلية ويعيد المرشحين مع مرجع السجل وحالة التحقق دون إرسال.',
    risk: 'low',
    approval: false,
    inputs: {
      type: { type: 'enum', values: ['product_repurchase', 'abandoned_cart', 'back_in_stock', 'new_product', 'related_product', 'low_stock_alert', 'out_of_stock_alert', 'late_order', 'order_followup', 'offer_expiry', 'sync_failure'], default: 'product_repurchase' },
      productId: { type: 'integer', min: 1, max: 1000000000 },
      daysSincePurchase: { type: 'integer', min: 0, max: 3650, default: 30 },
      minHours: { type: 'integer', min: 1, max: 720, default: 4 },
      limit: { type: 'integer', min: 1, max: 1000, default: 200 }
    },
    plan: ['استدعاء crm.reminders.query من Laravel', 'قراءة الطلبات/السلال الفعلية', 'عرض المرشحين ومرجع كل سجل دون إرسال'],
    verify: (result) => Boolean(result && Array.isArray(result.candidates) && result.sendAttempted === false),
    async execute({ params, services }) {
      if (!services.reminders) throw badRequest('خدمة التذكيرات غير متاحة');
      return services.reminders.preview({ type: params.type, productId: params.productId, daysSincePurchase: params.daysSincePurchase, minHours: params.minHours, limit: params.limit });
    }
  },
  {
    id: 'marketing.reminder.create',
    scope: 'desktop',
    name: 'إنشاء تعريف تذكير',
    description: 'يحفظ تعريف تذكير بشرط ومصدر وقناة ونص، ولا يرسل ولا يجدول تلقائيًا.',
    risk: 'medium',
    approval: true,
    inputs: {
      name: { type: 'string', required: true, max: 160 },
      type: { type: 'enum', values: ['product_repurchase', 'abandoned_cart', 'back_in_stock'], default: 'product_repurchase' },
      channel: { type: 'enum', values: ['sms', 'whatsapp', 'firebase'], default: 'sms' },
      productId: { type: 'integer', min: 1, max: 1000000000 },
      daysSincePurchase: { type: 'integer', min: 0, max: 3650, default: 30 },
      minHours: { type: 'integer', min: 1, max: 720, default: 4 },
      body: { type: 'string', required: true, max: 1000 }
    },
    plan: ['التحقق من نوع التذكير وشروطه', 'حفظ التعريف فقط', 'عدم الإرسال أو الجدولة'],
    verify: (result) => Boolean(result && result.reminder && result.sendAttempted === false),
    async execute({ params, services }) {
      if (!services.reminders) throw badRequest('خدمة التذكيرات غير متاحة');
      const reminder = services.reminders.save({
        name: params.name, type: params.type, channel: params.channel,
        params: { productId: params.productId, daysSincePurchase: params.daysSincePurchase, minHours: params.minHours },
        message: { body: params.body }
      });
      return { reminder, sendAttempted: false };
    }
  },
  {
    id: 'marketing.events.upcoming',
    scope: 'desktop',
    name: 'المناسبات القادمة من مصادر محفوظة',
    description: 'يعيد المناسبات المستوردة مع رابط المصدر وحالة التاريخ؛ لا يخترع تواريخ.',
    risk: 'low',
    approval: false,
    inputs: {
      country: { type: 'string', max: 80 },
      type: { type: 'enum', values: ['religious', 'national', 'commercial', 'custom'] },
      days: { type: 'integer', min: 1, max: 730, default: 120 },
      confirmedOnly: { type: 'boolean' }
    },
    plan: ['قراءة المناسبات المحفوظة', 'تصفية الدولة والنوع والفترة', 'عرض حالة التأكيد والمصدر'],
    verify: (result) => Boolean(result && Array.isArray(result.items)),
    async execute({ params, services }) {
      if (!services.eventCalendar) throw badRequest('تقويم المناسبات غير متاح');
      return { items: services.eventCalendar.upcoming({ country: params.country || null, type: params.type || null, days: params.days, confirmedOnly: params.confirmedOnly === true }), sendAttempted: false };
    }
  },

  {
    id: 'marketing.campaigns.list',
    scope: 'desktop',
    name: 'قائمة الحملات التسويقية',
    description: 'قراءة مهام الحملات التسويقية وحالاتها دون تعديل أو إرسال.',
    risk: 'low',
    approval: false,
    inputs: { limit: { type: 'integer', min: 1, max: 200, default: 50 } },
    plan: ['قراءة مهام التسويق', 'عرض الحالة والقناة', 'عدم الإرسال'],
    verify: (result) => Boolean(result && Array.isArray(result.items)),
    async execute({ params, services }) {
      if (!services.marketingTasks) throw badRequest('خدمة مهام التسويق غير متاحة');
      const items = services.marketingTasks.list(params.limit);
      return { total: items.length, items, source: 'مهام التسويق' };
    }
  },
  {
    id: 'marketing.campaigns.get',
    scope: 'desktop',
    name: 'تفاصيل حملة تسويقية',
    description: 'قراءة حملة واحدة وحالة مستلميها مع تمويه أرقام الهواتف، دون إرسال.',
    risk: 'low',
    approval: false,
    inputs: { id: { type: 'integer', required: true, min: 1 } },
    plan: ['قراءة الحملة', 'تمويه بيانات المستلمين', 'عرض الحالة دون إرسال'],
    verify: (result) => Boolean(result && result.task),
    async execute({ params, services }) {
      if (!services.marketingTasks) throw badRequest('خدمة مهام التسويق غير متاحة');
      const task = services.marketingTasks.get(params.id);
      const recipients = (task.recipients || []).map((recipient) => ({
        ...recipient,
        phone: recipient.phone ? String(recipient.phone).replace(/.(?=.{4})/g, '•') : null
      }));
      return { task: { ...task, recipients }, source: 'مهام التسويق' };
    }
  },
  {
    id: 'marketing.templates.list',
    scope: 'desktop',
    name: 'قوالب الرسائل',
    description: 'قراءة قوالب الرسائل المعتمدة وحالاتها دون إرسال.',
    risk: 'low',
    approval: false,
    inputs: {
      channel: { type: 'enum', values: ['sms', 'whatsapp', 'firebase'] },
      status: { type: 'enum', values: ['active', 'archived', 'draft'] }
    },
    plan: ['قراءة القوالب', 'تصفية القناة والحالة', 'عرض المحتوى دون إرسال'],
    verify: (result) => Boolean(result && Array.isArray(result.items)),
    async execute({ params, services }) {
      if (!services.templates) throw badRequest('خدمة القوالب غير متاحة');
      const items = services.templates.list({ channel: params.channel || null, status: params.status || 'active' });
      return { total: items.length, items, source: 'قوالب الرسائل' };
    }
  },
  {
    id: 'marketing.segments.list',
    scope: 'desktop',
    name: 'شرائح الجمهور',
    description: 'قراءة تعريفات شرائح الجمهور المتاحة دون بناء جمهور أو إرسال.',
    risk: 'low',
    approval: false,
    inputs: {},
    plan: ['قراءة تعريفات الشرائح', 'عرض الأسماء', 'عدم الإرسال'],
    verify: (result) => Boolean(result && Array.isArray(result.items)),
    async execute({ params, services }) {
      if (!services.audience) throw badRequest('خدمة الجمهور غير متاحة');
      const items = services.audience.listSegments();
      return { total: items.length, items, source: 'شرائح الجمهور' };
    }
  },
  {
    id: 'marketing.groups.list',
    scope: 'desktop',
    name: 'مجموعات الجمهور المحفوظة',
    description: 'قراءة مجموعات الجمهور المحفوظة دون تعديل أو إرسال.',
    risk: 'low',
    approval: false,
    inputs: {},
    plan: ['قراءة المجموعات المحفوظة', 'عرض النوع والحجم', 'عدم الإرسال'],
    verify: (result) => Boolean(result && Array.isArray(result.items)),
    async execute({ params, services }) {
      if (!services.audience) throw badRequest('خدمة الجمهور غير متاحة');
      const items = services.audience.listGroups();
      return { total: items.length, items, source: 'مجموعات الجمهور' };
    }
  },

  {
    id: 'marketing.campaign.prepare',
    scope: 'desktop',
    name: 'تجهيز حملة تسويقية للمراجعة',
    description: 'يبني الجمهور ويعمل Preflight وينشئ مهمة Dry Run بانتظار الموافقة؛ لا يرسل ولا يجدول. الإرسال السريع المباشر يتم من شاشة التسويق بعد موافقة صريحة ولا يُحوَّل إلى حملة.',
    risk: 'medium',
    approval: true,
    inputs: {
      serviceType: { type: 'enum', values: ['campaign', 'occasion', 'reminder'], default: 'campaign' },
      audienceMode: { type: 'enum', values: ['all', 'customers', 'guests', 'product_buyers', 'inactive', 'repeat', 'cart_abandoners', 'high_value'], default: 'all' },
      productId: { type: 'integer', min: 1, max: 1000000000 },
      minSpend: { type: 'number', min: 0, max: 1000000000 },
      channel: { type: 'enum', values: ['sms', 'whatsapp', 'firebase'], default: 'sms' },
      title: { type: 'string', max: 120 },
      body: { type: 'string', max: 2000 },
      templateKey: { type: 'string', max: 80 },
      eventId: { type: 'integer', min: 1, max: 1000000000 }
    },
    plan: ['التحقق من المناسبة إن وجدت', 'بناء الجمهور من Laravel', 'تشغيل Preflight', 'إنشاء مهمة Dry Run بانتظار الموافقة دون إرسال'],
    verify: (result) => Boolean(result && result.taskId && result.sendAttempted === false),
    async execute({ params, services }) {
      if (!services.audience || !services.marketingPreflight || !services.marketingTasks) throw badRequest('خدمات التسويق غير متاحة');
      if (params.eventId) services.eventCalendar.assertCampaignAllowed(params.eventId);
      const template = params.templateKey ? services.templates?.getByKey(params.templateKey) : null;
      const body = template?.body || params.body;
      const channel = template?.channel || params.channel;
      if (!String(body || '').trim()) throw badRequest('نص الرسالة أو قالب معتمد مطلوب');
      const audienceData = await services.audience.build({ mode: params.audienceMode, productId: params.productId, minSpend: params.minSpend, limit: 5000 });
      if (audienceData.summary.matchingTotal > audienceData.summary.pageCount) {
        throw badRequest(`الجمهور المطابق ${audienceData.summary.matchingTotal} أكبر من حد التجهيز ${audienceData.summary.pageCount}؛ ضيّق الفلاتر أولًا`);
      }
      const preflightData = await services.marketingPreflight.build({ audience: audienceData, channel, message: { title: params.title || '', body } });
      if (preflightData.readiness?.ready !== true) throw badRequest(`Preflight غير جاهز: ${preflightData.readiness.blockers.join('، ')}`);
      const task = await services.marketingTasks.create({ preflightId: preflightData.id, serviceType: params.serviceType, mode: 'dry_run', eventId: params.eventId || null });
      return { taskId: task.id, taskStatus: task.status, preflightId: preflightData.id, audienceTotal: audienceData.summary.matchingTotal, sendAttempted: false };
    }
  },
  {
    id: 'store.products.update',
    scope: 'desktop',
    name: 'تعديل منتج',
    description: 'تحديث الاسم أو السعر أو المخزون أو حالة منتج، بعد موافقة صريحة.',
    risk: 'high',
    approval: true,
    inputs: {
      id: { type: 'integer', required: true, min: 1 },
      name: { type: 'string', max: 200 },
      unitPrice: { type: 'number', min: 0, max: 1000000000 },
      currentStock: { type: 'integer', min: 0, max: 1000000 },
      status: { type: 'enum', values: ['active', 'inactive'] }
    },
    plan: ['قراءة المنتج الحالي', 'طلب موافقة إدارية', 'تحديث الحقول المسموحة', 'التحقق من القيم الجديدة'],
    verify: (result) => Boolean(result && result.updated === true && result.product),
    async execute({ params, services }) {
      return services.store.updateProduct(params);
    }
  },
  {
    id: 'store.products.archive',
    scope: 'desktop',
    name: 'أرشفة منتج',
    description: 'إخفاء منتج من الكتالوج دون حذف نهائي، بعد موافقة صريحة.',
    risk: 'high',
    approval: true,
    inputs: { id: { type: 'integer', required: true, min: 1 } },
    plan: ['قراءة المنتج', 'طلب موافقة إدارية', 'تعيين حالة المنتج إلى غير نشط', 'التحقق'],
    verify: (result) => Boolean(result && result.archived === true),
    async execute({ params, services }) {
      return services.store.archiveProduct(params.id);
    }
  },
  {
    id: 'store.orders.update_status',
    scope: 'desktop',
    name: 'تحديث حالة طلب',
    description: 'تغيير حالة طلب في المتجر بعد موافقة صريحة.',
    risk: 'high',
    approval: true,
    inputs: {
      orderId: { type: 'integer', required: true, min: 1 },
      status: { type: 'enum', required: true, values: ['pending', 'processing', 'completed', 'canceled', 'returned', 'failed'] }
    },
    plan: ['قراءة الطلب', 'طلب موافقة إدارية', 'تحديث الحالة', 'التحقق من الحالة الجديدة'],
    verify: (result) => Boolean(result && result.updated === true && result.status),
    async execute({ params, services }) {
      return services.store.updateOrderStatus(params);
    }
  },
  {
    id: 'crm.customers.update',
    scope: 'desktop',
    name: 'تعديل بيانات عميل',
    description: 'تحديث اسم أو هاتف أو ملاحظات عميل محلي، بعد موافقة.',
    risk: 'medium',
    approval: true,
    inputs: {
      id: { type: 'integer', required: true, min: 1 },
      name: { type: 'string', max: 120 },
      phone: { type: 'phone' },
      notes: { type: 'string', max: 2000 }
    },
    plan: ['قراءة العميل', 'طلب موافقة', 'تحديث الحقول المسموحة', 'التحقق'],
    verify: (result) => Boolean(result && result.customer),
    async execute({ params, services }) {
      const customer = services.messaging.updateCustomer(params.id, { name: params.name, phone: params.phone, notes: params.notes });
      return { customer, source: 'قاعدة بيانات النظام' };
    }
  },
  {
    id: 'store.orders.get',
    scope: 'desktop',
    name: 'حالة طلب محدد',
    description: 'قراءة حالة طلب واحد من المتجر بعد التحقق من رقم الهاتف.',
    risk: 'low',
    approval: false,
    inputs: {
      orderId: { type: 'integer', required: true, min: 1 },
      phone: { type: 'phone', required: true },
      email: { type: 'string', max: 160 }
    },
    plan: ['قراءة الطلب من جسر المتجر', 'التحقق من تطابق هوية العميل', 'عرض الحالة الفعلية'],
    verify: (result) => Boolean(result && (result.order || result.status || result.orders)),
    async execute({ params, services }) {
      return services.store.getOrderStatus({ orderId: params.orderId, phone: params.phone, email: params.email || null });
    }
  },
  {
    id: 'crm.customers.get',
    scope: 'desktop',
    name: 'تفاصيل عميل',
    description: 'قراءة بيانات عميل واحد ومحادثاته من قاعدة بيانات النظام.',
    risk: 'low',
    approval: false,
    inputs: { id: { type: 'integer', required: true, min: 1 } },
    plan: ['قراءة العميل', 'قراءة محادثاته', 'عرض البيانات المسموح بها'],
    verify: (result) => Boolean(result && result.customer),
    async execute({ params, services }) {
      const customer = services.messaging.getCustomer(params.id);
      return { customer, source: 'قاعدة بيانات النظام' };
    }
  },
  {
    id: 'messaging.send_whatsapp',
    scope: 'desktop',
    name: 'إرسال رسالة WhatsApp',
    description: 'إرسال فعلي عبر قناة WhatsApp Cloud بعد موافقة.',
    risk: 'high',
    approval: true,
    inputs: {
      conversationId: { type: 'integer', required: true, min: 1 },
      text: { type: 'string', required: true, max: 4096 }
    },
    plan: ['قراءة المحادثة والقناة', 'طلب موافقة', 'إرسال الطلب إلى Meta', 'تسجيل نتيجة المزود'],
    verify: (result) => Boolean(result && result.sent === true),
    async execute({ params, services }) {
      const conversation = services.messaging.getConversation(params.conversationId);
      if (!conversation.channelId) throw badRequest('المحادثة غير مرتبطة بقناة إرسال');
      const channel = services.channels.getChannel(conversation.channelId);
      const delivery = await services.channels.sendText(channel, conversation.customerPhone, params.text);
      const saved = services.messaging.addMessage(conversation.id, 'employee', params.text, {
        capability: 'messaging.send_whatsapp',
        delivery
      });
      return {
        sent: delivery.sent === true,
        provider: delivery.provider,
        providerMessageId: delivery.messageId || null,
        messageId: saved.id,
        conversationId: conversation.id,
        source: `قناة ${delivery.provider}`
      };
    }
  },
  {
    id: 'composite.low_stock_report',
    scope: 'desktop',
    name: 'تقرير المنتجات منخفضة المخزون',
    description: 'خطوتان متتاليتان: قراءة المخزون ثم تجهيز تقرير نصي، مع التحقق من كل خطوة.',
    risk: 'low',
    approval: false,
    inputs: {
      threshold: { type: 'integer', min: 0, max: 1000, default: 5 },
      limit: { type: 'integer', min: 1, max: 50, default: 20 }
    },
    plan: ['قراءة المنتجات منخفضة المخزون', 'التحقق من نتيجة القراءة', 'تجهيز التقرير'],
    verify: (result) => Boolean(result && typeof result.report === 'string' && result.steps && result.steps.every((step) => step.ok)),
    async execute({ params, services }) {
      const steps = [];
      let low;
      try {
        low = await services.store.lowStock(params);
        steps.push({ capability: 'store.products.low_stock', ok: true, total: low.items?.length || 0 });
      } catch (error) {
        steps.push({ capability: 'store.products.low_stock', ok: false, error: error.message });
        return { steps, report: null, partial: true, error: error.message };
      }
      const items = low.items || [];
      const lines = items.length
        ? items.map((item, index) => `${index + 1}. ${item.name || `#${item.id}`} — المخزون: ${item.stock ?? item.current_stock ?? 'غير متاح'}`).join('\n')
        : 'لا توجد منتجات عند الحد المحدد في النطاق المفحوص.';
      return {
        steps,
        report: `تقرير المنتجات منخفضة المخزون (الحد: ${params.threshold}):\n${lines}\nالمصدر: ${low.source || 'جسر المتجر'} — التغطية: ${low.coverage || 'غير محددة'}`,
        total: items.length,
        source: low.source,
        coverage: low.coverage
      };
    }
  },
  {
    id: 'tasks.list',
    scope: 'desktop',
    name: 'المهام المجدولة',
    description: 'قراءة المهام المجدولة وحالاتها من خدمة الجدولة الفعلية دون تعديل.',
    risk: 'low',
    approval: false,
    inputs: {
      limit: { type: 'integer', min: 1, max: 100, default: 20 },
      status: { type: 'enum', values: ['active', 'paused', 'awaiting_approval', 'cancelled', 'failed'] }
    },
    plan: ['قراءة المهام من خدمة الجدولة', 'تصفية الحالة إن طُلبت', 'عرض الحالات والمواعيد'],
    verify: (result) => Boolean(result && Array.isArray(result.items)),
    async execute({ params, services }) {
      if (!services.scheduler) throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'خدمة الجدولة غير مهيأة في هذا التشغيل', 503);
      const items = services.scheduler.list(params.limit);
      const filtered = params.status ? items.filter((item) => item.status === params.status) : items;
      return { total: filtered.length, items: filtered, source: 'خدمة الجدولة' };
    }
  },
  {
    id: 'tasks.get',
    scope: 'desktop',
    name: 'تفاصيل مهمة مجدولة',
    description: 'قراءة مهمة مجدولة واحدة وسجل تشغيلها دون تعديل.',
    risk: 'low',
    approval: false,
    inputs: {
      id: { type: 'integer', required: true, min: 1 },
      historyLimit: { type: 'integer', min: 1, max: 100, default: 20 }
    },
    plan: ['قراءة المهمة', 'قراءة سجل التشغيل', 'عرض الحالة والأخطاء'],
    verify: (result) => Boolean(result && result.task && Array.isArray(result.runs)),
    async execute({ params, services }) {
      if (!services.scheduler) throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'خدمة الجدولة غير مهيأة في هذا التشغيل', 503);
      const task = services.scheduler.get(params.id);
      const history = services.scheduler.history(params.id, params.historyLimit);
      return { task, runs: history.items || [], source: 'خدمة الجدولة' };
    }
  },
  {
    id: 'tasks.failed',
    scope: 'desktop',
    name: 'المهام الفاشلة والمتأخرة',
    description: 'قراءة المهام المجدولة الفاشلة أو المتأخرة أو المنتظرة للموافقة دون تعديل.',
    risk: 'low',
    approval: false,
    inputs: { limit: { type: 'integer', min: 1, max: 100, default: 20 } },
    plan: ['قراءة المهام', 'تصفية الفاشلة والمتأخرة والمنتظرة', 'عرض الأسباب'],
    verify: (result) => Boolean(result && Array.isArray(result.items)),
    async execute({ params, services }) {
      if (!services.scheduler) throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'خدمة الجدولة غير مهيأة في هذا التشغيل', 503);
      const now = Date.now();
      const items = services.scheduler.list(200).filter((task) => task.status === 'failed'
        || task.status === 'awaiting_approval'
        || (task.status === 'active' && task.nextRunAt && Date.parse(task.nextRunAt) < now)).slice(0, params.limit);
      return { total: items.length, items, source: 'خدمة الجدولة' };
    }
  },
  {
    id: 'system.health',
    scope: 'desktop',
    name: 'الصحة العامة للنظام',
    description: 'ملخص آمن لصحة قاعدة البيانات وجسر المتجر والأجهزة والمجدول دون أسرار أو محتوى أوامر.',
    risk: 'low',
    approval: false,
    inputs: {},
    plan: ['فحص قاعدة البيانات والخدمات المحلية', 'قراءة حالة جسر المتجر والمجدول', 'إرجاع مؤشرات تشغيل مختصرة'],
    verify: (result) => Boolean(result && result.checks && result.checks.database),
    async execute({ services }) {
      const checks = { database: { ok: true }, store: null, scheduler: null, devices: null };
      try { services.db.get('SELECT 1 AS ok'); } catch (error) { checks.database = { ok: false, error: error.message }; }
      if (services.store?.health) {
        try { checks.store = await services.store.health(); } catch (error) { checks.store = { ok: false, error: error.message }; }
      }
      if (services.scheduler?.status) checks.scheduler = services.scheduler.status();
      const devices = services.db.all('SELECT status, approval_status, last_seen_at FROM android_devices');
      checks.devices = { total: devices.length, active: devices.filter((d) => d.status === 'active').length, approved: devices.filter((d) => d.approval_status === 'approved').length };
      return { ok: Object.values(checks).every((value) => !value || value.ok !== false), checkedAt: new Date().toISOString(), uptimeSeconds: Math.floor(process.uptime()), checks };
    }
  },
  {
    id: 'android.devices.health',
    scope: 'desktop',
    name: 'صحة أجهزة Android',
    description: 'قراءة حالة الأجهزة المسجلة واعتمادها وحداثة آخر اتصال مع إخفاء بيانات الاتصال الحساسة.',
    risk: 'low',
    approval: false,
    inputs: { limit: { type: 'integer', min: 1, max: 100, default: 50 } },
    plan: ['قراءة الأجهزة المسجلة', 'تصنيف الاعتماد والاتصال', 'إخفاء الأسرار وإرجاع المؤشرات'],
    verify: (result) => Boolean(result && Array.isArray(result.items)),
    async execute({ params, services }) {
      const nowMs = Date.now();
      const items = services.db.all('SELECT id, device_name, app_version, status, approval_status, last_seen_at, created_at, updated_at FROM android_devices ORDER BY id DESC LIMIT ?', [params.limit]).map((row) => ({
        id: row.id, name: row.device_name, appVersion: row.app_version, status: row.status, approvalStatus: row.approval_status,
        lastSeenAt: row.last_seen_at, connectedRecently: row.last_seen_at ? nowMs - Date.parse(row.last_seen_at) < 120000 : false,
        createdAt: row.created_at, updatedAt: row.updated_at
      }));
      return { total: items.length, items, source: 'قاعدة الأجهزة المحلية', checkedAt: new Date().toISOString() };
    }
  },
  {
    id: 'command.audit.search',
    scope: 'desktop',
    name: 'بحث سجل الأوامر الآمن',
    description: 'بحث محدود في سجل الأوامر مع إرجاع المعرّف والحالة والقدرة فقط، دون نصوص الطلبات أو النتائج الكاملة.',
    risk: 'low',
    approval: false,
    inputs: { query: { type: 'string', max: 120 }, status: { type: 'string', max: 40 }, limit: { type: 'integer', min: 1, max: 100, default: 25 } },
    plan: ['قراءة آخر سجلات الأوامر', 'تطبيق المرشحات محليًا', 'إرجاع حقول تدقيق غير حساسة'],
    verify: (result) => Boolean(result && Array.isArray(result.items)),
    async execute({ params, services }) {
      const rows = services.db.all('SELECT id, intent, status, plan, employee_id, created_at, updated_at FROM ai_commands ORDER BY id DESC LIMIT 500');
      const query = String(params.query || '').toLowerCase();
      const items = rows.filter((row) => {
        let plan = {}; try { plan = JSON.parse(row.plan || '{}'); } catch { /* malformed legacy row */ }
        return (!params.status || row.status === params.status) && (!query || `${row.intent} ${plan.capability || ''} ${row.status}`.toLowerCase().includes(query));
      }).slice(0, params.limit).map((row) => {
        let plan = {}; try { plan = JSON.parse(row.plan || '{}'); } catch { /* ignore */ }
        return { id: row.id, capability: plan.capability || null, status: row.status, employeeId: row.employee_id, createdAt: row.created_at, updatedAt: row.updated_at };
      });
      return { total: items.length, items, source: 'ai_commands', redacted: true };
    }
  },
  {
    id: 'mcp.usage.analytics',
    scope: 'desktop',
    name: 'تحليلات استخدام MCP',
    description: 'إحصائيات استخدام أدوات MCP حسب القدرة والحالة خلال فترة محددة، دون كشف بيانات الطلبات أو النتائج.',
    risk: 'low',
    approval: false,
    inputs: { days: { type: 'integer', min: 1, max: 90, default: 7 } },
    plan: ['قراءة سجل ai_commands ضمن الفترة', 'تجميع القدرات والحالات', 'إرجاع إحصائيات مجهّلة'],
    verify: (result) => Boolean(result && result.totals),
    async execute({ params, services }) {
      const since = new Date(Date.now() - params.days * 86400000).toISOString();
      const rows = services.db.all('SELECT status, plan FROM ai_commands WHERE created_at >= ? ORDER BY id DESC', [since]);
      const byCapability = {}; const byStatus = {};
      for (const row of rows) { let plan = {}; try { plan = JSON.parse(row.plan || '{}'); } catch { /* ignore */ } const capability = plan.capability || 'unknown'; byCapability[capability] = (byCapability[capability] || 0) + 1; byStatus[row.status] = (byStatus[row.status] || 0) + 1; }
      return { periodDays: params.days, since, totals: { calls: rows.length, capabilities: Object.keys(byCapability).length }, byCapability, byStatus, source: 'ai_commands', redacted: true };
    }
  },
  {
    id: 'operations.daily_report',
    scope: 'desktop',
    name: 'تقرير العمليات اليومي',
    description: 'تقرير قراءة فقط يجمع المبيعات والطلبات والمخزون المنخفض من جسر المتجر.',
    risk: 'low',
    approval: false,
    inputs: { days: { type: 'integer', min: 1, max: 30, default: 1 }, threshold: { type: 'integer', min: 0, max: 1000, default: 5 } },
    plan: ['قراءة ملخص المبيعات', 'قراءة الطلبات', 'قراءة المخزون المنخفض', 'تجميع التقرير دون تعديل'],
    verify: (result) => Boolean(result && result.sales && result.orders && result.lowStock),
    async execute({ params, services }) {
      const [sales, orders, lowStock] = await Promise.all([
        services.store.salesSummary({ days: params.days }),
        services.store.listOrders({ days: params.days, limit: 100 }),
        services.store.lowStock({ threshold: params.threshold, limit: 100 })
      ]);
      return { generatedAt: new Date().toISOString(), periodDays: params.days, sales, orders: { total: orders.total, items: orders.orders }, lowStock: { total: lowStock.total, items: lowStock.items, threshold: lowStock.threshold }, readOnly: true };
    }
  },
  {
    // Phase 3 Task 4 (draft tier): creates a local order DRAFT only. It never
    // confirms, approves, or sends anything; the existing human approval flow
    // (order-drafts approve) and customer confirmation stay mandatory.
    id: 'orders.create_draft',
    scope: 'desktop',
    name: 'إنشاء مسودة طلب (دون اعتماد)',
    description: 'ينشئ مسودة طلب محلية بحالة draft فقط عبر خدمة مسودات الطلبات القائمة. لا يؤكد ولا يعتمد ولا يرسل للعميل؛ الاعتماد البشري والتأكيد منفصلان دائمًا.',
    risk: 'medium',
    approval: true,
    inputs: {
      customerName: { type: 'string', required: true, max: 120 },
      phone: { type: 'string', required: true, max: 30 },
      city: { type: 'string', required: true, max: 80 },
      district: { type: 'string', max: 80 },
      address: { type: 'string', max: 300 },
      paymentMethod: { type: 'enum', values: ['cod', 'jeeb', 'transfer', 'card'], default: 'cod' },
      items: { type: 'array', required: true }
    },
    plan: ['التحقق من الحقول والمنتجات عبر خدمة المسودات', 'إنشاء المسودة بحالة draft', 'إرجاع الملخص دون تأكيد أو اعتماد'],
    verify: (result) => Boolean(result && result.draft && result.draft.status === 'draft'),
    async execute({ params, services }) {
      if (!services.orderDrafts?.startOrUpdate) throw badRequest('خدمة مسودات الطلبات غير متاحة');
      const created = await services.orderDrafts.startOrUpdate({
        customerName: params.customerName,
        phone: params.phone,
        city: params.city,
        district: params.district,
        address: params.address,
        paymentMethod: params.paymentMethod,
        items: params.items
      });
      return { draft: created.draft, created: created.created, duplicate: created.duplicate, summary: created.summary, sendAttempted: false, approved: false };
    }
  },
  {
    // Phase 3 Task 4 (draft tier): builds audience + preflight and creates a
    // dry-run marketing task awaiting human approval. Reuses the exact path of
    // marketing.campaign.prepare without ever sending or scheduling live.
    id: 'campaigns.create_draft',
    scope: 'desktop',
    name: 'إنشاء مسودة حملة (Dry Run)',
    description: 'يبني الجمهور وPreflight وينشئ مهمة Dry Run بانتظار الموافقة البشرية. لا يرسل ولا يجدول إرسالًا حيًا.',
    risk: 'medium',
    approval: true,
    inputs: {
      audienceMode: { type: 'enum', values: ['all', 'customers', 'guests', 'product_buyers', 'inactive', 'repeat', 'cart_abandoners', 'high_value'], default: 'all' },
      productId: { type: 'integer', min: 1, max: 1000000000 },
      minSpend: { type: 'number', min: 0, max: 1000000000 },
      channel: { type: 'enum', values: ['sms', 'whatsapp', 'firebase'], default: 'sms' },
      title: { type: 'string', max: 120 },
      body: { type: 'string', required: true, max: 2000 },
      templateKey: { type: 'string', max: 80 }
    },
    plan: ['بناء الجمهور', 'تشغيل Preflight', 'إنشاء مهمة Dry Run بانتظار الموافقة دون إرسال'],
    verify: (result) => Boolean(result && result.taskId && result.sendAttempted === false),
    async execute({ params, services }) {
      if (!services.audience || !services.marketingPreflight || !services.marketingTasks) throw badRequest('خدمات التسويق غير متاحة');
      const template = params.templateKey ? services.templates?.getByKey(params.templateKey) : null;
      const body = template?.body || params.body;
      const channel = template?.channel || params.channel;
      const audienceData = await services.audience.build({ mode: params.audienceMode, productId: params.productId, minSpend: params.minSpend, limit: 5000 });
      if (audienceData.summary.matchingTotal > audienceData.summary.pageCount) {
        throw badRequest(`الجمهور المطابق ${audienceData.summary.matchingTotal} أكبر من حد التجهيز ${audienceData.summary.pageCount}؛ ضيّق الفلاتر أولًا`);
      }
      const preflightData = await services.marketingPreflight.build({ audience: audienceData, channel, message: { title: params.title || '', body } });
      if (preflightData.readiness?.ready !== true) throw badRequest(`Preflight غير جاهز: ${preflightData.readiness.blockers.join('، ')}`);
      const task = await services.marketingTasks.create({ preflightId: preflightData.id, serviceType: 'campaign', mode: 'dry_run' });
      return { taskId: task.id, taskStatus: task.status, preflightId: preflightData.id, audienceTotal: audienceData.summary.matchingTotal, sendAttempted: false, approved: false };
    }
  }
];

function createCapabilitiesService({ db, key, logs, events, store, messaging, channels, purchaseSegments, fcmCampaigns, audience, reminders, eventCalendar, templates, marketingPreflight, marketingTasks, ssh, scheduler, orderDrafts }) {
  const byId = new Map(CAPABILITIES.map((item) => [item.id, item]));
  const services = { db, store, messaging, channels, purchaseSegments, fcmCampaigns, audience, reminders, eventCalendar, templates, marketingPreflight, marketingTasks, ssh, scheduler, orderDrafts };

  function list() {
    return CAPABILITIES.map((item) => ({
      id: item.id,
      scope: item.scope,
      name: item.name,
      description: item.description,
      risk: item.risk,
      approval: item.approval,
      inputs: Object.fromEntries(Object.entries(item.inputs || {}).map(([name, rule]) => [name, { type: rule.type, required: !!rule.required, default: rule.default }])),
      available: item.available !== false
    }));
  }

  // Full input rules for protocol adapters (MCP). list() intentionally exposes a
  // reduced view for the dashboard; this returns the registry rules verbatim.
  function describe(id) {
    const capability = byId.get(String(id || ''));
    if (!capability) return null;
    return {
      id: capability.id,
      scope: capability.scope,
      name: capability.name,
      description: capability.description,
      risk: capability.risk,
      approval: capability.approval === true,
      available: capability.available !== false,
      inputs: Object.fromEntries(Object.entries(capability.inputs || {}).map(([name, rule]) => [name, { ...rule }]))
    };
  }

  function requireCapability(id) {
    const capability = byId.get(String(id || ''));
    if (!capability) throw notFound('القدرة غير مسجلة');
    if (capability.available === false) throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, capability.unavailableReason || 'القدرة غير متاحة حاليًا', 503);
    return capability;
  }

  function activeDevice(deviceId) {
    const row = db.get('SELECT * FROM android_devices WHERE id = ?', [Number(deviceId)]);
    if (!row || row.status !== 'active' || row.approval_status !== 'approved') throw notFound('الجهاز غير متاح أو غير معتمد');
    return row;
  }

  function resolveDevice(deviceId, capabilityId) {
    const termux = capabilityId.startsWith('worker.termux.');
    const compatible = (row) => /^termux-worker\//.test(row.app_version || '') === termux;
    if (deviceId) {
      const row = activeDevice(deviceId);
      if (!compatible(row)) throw badRequest('القدرة لا تتوافق مع نوع منفذ الجهاز المحدد');
      return row;
    }
    const rows = db.all("SELECT * FROM android_devices WHERE status = 'active' AND approval_status = 'approved' ORDER BY id ASC").filter(compatible);
    if (!rows.length) throw new AppError(ERROR_CODES.VALIDATION, termux ? 'لا يوجد عامل Termux معتمد' : 'لا يوجد جهاز Android معتمد ومتصل', 400);
    if (rows.length > 1) {
      const error = new AppError(ERROR_CODES.VALIDATION, 'أكثر من جهاز متاح؛ حدد الجهاز المطلوب', 400);
      error.devices = rows.map((row) => ({ id: row.id, name: row.device_name }));
      throw error;
    }
    return rows[0];
  }

  function plan(capabilityId, params, deviceId) {
    const capability = requireCapability(capabilityId);
    const clean = validateParams(capability.inputs, params);
    const device = capability.scope === 'android' ? resolveDevice(deviceId, capabilityId) : null;
    if (capability.scope === 'android' && !device.command_secret) {
      throw new AppError(ERROR_CODES.CONFLICT, 'مفتاح أوامر الجهاز غير مهيأ. افتح التطبيق على الهاتف لتوليده.', 409);
    }
    const executor = capability.id.startsWith('worker.termux.')
      ? 'termux'
      : capability.id.startsWith('ssh.') ? 'ssh'
        : capability.scope === 'android' ? 'android' : 'desktop';
    return {
      capability: capability.id,
      scope: capability.scope,
      executor,
      params: clean,
      deviceId: device?.id || null,
      deviceName: device?.device_name || null,
      risk: capability.risk,
      approval: capability.approval === true,
      summary: summarize(capability, clean, device),
      steps: capability.plan || []
    };
  }

  function summarize(capability, params, device) {
    if (capability.id === 'device.send_sms') return `إرسال SMS إلى ${params.to} عبر ${device?.device_name || 'الهاتف'}:\n${params.text}`;
    if (capability.id === 'device.send_whatsapp') return `إرسال واتساب (من الهاتف) إلى ${params.to} عبر ${device?.device_name || 'الهاتف'}:\n${params.text}`;
    if (capability.id === 'device.open_app') return `فتح ${params.app || params.package} على ${device?.device_name || 'الهاتف'}`;
    if (capability.id === 'device.status') return `قراءة حالة ${device?.device_name || 'الهاتف'}`;
    if (capability.id === 'worker.termux.project.scan') return `فحص ملفات المشروع «${params.path}» داخل ${device?.device_name || 'عامل Termux'}`;
    if (capability.id === 'device.status.all') return 'قراءة حالة جميع الأجهزة المسجلة والمتصلة';
    if (capability.id === 'ssh.diagnose') return `تشخيص خادم SSH رقم ${params.connectionId}`;
    if (capability.id === 'ssh.exec') return `تنفيذ أمر على خادم SSH رقم ${params.connectionId}:\n${params.command}`;
    if (capability.id === 'store.products.low_stock') return `منتجات بمخزون ${params.threshold} أو أقل`;
    if (capability.id === 'store.products.search') return `البحث عن «${params.query}» في المتجر`;
    if (capability.id === 'store.orders.today') return `طلبات آخر ${params.days} يوم`;
    if (capability.id === 'store.sales.summary') return `ملخص المبيعات آخر ${params.days} يوم`;
    if (capability.id === 'crm.customers.search') return `البحث عن عميل «${params.query}»`;
    if (capability.id === 'crm.customers.get') return `تفاصيل العميل #${params.id}`;
    if (capability.id === 'store.orders.get') return `حالة الطلب #${params.orderId} للرقم ${params.phone}`;
    if (capability.id === 'store.products.update') return `تعديل المنتج #${params.id}`;
    if (capability.id === 'store.products.archive') return `أرشفة المنتج #${params.id}`;
    if (capability.id === 'store.orders.update_status') return `تحديث حالة الطلب #${params.orderId} إلى ${params.status}`;
    if (capability.id === 'crm.customers.update') return `تعديل بيانات العميل #${params.id}`;
    if (capability.id === 'messaging.send_whatsapp') return `إرسال WhatsApp إلى المحادثة #${params.conversationId}`;
    return capability.name;
  }

  function capabilitySupport(descriptor, device) {
    const minAppVersion = descriptor?.minAppVersion || appVersion.minVersionFor(descriptor?.id);
    if (!minAppVersion) return { supported: true, minAppVersion: null, appVersion: device?.app_version || null };
    return {
      supported: appVersion.supports(device?.app_version, minAppVersion),
      minAppVersion,
      appVersion: device?.app_version || null
    };
  }

  function canonical(envelope) {
    return ['ALAMIA-CMD1', envelope.id, String(envelope.deviceId), envelope.capability, envelope.paramsHash, envelope.expiresAt, envelope.nonce].join('\n');
  }

  function secretFor(device) {
    const secret = security.decryptSecret(device.command_secret, key);
    if (!secret) throw new AppError(ERROR_CODES.CONFLICT, 'مفتاح أوامر الجهاز غير قابل للقراءة؛ أعد توليده من الهاتف', 409);
    return secret;
  }

  function sign(device, envelope) {
    return crypto.createHmac('sha256', secretFor(device)).update(canonical(envelope)).digest('hex');
  }

  function rotateCommandKey(deviceId) {
    const device = activeDevice(deviceId);
    const secret = security.newToken();
    db.run('UPDATE android_devices SET command_secret = ?, updated_at = ? WHERE id = ?', [security.encryptSecret(secret, key), now(), device.id]);
    db.run("UPDATE android_commands SET status = 'cancelled', finished_at = ?, error = ? WHERE device_id = ? AND status IN ('queued','delivered')", [now(), 'أُلغي بعد تدوير مفتاح الأوامر', device.id]);
    logs?.info('android_command', 'تدوير مفتاح أوامر جهاز', { deviceId: device.id });
    return { commandSecret: secret, keyId: `cmd-${device.id}-${Date.now()}`, rotatedAt: now() };
  }

  async function dispatch({ capability, params, deviceId, aiCommandId = null, employeeId = null, approvedBy = null }) {
    const planned = plan(capability, params, deviceId);
    const descriptor = requireCapability(planned.capability);
    if (descriptor.scope === 'android') {
      const device = activeDevice(planned.deviceId);
      const support = capabilitySupport(descriptor, device);
      if (support.supported === false) {
        // فشل مبكر وواضح بدل إدراج أمر سيرفضه الهاتف بـ UNSUPPORTED_CAPABILITY.
        throw new AppError(
          ERROR_CODES.CONFLICT,
          `تطبيق الهاتف «${device.device_name}» إصدار ${support.appVersion} لا يدعم «${descriptor.name}»؛ المطلوب ${support.minAppVersion} أو أحدث. حدّث تطبيق الأندرويد ثم أعد المحاولة.`,
          409,
          { code: 'APP_VERSION_TOO_OLD', capability: descriptor.id, deviceId: Number(device.id), appVersion: support.appVersion, minAppVersion: support.minAppVersion }
        );
      }
      const id = crypto.randomUUID();
      const paramsJson = JSON.stringify(planned.params);
      const envelope = {
        id,
        deviceId: device.id,
        capability: descriptor.id,
        paramsHash: security.sha256(paramsJson),
        expiresAt: new Date(Date.now() + (descriptor.ttlSeconds || 300) * 1000).toISOString(),
        nonce: crypto.randomBytes(16).toString('hex')
      };
      const signature = sign(device, envelope);
      db.run(
        `INSERT INTO android_commands (id, ai_command_id, device_id, capability, params, status, signature, nonce, expires_at, created_by, approved_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, aiCommandId, device.id, descriptor.id, paramsJson, 'queued', signature, envelope.nonce, envelope.expiresAt, employeeId, approvedBy, now()]
      );
      events?.emit('android.command.queued', { id, deviceId: device.id, capability: descriptor.id });
      logs?.info('android_command', 'إدراج أمر Android في الطابور', { commandId: id, deviceId: device.id, capability: descriptor.id });
      return {
        status: 'queued',
        commandId: id,
        capability: descriptor.id,
        deviceId: device.id,
        deviceName: device.device_name,
        appVersion: device.app_version || null,
        versionVerified: support.supported === true,
        expiresAt: envelope.expiresAt,
        summary: planned.summary,
        plan: planned.steps
      };
    }

    try {
      const result = await descriptor.execute({ params: planned.params, services });
      if (descriptor.verify && !descriptor.verify(result)) {
        if (result && result.partial) {
          return { status: 'failed', capability: descriptor.id, result, error: result.error || 'فشلت إحدى خطوات المهمة', summary: planned.summary, plan: planned.steps };
        }
        throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'تم التنفيذ لكن فشل التحقق من النتيجة', 502);
      }
      events?.emit('capability.executed', { capability: descriptor.id, ok: true });
      logs?.info('capability', 'نتيجة القدرة الفعلية', { capability: descriptor.id, aiCommandId, status: 'succeeded', output: descriptor.approval ? { verified: true } : result });
      return { status: 'succeeded', capability: descriptor.id, result, summary: planned.summary, plan: planned.steps };
    } catch (error) {
      events?.emit('capability.executed', { capability: descriptor.id, ok: false, error: error.message });
      logs?.error('capability', 'فشل تنفيذ قدرة سطح المكتب', { capability: descriptor.id, error: error.message });
      throw error;
    }
  }

  function expireStale(deviceId = null) {
    const timestamp = now();
    const where = "status IN ('queued','delivered') AND expires_at < ?";
    const stale = db.all(`SELECT * FROM android_commands WHERE ${where}${deviceId ? ' AND device_id=?' : ''}`, deviceId ? [timestamp, Number(deviceId)] : [timestamp]);
    if (!stale.length) return;
    db.transaction(() => {
      for (const command of stale) {
        db.run("UPDATE android_commands SET status='expired', finished_at=?, error='انتهت صلاحية الأمر' WHERE id=?", [timestamp, command.id]);
        syncAiCommand(command, 'failed', { message: 'انتهت صلاحية أمر الهاتف دون نتيجة مؤكدة؛ لم تتم إعادة الإرسال.', code: 'COMMAND_EXPIRED', capability: command.capability, commandId: command.id });
      }
    });
    for (const command of stale) {
      events?.emit('android.command.finished', { id: command.id, deviceId: command.device_id, status: 'expired' });
      logs?.info('android_command', 'انتهت صلاحية أمر Android', { commandId: command.id, deviceId: command.device_id, aiCommandId: command.ai_command_id });
    }
  }

  function pullForDevice(deviceId, after = null) {
    expireStale(deviceId);
    const device = activeDevice(deviceId);
    const rows = db.all(
      `SELECT * FROM android_commands WHERE device_id = ? AND status IN ('queued','delivered')
       ${after ? 'AND created_at >= ?' : ''} ORDER BY created_at ASC LIMIT 20`,
      after ? [device.id, String(after)] : [device.id]
    );
    const items = rows.map((row) => {
      const params = safeJson(row.params) || {};
      const envelope = {
        id: row.id,
        deviceId: device.id,
        capability: row.capability,
        paramsHash: security.sha256(row.params),
        expiresAt: row.expires_at,
        nonce: row.nonce
      };
      return {
        ...envelope,
        params,
        paramsCanonical: row.params,
        signature: row.signature,
        createdAt: row.created_at
      };
    });
    if (items.length) {
      db.run("UPDATE android_commands SET status='delivered', delivered_at=COALESCE(delivered_at, ?) WHERE device_id=? AND status='queued'", [now(), device.id]);
    }
    return { items, serverTime: now(), deviceId: device.id };
  }

  function acknowledge(deviceId, commandId) {
    const command = db.get('SELECT * FROM android_commands WHERE id = ? AND device_id = ?', [String(commandId), Number(deviceId)]);
    if (!command) throw notFound('الأمر غير موجود لهذا الجهاز');
    if (['cancelled', 'expired', 'rejected'].includes(command.status)) throw conflict('الأمر لم يعد قابلًا للتنفيذ');
    db.run("UPDATE android_commands SET status = CASE WHEN status='queued' THEN 'delivered' ELSE status END, delivered_at = COALESCE(delivered_at, ?) WHERE id = ?", [now(), command.id]);
    return { acknowledged: true, commandId: command.id, status: 'delivered' };
  }

  function reportResult(deviceId, commandId, payload = {}) {
    expireStale(deviceId);
    const command = db.get('SELECT * FROM android_commands WHERE id = ? AND device_id = ?', [String(commandId), Number(deviceId)]);
    if (!command) throw notFound('الأمر غير موجود لهذا الجهاز');
    if (['succeeded', 'failed', 'expired', 'cancelled', 'rejected'].includes(command.status)) {
      return { accepted: true, duplicate: true, status: command.status, commandId: command.id };
    }
    const status = payload.status === 'succeeded' ? 'succeeded' : payload.status === 'failed' ? 'failed' : null;
    if (!status) throw badRequest('حالة النتيجة يجب أن تكون succeeded أو failed');
    const descriptor = requireCapability(command.capability);
    const result = payload.result && typeof payload.result === 'object' ? payload.result : null;
    if (status === 'succeeded' && descriptor.verify && !descriptor.verify(result)) {
      db.run('UPDATE android_commands SET status=?, result=?, error=?, finished_at=? WHERE id=?', ['failed', JSON.stringify(result), 'فشل التحقق من نتيجة الهاتف', now(), command.id]);
      syncAiCommand(command, 'failed', { message: 'فشل التحقق من نتيجة الهاتف', data: result });
      throw new AppError(ERROR_CODES.VALIDATION, 'نتيجة الهاتف لا تطابق تحقق القدرة', 422);
    }
    const error = payload.error ? String(payload.error).slice(0, 1000) : null;
    db.run(
      'UPDATE android_commands SET status=?, result=?, error=?, started_at=COALESCE(?, started_at), finished_at=?, attempts=attempts+1 WHERE id=?',
      [status, result ? JSON.stringify(result) : null, error, payload.startedAt ? String(payload.startedAt) : null, now(), command.id]
    );
    syncAiCommand(command, status === 'succeeded' ? 'completed' : 'failed', {
      summary: status === 'succeeded' ? describeResult(command.capability, result) : `فشل تنفيذ ${descriptor.name}: ${error || 'خطأ غير معروف'}`,
      data: result,
      error,
      source: `الهاتف: ${deviceName(command.device_id)}`
    });
    events?.emit('android.command.finished', { id: command.id, deviceId: command.device_id, status });
    const trace = safeJson(db.getSetting(`admin.command.context.${command.ai_command_id}`)) || {};
    logs?.info('android_command', 'استلام نتيجة أمر Android', { ...trace, commandId: command.id, aiCommandId: command.ai_command_id, deviceId: command.device_id, status, output: command.capability === 'device.send_sms' ? { providerAccepted: status === 'succeeded' } : result });
    return { accepted: true, duplicate: false, status, commandId: command.id };
  }

  function describeResult(capability, result) {
    if (capability === 'worker.termux.status') return `حالة عامل Termux: ${result?.data?.runtime || 'غير معروفة'} — ${result?.data?.platform || ''}${result?.data?.tools?.npm ? ` — npm ${result.data.tools.npm}` : ''}.`;
    if (capability === 'worker.termux.project.scan') {
      const data = result?.data || {};
      const recent = [...(data.files || [])].sort((a, b) => String(b.modifiedAt).localeCompare(String(a.modifiedAt))).slice(0, 3);
      return `فُحص المشروع «${data.relativeRoot || data.root || ''}»: ${data.total ?? 0} ملف${data.truncated ? ' (القائمة مختصرة)' : ''}.${recent.length ? ` أحدث الملفات: ${recent.map((file) => file.path).join('، ')}.` : ''}`;
    }
    if (capability === 'device.status' && result?.data) {
      const data = result.data;
      return `حالة ${data.model || 'الهاتف'}: البطارية ${data.battery?.level ?? 'غير معروفة'}%${data.battery?.charging ? ' (تشحن)' : ''}، الشبكة ${data.network?.type || 'غير معروفة'}، التخزين المتاح ${data.storage?.freeMb ?? 'غير معروف'}MB.`;
    }
    if (capability === 'device.open_app') return `تم فتح ${result?.data?.app || result?.data?.package || 'التطبيق'} على الهاتف.`;
    if (capability === 'device.send_sms') return `تم إرسال SMS إلى نظام الهاتف${result?.data?.messageId ? ` (${result.data.messageId})` : ''}. حالة الإرسال: ${result?.data?.delivery || 'dispatched'} — لا يؤكد وصول الرسالة إلى المستلم.`;
    return 'تم تنفيذ الأمر على الهاتف والتحقق من النتيجة.';
  }

  function deviceName(deviceId) {
    return db.get('SELECT device_name FROM android_devices WHERE id = ?', [Number(deviceId)])?.device_name || `#${deviceId}`;
  }

  function syncAiCommand(command, status, result) {
    if (!command.ai_command_id) return;
    db.run('UPDATE ai_commands SET status = ?, result = ?, updated_at = ? WHERE id = ?', [status, JSON.stringify(result), now(), command.ai_command_id]);
  }

  function listCommands({ deviceId = null, status = null, limit = 50 } = {}) {
    expireStale(deviceId || null);
    const where = [];
    const params = [];
    if (deviceId) { where.push('c.device_id = ?'); params.push(Number(deviceId)); }
    if (status) { where.push('c.status = ?'); params.push(String(status)); }
    const rows = db.all(
      `SELECT c.*, d.device_name FROM android_commands c JOIN android_devices d ON d.id = c.device_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY c.created_at DESC LIMIT ?`,
      [...params, Math.min(100, Math.max(1, Number(limit) || 50))]
    );
    return { items: rows.map(mapCommand) };
  }

  function getCommand(id) {
    const row = db.get('SELECT c.*, d.device_name FROM android_commands c JOIN android_devices d ON d.id = c.device_id WHERE c.id = ?', [String(id)]);
    return row ? mapCommand(row) : null;
  }

  function cancelCommand(id, employeeId = null) {
    const row = db.get('SELECT * FROM android_commands WHERE id = ?', [String(id)]);
    if (!row) throw notFound('الأمر غير موجود');
    if (['succeeded', 'failed', 'expired', 'cancelled', 'rejected'].includes(row.status)) throw badRequest('لا يمكن إلغاء أمر منتهٍ');
    db.run("UPDATE android_commands SET status='cancelled', finished_at=?, error=? WHERE id=?", [now(), 'أُلغي من لوحة التحكم', row.id]);
    if (row.ai_command_id) syncAiCommand(row, 'cancelled', { message: 'أُلغي الأمر من لوحة التحكم' });
    logs?.info('android_command', 'إلغاء أمر Android', { commandId: row.id, employeeId });
    return { cancelled: true, commandId: row.id };
  }

  function mapCommand(row) {
    return {
      id: row.id,
      aiCommandId: row.ai_command_id,
      deviceId: row.device_id,
      deviceName: row.device_name,
      capability: row.capability,
      params: safeJson(row.params) || {},
      status: row.status,
      createdAt: row.created_at,
      deliveredAt: row.delivered_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      result: safeJson(row.result),
      error: row.error,
      attempts: row.attempts
    };
  }

  function safeJson(value) {
    try { return JSON.parse(value); } catch { return null; }
  }

  return {
    list,
    describe,
    plan,
    dispatch,
    pullForDevice,
    acknowledge,
    reportResult,
    rotateCommandKey,
    listCommands,
    getCommand,
    cancelCommand,
    expireStale,
    capabilitySupport
  };
}

module.exports = { createCapabilitiesService, CAPABILITIES };
