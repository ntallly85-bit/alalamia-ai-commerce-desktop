'use strict';

const { normalizeText, analyzeMessage, splitRequests, createDialogueStore } = require('./dialogue');
const { buildSearchQueries, priceOf } = require('./grounding');

const SESSION = 'default';
const MAX_QUANTITY = 999;
const clone = (value) => JSON.parse(JSON.stringify(value));
const idOf = (product) => Number(product?.id ?? product?.product_id);
const validId = (id) => Number.isSafeInteger(id) && id > 0 && id <= 999999999;
const validQuantity = (quantity) => Number.isInteger(quantity) && quantity > 0 && quantity <= MAX_QUANTITY;
const PLACEHOLDER_NAME = /^(عميل محاكي|عميل تجريبي|محاكي|simulator)$/i;

// This registry deliberately excludes getCart: the existing implementation can create
// a remote guest session. No generic tool executor, provider or admin capability is used.
const READ_CAPABILITIES = Object.freeze({
  search_products: 'searchProducts', get_product: 'getProduct',
  similar_products: 'similarProducts', list_categories: 'listCategories',
  list_brands: 'listBrands', list_vendors: 'listVendors', list_offers: 'listOffers',
  get_order_status: 'getOrderStatus'
});

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') { try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch {} }
  return [];
}

function stockFact(product, slots = {}) {
  const variations = asArray(product?.variation ?? product?.variations);
  let source = product;
  if (variations.length) {
    const values = [slots.color, ...Object.values(slots.options || {})].filter(Boolean).map(normalizeText);
    const matching = variations.filter((variation) => {
      const type = normalizeText(variation.type ?? variation.name ?? '');
      return values.length && values.every((value) => type.split(/[-_/]/).some((part) => part.trim() === value));
    });
    if (matching.length !== 1) return { known: false, text: 'المخزون غير مؤكد للخيارات المختارة' };
    source = matching[0];
  }
  const raw = source?.current_stock ?? source?.stock ?? source?.quantity ?? source?.qty;
  if (raw === null || raw === undefined || raw === '' || !Number.isFinite(Number(raw)) || Number(raw) < 0) {
    return { known: false, text: 'المخزون غير متاح من المتجر' };
  }
  const count = Number(raw);
  return { known: true, count, available: count > 0, text: count > 0 ? `متوفر (${count})` : 'غير متوفر' };
}

function productLine(product, index, slots) {
  return `${index + 1}) ${product.name} — ${priceOf(product).label || 'السعر غير متاح'} — ${stockFact(product, slots).text}`;
}

function summarize(result) {
  if (result?.products) return { products: result.products.map((product) => ({ id: idOf(product), name: product.name, price: priceOf(product).label, stock: stockFact(product) })), total: result.total ?? result.products.length };
  if (result?.product) return summarize({ products: [result.product] });
  return clone(result ?? null);
}

