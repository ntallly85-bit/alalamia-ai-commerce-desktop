'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createOrderDraftsService,
  createMemoryRepository,
  PAYMENT_TRANSITIONS
} = require('../src/backend/services/order-drafts');

const quietLogs = { info() {}, warn() {}, error() {} };
const PRODUCTS = [
  { id: 1, name: 'عسل سدر', unit_price: 12000, current_stock: 10, currency: 'YER' }
];

function buildService() {
  const catalog = new Map(PRODUCTS.map((p) => [p.id, { ...p }]));
  const store = {
    getProduct: async (id) => (catalog.has(Number(id)) ? { product: { ...catalog.get(Number(id)) } } : null),
    checkoutLink: async () => ({ checkout_url: 'https://alalamia.shop/checkout/guest-1' })
  };
  return createOrderDraftsService({
    store,
    logs: quietLogs,
    config: { orders: { maxOpenDraftsPerPhone: 10 } },
    repository: createMemoryRepository()
  });
}

async function approvedDraft(service, paymentMethod) {
  const { draft } = await service.startOrUpdate({
    conversationId: 21,
    name: 'ليان',
    phone: '0771234567',
    city: 'صنعاء',
    items: [{ product_id: 1, quantity: 1 }],
    paymentMethod,
    idempotencyKey: `flow-${paymentMethod}-${Date.now()}`
  });
  await service.confirm({ draftId: draft.id, confirmed: true });
  return service.approve(draft.id, { id: 9 });
}

test('COD approval stays approved (terminal operational state)', async () => {
  const service = buildService();
  const draft = await approvedDraft(service, 'cod');
  assert.equal(draft.status, 'approved');
  assert.equal(draft.paymentState, 'cod_pending');
  assert.equal(draft.flowState, 'approved');
});

test('electronic payment inside chat stays rejected (COD only, by design)', async () => {
  const service = buildService();
  await assert.rejects(
    () => service.startOrUpdate({
      conversationId: 21, name: 'ليان', phone: '0771234567', city: 'صنعاء',
      items: [{ product_id: 1, quantity: 1 }], paymentMethod: 'card',
      idempotencyKey: `flow-card-${Date.now()}`
    }),
    /الدفع الإلكتروني/
  );
});

test('payment transitions are guarded and terminal states cannot move', async () => {
  const service = buildService();
  const draft = await approvedDraft(service, 'cod');
  // COD approved may only move to awaiting_payment (e.g. customer switches
  // to a prepaid link); jumping straight to paid/failed is rejected.
  assert.throws(() => service.markPaid(draft.id, {}), /لا يمكن نقل الطلب/);
  assert.throws(() => service.markFailed(draft.id, {}), /لا يمكن نقل الطلب/);
  const awaiting = service.markAwaitingPayment(draft.id, {});
  assert.equal(awaiting.status, 'awaiting_payment');
});

test('awaiting_payment lifecycle works when a draft carries that state (checkout-link path)', async () => {
  const service = buildService();
  // Seed an awaiting_payment draft directly in the repository (represents an
  // order created via the store checkout link, outside the chat COD guard).
  const seeded = service.repository.insert({
    conversationId: 21, customerName: 'ليان', phone: '967771234567', city: 'صنعاء',
    district: '', address: '', nearestLandmark: '', notes: '',
    items: [{ product_id: 1, name: 'عسل سدر', quantity: 1, unit_price: 12000, line_total: 12000, currency: 'YER' }],
    subtotal: 12000, total: 12000, currency: 'YER', paymentMethod: 'card',
    status: 'awaiting_payment', checkoutLink: 'https://alalamia.shop/checkout/guest-1',
    idempotencyKey: `seeded-${Date.now()}`,
    summaryShownAt: '2026-12-31T00:00:00.000Z', confirmedAt: '2026-12-31T00:00:00.000Z',
    createdAt: '2026-12-31T00:00:00.000Z', updatedAt: '2026-12-31T00:00:00.000Z'
  });
  const paid = service.markPaid(seeded.id, { employee: { id: 9 }, source: 'manual_confirmation' });
  assert.equal(paid.status, 'paid');
  assert.equal(paid.paymentState, 'paid');
  assert.throws(() => service.markFailed(paid.id, {}), /لا يمكن نقل الطلب/);
});

