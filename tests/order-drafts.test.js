'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  createOrderDraftsService,
  createMemoryRepository,
  normalizePhone,
  normalizePaymentMethod
} = require('../src/backend/services/order-drafts');
const { createToolExecutor } = require('../src/ai-engine/tools');

const quietLogs = { info() {}, warn() {}, error() {} };
const DEFAULT_PRODUCTS = [
  { id: 1, name: 'عسل سدر', unit_price: 12000, current_stock: 10, currency: 'YER' },
  { id: 2, name: 'شامبو', discounted_price: 5000, unit_price: 6000, current_stock: 4, currency: 'YER' }
];

function buildStore(products) {
  const catalog = new Map(products.map((product) => [Number(product.id), { ...product }]));
  return {
    catalog,
    getProduct: async (id) => {
      const product = catalog.get(Number(id));
      return product ? { product: { ...product } } : null;
    },
    checkoutLink: async () => ({ checkout_url: 'https://alalamia.shop/checkout/guest-1' })
  };
}

function buildService({ products = DEFAULT_PRODUCTS, maxOpen = 3, store } = {}) {
  const activeStore = store || buildStore(products);
  const service = createOrderDraftsService({
    store: activeStore,
    logs: quietLogs,
    config: { orders: { maxOpenDraftsPerPhone: maxOpen } },
    repository: createMemoryRepository()
  });
  return { service, store: activeStore };
}

const baseOrder = {
  conversationId: 11,
  name: 'أحمد',
  phone: '0771234567',
  city: 'صنعاء',
  district: 'السبعين',
  address: 'شارع الزبيري',
  nearestLandmark: 'جوار الصيدلية',
  items: [{ product_id: 1, quantity: 2 }]
};

test('تطبيع أرقام الهاتف اليمنية ورفض غير الصالح', () => {
  assert.strictEqual(normalizePhone('0771234567'), '967771234567');
  assert.strictEqual(normalizePhone('771234567'), '967771234567');
  assert.strictEqual(normalizePhone('+967 77 123 4567'), '967771234567');
  assert.strictEqual(normalizePhone('00967-771234567'), '967771234567');
  assert.strictEqual(normalizePhone('+447911234567'), '447911234567');
  assert.throws(() => normalizePhone(''), /مطلوب/);
  assert.throws(() => normalizePhone('123'), /غير صالح/);
});

test('الإجماليات تُحسب برمجيًا من أسعار المتجر فقط', async () => {
  const { service } = buildService();
  const result = await service.startOrUpdate({
    ...baseOrder,
    items: [{ product_id: 1, quantity: 2, unit_price: 1, price: 1, line_total: 2 }]
  });
  assert.strictEqual(result.created, true);
  assert.strictEqual(result.draft.items[0].unit_price, 12000);
  assert.strictEqual(result.draft.items[0].line_total, 24000);
  assert.strictEqual(result.draft.subtotal, 24000);
  assert.strictEqual(result.draft.total, 24000);
  assert.strictEqual(result.draft.currency, 'YER');
  assert.match(result.summary, /24000/);
  assert.strictEqual(result.checkoutLink, 'https://alalamia.shop/checkout/guest-1');
  assert.strictEqual(result.fallback, 'checkout_link');
});

test('تحقق حتمي من الكمية والمخزون والمنتج', async () => {
  const { service } = buildService({
    products: [
      { id: 1, name: 'عسل سدر', unit_price: 12000, current_stock: 1, currency: 'YER' },
      { id: 3, name: 'منتج بخيارات', unit_price: 3000, variation: [{ id: 9 }], currency: 'YER' }
    ]
  });
  await assert.rejects(
    () => service.startOrUpdate({ ...baseOrder, items: [{ product_id: 1, quantity: 2 }] }),
    (error) => error.details?.reason === 'INSUFFICIENT_STOCK' && error.details.available === 1
  );
  await assert.rejects(() => service.startOrUpdate({ ...baseOrder, items: [{ product_id: 1, quantity: 0 }] }), /الكمية/);
  await assert.rejects(() => service.startOrUpdate({ ...baseOrder, items: [{ product_id: 1, quantity: 1.5 }] }), /الكمية/);
  await assert.rejects(
    () => service.startOrUpdate({ ...baseOrder, items: [{ product_id: 99, quantity: 1 }] }),
    (error) => error.details?.reason === 'PRODUCT_NOT_FOUND'
  );
  await assert.rejects(
    () => service.startOrUpdate({ ...baseOrder, items: [{ product_id: 3, quantity: 1 }] }),
    (error) => error.details?.reason === 'STOCK_UNKNOWN'
  );
});

