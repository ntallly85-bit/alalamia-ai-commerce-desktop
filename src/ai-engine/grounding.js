'use strict';

/**
 * Grounding layer: turns a customer message into real store facts before the
 * model is asked to write anything. This is what keeps a small local model
 * (qwen2.5:1.5b) honest: it only phrases facts that came from the bridge.
 */

const STOPWORDS = new Set([
  'هل', 'في', 'من', 'على', 'عن', 'الى', 'إلى', 'عندكم', 'عندك', 'عندنا', 'ما', 'ماذا', 'وش', 'ايش', 'إيش',
  'كم', 'سعر', 'السعر', 'بكم', 'بكام', 'تكلفة', 'ثمن', 'لو', 'سمحت', 'فضلك', 'أرجوك', 'ارجوك', 'ممكن',
  'أريد', 'اريد', 'أبغى', 'ابغى', 'أبحث', 'ابحث', 'عن', 'هذا', 'هذه', 'هو', 'هي', 'المنتج', 'منتج',
  'متوفر', 'متوفرة', 'متاح', 'متاحة', 'موجود', 'موجودة', 'مخزون', 'الكمية', 'كمية', 'لي', 'لدي', 'عندي',
  'أرخص', 'ارخص', 'رخيص', 'أغلى', 'اغلى', 'أفضل', 'افضل', 'لديكم', 'لديك', 'تبيعون', 'تبيع', 'أشتري', 'اشتري',
  'أضف', 'اضف', 'أضيف', 'اضيف', 'شراء', 'اطلب', 'أطلب', 'أعطني', 'اعطني', 'ورني', 'أرني', 'ارني', 'كيف', 'وشو',
  'الفرق', 'فرق', 'بين', 'المنتجين', 'منتجين', 'الاثنين', 'الاثنان', 'بينهما', 'مقارنة', 'قارن', 'معرفة', 'أعرف', 'اعرف',
  'عايز', 'عاوز', 'بدي', 'حابب', 'حابة', 'أحتاج', 'احتاج', 'محتاج', 'شي', 'شيء', 'حاجة', 'عرض', 'عروض', 'خصم'
]);

const SYNONYMS = [
  [/شوكولات[\p{L}]*|شكولات[\p{L}]*|شكلات[\p{L}]*|chocolat[\p{L}]*|choco[\p{L}]*/giu, 'شوكو'],
  [/honey/giu, 'عسل'],
  [/shampoo/giu, 'شامبو'],
  [/perfume|parfum/giu, 'عطر'],
  [/coffee/giu, 'قهوة'],
  [/tea\b/giu, 'شاي']
];

const INTENTS = {
  handoff: /(موظف|بشري|انسان|إنسان|مسؤول حقيقي|حولني|تحويل)/i,
  // Phase 2 Task 5: clear complaints go straight to a human with a summary;
  // simple questions (price/stock/search) stay with the local model.
  complaint: /(شكوى|اشتكي|اشتكيت|أشتكي|مشكلة|لم يصل|ما وصل|تأخر الطلب|تأخير|خربان|تالف|مكسور|خطأ في الطلب|طلب خطأ|استلمت خطأ|سيئ جدا|تجربة سيئة|complaint|broken|damaged|never arrived|late delivery)/i,
  order: /(طلبي|طلبيتي|طلباتي|الشحنة|شحنتي|تتبع|وين طلبي|أين طلبي|حالة الطلب)/i,
  checkout: /(إتمام|اتمام|رابط الدفع|ادفع|أدفع|checkout|الدفع)/i,
  add: /(أضف|اضف|أضيف|اضيف|اشتري|أشتري|شراء|اطلب|أطلب|buy|أريد هذا|ابغى هذا|أبغى هذا)/i,
  cart: /(السلة|سلة|سلتي|عربة|الكارت|cart)/i,
  compare: /(الفرق|فرق|قارن|مقارنة|أفضل من|افضل من|compare|vs)/i,
  cheapest: /(أرخص|ارخص|رخيص|أقل سعر|اقل سعر|cheapest)/i,
  offers: /(عرض|عروض|خصم|تخفيض|صفقة|صفقات|offer|deal|sale)/i,
  stock: /(متوفر|متوفرة|متاح|متاحة|موجود|موجودة|مخزون|نفد|خلص|انتهى|stock|available)/i,
  price: /(سعر|بكم|بكام|تكلفة|ثمن|price|cost)/i,
  greeting: /^(مرحبا|مرحباً|هلا|هلا والله|أهلا|اهلا|السلام عليكم|سلام|صباح الخير|مساء الخير|hi|hello)[\s!،.؟]*$/i,
  thanks: /(شكرا|شكراً|مشكور|يعطيك العافية|جزاك الله)/i,
  shipping: /(شحن|توصيل|رسوم الشحن|كم رسوم التوصيل|مدة التوصيل|مناطق الشحن|يوصل|delivery|shipping)/i,
  loyalty: /(نقاط|ولاء|مكافآت|نقاطي|رصيد النقاط)/i,
  about: /(عن المتجر|فروعكم|فروع المتجر|ساعات العمل|أوقات الدوام|اوقات الدوام|وين موقعكم|عنوان المتجر|بيانات التواصل)/i
};

