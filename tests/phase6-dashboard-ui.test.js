'use strict';
/** Phase 6: dashboard UI completion contracts (static) + Jeeb review queue behavior. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createOrderDraftsService, createMemoryRepository } = require('../src/backend/services/order-drafts');

const root = path.join(__dirname, '..');
const appJs = fs.readFileSync(path.join(root, 'src/dashboard/app.js'), 'utf8');
const serverJs = fs.readFileSync(path.join(root, 'src/backend/server.js'), 'utf8');

test('phase6: Customer 360 UI is wired to the read-only 360 endpoint', () => {
  assert.match(appJs, /data-customer-360/);
  assert.match(appJs, /\/api\/customers\/\$\{btn\.dataset\.customer360\}\/360/);
  assert.match(appJs, /function customer360Html/);
});

test('phase6: Jeeb review queue UI + payment buttons present', () => {
  assert.match(appJs, /payment-review\?limit=100/);
  assert.match(appJs, /JEEB_REVIEW_REASON_LABEL/);
  assert.match(appJs, /data-pay-paid/);
  assert.match(appJs, /'payment\/paid'/);
  assert.match(serverJs, /order-drafts\\\/payment-review/);
});

test('phase6: reports page shows monthly/low-stock/cost/profit sections', () => {
  for (const route of ['/api/reports/monthly?', '/api/inventory/low-stock?', '/api/inventory/cost-coverage', '/api/finance/profit-summary?']) {
    assert.ok(appJs.includes(route), `missing ${route}`);
  }
});

test('phase6: marketing automation tab creates dry-run drafts only', () => {
  assert.match(appJs, /automation: 'الأتمتة \(مسودات\)'/);
  assert.match(appJs, /mauto-abandoned/);
  assert.match(appJs, /mauto-winback/);
  assert.match(serverJs, /marketing\\\/automation\\\/abandoned-cart/);
  assert.match(serverJs, /marketing\\\/automation\\\/win-back/);
});

test('phase6: paymentReviewQueue lists needs-review events without changing draft state', async () => {
  const repo = createMemoryRepository();
  const store = {
    getProduct: async (id) => (Number(id) === 1 ? { product: { id: 1, name: 'منتج', unit_price: 100, current_stock: 10, currency: 'YER' } } : null),
    checkoutLink: async () => ({ checkout_url: 'https://alalamia.shop/checkout/guest-1' })
  };
  const svc = createOrderDraftsService({ repository: repo, store, logs: { info() {}, warn() {}, error() {} }, now: () => new Date('2027-01-01T00:00:00.000Z') });
  const created = await svc.startOrUpdate({ conversationId: 1, name: 'عميل', phone: '0771234567', city: 'صنعاء', items: [{ product_id: 1, quantity: 1 }] });
  const draft = created.draft;
  await svc.recordInsight('payment_needs_review', { conversationId: 1, draftId: draft.id, meta: { amount: 100, phoneLast9: '777123456', reason: 'ambiguous_amount_match', candidateDraftIds: [draft.id] } });
  const before = (await repo.getById(draft.id)).status;
  const q = svc.paymentReviewQueue({ limit: 10 });
  assert.equal(q.total, 1);
  assert.equal(q.items[0].reason, 'ambiguous_amount_match');
  assert.equal(q.items[0].draft?.id, draft.id);
  assert.equal((await repo.getById(draft.id)).status, before);
});
