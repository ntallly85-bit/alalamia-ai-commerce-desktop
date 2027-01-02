'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start } = require('../src/backend');

function audienceRow() {
  return {
    customer_key: 'user:7',
    customer_id: 7,
    contact_id: null,
    external_type: 'user',
    external_id: 7,
    name: 'عميل مؤهل',
    phone: '+967700000007',
    is_guest: false,
    source: 'store_user',
    orders_count: 3,
    total_spent: 350,
    channels: { sms: true, whatsapp: true, firebase: true },
    exclusions: {},
    opt_out: { status: 'opted_in', source: 'store', changed_at: '2026-12-01T00:00:00Z' },
    source_record_id: '7',
    source_reference: 'users/7',
    data_status: 'verified',
    provenance: { source_system: 'Laravel', data_status: 'verified' }
  };
}

test('HTTP marketing AI: routes, permissions, plan approval and cancellation', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketing-ai-http-'));
  process.env.ALALAMIA_HOST = '127.0.0.1';
  process.env.ALALAMIA_ADMIN_PASSWORD = 'MarketingAiHttp1!';
  const app = await start({ dataDir: dir, port: 0, backgroundEnabled: false });
  t.after(() => { app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  const base = `http://127.0.0.1:${app.address.port}`;
  const { services } = app;
  const product = {
    id: 55,
    name: 'عطر العالمية',
    unit_price: 1000,
    discounted_price: 800,
    discounted_price_formatted: 'YER 800',
    currency: 'YER',
    current_stock: 12,
    status: 'active'
  };

  services.store.searchProducts = async ({ query }) => ({
    products: String(query || '').includes('عطر') ? [product] : [],
    total: String(query || '').includes('عطر') ? 1 : 0,
    source: 'mock:Laravel products'
  });
  services.store.getProduct = async (id) => {
    if (Number(id) !== 55) throw new Error('product_not_found');
    return product;
  };
  services.store.audienceQuery = async () => ({
    recipients: [audienceRow()],
    summary: { total: 1, registered: 1, guests: 0, per_channel: { sms: 1 } },
    source: 'mock:Laravel audience'
  });
  services.store.salesSummary = async () => ({
    daily: [{ date: '2026-12-13', orders: 20, revenue: 5000 }],
    totals: { orders: 20, revenue: 5000 },
    currency: 'YER',
    source: 'mock:Laravel orders'
  });
  services.store.lowStock = async () => ({ products: [product], total: 1, source: 'mock:Laravel inventory' });

  services.channels.createChannel({ name: 'SMS', type: 'sms', status: 'active', config: { waitSeconds: 1 } });
  const ts = new Date().toISOString();
  services.db.run(
    `INSERT INTO android_devices (device_uuid, device_name, status, approval_status, registered_at, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?)`,
    ['marketing-ai-http-device', 'هاتف التسويق', 'active', 'approved', ts, ts, ts]
  );

  async function api(route, method = 'GET', body, token) {
    const response = await fetch(base + route, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  }

  const admin = (await api('/api/auth/login', 'POST', { username: 'admin', password: 'MarketingAiHttp1!' })).body.data.token;
  services.admin.createEmployee({ name: 'مشرف', username: 'mai-supervisor', password: 'SupervisorPass1!', role: 'supervisor' });
  services.admin.createEmployee({ name: 'دعم', username: 'mai-support', password: 'SupportPass1!', role: 'support' });
  const supervisor = (await api('/api/auth/login', 'POST', { username: 'mai-supervisor', password: 'SupervisorPass1!' })).body.data.token;
  const support = (await api('/api/auth/login', 'POST', { username: 'mai-support', password: 'SupportPass1!' })).body.data.token;

  assert.equal((await api('/api/marketing-ai/engine/capabilities')).status, 401);
  assert.equal((await api('/api/marketing-ai/engine/capabilities', 'GET', undefined, support)).status, 403);
  const capabilities = await api('/api/marketing-ai/engine/capabilities', 'GET', undefined, supervisor);
  assert.equal(capabilities.status, 200);
  assert.equal(capabilities.body.data.limits.sendAttempted, false);

  assert.equal((await api('/api/marketing-ai/engine/plans', 'POST', { text: 'جهز حملة تسويق SMS للعملاء المسجلين لزيادة المبيعات على منتج عطر' }, supervisor)).status, 403);
  const created = await api('/api/marketing-ai/engine/plans', 'POST', {
    text: 'جهز حملة تسويق SMS للعملاء المسجلين لزيادة المبيعات على منتج عطر',
    sessionId: 'http-admin'
  }, admin);
  assert.equal(created.status, 200);
  const plan = created.body.data.plan;
  assert.equal(created.body.data.sendAttempted, false);
  assert.equal(plan.channel.code, 'sms');
  assert.equal(plan.product.product.price, 800);
  assert.equal(plan.state, 'ready_for_review');

  const submitted = await api(`/api/marketing-ai/engine/plans/${plan.id}/submit`, 'POST', {}, admin);
  assert.equal(submitted.status, 200);
  assert.equal(submitted.body.data.state, 'awaiting_approval');

  const approvedPlan = await api(`/api/marketing-ai/engine/plans/${plan.id}/approve`, 'POST', {}, admin);
  assert.equal(approvedPlan.status, 200);
  const approvedContent = await api(`/api/marketing-ai/engine/plans/${plan.id}/approve-content`, 'POST', {}, admin);
  assert.equal(approvedContent.status, 200);
  assert.equal(approvedContent.body.data.state, 'approved');
  assert.ok(approvedContent.body.data.approvalFingerprint);

  const confirmation = await api(`/api/marketing-ai/engine/plans/${plan.id}/confirmation`, 'GET', undefined, admin);
  assert.equal(confirmation.status, 200);
  assert.equal(confirmation.body.data.aiApproved, false);
  assert.equal((await api(`/api/marketing-ai/engine/plans/${plan.id}/confirm-live`, 'POST', { confirmLive: true }, admin)).status, 400);

  const cancelled = await api(`/api/marketing-ai/engine/plans/${plan.id}/cancel`, 'POST', {}, admin);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.data.state, 'cancelled');
  const cloned = await api(`/api/marketing-ai/engine/plans/${plan.id}/clone`, 'POST', {}, admin);
  assert.equal(cloned.status, 200);
  assert.equal(cloned.body.data.state, 'ready_for_review');
  assert.notEqual(cloned.body.data.id, plan.id);

  const clonedId = cloned.body.data.id;
  assert.equal((await api(`/api/marketing-ai/engine/plans/${clonedId}/submit`, 'POST', {}, admin)).status, 200);
  assert.equal((await api(`/api/marketing-ai/engine/plans/${clonedId}/approve`, 'POST', {}, admin)).status, 200);
  assert.equal((await api(`/api/marketing-ai/engine/plans/${clonedId}/approve-content`, 'POST', {}, admin)).status, 200);
  const executed = await api(`/api/marketing-ai/engine/plans/${clonedId}/execute`, 'POST', {}, admin);
  assert.equal(executed.status, 200);
  assert.equal(executed.body.data.result.mode, 'dry_run');
  assert.equal(executed.body.data.result.sendAttempted, false);
  assert.ok(executed.body.data.result.taskId);
  const synced = await api(`/api/marketing-ai/engine/plans/${clonedId}/sync`, 'POST', {}, admin);
  assert.equal(synced.status, 200);
  assert.ok(['executing', 'completed'].includes(synced.body.data.state));

  const decisions = await api(`/api/marketing-ai/engine/plans/${plan.id}/decisions`, 'GET', undefined, admin);
  assert.ok(decisions.body.data.items.some((item) => item.action === 'plan.cancelled'));
  const list = await api('/api/marketing-ai/engine/plans', 'GET', undefined, admin);
  assert.ok(list.body.data.items.some((item) => item.id === plan.id));

  const intelligence = await api('/api/marketing-ai/intelligence?days=7&productQuery=عطر', 'GET', undefined, admin);
  assert.equal(intelligence.status, 200);
  assert.equal(intelligence.body.data.sales.summary.orders, 20);
  assert.equal(intelligence.body.data.products.items[0].id, 55);
  assert.equal((await api('/api/marketing-ai/performance?days=7', 'GET', undefined, admin)).status, 200);
  assert.equal((await api('/api/marketing-ai/optimizer/recommend', 'POST', { planId: plan.id }, admin)).status, 200);
});
