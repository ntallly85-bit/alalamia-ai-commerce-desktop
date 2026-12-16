'use strict';

/**
 * Arabic intent engine for the admin Command Center.
 *
 * Two independent understanding paths feed one decision:
 *  - the local scorer (keywords, synonyms, word order, periods)
 *  - the local model (JSON, tolerant parsing)
 * The decision never rejects a command that the local scorer understands,
 * and only asks for clarification when two real intents compete.
 */

function normalizeArabic(text) {
  return String(text || '')
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ئ/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function normalizeDigits(text) {
  return String(text ?? '')
    .replace(/[\u0660-\u0669]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (digit) => String(digit.charCodeAt(0) - 0x06F0));
}

const PERIODS = [
  { key: 'week', days: 7, label: 'آخر 7 أيام', patterns: [/اسبوع/, /7 ايام/, /سبعه ايام/, /هذا الاسبوع/, /weekly/, /الايام الماضيه/, /ايام ماضيه/, /الايام الاخيره/, /اخر ايام/, /الايام السابقه/] },
  { key: 'month', days: 30, label: 'آخر 30 يومًا', patterns: [/شهر/, /30 يوم/, /monthly/] },
  { key: 'yesterday', days: 2, label: 'آخر يومين (منها أمس)', patterns: [/امس/, /البارحه/, /yesterday/] },
  { key: 'today', days: 1, label: 'اليوم', patterns: [/اليوم/, /النهارده/, /today/] }
];

function extractPeriod(text) {
  const normalized = normalizeArabic(normalizeDigits(text));
  for (const period of PERIODS) {
    if (period.patterns.some((pattern) => pattern.test(normalized))) {
      return { key: period.key, days: period.days, label: period.label };
    }
  }
  const match = normalized.match(/(?:اخر|خلال|في|من|عن)\s*(\d{1,2})\s*(?:يوم|ايام)/)
    || normalized.match(/(\d{1,2})\s*(?:يوم|ايام)/);
  if (match) {
    const days = Math.min(90, Math.max(1, Number(match[1])));
    return { key: `days_${days}`, days, label: `آخر ${days} يوم` };
  }
  return null;
}

function extractLimit(text) {
  const normalized = normalizeArabic(normalizeDigits(text));
  const match = normalized.match(/(\d{1,2})\s*(?:منتج|منتجات|صنف|اصناف|عناصر)/)
    || normalized.match(/(?:افضل|اكثر|اعلي|احسن|اول)\s*(\d{1,2})/);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 1) return null;
  return Math.min(20, value);
}

