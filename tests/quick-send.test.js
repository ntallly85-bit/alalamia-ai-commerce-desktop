'use strict';

// Quick send tests use mocks only: a mocked Laravel bridge (audience + products)
// and mocked channel providers. No real message is ever sent and no production
// data is read or written.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Database } = require('../src/backend/db');
const { createChannelsService } = require('../src/backend/services/channels');
const { createAudienceService } = require('../src/backend/services/audience');
const { createChannelAdapterRegistry } = require('../src/backend/services/channel-adapters');
const { createFcmCampaignsService } = require('../src/backend/services/fcm-campaigns');
const { createMarketingPreflightService } = require('../src/backend/services/marketing-preflight');
const { createQuickSendService } = require('../src/backend/services/quick-send');
const { createTemplateService } = require('../src/backend/services/templates');
const { createExecutionEngine } = require('../src/backend/services/execution-engine');

const PROVENANCE = (key, reference) => ({
  source_system: 'Laravel', source_record_id: key, source_reference: reference,
  fetched_at: '2026-12-16T10:00:00Z', verified_at: '2026-12-16T10:00:00Z', data_status: 'verified'
});

function laravelRow({ key = 'user:7', customerId = 7, guest = false, name = 'عميل سبعة', phone = '+967700000007', channels = { firebase: !guest, whatsapp: true, sms: true }, exclusions = guest ? { firebase: 'guest_not_fcm' } : {} } = {}) {
  return {
    customer_key: key, customer_id: guest ? null : customerId, contact_id: null,
    external_type: guest ? 'guest' : 'user', external_id: guest ? null : customerId,
    name, phone, is_guest: guest, source: guest ? 'store_guest_order' : 'store_user',
    orders_count: 2, total_spent: 200, last_order_at: '2026-12-01T10:00:00Z', first_order_at: '2026-01-01T10:00:00Z',
    avg_order_value: 100, product_ids: [55], product_names: ['منتج'], category_ids: [3], abandoned_cart_count: 0,
    last_activity_at: '2026-12-01T10:00:00Z', registered_at: guest ? null : '2025-01-01T10:00:00Z',
    channels, exclusions, opt_out: { status: 'unknown', source: null, changed_at: null },
    provenance: PROVENANCE(key, guest ? 'orders.guest_shipping_address' : `users/${customerId}`)
  };
}

const CATALOG = {
  7: laravelRow(),
  8: laravelRow({ key: 'user:8', customerId: 8, name: 'عميل ثمانية', phone: '+967700000008' }),
  9: laravelRow({ key: 'user:9', customerId: 9, name: 'عميل بلا هاتف', phone: '', channels: { firebase: true, whatsapp: false, sms: false } }),
  10: laravelRow({ key: 'user:10', customerId: 10, name: 'عميل منسحب', phone: '+967700000010', channels: { firebase: true, whatsapp: false, sms: false } })
};
CATALOG[10].opt_out = { status: 'opted_out', source: 'admin', changed_at: '2026-12-01T00:00:00Z' };
const GUEST = laravelRow({ key: 'guest:+967700000011', customerId: null, guest: true, name: 'ضيف', phone: '+967700000011' });

