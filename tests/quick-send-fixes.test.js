'use strict';

// Regression coverage for legacy/older bridge responses:
// - A bridge that ignores filters.rules still gets local rule enforcement.
// - Rows without provenance/data_status stay unverified; live quick send needs
//   an explicit acknowledgement and the audit keeps the real unverified status.
// - Free-text channels receive the message rendered for each recipient.
// Mock bridge and mock providers only; nothing is sent for real.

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
const { createMarketingPreflightService } = require('../src/backend/services/marketing-preflight');
const { createQuickSendService } = require('../src/backend/services/quick-send');

function row({ key, customerId, name, phone = '+96770000000', spent = 100, guest = false }) {
  return {
    customer_key: key, customer_id: guest ? null : customerId, name, phone: phone === null ? null : `${phone}${customerId || ''}`, is_guest: guest,
    orders_count: 1, total_spent: spent, last_order_at: '2026-12-01T10:00:00Z', product_ids: [55], category_ids: [3],
    channels: { firebase: false, whatsapp: true, sms: true }, exclusions: {},
    opt_out: { status: 'unknown', source: null, changed_at: null }
    // No provenance/data_status: exactly what the deployed Laravel module returns.
  };
}
const ROWS = [row({ key: 'user:1', customerId: 1, name: 'أحمد', spent: 500 }), row({ key: 'user:2', customerId: 2, name: 'سارة', spent: 100 }), row({ key: 'user:3', customerId: 3, name: 'خالد', spent: 300 })];