const PLAN = {
  sales_analysis: ['قراءة مؤشرات النشاط من قاعدة البيانات', 'تجميع ملخص الأداء للفترة', 'عرض الأرقام الحقيقية مع مصدرها'],
  weekly_report: ['قراءة بيانات آخر 7 أيام', 'تجميع المؤشرات اليومية', 'عرض التقرير مع مصدره'],
  top_products: ['جلب المنتجات من جسر المتجر', 'ترتيبها حسب بيانات المتجر', 'عرض القائمة مع السعر والتوفر'],
  unanswered_messages: ['فحص المحادثات المفتوحة', 'تحديد التي آخر رسالة فيها من العميل', 'عرض القائمة'],
  customer_language: ['قراءة لغة المساعد الحالية', 'اقتراح تحديث اللهجة', 'انتظار موافقة المستخدم قبل الحفظ'],
  price_policy: ['مراجعة تعليمات AI النشطة', 'اقتراح قاعدة منع اختلاق الأسعار', 'انتظار موافقة المستخدم قبل التفعيل'],
  campaign_prepare: ['تحديد المنتجات المستهدفة', 'إعداد مسودة الحملة', 'عرض المعاينة', 'طلب موافقة صريحة قبل أي إرسال'],
  pause_ai: ['تحديد نطاق الرد التلقائي', 'عرض ما سيتغير', 'طلب موافقة صريحة قبل الإيقاف'],
  agents_review: ['قراءة الوكلاء المسجلين', 'تجميع مؤشرات الأوامر والأخطاء', 'عرض الحالات'],
  system_status: ['فحص قاعدة البيانات', 'فحص الاتصال بالمتجر', 'فحص مزودات النموذج', 'عرض الحالة'],
  bridge_check: ['قراءة إعدادات الجسر', 'إرسال طلب موقّع للمتجر', 'عرض المرحلة والنتيجة'],
  device_status: ['تحديد الجهاز', 'إرسال طلب الحالة الموقّع', 'التحقق من البطارية والشبكة'],
  device_status_all: ['قراءة الأجهزة المسجلة', 'تجميع الحالة الحالية لكل جهاز', 'عرض الأجهزة المعتمدة والمتصلة ومصدر الحالة'],
  device_open_app: ['تحديد التطبيق', 'إرسال الأمر إلى الهاتف', 'التحقق من إطلاق التطبيق'],
  device_send_sms: ['التحقق من الرقم والنص', 'طلب موافقة من لوحة التحكم', 'إرسال الأمر إلى الهاتف', 'تسجيل نتيجة الإرسال'],
  low_stock: ['قراءة المخزون من المتجر', 'تصفية المنتجات المنخفضة', 'عرض القائمة والتغطية'],
  orders_today: ['قراءة الطلبات من مصدر المتجر', 'تصفية الفترة', 'عرض الحالات والمبالغ'],
  sales_report: ['قراءة الطلبات المكتملة', 'تجميع الإيرادات', 'عرض التقرير مع المصدر'],
  customer_search: ['قراءة عملاء النظام', 'تنفيذ البحث', 'عرض النتائج'],
  unsupported: ['تحليل الأمر وتحديد الخدمة المناسبة']
};

const INTENT_META = {
  sales_analysis: { agent: 'analytics', label: 'تحليل نشاط المحادثات (ليس مبيعات)' },
  weekly_report: { agent: 'analytics', label: 'تقرير نشاط المحادثات الأسبوعي (ليس مبيعات)' },
  top_products: { agent: 'analytics', label: 'أكثر المنتجات مبيعًا' },
  unanswered_messages: { agent: 'customer_service', label: 'الرسائل غير المجاب عنها' },
  customer_language: { agent: 'customer_service', label: 'تغيير لغة مساعد خدمة العملاء', mutating: true, approval: true },
  price_policy: { agent: 'customer_service', label: 'سياسة الأسعار' },
  campaign_prepare: { agent: 'marketing', label: 'تجهيز حملة تسويقية', mutating: true, approval: true },
  pause_ai: { agent: 'customer_service', label: 'إيقاف الرد التلقائي', mutating: true, approval: true },
  agents_review: { agent: 'system_monitor', label: 'مراجعة أداء الوكلاء' },
  system_status: { agent: 'system_monitor', label: 'حالة النظام' },
  bridge_check: { agent: 'system_monitor', label: 'فحص اتصال المتجر' },
  device_status: { agent: 'system_monitor', label: 'حالة الهاتف' },
  device_status_all: { agent: 'system_monitor', label: 'حالة الأجهزة المتصلة' },
  device_open_app: { agent: 'system_monitor', label: 'فتح تطبيق على الهاتف' },
  device_send_sms: { agent: 'system_monitor', label: 'إرسال SMS من الهاتف', mutating: true, approval: true },
  low_stock: { agent: 'analytics', label: 'المنتجات منخفضة المخزون' },
  orders_today: { agent: 'analytics', label: 'طلبات اليوم' },
  sales_report: { agent: 'analytics', label: 'تقرير المبيعات والإيرادات' },
  customer_search: { agent: 'customer_service', label: 'البحث عن عميل' },
  unsupported: { agent: 'system_monitor', label: 'أمر غير مصنف' }
};