test('awaiting_payment -> failed -> awaiting_payment (retry) is allowed', async () => {
  const service = buildService();
  const seeded = service.repository.insert({
    conversationId: 21, customerName: 'ليان', phone: '967771234567', city: 'صنعاء',
    district: '', address: '', nearestLandmark: '', notes: '',
    items: [{ product_id: 1, name: 'عسل سدر', quantity: 1, unit_price: 12000, line_total: 12000, currency: 'YER' }],
    subtotal: 12000, total: 12000, currency: 'YER', paymentMethod: 'card',
    status: 'awaiting_payment', checkoutLink: 'https://alalamia.shop/checkout/guest-1',
    idempotencyKey: `seeded-retry-${Date.now()}`,
    summaryShownAt: '2026-12-31T00:00:00.000Z', confirmedAt: '2026-12-31T00:00:00.000Z',
    createdAt: '2026-12-31T00:00:00.000Z', updatedAt: '2026-12-31T00:00:00.000Z'
  });
  const failed = service.markFailed(seeded.id, { reason: 'card_declined' });
  assert.equal(failed.status, 'failed');
  const retry = service.markAwaitingPayment(failed.id, {});
  assert.equal(retry.status, 'awaiting_payment');
});

test('invalid transitions are rejected from draft and cancelled states', async () => {
  const service = buildService();
  const { draft } = await service.startOrUpdate({
    conversationId: 22,
    name: 'سامي',
    phone: '0771234567',
    city: 'تعز',
    items: [{ product_id: 1, quantity: 1 }],
    paymentMethod: 'cod',
    idempotencyKey: `flow-draft-${Date.now()}`
  });
  assert.throws(() => service.markPaid(draft.id, {}), /لا يمكن نقل الطلب/);
  const cancelled = service.cancel(draft.id, { reason: 'customer_changed_mind' });
  assert.equal(cancelled.status, 'cancelled');
  assert.throws(() => service.markAwaitingPayment(cancelled.id, {}), /لا يمكن نقل الطلب/);
  assert.deepEqual(PAYMENT_TRANSITIONS.cancelled, []);
});

test('getFlow returns the full conversation->order timeline without live payment', async () => {
  const service = buildService();
  const seeded = service.repository.insert({
    conversationId: 21, customerName: 'ليان', phone: '967771234567', city: 'صنعاء',
    district: '', address: '', nearestLandmark: '', notes: '',
    items: [{ product_id: 1, name: 'عسل سدر', quantity: 1, unit_price: 12000, line_total: 12000, currency: 'YER' }],
    subtotal: 12000, total: 12000, currency: 'YER', paymentMethod: 'card',
    status: 'awaiting_payment', checkoutLink: 'https://alalamia.shop/checkout/guest-1',
    idempotencyKey: `seeded-flow-${Date.now()}`,
    summaryShownAt: '2026-12-31T00:00:00.000Z', confirmedAt: '2026-12-31T00:00:00.000Z',
    createdAt: '2026-12-31T00:00:00.000Z', updatedAt: '2026-12-31T00:00:00.000Z'
  });
  service.recordInsight('draft_created', { conversationId: 21, draftId: seeded.id, meta: { total: 12000 } });
  service.markPaid(seeded.id, { source: 'manual_confirmation' });

  const flow = service.getFlow(seeded.id);
  assert.equal(flow.flowState, 'paid');
  assert.equal(flow.paymentState, 'paid');
  assert.equal(flow.paymentMethod, 'card');
  assert.equal(flow.total, 12000);
  assert.ok(flow.checkoutLink.includes('alalamia.shop'));
  const types = flow.timeline.map((event) => event.type);
  assert.ok(types.includes('draft_created'), types.join(','));
  assert.ok(types.includes('payment_paid'), types.join(','));
  const times = flow.timeline.map((event) => event.at);
  assert.deepEqual(times, [...times].sort());
});
