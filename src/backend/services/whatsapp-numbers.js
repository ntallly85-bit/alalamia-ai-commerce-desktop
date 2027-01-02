'use strict';

// Phase: WhatsApp Business multi-number profiles (owner request 2027-01-01).
//
// One existing bot/agent serves every WhatsApp number. Each whatsapp_cloud
// channel (= one business number on Meta) may carry a profile that either
// stays in the default general mode (all bot services, owner persona) or a
// custom mode limiting which services that number offers, with its own
// persona lines, welcome text and interactive menu. Profiles live in the
// channel config under `whatsappProfile` so no schema migration is needed
// and numbers can be added later without linking anything now.
//
// Cost safety (Meta policy): this phase is receive-and-reply only. Free-form
// replies are allowed only inside the 24h customer-service window opened by
// an inbound customer message. Outbound templates/campaigns are NOT touched
// here and still require the owner's explicit approval elsewhere.

const { badRequest, notFound } = require('../../shared/errors');

const SERVICE_KEYS = Object.freeze([
  'products',      // المنتجات والأسعار
  'suggestions',   // اقتراح المنتجات المناسبة (يُطوى داخل مساعد المبيعات)
  'new_order',     // إنشاء طلب جديد (يُطوى داخل المنتجات/المبيعات)
  'order_tracking',// متابعة الطلبات والشحن
  'payment_help',  // الاستفسار عن الدفع والفواتير
  'returns',       // الاستبدال والاسترجاع
  'employee',      // التحدث مع موظف
  'shipping',      // الشحن والتوصيل
  'offers',        // العروض والخصومات
  'loyalty',       // نقاط الولاء
  'sales_assistant',// مساعد المبيعات الذكي
  'about_store'    // عن المتجر
]);

// Owner menu (2027-01-02): 1 products, 2 tracking, 3 shipping, 4 payment,
// 5 returns, 6 offers, 7 loyalty, 8 smart sales assistant, 9 about store,
// 10 employee (talk to a human — department numbers are shown by the sales
// assistant; no auto-forwarding, no duplicate messages).
// "0" / back-to-main-menu is handled by menuIntentForText (not a service row).
// Older services (suggestions/new_order) stay valid for stored custom
// profiles and free text; they are simply not default menu rows.
const DEFAULT_MENU = Object.freeze([
  { key: 'products', title: 'المنتجات والأسعار', description: 'منتجات حقيقية بالأسعار والمخزون', enabled: true },
  { key: 'order_tracking', title: 'متابعة الطلب', description: 'حالة طلبك بعد التحقق من هويتك', enabled: true },
  { key: 'shipping', title: 'الشحن والتوصيل', description: 'مناطق ورسوم ومدة التوصيل', enabled: true },
  { key: 'payment_help', title: 'الدفع والفواتير', description: 'طرق الدفع وخطواته', enabled: true },
  { key: 'returns', title: 'الاستبدال والاسترجاع', description: 'سياسة الاستبدال والاسترجاع', enabled: true },
  { key: 'offers', title: 'العروض والخصومات', description: 'العروض المنشورة حاليًا في المتجر', enabled: true },
  { key: 'loyalty', title: 'نقاط الولاء', description: 'نقاطك وكيف تكسبها وتستبدلها', enabled: true },
  { key: 'sales_assistant', title: 'مساعد المبيعات الذكي', description: 'أخبرنا باحتياجك ونقترح الأنسب', enabled: true },
  { key: 'about_store', title: 'عن المتجر', description: 'الفروع وساعات العمل وبيانات التواصل', enabled: true },
  { key: 'employee', title: 'التحدث مع موظف', description: 'أرقام أقسام المبيعات والتوصيل والجملة للتواصل المباشر', enabled: true }
]);

