'use strict';

const { normalizeArabic, normalizeDigits } = require('../../ai-engine/command-intents');

const CAMPAIGN_WORDS = ['حمله', 'حملات', 'تسويق', 'اعلان', 'اعلانات', 'ترويج', 'رساله تسويقيه', 'محموله'];
const FOLLOW_UP = /^(نعم|تمام|موافق|وافق|اعتمد|اعتماد|اكمل|كمل|نفذ|ارسل|اطلق|شغل|الغ|الغي|الغاء|لا|ليس الان|عدل|تعديل|غير|بدل)(?:\s|$)/;

function normalize(text) {
  return normalizeArabic(normalizeDigits(text));
}

function hasAny(text, words) {
  return words.some((word) => text.includes(word));
}

function cleanValue(value, max = 80) {
  return String(value || '').replace(/[،,.!؟?؛;:]+$/g, '').replace(/\s+/g, ' ').trim().slice(0, max) || null;
}

function detectAudience(text) {
  if (hasAny(text, ['المسجلين', 'المستخدمين المسجلين', 'الحسابات المسجله'])) return { mode: 'customers' };
  if (hasAny(text, ['الضيوف', 'زوار', 'الزائرين'])) return { mode: 'guests' };
  if (hasAny(text, ['كل العملاء', 'جميع العملاء', 'كل الزبائن', 'كل المشتركين'])) return { mode: 'all' };
  if (hasAny(text, ['vip', 'كبار العملاء', 'اعلي انفاق', 'اعلى انفاق'])) return { mode: 'segment', segment: 'vip' };
  if (hasAny(text, ['متكررين', 'العملاء المتكررون', 'متكرر'])) return { mode: 'segment', segment: 'repeat' };
  if (hasAny(text, ['غير نشطين', 'غير نشط', 'خاملين', 'خامل', 'ما اشتروا من فتره'])) return { mode: 'segment', segment: 'inactive' };
  if (hasAny(text, ['سله متروكه', 'سلال متروكه', 'سله متروك'])) return { mode: 'segment', segment: 'cart_abandoners' };
  if (hasAny(text, ['اشتروا مره', 'مره واحده', 'شراء واحد'])) return { mode: 'segment', segment: 'one_time' };
  if (hasAny(text, ['مسجلين بلا طلبات', 'بلا طلبات'])) return { mode: 'segment', segment: 'registered_no_orders' };
  if (hasAny(text, ['مشتري', 'اشتروا منتج', 'مشتريات'])) return { mode: 'product_buyers' };
  return null;
}

function detectChannel(text) {
  if (hasAny(text, ['واتساب', 'whatsapp', 'وتساب'])) return 'whatsapp';
  if (hasAny(text, ['sms', 'رساله نصيه', 'رسائل نصيه', 'رساله قصيره', 'جوال'])) return 'sms';
  if (hasAny(text, ['اشعار', 'notification', 'fcm', 'تطبيق', 'push', 'موبايل'])) return 'firebase';
  return null;
}

function detectGoal(text) {
  if (hasAny(text, ['زياده المبيعات', 'زياده البيع', 'بيع', 'مبيعات', 'شراء'])) return 'sales';
  if (hasAny(text, ['استعاده', 'ارجاع', 'winback', 'عملاء غير نشطين'])) return 'winback';
  if (hasAny(text, ['تذكير', 'تذكيرهم', 'تنبيه'])) return 'reminder';
  if (hasAny(text, ['اطلاق', 'منتج جديد', 'جديد'])) return 'launch';
  if (hasAny(text, ['تفاعل', 'تنشيط', 'متابعه'])) return 'engagement';
  return null;
}

function detectProductQuery(text) {
  const quoted = text.match(/["“«]([^"”»]{2,60})["”»]/);
  if (quoted) return cleanValue(quoted[1]);
  const match = text.match(/(?:منتج|عرض|خصم علي|خصم على|تخفيض علي|تخفيض على|ترويج ل|حول)\s+([^،,.!؟\n]{2,60})/);
  if (!match) return null;
  return cleanValue(match[1].replace(/\b(?:لعملاء|للعملاء|لمده|بخصم|بسعر|غدا|اليوم)\b.*$/, ''));
}

function detectOffer(text) {
  const percent = text.match(/خصم\s*(\d{1,2})\s*(?:%|بالميه|في الميه)/);
  if (percent) return { type: 'discount_percent', value: Number(percent[1]), verified: false, status: 'proposed_unapproved' };
  const amount = text.match(/خصم\s*(\d{1,6})\s*(?:ريال|ر\.?ي|دولار|usd|sar)/);
  if (amount) return { type: 'discount_amount', value: Number(amount[1]), verified: false, status: 'proposed_unapproved' };
  return null;
}

function detectSchedule(text) {
  if (text.includes('غدا') || text.includes('بكره')) return { kind: 'relative', text: 'غدا' };
  if (text.includes('اليوم')) return { kind: 'relative', text: 'اليوم' };
  if (text.includes('بعد ساعه')) return { kind: 'relative', text: 'بعد ساعة' };
  return null;
}

function followUpAction(text) {
  if (/^(ارسل|اطلق|نفذ|شغل)(?:\s|$)/.test(text)) return 'execute';
  if (/^(اعتمد|اعتماد|موافق|وافق|تمام|نعم|اكمل|كمل)(?:\s|$)/.test(text)) return 'approve';
  if (/^(الغ|الغي|الغاء|اوقف|ايقاف)(?:\s|$)/.test(text)) return 'cancel';
  if (/^(عدل|تعديل|غير|بدل)(?:\s|$)/.test(text)) return 'update';
  return null;
}

function parseMarketingRequest(text, context = {}) {
  const normalized = normalize(text);
  if (!normalized) return { kind: 'unknown', missing: ['goal'], confidence: 0 };

  const followUp = context.plan && FOLLOW_UP.test(normalized) ? followUpAction(normalized) : null;
  if (followUp) {
    return {
      kind: 'follow_up',
      action: followUp,
      planId: context.plan.id,
      changes: followUp === 'update' ? parseMarketingRequest(normalized.replace(/^(عدل|تعديل|غير|بدل)\s*/, ''), {}) : null,
      confidence: 0.9
    };
  }

  const campaign = hasAny(normalized, CAMPAIGN_WORDS);
  if (!campaign && !context.plan) return { kind: 'unknown', missing: ['goal'], confidence: 0 };

  const audience = detectAudience(normalized);
  const channel = detectChannel(normalized);
  const goal = detectGoal(normalized) || context.plan?.goal || null;
  const productQuery = detectProductQuery(normalized) || context.plan?.productQuery || null;
  const offer = detectOffer(normalized) || context.plan?.offer || null;
  const schedule = detectSchedule(normalized) || context.plan?.schedule || null;
  const missing = [];
  if (!audience) missing.push('audience');
  if (!channel) missing.push('channel');
  if (!goal) missing.push('goal');
  if (offer && !productQuery) missing.push('product');

  return {
    kind: 'campaign',
    campaign: true,
    audience,
    channel,
    goal,
    productQuery,
    offer,
    schedule,
    missing,
    normalizedText: normalized,
    confidence: missing.length ? 0.55 : 0.85
  };
}

module.exports = { parseMarketingRequest, normalize, detectAudience, detectChannel, detectGoal, detectProductQuery, detectOffer, detectSchedule };
