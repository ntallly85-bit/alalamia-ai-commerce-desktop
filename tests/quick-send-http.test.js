'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start } = require('../src/backend');
const { notFound } = require('../src/shared/errors');

// Mock-only: no real WhatsApp, FCM, SMS or Laravel traffic. The bridge store is replaced
// with in-memory rows shaped like crm.audience.query / products.get responses.
function laravelRow({ key = 'user:7', customerId = 7, name = 'عميل سبعة', phone = '+967700000007', optOut = 'unknown' } = {}) {
  return {
    customer_key: key, customer_id: customerId, contact_id: null, external_type: 'user', external_id: customerId, name, phone, is_guest: false,
    source: 'store_user', orders_count: 2, total_spent: 200, last_order_at: '2026-12-01T10:00:00Z', first_order_at: '2026-01-01T10:00:00Z',
    avg_order_value: 100, product_ids: [55], product_names: ['ساعة ذكية'], category_ids: [3], abandoned_cart_count: 0,
    last_activity_at: '2026-12-01T10:00:00Z', registered_at: '2025-01-01T10:00:00Z', channels: { firebase: true, whatsapp: true, sms: true }, exclusions: {},
    opt_out: { status: optOut, source: null, changed_at: null }, source_record_id: String(1000 + (customerId || 0)), source_reference: `users/${customerId}`, data_status: 'verified', provenance: { source_system: 'Laravel', data_status: 'verified' }
  };
}