const SERVICE_INTENTS = Object.freeze({
  products: { keywords: ['منتج', 'أسعار', 'اسعار', 'عرض', 'كتالوج', 'عسل', 'شوف', 'أريد أشتري', 'ابغى اشتري'], prompt: 'اعرض للعميل منتجات حقيقية من نتائج الأدوات مع أسعارها ومخزونها وصورها إن توفرت، ولا تخترع أي سعر أو منتج.' },
  suggestions: { keywords: ['اقترح', 'مناسب', 'أنسب', 'احتياجي', 'وش تنصح', 'نصيحة'], prompt: 'اقترح منتجات حقيقية مناسبة لاحتياج العميل من نتائج الأدوات مع سبب الترشيح.' },
  new_order: { keywords: ['طلب', 'اطلب', 'شراء', 'أضف', 'اضف', 'سلة', 'checkout'], prompt: 'ساعد العميل في إنشاء طلب: اجمع المنتج والكمية والبيانات، ثم راجع الطلب معه قبل التأكيد، ولا تنفذ الشراء دون موافقته الصريحة.' },
  order_tracking: { keywords: ['طلباتي', 'حالة الطلب', 'الشحن', 'وصل', 'تتبع', 'طلبي'], prompt: 'تابع حالة الطلب والشحن من بيانات النظام فقط، ولا تؤكد حالة دون تحقق.' },
  payment_help: { keywords: ['دفع', 'ادفع', 'جيب', 'jeeb', 'تحويل', 'كاش', 'عند الاستلام'], prompt: 'اشرح طرق الدفع المتاحة وخطوات الدفع عبر محفظة جيب عند توفرها، دون ادعاء تنفيذ أي عملية دفع.' },
  returns: { keywords: ['استبدال', 'استرجاع', 'ارجاع', 'إرجاع', 'استرداد', 'بدل'], prompt: 'اشرح سياسة الاستبدال والاسترجاع من قاعدة المعرفة، وحوّل للموظف عند الحاجة.' },
  employee: { keywords: ['موظف', 'بشري', 'شخص', 'ممثل', 'اتصل', 'تواصل مع'], prompt: 'عند طلب العميل التحدث مع موظف أو قسم محدد، اعرض له رقم القسم المناسب من أرقام الأقسام المعتمدة في الإعدادات (المبيعات/التوصيل/الجملة) ليتواصل مباشرة، ثم اسأله إن احتاج مساعدة أخرى منك. لا تحوّل المحادثة تلقائيًا ولا ترسل أي رسالة للقسم دون طلب صريح من العميل، ولا تكرر الرسالة.' },
  shipping: { keywords: ['شحن', 'توصيل', 'رسوم الشحن', 'مدة التوصيل', 'مناطق الشحن'], prompt: 'أجب عن الشحن من بيانات المتجر/قاعدة المعرفة فقط (مناطق ورسوم ومدة موثقة). إن لم تتوفر المعلومة في النظام فلا تخترع رسومًا أو مدة، واسأل سؤالًا توضيحيًا أو حوّل لقسم التوصيل عند الحاجة.' },
  offers: { keywords: ['عرض', 'عروض', 'خصم', 'كوبون', 'قسيمة', 'تخفيض'], prompt: 'اعرض العروض المنشورة من أدوات المتجر فقط مع شروطها إن توفرت، وتحقق من الكوبون عبر النظام قبل تأكيد أي خصم؛ لا تخترع كوبونًا أو نسبة خصم.' },
  loyalty: { keywords: ['نقاط', 'ولاء', 'مكافآت', 'نقاطي'], prompt: 'اشرح نقاط الولاء من بيانات النظام/قاعدة المعرفة فقط بعد التحقق من هوية العميل، ولا تخترع رصيد نقاط أو قواعد استبدال غير موثقة.' },
  sales_assistant: { keywords: ['مساعد', 'تساعدني أختار', 'محتار', 'احتياجي'], prompt: 'تصرّف كمساعد مبيعات: افهم احتياج العميل، اسأل سؤالًا توضيحيًا واحدًا عند الحاجة، اقترح وقارن منتجات حقيقية من الأدوات مع فوائدها وأسعارها، واعرض عروض المتجر الحقيقية فقط، وساعد العميل يقرر دون ضغط. حوّل لموظف عند طلب العميل أو عند تعذر الحل.' },
  about_store: { keywords: ['عن المتجر', 'فروع', 'ساعات العمل', 'أوقات الدوام', 'تواصل معكم'], prompt: 'أجب عن معلومات المتجر (فروع/ساعات/تواصل) من قاعدة المعرفة/بيانات النظام فقط، ولا تخترع فرعًا أو ساعة عمل غير موثقة.' }
});

const CUSTOMER_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

function digitsOnly(value) {
  return String(value || '').replace(/\D+/g, '');
}

function normalizeMenu(input) {
  if (input === undefined) return DEFAULT_MENU.map((item) => ({ ...item }));
  if (!Array.isArray(input)) throw badRequest('قائمة الخدمات يجب أن تكون مصفوفة');
  if (input.length > 10) throw badRequest('قائمة الخدمات لا تتجاوز 10 عناصر');
  const seen = new Set();
  return input.map((item, index) => {
    const key = String(item?.key || '').trim();
    if (!SERVICE_KEYS.includes(key)) throw badRequest(`عنصر قائمة غير معروف: ${key || index}`);
    if (seen.has(key)) throw badRequest(`عنصر قائمة مكرر: ${key}`);
    seen.add(key);
    return {
      key,
      title: String(item?.title || DEFAULT_MENU.find((d) => d.key === key).title).trim().slice(0, 30) || DEFAULT_MENU.find((d) => d.key === key).title,
      description: String(item?.description || '').trim().slice(0, 72),
      enabled: item?.enabled !== false
    };
  });
}

