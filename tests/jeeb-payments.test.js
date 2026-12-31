'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createOrderDraftsService,
  createMemoryRepository
} = require('../src/backend/services/order-drafts');
const {
  createJeebPaymentsService,
  extractAmount,
  extractPhone,
  isJeebNotification,
  paymentInstructionText
} = require('../src/backend/services/jeeb-payments');

const quietLogs = { info() {}, warn() {}, error() {} };
const PRODUCTS = [
  { id: 1, name: 'عسل سدر', unit_price: 12000, current_stock: 10, currency: 'YER' }
];

function buildOrderDrafts() {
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

async function awaitingDraft(service, { phone = '0771234567', suffix = '' } = {}) {
  const { draft } = await service.startOrUpdate({
    conversationId: 21,
    name: 'ليان',
    phone,
    city: 'صنعاء',
    items: [{ product_id: 1, quantity: 1 }],
    paymentMethod: 'cod',
    idempotencyKey: `jeeb-${phone}-${suffix}-${Date.now()}`
  });
  await service.confirm({ draftId: draft.id, confirmed: true });
  const approved = await service.approve(draft.id, { id: 9 });
  // Non-COD approval path lands in awaiting_payment; force via checkout path:
  // transitionPayment allows approved -> awaiting_payment for any method.
  return service.markAwaitingPayment(approved.id, { source: 'test' });
}

function buildJeeb(orderDrafts, extra = {}) {
  return createJeebPaymentsService({
    orderDrafts,
    logs: quietLogs,
    events: { emit() {} },
    jeebPoint: 'نقطة جيب الرئيسية',
    allowLiveNotify: false,
    ...extra
  });
}

test('extractAmount parses Arabic and Latin amounts', () => {
  assert.equal(extractAmount('تم استلام مبلغ 12,000 ريال عبر جيب'), 12000);
  assert.equal(extractAmount('Received YER 12000.00'), 12000);
  assert.equal(extractAmount('لا يوجد مبلغ هنا'), null);
});

test('extractPhone finds Yemeni numbers in notification text', () => {
  assert.equal(extractPhone('دفع من 0771234567 بمبلغ 12000'), '0771234567');
  assert.equal(extractPhone('بدون رقم'), null);
});

test('isJeebNotification matches package and Arabic app name', () => {
  assert.equal(isJeebNotification({ packageName: 'com.jeeb.wallet' }), true);
  assert.equal(isJeebNotification({ appName: 'محفظة جيب' }), true);
  assert.equal(isJeebNotification({ packageName: 'com.whatsapp' }), false);
});

test('unique amount match transitions awaiting_payment -> paid (dry-run notify)', async () => {
  const orderDrafts = buildOrderDrafts();
  const draft = await awaitingDraft(orderDrafts);
  assert.equal(draft.status, 'awaiting_payment');
  const jeeb = buildJeeb(orderDrafts);

  const result = await jeeb.handleNotification({
    packageName: 'com.jeeb.wallet',
    appName: 'Jeeb',
    title: 'وصول دفعة',
    text: 'تم استلام 12,000 ريال من 0771234567'
  });

  assert.equal(result.outcome, 'paid');
  assert.equal(result.draftId, draft.id);
  assert.equal(result.notification.dryRun, true);
  assert.equal(result.notification.whatsapp.mode, 'dry_run');
  assert.equal(orderDrafts.get(draft.id).status, 'paid');
  const flow = orderDrafts.getFlow(draft.id);
  assert.ok(flow.timeline.some((event) => event.type === 'payment_paid'));
});

test('ambiguous amount (two awaiting drafts) needs review, no state change', async () => {
  const orderDrafts = buildOrderDrafts();
  const first = await awaitingDraft(orderDrafts, { phone: '0771111111', suffix: 'a' });
  const second = await awaitingDraft(orderDrafts, { phone: '0772222222', suffix: 'b' });
  const jeeb = buildJeeb(orderDrafts);

  const result = await jeeb.handleNotification({
    packageName: 'com.jeeb.wallet',
    title: 'وصول دفعة',
    text: 'تم استلام 12,000 ريال'
  });

  assert.equal(result.outcome, 'payment_needs_review');
  assert.equal(orderDrafts.get(first.id).status, 'awaiting_payment');
  assert.equal(orderDrafts.get(second.id).status, 'awaiting_payment');
});

test('no matching awaiting draft needs review without throwing', async () => {
  const orderDrafts = buildOrderDrafts();
  const jeeb = buildJeeb(orderDrafts);
  const result = await jeeb.handleNotification({
    packageName: 'com.jeeb.wallet',
    title: 'وصول دفعة',
    text: 'تم استلام 5,000 ريال'
  });
  assert.equal(result.outcome, 'payment_needs_review');
  assert.equal(result.draftId, null);
});

test('non-Jeeb notifications are ignored', async () => {
  const orderDrafts = buildOrderDrafts();
  const jeeb = buildJeeb(orderDrafts);
  const result = await jeeb.handleNotification({
    packageName: 'com.whatsapp',
    title: 'رسالة',
    text: 'تم استلام 12,000 ريال'
  });
  assert.equal(result.outcome, 'ignored_not_jeeb');
});

test('paymentInstructionText includes the configured Jeeb point and amount', () => {
  const text = paymentInstructionText({ point: 'نقطة جيب الرئيسية', total: 12000, currency: 'YER' });
  assert.match(text, /جيب/);
  assert.match(text, /نقطة جيب الرئيسية/);
  assert.match(text, /12000/);
});