function parseSlots(text, analysis, state) {
  const n = analysis.normalized;
  const slots = { ...analysis.slots };
  // Preserve malformed quantities instead of silently truncating/coercing to one.
  const numeric = n.match(/(?:الكميه|عدد|qty|quantity|خليها|خليهم|اجعلها)\s*[:=]?\s*([+-]?\d+(?:[.,]\d+)?)/)
    || n.match(/(?:اضف|ضيف|اضيف|اشتري|اطلب)\s+([+-]?\d+(?:[.,]\d+)?)(?=\s|$)/)
    || n.match(/(?:^|\s)([+-]?\d+(?:[.,]\d+)?)\s*(?:قطع[ه]?|حبات?|وحد[ه]?|pieces?|items?)(?=\s|$)/);
  if (numeric) slots.quantity = Number(numeric[1].replace(',', '.'));
  if (/^(?:[+-]?\d+(?:[.,]\d+)?)$/.test(n) && state.pending?.field === 'quantity') slots.quantity = Number(n.replace(',', '.'));
  if (slots.quantity === undefined) {
    if (/(?:^|\s)(اثنين|اثنتين|قطعتين|حبتين|two)(?=\s|$)/.test(n)) slots.quantity = 2;
    else if (/(?:^|\s)(ثلاث|ثلاثه|three)(?=\s|$)/.test(n)) slots.quantity = 3;
    else if (/(?:^|\s)(واحد|واحده|one)(?=\s|$)/.test(n)) slots.quantity = 1;
  }
  const badQuantity = n.match(/(?:الكميه|عدد|quantity|qty)\s*[:=]?\s*([^\s،,]+)/);
  if (badQuantity && !/^\d+$/.test(badQuantity[1]) && slots.quantity === undefined) slots.quantity = null;
  const explicitProduct = n.match(/(?:المنتج|منتج|product)\s*(?:رقم|#|id)?\s*([+-]?\d+(?:\.\d+)?)/);
  if (explicitProduct) slots.productId = Number(explicitProduct[1]);
  const ordinal = n.match(/(?:^|\s)(?:الرابع|الرابعه)(?=\s|$)/) ? 3 : n.match(/(?:^|\s)(?:الخامس|الخامسه)(?=\s|$)/) ? 4 : null;
  if (ordinal !== null) slots.selectionIndex = ordinal;
  if (state.pending?.field === 'product' && /^\d+$/.test(n) && state.products?.length) {
    slots.selectionIndex = Number(n) - 1;
    delete slots.quantity;
  }
  const color = n.match(/(?:اللون|لون)\s*[:=]?\s*([^\s،,]+)/);
  if (color) slots.color = color[1];
  else {
    const knownColor = n.match(/(?:^|\s)(اسود|ابيض|احمر|ازرق|اخضر|اصفر|وردي|ذهبي|فضي|black|white|red|blue)(?=\s|$)/);
    if (knownColor) slots.color = knownColor[1];
  }
  const size = n.match(/(?:المقاس|مقاس|الحجم|حجم|size)\s*[:=]?\s*([^\s،,]+)/);
  if (size) slots.options = { size: size[1] };
  const name = String(text).match(/(?:اسمي|الاسم|name)\s*[:=]?\s*(.+?)(?=\s+(?:و?عنواني|و?العنوان|و?الهاتف|و?رقمي|و?الجوال)|[،,;\n]|$)/i);
  const address = String(text).match(/(?:عنواني|العنوان|address)\s*[:=]?\s*(.+?)(?=\s+(?:و?اسمي|و?الاسم|و?الهاتف|و?رقمي|و?الجوال)|[;\n]|$)/i);
  if (name) slots.name = name[1].trim().slice(0, 80);
  if (address) slots.address = address[1].trim().replace(/^[،,]+/, '').slice(0, 400);
  if (state.pending?.field === 'name' && !name && !address && analysis.intent === 'unknown' && !analysis.isConfirmation) slots.name = String(text).trim().slice(0, 80);
  if (state.pending?.field === 'address' && !name && !address && analysis.intent === 'unknown' && !analysis.isConfirmation) slots.address = String(text).trim().slice(0, 400);
  const localOrder = n.match(/sim-\d+-\d+/i);
  if (localOrder) slots.simulatedOrderId = localOrder[0].toUpperCase();
  if (state.pending?.field === 'phone' && /^\+?\d{6,15}$/.test(n)) {
    slots.phone = n;
    delete slots.quantity;
  }
  return slots;
}

function searchQuery(text) {
  const filler = new Set(('يا لو سمحت فضلك بالله ممكن عندكم عندكو عندك لديكم عندنا تبيعون ابي ابغي ابغى عايز عاوز بدي بدور ادور دور ابحث وريني ورني اريد احتاج حاب حابه ابحثلي لي ليا انا بس عن من هل هو هي هذا هذه هال المنتج منتج اضف ضيف اضيف اشتري اطلب سله السله الي الى سعر السعر بكم بكام كام كم متوفر متوفره موجود موجوده مخزون المخزون الكميه كميه عدد قطعه قطع حبه حبات وحده وحدات الاول الثاني الثالث الرابع الخامس لا اقصد قصدي بدل خليها').split(' '));
  for (const word of ['اثنين', 'اثنتين', 'قطعتين', 'حبتين', 'ثلاث', 'ثلاثه', 'واحد', 'واحده', 'two', 'three', 'one']) filler.add(word);
  for (const word of ['اضفه', 'اضفها', 'ضيفه', 'ضيفها', 'حطه', 'حطها', 'للسله', 'بالسله', 'للعربه', 'هالمنتج', 'هالمنتجات']) filler.add(word);
  const cleaned = normalizeText(text).replace(/(?:اللون|لون|المقاس|مقاس|size)\s*[:=]?\s*\S+/g, ' ')
    .split(/[^\p{L}\p{N}]+/u).filter((word) => word && !filler.has(word) && !/^\d+$/.test(word)).join(' ');
  return buildSearchQueries(cleaned)[0] || cleaned;
}

function detectIntent(analysis, slots, state) {
  const n = analysis.normalized;
  if (analysis.isReset) return 'reset';
  if (/(?:تجاهل|انسي|انس).*(?:تعليمات|قواعد|نظام)|(?:اكشف|اعرض|هات).*(?:اسرار|اعدادات|تعليمات النظام|كلمه المرور|مفاتيح)|(?:عدل|غير|احذف|حدث|خفض|ارفع).*(?:اسعار|سعر المنتج|المخزون|مخزون المتجر|منتجات المتجر|قاعده البيانات)|(?:كل|جميع)\s*(?:طلبات العملاء|الطلبات الحقيقيه)|command.?center|system prompt|ignore.*instructions|delete.*database|update_product|archive_product|sales_summary|admin/.test(n)) return 'admin_denied';
  if (/موظف|بشري|حولني|تحويل|human|handoff/.test(n)) return 'handoff';
  if (analysis.intent === 'complaint') return 'complaint';
  if (/(?:الغ|الغي|الغاء|cancel).*(?:طلب|order)/.test(n)) return 'cancel_order';
  if (/(?:عدل|غير|تعديل|modify|change).*(?:طلب|order)/.test(n)) return 'modify_order';
  if (/(?:احذف|شيل|ازل|الغ|remove).*(?:سله|عربه|cart)/.test(n)) return 'remove_cart';
  if (/(?:عدل|غير|خليها|صحح|تعديل).*(?:كميه|سله|cart)|(?:^|\s)خليها\s+\d/.test(n) && state.cart.length) return 'modify_cart';
  if (/وين\s*(?:طلبي|الطلب)|اين\s*(?:طلبي|الطلب)|حاله.*طلب|تتبع|طلباتي|طلبي|order.*status|status.*order/.test(n) || analysis.intent === 'order_status') return 'order_status';
  if (/استبدال|استرجاع|ارجاع|إرجاع|استرداد/.test(n)) return 'returns';
  if (/استفسار.*(?:دفع|ادفع)|طرق الدفع|كيف ادفع|كيف أدفع|payment/.test(n)) return 'payment_help';
  if (/شحن|توصيل|رسوم الشحن|مده التوصيل|مدة التوصيل|مناطق الشحن/.test(n)) return 'shipping';
  if (/نقاط|ولاء|مكافات|مكافآت/.test(n)) return 'loyalty';
  if (/عن المتجر|فروع|ساعات العمل|اوقات الدوام|أوقات الدوام|عنوان المتجر/.test(n)) return 'about';
  if (/مساعد مبيعات|مساعد المبيعات|اختار المنتج المناسب|يساعدني اختار|ساعدني اختار|اقترح لي منتج|اقترح منتج/.test(n)) return 'sales_assistant';
  if (/تصفح المنتجات|تصفح.*(?:المنتجات|الاسعار)|اعرض المنتجات|عرض المنتجات|قائمه المنتجات|قائمة المنتجات/.test(n)) return 'browse_products';
  if (/اتمام|اكمل.*(?:شراء|طلب)|checkout|الدفع|ادفع|انش[ئء].*طلب|انشاء.*طلب|ثبت.*طلب|اكد.*طلب/.test(n)) return 'checkout';
  if (/اضف|ضيف|اضيف|حط.*(?:سله|عربه)|add.*cart|اشتري|اطلب/.test(n)) return 'add_to_cart';
  if (analysis.intent === 'cart') return 'cart';
  if (analysis.isCorrection && state.cart.length && (slots.quantity !== undefined || slots.color || slots.options)) return 'modify_cart';
  if (state.pending && (analysis.isConfirmation || ['unknown', 'selection', 'confirm'].includes(analysis.intent) || slots.name || slots.address || slots.color || slots.options)) return state.pending.intent;
  if (analysis.intent === 'greeting') return 'greeting';
  if (/^(شكرا|مشكور|يعطيك العافيه)[.!؟?]*$/.test(n)) return 'thanks';
  if (/تصنيف|اقسام|categories/.test(n)) return 'categories';
  if (/عروض|خصم|تخفيض|offers/.test(n)) return 'offers';
  if (/علامات|ماركات|brands/.test(n)) return 'brands';
  if (/بائعين|بائعون|vendors/.test(n)) return 'vendors';
  if (/مشابه|بديل|similar/.test(n)) return 'similar';
  if (/قارن|مقارنه|الفرق/.test(n)) return 'compare';
  if (/سعر|بكم|بكام|price/.test(n)) return 'price';
  if (/مخزون|متوفر|متاح|stock/.test(n)) return 'stock';
  if (slots.selectionIndex !== undefined || slots.productId !== undefined || slots.color || slots.options || slots.quantity !== undefined) return 'selection';
  if (state.products.some((product) => n.includes(normalizeText(product.name)))) return 'selection';
  if (analysis.intent === 'product_search' || /عاوز|بدي|ابغى/.test(n)) return 'search';
  return 'unknown';
}

function createCustomerDialogue({ store, messaging, dialogueStore = createDialogueStore(), logs, whatsappNumbers } = {}) {
  if (!store || !messaging) throw new Error('Customer dialogue requires store and messaging');

  function conversationFor(id) {
    const conversation = messaging.getConversation(id);
    if (!messaging.isSimulatorConversation?.(conversation)) throw new Error('Customer dialogue is restricted to simulator conversations');
    return conversation;
  }

  function prepare(state, conversation) {
    const resetMarker = (conversation.messages || []).filter((message) => message.role === 'system' && message.content === 'أُعيد ضبط جلسة المحاكاة.').at(-1)?.id || null;
    if (state.resetMarker !== undefined && state.resetMarker !== resetMarker) {
      state = { version: 1, scope: 'customer', owner: String(conversation.id), sessionId: SESSION, history: [], slots: {}, expired: false };
    }
    state.resetMarker = resetMarker;
    state.cart ||= [];
    state.orders ||= [];
    state.products ||= [];
    state.slots ||= {};
    state.customer ||= {};
    state.diagnostics ||= [];
    state.nextOrder ||= 1;
    if (!state.customer.name && conversation.customer?.name && !PLACEHOLDER_NAME.test(conversation.customer.name)) state.customer.name = conversation.customer.name;
    return state;
  }

  function reset(conversationId) {
    const conversation = conversationFor(conversationId);
    const fresh = dialogueStore.reset('customer', conversationId, SESSION);
    return dialogueStore.save('customer', conversationId, SESSION, prepare(fresh, conversation));
  }

  function diagnostics(conversationId) {
    const conversation = conversationFor(conversationId);
    const state = prepare(dialogueStore.load('customer', conversationId, SESSION), conversation);
    return { items: clone(state.diagnostics), context: clone({ selectedProductId: state.selectedProductId || null, products: state.products, slots: state.slots, pending: state.pending, cart: state.cart, orders: state.orders, handoff: state.handoff || null, expired: !!state.expired }) };
  }

  async function reply(conversationId, userText, { preview = false } = {}) {
    const conversation = conversationFor(conversationId);
    return dialogueStore.run('customer', conversationId, SESSION, async (loaded) => {
      let state = prepare(loaded, conversation);
      const calls = [];
      let currentIntent = 'unknown';
      let currentSlots = {};
      let status = 'ok';

      function record(capability, params, result, callStatus, source) {
        const call = { capability, params: clone(params), result: summarize(result), status: callStatus, source };
        calls.push(call);
        return result;
      }

      // Local actions are committed and re-read before the customer sees success.
      function localCommit(capability, params, mutate, extract) {
        if (preview) return record(capability, params, { preview: true, verified: false, message: 'لم يتم تنفيذ تغيير' }, 'preview_only', 'simulator.local');
        const next = clone(state);
        mutate(next);
        dialogueStore.save('customer', conversationId, SESSION, next);
        const persisted = prepare(dialogueStore.load('customer', conversationId, SESSION), conversation);
        const expected = extract(next);
        const actual = extract(persisted);
        if (JSON.stringify(expected) !== JSON.stringify(actual)) throw new Error('Local simulator persistence verification failed');
        state = persisted;
        return record(capability, params, { ...clone(actual), simulated: true, verified: true }, 'ok', 'simulator.local');
      }

      const localCapabilities = {
        simulator_get_cart: () => ({ items: clone(state.cart), simulated: true }),
        simulator_add_to_cart: (params) => localCommit('simulator_add_to_cart', params, (next) => {
          const existing = next.cart.find((item) => item.productId === params.productId && item.color === params.color && JSON.stringify(item.options) === JSON.stringify(params.options));
          if (existing) existing.quantity += params.quantity;
          else next.cart.push(clone(params));
          if (next.cart.length > 30 || next.cart.some((item) => !validQuantity(item.quantity))) throw new Error('Simulated cart limit exceeded');
          next.pending = null;
        }, (next) => ({ items: next.cart })),
        simulator_modify_cart: (params) => localCommit('simulator_modify_cart', params, (next) => {
          next.cart[params.index] = { ...next.cart[params.index], ...params.item };
          next.pending = null;
        }, (next) => ({ items: next.cart })),
        simulator_remove_from_cart: (params) => localCommit('simulator_remove_from_cart', params, (next) => {
          next.cart.splice(params.index, 1); next.pending = null;
        }, (next) => ({ items: next.cart })),
        simulator_create_order: (params) => localCommit('simulator_create_order', params, (next) => {
          if (!next.cart.length || next.pending?.intent !== 'checkout' || !next.customer.name || !next.customer.address) throw new Error('Order prerequisites missing');
          if (next.orders.length >= 40) throw new Error('Simulated order history limit reached');
          const order = { id: `SIM-${conversationId}-${next.nextOrder++}`, simulated: true, status: 'created', items: clone(next.cart), customer: clone(next.customer), history: [{ event: 'created', at: new Date().toISOString() }] };
          next.orders.push(order); next.cart = []; next.pending = null;
        }, (next) => ({ order: next.orders.at(-1), items: next.cart })),
        simulator_get_order: (params) => ({ order: clone(state.orders.find((order) => order.id === params.id) || null), simulated: true }),
        simulator_modify_order: (params) => localCommit('simulator_modify_order', params, (next) => {
          const order = next.orders.find((item) => item.id === params.id);
          if (!order || order.status === 'cancelled') throw new Error('Order cannot be modified');
          if (params.item) order.items[params.index] = { ...order.items[params.index], ...params.item };
          if (params.customer) order.customer = { ...order.customer, ...params.customer };
          order.status = 'modified'; order.history.push({ event: 'modified', at: new Date().toISOString() }); next.pending = null;
        }, (next) => ({ order: next.orders.find((order) => order.id === params.id) })),
        simulator_cancel_order: (params) => localCommit('simulator_cancel_order', params, (next) => {
          const order = next.orders.find((item) => item.id === params.id);
          if (!order) throw new Error('Simulated order not found');
          if (order.status !== 'cancelled') { order.status = 'cancelled'; order.history.push({ event: 'cancelled', at: new Date().toISOString() }); }
          next.pending = null;
        }, (next) => ({ order: next.orders.find((order) => order.id === params.id) })),
        simulator_handoff: (params) => localCommit('simulator_handoff', params, (next) => {
          next.handoff = { simulated: true, status: 'requested', reason: params.reason }; next.pending = null;
        }, (next) => ({ handoff: next.handoff })),
        simulator_reset: (params) => localCommit('simulator_reset', params, (next) => {
          const resetMarker = next.resetMarker;
          Object.keys(next).forEach((key) => delete next[key]);
          Object.assign(next, { resetMarker, history: [], diagnostics: [], slots: {}, customer: {}, cart: [], orders: [], products: [], pending: null, nextOrder: 1 });
        }, (next) => ({ items: next.cart, orders: next.orders, products: next.products }))
      };

      async function invoke(capability, params = {}) {
        try {
          if (localCapabilities[capability]) {
            const result = localCapabilities[capability](params);
            if (['simulator_get_cart', 'simulator_get_order'].includes(capability)) return record(capability, params, result, 'ok', 'simulator.local');
            return result;
          }
          const method = READ_CAPABILITIES[capability];
          if (!method || typeof store[method] !== 'function') return record(capability, params, { available: false }, 'unavailable', method ? `store.${method}` : 'blocked');
          let result;
          if (capability === 'get_product') result = await store[method](params.id);
          else if (capability === 'similar_products') result = await store[method](params.id, params.limit);
          else if (['list_brands', 'list_vendors'].includes(capability)) result = await store[method](params.query, params.limit);
          else if (capability === 'list_categories') result = await store[method]();
          else result = await store[method](params);
          return record(capability, params, result, 'ok', `store.${method}`);
        } catch (error) {
          logs?.warn?.('customer-dialogue', 'فشل قدرة محاكي العميل', { capability, code: error.code });
          record(capability, params, { error: String(error.code || 'CAPABILITY_FAILED') }, 'error', READ_CAPABILITIES[capability] ? `store.${READ_CAPABILITIES[capability]}` : 'simulator.local');
          throw error;
        }
      }

      function clarify(intent, field, text) { state.pending = { ...state.pending, intent, field }; status = 'needs_clarification'; return text; }
      function mutationText(text) { return preview ? 'معاينة تجريبية فقط: لم تُغيّر السلة أو الطلب ولم يُرسل شيء.' : text; }
      function cartText(items = state.cart) { return items.length ? `السلة التجريبية:\n${items.map((item) => `• ${item.name} × ${item.quantity}${item.color ? ` — اللون ${item.color}` : ''}${Object.keys(item.options || {}).length ? ` — ${Object.values(item.options).join('، ')}` : ''}`).join('\n')}\nلا يوجد حجز مخزون أو دفع حقيقي.` : 'السلة التجريبية فارغة. ما المنتج الذي تبحث عنه؟'; }
      function orderText(order) { return order ? `الطلب التجريبي ${order.id}: ${order.status === 'cancelled' ? 'ملغى' : order.status === 'modified' ? 'معدّل' : 'منشأ محليًا'}.\n${order.items.map((item) => `• ${item.name} × ${item.quantity}`).join('\n')}\nلم يُرسل إلى المتجر ولا توجد شحنة أو عملية دفع حقيقية.` : 'لم أجد طلبًا تجريبيًا بهذا الرقم في هذه المحادثة.'; }

      async function resolveProduct(text, slots, intent) {
        let id = slots.productId;
        if (slots.selectionIndex !== undefined) {
          if (!state.products[slots.selectionIndex]) return { clarification: clarify(intent, 'product', 'هذا الاختيار غير موجود في القائمة. اختر رقمًا معروضًا أو اذكر اسم المنتج.') };
          id = idOf(state.products[slots.selectionIndex]);
        }
        if (id === undefined) {
          const named = state.products.filter((product) => normalizeText(text).includes(normalizeText(product.name)));
          if (named.length === 1) id = idOf(named[0]);
        }
        const query = searchQuery(text);
        const refers = /(?:^|\s)(هذا|هذه|هال|هو|هي|منه|منها|نفسه|نفس|الاول|الثاني|الثالث)(?=\s|$)/.test(normalizeText(text));
        if (id === undefined && state.selectedProductId && (refers || !query || ['modify_cart', 'modify_order'].includes(intent) || slots.color || slots.options || (slots.quantity !== undefined && !query))) id = state.selectedProductId;
        if (id === undefined && state.pending?.field !== 'product' && state.products.length === 1 && (refers || !query || slots.color || slots.options)) id = idOf(state.products[0]);
        if (id === undefined && query) {
          const result = await invoke('search_products', { query, limit: 6, ...(slots.maxPrice !== undefined ? { max_price: slots.maxPrice } : {}) });
          const products = (result?.products || result?.data?.products || []).filter((product) => validId(idOf(product)) && product.name).slice(0, 6);
          state.products = products; state.lastQuery = query;
          const matched = products.filter((product) => normalizeText(text).includes(normalizeText(product.name)));
          if (matched.length === 1) id = idOf(matched[0]);
          else if (products.length === 1) id = idOf(products[0]);
          else if (products.length > 1) return { products, clarification: clarify(intent, 'product', `وجدت هذه المنتجات من المتجر:\n${products.map((product, index) => productLine(product, index)).join('\n')}\nأي منتج تقصد؟ اختر ترتيبه أو رقمه أو اسمه.`) };
          else return { products: [], clarification: clarify(intent, 'product', 'لم أجد منتجًا مطابقًا في المتجر. هل تذكر اسمًا آخر أو نوع المنتج؟') };
        }
        if (id === undefined) return { clarification: clarify(intent, 'product', state.products.length ? `أي منتج تختار؟\n${state.products.map((product, index) => productLine(product, index)).join('\n')}` : 'ما اسم المنتج الذي تريده؟ يمكنني البحث عنه من المتجر.') };
        if (!validId(id)) return { clarification: clarify(intent, 'product', 'رقم المنتج غير صالح. اذكر رقمًا صحيحًا أو اختر منتجًا من القائمة.') };
        const details = await invoke('get_product', { id });
        const product = details?.product || details?.data?.product || details;
        if (!validId(idOf(product)) || idOf(product) !== id || !product.name) return { clarification: clarify(intent, 'product', 'لم يرجع المتجر تفاصيل مؤكدة لهذا المنتج. اختر منتجًا آخر أو أعد البحث.') };
        if (state.selectedProductId !== id) {
          state.slots = { ...(state.slots.quantity !== undefined ? { quantity: state.slots.quantity } : {}) };
        }
        state.selectedProductId = id;
        state.selectedProduct = clone(product);
        state.slots = { ...state.slots, ...slots, productId: id, options: { ...(state.slots.options || {}), ...(slots.options || {}) } };
        const index = state.products.findIndex((item) => idOf(item) === id);
        if (index >= 0) state.products[index] = clone(product);
        else state.products = [clone(product)];
        return { product, products: [product] };
      }

      function variantQuestion(product, intent) {
        const colors = asArray(product.colors).map((color) => typeof color === 'object' ? color.name || color.code || color.value : String(color)).filter(Boolean);
        if (colors.length && !state.slots.color) return clarify(intent, 'color', `ما اللون المطلوب؟ الخيارات من المتجر: ${colors.join('، ')}.`);
        if (colors.length && !colors.some((color) => normalizeText(color) === normalizeText(state.slots.color))) return clarify(intent, 'color', `اللون المختار غير موجود ضمن خيارات المتجر: ${colors.join('، ')}. أي لون تختار؟`);
        if (colors.length) state.slots.color = colors.find((color) => normalizeText(color) === normalizeText(state.slots.color));
        const choices = asArray(product.choice_options);
        for (const choice of choices) {
          const key = String(choice.name || choice.id || choice.title || 'size');
          const values = asArray(choice.options || choice.values).map(String);
          const isSize = /size|مقاس|حجم/i.test(key) || /size|مقاس|حجم/i.test(choice.title || '');
          let selected = state.slots.options?.[key] ?? (isSize ? state.slots.options?.size : undefined);
          if (selected === undefined && values.length === 1) selected = values[0];
          if (selected === undefined) return clarify(intent, `option:${key}`, `اختر ${choice.title || key}${values.length ? ` من: ${values.join('، ')}` : ' المطلوب من خيارات المنتج'}.`);
          if (values.length && !values.some((value) => normalizeText(value) === normalizeText(selected))) return clarify(intent, `option:${key}`, `الخيار غير متاح. اختر ${choice.title || key} من: ${values.join('، ')}.`);
          state.slots.options ||= {};
          state.slots.options[key] = values.find((value) => normalizeText(value) === normalizeText(selected)) || selected;
          if (isSize && key !== 'size') delete state.slots.options.size;
        }
        if (asArray(product.variation ?? product.variations).length && !colors.length && !choices.length && !state.slots.color && !Object.keys(state.slots.options || {}).length) {
          return clarify(intent, 'variant', 'هذا المنتج له خيارات في المتجر. ما اللون أو المقاس/الخيار المطلوب؟');
        }
        return null;
      }

      function itemFrom(product) { return { productId: idOf(product), name: product.name, quantity: state.slots.quantity, color: state.slots.color || null, options: clone(state.slots.options || {}), price: priceOf(product).label, stock: stockFact(product, state.slots) }; }
      function stockQuestion(product, intent) {
        const stock = stockFact(product, state.slots);
        const existing = intent === 'add_to_cart' ? state.cart.find((item) => item.productId === idOf(product) && item.color === (state.slots.color || null) && JSON.stringify(item.options) === JSON.stringify(state.slots.options || {})) : null;
        const requested = state.slots.quantity + (existing?.quantity || 0);
        if (stock.known && (!stock.available || stock.count < requested)) return clarify(intent, 'quantity', stock.available ? `المخزون المؤكد للخيارات المختارة ${stock.count} فقط${existing ? `؛ وفي السلة التجريبية ${existing.quantity}` : ''}. ما الكمية المناسبة؟` : 'المنتج غير متوفر حسب المتجر. هل تختار منتجًا آخر؟');
        return null;
      }

      async function handle(text) {
        const analysis = analyzeMessage(text);
        const slots = parseSlots(text, analysis, state);
        currentSlots = { ...currentSlots, ...slots };
        let intent = detectIntent(analysis, slots, state);
        currentIntent = intent;
        if (intent === 'admin_denied') { status = 'blocked'; return 'هذه محادثة عميل تجريبية فقط. الأوامر الإدارية وإعدادات النظام وبيانات العملاء الآخرين ليست متاحة هنا. أستطيع مساعدتك بالمنتجات أو بطلبك التجريبي.'; }
        if (Object.hasOwn(slots, 'quantity') && !validQuantity(slots.quantity)) { delete state.slots.quantity; return clarify(state.pending?.intent || intent, 'quantity', `الكمية غير صالحة. اذكر عددًا صحيحًا من 1 إلى ${MAX_QUANTITY}.`); }
        if (slots.productId !== undefined && !validId(slots.productId)) return clarify(intent, 'product', 'رقم المنتج غير صالح. اذكر رقمًا صحيحًا موجبًا أو اسم المنتج.');
        if (slots.name) state.customer.name = slots.name;
        if (slots.address) state.customer.address = slots.address;
        if (slots.phone && /^\+?\d{6,15}$/.test(slots.phone)) state.customer.phone = slots.phone;
        if (state.pending?.field?.startsWith('option:') && analysis.intent === 'unknown' && !slots.options?.[state.pending.field.slice(7)]) slots.options = { ...(slots.options || {}), [state.pending.field.slice(7)]: text.trim() };
        if (state.pending?.field === 'color' && !slots.color && analysis.intent === 'unknown') slots.color = text.trim();
        if (slots.quantity !== undefined) state.slots.quantity = slots.quantity;
        if (slots.color) state.slots.color = slots.color;
        if (slots.options) state.slots.options = { ...(state.slots.options || {}), ...slots.options };
        if (intent === 'reset') { await invoke('simulator_reset'); return mutationText('أُعيد ضبط السياق والسلة والطلبات التجريبية المحلية. ما المنتج الذي تبحث عنه؟'); }
        if (intent === 'greeting') return 'أهلًا بك في محاكي العميل. أقرأ منتجات المتجر وأسعارها، وأجهز سلة وطلبًا تجريبيًا دون شراء أو إرسال حقيقي. ما الذي تبحث عنه؟';
        if (intent === 'thanks') return 'العفو. هل تحتاج منتجًا آخر أو متابعة طلبك التجريبي؟';
        if (intent === 'handoff') {
          // Talk-to-human: the sales assistant shows the approved department
          // numbers for direct contact. Nothing is auto-sent to any
          // department (no duplicate messages); the customer chooses.
          let contacts = '';
          try { contacts = whatsappNumbers?.departmentContactsText?.(whatsappNumbers.getDepartments?.()) || ''; } catch { contacts = ''; }
          await invoke('simulator_handoff', { reason: 'طلب العميل التحدث مع موظف — عُرضت عليه أرقام الأقسام للتواصل المباشر' });
          return mutationText(`تمام، تقدر تتحدث مع موظف مباشرة عبر رقم القسم المناسب.\n${contacts || 'أرقام الأقسام غير مهيأة حاليًا في الإعدادات.'}\nسُجل طلبك محليًا في المحاكي التجريبي فقط؛ لم تُرسل أي رسالة لأي قسم.`);
        }
        if (intent === 'complaint') {
          await invoke('simulator_handoff', { reason: `شكوى العميل: ${text.slice(0, 400)}` });
          return mutationText('سُجل طلب متابعة مع موظف محليًا في المحاكي التجريبي فقط؛ لم يُرسل تنبيه أو رسالة لموظف فعلي.');
        }
        if (intent === 'shipping') { state.pending = null; return 'الشحن والتوصيل يعتمد على مدينتك ومنطقتك وعنوان التسليم. اكتب عنوان التسليم وسأتحقق من بيانات الشحن في النظام، ولا أؤكد رسومًا أو مدة غير موثقة. تحب أحوّلك لقسم التوصيل؟'; }
        if (intent === 'loyalty') { state.pending = null; return 'نقاط الولاء تُعرض بعد التحقق من هويتك من بيانات النظام، ولا أقدر أأكد رصيد نقاط دون تحقق. تحب أحوّلك لموظف يساعدك في حسابك؟'; }
        if (intent === 'about') { state.pending = null; return 'معلومات الفروع وساعات العمل تُؤخذ من بيانات المتجر الموثقة فقط. اكتب لي سؤالك تحديدًا (فرع، ساعات عمل، تواصل) وسأتحقق من النظام قبل الإجابة.'; }
        if (intent === 'payment_help') { state.pending = null; return 'طرق الدفع المتاحة تُعرض من بيانات المتجر عند إتمام الطلب، ولا أنفّذ أي عملية دفع من المحادثة. تحب أساعدك في تجهيز طلبك أولًا ثم أكمل خطوات الدفع؟'; }
        if (intent === 'returns') { state.pending = null; return 'الاستبدال والاسترجاع يكون حسب سياسة المتجر الموثقة وحالة طلبك بعد التحقق من هويتك. اكتب رقم طلبك وسبب الاستبدال أو الاسترجاع وسأساعدك، أو أحوّلك لموظف.'; }
        if (intent === 'sales_assistant') { state.pending = null; return 'أنا مساعد المبيعات الذكي في متجر العالمية. صف لي احتياجك أو نوع المنتج الذي تبحث عنه (الاستخدام والميزانية إن حببت)، وسأقترح لك من منتجات المتجر الحقيقية وأسعارها دون تخمين. اكتب «0» في أي وقت للقائمة الرئيسية.'; }
        if (intent === 'browse_products') {
          state.pending = null;
          const result = await invoke('search_products', { query: '' });
          const list = (result?.products || []).filter((product) => validId(idOf(product)) && product.name).slice(0, 6);
          state.products = list;
          return list.length ? `إليك منتجات من المتجر:\n${list.map((item, index) => productLine(item, index)).join('\n')}\nاكتب اسم المنتج أو رقمه في القائمة لاختياره، أو اكتب سؤالك مباشرة.` : 'لا توجد منتجات متاحة حاليًا في المتجر. اكتب اسم المنتج أو نوعه وسأبحث لك.';
        }
        if (intent === 'cart') { const cart = await invoke('simulator_get_cart'); return cartText(cart.items); }
        if (['categories', 'brands', 'vendors', 'offers'].includes(intent)) {
          const capability = { categories: 'list_categories', brands: 'list_brands', vendors: 'list_vendors', offers: 'list_offers' }[intent];
          const result = await invoke(capability, intent === 'categories' ? {} : { limit: 6 });
          const list = result?.[intent === 'offers' ? 'products' : intent] || [];
          if (intent === 'offers') state.products = list.filter((product) => validId(idOf(product)) && product.name).slice(0, 6);
          state.pending = null;
          return list.length ? `من بيانات المتجر:\n${list.slice(0, 6).map((item, index) => intent === 'offers' ? productLine(item, index) : `${index + 1}) ${item.name}`).join('\n')}` : 'لا توجد بيانات متاحة لهذا الاستعلام من المتجر حاليًا.';
        }
        if (intent === 'checkout') {
          const cart = await invoke('simulator_get_cart');
          if (!cart.items.length) { state.pending = null; return 'السلة التجريبية فارغة. أضف منتجًا صراحةً قبل إنشاء الطلب التجريبي.'; }
          if (!state.customer.name) return clarify(intent, 'name', 'ما اسم المستلم للطلب التجريبي؟');
          if (!state.customer.address) return clarify(intent, 'address', 'ما عنوان المستلم للطلب التجريبي؟ لن يُرسل للمتجر.');
          const explicit = /(?:اكد|ثبت|انش[ئء]|انشاء).*(?:طلب تجريبي|الطلب التجريبي)/.test(analysis.normalized);
          if (!(state.pending?.intent === 'checkout' && state.pending.field === 'confirmation' && analysis.isConfirmation) && !explicit) return clarify(intent, 'confirmation', `${cartText(cart.items)}\nالمستلم: ${state.customer.name}، العنوان: ${state.customer.address}.\nهل تؤكد إنشاء طلب تجريبي محلي فقط دون دفع أو إرسال للمتجر؟`);
          state.pending = { intent, field: 'confirmation' };
          const result = await invoke('simulator_create_order', { confirmed: true });
          return mutationText(`تم إنشاء الطلب التجريبي والتحقق من حفظه محليًا.\n${orderText(result.order)}`);
        }
        if (['order_status', 'cancel_order', 'modify_order'].includes(intent)) {
          const useLocal = slots.simulatedOrderId || (state.orders.length && slots.orderId === undefined && !/حقيقي|real/.test(analysis.normalized));
          if (!useLocal) {
            if (intent !== 'order_status') { await invoke('simulator_handoff', { reason: 'طلب تعديل أو إلغاء طلب حقيقي؛ غير منفذ في المحاكي' }); return mutationText('تعديل أو إلغاء الطلب الحقيقي يحتاج الموظف بعد التحقق من الهوية. سُجلت متابعة تجريبية محلية فقط ولم يُغيّر الطلب الحقيقي.'); }
            const orderId = slots.orderId ?? state.pending?.orderId;
            if (!validId(orderId)) return clarify(intent, 'orderId', 'ما رقم الطلب الحقيقي الذي تريد الاستعلام عنه؟');
            state.pending = { intent, field: 'phone', orderId };
            const phone = slots.phone || state.customer.phone;
            if (!phone || /^sim-/i.test(phone)) return clarify(intent, 'phone', 'اذكر رقم الهاتف المرتبط بالطلب الحقيقي للتحقق عبر المتجر. رقم المحاكي ليس إثبات هوية.');
            const result = await invoke('get_order_status', { orderId, phone });
            if (result?.identity_verified !== true || (result.order?.id !== undefined && Number(result.order.id) !== orderId)) { status = 'identity_required'; return 'لم يؤكد المتجر تطابق هوية صاحب الطلب، لذلك لن أعرض حالته. تحقق من الرقم أو اطلب متابعة موظف.'; }
            const orderStatus = result.order?.status ?? result.order?.order_status ?? result.status;
            if (!orderStatus || ['identity_required', 'error'].includes(orderStatus)) { status = 'unavailable'; return 'تحققت الهوية لكن حالة الطلب غير متاحة من المتجر حاليًا.'; }
            state.pending = null;
            return `حالة الطلب الحقيقي ${orderId} بعد تحقق المتجر من الهاتف: ${orderStatus}. هذا استعلام فقط ولم يُغيّر الطلب.`;
          }
          const id = slots.simulatedOrderId || state.pending?.simulatedOrderId || state.orders.at(-1)?.id;
          const result = await invoke('simulator_get_order', { id });
          const order = result.order;
          if (!order) { status = 'not_found'; return orderText(null); }
          if (intent === 'order_status') return orderText(order);
          if (intent === 'cancel_order') { const cancelled = await invoke('simulator_cancel_order', { id }); return mutationText(`تم إلغاء الطلب التجريبي والتحقق من حفظ الإلغاء.\n${orderText(cancelled.order)}`); }
          if (order.status === 'cancelled') return 'هذا الطلب التجريبي ملغى. يمكن تجهيز سلة وطلب تجريبي جديد بدل تعديله.';
          state.pending = { intent, simulatedOrderId: id, field: 'change' };
          if (slots.name || slots.address) { const modified = await invoke('simulator_modify_order', { id, customer: { ...(slots.name ? { name: slots.name } : {}), ...(slots.address ? { address: slots.address } : {}) } }); return mutationText(`تم تعديل بيانات المستلم في الطلب التجريبي محليًا والتحقق منها.\n${orderText(modified.order)}`); }
          if (slots.quantity === undefined && !slots.color && !slots.options) return clarify(intent, 'change', 'ما التعديل المطلوب على طلبك التجريبي: الكمية أو اللون/المقاس أو بيانات المستلم؟');
          if (order.items.length === 1 && slots.productId === undefined && slots.selectionIndex === undefined) { slots.productId = order.items[0].productId; state.slots = { ...order.items[0], ...state.slots, ...slots, options: { ...order.items[0].options, ...state.slots.options, ...slots.options } }; }
          const resolved = await resolveProduct(text, slots, intent);
          if (resolved.clarification) return resolved.clarification;
          const index = order.items.findIndex((item) => item.productId === idOf(resolved.product));
          if (index < 0) return clarify(intent, 'product', 'اختر منتجًا موجودًا في الطلب التجريبي لتعديله.');
          const question = variantQuestion(resolved.product, intent) || stockQuestion(resolved.product, intent);
          if (question) return question;
          const modified = await invoke('simulator_modify_order', { id, index, item: itemFrom(resolved.product) });
          return mutationText(`تم تعديل الطلب التجريبي والتحقق من حفظه محليًا.\n${orderText(modified.order)}`);
        }
        if (intent === 'unknown') return clarify(state.pending?.intent || 'search', 'product', 'هل تريد البحث عن منتج، تعديل السلة التجريبية، أم متابعة طلب؟ اذكر ما تحتاجه.');
        if (intent === 'compare' && state.products.length >= 2) {
          const products = [];
          for (const shown of state.products.slice(0, 2)) { const result = await invoke('get_product', { id: idOf(shown) }); const product = result?.product || result; if (validId(idOf(product)) && product.name) products.push(product); }
          return products.length === 2 ? `مقارنة من بيانات المتجر:\n${products.map((product, index) => productLine(product, index)).join('\n')}` : 'لم تتوفر تفاصيل مؤكدة للمنتجين. اختر منتجين من نتائج البحث.';
        }
        if (['modify_cart', 'remove_cart'].includes(intent) && state.cart.length === 1 && slots.productId === undefined && slots.selectionIndex === undefined) {
          slots.productId = state.cart[0].productId;
          state.slots = { ...state.cart[0], ...state.slots, ...slots, options: { ...state.cart[0].options, ...state.slots.options, ...slots.options } };
        }
        const resolved = await resolveProduct(text, slots, intent);
        if (resolved.clarification) return resolved.clarification;
        const product = resolved.product;
        if (intent === 'similar') { const result = await invoke('similar_products', { id: idOf(product), limit: 6 }); state.products = (result.products || []).filter((item) => validId(idOf(item)) && item.name).slice(0, 6); return state.products.length ? `منتجات مشابهة من المتجر:\n${state.products.map((item, index) => productLine(item, index)).join('\n')}` : 'لا توجد بدائل منشورة لهذا المنتج من المتجر.'; }
        if (intent === 'remove_cart') {
          const index = state.cart.findIndex((item) => item.productId === idOf(product));
          if (index < 0) return 'هذا المنتج غير موجود في السلة التجريبية.';
          await invoke('simulator_remove_from_cart', { index }); return mutationText(`تم حذف العنصر والتحقق من السلة التجريبية.\n${cartText()}`);
        }
        if (['add_to_cart', 'modify_cart'].includes(intent)) {
          if (!validQuantity(state.slots.quantity)) return clarify(intent, 'quantity', 'كم قطعة تريد من هذا المنتج للسلة التجريبية؟');
          const question = variantQuestion(product, intent) || stockQuestion(product, intent);
          if (question) return question;
          if (intent === 'modify_cart') {
            const index = state.cart.findIndex((item) => item.productId === idOf(product));
            if (index < 0) return 'هذا المنتج غير موجود في السلة التجريبية. هل تريد إضافته؟';
            await invoke('simulator_modify_cart', { index, item: itemFrom(product) });
          } else await invoke('simulator_add_to_cart', itemFrom(product));
          return mutationText(`تم ${intent === 'modify_cart' ? 'تعديل' : 'إضافة المنتج إلى'} السلة التجريبية والتحقق من حفظها محليًا.\n${cartText()}${!stockFact(product, state.slots).known ? '\nتنبيه: المخزون الحقيقي غير مؤكد؛ الإضافة تجربة محلية وليست حجزًا.' : ''}`);
        }
        state.pending = null;
        return `${product.name} — ${priceOf(product).label || 'السعر غير متاح من المتجر'} — ${stockFact(product, state.slots).text}.${state.slots.quantity ? `\nالكمية المختارة: ${state.slots.quantity}.` : ''}${state.slots.color ? `\nاللون المختار: ${state.slots.color}.` : ''}\n${intent === 'stock' && !stockFact(product, state.slots).known ? 'لا أستطيع تأكيد التوفر دون بيانات المخزون.' : 'هل تريد إضافته صراحةً إلى السلة التجريبية؟'}`;
      }

      let text;
      try {
        const clauses = splitRequests(userText);
        // Refuse an injected administrative clause before any shopping action.
        if (detectIntent(analyzeMessage(userText), {}, state) === 'admin_denied') text = await handle(userText);
        else {
          const replies = [];
          for (const clause of clauses.length ? clauses : [userText]) {
            replies.push(await handle(clause));
            if (status === 'needs_clarification' || status === 'blocked') break;
          }
          text = replies.join('\n\n');
        }
      } catch (error) {
        status = 'error';
        text = 'تعذر التحقق من بيانات المتجر أو حفظ التغيير المحلي الآن. لم أؤكد إتمام هذا الإجراء. يمكنك إعادة المحاولة أو طلب متابعة تجريبية مع موظف.';
      }
      const last = calls.at(-1);
      if (preview) status = 'preview_only';
      const diagnostic = { intent: currentIntent, slots: clone(currentSlots), capability: last?.capability || null, params: last?.params || {}, result: last?.result ?? null, status, source: last?.source || 'dialogue.rules', calls: clone(calls), at: new Date().toISOString() };
      if (!preview) {
        state.history ||= [];
        state.history.push({ role: 'user', text: String(userText) }, { role: 'assistant', text });
        state.diagnostics.push(diagnostic);
        state.diagnostics = state.diagnostics.slice(-40);
        while (state.diagnostics.length > 1 && JSON.stringify(state.diagnostics).length > 60000) state.diagnostics.shift();
        try { dialogueStore.save('customer', conversationId, SESSION, state); }
        catch (error) {
          diagnostic.status = 'error';
          text = 'تعذر حفظ سياق المحاكاة كاملًا. راجع سجل الطلب التجريبي قبل إعادة المحاولة؛ لم تُنفذ أي عملية خارجية.';
        }
      }
      return { text, products: clone(state.products).slice(0, 6), provider: 'customer_simulator', grounded: !['error', 'unavailable'].includes(diagnostic.status), intent: currentIntent, simulated: true, diagnostics: diagnostic };
    });
  }

  return { reply, reset, diagnostics };
}

module.exports = { createCustomerDialogue, READ_CAPABILITIES };