function defaultProfile() {
  return {
    mode: 'general',
    persona: { dialect: '', tone: '', verbosity: '', customerRules: '' },
    welcomeText: '',
    services: [...SERVICE_KEYS],
    menu: DEFAULT_MENU.map((item) => ({ ...item })),
    menuEnabled: true,
    allowFreeText: true
  };
}

function normalizeProfile(raw = {}) {
  const base = defaultProfile();
  const mode = raw.mode === 'custom' ? 'custom' : 'general';
  const persona = raw.persona && typeof raw.persona === 'object' ? raw.persona : {};
  let services = base.services;
  if (mode === 'custom') {
    if (raw.services !== undefined) {
      if (!Array.isArray(raw.services)) throw badRequest('خدمات الرقم يجب أن تكون مصفوفة');
      services = [...new Set(raw.services.map((s) => String(s).trim()).filter((s) => SERVICE_KEYS.includes(s)))];
    }
  }
  return {
    mode,
    persona: {
      dialect: String(persona.dialect || '').trim().slice(0, 60),
      tone: String(persona.tone || '').trim().slice(0, 60),
      verbosity: String(persona.verbosity || '').trim().slice(0, 60),
      customerRules: String(persona.customerRules || '').trim().slice(0, 1000)
    },
    welcomeText: String(raw.welcomeText || '').trim().slice(0, 1000),
    services,
    menu: normalizeMenu(raw.menu),
    menuEnabled: raw.menuEnabled !== false,
    allowFreeText: raw.allowFreeText !== false
  };
}

function profileFromChannel(channel) {
  return normalizeProfile(channel?.config?.whatsappProfile || {});
}

function enabledServices(profile) {
  const p = profile?.mode === 'custom' ? profile : normalizeProfile(profile || {});
  return SERVICE_KEYS.filter((key) => p.services.includes(key));
}

function activeMenuItems(profile) {
  const p = profile?.mode === 'custom' ? profile : normalizeProfile(profile || {});
  if (!p.menuEnabled) return [];
  const allowed = new Set(enabledServices(p));
  return (p.menu || []).filter((item) => item.enabled !== false && allowed.has(item.key));
}

// Text the customer sends when tapping a menu row (list_reply id/title) or
// typing a menu keyword. Free text is never blocked: unknown text falls
// through to the normal bot.
const MAIN_MENU_KEY = 'main_menu';

function normalizeMenuDigits(text) {
  return String(text || '')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06F0));
}

function menuIntentForText(text, profile) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const items = activeMenuItems(profile);
  // Owner numeric menu: "0" (or back-to-main wording) returns the main menu;
  // "1".."9" pick the visible row in order. Free text is never blocked.
  const digits = normalizeMenuDigits(raw);
  if (/^(0+|القائمة الرئيسية|العودة للقائمة|رجوع للقائمة|main menu)$/i.test(digits)) return MAIN_MENU_KEY;
  if (/^\d{1,2}$/.test(digits) && digits !== '0') {
    const picked = items[Number(digits) - 1];
    if (picked) return picked.key;
  }
  const byId = items.find((item) => raw === item.key || raw.toLowerCase() === `menu:${item.key}`);
  if (byId) return byId.key;
  const byTitle = items.find((item) => item.title && raw === item.title);
  if (byTitle) return byTitle.key;
  return null;
}

// Persona/service overlay injected into the existing agent system prompt.
// Returns '' for a general-mode number so behaviour stays exactly as today.
function promptOverlay(profile) {
  const p = profile?.mode === 'custom' ? profile : normalizeProfile(profile || {});
  if (p.mode !== 'custom') return '';
  const lines = ['=== إعدادات هذا الرقم (مخصصة من لوحة التحكم) ==='];
  const persona = p.persona || {};
  if (persona.dialect) lines.push(`لهجة هذا الرقم: ${persona.dialect}`);
  if (persona.tone) lines.push(`أسلوب هذا الرقم: ${persona.tone}`);
  if (persona.verbosity) lines.push(`مستوى تفصيل ردود هذا الرقم: ${persona.verbosity}`);
  if (persona.customerRules) lines.push(`قواعد إضافية لهذا الرقم: ${persona.customerRules}`);
  if (p.welcomeText) lines.push(`رسالة ترحيب هذا الرقم (استخدمها عند بدء محادثة جديدة فقط): ${p.welcomeText}`);
  const allowed = enabledServices(p);
  lines.push(`الخدمات المقدمة من هذا الرقم فقط: ${allowed.map((key) => DEFAULT_MENU.find((d) => d.key === key)?.title || key).join('، ') || 'لا خدمات'}.`);
  lines.push('لا تقدم أي خدمة خارج قائمة خدمات هذا الرقم؛ عند طلب خدمة غير مقدمة اعتذر باختصار وحوّل العميل لموظف بشري إن أمكن.');
  for (const key of allowed) {
    const intent = SERVICE_INTENTS[key];
    if (intent?.prompt) lines.push(`- ${intent.prompt}`);
  }
  return `\n${lines.join('\n')}`;
}