const ALIASES = {
  sales_analytics: 'sales_analysis',
  report: 'weekly_report',
  weekly: 'weekly_report',
  weekly_sales: 'weekly_report',
  best_sellers: 'top_products',
  best_products: 'top_products',
  popular_products: 'top_products',
  products: 'top_products',
  unanswered: 'unanswered_messages',
  pending_messages: 'unanswered_messages',
  language: 'customer_language',
  ai_language: 'customer_language',
  pricing: 'price_policy',
  price_guard: 'price_policy',
  campaign: 'campaign_prepare',
  create_campaign: 'campaign_prepare',
  stop_ai: 'pause_ai',
  disable_ai: 'pause_ai',
  pause: 'pause_ai',
  agents: 'agents_review',
  agent_review: 'agents_review',
  status: 'system_status',
  system: 'system_status',
  health: 'system_status',
  bridge: 'bridge_check',
  connection_check: 'bridge_check',
  store_check: 'bridge_check',
  phone_status: 'device_status',
  battery: 'device_status',
  device: 'device_status',
  open_app: 'device_open_app',
  send_sms: 'device_send_sms',
  sms: 'device_send_sms',
  low_stock: 'low_stock',
  stock_low: 'low_stock',
  orders: 'orders_today',
  today_orders: 'orders_today',
  revenue: 'sales_report',
  sales: 'sales_report',
  sales_report: 'sales_report',
  customers: 'customer_search',
  find_customer: 'customer_search',
  unknown: 'unsupported',
  none: 'unsupported'
};

function canonicalIntent(value) {
  const key = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (INTENT_META[key]) return key;
  return ALIASES[key] || null;
}

const hasAny = (text, words) => words.some((word) => text.includes(word));
const hasAll = (text, groups) => groups.every((group) => hasAny(text, group));

const PRODUCT_WORDS = ['منتج', 'منتجات', 'اصناف', 'سلع', 'اصنافنا'];
const SALES_WORDS = ['مبيعات', 'مبيعاتنا', 'بيع', 'بعنا', 'بعت', 'ايراد', 'ارباح', 'دخل'];
const ANALYSIS_WORDS = ['حلل', 'تحليل', 'ملخص', 'احصائيات', 'مؤشرات', 'كيف كانت', 'كيف كان', 'تقرير', 'اداء'];
const BEST_WORDS = ['اكثر', 'اعلي', 'افضل', 'احسن', 'مميز', 'مميزه', 'افضل'];
const MUTATE_WORDS = ['فعل', 'فعّل', 'طبق', 'امنع', 'منع', 'لا تسمح', 'لا تؤكد', 'غير', 'عدل', 'اضف', 'حدث', 'شدد'];