test('يمنع الدفع الإلكتروني داخل المحادثة ويقبل الدفع عند الاستلام', () => {
  assert.strictEqual(normalizePaymentMethod('cash_on_delivery'), 'cod');
  assert.strictEqual(normalizePaymentMethod(undefined), 'cod');
  assert.throws(() => normalizePaymentMethod('card'), /الدفع الإلكتروني/);
  assert.throws(() => normalizePaymentMethod('wallet'), /الدفع الإلكتروني/);
});

test('منع تكرار المسودة بمفتاح idempotency', async () => {
  const { service } = buildService();
  const first = await service.startOrUpdate({ ...baseOrder, idempotencyKey: 'k-1' });
  const second = await service.startOrUpdate({ ...baseOrder, idempotencyKey: 'k-1' });
  assert.strictEqual(second.duplicate, true);
  assert.strictEqual(second.draft.id, first.draft.id);
  assert.strictEqual(service.list().items.length, 1);
});

test('حد أقصى للمسودات المفتوحة لكل رقم', async () => {
  const { service } = buildService({ maxOpen: 2 });
  await service.startOrUpdate({ ...baseOrder, idempotencyKey: 'a' });
  await service.startOrUpdate({ ...baseOrder, idempotencyKey: 'b' });
  await assert.rejects(
    () => service.startOrUpdate({ ...baseOrder, idempotencyKey: 'c' }),
    (error) => error.details?.reason === 'TOO_MANY_OPEN_DRAFTS' && error.details.max === 2
  );
});

test('لا تأكيد بدون موافقة صريحة بعد عرض الملخص', async () => {
  const { service } = buildService();
  const { draft } = await service.startOrUpdate({ ...baseOrder, idempotencyKey: 'confirm-1' });
  await assert.rejects(
    () => service.confirm({ draftId: draft.id, confirmed: false }),
    (error) => error.details?.reason === 'CONFIRMATION_REQUIRED'
  );
  assert.strictEqual(service.get(draft.id).status, 'draft');
  const confirmed = await service.confirm({ draftId: draft.id, confirmed: true });
  assert.strictEqual(confirmed.draft.status, 'pending_approval');
  assert.ok(confirmed.draft.confirmedAt);
});

test('يعيد الملخص ويطلب تأكيدًا جديدًا إذا تغيّر السعر', async () => {
  const { service, store } = buildService();
  const { draft } = await service.startOrUpdate({ ...baseOrder, idempotencyKey: 'price-1' });
  store.catalog.get(1).unit_price = 13000;
  const result = await service.confirm({ draftId: draft.id, confirmed: true });
  assert.strictEqual(result.requiresReconfirmation, true);
  assert.strictEqual(result.draft.total, 26000);
  assert.strictEqual(result.draft.status, 'draft');
  assert.match(result.summary, /26000/);
});

test('اعتماد الموظف والإلغاء وتحديث إحصاءات البوت', async () => {
  const { service } = buildService();
  const { draft } = await service.startOrUpdate({ ...baseOrder, idempotencyKey: 'flow-1' });
  assert.throws(
    () => service.approve(draft.id, { id: 5 }),
    (error) => error.details?.reason === 'NOT_CONFIRMED'
  );
  await service.confirm({ draftId: draft.id, confirmed: true });
  const approved = service.approve(draft.id, { id: 5 });
  assert.strictEqual(approved.status, 'approved');
  assert.strictEqual(approved.approvedBy, 5);

  const second = await service.startOrUpdate({ ...baseOrder, phone: '0779999999', idempotencyKey: 'flow-2' });
  const cancelled = service.cancel(second.draft.id, { employee: { id: 5 }, reason: 'العميل غير رأيه' });
  assert.strictEqual(cancelled.status, 'cancelled');
  assert.strictEqual(cancelled.cancelReason, 'العميل غير رأيه');

  const insights = service.insights({ days: 7 });
  assert.strictEqual(insights.counts.draftsCreated, 2);
  assert.strictEqual(insights.counts.draftsConfirmed, 1);
  assert.strictEqual(insights.counts.draftsApproved, 1);
  assert.strictEqual(insights.counts.draftsCancelled, 1);
});

