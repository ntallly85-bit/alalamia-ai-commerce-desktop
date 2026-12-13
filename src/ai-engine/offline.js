'use strict';

/**
 * Deterministic fallback used when no local model is configured or reachable.
 * It never invents products or prices; every fact comes from a tool call.
 */
const GREETING = /^(مرحبا|مرحباً|هلا|أهلا|اهلا|السلام عليكم|سلام|صباح الخير|مساء الخير|hi|hello)[\s!،.؟]*$/i;
const HANDOFF = /(موظف|بشري|انسان|إنسان|مسؤول حقيقي|حولني|تحويل)/i;
const ORDER = /(طلبي|طلبيتي|طلباتي|الشحنة|شحنتي|تتبع|وين طلبي|أين طلبي|حالة الطلب)/i;
const CHECKOUT = /(إتمام|اتمام|ادفع|أدفع|دفع|اشتري|أشتري|شراء|checkout|اطلب|أطلب)/i;
const CART = /(السلة|سلة|سلتي|الكارت|عربة|cart)/i;
const ADD = /(أضف|اضف|أضيف|اضيف|أريد|اريد)\s+/i;
const PRICE = /(سعر|بكم|كم سعر|تكلفة|ميزانية|رخيص|أرخص|ارخص|غالي)/i;

function stripPoliteness(text) {
  return text
    .replace(/^(لو سمحت|من فضلك|أرجوك|ارجوك|ممكن|هل يمكن|ابغى|أبغى|أريد|اريد)\s*/i, '')
    .replace(/\s*(لو سمحت|من فضلك|أرجوك|ارجوك)[\s؟!.]*$/i, '')
    .replace(/[؟?].*$/, '')
    .trim();
}

function formatProducts(products) {
  if (!products?.length) return '';
  const lines = products.slice(0, 5).map((p) => {
    const price = p.unit_price ?? p.price ?? p.sale_price;
    const currency = p.currency || '';
    return `• ${p.name}${price !== undefined && price !== null ? ` — ${price} ${currency}`.trimEnd() : ''}`;
  });
  return `\n${lines.join('\n')}`;
}

function createOfflineEngine({ tools, store }) {
  async function reply(text) {
    const message = String(text || '').trim();
    if (!message) return { text: 'أهلًا بك، كيف أستطيع مساعدتك؟', products: [] };
    if (GREETING.test(message)) {
      return { text: 'وعليكم السلام، أهلًا بك في العالمية. أقدر أساعدك في البحث عن منتج، معرفة السعر أو المخزون، أو تجهيز السلة والشراء. وش اللي تبحث عنه؟', products: [] };
    }
    if (HANDOFF.test(message)) {
      await tools('handoff_to_employee', { reason: 'طلب العميل التحويل لموظف' });
      return { text: 'تم تحويل محادثتك إلى أحد الموظفين، وسيتواصل معك في أقرب وقت.', handoff: true, products: [] };
    }
    if (ORDER.test(message)) {
      return { text: 'حالة الطلبات الخاصة تتطلب التحقق من هويتك أولًا. هذه الخدمة ستتوفر في مرحلة لاحقة بعد ربط تسجيل دخول العملاء. هل تحب أحوّلك لموظف لمتابعة طلبك؟', products: [] };
    }
    if (CHECKOUT.test(message) && !PRICE.test(message)) {
      const cart = await tools('get_cart', {});
      if (!cart.count) return { text: 'سلتك فارغة حاليًا. أخبرني عن المنتج اللي تبحث عنه وأقدر أضيفه لك.', products: [] };
      if (cart.minimum_order_blocked?.length) {
        const shops = cart.minimum_order_blocked.map((s) => `${s.shop}: المطلوب ${s.required}، الحالي ${s.current}، الناقص ${s.shortfall}`).join('\n');
        return { text: `لم يكتمل الحد الأدنى للطلب بعد:\n${shops}`, products: [] };
      }
      const link = await tools('get_checkout_link', {});
      if (link.checkout_url) return { text: `تقدر تكمل الشراء من هذا الرابط:\n${link.checkout_url}`, checkoutUrl: link.checkout_url, products: [] };
      return { text: link.result?.message || 'تعذر تجهيز رابط الشراء حاليًا.', products: [] };
    }
    if (CART.test(message) && !ADD.test(message)) {
      const cart = await tools('get_cart', {});
      if (!cart.count) return { text: 'سلتك فارغة حاليًا. هل تبحث عن منتج معين؟', products: [] };
      const lines = cart.items.map((i) => `• ${i.name} × ${i.quantity} = ${i.line_total}`).join('\n');
      return { text: `سلتك تحتوي:\n${lines}\nمجموع المنتجات التقريبي: ${cart.subtotal}`, products: [], cart };
    }

    const addMatch = message.match(/(?:أضف|اضف|أضيف|اضيف)\s+(?:منتج\s+)?(\d+)/i);
    if (addMatch) {
      const result = await tools('add_to_cart', { product_id: Number(addMatch[1]), quantity: 1 });
      const status = result?.result?.status;
      if (status === 'added' || status === 'success' || status === 'added_to_cart') {
        return { text: `أضفت المنتج إلى سلتك. مجموع المنتجات الآن: ${result.cart?.subtotal}`, cart: result.cart, products: [] };
      }
      return { text: result?.result?.message || 'تعذر إضافة المنتج. تأكد من رقم المنتج أو أخبرني بالاسم.', products: [] };
    }

    const query = stripPoliteness(message);
    if (query.length < 2) return { text: 'أخبرني باسم المنتج أو نوعه اللي تبحث عنه.', products: [] };

    const search = await tools('search_products', { query, limit: 5 });
    const products = search?.products || [];
    if (!products.length) {
      return { text: `ما لقيت نتائج مطابقة لـ«${query}». جرّب اسمًا آخر أو صف المنتج بشكل أقصر.`, products: [] };
    }
    return {
      text: `لقيت لك هذه المنتجات${formatProducts(products)}\nتحب تعرف تفاصيل واحد منها أو تقارن بينها؟`,
      products,
      total: search.total
    };
  }

  return { reply };
}

module.exports = { createOfflineEngine };
