'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Database } = require('../src/backend/db');
const { createAudienceService } = require('../src/backend/services/audience');
const { createReminderService } = require('../src/backend/services/reminders');
const { createEventsService } = require('../src/backend/services/events');
const { createMarketingPreflightService } = require('../src/backend/services/marketing-preflight');
const { createMarketingTasksService } = require('../src/backend/services/marketing-tasks');
const { createTemplateService } = require('../src/backend/services/templates');

const logs = { info() {}, warn() {}, error() {} };

function tempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketing-real-data-'));
  const db = new Database(dir);
  return db.init().then((value) => { t.after(() => { value.close(); fs.rmSync(dir, { recursive: true, force: true }); }); return value; });
}

test('audience rules are sent to Laravel and provenance is preserved, never invented', async (t) => {
  const db = await tempDb(t);
  let payloadSeen = null;
  const store = {
    async audienceQuery(payload) {
      payloadSeen = payload;
      return {
        source: 'Laravel users/orders/order_details/products/carts',
        generated_at: '2026-12-14T10:00:00Z',
        recipients: [{
          customer_key: 'user:7', customer_id: 7, name: 'عميل حقيقي', phone: '+967700000007', is_guest: false,
          orders_count: 3, total_spent: 450, last_order_at: '2026-12-01T10:00:00Z',
          product_ids: [101], product_names: ['منتج'], category_ids: [5],
          channels: { firebase: true, whatsapp: true, sms: true }, exclusions: {},
          provenance: { source_system: 'Laravel', source_record_id: 'user:7', source_reference: 'users/7', fetched_at: '2026-12-14T10:00:00Z', verified_at: '2026-12-14T10:00:00Z', data_status: 'verified' }
        }],
        summary: { total: 1, registered: 1, guests: 0, duplicates: 0, invalid_phones: 0 }
      };
    }
  };
  const audience = createAudienceService({ db, store, logs });
  const result = await audience.build({ mode: 'product_buyers', productId: 101, rules: { operator: 'AND', conditions: [{ field: 'total_spent', operator: 'gte', value: 400 }] } });
  assert.equal(payloadSeen.mode, 'all');
  assert.equal(payloadSeen.filters.product_id, 101);
  assert.equal(payloadSeen.filters.rules.operator, 'AND');
  assert.equal(result.items[0].provenance.data_status, 'verified');
  assert.equal(result.items[0].provenance.source_reference, 'users/7');
  assert.equal(result.summary.dataStatus.verified, 1);
});

test('audience pagination keeps matching totals and saved segment/group criteria', async (t) => {
  const db = await tempDb(t);
  const payloads = [];
  const store = {
    async audienceQuery(payload) {
      payloads.push(payload);
      return {
        source: 'Laravel', generated_at: '2026-12-14T10:00:00Z', recipients: [],
        summary: { total: 0, registered: 0, guests: 0, duplicates: 0, invalid_phones: 0, total_matching: 25 },
        pagination: { page: payload.page || 1, pageSize: payload.page_size || 1000, total: 25, pages: 25 }
      };
    }
  };
  const audience = createAudienceService({ db, store, logs });
  const page = await audience.build({ mode: 'all', pageSize: 1 });
  assert.equal(page.summary.pageCount, 0);
  assert.equal(page.summary.matchingTotal, 25);
  assert.equal(page.pagination.total, 25);

  await audience.build({ mode: 'segment', segment: 'vip' });
  assert.equal(payloads[1].filters.spend_min, 100000);

  const group = audience.saveGroup({
    name: 'مشترون متكررون',
    kind: 'dynamic',
    criteria: {
      mode: 'all',
      filters: { orders_min: 3 },
      rules: { operator: 'OR', conditions: [{ field: 'total_spent', operator: 'gte', value: 500 }] }
    }
  });
  await audience.build({ mode: 'group', groupId: group.id });
  assert.equal(payloads[2].filters.orders_min, 3);
  assert.equal(payloads[2].filters.rules.operator, 'OR');
});

test('unverified audience rows block preflight and change the snapshot fingerprint', async (t) => {
  const db = await tempDb(t);
  let phone = '+967700000007';
  const store = {
    async audienceQuery() {
      return {
        source: 'Laravel', generated_at: '2026-12-14T10:00:00Z',
        recipients: [{
          customer_key: 'user:7', customer_id: 7, name: 'عميل', phone, is_guest: false,
          orders_count: 1, total_spent: 100, channels: { sms: true }, exclusions: {},
          provenance: { source_system: 'Laravel', source_record_id: 'user:7', data_status: 'unverified' }
        }],
        summary: { total: 1, registered: 1, guests: 0, duplicates: 0, invalid_phones: 0, total_matching: 1 },
        pagination: { page: 1, pageSize: 1000, total: 1, pages: 1 }
      };
    }
  };
  const adapters = {
    get() {
      return { label: 'SMS', status: () => ({ configured: true, status: 'ready', errors: [] }), validate: () => ({ ok: true, errors: [] }) };
    }
  };
  const audience = createAudienceService({ db, store, logs });
  const preflight = createMarketingPreflightService({ db, audience, adapters, store, logs });
  const first = await audience.build({ mode: 'all' });
  assert.equal(first.provenance.data_status, 'unverified');
  const report = await preflight.build({ audience: first, channel: 'sms', message: { body: 'مرحبًا {{name}}' } });
  assert.equal(report.readiness.ready, false);
  assert.ok(report.readiness.blockers.includes('audience_data_unverified'));

  phone = '+967700000099';
  const second = await audience.build({ mode: 'all' });
  assert.notEqual(second.fingerprint, first.fingerprint);
});