function normalizeArabic(text) {
  return String(text || '')
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripDefiniteArticle(word) {
  if (word.length > 3 && word.startsWith('ال')) return word.slice(2);
  return word;
}

function applySynonyms(text) {
  let out = text;
  for (const [pattern, replacement] of SYNONYMS) out = out.replace(pattern, replacement);
  return out;
}

const NORMALIZED_STOPWORDS = new Set([...STOPWORDS].map((word) => normalizeArabic(word)));

/** Normalized, synonym-mapped keywords with stopwords and "ال" removed. */
function keywords(text) {
  return applySynonyms(normalizeArabic(text))
    .split(' ')
    .map(stripDefiniteArticle)
    .filter((word) => word.length > 1 && !NORMALIZED_STOPWORDS.has(word));
}

/** Candidate queries for the bridge, most specific first. */
function buildSearchQueries(text) {
  const tokens = keywords(text);
  const candidates = [];
  if (tokens.length) candidates.push(tokens.join(' '));
  if (tokens.length > 1) candidates.push(...tokens);
  return [...new Set(candidates.map((item) => item.trim()).filter((item) => item.length >= 2))];
}

function detectIntent(text) {
  const message = String(text || '').trim();
  if (!message) return { kind: 'empty' };
  if (INTENTS.greeting.test(message)) return { kind: 'greeting' };
  if (INTENTS.thanks.test(message)) return { kind: 'thanks' };
  if (INTENTS.handoff.test(message)) return { kind: 'handoff' };
  if (INTENTS.complaint.test(message)) return { kind: 'complaint' };
  if (INTENTS.order.test(message)) return { kind: 'order' };
  if (INTENTS.checkout.test(message)) return { kind: 'checkout' };
  if (INTENTS.add.test(message)) return { kind: 'add' };
  if (INTENTS.cart.test(message)) return { kind: 'cart' };
  if (INTENTS.compare.test(message)) return { kind: 'compare' };
  if (INTENTS.cheapest.test(message)) return { kind: 'cheapest' };
  if (INTENTS.offers.test(message)) return { kind: 'offers' };
  if (INTENTS.stock.test(message)) return { kind: 'stock' };
  if (INTENTS.price.test(message)) return { kind: 'price' };
  if (INTENTS.shipping.test(message)) return { kind: 'shipping' };
  if (INTENTS.loyalty.test(message)) return { kind: 'loyalty' };
  if (INTENTS.about.test(message)) return { kind: 'about' };
  return { kind: 'search' };
}

function priceOf(product) {
  const value = product?.discounted_price ?? product?.unit_price ?? product?.price ?? null;
  const formatted = product?.discounted_price_formatted || product?.unit_price_formatted || null;
  const currency = (formatted || '').match(/^[A-Z]{3}/)?.[0] || product?.currency || product?.currency_code || '';
  const label = formatted || (value !== null ? `${value}${currency ? ` ${currency}` : ''}` : null);
  return { value: value === null ? null : Number(value), label, currency, hasDiscount: Boolean(product?.discount) && Number(product?.discounted_price) < Number(product?.unit_price) };
}

function stockOf(product) {
  if (Array.isArray(product?.variation) && product.variation.length) {
    return { known: false, text: 'المخزون يعتمد على الخيارات (لون/مقاس)' };
  }
  const raw = product?.current_stock ?? product?.stock ?? product?.quantity ?? null;
  if (raw === null || raw === undefined || raw === '') return { known: false, text: 'المخزون غير متاح' };
  const n = Number(raw);
  if (Number.isNaN(n)) return { known: false, text: 'المخزون غير متاح' };
  return n > 0 ? { known: true, available: true, count: n, text: `متوفر (${n})` } : { known: true, available: false, count: 0, text: 'غير متوفر' };
}

function productLine(product, index) {
  const price = priceOf(product);
  const stock = stockOf(product);
  return `${index + 1}) ${product.name} — ${price.label || 'السعر غير متاح'} — ${stock.text}`;
}

function factsBlock(products, extra = {}) {
  const lines = ['=== بيانات المتجر الموثوقة (المصدر الوحيد للحقائق) ==='];
  if (extra.intent) lines.push(`نوع الطلب: ${extra.intent}`);
  if (extra.query) lines.push(`كلمة البحث: ${extra.query}`);
  if (products?.length) {
    lines.push('المنتجات:');
    products.forEach((product, index) => {
      const price = priceOf(product);
      const stock = stockOf(product);
      const details = [`id=${product.id}`, product.name, `السعر: ${price.label || 'غير متاح'}`, `المخزون: ${stock.text}`];
      if (product.ai_details) details.push(`الوصف: ${String(product.ai_details).slice(0, 180)}`);
      lines.push(`- ${details.join(' | ')}`);
    });
  } else if (extra.emptyMessage) {
    lines.push(extra.emptyMessage);
  }
  if (extra.note) lines.push(extra.note);
  lines.push('=== نهاية البيانات ===');
  return lines.join('\n');
}

function directAnswer({ intent, products = [], query, total = 0, cart = null, checkout = null, clarification = null }) {
  if (clarification) return clarification;
  if (intent === 'greeting') {
    return 'وعليكم السلام، أهلًا بك في العالمية. أقدر أساعدك بالبحث عن منتج، معرفة السعر أو التوفر، أو تجهيز طلبك. وش تبحث عنه؟';
  }
  if (intent === 'thanks') return 'العفو، تحت أمرك في أي وقت. تحب أساعدك بشي ثاني؟';
  if (intent === 'order') {
    return 'حالة الطلبات تحتاج التحقق من هويتك أولًا، وهذه الخدمة غير مفعّلة بعد. تحب أحوّلك لموظف يتابع طلبك؟';
  }
  if (intent === 'shipping') return 'الشحن والتوصيل يعتمد على منطقتك وعنوان التسليم. اكتب مدينتك ومنطقتك وسأتحقق من بيانات الشحن في النظام، ولا أؤكد رسومًا أو مدة غير موثقة. تحب أحوّلك لقسم التوصيل؟';
  if (intent === 'loyalty') return 'نقاط الولاء تُعرض بعد التحقق من هويتك من بيانات النظام، ولا أقدر أأكد رصيد نقاط دون تحقق. تحب أحوّلك لموظف يساعدك في حسابك؟';
  if (intent === 'about') return 'معلومات الفروع وساعات العمل تُؤخذ من بيانات المتجر الموثقة فقط. اكتب لي سؤالك تحديدًا (فرع، ساعات عمل، تواصل) وسأتحقق من النظام قبل الإجابة.';
  if (intent === 'handoff') return 'تم تحويل محادثتك لموظف وسيتواصل معك في أقرب وقت.';
  if (intent === 'complaint') return 'نعتذر عن الإزعاج. حوّلنا شكواك إلى موظف بشري ليتابعها معك شخصيًا في أقرب وقت.';
  if (intent === 'cart') {
    if (!cart || !cart.count) return 'سلتك فارغة حاليًا. أخبرني بالمنتج اللي تبحث عنه وأقدر أضيفه لك.';
    const lines = (cart.items || []).map((item) => `• ${item.name} × ${item.quantity} = ${item.line_total}`);
    return `سلتك تحتوي:\n${lines.join('\n')}\nمجموع المنتجات: ${cart.subtotal ?? '—'}`;
  }
  if (intent === 'checkout') {
    if (checkout?.checkout_url) return `تقدر تكمل الشراء من هذا الرابط:\n${checkout.checkout_url}`;
    if (cart && !cart.count) return 'سلتك فارغة حاليًا، أضف منتجًا أولًا ثم أجهز لك رابط الشراء.';
    return checkout?.result?.message || 'تعذر تجهيز رابط الشراء حاليًا. تحب أحوّلك لموظف؟';
  }
  if (intent === 'offers') {
    if (!products.length) return 'ما فيه عروض أو خصومات منشورة في المتجر حاليًا. تحب أدور لك على منتج معين؟';
    return `العروض المتاحة حاليًا:\n${products.map(productLine).join('\n')}`;
  }
  if (intent === 'cheapest') {
    if (!products.length) return 'ما لقيت منتجات متاحة أقدر أحدد أرخصها الآن. جرّب تحدد نوع المنتج.';
    const sorted = [...products].sort((a, b) => (priceOf(a).value ?? Infinity) - (priceOf(b).value ?? Infinity));
    const best = sorted[0];
    return `أرخص منتج وجدته: ${best.name} بسعر ${priceOf(best).label} — ${stockOf(best).text}.`;
  }
  if (!products.length) {
    return `ما لقيت نتائج مطابقة لـ«${query || 'طلبك'}». جرّب اسمًا أقصر أو نوع المنتج (مثل: عسل، شوكو، شامبو).`;
  }
  if (intent === 'price') {
    if (products.length === 1) {
      const product = products[0];
      return `سعر ${product.name} هو ${priceOf(product).label} — ${stockOf(product).text}.`;
    }
    return `الأسعار كالتالي:\n${products.map(productLine).join('\n')}\nأي واحد تحب أعطيك تفاصيله؟`;
  }
  if (intent === 'stock') {
    if (products.length === 1) {
      const product = products[0];
      const stock = stockOf(product);
      return stock.available
        ? `${product.name} متوفر حاليًا (${stock.count} قطعة) بسعر ${priceOf(product).label}.`
        : `${product.name} غير متوفر حاليًا${stock.known ? '' : ` (${stock.text})`}. تحب أدور لك بديل؟`;
    }
    return `حالة التوفر:\n${products.map(productLine).join('\n')}`;
  }
  if (intent === 'compare' && products.length >= 2) {
    const [a, b] = products;
    return `الفرق بين:\n• ${a.name} — ${priceOf(a).label} — ${stockOf(a).text}\n• ${b.name} — ${priceOf(b).label} — ${stockOf(b).text}\nالفرق في السعر: ${Math.abs((priceOf(a).value || 0) - (priceOf(b).value || 0))} ${priceOf(a).currency || ''}`.trim();
  }
  if (intent === 'add') {
    if (cart?.result?.message && !cart?.cart) return cart.result.message;
    if (cart?.cart) return `أضفت ${products[0]?.name || 'المنتج'} إلى سلتك. مجموع المنتجات: ${cart.cart.subtotal ?? '—'}. تحب أجهز لك رابط الشراء؟`;
  }
  return `لقيت لك هذه المنتجات:\n${products.slice(0, 5).map(productLine).join('\n')}\nتحب تعرف تفاصيل واحد منها أو تقارن بينها؟`;
}

function createGrounder({ tools, memory, readOnly = false }) {
  async function search(queryCandidates) {
    let lastError = null;
    for (const query of queryCandidates) {
      try {
        const result = await tools('search_products', { query, limit: 6 });
        const products = result?.products || [];
        if (products.length) return { query, products, total: result.total ?? products.length };
      } catch (error) {
        lastError = error;
        if (['UPSTREAM_AUTH_ERROR', 'BRIDGE_NOT_CONFIGURED', 'STORE_SECRET_UNREADABLE'].includes(error.code)) break;
      }
    }
    if (lastError && !['VALIDATION_ERROR'].includes(lastError.code)) throw lastError;
    return { query: queryCandidates[0], products: [], total: 0 };
  }

  async function resolveProducts(text, conversationId) {
    const remembered = memory.get(conversationId) || [];
    const refersToShown = /(هذا|هذه|هال|نفسه|المنتجين|الاثنين|الاثنان|بينهما|منه|منها|\bهو\b|\bهي\b)/i.test(text);
    if (refersToShown && remembered.length) return { query: null, products: remembered, fromMemory: true };
    const candidates = buildSearchQueries(text);
    if (!candidates.length) return { query: null, products: [], fromMemory: false };
    const result = await search(candidates);
    if (result.products.length) {
      memory.set(conversationId, result.products.slice(0, 6));
      return result;
    }
    // A bare follow-up ("هل هو متوفر؟") refers to what we just showed.
    if (remembered.length && refersToShown) return { query: result.query, products: remembered, fromMemory: true };
    return result;
  }

  async function gather(text, conversationId) {
    const intent = detectIntent(text).kind;
    const result = { intent, products: [], facts: '', directText: null, query: null };

    if (['greeting', 'thanks', 'order', 'empty', 'shipping', 'loyalty', 'about'].includes(intent)) {
      result.directText = directAnswer({ intent });
      return result;
    }
    if (intent === 'handoff') {
      if (readOnly) {
        result.directText = 'أقدر أحوّلك لموظف بشري يتابع معك. هذه معاينة فقط فلم يتم التحويل بعد؛ في المحادثة الفعلية أحوّلك فورًا.';
        result.facts = factsBlock([], { intent, note: 'وضع المعاينة: لم يتم تحويل المحادثة.' });
        return result;
      }
      try {
        await tools('handoff_to_employee', { reason: 'طلب العميل التحويل لموظف' });
        result.directText = directAnswer({ intent });
        result.facts = factsBlock([], { intent, note: 'تم تحويل المحادثة إلى موظف فعليًا.' });
      } catch (error) {
        result.directText = `تعذر التحويل إلى موظف الآن: ${error.message}. تحب أحاول مرة أخرى؟`;
        result.facts = factsBlock([], { intent });
      }
      return result;
    }
    if (intent === 'complaint') {
      if (readOnly) {
        result.directText = 'هذه شكوى، وفي المحادثة الفعلية أحوّلها فورًا إلى موظف بشري مع ملخص. هذه معاينة فقط فلم يتم التحويل بعد.';
        result.facts = factsBlock([], { intent, note: 'وضع المعاينة: لم يتم تحويل الشكوى.' });
        return result;
      }
      try {
        await tools('handoff_to_employee', { reason: `شكوى العميل: ${String(text || '').slice(0, 400)}` });
        result.directText = directAnswer({ intent });
        result.facts = factsBlock([], { intent, note: 'تم تحويل الشكوى إلى موظف مع ملخص المحادثة.' });
      } catch (error) {
        result.directText = `نعتذر، تعذر تحويل شكواك الآن: ${error.message}. تحب أحاول مرة أخرى؟`;
        result.facts = factsBlock([], { intent });
      }
      return result;
    }
    if (intent === 'cart') {
      const cart = await tools('get_cart', {});
      result.directText = directAnswer({ intent, cart });
      result.facts = factsBlock([], { intent, note: cart?.count ? `عدد عناصر السلة: ${cart.count}` : 'السلة فارغة' });
      return result;
    }
    if (intent === 'checkout') {
      const cart = await tools('get_cart', {});
      if (readOnly) {
        result.directText = cart?.count
          ? `سلتك تحتوي ${cart.count} عنصرًا. هذه معاينة فقط فلن أُنشئ رابط دفع الآن؛ في المحادثة الفعلية أجهز لك الرابط.`
          : 'سلتك فارغة حاليًا، أضف منتجًا أولًا ثم أجهز لك رابط الشراء.';
        result.facts = factsBlock([], { intent, note: 'وضع المعاينة: لم يتم إنشاء رابط دفع.' });
        return result;
      }
      let checkout = null;
      if (cart?.count) {
        try { checkout = await tools('get_checkout_link', {}); } catch (error) { checkout = { result: { message: error.message } }; }
      }
      result.directText = directAnswer({ intent, cart, checkout });
      result.facts = factsBlock([], { intent, note: checkout?.checkout_url ? 'رابط الدفع جاهز' : 'لا يوجد رابط دفع' });
      return result;
    }
    if (intent === 'offers') {
      let offers = [];
      try { offers = (await tools('list_offers', { limit: 6 }))?.products || []; } catch { offers = []; }
      result.products = offers;
      result.directText = directAnswer({ intent, products: offers });
      result.facts = factsBlock(offers, { intent, emptyMessage: offers.length ? null : 'لا توجد عروض منشورة حاليًا.' });
      return result;
    }

    const resolved = await resolveProducts(text, conversationId);
    let products = resolved.products || [];
    result.query = resolved.query;

    if (intent === 'cheapest' && !products.length) {
      try { products = (await tools('list_offers', { limit: 8 }))?.products || []; } catch { products = []; }
    }
    if (intent === 'compare' && products.length === 1) {
      const remembered = memory.get(conversationId) || [];
      const other = remembered.find((item) => item.id !== products[0].id);
      if (other) products = [products[0], other];
    }
    result.products = products;

    if (!products.length) {
      if (intent === 'cheapest') {
        let categories = [];
        try { categories = (await tools('list_categories', {}))?.categories || []; } catch { categories = []; }
        const names = categories.map((item) => item.name).filter(Boolean).slice(0, 6);
        result.directText = names.length
          ? `أرخص منتج في أي قسم تحب؟ عندنا: ${names.join('، ')} — وأقدر أقارن لك الأسعار.`
          : 'أرخص منتج في أي قسم تحب؟ حدد نوع المنتج وأقارن لك الأسعار.';
      } else if (intent === 'add') {
        result.directText = 'أي منتج تحب أضيفه للسلة؟ اذكر اسمه أو اطلب البحث أولًا.';
      } else if (intent === 'compare') {
        result.directText = 'تحب تقارن بين أي منتجين؟ اذكر اسميهما وأعطيك الفرق في السعر والتوفر.';
      } else {
        result.directText = `ما لقيت منتجًا مطابقًا لـ«${result.query || text}». تقصد نوعًا معينًا؟ عندنا مثلًا: عسل، شوكو، شامبو.`;
      }
      result.facts = factsBlock([], { intent, query: result.query, emptyMessage: 'لا توجد نتائج مطابقة في كتالوج المتجر.' });
      return result;
    }

    if (intent === 'add') {
      if (products.length > 1 && !resolved.fromMemory) {
        result.directText = `أي منتج تحب أضيفه؟\n${products.slice(0, 5).map(productLine).join('\n')}`;
        result.facts = factsBlock(products, { intent, query: result.query });
        return result;
      }
      if (readOnly) {
        const product = products[0];
        result.directText = `هذا ${product.name} بسعر ${priceOf(product).label} — ${stockOf(product).text}. هذه معاينة فقط فلن أعدّل السلة؛ تحب أضيفه في المحادثة الفعلية؟`;
        result.facts = factsBlock(products, { intent, note: 'وضع المعاينة: لم تُعدّل السلة.' });
        return result;
      }
      try {
        const added = await tools('add_to_cart', { product_id: Number(products[0].id), quantity: 1 });
        result.directText = directAnswer({ intent, products, cart: { cart: added, result: added?.result } });
        result.facts = factsBlock(products, { intent, note: `أُضيف إلى السلة: ${added?.result?.status || added?.status || 'ok'}` });
      } catch (error) {
        result.directText = `تعذر إضافة ${products[0].name} إلى السلة: ${error.message}. تحب أحوّلك لموظف؟`;
        result.facts = factsBlock(products, { intent });
      }
      return result;
    }

    if (intent === 'compare' && products.length < 2) {
      result.directText = 'تحب تقارن بين أي منتجين؟ اذكر اسميهما أو اختر من القائمة اللي عرضتها.';
      result.facts = factsBlock(products, { intent, query: result.query });
      return result;
    }

    result.directText = directAnswer({ intent, products, query: result.query });
    result.facts = factsBlock(products, { intent, query: result.query });
    return result;
  }

  return { gather, detectIntent, buildSearchQueries };
}

/** True when the model echoed a tool call as text instead of calling the tool. */
function looksLikeToolCall(text) {
  const value = String(text || '');
  return /"?(tool_calls|function_call|arguments)"?\s*:/.test(value)
    || /\b(search_products|get_product|add_to_cart|list_offers)\s*\(/.test(value)
    || /^\s*\{\s*"name"\s*:\s*"/.test(value);
}

function normalizeDigits(text) {
  return String(text ?? '')
    .replace(/[\u0660-\u0669]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (digit) => String(digit.charCodeAt(0) - 0x06F0));
}

/** Rejects replies that invent numbers (prices/stock) absent from the facts. */
function findInventedNumbers(reply, allowedText) {
  const allowed = new Set((normalizeDigits(allowedText).match(/\d+(?:[.,]\d+)?/g) || []).map((n) => n.replace(',', '')));
  const found = normalizeDigits(reply).match(/\d+(?:[.,]\d+)?/g) || [];
  return found.filter((token) => {
    const clean = token.replace(',', '');
    if (allowed.has(clean)) return false;
    const value = Number(clean);
    return clean.length >= 3 || value > 10;
  });
}

module.exports = {
  normalizeArabic,
  keywords,
  buildSearchQueries,
  detectIntent,
  priceOf,
  stockOf,
  productLine,
  factsBlock,
  directAnswer,
  createGrounder,
  looksLikeToolCall,
  findInventedNumbers,
  normalizeDigits
};