// Meta list message payload (interactive). Sent only as a reply inside the
// customer-service window; the caller must check that window first.
function buildListMessage(profile, { buttonText = 'الخدمات' } = {}) {
  const items = activeMenuItems(profile);
  if (!items.length) return null;
  return {
    type: 'interactive',
    interactive: {
      type: 'list',
      body: { text: 'أهلًا بك في متجر العالمية. اختر خدمة من القائمة، أو اكتب سؤالك مباشرة وسأجيبك.' },
      action: {
        button: String(buttonText || 'الخدمات').slice(0, 20),
        sections: [{
          title: 'خدمات المتجر',
          rows: items.slice(0, 10).map((item) => ({
            id: item.key,
            title: item.title.slice(0, 24),
            ...(item.description ? { description: item.description.slice(0, 72) } : {})
          }))
        }]
      }
    }
  };
}

function isWithinCustomerServiceWindow(lastInboundAt, nowMs = Date.now()) {
  if (!lastInboundAt) return false;
  const at = Date.parse(lastInboundAt);
  if (!Number.isFinite(at)) return false;
  return nowMs - at <= CUSTOMER_SERVICE_WINDOW_MS && nowMs >= at;
}

// Department routing targets (owner settings, editable from the dashboard).
// These numbers are routing labels only: they are NOT assumed to be linked
// WhatsApp sessions, and customer data is never auto-forwarded to them.
const DEPARTMENT_KEYS = Object.freeze(['sales', 'delivery', 'wholesale', 'support']);
const DEFAULT_DEPARTMENTS = Object.freeze({
  sales: '+967778881199',
  delivery: '+967781899911',
  wholesale: '+967771277221',
  support: ''
});
const DEPARTMENTS_SETTING_KEY = 'whatsapp.departments';

function normalizeDepartmentPhone(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const digits = raw.replace(/\D+/g, '');
  if (digits.length < 9 || digits.length > 15) throw badRequest(`رقم قسم غير صالح: ${raw}`);
  return `+${digits}`;
}

function normalizeDepartments(input = {}) {
  const out = { ...DEFAULT_DEPARTMENTS };
  for (const key of DEPARTMENT_KEYS) {
    if (input && Object.prototype.hasOwnProperty.call(input, key)) {
      out[key] = normalizeDepartmentPhone(input[key]);
    }
  }
  return out;
}

// Lightweight routing classification for handoff records (no auto-forwarding).
function classifyDepartment(text) {
  const t = String(text || '');
  if (/(جملة|كميات كبيرة|تاجر|موزع|أسعار الجملة|اسعار الجملة|wholesale)/i.test(t)) return 'wholesale';
  if (/(شحن|توصيل|طرد|سائق|مندوب التوصيل|وصل الطلب|تأخر التوصيل)/i.test(t)) return 'delivery';
  if (/(عطل|تقني|مشكلة في التطبيق|لا يعمل الموقع|خطأ تقني|technical)/i.test(t)) return 'support';
  return 'sales';
}

// Customer-facing department contacts (owner-approved numbers). Shown to the
// customer when they ask for a human/department so they can contact the right
// department directly. Nothing is auto-sent or auto-forwarded: the customer
// messages the number themselves, so no duplicate messages are created.
const DEPARTMENT_LABELS = Object.freeze({
  sales: 'المبيعات',
  delivery: 'التوصيل',
  wholesale: 'مبيعات الجملة',
  support: 'الدعم الفني'
});

function departmentContactsText(departments = DEFAULT_DEPARTMENTS) {
  const lines = Object.keys(DEPARTMENT_LABELS)
    .filter((key) => departments?.[key])
    .map((key) => `${DEPARTMENT_LABELS[key]}: ${departments[key]}`);
  if (!lines.length) return '';
  return `تقدر تتواصل مباشرة مع القسم المناسب:\n${lines.join('\n')}\nاكتب لي هنا إن احتجت أي مساعدة أخرى، أو اكتب 0 للقائمة الرئيسية.`;
}