const PRODUCTS = {
  55: { id: 55, name: 'ساعة ذكية', unit_price: 120, unit_price_formatted: '120.00 USD', currency: 'USD', current_stock: 12, status: 'active', slug: 'smart-watch' },
  56: { id: 56, name: 'منتج متوقف', unit_price: 30, currency: 'USD', current_stock: 0, status: 'inactive' }
};

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quick-send-'));
  const db = await new Database(dir).init();
  const logs = { info() {}, warn() {}, error() {} };
  const events = new EventEmitter();
  const channels = createChannelsService({ db, key: 'test-key', logs, events });
  const whatsapp = channels.createChannel({
    name: 'WhatsApp Marketing', type: 'whatsapp_cloud', status: 'active',
    config: { phoneNumberId: '123456', accessToken: 'test-token', verifyToken: 'verify', allowFreeText: false }
  });
  channels.createChannel({ name: 'SMS', type: 'sms', status: 'active', config: {} });

  const audienceRequests = [];
  const productRequests = [];
  const store = {
    async audienceQuery(payload) {
      audienceRequests.push(payload);
      let rows;
      if (payload.mode === 'specific') {
        const ids = new Set((payload.customer_ids || []).map(Number));
        const keys = new Set(payload.customer_keys || []);
        rows = Object.values(CATALOG).filter((row) => ids.has(row.customer_id) || keys.has(row.customer_key));
        rows.push(...[GUEST].filter((row) => keys.has(row.customer_key)));
      } else {
        rows = [...Object.values(CATALOG), GUEST];
        if (payload.filters?.search) rows = rows.filter((row) => `${row.name} ${row.phone}`.includes(payload.filters.search));
        if (payload.filters?.orders_min) rows = rows.filter((row) => row.orders_count >= payload.filters.orders_min);
        if (payload.filters?.product_id) rows = rows.filter((row) => row.product_ids.includes(payload.filters.product_id));
      }
      rows = rows.filter((row) => {
        const rules = payload.filters?.rules?.conditions || [];
        return rules.every((rule) => rule.field !== 'total_spent' || Number(row.total_spent) >= Number(rule.value));
      });
      return {
        recipients: rows, summary: { total: rows.length, duplicates: 0, invalid_phones: rows.filter((row) => !row.phone).length },
        pagination: { page: 1, pageSize: payload.page_size || 1000, total: rows.length, pages: 1 }, source: 'mock:Laravel'
      };
    },
    async getProduct(id) {
      productRequests.push(Number(id));
      const product = PRODUCTS[Number(id)];
      if (!product) { const error = new Error('المنتج غير موجود'); error.status = 404; throw error; }
      return { product };
    },
    async customerNotificationTargets(ids) {
      return { targets: ids.map((id) => ({ customer_id: id, eligible: id === 7 || id === 9 || id === 10, token_count: 1, token_status: 'active', opt_out: id === 10, blockers: [] })), token_count: ids.length, token_status: 'active' };
    },
    async sendFcmCampaign(payload) {
      store.fcmSends.push(payload);
      return { acceptedByProvider: true, message_id: 'fcm-msg-1', delivery_status: 'unknown' };
    },
    fcmSends: []
  };
  const fcmSender = { liveEnabled: false, mode: 'mock' };
  const fcmCampaigns = createFcmCampaignsService({ db, store, purchaseSegments: null, logs,
    sender: {
      get liveEnabled() { return fcmSender.liveEnabled; },
      get mode() { return fcmSender.mode; },
      send: (plan) => store.sendFcmCampaign({ customerIds: plan.audience?.customerIds || [], title: plan.title, body: plan.body,
        planId: plan.id, campaignId: plan.id, correlationId: plan.correlationId, idempotencyKey: plan.idempotencyKey,
        approvedBy: plan.approvedBy, approvedAt: plan.approvedAt, liveConfirmedBy: plan.liveConfirmedBy, liveConfirmedAt: plan.liveConfirmedAt })
    } });
  let whatsappCalls = 0;
  let whatsappBehavior = async () => ({ ok: true, json: async () => ({ messages: [{ id: `wamid.${++whatsappCalls}` }] }) });
  const fetchImpl = (...args) => whatsappBehavior(...args);
  const commands = new Map();
  let commandSeq = 0;
  const capabilitiesMock = {
    dispatch: ({ deviceId }) => {
      const commandId = `cmd-${++commandSeq}`;
      commands.set(commandId, { status: 'queued', result: null, error: null, deviceId });
      return { commandId, deviceId, deviceName: 'هاتف الاختبار' };
    },
    getCommand: (commandId) => commands.get(commandId) || null,
    cancelCommand: () => {}
  };
  const adapters = createChannelAdapterRegistry({ channels, store, fcmSender, logs, db, getCapabilities: () => capabilitiesMock, fetchImpl, getFcmCampaigns: () => fcmCampaigns });
  adapters.get('sms').waitMilliseconds = () => 0;
  const audience = createAudienceService({ db, store, logs });
  const preflight = createMarketingPreflightService({ db, audience, adapters, store, logs });
  const templates = createTemplateService({ db });
  templates.save({ templateKey: 'promo_2026', name: 'عرض 2026', channel: 'whatsapp', body: 'مرحبًا {{name}}، عرض خاص لك' }, 1);
  const execution = createExecutionEngine({ db, logs, handlers: {} });
  const quickSend = createQuickSendService({ db, audience, preflight, adapters, templates, execution, logs });
  db.run('UPDATE employees SET phone=? WHERE username=?', ['+967700000099', 'admin']);
  const employeeId = Number(db.get("SELECT id FROM employees WHERE username='admin'").id);
  t.after(() => { execution.stop(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return {
    db, channels, whatsapp, store, fcmSender, adapters, audience, preflight, templates, execution, quickSend, employeeId, audienceRequests, productRequests,
    commands, get whatsappCalls() { return whatsappCalls; }, setWhatsapp(fn) { whatsappBehavior = fn; },
    count: (table) => Number(db.get(`SELECT COUNT(*) AS n FROM ${table}`)?.n || 0)
  };
}

const whatsappInput = (selection, extra = {}) => ({
  channel: 'whatsapp', accountId: null, mode: 'live',
  audience: selection,
  templateKey: 'promo_2026',
  message: { templateName: 'promo_2026', languageCode: 'ar', body: 'مرحبًا {{name}}، عرض خاص لك' },
  ...extra
});

async function previewAndSend(f, input, extra = {}) {
  const preview = await f.quickSend.preview(input, f.employeeId);
  const result = await f.quickSend.send({ ...input, confirm: true, approvalFingerprint: preview.previewHash, ...extra }, f.employeeId);
  return { preview, result };
}

function assertNoStoredAudienceOrCampaign(f) {
  for (const table of ['audience_snapshots', 'audience_snapshot_members', 'audience_groups', 'marketing_preflights', 'marketing_tasks', 'marketing_recipients', 'marketing_audit']) {
    assert.equal(f.count(table), 0, `${table} must stay empty for quick send`);
  }
  assert.equal(f.execution.list().length, 0, 'quick send must not schedule execution jobs for immediate channels');
}

test('single customer: preview resolves one real Laravel recipient without storing anything', async (t) => {
  const f = await fixture(t);
  const input = whatsappInput({ mode: 'single', customerIds: [7] });
  const preview = await f.quickSend.preview(input, f.employeeId);
  assert.match(preview.previewHash, /^[a-f0-9]{64}$/);
  assert.equal(preview.eligibleCount, 1);
  assert.equal(preview.excludedCount, 0);
  assert.equal(preview.readiness.ready, true);
  assert.equal(preview.audience.provenance.data_status, 'verified');
  assert.equal(preview.audience.provenance.source_reference, 'crm.audience.query');
  assert.equal(preview.readiness.blockers.includes('audience_data_unverified'), false);
  assert.equal(preview.sendAttempted, false);
  assert.equal(preview.storedAudience, false);
  assert.equal(preview.storedCampaign, false);
  assert.equal(f.audienceRequests[0].mode, 'specific');
  assert.deepEqual(f.audienceRequests[0].customer_ids, [7]);
  assert.equal(f.whatsappCalls, 0);
  assertNoStoredAudienceOrCampaign(f);
  assert.equal(f.count('quick_sends'), 0, 'a preview alone is not an operation');
});

test('single guest by customer key resolves the real guest order row', async (t) => {
  const f = await fixture(t);
  const input = whatsappInput({ mode: 'single', customerKeys: ['guest:+967700000011'] });
  const preview = await f.quickSend.preview(input, f.employeeId);
  assert.equal(preview.eligibleCount, 1);
  assert.equal(preview.eligible[0].customerKey, 'guest:+967700000011');
  assert.equal(preview.eligible[0].isGuest, true);
  assert.equal(preview.audience.provenance.data_status, 'verified');
  assert.equal(f.audienceRequests[0].mode, 'specific');
  assert.deepEqual(f.audienceRequests[0].customer_keys, ['guest:+967700000011']);
  assert.equal(f.whatsappCalls, 0);
});

test('several customers selected manually: each one is sent once and logged with source references', async (t) => {
  const f = await fixture(t);
  const input = whatsappInput({ mode: 'selected', customerIds: [7, 8], customerKeys: ['user:7', 'user:8'] });
  const { preview, result } = await previewAndSend(f, input);
  assert.equal(preview.eligibleCount, 2);
  assert.equal(f.whatsappCalls, 2);
  const send = result.send;
  assert.equal(result.deduplicated, false);
  assert.equal(send.status, 'completed');
  assert.equal(send.counts.accepted + send.counts.sent, 2);
  assert.equal(send.storedAudience, false);
  assert.equal(send.storedCampaign, false);
  assert.equal(send.channel, 'whatsapp');
  assert.equal(send.mode, 'live');
  assert.equal(send.approvedBy, f.employeeId);
  assert.ok(send.approvedAt);
  assert.match(send.operationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(send.recipients.map((row) => row.customerKey).sort(), ['user:7', 'user:8']);
  for (const row of send.recipients) {
    assert.equal(row.status, 'sent');
    assert.equal(row.eligibility, 'eligible');
    assert.equal(row.source.system, 'Laravel');
    assert.match(row.source.reference, /^users\//);
    assert.match(row.providerMessageId, /^wamid\./);
    assert.equal(row.deliveredAt, null, 'provider acceptance is not delivery');
  }
  assert.equal(send.result.delivered, false);
  assert.equal(send.result.deliveryTracked, false);
  assert.equal(send.result.provider, 'whatsapp_cloud');
  assertNoStoredAudienceOrCampaign(f);
});

test('saved group: members are resolved live at send time and the group is not copied', async (t) => {
  const f = await fixture(t);
  const group = f.audience.saveGroup({ name: 'عملاء مختارون', kind: 'static', members: ['user:7', 'user:8'] }, f.employeeId);
  const input = whatsappInput({ mode: 'group', groupId: group.id });
  const { preview, result } = await previewAndSend(f, input);
  assert.equal(preview.selection.mode, 'group');
  assert.match(preview.selection.label, /عملاء مختارون/);
  assert.equal(preview.eligibleCount, 2);
  assert.deepEqual(f.audienceRequests.at(-1).customer_keys.sort(), ['user:7', 'user:8']);
  assert.equal(result.send.status, 'completed');
  assert.equal(f.count('audience_groups'), 1, 'only the pre-existing saved group exists');
  assert.equal(f.count('audience_snapshots'), 0);
  assert.equal(f.count('marketing_tasks'), 0);
  assert.equal(JSON.parse(f.db.get('SELECT selection_json FROM quick_sends').selection_json).groupId, group.id);
});

test('dynamic segment: conditions are resolved from Laravel at send time and exclusions are explained', async (t) => {
  const f = await fixture(t);
  const input = whatsappInput({
    mode: 'segment', segment: 'custom',
    rules: { operator: 'AND', conditions: [{ field: 'total_spent', operator: 'gte', value: 150 }] }
  });
  const preview = await f.quickSend.preview(input, f.employeeId);
  assert.equal(preview.eligibleCount, 3, 'customers 7, 8 and the guest row match total_spent >= 150 and have WhatsApp');
  assert.deepEqual(preview.eligible.map((row) => row.customerKey).sort(), ['guest:+967700000011', 'user:7', 'user:8']);
  assert.equal(preview.excludedCount, 2, 'customer 9 (no phone) and customer 10 (opted out) are excluded with reasons');
  assert.ok(preview.excluded.phone_invalid >= 1, 'customer without a phone is excluded with a reason');
  assert.ok(preview.excluded.opted_out >= 1, 'opted-out customer is excluded with a reason');
  assert.ok(preview.excludedItems.some((item) => item.customerKey === 'user:9' && item.reason === 'phone_invalid'));
  assert.ok(preview.excludedItems.some((item) => item.customerKey === 'user:10' && item.reason === 'opted_out'));
  const sentRule = f.audienceRequests.at(-1).filters.rules.conditions[0];
  assert.equal(sentRule.field, 'total_spent');
  assert.equal(Number(sentRule.value), 150);
  const result = await f.quickSend.send({ ...input, confirm: true, approvalFingerprint: preview.previewHash }, f.employeeId);
  const excludedRows = result.send.recipients.filter((row) => row.eligibility === 'excluded');
  assert.equal(excludedRows.length, 2);
  for (const row of excludedRows) {
    assert.equal(row.status, 'not_sent');
    assert.ok(row.exclusionReason);
    assert.equal(row.attempts, 0);
  }
  assertNoStoredAudienceOrCampaign(f);
});

test('product-bound send uses the real searchable product id and renders product variables', async (t) => {
  const f = await fixture(t);
  f.templates.save({ templateKey: 'product_offer', name: 'عرض المنتج', channel: 'whatsapp', body: '{{name}}، {{product_name}} بسعر {{product_price}} (مخزون {{product_stock}})' }, f.employeeId);
  const input = whatsappInput({ mode: 'single', customerIds: [7] }, {
    templateKey: 'product_offer',
    productId: 55,
    message: { templateName: 'product_offer', languageCode: 'ar', body: '{{name}}، {{product_name}} بسعر {{product_price}} (مخزون {{product_stock}})' }
  });
  const preview = await f.quickSend.preview(input, f.employeeId);
  assert.deepEqual(f.productRequests, [55], 'product is read from Laravel by id, never typed by the user');
  assert.equal(preview.sendType, 'product');
  assert.equal(preview.product.id, 55);
  assert.equal(preview.product.name, 'ساعة ذكية');
  assert.equal(preview.product.sourceReference, 'products.get:55');
  assert.deepEqual(preview.preview.missingVariables, []);
  assert.match(preview.preview.items[0].content, /عميل سبعة، ساعة ذكية بسعر 120\.00 USD \(مخزون 12\)/);
  assert.equal(preview.readiness.ready, true);
  const result = await f.quickSend.send({ ...input, confirm: true, approvalFingerprint: preview.previewHash }, f.employeeId);
  const send = result.send;
  assert.equal(send.sendType, 'product');
  assert.equal(send.productId, 55);
  assert.equal(send.product.name, 'ساعة ذكية');
  assert.equal(send.message.productId, 55);
  assert.match(send.messageText, /\{\{product_name\}\}/, 'the audit keeps the template text');
  assert.equal(send.variables.context.product_name, 'ساعة ذكية');
  assert.match(send.recipients[0].renderedText, /ساعة ذكية/);
  assertNoStoredAudienceOrCampaign(f);
});

test('WhatsApp approved-template variables are previewed and sent as per-recipient body parameters', async (t) => {
  const f = await fixture(t);
  const body = 'مرحبًا {{name}}، {{product_name}} بسعر {{product_price}}';
  f.templates.save({ templateKey: 'product_promo', name: 'عرض المنتج', channel: 'whatsapp', body }, f.employeeId);
  const input = whatsappInput({ mode: 'selected', customerIds: [7, 8] }, {
    templateKey: 'product_promo', productId: 55,
    message: { templateName: 'product_promo_approved', languageCode: 'ar', body }
  });
  const payloads = [];
  f.setWhatsapp(async (_url, options) => {
    payloads.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ messages: [{ id: `wamid.template.${payloads.length}` }] }) };
  });
  const preview = await f.quickSend.preview(input, f.employeeId);
  assert.equal(preview.readiness.ready, true);
  assert.deepEqual(preview.preview.items.map((entry) => entry.templateComponents[0].parameters[0].text), ['عميل سبعة', 'عميل ثمانية']);
  const result = await f.quickSend.send({ ...input, confirm: true, approvalFingerprint: preview.previewHash }, f.employeeId);
  assert.equal(result.send.status, 'completed');
  assert.deepEqual(payloads.map((payload) => payload.template.components[0].parameters.map((parameter) => parameter.text)), [
    ['عميل سبعة', 'ساعة ذكية', '120.00 USD'],
    ['عميل ثمانية', 'ساعة ذكية', '120.00 USD']
  ]);
});

test('personalized WhatsApp template is blocked unless its body maps to a saved template', async (t) => {
  const f = await fixture(t);
  const input = whatsappInput({ mode: 'single', customerIds: [7] }, {
    templateKey: undefined,
    message: { templateName: 'unmapped_approved', body: 'مرحبًا {{name}}' }
  });
  const preview = await f.quickSend.preview(input, f.employeeId);
  assert.ok(preview.readiness.blockers.includes('whatsapp_template_mapping_required'));
  await assert.rejects(f.quickSend.send({ ...input, confirm: true, approvalFingerprint: preview.previewHash }, f.employeeId), /غير جاهزة/);
  const componentInput = {
    ...input,
    message: { templateName: 'unmapped_approved', body: 'رسالة ثابتة', components: [{ type: 'body', parameters: [{ type: 'text', text: '{{name}}' }] }] }
  };
  const componentPreview = await f.quickSend.preview(componentInput, f.employeeId);
  assert.ok(componentPreview.readiness.blockers.includes('whatsapp_template_mapping_required'));
  assert.equal(f.whatsappCalls, 0);
});

test('missing variables are checked across the full resolved audience, not only the first preview page', async (t) => {
  const f = await fixture(t);
  const account = f.channels.createChannel({
    name: 'WhatsApp Free Text', type: 'whatsapp_cloud', status: 'active',
    config: { phoneNumberId: 'free-text', accessToken: 'mock', allowFreeText: true }
  });
  const recipients = Array.from({ length: 101 }, (_, index) => ({
    ...CATALOG[7], customer_key: `user:${1000 + index}`, customer_id: 1000 + index,
    name: index === 100 ? null : `عميل ${index}`,
    phone: `+96770000${String(1000 + index).padStart(4, '0')}`
  }));
  f.store.audienceQuery = async () => ({ recipients, summary: { total: recipients.length }, pagination: { page: 1, pageSize: 1000, total: recipients.length, pages: 1 } });
  const input = {
    channel: 'whatsapp', accountId: account.id, mode: 'live',
    audience: { mode: 'segment', segment: 'custom' }, message: { body: 'مرحبًا {{name}}' }
  };
  const preview = await f.quickSend.preview(input, f.employeeId);
  assert.ok(preview.preview.items[0].content.includes('عميل 0'));
  assert.deepEqual(preview.preview.missingVariables, ['name']);
  assert.ok(preview.readiness.blockers.includes('missing_variables'));
  await assert.rejects(f.quickSend.send({ ...input, confirm: true, approvalFingerprint: preview.previewHash }, f.employeeId), /غير جاهزة/);
  assert.equal(f.whatsappCalls, 0);
});

test('product selection rejects missing and inactive products', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.quickSend.preview(whatsappInput({ mode: 'single', customerIds: [7] }, { productId: 999 }), f.employeeId), /غير موجود/);
  const inactive = await f.quickSend.preview(whatsappInput({ mode: 'single', customerIds: [7] }, { productId: 56, message: { templateName: 'x', body: 'مرحبًا {{name}}' } }), f.employeeId);
  assert.ok(inactive.readiness.blockers.includes('product_inactive'));
  assert.equal(inactive.readiness.ready, false);
  await assert.rejects(f.quickSend.send({ ...whatsappInput({ mode: 'single', customerIds: [7] }, { productId: 56, message: { templateName: 'x', body: 'مرحبًا {{name}}' } }), confirm: true, approvalFingerprint: inactive.previewHash }, f.employeeId), /غير جاهزة/);
  assert.equal(f.whatsappCalls, 0);
  assert.equal(f.count('quick_sends'), 0);
});

