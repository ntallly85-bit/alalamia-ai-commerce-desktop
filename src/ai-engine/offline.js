'use strict';

/**
 * Deterministic Arabic fallback used when no local model is configured or
 * reachable. It never invents products or prices: every fact comes from a tool
 * call, and the wording stays useful instead of a generic refusal.
 */
const {
  detectIntent,
  buildSearchQueries,
  productLine,
  priceOf,
  stockOf
} = require('./grounding');

function createOfflineEngine({ tools, store, readOnly = false }) {
  async function reply(text) {
    const message = String(text || '').trim();
    const intent = detectIntent(message).kind;

    if (!message || intent === 'greeting') {
      return { text: 'وعليكم السلام، أهلًا بك في العالمية. أقدر أساعدك بالبحث عن منتج، معرفة السعر أو التوفر، أو تجهيز السلة والشراء. وش تبحث عنه؟', products: [] };
    }
    if (intent === 'thanks') return { text: 'العفو، تحت أمرك في أي وقت. تحب أساعدك بشي ثاني؟', products: [] };
    if (intent === 'handoff') {
      if (readOnly) {
        return { text: 'أقدر أحوّلك لموظف بشري يتابع معك. هذه معاينة فقط فلم يتم التحويل بعد.', products: [] };
      }
      await tools('handoff_to_employee', { reason: 'طلب العميل التحويل لموظف' });
      return { text: 'تم تحويل محادثتك إلى أحد الموظفين، وسيتواصل معك في أقرب وقت.', handoff: true, products: [] };
    }
    if (intent === 'complaint') {
      if (readOnly) {
        return { text: 'هذه شكوى، وفي المحادثة الفعلية أحوّلها فورًا إلى موظف بشري مع ملخص. هذه معاينة فقط فلم يتم التحويل بعد.', products: [] };
      }
      await tools('handoff_to_employee', { reason: `شكوى العميل: ${message.slice(0, 400)}` });
      return { text: 'نعتذر عن الإزعاج. حوّلنا شكواك إلى موظف بشري ليتابعها معك شخصيًا في أقرب وقت.', handoff: true, products: [] };
    }
    if (intent === 'order') {
      return { text: 'حالة الطلبات تحتاج التحقق من هويتك أولًا، وهذه الخدمة غير مفعّلة بعد. تحب أحوّلك لموظف يتابع طلبك؟', products: [] };
    }
    if (intent === 'cart') {
      const cart = await tools('get_cart', {});
      if (!cart.count) return { text: 'سلتك فارغة حاليًا. أخبرني بالمنتج اللي تبحث عنه وأقدر أضيفه لك.', products: [] };
      const lines = (cart.items || []).map((item) => `• ${item.name} × ${item.quantity} = ${item.line_total}`).join('\n');
      return { text: `سلتك تحتوي:\n${lines}\nمجموع المنتجات التقريبي: ${cart.subtotal}`, products: [], cart };
    }
    if (intent === 'checkout') {
      const cart = await tools('get_cart', {});
      if (!cart.count) return { text: 'سلتك فارغة حاليًا. أخبرني عن المنتج اللي تبحث عنه وأقدر أضيفه لك.', products: [] };
      if (readOnly) return { text: `سلتك تحتوي ${cart.count} عنصرًا. هذه معاينة فقط فلن أُنشئ رابط دفع الآن؛ في المحادثة الفعلية أجهز لك الرابط.`, products: [] };
      const link = await tools('get_checkout_link', {});
      if (link.checkout_url) return { text: `تقدر تكمل الشراء من هذا الرابط:\n${link.checkout_url}`, checkoutUrl: link.checkout_url, products: [] };
      return { text: link.result?.message || 'تعذر تجهيز رابط الشراء حاليًا.', products: [] };
    }
    if (intent === 'shipping') {
      return { text: 'الشحن والتوصيل يعتمد على مدينتك ومنطقتك. اكتب عنوان التسليم وسأتحقق من بيانات الشحن في النظام، ولا أؤكد رسومًا أو مدة غير موثقة. تحب أحوّلك لقسم التوصيل؟', products: [] };
    }
    if (intent === 'loyalty') {
      return { text: 'نقاط الولاء تُعرض بعد التحقق من هويتك من بيانات النظام. تحب أحوّلك لموظف يساعدك في حسابك؟', products: [] };
    }
    if (intent === 'about') {
      return { text: 'معلومات الفروع وساعات العمل تُؤخذ من بيانات المتجر الموثقة فقط. اكتب لي سؤالك تحديدًا وسأتحقق من النظام قبل الإجابة.', products: [] };
    }
    if (intent === 'offers') {
      const offers = (await tools('list_offers', { limit: 6 }))?.products || [];
      if (!offers.length) return { text: 'ما فيه عروض أو خصومات منشورة في المتجر حاليًا. تحب أدور لك على منتج معين؟', products: [] };
      return { text: `العروض المتاحة حاليًا:\n${offers.map(productLine).join('\n')}`, products: offers };
    }

    const queries = buildSearchQueries(message);
    if (!queries.length) return { text: 'أخبرني باسم المنتج أو نوعه اللي تبحث عنه.', products: [] };

    let products = [];
    let usedQuery = queries[0];
    for (const query of queries) {
      const result = await tools('search_products', { query, limit: 6 });
      usedQuery = query;
      products = result?.products || [];
      if (products.length) break;
    }

    if (!products.length) {
      return {
        text: `ما لقيت نتائج مطابقة لـ«${usedQuery}». جرّب اسمًا آخر أو نوع المنتج (مثل: عسل، شوكو، شامبو).`,
        products: []
      };
    }

    if (intent === 'cheapest') {
      const sorted = [...products].sort((a, b) => (priceOf(a).value ?? Infinity) - (priceOf(b).value ?? Infinity));
      return { text: `أرخص منتج وجدته: ${sorted[0].name} بسعر ${priceOf(sorted[0]).label} — ${stockOf(sorted[0]).text}.`, products: sorted };
    }
    if (intent === 'price' && products.length === 1) {
      return { text: `سعر ${products[0].name} هو ${priceOf(products[0]).label} — ${stockOf(products[0]).text}.`, products };
    }
    if (intent === 'stock' && products.length === 1) {
      const stock = stockOf(products[0]);
      return {
        text: stock.available
          ? `${products[0].name} متوفر حاليًا (${stock.count} قطعة) بسعر ${priceOf(products[0]).label}.`
          : `${products[0].name} غير متوفر حاليًا. تحب أدور لك بديل؟`,
        products
      };
    }
    if (intent === 'compare' && products.length >= 2) {
      const [a, b] = products;
      return {
        text: `الفرق بين:\n• ${a.name} — ${priceOf(a).label} — ${stockOf(a).text}\n• ${b.name} — ${priceOf(b).label} — ${stockOf(b).text}`,
        products: [a, b]
      };
    }
    if (intent === 'add' && products.length === 1) {
      if (readOnly) {
        return {
          text: `هذا ${products[0].name} بسعر ${priceOf(products[0]).label} — ${stockOf(products[0]).text}. هذه معاينة فقط فلن أعدّل السلة؛ تحب أضيفه في المحادثة الفعلية؟`,
          products
        };
      }
      const added = await tools('add_to_cart', { product_id: Number(products[0].id), quantity: 1 });
      return {
        text: `أضفت ${products[0].name} إلى سلتك. مجموع المنتجات: ${added?.cart?.subtotal ?? '—'}. تحب أجهز لك رابط الشراء؟`,
        products,
        cart: added?.cart
      };
    }
    return {
      text: `لقيت لك هذه المنتجات:\n${products.slice(0, 5).map(productLine).join('\n')}\nتحب تعرف تفاصيل واحد منها أو تقارن بينها؟`,
      products,
      total: products.length
    };
  }

  return { reply };
}

module.exports = { createOfflineEngine };
