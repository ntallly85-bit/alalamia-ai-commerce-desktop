'use strict';

// Shared language/context primitives only. They never grant permission or execute a tool.
function normalizeText(text) {
  return String(text || '').normalize('NFKC')
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x6f0))
    .replace(/[\u064B-\u065F\u0670ـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

function splitRequests(text) {
  // Split only explicit sequencing and conjunctions followed by a known action.
  // Product names, SMS bodies and quantities containing "و" remain intact.
  const input = String(text || '').trim();
  if (/["“”']/.test(input) || /(?:النص|نص الرسالة|محتوى)\s*[:：]/.test(input)) return [input];
  return input.split(/\s+(?:ثم|وبعدها|وبعدين|بعدها|بعدين|then|and then)\s+|\s+و(?=(?:اعرض|حلل|ابحث|افحص|جهز|عدل|عدّل|حدث|ارسل|أرسل|أرشف|ارشف|الغ|ألغ|راجع|انشئ|أنشئ)(?:\s|$))/i)
    .map((part) => part.trim()).filter(Boolean).slice(0, 8);
}

function parseQuantity(text) {
  const n = normalizeText(text);
  const explicit = n.match(/(?:الكميه|عدد|quantity|qty)\s*[:=]?\s*(\d{1,4})\b/)
    || n.match(/(?:^|\s)(\d{1,4})\s*(?:قطع[ه]?|حبات?|وحد[ه]?|items?|pieces?)(?=\s|$|[،,.!?؟])/)
    || n.match(/(?:خليها|خليهم|عايز|ابي|ابغي|اريد|احتاج|خذ|بدل|اجعلها)\s*(\d{1,4})\b/)
    || n.match(/^(\d{1,4})$/);
  if (explicit) return Number(explicit[1]);
  if (/(?:^|\s)(?:اثنين|اثنتين|قطعتين|حبتين|two)(?=\s|$|[،,.!?؟])/.test(n)) return 2;
  if (/(?:^|\s)(?:ثلاث|ثلاثه|three)(?=\s|$|[،,.!?؟])/.test(n)) return 3;
  if (/(?:^|\s)(?:واحد|واحده|one)(?=\s|$|[،,.!?؟])/.test(n) && !/الاول|first/.test(n)) return 1;
  return null;
}

function analyzeMessage(text) {
  const input = String(text || '').trim();
  const n = normalizeText(input);
  const isReset = /^(?:ابد[اأ] من جديد|ابدا من جديد|محادثه جديده|انس[ي]? السياق|reset|start over)[.!؟?]*$/.test(n);
  const isConfirmation = /^(?:نعم|ايو[اه]|ايوا|تمام|موافق|اوافق|اكيد|نفذ|نفذ الخطه|اعتمد الخطه|yes|ok|okay|confirm)[.!؟?]*$/.test(n);
  const isCorrection = /(?:لا[،, ]+(?:اقصد|قصدي)|اقصد|قصدي|بدلا|بدل|صحح|خليها|غير الكميه|actually|instead|correct)/.test(n);
  const slots = {};
  const quantity = parseQuantity(input);
  if (quantity !== null) slots.quantity = quantity;
  const selected = n.match(/(?:المنتج|منتج|product)\s*(?:رقم|#|id)?\s*(\d{1,9})\b/);
  if (selected) slots.productId = Number(selected[1]);
  const ordinal = n.match(/(?:^|\s)(?:الاول|الاولى|first)(?:\s|$)/) ? 0
    : n.match(/(?:^|\s)(?:الثاني|الثانيه|second)(?:\s|$)/) ? 1
      : n.match(/(?:^|\s)(?:الثالث|الثالثه|third)(?:\s|$)/) ? 2 : null;
  if (ordinal !== null) slots.selectionIndex = ordinal;
  const budget = n.match(/(?:ميزاني[هت]|بحد|اقصي|budget|max price)\s*(?:ي|ها|قدرها)?\s*[:=]?\s*(\d+(?:\.\d+)?)/);
  if (budget) slots.maxPrice = Number(budget[1]);
  const order = n.match(/(?:طلب|الطلب|order)\s*(?:رقم|#|id)?\s*(\d{1,9})\b/);
  if (order) slots.orderId = Number(order[1]);
  const phone = n.match(/(?:الهاتف|هاتفي|الجوال|رقمي|رقم الهاتف|phone)\s*[:=]?\s*(\+?\d{6,15})\b/);
  if (phone) slots.phone = phone[1];
  const days = n.match(/(\d{1,2})\s*(?:ايام|يوم|days?)(?=\s|$|[،,.!?؟])/);
  if (days) slots.days = Math.min(90, Math.max(1, Number(days[1])));
  else if (/اسبوع|week/.test(n)) slots.days = 7;
  else if (/شهر|month/.test(n)) slots.days = 30;
  let intent = 'unknown';
  if (isReset) intent = 'reset';
  else if (isConfirmation) intent = 'confirm';
  else if (/^(?:مرحبا|اهلا|السلام عليكم|هلا|hi|hello)[.!؟?]*$/.test(n)) intent = 'greeting';
  else if (/شكوي|اشتك[ي]|مشكله|complaint/.test(n)) intent = 'complaint';
  else if (/(?:الغ|الغي|الغاء|cancel).*(?:طلب|order)/.test(n)) intent = 'cancel_order';
  else if (/(?:عدل|غير|تعديل|modify|change).*(?:طلب|order)/.test(n)) intent = 'modify_order';
  else if (/(?:حاله|تتبع|وصل|status|track).*(?:طلب|order)|(?:طلب|order).*\d/.test(n)) intent = 'order_status';
  else if (/اتمام|اكمل الشراء|اشتري|شراء|checkout|انش[ئء] طلب|ثبت الطلب|اكد الطلب/.test(n)) intent = 'checkout';
  else if (/اضف|ضيف|حط.*(?:سله|عربه)|add.*cart/.test(n)) intent = 'add_to_cart';
  else if (/سله|عربه|cart/.test(n)) intent = 'cart';
  else if (/خطه|خطة|plan/.test(n)) intent = /احذف|اضف|عدل|غير|remove|add|edit/.test(n) ? 'plan_edit' : 'plan';
  else if (/سعر|بكم|كام|مخزون|متوفر|عندكم|منتج|ابحث|دور|search|product|price|stock|عايز|ابغي|ابي|اريد/.test(n)) intent = 'product_search';
  else if (quantity !== null || ordinal !== null) intent = 'selection';
  return { text: input, normalized: n, intent, slots, clauses: splitRequests(input), isConfirmation, isCorrection, isReset };
}

function createDialogueStore({ db, ttlMs = 24 * 60 * 60 * 1000 } = {}) {
  const memory = new Map();
  const locks = new Map();
  function key(scope, owner, sessionId = 'default') {
    if (!['admin', 'customer'].includes(scope)) throw new Error('Invalid dialogue scope');
    return `dialogue.v1:${scope}:${encodeURIComponent(String(owner))}:${encodeURIComponent(String(sessionId))}`;
  }
  function fresh(scope, owner, sessionId, expired = false) {
    return { version: 1, scope, owner: String(owner), sessionId: String(sessionId), goal: null, slots: {}, pending: null, plan: null, history: [], expired, updatedAt: new Date().toISOString() };
  }
  function load(scope, owner, sessionId = 'default') {
    const k = key(scope, owner, sessionId);
    let value;
    try { value = db?.getSetting ? JSON.parse(db.getSetting(k) || 'null') : memory.get(k); } catch { value = null; }
    if (!value || value.version !== 1 || value.scope !== scope || value.owner !== String(owner) || value.sessionId !== String(sessionId)) return fresh(scope, owner, sessionId);
    if (!Number.isFinite(Date.parse(value.updatedAt)) || Date.now() - Date.parse(value.updatedAt) > ttlMs) return fresh(scope, owner, sessionId, true);
    return JSON.parse(JSON.stringify(value));
  }
  function save(scope, owner, sessionId = 'default', state) {
    const k = key(scope, owner, sessionId);
    const next = { ...state, version: 1, scope, owner: String(owner), sessionId: String(sessionId), updatedAt: new Date().toISOString() };
    next.history = (next.history || []).slice(-60).map((turn) => ({ ...turn, text: String(turn.text || '').slice(0, 4000) }));
    const serialized = JSON.stringify(next);
    if (serialized.length > 160000) throw new Error('Dialogue context too large');
    if (db?.setSetting) db.setSetting(k, serialized); else memory.set(k, JSON.parse(serialized));
    return next;
  }
  function reset(scope, owner, sessionId = 'default') { return save(scope, owner, sessionId, fresh(scope, owner, sessionId)); }
  async function run(scope, owner, sessionId = 'default', fn) {
    const k = key(scope, owner, sessionId);
    const previous = locks.get(k) || Promise.resolve();
    const operation = previous.catch(() => {}).then(() => fn(load(scope, owner, sessionId)));
    locks.set(k, operation);
    try { return await operation; } finally { if (locks.get(k) === operation) locks.delete(k); }
  }
  return { load, save, reset, run };
}

module.exports = { normalizeText, splitRequests, parseQuantity, analyzeMessage, createDialogueStore };