test('template selection fills the body and channel; a mismatched channel is rejected', async (t) => {
  const f = await fixture(t);
  f.templates.save({ templateKey: 'vip_promo', name: 'عرض VIP', channel: 'whatsapp', body: 'مرحبًا {{name}}، عرض VIP' }, f.employeeId);
  const input = { mode: 'live', templateKey: 'vip_promo', audience: { mode: 'single', customerIds: [7] }, channel: 'whatsapp', message: { templateName: 'vip_promo_v2' } };
  const preview = await f.quickSend.preview(input, f.employeeId);
  assert.equal(preview.template.key, 'vip_promo');
  assert.match(preview.preview.items[0].content, /عرض VIP/);
  await assert.rejects(f.quickSend.preview({ ...input, channel: 'sms' }, f.employeeId), /مخصص لقناة/);
  const result = await f.quickSend.send({ ...input, confirm: true, approvalFingerprint: preview.previewHash }, f.employeeId);
  assert.equal(result.send.template.key, 'vip_promo');
  assert.deepEqual(result.send.template.variables, ['name']);
  assert.equal(result.send.message.templateKey, 'vip_promo');
});

test('explicit approval is mandatory and bound to the exact preview', async (t) => {
  const f = await fixture(t);
  const input = whatsappInput({ mode: 'single', customerIds: [7] });
  const preview = await f.quickSend.preview(input, f.employeeId);
  await assert.rejects(f.quickSend.send({ ...input, approvalFingerprint: preview.previewHash }, f.employeeId), /موافقة صريحة/);
  await assert.rejects(f.quickSend.send({ ...input, confirm: false, approvalFingerprint: preview.previewHash }, f.employeeId), /موافقة صريحة/);
  await assert.rejects(f.quickSend.send({ ...input, confirm: true }, f.employeeId), /بصمة المعاينة/);
  await assert.rejects(f.quickSend.send({ ...input, confirm: true, approvalFingerprint: 'a'.repeat(64) }, f.employeeId), /تغيّر المستلمون/);
  await assert.rejects(f.quickSend.send({ ...input, confirm: true, approvalFingerprint: preview.previewHash, message: { ...input.message, body: 'رسالة أخرى' } }, f.employeeId), /تغيّر المستلمون/);
  assert.equal(f.whatsappCalls, 0);
  assert.equal(f.count('quick_sends'), 0);
  // The audience changes between preview and approval: the stale approval is refused.
  f.store.audienceQuery = async (payload) => ({ recipients: [laravelRow(), laravelRow({ key: 'user:8', customerId: 8, name: 'جديد', phone: '+967700000008' })].filter((row) => !payload.customer_ids?.length || payload.customer_ids.includes(row.customer_id)), summary: { total: 1 }, pagination: { page: 1, pageSize: 1000, total: 1, pages: 1 } });
  const stale = await f.quickSend.preview(whatsappInput({ mode: 'selected', customerIds: [7, 8] }), f.employeeId);
  f.store.audienceQuery = async (payload) => ({ recipients: [laravelRow()].filter((row) => !payload.customer_ids?.length || payload.customer_ids.includes(row.customer_id)), summary: { total: 1 }, pagination: { page: 1, pageSize: 1000, total: 1, pages: 1 } });
  await assert.rejects(f.quickSend.send({ ...whatsappInput({ mode: 'selected', customerIds: [7, 8] }), confirm: true, approvalFingerprint: stale.previewHash }, f.employeeId), /تغيّر المستلمون/);
  assert.equal(f.whatsappCalls, 0);
});