/** Scores one intent. Returns 0 when the intent's anchor is missing. */
const SCORERS = {
  sales_analysis(text) {
    if (hasAny(text, ['وكيل', 'وكلاء'])) return 0;
    const hasDomain = hasAny(text, SALES_WORDS) || hasAny(text, ['متجر', 'المتجر', 'المنصه']);
    if (!hasDomain && !(text.includes('تقرير') && text.includes('شهر'))) return 0;
    if (!hasAny(text, SALES_WORDS) && !hasAny(text, ANALYSIS_WORDS)) return 0;
    let score = 0;
    if (hasAny(text, SALES_WORDS)) score += 2;
    if (hasAny(text, ANALYSIS_WORDS)) score += 2;
    if (hasAny(text, ['اعرض', 'اعطني', 'اريد', 'ابغى', 'عايز'])) score += 1;
    if (text.includes('اداء') && !hasAny(text, PRODUCT_WORDS)) score += 1;
    if (text.includes('تقرير') && !hasAny(text, ['اسبوع', 'شهر'])) score += 1;
    if (text.includes('تقرير') && text.includes('شهر')) score += 2;
    if (text.includes('اداء') && hasAny(text, ['متجر', 'المتجر', 'المنصه'])) score += 2;
    if (hasAny(text, PRODUCT_WORDS) && hasAny(text, BEST_WORDS)) score -= 4;
    if (hasAny(text, ['حمل', 'حمله'])) score -= 3;
    return Math.max(0, score);
  },
  weekly_report(text) {
    if (hasAny(text, ['مبيعات', 'ايرادات', 'إيرادات', 'sales', 'revenue'])) return 0;
    const explicitWeek = hasAny(text, ['اسبوع', '7 ايام', 'سبعه ايام', 'weekly'])
      || (text.includes('ايام') && hasAny(text, ['الماضيه', 'الاخيره', 'السابقه']));
    if (!explicitWeek) return 0;
    let score = 3;
    if (hasAny(text, ['تقرير', 'ملخص', 'احصائيات', 'اداء', 'مبيعات', 'اعطني', 'اعرض'])) score += 1;
    return score;
  },
  top_products(text) {
    if (!hasAny(text, PRODUCT_WORDS)) return 0;
    let score = 2;
    if (hasAny(text, BEST_WORDS)) score += 1;
    if (hasAny(text, ['مبيع', 'مبيعات', 'رواج', 'شعبيه', 'اداء'])) score += 1;
    if (hasAny(text, ['قائمه', 'اعرض', 'اعطني', 'اريد'])) score += 1;
    if (hasAny(text, ['حمل', 'حمله', 'تقرير'])) score -= 1;
    return Math.max(0, score);
  },
  unanswered_messages(text) {
    if (!hasAny(text, ['رسائل', 'رساله', 'محادثات', 'محادثه', 'استفسارات', 'عملاء', 'واتساب'])) return 0;
    let score = 2;
    if (hasAny(text, ['لم يتم الرد', 'بدون رد', 'بلا رد', 'غير مجاب', 'غير مجابه', 'ما احد رد', 'لم يرد', 'بدون اجابه', 'بانتظار الرد', 'معلقه', 'معلقة', 'بدون ردود'])) score += 3;
    if (text.includes('رد') && hasAny(text, ['لم', 'بدون', 'بلا', 'غير'])) score += 1;
    return score;
  },
  customer_language(text) {
    if (!hasAny(text, ['لغه', 'لغة'])) return 0;
    if (!hasAny(text, ['عربي', 'انجليزي', 'english', 'arabic'])) return 0;
    let score = 3;
    if (hasAny(text, ['مساعد', 'خدمه العملاء', 'المساعد', 'الذكاء'])) score += 1;
    if (hasAny(text, ['اجعل', 'خلي', 'غير', 'حول', 'بدل', 'اضبط'])) score += 1;
    return score;
  },
  price_policy(text) {
    if (!hasAny(text, ['سعر', 'اسعار', 'تسعير'])) return 0;
    if (!hasAny(text, ['سياسه', 'قاعده', 'قواعد', 'منع', 'لا تسمح', 'لا تؤكد', 'اختلاق', 'تخمين', 'غير موجود', 'موجوده'])) return 0;
    let score = 4;
    if (hasAny(text, ['اعرض', 'ما هي', 'وضح', 'سياسه الحاليه', 'الحاليه'])) score += 1;
    if (hasAny(text, MUTATE_WORDS)) score += 1;
    return score;
  },
  campaign_prepare(text) {
    if (!hasAny(text, ['حمله', 'حملات', 'تسويق', 'اعلان', 'اعلانات'])) return 0;
    if (!hasAny(text, ['جهز', 'انشئ', 'اعد', 'خطط', 'خطه', 'ابدأ', 'تحضير', 'صمم'])) return 0;
    return 4;
  },
  pause_ai(text) {
    if (!hasAny(text, ['ايقاف', 'اوقف', 'علق', 'تعليق', 'وقف', 'عطل', 'ايقف', 'اوقفوا'])) return 0;
    if (!hasAny(text, ['مساعد', 'الرد', 'تلقائي', 'بوت', 'الذكاء', 'ai'])) return 0;
    let score = 4;
    if (hasAny(text, ['مؤقت', 'مؤقتا', 'مؤقته'])) score += 1;
    return score;
  },
  agents_review(text) {
    if (!hasAny(text, ['وكيل', 'وكلاء', 'agents'])) return 0;
    if (!hasAny(text, ['راجع', 'مراجعه', 'اداء', 'حاله', 'حالات', 'سجل', 'تقارير', 'مؤشرات'])) return 0;
    return 5;
  },
  system_status(text) {
    if (hasAny(text, ['حاله النظام', 'وضع النظام', 'صحه النظام', 'حاله التطبيق', 'حاله المنصه', 'حاله الخادم', 'حاله السيرفر'])) return 5;
    if (hasAny(text, ['هل يعمل', 'شغال', 'النظام يعمل', 'حاله المنظومه'])) return 4;
    return 0;
  },
  bridge_check(text) {
    if (!hasAny(text, ['اتصال', 'الجسر', 'bridge', 'laravel'])) return 0;
    let score = 2;
    if (hasAny(text, ['افحص', 'فحص', 'اختبر', 'اختبار', 'تحقق', 'تاكد', 'جرب'])) score += 2;
    if (hasAny(text, ['متجر', 'المتجر', 'الخادم', 'السيرفر', 'الجسر'])) score += 1;
    if (hasAny(text, ['حاله', 'حالة']) && hasAny(text, ['اتصال', 'الجسر'])) score += 2;
    return score;
  },
  device_status(text) {
    if (!hasAny(text, ['هاتف', 'جهاز', 'اجهزه', 'اجهزة', 'بطاريه', 'بطارية', 'phone', 'battery', 'android'])) return 0;
    if (!hasAny(text, ['حاله', 'حالة', 'وضع', 'status', 'بطاريه', 'بطارية', 'battery', 'متصل', 'connected'])) return 0;
    let score = hasAny(text, ['بطاريه', 'بطارية', 'battery']) ? 5 : 3;
    if (hasAny(text, ['حاله', 'حالة', 'status', 'وضع'])) score += 2;
    if (hasAny(text, ['متصل', 'connected', 'الشبكه', 'الشبكة'])) score += 1;
    return score;
  },
  device_status_all(text) {
    if (!hasAny(text, ['اجهزه', 'اجهزة', 'devices'])) return 0;
    if (!hasAny(text, ['افحص', 'فحص', 'اعرض', 'عرض', 'متصل', 'متصله', 'متصلة', 'حاله', 'حالة', 'status'])) return 0;
    return 7;
  },
  device_open_app(text) {
    if (!hasAny(text, ['افتح', 'شغل', 'open', 'launch'])) return 0;
    if (!hasAny(text, ['تطبيق', 'واتساب', 'whatsapp', 'اعدادات', 'إعدادات', 'كاميرا', 'كروم', 'settings', 'camera', 'chrome'])) return 0;
    return hasAny(text, ['هاتف', 'phone', 'على الهاتف']) ? 6 : 5;
  },
  device_send_sms(text) {
    if (!hasAny(text, ['sms', 'رساله نصيه', 'رسالة نصية', 'نصيه', 'نصية'])) return 0;
    if (!hasAny(text, ['ارسل', 'أرسل', 'send'])) return 0;
    return 6;
  },
  low_stock(text) {
    const low = hasAny(text, ['منخفض', 'قليل', 'اوشك', 'أوشك', 'نفاد', 'نفد', 'low']);
    if (!low) return 0;
    if (!hasAny(text, ['مخزون', 'stock']) && !hasAny(text, ['نفاد', 'نفد', 'اوشك', 'أوشك'])) return 0;
    return 6;
  },
  orders_today(text) {
    if (!hasAny(text, ['طلبات', 'طلب', 'طلبية', 'orders'])) return 0;
    let score = hasAny(text, ['اليوم', 'today', 'امس', 'أمس', 'الاسبوع', 'الأسبوع']) ? 6 : 4;
    if (hasAny(text, ['كم', 'عدد', 'لدينا', 'عندنا'])) score += 1;
    return score;
  },
  sales_report(text) {
    if (!hasAny(text, ['ايرادات', 'إيرادات', 'revenue'])) return 0;
    return hasAny(text, ['تقرير', 'ملخص', 'اعرض', 'أعرض', 'report', 'ايراد', 'إيراد']) ? 7 : 6;
  },
  customer_search(text) {
    if (!hasAny(text, ['عميل', 'عميله', 'عميلة', 'customer'])) return 0;
    if (!hasAny(text, ['ابحث', 'بحث', 'اعرض', 'جد', 'find', 'search'])) return 0;
    return 5;
  }
};