test('تسجيل الاهتمام بمنتج نافد أو غير موجود', () => {
  const { service } = buildService();
  service.recordRestockInterest({ conversationId: 4, productId: 1, productName: 'عسل سدر', type: 'out_of_stock' });
  service.recordRestockInterest({ conversationId: 4, query: 'عسل جبلي', type: 'not_found' });
  const insights = service.insights({ days: 7 });
  assert.strictEqual(insights.counts.outOfStock, 1);
  assert.strictEqual(insights.counts.notFound, 1);
  assert.strictEqual(insights.topOutOfStock[0].value, 'عسل سدر');
  assert.strictEqual(insights.topMissing[0].value, 'عسل جبلي');
});

test('رابط الشراء كبديل عند تعذر تجهيزه', async () => {
  const store = buildStore([{ id: 1, name: 'عسل سدر', unit_price: 12000, current_stock: 10, currency: 'YER' }]);
  store.checkoutLink = async () => { throw new Error('bridge down'); };
  const { service } = buildService({ store });
  const result = await service.startOrUpdate({ ...baseOrder, idempotencyKey: 'link-1' });
  assert.strictEqual(result.checkoutLink, null);
  assert.strictEqual(result.fallback, 'chat_order');
});

test('أدوات المساعد تنشئ المسودة وتؤكدها دون أسعار من النموذج', async () => {
  const { service } = buildService();
  const executor = createToolExecutor({
    store: buildStore([{ id: 1, name: 'عسل سدر', unit_price: 12000, current_stock: 10, currency: 'YER' }]),
    messaging: {
      getConversation: () => ({ id: 11, messages: [] }),
      addMessage: () => ({}),
      handoff: () => ({ id: 11 })
    },
    conversationId: 11,
    orderDrafts: service
  });

  const created = await executor('start_or_update_order_draft', {
    name: 'أحمد',
    phone: '0771234567',
    city: 'صنعاء',
    items: [{ product_id: 1, quantity: 3, unit_price: 5 }],
    payment_method: 'cod'
  });
  assert.strictEqual(created.draft.total, 36000);

  const confirmed = await executor('confirm_order_draft', { draft_id: created.draft.id, customer_confirmed: true });
  assert.strictEqual(confirmed.draft.status, 'pending_approval');

  const restock = await executor('record_restock_interest', { product_name: 'عسل جبلي', type: 'out_of_stock' });
  assert.deepStrictEqual(restock, { status: 'recorded', type: 'out_of_stock' });
  assert.strictEqual(service.insights({ days: 1 }).counts.outOfStock, 1);
});

test('تحديث مسودة قائمة يعيد حساب الإجمالي ويمنع التعديل بعد التأكيد', async () => {
  const { service } = buildService();
  const { draft } = await service.startOrUpdate({ ...baseOrder, idempotencyKey: 'edit-1' });
  const updated = await service.startOrUpdate({
    ...baseOrder,
    draftId: draft.id,
    items: [{ product_id: 1, quantity: 1 }]
  });
  assert.strictEqual(updated.updated, true);
  assert.strictEqual(updated.draft.id, draft.id);
  assert.strictEqual(updated.draft.total, 12000);
  assert.strictEqual(service.list().items.length, 1);

  await service.confirm({ draftId: draft.id, confirmed: true });
  await assert.rejects(
    () => service.startOrUpdate({ ...baseOrder, draftId: draft.id, items: [{ product_id: 1, quantity: 1 }] }),
    (error) => error.details?.reason === 'DRAFT_NOT_EDITABLE'
  );
});

test('وضع المعاينة يمنع إنشاء المسودات', async () => {
  const { service } = buildService();
  const executor = createToolExecutor({
    store: buildStore([{ id: 1, name: 'عسل سدر', unit_price: 12000, current_stock: 10, currency: 'YER' }]),
    messaging: { getConversation: () => ({ id: 11, messages: [] }), addMessage: () => ({}) },
    conversationId: 11,
    readOnly: true,
    orderDrafts: service
  });
  const result = await executor('start_or_update_order_draft', {
    name: 'أحمد', phone: '0771234567', city: 'صنعاء', items: [{ product_id: 1, quantity: 1 }]
  });
  assert.strictEqual(result.status, 'preview_only');
  assert.strictEqual(service.list().items.length, 0);
});