test('approval fingerprint binds the actual delivery destination and invalid account IDs are rejected', async (t) => {
  const f = await fixture(t);
  const input = whatsappInput({ mode: 'single', customerIds: [7] });
  const preview = await f.quickSend.preview(input, f.employeeId);
  f.store.audienceQuery = async () => ({
    recipients: [{ ...CATALOG[7], phone: '+967700000077' }],
    summary: { total: 1 },
    pagination: { page: 1, pageSize: 1000, total: 1, pages: 1 }
  });
  await assert.rejects(
    f.quickSend.send({ ...input, confirm: true, approvalFingerprint: preview.previewHash }, f.employeeId),
    /تغيّر المستلمون/
  );
  assert.equal(f.whatsappCalls, 0, 'a changed phone is never sent under the stale approval');
  for (const accountId of ['not-a-number', '1.5', 0, -1]) {
    await assert.rejects(f.quickSend.preview({ ...input, accountId }, f.employeeId), /معرّف حساب القناة غير صالح/);
  }
});

test('quick send never creates a saved audience or a campaign/marketing task', async (t) => {
  const f = await fixture(t);
  await previewAndSend(f, whatsappInput({ mode: 'selected', customerIds: [7, 8] }));
  assertNoStoredAudienceOrCampaign(f);
  assert.equal(f.count('quick_sends'), 1);
  assert.equal(f.count('quick_send_recipients'), 2);
  // The operational log cannot be reused as an audience source.
  const source = fs.readFileSync(path.join(__dirname, '../src/backend/services/quick-send.js'), 'utf8');
  assert.doesNotMatch(source, /INSERT INTO audience_groups|INSERT INTO audience_snapshots|INSERT INTO marketing_tasks|INSERT INTO marketing_recipients/);
  // And nothing is scheduled: quick send is immediate.
  assert.equal(f.count('scheduler_tasks'), 0);
});