const MIN_SCORE = {
  sales_analysis: 2,
  weekly_report: 4,
  top_products: 3,
  unanswered_messages: 4,
  customer_language: 3,
  price_policy: 4,
  campaign_prepare: 4,
  pause_ai: 4,
  agents_review: 4,
  system_status: 4,
  bridge_check: 4,
  device_status: 4,
  device_status_all: 4,
  device_open_app: 4,
  device_send_sms: 4,
  low_stock: 4,
  orders_today: 4,
  sales_report: 4,
  customer_search: 4
};

function classifyCommand(text) {
  const value = String(text || '').trim();
  const normalized = normalizeArabic(normalizeDigits(value));
  if (!value) {
    return { type: 'unsupported', ...INTENT_META.unsupported, text: value, confidence: 0, scores: {}, empty: true };
  }
  const scores = {};
  for (const [intent, scorer] of Object.entries(SCORERS)) scores[intent] = scorer(normalized);
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  let [bestIntent, bestScore] = ranked[0];
  let [secondIntent, secondScore] = ranked[1] || ['unsupported', 0];
  const period = extractPeriod(value);
  const limit = extractLimit(value);

  // An explicit "week" always outranks the generic sales analysis.
  if (bestIntent === 'sales_analysis' && (scores.weekly_report || 0) >= MIN_SCORE.weekly_report) {
    secondIntent = bestIntent;
    secondScore = bestScore;
    bestIntent = 'weekly_report';
    bestScore = scores.weekly_report;
  }

  if (!bestScore || bestScore < MIN_SCORE[bestIntent]) {
    // Partial evidence: ask a targeted question instead of a generic refusal.
    if (bestScore > 0 && bestIntent === 'pause_ai') {
      return {
        type: 'needs_clarification', ...INTENT_META.unsupported, label: 'يحتاج إلى توضيح', text: value,
        clarification: 'هل تقصد إيقاف الرد التلقائي للمساعد في المحادثات المفتوحة؟',
        confidence: 0.3, scores, period, limit
      };
    }
    if (bestScore > 0 && bestIntent === 'price_policy') {
      return {
        type: 'needs_clarification', ...INTENT_META.unsupported, label: 'يحتاج إلى توضيح', text: value,
        clarification: 'هل تريد عرض سياسة الأسعار الحالية أم تعديلها؟',
        confidence: 0.3, scores, period, limit
      };
    }
    if (hasAny(normalized, ['اعرض', 'اعطني', 'اريد', 'ابغى', 'ساعدني', 'نفذ', 'سوي', 'جهز', 'حلل', 'راجع', 'شوف'])) {
      return {
        type: 'needs_clarification', ...INTENT_META.unsupported, label: 'يحتاج إلى توضيح', text: value,
        clarification: 'ماذا تريد تحديدًا؟ أمثلة: تحليل مبيعات اليوم، أكثر المنتجات مبيعًا، حالة النظام.',
        confidence: 0.25, scores, period, limit
      };
    }
    return { type: 'unsupported', ...INTENT_META.unsupported, text: value, confidence: 0.2, scores, period, limit };
  }

  const competing = secondIntent !== 'unsupported'
    && secondScore >= (MIN_SCORE[secondIntent] || Infinity)
    && bestScore - secondScore <= 1
    && !(bestIntent === 'weekly_report' && secondIntent === 'sales_analysis');
  if (competing) {
    return {
      type: 'needs_clarification', ...INTENT_META.unsupported, label: 'يحتاج إلى توضيح', text: value,
      clarification: `هل تقصد «${INTENT_META[bestIntent].label}» أم «${INTENT_META[secondIntent].label}»؟`,
      confidence: 0.4, scores, period, limit, options: [bestIntent, secondIntent]
    };
  }

  const meta = INTENT_META[bestIntent];
  const mutating = meta.mutating === true;
  const approval = bestIntent === 'price_policy'
    ? hasAny(normalized, MUTATE_WORDS)
    : meta.approval === true;
  return {
    type: bestIntent,
    agent: meta.agent,
    label: bestIntent === 'price_policy' && !approval ? 'عرض سياسة الأسعار' : meta.label,
    mutating,
    approval,
    text: value,
    confidence: Math.round(Math.min(0.95, 0.5 + bestScore * 0.08) * 100) / 100,
    scores,
    period,
    limit
  };
}