test('reminder evaluation uses real candidate references and reports unavailable sources honestly', async (t) => {
  const db = await tempDb(t);
  let payloadSeen = null;
  const store = {
    async reminderCandidates(payload) {
      payloadSeen = payload;
      if (payload.type === 'back_in_stock') return { type: payload.type, data_status: 'unavailable', reason: 'stock_history_unavailable', candidates: [], summary: { total: 0, eligible: 0, excluded: 0 }, source: 'Laravel' };
      return {
        type: payload.type, data_status: 'verified', source: 'Laravel orders/order_details/users/products',
        summary: { total: 2, eligible: 1, excluded: 1 },
        candidates: [
          { customer_key: 'user:7', customer_id: 7, name: 'عميل', phone: '+967700000007', source_record_id: '88', source_reference: 'orders/88/order_details/product/101', data_status: 'verified', eligible: true, channels: { sms: true, whatsapp: true }, opt_out: { status: 'unknown' }, evidence: { product_id: 101, product_name: 'منتج', last_purchased_at: '2026-10-01T10:00:00Z' }, provenance: { source_system: 'Laravel', source_record_id: '88', source_reference: 'orders/88/order_details', fetched_at: '2026-12-14T10:00:00Z', verified_at: '2026-12-14T10:00:00Z', data_status: 'verified' } },
          { customer_key: 'user:8', customer_id: 8, name: 'عميل بلا هاتف', phone: null, source_record_id: '89', source_reference: 'orders/89/order_details/product/101', data_status: 'verified', eligible: false, exclusion_reason: 'phone_invalid', channels: { sms: false, whatsapp: false }, evidence: { product_id: 101 }, provenance: { source_system: 'Laravel', source_record_id: '89', source_reference: 'orders/89/order_details', data_status: 'verified' } }
        ]
      };
    }
  };
  const reminders = createReminderService({ db, store, logs });
  const saved = reminders.save({ name: 'إعادة شراء', type: 'product_repurchase', channel: 'sms', params: { productId: 101, daysSincePurchase: 30 }, message: { body: 'مرحبًا {{name}}' } });
  const evaluation = await reminders.evaluate(saved.id);
  assert.equal(payloadSeen.product_id, 101);
  assert.equal(payloadSeen.days_since_purchase, 30);
  assert.equal(evaluation.dataStatus, 'verified');
  assert.equal(evaluation.summary.eligible, 1);
  const rows = reminders.candidateRows(saved.id);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].provenance.source_reference, 'orders/88/order_details/product/101');
  assert.equal(rows[0].evidence.channels.sms, true);
  assert.equal(rows[1].eligible, false);
  assert.equal(rows[1].exclusionReason, 'phone_invalid');

  const stock = reminders.save({ name: 'عودة مخزون', type: 'back_in_stock', channel: 'sms', message: { body: 'عاد {{product_name}}' } });
  const unavailable = await reminders.evaluate(stock.id);
  assert.equal(unavailable.dataStatus, 'unavailable');
  assert.equal(unavailable.reason, 'stock_history_unavailable');
  assert.equal(unavailable.candidates.length, 0);
});

