'use strict';

/**
 * Tool definitions exposed to the model. Every product/price/stock fact must
 * come from the store bridge; the model is never allowed to invent data.
 */
const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'search_products',
      description: 'البحث عن منتجات حقيقية في متجر العالمية بالاسم أو الوصف أو الفئة أو العلامة أو البائع. استخدمها لأي طلب بحث أو مقارنة.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'كلمات البحث' },
          category: { type: 'string' },
          brand: { type: 'string' },
          store: { type: 'string' },
          max_price: { type: 'number', description: 'أقصى ميزانية' },
          currency_code: { type: 'string', description: 'رمز العملة مثل USD أو SAR' },
          sort: { type: 'string', enum: ['relevance', 'popularity', 'price_low', 'price_high'] },
          limit: { type: 'integer', minimum: 1, maximum: 10 }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_product',
      description: 'جلب تفاصيل منتج واحد برقمه، بما فيها السعر والمخزون والمتغيرات.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'integer' } },
        required: ['id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'similar_products',
      description: 'جلب منتجات مشابهة لمنتج معروف.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'integer' }, limit: { type: 'integer', minimum: 1, maximum: 10 } },
        required: ['id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_categories',
      description: 'قائمة تصنيفات المتجر.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_brands',
      description: 'قائمة العلامات التجارية.',
      parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer' } } }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_vendors',
      description: 'قائمة البائعين في المتجر.',
      parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer' } } }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_offers',
      description: 'العروض والصفقات السريعة والمميزة.',
      parameters: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['offers', 'flash', 'featured'] },
          query: { type: 'string' },
          limit: { type: 'integer' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_cart',
      description: 'قراءة سلة العميل الحالية لهذه المحادثة.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'add_to_cart',
      description: 'إضافة منتج إلى السلة. لا تستخدمها إلا بعد موافقة العميل الصريحة. مرّر اللون/المقاس/الخيارات إن ذكرها.',
      parameters: {
        type: 'object',
        properties: {
          product_id: { type: 'integer' },
          quantity: { type: 'integer', minimum: 1 },
          color: { type: 'string' },
          options: { type: 'object', additionalProperties: true },
          buy_now: { type: 'boolean' }
        },
        required: ['product_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_cart_quantity',
      description: 'تعديل كمية عنصر موجود في السلة.',
      parameters: {
        type: 'object',
        properties: { item_id: { type: 'integer' }, quantity: { type: 'integer', minimum: 1 } },
        required: ['item_id', 'quantity']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'remove_from_cart',
      description: 'حذف عنصر من السلة.',
      parameters: {
        type: 'object',
        properties: { item_id: { type: 'integer' } },
        required: ['item_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_checkout_link',
      description: 'التحقق من السلة وتجهيز رابط إتمام الشراء. لا تنفذ الدفع.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_order_status',
      description: 'حالة طلبات العميل. تتطلب هوية موثقة وهي مؤجلة حاليًا.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'integer' }, limit: { type: 'integer' } }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'handoff_to_employee',
      description: 'تحويل المحادثة إلى موظف بشري عندما يطلب العميل ذلك أو يتعذر الحل.',
      parameters: {
        type: 'object',
        properties: { reason: { type: 'string' } },
        required: ['reason']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'start_or_update_order_draft',
      description: 'إنشاء مسودة طلب من المحادثة عندما يتعذر إتمام الطلب من التطبيق. الأسعار والمخزون والإجمالي تُقرأ من المتجر فقط؛ لا ترسل أسعارًا محسوبة من عندك. بعد النجاح اعرض الملخص واسأل العميل تأكيدًا صريحًا.',
      parameters: {
        type: 'object',
        properties: {
          draft_id: { type: 'integer', description: 'معرّف مسودة قائمة لتحديثها' },
          name: { type: 'string' },
          phone: { type: 'string' },
          city: { type: 'string' },
          district: { type: 'string' },
          address: { type: 'string' },
          nearest_landmark: { type: 'string' },
          notes: { type: 'string' },
          items: {
            type: 'array',
            description: 'المنتجات والكميات فقط، دون أسعار',
            items: {
              type: 'object',
              properties: {
                product_id: { type: 'integer' },
                quantity: { type: 'integer' }
              },
              required: ['product_id', 'quantity']
            }
          },
          payment_method: { type: 'string', description: 'الدفع عند الاستلام فقط (cod)' },
          idempotency_key: { type: 'string' }
        },
        required: ['name', 'phone', 'city', 'items']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'confirm_order_draft',
      description: 'تأكيد مسودة الطلب بعد موافقة العميل الصريحة على الملخص المعروض. لا تستدعها قبل عرض الملخص وسماع الموافقة.',
      parameters: {
        type: 'object',
        properties: {
          draft_id: { type: 'integer' },
          customer_confirmed: { type: 'boolean', description: 'true فقط إذا وافق العميل صراحة' }
        },
        required: ['draft_id', 'customer_confirmed']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'record_restock_interest',
      description: 'تسجيل رغبة العميل في منتج نافد أو غير موجود ليتابعه الموظف عند توفره.',
      parameters: {
        type: 'object',
        properties: {
          product_id: { type: 'integer' },
          product_name: { type: 'string' },
          query: { type: 'string' },
          type: { type: 'string', enum: ['out_of_stock', 'not_found'] }
        }
      }
    }
  }
];

const PREVIEW_BLOCKED_TOOLS = new Set([
  'add_to_cart', 'update_cart_quantity', 'remove_from_cart', 'get_checkout_link', 'handoff_to_employee',
  'start_or_update_order_draft', 'confirm_order_draft', 'record_restock_interest'
]);

function parseMeta(meta) {
  if (!meta) return null;
  if (typeof meta !== 'string') return meta;
  try { return JSON.parse(meta); } catch { return null; }
}

function trimLine(value, limit = 160) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function productsFromMessages(messages) {
  for (const message of [...(messages || [])].reverse()) {
    const products = parseMeta(message?.meta)?.products;
    if (Array.isArray(products) && products.length) return products;
  }
  return [];
}

/**
 * ملخص التحويل الذي يقرأه الموظف: ماذا طلب العميل، وما عُرض عليه، ولماذا حُوّلت المحادثة.
 * يُبنى من المحادثة المسجلة فقط، دون أي أرقام محسوبة أو مخترعة.
 */
function buildHandoffSummary({ conversation, reason } = {}) {
  const messages = conversation?.messages || [];
  const lastUser = [...messages].reverse().find((message) => message.role === 'user');
  const asked = trimLine(lastUser?.content || 'لم يوضح العميل طلبه بعد');
  const shown = productsFromMessages(messages)
    .slice(0, 4)
    .map((product) => {
      const name = product.name || product.title || 'منتج';
      const price = product.discounted_price_formatted || product.unit_price_formatted || product.price_label || product.price;
      return price ? `${name} — ${price}` : name;
    });
  const productsLine = shown.length ? shown.join(' | ') : 'لم تُعرض منتجات في هذه المحادثة';
  const reasonLine = trimLine(reason || 'غير محدد', 120);
  return [
    'ملخص التحويل:',
    `• طلب العميل: ${asked}`,
    `• المنتجات/الأسعار المعروضة: ${productsLine}`,
    `• سبب التحويل: ${reasonLine}`
  ].join('\n');
}

function createToolExecutor({ store, messaging, conversationId, readOnly = false, orderDrafts }) {
  return async function execute(name, args = {}) {
    if (readOnly && PREVIEW_BLOCKED_TOOLS.has(name)) {
      return { preview: true, status: 'preview_only', message: 'وضع المعاينة: لم يتم تنفيذ أي تغيير على المتجر أو المحادثة.' };
    }
    switch (name) {
      case 'search_products': {
        const result = await store.searchProducts(args);
        // سؤال بلا نتائج: يُسجَّل مجهولًا (بلا رقم عميل) لتحسين الكتالوج.
        if (!result?.products?.length) {
          orderDrafts?.recordInsight?.('question', { conversationId, query: String(args.query || args.category || '').slice(0, 200) });
        }
        return result;
      }
      case 'get_product':
        return store.getProduct(args.id);
      case 'similar_products':
        return store.similarProducts(args.id, args.limit);
      case 'list_categories':
        return store.listCategories();
      case 'list_brands':
        return store.listBrands(args.query, args.limit);
      case 'list_vendors':
        return store.listVendors(args.query, args.limit);
      case 'list_offers':
        return store.listOffers(args);
      case 'get_cart':
        return store.getCart(conversationId);
      case 'add_to_cart':
        return store.addToCart(conversationId, args);
      case 'update_cart_quantity':
        return store.updateCartQuantity(conversationId, args.item_id, args.quantity);
      case 'remove_from_cart':
        return store.removeCartItem(conversationId, args.item_id);
      case 'get_checkout_link':
        return store.checkoutLink(conversationId);
      case 'get_order_status':
        return {
          status: 'identity_required',
          message: 'حالة الطلبات تتطلب التحقق من هوية العميل. اطلب من العميل تسجيل الدخول أو حوّل المحادثة لموظف.'
        };
      case 'start_or_update_order_draft': {
        if (!orderDrafts) return { error: 'خدمة مسودات الطلبات غير متاحة' };
        return orderDrafts.startOrUpdate({
          conversationId,
          draftId: args.draft_id,
          name: args.name,
          phone: args.phone,
          city: args.city,
          district: args.district,
          address: args.address,
          nearestLandmark: args.nearest_landmark,
          notes: args.notes,
          items: args.items,
          paymentMethod: args.payment_method,
          idempotencyKey: args.idempotency_key
        });
      }
      case 'confirm_order_draft': {
        if (!orderDrafts) return { error: 'خدمة مسودات الطلبات غير متاحة' };
        return orderDrafts.confirm({ draftId: args.draft_id, confirmed: args.customer_confirmed === true, conversationId });
      }
      case 'record_restock_interest': {
        if (!orderDrafts) return { error: 'خدمة مسودات الطلبات غير متاحة' };
        return orderDrafts.recordRestockInterest({
          conversationId,
          productId: args.product_id,
          productName: args.product_name,
          query: args.query,
          type: args.type
        });
      }
      case 'handoff_to_employee': {
        // الملخص يُسجَّل قبل التحويل حتى يقرأه الموظف في بداية المحادثة.
        let summary = null;
        try {
          summary = buildHandoffSummary({ conversation: messaging.getConversation(conversationId), reason: args.reason });
          messaging.addMessage(conversationId, 'system', summary);
        } catch (error) {
          summary = null;
        }
        const conversation = messaging.handoff(conversationId, args.reason);
        orderDrafts?.recordInsight?.('handoff', { conversationId, query: String(args.reason || '').slice(0, 200) });
        return { status: 'handed_off', conversationId: conversation.id, reason: args.reason, summary };
      }
      default:
        return { error: `أداة غير معروفة: ${name}` };
    }
  };
}

module.exports = { TOOL_DEFINITIONS, createToolExecutor, buildHandoffSummary };