/* ----------------------------- model output ----------------------------- */

function findBalancedObject(text) {
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return text.slice(start);
}

function repairJson(raw) {
  let text = String(raw)
    .replace(/[“”«»]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\u00A0/g, ' ')
    .replace(/:\s*undefined/gi, ': null')
    .replace(/:\s*NaN/gi, ': null')
    .replace(/,\s*([}\]])/g, '$1');
  text = text.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":');
  text = text.replace(/'([^'\\]*)'/g, '"$1"');
  const opens = (text.match(/\{/g) || []).length;
  const closes = (text.match(/\}/g) || []).length;
  if (opens > closes) text += '}'.repeat(opens - closes);
  const arrayOpens = (text.match(/\[/g) || []).length;
  const arrayCloses = (text.match(/\]/g) || []).length;
  if (arrayOpens > arrayCloses) text += ']'.repeat(arrayOpens - arrayCloses);
  return text;
}

function parseModelOutput(content) {
  const raw = String(content || '').trim();
  if (!raw) return { ok: false, error: 'empty' };
  const withoutFences = raw.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
  const candidates = [];
  let cursor = 0;
  while (cursor < withoutFences.length) {
    const index = withoutFences.indexOf('{', cursor);
    if (index === -1) break;
    const balanced = findBalancedObject(withoutFences.slice(index));
    if (balanced) candidates.push(balanced);
    cursor = index + 1;
    if (candidates.length >= 5) break;
  }
  if (!candidates.length) candidates.push(withoutFences);
  for (const candidate of candidates) {
    for (const attempt of [candidate, repairJson(candidate)]) {
      try {
        const value = JSON.parse(attempt);
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          return { ok: true, value, strategy: attempt === candidate ? 'direct' : 'repaired' };
        }
      } catch { /* try the next candidate */ }
    }
  }
  const normalizedQuotes = withoutFences.replace(/[“”«»]/g, '"').replace(/[‘’]/g, "'");
  for (const attempt of [normalizedQuotes, `{${normalizedQuotes}}`, repairJson(`{${normalizedQuotes}}`)]) {
    try {
      const value = JSON.parse(attempt);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return { ok: true, value, strategy: 'wrapped' };
      }
    } catch { /* keep trying */ }
  }
  const intentMatch = normalizedQuotes.match(/"?intent"?\s*[:=]\s*"?([a-zA-Z_]+)"?/i);
  const confidenceMatch = normalizedQuotes.match(/"?confidence"?\s*[:=]\s*"?([0-9.]+)%?"?/i);
  if (intentMatch) {
    return {
      ok: true,
      value: { intent: intentMatch[1], confidence: confidenceMatch ? Number(confidenceMatch[1]) : null },
      strategy: 'regex'
    };
  }
  return { ok: false, error: 'unparseable' };
}