async function fixture(t, { rulesIgnoredByServer = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-fixes-'));
  const db = await new Database(dir).init();
  const logs = { info() {}, warn() {}, error() {} };
  const events = new EventEmitter();
  const channels = createChannelsService({ db, key: 'test-key', logs, events });
  channels.createChannel({ name: 'SMS', type: 'sms', status: 'active', config: {} });
  const seen = [];
  const dispatched = [];
  const store = {
    async audienceQuery(payload) {
      seen.push(payload);
      let rows = ROWS.slice();
      if (payload.mode === 'specific') {
        const ids = new Set((payload.customer_ids || []).map(Number));
        rows = rows.filter((item) => ids.has(item.customer_id));
      }
      const size = Number(payload.page_size) || 1000;
      const total = rows.length;
      rows = rows.slice(0, size);
      return { recipients: rows, summary: { total: rows.length }, pagination: { page: 1, pageSize: size, total, pages: 1 } };
    },
    async getProduct(id) { return { product: { id: Number(id), name: 'ساعة', unit_price: 120, currency: 'USD', current_stock: 3, status: 'active' } }; }
  };
  const capabilities = {
    dispatch: (payload) => { dispatched.push(payload); return { commandId: `cmd-${dispatched.length}`, deviceId: payload.deviceId, deviceName: 'هاتف' }; },
    getCommand: () => ({ status: 'succeeded', result: { ok: true, data: { messageId: 'sms-1', delivery: 'dispatched', sent: true } }, error: null }),
    cancelCommand() {}
  };
  const adapters = createChannelAdapterRegistry({ channels, store, fcmSender: { liveEnabled: false, mode: 'mock' }, logs, db, getCapabilities: () => capabilities, fetchImpl: async () => ({ ok: true, json: async () => ({ messages: [{ id: 'wamid.1' }] }) }) });
  adapters.get('sms').waitMilliseconds = () => 0;
  const audience = createAudienceService({ db, store, logs });
  const preflight = createMarketingPreflightService({ db, audience, adapters, store, logs });
  const quickSend = createQuickSendService({ db, audience, preflight, adapters, logs });
  const nowIso = new Date().toISOString();
  db.run(`INSERT INTO android_devices (device_uuid, device_name, platform, status, approval_status, registered_at, last_seen_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`, ['android-qs-fix', 'هاتف', 'android', 'active', 'approved', nowIso, nowIso, nowIso, nowIso]);
  const employeeId = Number(db.get("SELECT id FROM employees WHERE username='admin'").id);
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { db, channels, adapters, audience, preflight, quickSend, employeeId, seen, dispatched, rulesIgnoredByServer, count: (table) => Number(db.get(`SELECT COUNT(*) AS n FROM ${table}`).n) };
}

const smsInput = (extra = {}) => ({ channel: 'sms', mode: 'live', audience: { mode: 'segment', segment: 'custom' }, message: { body: 'مرحبًا {{name}}' }, ...extra });

test('audience rules are enforced locally when the Laravel response ignores them', async (t) => {
  const f = await fixture(t);
  const gte = await f.audience.build({ mode: 'all', rules: { operator: 'AND', conditions: [{ field: 'total_spent', operator: 'gte', value: 300 }] } });
  assert.deepEqual(gte.items.map((item) => item.customerKey).sort(), ['user:1', 'user:3']);
  assert.equal(gte.summary.matchingTotal, 2);
  assert.equal(gte.summary.rulesAppliedLocally, true);
  assert.equal(f.seen[0].filters.rules.conditions[0].field, 'total_spent', 'rules are still sent to Laravel');

  const or = await f.audience.build({ mode: 'all', rules: { operator: 'OR', conditions: [{ field: 'total_spent', operator: 'lte', value: 100 }, { field: 'name', operator: 'contains', value: 'خا' }] } });
  assert.deepEqual(or.items.map((item) => item.customerKey).sort(), ['user:2', 'user:3']);

  const bought = await f.audience.build({ mode: 'all', rules: { operator: 'AND', conditions: [{ field: 'product_ids', operator: 'bought', value: 99 }] } });
  assert.equal(bought.items.length, 0);
  assert.equal(bought.summary.matchingTotal, 0);

  const none = await f.audience.build({ mode: 'all', rules: { operator: 'AND', conditions: [{ field: 'total_spent', operator: 'gte', value: 99999999 }] } });
  assert.equal(none.items.length, 0, 'an impossible condition must not return the unfiltered list');

  await assert.rejects(f.audience.build({ mode: 'all', rules: { conditions: [{ field: 'not_a_field', operator: 'eq', value: 1 }] } }), /حقل شرط الجمهور غير معروف/);

  const plain = await f.audience.build({ mode: 'all' });
  assert.equal(plain.summary.rulesAppliedLocally, undefined);
  assert.equal(plain.items.length, 3);
});

test('unverified source rows: live quick send needs an explicit acknowledgement recorded in the log', async (t) => {
  const f = await fixture(t);
  const base = smsInput();
  const plain = await f.quickSend.preview(base, f.employeeId);
  assert.equal(plain.eligibleCount, 0);
  assert.equal(plain.excluded.data_unverified, 3);
  assert.ok(plain.readiness.blockers.includes('audience_data_unverified'));
  assert.equal(plain.readiness.requiresDataAcknowledgement, true);
  assert.equal(plain.storedAudience, false);

  const acked = await f.quickSend.preview({ ...base, acknowledgeDataStatus: true }, f.employeeId);
  assert.notEqual(acked.previewHash, plain.previewHash, 'the acknowledgement changes the approval fingerprint');
  assert.equal(acked.eligibleCount, 3);
  assert.equal(acked.readiness.ready, true);
  assert.equal(acked.readiness.dataStatusAcknowledged, true);
  assert.deepEqual(acked.readiness.dataStatusBlockers, ['audience_data_unverified']);
  assert.equal(f.dispatched.length, 0, 'preview never sends');
  assert.equal(f.count('quick_sends'), 0, 'preview writes no operation');

  // Dropping the acknowledgement changes the fingerprint: the approved hash no longer matches.
  await assert.rejects(f.quickSend.send({ ...base, confirm: true, approvalFingerprint: acked.previewHash }, f.employeeId), /تغيّر المستلمون/);
  // Acknowledging without a matching approved preview is rejected too.
  await assert.rejects(f.quickSend.send({ ...base, acknowledgeDataStatus: true, confirm: true, approvalFingerprint: plain.previewHash }, f.employeeId), /تغيّر المستلمون/);
  // Without any acknowledgement every row is excluded, so nothing is eligible.
  await assert.rejects(f.quickSend.send({ ...base, confirm: true, approvalFingerprint: plain.previewHash }, f.employeeId), /بيانات المصدر غير متحققة/);
  assert.equal(f.dispatched.length, 0);

  const result = await f.quickSend.send({ ...base, acknowledgeDataStatus: true, confirm: true, approvalFingerprint: acked.previewHash }, f.employeeId);
  if (result.send.status === 'awaiting_channel') assert.equal((await f.quickSend.reconcile(result.send.id)).send.status, 'completed');
  assert.equal(f.quickSend.get(result.send.id).status, 'completed');
  assert.equal(result.send.result.dataStatusAcknowledged, true);
  const final = f.quickSend.get(result.send.id);
  assert.equal(final.result.dataStatusAcknowledged, true);
  assert.equal(final.recipients.every((entry) => entry.status === 'sent' && entry.source.dataStatus === 'unverified'), true, 'audit keeps the real (unverified) status');
  for (const table of ['audience_snapshots', 'audience_snapshot_members', 'audience_groups', 'marketing_preflights', 'marketing_tasks']) assert.equal(f.count(table), 0, `${table} stays empty`);
});

test('SMS and WhatsApp free text use the message rendered for each recipient', async (t) => {
  const f = await fixture(t);
  f.channels.createChannel({ name: 'WA', type: 'whatsapp_cloud', status: 'active', config: { phoneNumberId: '1', accessToken: 't', allowFreeText: true } });
  const whatsappBodies = [];
  f.adapters.get('whatsapp').fetchImpl = async (url, options) => { whatsappBodies.push(JSON.parse(options.body).text.body); return { ok: true, json: async () => ({ messages: [{ id: 'wamid.1' }] }) }; };
  for (const channel of ['sms', 'whatsapp']) {
    const input = { channel, mode: 'live', audience: { mode: 'selected', customerIds: [1, 2] }, message: { body: 'مرحبًا {{name}}، عرض اليوم' }, acknowledgeDataStatus: true };
    const preview = await f.quickSend.preview(input, f.employeeId);
    const sent = await f.quickSend.send({ ...input, confirm: true, approvalFingerprint: preview.previewHash }, f.employeeId);
    assert.ok(['completed', 'awaiting_channel'].includes(sent.send.status), channel);
    if (sent.send.status === 'awaiting_channel') assert.equal((await f.quickSend.reconcile(sent.send.id)).send.status, 'completed', 'phone results are read, never re-sent');
  }
  assert.deepEqual(f.dispatched.map((item) => item.params.text), ['مرحبًا أحمد، عرض اليوم', 'مرحبًا سارة، عرض اليوم']);
  assert.deepEqual(whatsappBodies, ['مرحبًا أحمد، عرض اليوم', 'مرحبًا سارة، عرض اليوم']);
  const log = f.quickSend.get(1);
  assert.equal(log.recipients[0].renderedText, 'مرحبًا أحمد، عرض اليوم', 'the log stores the rendered text actually sent');
});

test('a full page cannot be proven complete: the truncated audience blocks the send', async (t) => {
  const f = await fixture(t);
  const preview = await f.quickSend.preview({ ...smsInput({ pageSize: 2 }), acknowledgeDataStatus: true }, f.employeeId);
  assert.equal(preview.audience.fetched, 2);
  assert.equal(preview.audience.total, 3);
  assert.ok(preview.readiness.blockers.includes('audience_truncated'));
  assert.equal(preview.readiness.ready, false);
});