function createWhatsAppNumbersService({ channels, logs, db } = {}) {
  if (!channels?.listChannels || !channels?.updateChannel) {
    throw new Error('whatsapp-numbers requires channels service');
  }

  function listNumbers() {
    return channels.listChannels()
      .filter((channel) => channel.type === 'whatsapp_cloud')
      .map((channel) => ({
        channelId: channel.id,
        name: channel.name,
        status: channel.status,
        phoneNumberId: channel.config?.phoneNumberId || null,
        displayPhoneNumber: channel.config?.displayPhoneNumber || null,
        profile: profileFromChannel(channel),
        metaWarnings: channel.config?.metaWarnings || []
      }));
  }

  function getNumber(channelId) {
    const channel = channels.getChannel(Number(channelId));
    if (!channel || channel.type !== 'whatsapp_cloud') throw notFound('رقم WhatsApp Business غير موجود');
    return {
      channelId: channel.id,
      name: channel.name,
      status: channel.status,
      phoneNumberId: channel.config?.phoneNumberId || null,
      displayPhoneNumber: channel.config?.displayPhoneNumber || null,
      profile: profileFromChannel(channel)
    };
  }

  function updateNumberProfile(channelId, patch = {}) {
    const channel = channels.getChannel(Number(channelId));
    if (!channel || channel.type !== 'whatsapp_cloud') throw notFound('رقم WhatsApp Business غير موجود');
    const current = profileFromChannel(channel);
    const next = normalizeProfile({ ...current, ...patch, persona: { ...current.persona, ...(patch.persona || {}) } });
    // updateChannel keeps existing secrets when fields are blank and re-checks
    // the Meta minimum config, so storing the profile never weakens secrets.
    const updated = channels.updateChannel(channel.id, {
      config: { ...(channel.config || {}), whatsappProfile: next }
    });
    logs?.info?.('whatsapp_numbers', 'تحديث إعدادات رقم WhatsApp', { channelId: channel.id, mode: next.mode, services: next.services });
    return getNumber(channel.id) || { channelId: channel.id, profile: next };
  }

  function getDepartments() {
    try {
      const raw = db?.getSetting?.(DEPARTMENTS_SETTING_KEY, null);
      if (!raw) return { ...DEFAULT_DEPARTMENTS };
      return normalizeDepartments(JSON.parse(raw));
    } catch { return { ...DEFAULT_DEPARTMENTS }; }
  }

  function updateDepartments(patch = {}) {
    const next = normalizeDepartments({ ...getDepartments(), ...(patch || {}) });
    if (db?.setSetting) db.setSetting(DEPARTMENTS_SETTING_KEY, JSON.stringify(next));
    logs?.info?.('whatsapp_numbers', 'تحديث أرقام أقسام واتساب', { departments: Object.keys(next) });
    return next;
  }

  function profileForChannelId(channelId) {
    if (!channelId) return normalizeProfile({});
    const channel = channels.getChannel(Number(channelId));
    if (!channel) return normalizeProfile({});
    return profileFromChannel(channel);
  }

  return {
    listNumbers,
    getNumber,
    updateNumberProfile,
    profileForChannelId,
    promptOverlay,
    buildListMessage,
    menuIntentForText,
    isWithinCustomerServiceWindow,
    enabledServices,
    activeMenuItems,
    serviceKeys: SERVICE_KEYS,
    defaultMenu: DEFAULT_MENU,
    mainMenuKey: MAIN_MENU_KEY,
    departmentKeys: DEPARTMENT_KEYS,
    defaultDepartments: DEFAULT_DEPARTMENTS,
    departmentLabels: DEPARTMENT_LABELS,
    departmentContactsText,
    getDepartments,
    updateDepartments,
    classifyDepartment,
    customerServiceWindowMs: CUSTOMER_SERVICE_WINDOW_MS
  };
}

module.exports = {
  createWhatsAppNumbersService,
  SERVICE_KEYS,
  DEFAULT_MENU,
  SERVICE_INTENTS,
  CUSTOMER_SERVICE_WINDOW_MS,
  normalizeProfile,
  profileFromChannel,
  promptOverlay,
  buildListMessage,
  menuIntentForText,
  isWithinCustomerServiceWindow,
  enabledServices,
  activeMenuItems,
  digitsOnly,
  MAIN_MENU_KEY,
  DEPARTMENT_KEYS,
  DEFAULT_DEPARTMENTS,
  DEPARTMENT_LABELS,
  departmentContactsText,
  normalizeDepartments,
  normalizeDepartmentPhone,
  classifyDepartment
};