test('HTTP quick send: real-time resolution, explicit approval, idempotency, no campaign/audience persisted', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-http-'));
  process.env.ALALAMIA_HOST = '127.0.0.1';
  process.env.ALALAMIA_ADMIN_PASSWORD = 'IsolatedQuickSend1!';
  const app = await start({ dataDir: dir, port: 0, backgroundEnabled: false });
  t.after(() => { app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.address.port}`;
  const { services } = app;
  const db = services.db;

  const channel = services.channels.createChannel({
    name: 'WhatsApp Marketing', type: 'whatsapp_cloud', status: 'active',
    config: { phoneNumberId: '123456', accessToken: 'test-token', verifyToken: 'verify', allowFreeText: false }
  });
  let providerCalls = 0;
  let providerMode = 'ok';
  services.channelAdapters.get('whatsapp').fetchImpl = async (url, init) => {
    providerCalls += 1;
    assert.match(String(url), /graph\.facebook\.com/);
    const payload = JSON.parse(init.body);
    assert.equal(payload.template.name, 'promo_2026');
    assert.equal(payload.template.components[0].type, 'body');
    assert.equal(payload.template.components[0].parameters.length, 3);
    if (providerMode === 'throw') throw new Error('ECONNRESET');
    return { ok: true, status: 200, json: async () => ({ messages: [{ id: `wamid.HTTP${providerCalls}` }] }) };
  };

  const catalog = {
    'user:7': laravelRow(),
    'user:8': laravelRow({ key: 'user:8', customerId: 8, name: 'عميل ثمانية', phone: '+967700000008' }),
    'user:9': laravelRow({ key: 'user:9', customerId: 9, name: 'بلا هاتف', phone: '' }),
    'user:10': laravelRow({ key: 'user:10', customerId: 10, name: 'منسحب', phone: '+967700000010', optOut: 'opted_out' })
  };
  let audienceCalls = 0;
  services.store.audienceQuery = async (payload) => {
    audienceCalls += 1;
    const ids = new Set((payload.customer_ids || []).map(Number));
    const keys = new Set(payload.customer_keys || []);
    const rows = payload.mode === 'specific'
      ? Object.values(catalog).filter((row) => ids.has(row.customer_id) || keys.has(row.customer_key))
      : Object.values(catalog);
    return { recipients: rows, summary: { total: rows.length, duplicates: 0 }, pagination: { page: 1, pageSize: 1000, total: rows.length, pages: 1 }, source: 'mock:Laravel' };
  };
  const productRequests = [];
  services.store.getProduct = async (id) => {
    productRequests.push(Number(id));
    if (Number(id) !== 55) throw notFound('المنتج غير موجود في المتجر');
    return { product: { id: 55, name: 'ساعة ذكية', unit_price: 120, unit_price_formatted: '120.00 USD', currency: 'USD', current_stock: 12, status: 'active', slug: 'smart-watch' } };
  };
  services.templates.save({ templateKey: 'promo_2026', name: 'عرض 2026', channel: 'whatsapp', body: 'مرحبًا {{name}}، {{product_name}} بسعر {{product_price}}' }, 1);

  async function api(route, method = 'GET', body, token) {
    const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  const count = (table) => Number(db.get(`SELECT COUNT(*) AS n FROM ${table}`)?.n || 0);

  const token = (await api('/api/auth/login', 'POST', { username: 'admin', password: 'IsolatedQuickSend1!' })).body.data.token;
  services.admin.createEmployee({ name: 'دعم', username: 'qs-support', password: 'IsolatedSupport1!', role: 'support' });
  const support = (await api('/api/auth/login', 'POST', { username: 'qs-support', password: 'IsolatedSupport1!' })).body.data.token;

  const baseInput = {
    channel: 'whatsapp', accountId: channel.id, mode: 'live',
    templateKey: 'promo_2026',
    audience: { mode: 'selected', customerIds: [7, 8, 9, 10], customerKeys: ['user:7', 'user:8', 'user:9', 'user:10'] },
    message: { templateName: 'promo_2026', languageCode: 'ar', body: 'مرحبًا {{name}}، {{product_name}} بسعر {{product_price}}' },
    productId: 55
  };

  // Preview: nothing is sent or stored as a permanent audience.
  const preview = await api('/api/marketing/quick-send/preview', 'POST', baseInput, token);
  assert.equal(preview.status, 200);
  const p = preview.body.data;
  assert.equal(p.sendAttempted, false);
  assert.equal(p.storedAudience, false);
  assert.equal(p.storedCampaign, false);
  assert.equal(p.eligibleCount, 2);
  assert.equal(p.excludedCount, 2);
  assert.equal(p.sendType, 'product');
  assert.equal(p.product.id, 55);
  assert.deepEqual(productRequests, [55], 'product is read from Laravel by its real id');
  assert.match(p.previewHash, /^[a-f0-9]{64}$/);
  assert.ok(p.excludedItems.some((row) => row.customerKey === 'user:9' && row.reason === 'phone_invalid'));
  assert.ok(p.excludedItems.some((row) => row.customerKey === 'user:10' && row.reason === 'opted_out'));
  assert.match(p.preview.items[0].content, /ساعة ذكية/);
  assert.equal(providerCalls, 0);
  for (const table of ['audience_snapshots', 'audience_groups', 'marketing_preflights', 'marketing_tasks', 'marketing_recipients']) assert.equal(count(table), 0, `${table} stays empty after preview`);
  assert.equal(count('quick_sends'), 0);

  // Permissions and explicit approval
  assert.equal((await api('/api/marketing/quick-send', 'POST', { ...baseInput, confirm: true, approvalFingerprint: p.previewHash }, support)).status, 403);
  assert.equal((await api('/api/marketing/quick-send', 'POST', { ...baseInput, approvalFingerprint: p.previewHash }, token)).status, 400);
  assert.equal((await api('/api/marketing/quick-send', 'POST', { ...baseInput, confirm: true }, token)).status, 400);
  assert.equal((await api('/api/marketing/quick-send', 'POST', { ...baseInput, confirm: true, approvalFingerprint: 'a'.repeat(64) }, token)).status, 409);
  assert.equal((await api('/api/marketing/quick-send/preview', 'POST', { ...baseInput, accountId: 'not-a-number' }, token)).status, 400);
  assert.equal(providerCalls, 0);
  assert.equal(count('quick_sends'), 0);

  const originalReconcile = services.quickSend.reconcile;
  services.quickSend.reconcile = async (sendId, employeeId) => ({ sendId, employeeId });
  const reconcileIdentity = await api('/api/marketing/quick-sends/99/reconcile', 'POST', {}, token);
  services.quickSend.reconcile = originalReconcile;
  assert.deepEqual(reconcileIdentity.body.data, { sendId: 99, employeeId: 1 }, 'the authorized actor is forwarded to the operational audit');

  // Direct send
  const idempotencyKey = 'http-quick-send-1';
  const sent = await api('/api/marketing/quick-send', 'POST', { ...baseInput, confirm: true, approvalFingerprint: p.previewHash, idempotencyKey }, token);
  assert.equal(sent.status, 200);
  const send = sent.body.data.send;
  assert.equal(sent.body.data.deduplicated, false);
  assert.equal(send.storedAudience, false);
  assert.equal(send.storedCampaign, false);
  assert.equal(send.status, 'completed');
  assert.equal(providerCalls, 2, 'only the two eligible recipients are sent; invalid/opted-out are never sent');
  const byKey = Object.fromEntries(send.recipients.map((row) => [row.customerKey, row]));
  assert.equal(byKey['user:7'].status, 'sent');
  assert.match(byKey['user:7'].providerMessageId, /^wamid\.HTTP/);
  assert.equal(byKey['user:7'].source.system, 'Laravel');
  assert.match(byKey['user:7'].source.reference, /^users\//);
  assert.equal(byKey['user:9'].status, 'not_sent');
  assert.equal(byKey['user:9'].exclusionReason, 'phone_invalid');
  assert.equal(byKey['user:10'].exclusionReason, 'opted_out');
  assert.equal(send.result.delivered, false);
  assert.equal(send.result.deliveryTracked, false);
  assert.equal(byKey['user:7'].deliveredAt, null);
  for (const table of ['audience_snapshots', 'audience_groups', 'marketing_preflights', 'marketing_tasks', 'marketing_recipients']) assert.equal(count(table), 0, `${table} stays empty after send`);
  assert.equal(services.execution.list().length, 0, 'WhatsApp send is immediate and schedules nothing');

  // Retry with the same key (e.g. after a lost response) never re-sends.
  const replay = await api('/api/marketing/quick-send', 'POST', { ...baseInput, confirm: true, approvalFingerprint: p.previewHash, idempotencyKey }, token);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.data.deduplicated, true);
  assert.equal(replay.body.data.send.operationId, send.operationId);
  assert.equal(providerCalls, 2);
  assert.equal(count('quick_sends'), 1);
  // Same key with different content is refused.
  const conflict = await api('/api/marketing/quick-send', 'POST', { ...baseInput, message: { ...baseInput.message, body: 'محتوى مختلف' }, confirm: true, approvalFingerprint: p.previewHash, idempotencyKey }, token);
  assert.equal(conflict.status, 409);
  // A new explicit approval without a client key is a new operation, but repeating that exact
  // approval request (same preview) maps to the same default key and never re-sends.
  const samePreview = await api('/api/marketing/quick-send', 'POST', { ...baseInput, confirm: true, approvalFingerprint: p.previewHash }, token);
  assert.equal(samePreview.status, 200);
  assert.equal(samePreview.body.data.deduplicated, false);
  assert.equal(providerCalls, 4);
  const samePreviewAgain = await api('/api/marketing/quick-send', 'POST', { ...baseInput, confirm: true, approvalFingerprint: p.previewHash }, token);
  assert.equal(samePreviewAgain.body.data.deduplicated, true);
  assert.equal(providerCalls, 4);

  // Independent operational log per operation (not a saved audience).
  const single = await api('/api/marketing/quick-send/preview', 'POST', { ...baseInput, audience: { mode: 'single', customerIds: [7] } }, token);
  const second = await api('/api/marketing/quick-send', 'POST', { ...baseInput, audience: { mode: 'single', customerIds: [7] }, confirm: true, approvalFingerprint: single.body.data.previewHash }, token);
  assert.equal(second.status, 200);
  assert.equal(second.body.data.deduplicated, false);
  assert.notEqual(second.body.data.send.operationId, send.operationId);
  assert.equal(providerCalls, 5);
  assert.equal(count('quick_sends'), 3);
  const list = await api('/api/marketing/quick-sends', 'GET', undefined, token);
  assert.equal(list.status, 200);
  assert.equal(list.body.data.items.length, 3);
  assert.ok(list.body.data.items.every((item) => item.storedAudience === undefined || item.storedAudience === false));
  const detail = await api(`/api/marketing/quick-sends/${send.id}`, 'GET', undefined, token);
  assert.equal(detail.body.data.operationId, send.operationId);
  assert.equal(detail.body.data.recipients.length, 4);

  // Saved group: members resolved live; quick send does not create another group.
  const group = services.audience.saveGroup({ name: 'عملاء دائمون', kind: 'static', members: ['user:7', 'user:8'] }, 1);
  const groupPreview = await api('/api/marketing/quick-send/preview', 'POST', { ...baseInput, audience: { mode: 'group', groupId: group.id } }, token);
  assert.equal(groupPreview.status, 200);
  assert.equal(groupPreview.body.data.eligibleCount, 2);
  const groupSend = await api('/api/marketing/quick-send', 'POST', { ...baseInput, audience: { mode: 'group', groupId: group.id }, confirm: true, approvalFingerprint: groupPreview.body.data.previewHash }, token);
  assert.equal(groupSend.status, 200);
  assert.equal(groupSend.body.data.send.selection.mode, 'group');
  assert.equal(count('audience_groups'), 1, 'the saved group is only read, never copied');
  assert.equal(count('audience_snapshots'), 0);
  assert.equal(count('marketing_tasks'), 0);

  // Dynamic segment resolved from Laravel at send time.
  const segmentPreview = await api('/api/marketing/quick-send/preview', 'POST', { ...baseInput, audience: { mode: 'segment', segment: 'custom', rules: { operator: 'AND', conditions: [{ field: 'total_spent', operator: 'gte', value: 150 }] } } }, token);
  assert.equal(segmentPreview.status, 200);
  const segmentCall = audienceCalls;
  const segmentSend = await api('/api/marketing/quick-send', 'POST', { ...baseInput, audience: { mode: 'segment', segment: 'custom', rules: { operator: 'AND', conditions: [{ field: 'total_spent', operator: 'gte', value: 150 }] } }, confirm: true, approvalFingerprint: segmentPreview.body.data.previewHash }, token);
  assert.equal(segmentSend.status, 200);
  assert.ok(audienceCalls > segmentCall, 'segment is re-resolved at send time');

  // Connection failure: uncertain, never auto-resent; reconcile only reads state.
  providerMode = 'throw';
  const failInput = { ...baseInput, audience: { mode: 'single', customerIds: [7] }, message: { ...baseInput.message, body: 'رسالة الاتصال' } };
  const failPreview = await api('/api/marketing/quick-send/preview', 'POST', failInput, token);
  const callsBefore = providerCalls;
  const failed = await api('/api/marketing/quick-send', 'POST', { ...failInput, confirm: true, approvalFingerprint: failPreview.body.data.previewHash }, token);
  assert.equal(failed.status, 200);
  assert.equal(failed.body.data.send.status, 'uncertain');
  assert.equal(failed.body.data.send.recipients.find((row) => row.customerKey === 'user:7').status, 'uncertain');
  assert.ok(failed.body.data.send.recipients.find((row) => row.customerKey === 'user:7').failureReason);
  assert.equal(providerCalls, callsBefore + 1);
  assert.equal((await api(`/api/marketing/quick-sends/${failed.body.data.send.id}/reconcile`, 'POST', {}, support)).status, 403);
  const reconcile = await api(`/api/marketing/quick-sends/${failed.body.data.send.id}/reconcile`, 'POST', {}, token);
  assert.equal(reconcile.status, 200);
  assert.equal(providerCalls, callsBefore + 1, 'reconcile never re-sends');
  assert.equal(services.execution.list().length, 0);

  // Dry run records the plan but sends nothing.
  const dryPreview = await api('/api/marketing/quick-send/preview', 'POST', { ...baseInput, mode: 'dry_run', audience: { mode: 'single', customerIds: [7] } }, token);
  const dry = await api('/api/marketing/quick-send', 'POST', { ...baseInput, mode: 'dry_run', audience: { mode: 'single', customerIds: [7] }, confirm: true, approvalFingerprint: dryPreview.body.data.previewHash }, token);
  assert.equal(dry.status, 200);
  assert.equal(dry.body.data.send.status, 'completed');
  assert.equal(dry.body.data.send.mode, 'dry_run');
  assert.equal(providerCalls, callsBefore + 1);

  // Invalid selections are refused at HTTP level.
  assert.equal((await api('/api/marketing/quick-send/preview', 'POST', { ...baseInput, audience: { mode: 'all' } }, token)).status, 400);
  assert.equal((await api('/api/marketing/quick-send/preview', 'POST', { ...baseInput, productId: 999 }, token)).status, 404);
  for (const table of ['audience_snapshots', 'audience_groups', 'marketing_preflights', 'marketing_tasks', 'marketing_recipients']) assert.ok(count(table) <= (table === 'audience_groups' ? 1 : 0), `${table} holds no quick-send audience/campaign data`);
  assert.equal(app.background.isRunning(), false);
});