test('each operation gets its own result record', async (t) => {
  const f = await fixture(t);
  const first = await previewAndSend(f, whatsappInput({ mode: 'single', customerIds: [7] }));
  const second = await previewAndSend(f, whatsappInput({ mode: 'single', customerIds: [8] }));
  assert.notEqual(first.result.send.id, second.result.send.id);
  assert.notEqual(first.result.send.operationId, second.result.send.operationId);
  assert.equal(f.quickSend.list().length, 2);
  assert.equal(f.quickSend.get(first.result.send.id).recipients.length, 1);
  assert.equal(f.quickSend.get(second.result.send.id).recipients[0].customerKey, 'user:8');
});

test('idempotency: retried requests and connection drops never send twice', async (t) => {
  const f = await fixture(t);
  const input = whatsappInput({ mode: 'single', customerIds: [7] });
  const preview = await f.quickSend.preview(input, f.employeeId);
  const payload = { ...input, confirm: true, approvalFingerprint: preview.previewHash };
  const [a, b] = await Promise.all([f.quickSend.send(payload, f.employeeId), f.quickSend.send(payload, f.employeeId)]);
  assert.equal(a.send.id, b.send.id);
  assert.equal([a, b].filter((item) => item.deduplicated === false).length, 1);
  assert.equal([a, b].every((item) => item.sendAttempted === true), true, 'an in-flight duplicate is never reported as not attempted');
  assert.equal(f.whatsappCalls, 1);
  // The client retries after "losing the connection": same preview, same key.
  const retry = await f.quickSend.send(payload, f.employeeId);
  assert.equal(retry.deduplicated, true);
  assert.equal(retry.send.status, 'completed');
  assert.equal(f.whatsappCalls, 1);
  assert.equal(f.count('quick_sends'), 1);
  // An explicit client key is honoured too.
  const preview2 = await f.quickSend.preview(input, f.employeeId);
  const keyed = await f.quickSend.send({ ...input, confirm: true, approvalFingerprint: preview2.previewHash, idempotencyKey: 'ui-request-1' }, f.employeeId);
  const keyedAgain = await f.quickSend.send({ ...input, confirm: true, approvalFingerprint: preview2.previewHash, idempotencyKey: 'ui-request-1' }, f.employeeId);
  assert.equal(keyed.send.id, keyedAgain.send.id);
  assert.equal(f.whatsappCalls, 2);
  // Reusing a key for different content is a conflict, not a second send.
  await assert.rejects(f.quickSend.send({ ...input, confirm: true, approvalFingerprint: preview2.previewHash, idempotencyKey: 'ui-request-1', message: { ...input.message, templateName: 'other' } }, f.employeeId), (error) => error.status === 409);
  assert.equal(f.whatsappCalls, 2);
});