function readModelFields(value) {
  const intent = canonicalIntent(value.intent ?? value.type ?? value.command ?? value.action ?? value.name);
  const confidenceRaw = value.confidence ?? value.score ?? value.probability ?? value.conf;
  const confidence = confidenceRaw === null || confidenceRaw === undefined
    ? null
    : Number(normalizeDigits(String(confidenceRaw)).replace('%', '').trim());
  const periodRaw = value.period ?? value.timeframe ?? value.range ?? value.duration ?? value.period_days;
  const clarificationFlag = value.needs_clarification ?? value.clarification_needed ?? value.ambiguous ?? false;
  const question = value.clarification_question ?? value.question ?? value.clarification_text ?? value.message;
  return {
    intent,
    confidence: Number.isFinite(confidence) ? (confidence > 1 ? Math.min(1, confidence / 100) : confidence) : null,
    period: periodRaw ? normalizePeriod(periodRaw) : null,
    needsClarification: clarificationFlag === true || String(clarificationFlag).toLowerCase() === 'true',
    question: question ? String(question).slice(0, 500) : null
  };
}

function normalizePeriod(value) {
  const text = String(value || '').toLowerCase();
  if (/^(1|today|day|daily|اليوم)$/.test(text)) return { key: 'today', days: 1, label: 'اليوم' };
  if (/^(7|week|weekly|اسبوع|الأسبوع)$/.test(text)) return { key: 'week', days: 7, label: 'آخر 7 أيام' };
  if (/^(30|month|monthly|شهر)$/.test(text)) return { key: 'month', days: 30, label: 'آخر 30 يومًا' };
  const numeric = Number(text);
  if (Number.isFinite(numeric) && numeric >= 1 && numeric <= 90) {
    return { key: `days_${numeric}`, days: numeric, label: `آخر ${numeric} يوم` };
  }
  return extractPeriod(value);
}

