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
      name: 'recommend_products',
      description: 'اقتراح منتج واحد مناسب (ملحق أو ضمان أو بديل) بلطف مع السعر عند نية الشراء فقط. لا تستخدمها إذا كان العميل غاضبًا أو السلة تتجاوز 200,000.',
      parameters: {
        type: 'object',
        properties: {
          product_id: { type: 'integer', minimum: 1 },
          context_reason: { type: 'string', enum: ['accessory', 'warranty', 'alternative'] }
        },
        required: ['product_id', 'context_reason']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'start_or_update_order_draft',
      description: 'إنشاء أو تحديث مسودة طلب للعميل مع تحقق برمجي حي من الأسعار والمخزون. ممنوع حساب الأسعار يدويًا.',
      parameters: {
        type: 'object',
        properties: {
          customer_name: { type: 'string' },
          customer_phone: { type: 'string' },
          city: { type: 'string' },
          district: { type: 'string' },
          address: { type: 'string' },
          landmark: { type: 'string' },
          notes: { type: 'string' },
          payment_method: { type: 'string', enum: ['cod', 'bank_transfer', 'local_wallet'] },
          idempotency_key: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                product_id: { type: 'integer', minimum: 1 },
                quantity: { type: 'integer', minimum: 1, maximum: 100 }
              },
              required: ['product_id', 'quantity']
            }
          }
        },
        required: ['customer_phone', 'items']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'confirm_order_draft',
      description: 'تأكيد مسودة طلب بعد عرض الملخص وموافقة العميل الصريحة فقط.',
      parameters: {
        type: 'object',
        properties: {
          draft_id: { type: 'integer', minimum: 1 },
          confirmed: { type: 'boolean' }
        },
        required: ['draft_id', 'confirmed']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'record_restock_interest',
      description: 'تسجيل اهتمام العميل بإشعار توفر منتج نافد المخزون.',
      parameters: {
        type: 'object',
        properties: {
          product_id: { type: 'integer', minimum: 1 },
          query: { type: 'string' }
        }
      }
    }
  }
];

const PREVIEW_BLOCKED_TOOLS = new Set([
  'add_to_cart', 'update_cart_quantity', 'remove_from_cart', 'get_checkout_link', 'handoff_to_employee',
  'start_or_update_order_draft', 'confirm_order_draft'
]);

function createToolExecutor({ store, messaging, conversationId, readOnly = false, customerMemory = null, customerPhone = null, orderDrafts = null }) {
  return async function execute(name, args = {}) {
    if (readOnly && PREVIEW_BLOCKED_TOOLS.has(name)) {
      return { preview: true, status: 'preview_only', message: 'وضع المعاينة: لم يتم تنفيذ أي تغيير على المتجر أو المحادثة.' };
    }
    switch (name) {
      case 'search_products':
        return store.searchProducts(args);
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
      case 'recommend_products': {
        if (customerMemory) {
          const check = customerMemory.evaluateRecommendationPolicy({
            conversationId,
            phone: customerPhone,
            productId: args.product_id,
            cartTotal: 0,
            hasPurchaseIntent: true,
            isAngryOrComplaining: false
          });
          if (!check.allowed) {
            return { recommended: false, reason: check.reason };
          }
        }
        const similar = await store.similarProducts(args.product_id, 3);
        const items = similar?.products || similar?.items || [];
        const pick = items[0] || null;
        if (!pick) return { recommended: false, reason: 'no_similar_product' };
        if (!readOnly && customerMemory) {
          customerMemory.recordRecommendation({
            conversationId,
            phone: customerPhone,
            productId: pick.id ?? args.product_id,
            contextReason: args.context_reason || 'accessory',
            cartTotal: 0,
            status: 'suggested'
          });
        }
        return { recommended: true, reason: args.context_reason || 'accessory', product: pick };
      }
      case 'get_order_status':
        return {
          status: 'identity_required',
          message: 'حالة الطلبات تتطلب التحقق من هوية العميل. اطلب من العميل تسجيل الدخول أو حوّل المحادثة لموظف.'
        };
      case 'handoff_to_employee': {
        // ملخص تحويل من 3 أسطر: طلب العميل، المنتجات/الأسعار المعروضة، وسبب التحويل
        const conv = messaging.getConversation?.(conversationId);
        const msgs = Array.isArray(conv?.messages) ? conv.messages : [];
        const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content || 'غير محدد';
        const shownProducts = [];
        for (const m of msgs) {
          if (Array.isArray(m.meta?.products)) {
            for (const p of m.meta.products) {
              const label = `${p.name || 'منتج'}${p.price != null ? ` (${p.price})` : ''}`;
              if (!shownProducts.includes(label)) shownProducts.push(label);
            }
          }
        }
        const summary = [
          `طلب العميل: ${String(lastUser).replace(/\s+/g, ' ').slice(0, 140)}`,
          `المنتجات/الأسعار المعروضة: ${shownProducts.length ? shownProducts.slice(0, 4).join('، ') : 'لا توجد'}`,
          `سبب التحويل: ${String(args.reason || 'طلب عميل').replace(/\s+/g, ' ').slice(0, 140)}`
        ].join('\n');
        const conversation = messaging.handoff(conversationId, summary);
        return { status: 'handed_off', conversationId: conversation.id, reason: args.reason, summary };
      }
      case 'start_or_update_order_draft': {
        if (!orderDrafts) return { error: 'خدمة مسودات الطلبات غير مهيأة' };
        return orderDrafts.startOrUpdateDraft({
          conversationId,
          customerName: args.customer_name,
          customerPhone: args.customer_phone || customerPhone,
          city: args.city,
          district: args.district,
          address: args.address,
          landmark: args.landmark,
          notes: args.notes,
          paymentMethod: args.payment_method || 'cod',
          idempotencyKey: args.idempotency_key,
          items: args.items
        });
      }
      case 'confirm_order_draft': {
        if (!orderDrafts) return { error: 'خدمة مسودات الطلبات غير مهيأة' };
        return orderDrafts.confirmDraft({ draftId: args.draft_id, confirmed: args.confirmed === true });
      }
      case 'record_restock_interest': {
        if (!orderDrafts) return { error: 'خدمة إحصاءات البوت غير مهيأة' };
        const event = orderDrafts.recordInsight({
          eventType: 'restock_interest',
          conversationId,
          phone: customerPhone,
          productId: args.product_id || null,
          query: args.query || null
        });
        return { status: 'recorded', eventId: event?.id || null };
      }
      default:
        return { error: `أداة غير معروفة: ${name}` };
    }
  };
}

module.exports = { TOOL_DEFINITIONS, createToolExecutor };
