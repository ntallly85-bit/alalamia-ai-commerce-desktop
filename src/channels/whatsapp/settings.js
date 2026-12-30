'use strict';

const DEFAULT_WHATSAPP_SETTINGS = {
  security: {
    requireWebhookSignature: true,
    enforce24HourWindow: true,
    requireOptInForMarketing: true,
    stopKeywords: ['إيقاف', 'ايقاف', 'توقف', 'stop', 'unsubscribe', 'الغاء الاشتراك', 'إلغاء الاشتراك']
  },
  cartRecovery: {
    enabled: true,
    waitMinutes: 60,
    maxReminders: 2,
    secondReminderHours: 24,
    templateName: 'abandoned_cart_recovery',
    pollIntervalSeconds: 60
  },
  upsell: {
    enabled: true,
    maxSuggestions: 3,
    maxDiscountPercent: 5
  },
  bundles: {
    enabled: true
  },
  flashSales: {
    enabled: true,
    templateName: 'flash_sale_alert'
  },
  cod: {
    enabled: true,
    templateName: 'cod_order_confirm',
    reminderTemplateName: 'cod_order_reminder',
    reminderAfterMinutes: 30,
    autoCancelAfterMinutes: 0
  },
  loyalty: {
    enabled: true,
    earnPointsPerCurrency: 0.01,
    redeemValuePerPoint: 10,
    expiryDays: 365,
    templateName: 'loyalty_points_update'
  },
  referral: {
    enabled: true,
    rewardPoints: 100,
    maxReferralsPerUser: 50,
    terms: 'تُمنح المكافأة عند إتمام أول طلب للمُحال.',
    templateName: 'referral_reward'
  },
  voice: {
    enabled: false,
    sttEnabled: false,
    ttsEnabled: false,
    sttProvider: 'openai', // openai | local_whisper
    ttsProvider: 'edge_tts', // edge_tts | openai
    sttEndpoint: '',
    ttsEndpoint: '',
    language: 'ar',
    dialect: 'sanaani'
  },
  visualSearch: {
    enabled: false,
    visionProvider: 'openai', // openai | ollama_llava | clip
    visionModel: 'gpt-4o-mini',
    maxResults: 4
  },
  sentiment: {
    enabled: true,
    negativeThreshold: 2,
    escalationKeywords: ['غاضب', 'شكوى', 'احتيال', 'نصب', 'سيء جدا', 'سيئ جدا', 'مشكلة كبيرة', 'استرجاع', 'مدير', 'موظف', 'بلاغ', 'زعلان', 'مقرف']
  },
  faqLearning: {
    enabled: true,
    similarityThreshold: 0.85,
    minAskCount: 2
  },
  personalization: {
    enabled: true,
    minOrdersForProfile: 3
  },
  negotiation: {
    enabled: true,
    maxDiscountPercent: 10,
    maxAttempts: 3,
    triggerKeywords: ['خصم', 'تخفيض', 'راعي', 'ارخص', 'أرخص', 'سعر خاص', 'نقص', 'ممكن تنزل', 'discount']
  },
  segmentation: {
    enabled: true,
    vipSpentThreshold: 500000,
    inactiveDays: 30,
    newCustomerDays: 14
  },
  routing: {
    enabled: true,
    slaMinutes: 5,
    autoAssignOnHandoff: true
  },
  abTesting: {
    enabled: true
  },
  localization: {
    enabled: true,
    defaultDialect: 'sanaani', // sanaani | adeni | gulf | egyptian | fusha
    payments: {
      ocrEnabled: true,
      minMatchPercent: 90,
      amountTolerance: 1,
      autoConfirmOnMatch: true,
      maxReceiptSizeMb: 10,
      receiptsDir: 'data/receipts'
    }
  },
  payments: {
    enabled: true,
    ocrEnabled: false,
    gateways: {
      kuraimi: { enabled: true, label: 'الكريمي (حاسب)', accountName: 'العالمية للتجارة', accountNumber: '', templateName: 'payment_kuraimi' },
      amqi: { enabled: true, label: 'الأمقي', accountName: 'العالمية للتجارة', accountNumber: '', templateName: 'payment_amqi' },
      jawali: { enabled: true, label: 'جوالي / الجوال', accountName: 'العالمية للتجارة', accountNumber: '', templateName: 'payment_jawali' },
      bank: { enabled: true, label: 'تحويل بنكي', accountName: 'العالمية للتجارة', accountNumber: '', templateName: 'payment_bank' }
    }
  },
  calling: {
    enabled: false,
    minOrderAmount: 300000,
    mode: 'urgent_template', // urgent_template | calling_api
    templateName: 'urgent_order_verify'
  }
};

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && base && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      out[key] = deepMerge(base[key], value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

const SETTING_KEY = 'whatsapp.engine.settings';

function createWhatsAppSettingsService({ db }) {
  function get() {
    let saved = {};
    try {
      const raw = db.getSetting(SETTING_KEY);
      saved = raw ? JSON.parse(raw) : {};
    } catch {
      saved = {};
    }
    return deepMerge(DEFAULT_WHATSAPP_SETTINGS, saved);
  }

  function update(patch = {}) {
    const current = get();
    const next = deepMerge(current, patch);
    // Clamp critical safety bounds
    next.negotiation.maxDiscountPercent = Math.max(0, Math.min(50, Number(next.negotiation.maxDiscountPercent) || 0));
    next.negotiation.maxAttempts = Math.max(1, Math.min(10, Number(next.negotiation.maxAttempts) || 3));
    next.upsell.maxSuggestions = Math.max(1, Math.min(3, Number(next.upsell.maxSuggestions) || 3));
    next.upsell.maxDiscountPercent = Math.max(0, Math.min(30, Number(next.upsell.maxDiscountPercent) || 0));
    next.cartRecovery.waitMinutes = Math.max(5, Math.min(4320, Number(next.cartRecovery.waitMinutes) || 60));
    next.cartRecovery.maxReminders = Math.max(1, Math.min(5, Number(next.cartRecovery.maxReminders) || 2));
    next.faqLearning.similarityThreshold = Math.max(0.5, Math.min(0.99, Number(next.faqLearning.similarityThreshold) || 0.85));
    next.routing.slaMinutes = Math.max(1, Math.min(120, Number(next.routing.slaMinutes) || 5));
    next.personalization.minOrdersForProfile = Math.max(1, Math.min(20, Number(next.personalization.minOrdersForProfile) || 3));
    next.visualSearch.maxResults = Math.max(1, Math.min(5, Number(next.visualSearch.maxResults) || 4));
    db.setSetting(SETTING_KEY, JSON.stringify(next));
    return next;
  }

  return { get, update, defaults: () => structuredClone(DEFAULT_WHATSAPP_SETTINGS) };
}

module.exports = { createWhatsAppSettingsService, DEFAULT_WHATSAPP_SETTINGS };