function modelPrompt() {
  return `أنت محلل نوايا لمركز أوامر إداري عربي. لا تنفذ شيئًا ولا تستدع أدوات.
أعد JSON فقط بهذا الشكل:
{"intent":"<one>","confidence":0.0,"period":"today|week|month|<عدد الأيام>|none","needs_clarification":false}
القيم المسموحة لـ intent:
- sales_analysis: تحليل/ملخص/كيف كانت المبيعات أو الأداء
- weekly_report: تقرير أو أداء الأسبوع/7 أيام
- top_products: أكثر/أفضل/أعلى المنتجات مبيعًا أو أداءً
- unanswered_messages: رسائل أو محادثات لم يتم الرد عليها
- customer_language: اجعل لغة المساعد عربية/إنجليزية
- price_policy: سياسة الأسعار أو منع تأكيد أسعار غير موجودة
- campaign_prepare: جهّز/أنشئ حملة تسويقية
- pause_ai: أوقف/علّق المساعد أو الرد التلقائي
- agents_review: راجع أداء الوكلاء
- system_status: حالة النظام أو هل النظام يعمل
- bridge_check: افحص اتصال المتجر أو الجسر
- device_status: حالة الهاتف أو البطارية أو الجهاز المتصل
- device_status_all: افحص أو اعرض حالة جميع الأجهزة المتصلة أو المسجلة
- device_open_app: افتح تطبيقًا على الهاتف (واتساب، الإعدادات، الكاميرا، كروم)
- device_send_sms: أرسل رسالة SMS إلى رقم محدد
- low_stock: منتجات أوشكت على النفاد أو مخزون منخفض
- orders_today: طلبات اليوم أو فترة محددة
- sales_report: مبيعات أو إيرادات فعلية
- customer_search: ابحث عن عميل
- unsupported: فقط إذا كان الأمر غير مفهوم فعلًا
قواعد: لا تستخدم unsupported لأمر واضح. confidence رقم بين 0 و1. period=none إن لم تُذكر فترة.`;
}

function isPolicyMutation(text) {
  return hasAny(normalizeArabic(text), MUTATE_WORDS);
}

module.exports = {
  normalizeArabic,
  isPolicyMutation,
  normalizeDigits,
  extractPeriod,
  extractLimit,
  classifyCommand,
  canonicalIntent,
  parseModelOutput,
  readModelFields,
  modelPrompt,
  INTENT_META,
  PLAN,
  MIN_SCORE
};