test('an idempotent retry during an active provider call reports that sending was attempted', async (t) => {
  const f = await fixture(t);
  const input = whatsappInput({ mode: 'single', customerIds: [7] });
  const preview = await f.quickSend.preview(input, f.employeeId);
  const payload = { ...input, confirm: true, approvalFingerprint: preview.previewHash };
  let providerStarted;
  const started = new Promise((resolve) => { providerStarted = resolve; });
  let releaseProvider;
  const providerGate = new Promise((resolve) => { releaseProvider = resolve; });
  let calls = 0;
  f.adapters.get('whatsapp').sendBatch = async ({ recipients }) => {
    calls += 1;
    providerStarted();
    await providerGate;
    return { provider: 'whatsapp_mock', results: recipients.map((recipient) => ({ customerKey: recipient.customerKey, status: 'sent', providerMessageId: 'wamid.in-flight' })) };
  };
  const firstPromise = f.quickSend.send(payload, f.employeeId);
  await started;
  const replay = await f.quickSend.send(payload, f.employeeId);
  assert.equal(replay.deduplicated, true);
  assert.equal(replay.send.status, 'sending');
  assert.equal(replay.sendAttempted, true);
  releaseProvider();
  await firstPromise;
  assert.equal(calls, 1);
});

test('an abandoned sending record is recovered as uncertain and is never re-sent', async (t) => {
  const f = await fixture(t);
  const old = '2000-01-01T00:00:00.000Z';
  const hash = 'a'.repeat(64);
  f.db.run(`INSERT INTO quick_sends (operation_id, idempotency_key, fingerprint, preview_hash, channel, status, approval_hash, approved_at, created_by, created_at, updated_at)
    VALUES (?,?,?,?,?,'sending',?,?,?, ?, ?)`, ['abandoned-operation', 'abandoned-key', hash, hash, 'whatsapp', hash, old, f.employeeId, old, old]);
  f.abandonedSendId = Number(f.db.lastId());
  f.db.run(`INSERT INTO quick_send_recipients (send_id, customer_key, eligibility, status, created_at, updated_at)
    VALUES (?,?,'eligible','pending',?,?)`, [f.abandonedSendId, 'user:7', old, old]);
  const restartedService = createQuickSendService({
    db: f.db, audience: f.audience, preflight: f.preflight, adapters: f.adapters,
    templates: f.templates, execution: f.execution, logs: { info() {}, warn() {}, error() {} }
  });
  const recovered = restartedService.get(f.abandonedSendId);
  assert.equal(recovered.status, 'uncertain');
  assert.equal(recovered.result.sendAttempted, true);
  assert.equal(recovered.recipients[0].status, 'uncertain');
  assert.match(recovered.recipients[0].failureReason, /لا إعادة تلقائية/);
  assert.equal(recovered.recipients[0].attempts, 1);
  assert.equal(restartedService.recoverStaleSends(), 0, 'the recovered row is terminal');
  assert.equal(f.whatsappCalls, 0);
});

test('WhatsApp connection failure is uncertain, logged per recipient, and never re-sent automatically', async (t) => {
  const f = await fixture(t);
  f.setWhatsapp(async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); });
  const { result } = await previewAndSend(f, whatsappInput({ mode: 'selected', customerIds: [7, 8] }));
  const send = result.send;
  assert.equal(send.status, 'uncertain');
  assert.equal(send.recipients.every((row) => row.status === 'uncertain'), true);
  assert.match(send.recipients[0].failureReason, /غير مؤكدة/);
  const callsAfter = f.whatsappCalls;
  await f.quickSend.send({ ...whatsappInput({ mode: 'selected', customerIds: [7, 8] }), confirm: true, approvalFingerprint: send.approvalHash }, f.employeeId);
  assert.equal(f.whatsappCalls, callsAfter, 'no automatic re-send after an uncertain result');
  assert.equal(f.count('quick_sends'), 1);
});