test('reminder chain prepares an independent approved task from real candidates without sending', async (t) => {
  const db = await tempDb(t);
  const store = {
    async reminderCandidates() {
      return {
        type: 'product_repurchase', data_status: 'verified', source: 'Laravel orders/order_details/users/products',
        summary: { total: 1, eligible: 1, excluded: 0 },
        candidates: [{
          customer_key: 'user:7', customer_id: 7, name: 'عميل حقيقي', phone: '+967700000007',
          source_record_id: '88', source_reference: 'orders/88/order_details/product/101', data_status: 'verified', eligible: true,
          channels: { sms: true, whatsapp: true, firebase: false }, opt_out: { status: 'unknown', source: null, changed_at: null },
          evidence: { product_id: 101, product_name: 'منتج حقيقي', last_purchased_at: '2026-10-01T10:00:00Z', unit_price: 50 },
          provenance: { source_system: 'Laravel', source_record_id: '88', source_reference: 'orders/88/order_details', fetched_at: '2026-12-14T10:00:00Z', verified_at: '2026-12-14T10:00:00Z', data_status: 'verified' }
        }]
      };
    }
  };
  const adapters = {
    get() {
      return {
        label: 'SMS Android', status: () => ({ configured: true, status: 'ready', errors: [] }), validate: () => ({ ok: true, errors: [] }),
        async sendBatch() { throw new Error('tests must not send'); }
      };
    }
  };
  const preflight = createMarketingPreflightService({ db, adapters, store, logs });
  const execution = { enqueue() { throw new Error('tests must not queue'); } };
  const marketingTasks = createMarketingTasksService({ db, execution, scheduler: null, audience: null, preflight, adapters, logs });
  const reminders = createReminderService({ db, store, preflight, marketingTasks, logs });
  const saved = reminders.save({ name: 'إعادة شراء', type: 'product_repurchase', channel: 'sms', params: { productId: 101, daysSincePurchase: 30 }, message: { body: 'مرحبًا {{name}}، نذكرك بمنتج {{product_name}} من طلبك في {{last_purchased_at}}.' } });
  const prepared = await reminders.prepareTask(saved.id, { mode: 'dry_run' });
  assert.equal(prepared.task.serviceType, 'reminder');
  assert.equal(prepared.task.reminderId, saved.id);
  assert.equal(prepared.task.recipients.length, 1);
  assert.equal(prepared.task.recipients[0].phone, '+967700000007');
  assert.equal(prepared.task.status, 'awaiting_approval');
  assert.equal(prepared.preflight.eligibleCount, 1);
  assert.equal(prepared.evaluation.dataStatus, 'verified');
});

test('event import stores source provenance and requires an explicit confirmation before a campaign', async (t) => {
  const db = await tempDb(t);
  const server = http.createServer((request, response) => {
    if (request.url !== '/events.ics') { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { 'content-type': 'text/calendar; charset=utf-8' });
    response.end('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:official-1\r\nSUMMARY:مناسبة رسمية\r\nDTSTART;VALUE=DATE:20261220\r\nDTEND;VALUE=DATE:20261221\r\nURL:https://example.gov.sa/events/official-1\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const events = createEventsService({ db, logs, allowPrivateSources: true });
  const source = events.saveSource({ sourceKey: 'official_test', name: 'جهة رسمية', url: `http://127.0.0.1:${server.address().port}/events.ics`, kind: 'ics', country: 'SA', verificationLevel: 'official', defaultType: 'national' });
  const imported = await events.importSource(source.id);
  assert.equal(imported.imported, 1);
  const [event] = events.list({ country: 'SA' });
  assert.equal(event.dateStatus, 'pending_confirmation');
  assert.equal(event.sourceUrl, 'https://example.gov.sa/events/official-1');
  assert.equal(event.provenance.data_status, 'pending_confirmation');
  assert.throws(() => events.assertCampaignAllowed(event.id), /غير مؤكدة/);
  const confirmed = events.confirmEvent(event.id, { sourceUrl: 'https://example.gov.sa/events/official-1' });
  assert.equal(confirmed.dateStatus, 'confirmed');
  assert.equal(confirmed.provenance.data_status, 'verified');
  assert.equal(events.assertCampaignAllowed(event.id).id, event.id);
});

test('event import never trusts a non-http source URL from a feed', async (t) => {
  const db = await tempDb(t);
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/calendar; charset=utf-8' });
    response.end('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:unsafe-1\r\nSUMMARY:مناسبة غير آمنة\r\nDTSTART;VALUE=DATE:20261220\r\nURL:javascript:alert(1)\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const events = createEventsService({ db, logs, allowPrivateSources: true });
  const sourceUrl = `http://127.0.0.1:${server.address().port}/events.ics`;
  const source = events.saveSource({ sourceKey: 'unsafe_test', name: 'مصدر اختبار', url: sourceUrl, kind: 'ics', defaultType: 'custom' });
  await events.importSource(source.id);
  const [event] = events.list();
  assert.equal(event.sourceUrl, sourceUrl);
});

test('message templates store only admin content and expose real variables', async (t) => {
  const db = await tempDb(t);
  const templates = createTemplateService({ db });
  const saved = templates.save({ templateKey: 'repurchase_sms', name: 'إعادة شراء', channel: 'sms', body: 'مرحبًا {{name}}، المنتج {{product_name}} من طلبك في {{last_purchased_at}}.' });
  assert.deepEqual(saved.variables, ['name', 'product_name', 'last_purchased_at']);
  assert.equal(templates.getByKey('repurchase_sms').id, saved.id);
  assert.equal(templates.list({ channel: 'sms' }).length, 1);
  const updated = templates.save({ templateKey: 'repurchase_sms', name: 'إعادة شراء محدث', channel: 'sms', body: 'مرحبًا {{name}}' });
  assert.equal(updated.name, 'إعادة شراء محدث');
  assert.deepEqual(updated.variables, ['name']);
  const updatedById = templates.save({ id: saved.id, name: 'إعادة شراء بالمعرف' });
  assert.equal(updatedById.id, saved.id);
  assert.equal(updatedById.name, 'إعادة شراء بالمعرف');
  assert.equal(updatedById.body, updated.body);
});
