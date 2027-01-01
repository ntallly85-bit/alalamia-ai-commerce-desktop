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
  'suggestions',   // اقتراح المنتجات المناسبة
  'new_order',     // إنشاء طلب جديد
  'order_tracking',// متابعة الطلبات والشحن
  'payment_help',  // الاستفسار عن الدفع
  'returns',       // الاستبدال والاسترجاع
  'employee'       // التحدث مع موظف
]);

const DEFAULT_MENU = Object.freeze([
  { key: 'products', title: 'المنتجات والأسعار', description: 'تصفح منتجات المتجر وأسعارها', enabled: true },
  { key: 'suggestions', title: 'اقتراح منتج مناسب', description: 'أخبرنا باحتياجك ونقترح عليك', enabled: true },
  { key: 'new_order', title: 'إنشاء طلب جديد', description: 'اطلب منتجًا مباشرة من هنا', enabled: true },
  { key: 'order_tracking', title: 'متابعة الطلبات والشحن', description: 'حالة طلبك وشحنتك', enabled: true },
  { key: 'payment_help', title: 'الاستفسار عن الدفع', description: 'طرق الدفع وخطواته', enabled: true },
  { key: 'returns', title: 'الاستبدال والاسترجاع', description: 'سياسة الاستبدال والاسترجاع', enabled: true },
  { key: 'employee', title: 'التحدث مع موظف', description: 'حوّل محادثتك لموظف بشري', enabled: true }
]);

const SERVICE_INTENTS = Object.freeze({
  products: { keywords: ['منتج', 'أسعار', 'اسعار', 'عرض', 'كتالوج', 'عسل', 'شوف', 'أريد أشتري', 'ابغى اشتري'], prompt: 'اعرض للعميل منتجات حقيقية من نتائج الأدوات مع أسعارها ومخزونها وصورها إن توفرت، ولا تخترع أي سعر أو منتج.' },
  suggestions: { keywords: ['اقترح', 'مناسب', 'أنسب', 'احتياجي', 'وش تنصح', 'نصيحة'], prompt: 'اقترح منتجات حقيقية مناسبة لاحتياج العميل من نتائج الأدوات مع سبب الترشيح.' },
  new_order: { keywords: ['طلب', 'اطلب', 'شراء', 'أضف', 'اضف', 'سلة', 'checkout'], prompt: 'ساعد العميل في إنشاء طلب: اجمع المنتج والكمية والبيانات، ثم راجع الطلب معه قبل التأكيد، ولا تنفذ الشراء دون موافقته الصريحة.' },
  order_tracking: { keywords: ['طلباتي', 'حالة الطلب', 'الشحن', 'وصل', 'تتبع', 'طلبي'], prompt: 'تابع حالة الطلب والشحن من بيانات النظام فقط، ولا تؤكد حالة دون تحقق.' },
  payment_help: { keywords: ['دفع', 'ادفع', 'جيب', 'jeeb', 'تحويل', 'كاش', 'عند الاستلام'], prompt: 'اشرح طرق الدفع المتاحة وخطوات الدفع عبر محفظة جيب عند توفرها، دون ادعاء تنفيذ أي عملية دفع.' },
  returns: { keywords: ['استبدال', 'استرجاع', 'ارجاع', 'إرجاع', 'استرداد', 'بدل'], prompt: 'اشرح سياسة الاستبدال والاسترجاع من قاعدة المعرفة، وحوّل للموظف عند الحاجة.' },
  employee: { keywords: ['موظف', 'بشري', 'شخص', 'ممثل', 'اتصل', 'تواصل مع'], prompt: 'حوّل المحادثة إلى موظف بشري عبر أداة التحويل عند طلب العميل.' }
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
function menuIntentForText(text, profile) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const items = activeMenuItems(profile);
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

function createWhatsAppNumbersService({ channels, logs } = {}) {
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
  digitsOnly
};