test('definite provider rejection fails only that recipient and the whole channel failure is recorded', async (t) => {
  const f = await fixture(t);
  let call = 0;
  f.setWhatsapp(async () => {
    call += 1;
    if (call === 1) return { ok: true, json: async () => ({ messages: [{ id: 'wamid.ok' }] }) };
    return { ok: false, status: 400, json: async () => ({ error: { message: 'bad template' } }) };
  });
  const { result } = await previewAndSend(f, whatsappInput({ mode: 'selected', customerIds: [7, 8] }));
  const send = result.send;
  assert.equal(send.status, 'partially_succeeded');
  const statuses = send.recipients.map((row) => row.status).sort();
  assert.deepEqual(statuses, ['failed', 'sent']);
  const failed = send.recipients.find((row) => row.status === 'failed');
  assert.match(failed.failureReason, /رفض مزود واتساب/);
  assert.equal(failed.attempts, 1);

  // Whole channel unavailable at send time: nothing is sent, failure is recorded.
  const g = await fixture(t);
  g.setWhatsapp(async () => { throw new Error('fetch failed'); });
  const input = { ...whatsappInput({ mode: 'single', customerIds: [7] }), channel: 'firebase', templateKey: undefined, message: { title: 'عرض', body: 'مرحبًا {{name}}' } };
  const preview = await g.quickSend.preview(input, g.employeeId);
  assert.ok(preview.readiness.blockers.includes('channel_preview_only'), 'FCM live is disabled: preview is not ready');
  assert.equal(preview.channel.status, 'preview_only');
  assert.equal(preview.channel.adapterStatus.requirements.find((item) => item.code === 'fcm_live_enabled').ok, false);
  await assert.rejects(g.quickSend.send({ ...input, confirm: true, approvalFingerprint: preview.previewHash }, g.employeeId), /غير جاهزة/);
  assert.equal(g.store.fcmSends.length, 0);
  assert.equal(g.count('quick_sends'), 0, 'a refused send writes no operation');

  // A data-status acknowledgement cannot override a preview-only channel.
  const acked = await g.quickSend.preview({ ...input, acknowledgeDataStatus: true }, g.employeeId);
  assert.ok(acked.readiness.blockers.includes('channel_preview_only'));
  await assert.rejects(g.quickSend.send({ ...input, acknowledgeDataStatus: true, confirm: true, approvalFingerprint: acked.previewHash }, g.employeeId), /غير جاهزة/);
  assert.equal(g.store.fcmSends.length, 0);

  g.fcmSender.liveEnabled = true;
  const ready = await g.quickSend.preview(input, g.employeeId);
  assert.equal(ready.channel.status, 'ready');
  assert.equal(ready.channel.adapterStatus.requirements.find((item) => item.code === 'fcm_live_enabled').ok, true);
  assert.equal(ready.readiness.blockers.includes('channel_preview_only'), false);
});

test('adapter crash during live send records failure without retry', async (t) => {
  const f = await fixture(t);
  const original = f.adapters.get('whatsapp').sendBatch;
  f.adapters.get('whatsapp').sendBatch = async () => { throw Object.assign(new Error('قناة تعطلت'), { retryable: false }); };
  const { result } = await previewAndSend(f, whatsappInput({ mode: 'single', customerIds: [7] }));
  assert.equal(result.sendAttempted, true);
  assert.equal(result.send.status, 'failed');
  assert.equal(result.send.recipients[0].status, 'failed');
  assert.match(result.send.error, /تعطلت/);
  assert.equal(f.execution.list().length, 0, 'no retry job is queued for a failed quick send');
  f.adapters.get('whatsapp').sendBatch = original;
});

test('FCM quick send sends to registered customers only and reports acceptance, not delivery', async (t) => {
  const f = await fixture(t);
  f.fcmSender.liveEnabled = true;
  const input = { channel: 'firebase', mode: 'live', audience: { mode: 'selected', customerIds: [7, 9] }, message: { title: 'عرض {{name}}', body: 'خصم على {{product_name}}' }, productId: 55 };
  const preview = await f.quickSend.preview(input, f.employeeId);
  assert.equal(preview.eligibleCount, 2);
  const result = await f.quickSend.send({ ...input, confirm: true, approvalFingerprint: preview.previewHash }, f.employeeId);
  assert.equal(f.store.fcmSends.length, 1);
  assert.deepEqual(f.store.fcmSends[0].customerIds.sort(), [7, 9]);
  // الإرسال الحي يمر بخطة FCM رسمية: الجسر يرفض أي إرسال بلا plan_id/campaign_id وموافقة.
  assert.equal(Number.isSafeInteger(f.store.fcmSends[0].planId), true);
  assert.equal(f.store.fcmSends[0].campaignId, f.store.fcmSends[0].planId);
  assert.equal(f.store.fcmSends[0].approvedBy, f.employeeId);
  assert.ok(f.store.fcmSends[0].correlationId);
  assert.equal(result.send.status, 'completed');
  assert.equal(result.send.recipients.every((row) => row.status === 'accepted'), true);
  assert.equal(result.send.result.delivered, false);
  assert.equal(result.send.result.deliveryNote.includes('لا يعني وصول'), true);
  // A guest cannot be targeted through FCM.
  const guest = await f.quickSend.preview({ ...input, audience: { mode: 'single', customerKeys: ['guest:+967700000011'] }, message: { title: 'x', body: 'مرحبًا' } }, f.employeeId);
  assert.equal(guest.eligibleCount, 0);
  assert.ok(guest.readiness.blockers.includes('no_eligible_recipients'));
});

test('SMS quick send queues on the approved phone, then reads real phone results without re-sending', async (t) => {
  const f = await fixture(t);
  const nowIso = new Date().toISOString();
  f.db.run(`INSERT INTO android_devices (device_uuid, device_name, platform, status, approval_status, registered_at, last_seen_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`, ['android-qs-1', 'هاتف المتجر', 'android', 'active', 'approved', nowIso, nowIso, nowIso, nowIso]);
  const device = f.db.get("SELECT * FROM android_devices WHERE device_uuid='android-qs-1'");
  const input = { channel: 'sms', accountId: device.id, mode: 'live', audience: { mode: 'selected', customerIds: [7, 8] }, message: { body: 'مرحبًا {{name}}، رسالة SMS' } };
  const { result } = await previewAndSend(f, input);
  assert.equal(result.send.status, 'awaiting_channel');
  assert.equal(result.send.recipients.every((row) => row.status === 'queued'), true);
  assert.ok(result.send.recipients.every((row) => /^cmd-/.test(row.providerRefs.commandId)));
  assert.equal(f.execution.list().some((job) => job.type === 'marketing.quick_send.reconcile'), true, 'phone results are read asynchronously');
  for (const [commandId] of f.commands) f.commands.set(commandId, { status: 'succeeded', result: { ok: true, data: { messageId: `sms-${commandId}`, delivery: 'dispatched', sent: true } }, error: null });
  const reconciled = await f.quickSend.reconcile(result.send.id, f.employeeId);
  assert.equal(reconciled.changed, true);
  assert.equal(reconciled.send.status, 'completed');
  assert.equal(reconciled.send.result.reconcileEvents[0].actor.employeeId, f.employeeId);
  assert.equal(reconciled.send.result.reconcileEvents[0].statusBefore, 'awaiting_channel');
  assert.equal(reconciled.send.result.reconcileEvents[0].updates.length, 2);
  assert.equal(reconciled.send.recipients.every((row) => row.status === 'sent' && row.providerMessageId.startsWith('sms-cmd-')), true);
  assert.equal(f.count('marketing_recipients'), 0, 'quick send uses its own result log');
  // Reconciling an already completed send does not re-send or change anything.
  const again = await f.quickSend.reconcile(result.send.id);
  assert.equal(again.changed, false);
  assert.equal(f.count('quick_sends'), 1);
});

test('SMS phone may-have-sent timeout is uncertain and not retried', async (t) => {
  const f = await fixture(t);
  const nowIso = new Date().toISOString();
  f.db.run(`INSERT INTO android_devices (device_uuid, device_name, platform, status, approval_status, registered_at, last_seen_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`, ['android-qs-2', 'هاتف', 'android', 'active', 'approved', nowIso, nowIso, nowIso, nowIso]);
  const device = f.db.get("SELECT * FROM android_devices WHERE device_uuid='android-qs-2'");
  const input = { channel: 'sms', accountId: device.id, mode: 'live', audience: { mode: 'single', customerIds: [7] }, message: { body: 'رسالة' } };
  const { result } = await previewAndSend(f, input);
  for (const [commandId] of f.commands) f.commands.set(commandId, { status: 'failed', result: { error: { mayHaveSent: true } }, error: 'TIMEOUT after send' });
  const reconciled = await f.quickSend.reconcile(result.send.id);
  assert.equal(reconciled.send.status, 'uncertain');
  assert.equal(reconciled.send.recipients[0].status, 'uncertain');
  const jobs = f.execution.list().filter((job) => job.type === 'marketing.quick_send.reconcile');
  assert.equal(jobs.length, 1, 'no extra reconcile job is queued for a terminal result');
});

test('dry run requires approval, never calls a provider, and is logged as not sent', async (t) => {
  const f = await fixture(t);
  const input = { ...whatsappInput({ mode: 'single', customerIds: [7] }), mode: 'dry_run' };
  await assert.rejects(f.quickSend.send({ ...input, approvalFingerprint: 'b'.repeat(64) }, f.employeeId), /موافقة صريحة/);
  const { result } = await previewAndSend(f, input);
  assert.equal(result.sendAttempted, false);
  assert.equal(result.send.status, 'completed');
  assert.equal(result.send.mode, 'dry_run');
  assert.equal(result.send.recipients[0].status, 'dry_run');
  assert.equal(result.send.counts.dryRun, 1);
  assert.equal(f.whatsappCalls, 0);
  assertNoStoredAudienceOrCampaign(f);
});

test('invalid selections and truncated audiences are refused', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.quickSend.preview({ channel: 'whatsapp', audience: { mode: 'all' } }, f.employeeId), /غير مدعوم/);
  await assert.rejects(f.quickSend.preview({ channel: 'whatsapp', audience: { mode: 'single', customerIds: [7, 8] } }, f.employeeId), /عميل واحد/);
  await assert.rejects(f.quickSend.preview({ channel: 'whatsapp', audience: { mode: 'selected' } }, f.employeeId), /على الأقل/);
  await assert.rejects(f.quickSend.preview({ channel: 'whatsapp', audience: { mode: 'group', groupId: 999 }, message: { templateName: 'x', body: 'مرحبًا' } }, f.employeeId), /غير موجودة/);
  const truncatedStore = f.store.audienceQuery;
  f.store.audienceQuery = async (payload) => ({ ...(await truncatedStore(payload)), pagination: { page: 1, pageSize: 5, total: 9, pages: 2 } });
  await assert.rejects(f.quickSend.preview({ channel: 'whatsapp', audience: { mode: 'single', customerIds: [7] } }, f.employeeId), /اكتب نص الرسالة/);
  const truncated = await f.quickSend.preview({ channel: 'whatsapp', mode: 'live', audience: { mode: 'segment', segment: 'custom' }, message: { templateName: 'x', body: 'مرحبًا' } }, f.employeeId);
  assert.ok(truncated.readiness.blockers.includes('audience_truncated'), 'never silently send to a partial audience');
  f.store.audienceQuery = truncatedStore;
});

test('results log lists every operation with its counts', async (t) => {
  const f = await fixture(t);
  await previewAndSend(f, whatsappInput({ mode: 'selected', customerIds: [7, 8] }, { productId: 55 }));
  const [item] = f.quickSend.list();
  assert.equal(item.sendType, 'product');
  assert.equal(item.productId, 55);
  assert.equal(item.productName, 'ساعة ذكية');
  assert.equal(item.status, 'completed');
  assert.equal(item.counts.eligible, 2);
  assert.equal(item.approvedBy, f.employeeId);
  assert.equal(item.selectionMode, 'selected');
  assert.throws(() => f.quickSend.get(9999), /غير موجود/);
});
