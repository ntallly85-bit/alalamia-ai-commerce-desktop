'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Database } = require('../src/backend/db');
const { createMessagingService } = require('../src/backend/services/messaging');
const { createChannelsService } = require('../src/backend/services/channels');
const { createCartRecoveryService } = require('../src/campaigns');
const { createWhatsAppEngine } = require('../src/channels/whatsapp');

async function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-loc-'));
  const db = await new Database(dir, { forceSqlJs: true }).init();
  const events = { emit() {} };
  const logs = { info() {}, warn() {}, error() {} };
  const messaging = createMessagingService({ db, logs, events });
  const channels = createChannelsService({ db, key: Buffer.alloc(32, 3), logs, events });
  const cartRecovery = createCartRecoveryService({ db, logs });
  const wa = createWhatsAppEngine({ db, channels, messaging, cartRecovery, logs, events, bridge: null });
  return { dir, db, messaging, channels, wa, cleanup: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('arabic_dialects table is seeded and supports detectDialect & normalizeDialectTerms', async () => {
  const env = await makeEnv();
  try {
    const dialects = env.wa.localization.listDialects();
    assert.ok(dialects.length >= 5);
    assert.ok(dialects.some((d) => d.code === 'sanaani'));
    assert.ok(dialects.some((d) => d.code === 'adeni'));

    assert.equal(env.wa.localization.detectDialect('اشتي اعرف بشكم الشاحن ذلحين'), 'sanaani');
    assert.equal(env.wa.localization.detectDialect('ابي اعرف وين الطلب الحين'), 'gulf');
    assert.equal(env.wa.localization.detectDialect('عايز اعرف بكام دلوقتي'), 'egyptian');

    const norm = env.wa.localization.normalizeDialectTerms('اشتي اعرف بشكم');
    assert.match(norm.text, /أريد/);
    assert.match(norm.text, /بكم السعر/);
    assert.equal(norm.detectedDialect, 'sanaani');
    assert.ok(norm.hints.length >= 2);
  } finally {
    env.cleanup();
  }
});

test('payment_methods table is backfilled from settings and editable', async () => {
  const env = await makeEnv();
  try {
    const methods = env.wa.localization.listPaymentMethods();
    assert.ok(methods.some((m) => m.code === 'kuraimi'));
    assert.ok(methods.some((m) => m.code === 'amqi'));
    assert.ok(methods.some((m) => m.code === 'jawali'));
    assert.ok(methods.some((m) => m.code === 'bank'));

    // Backfill again must be idempotent
    const second = env.wa.localization.backfillPaymentMethodsFromSettings();
    assert.equal(second.migrated, 0);

    env.wa.localization.savePaymentMethod({
      code: 'kuraimi',
      label: 'الكريمي حاسب',
      accountName: 'شركة العالمية',
      accountNumber: '123456789',
      enabled: true
    });
    const instr = env.wa.localization.getPaymentInstructions('kuraimi', { orderId: 77, amount: 25000 });
    assert.match(instr.text, /123456789/);
    assert.equal(instr.buttons[0].id, 'receipt_upload:kuraimi:77');
  } finally {
    env.cleanup();
  }
});

test('awaiting_receipt captures image with NO caption and clears waiting state', async () => {
  const env = await makeEnv();
  try {
    const ch = env.channels.createChannel({ name: 'WA', type: 'whatsapp_cloud', status: 'active', config: { phoneNumberId: '1', accessToken: 't', appSecret: 's' } });
    const customer = env.messaging.upsertCustomer({ name: 'علي', phone: '967770000777', channelId: ch.id });
    const conv = env.messaging.findOrCreateConversation({ customerId: customer.id, channelId: ch.id });

    // Customer taps "أرسلت الإيصال"
    const tap = await env.wa.preProcessInbound({
      channel: ch,
      conversation: conv,
      savedMessage: null,
      message: { from: '967770000777', type: 'interactive', interactiveId: 'receipt_upload:kuraimi:505', text: 'أرسلت الإيصال' }
    });
    assert.equal(tap.intercepted, true);

    // Customer sends image with NO caption
    const imgRes = await env.wa.preProcessInbound({
      channel: ch,
      conversation: conv,
      savedMessage: null,
      message: { from: '967770000777', type: 'image', mediaId: 'img_no_caption_1', caption: '', text: '[صورة]' }
    });
    assert.equal(imgRes.intercepted, true);
    assert.equal(imgRes.receipt.order_id, 505);
    assert.equal(imgRes.receipt.gateway, 'kuraimi');

    // Waiting state cleared
    const freshConv = env.db.get('SELECT awaiting_receipt_gateway, awaiting_receipt_order_id FROM conversations WHERE id = ?', [conv.id]);
    assert.equal(freshConv.awaiting_receipt_gateway, null);
    assert.equal(freshConv.awaiting_receipt_order_id, null);
  } finally {
    env.cleanup();
  }
});

test('payment_receipts: exact match marks order paid; mismatch flags diff without marking paid', async () => {
  const env = await makeEnv();
  try {
    const ts = new Date().toISOString();
    env.db.run(
      "INSERT INTO store_orders (id, status, payment_status, amount, created_at, first_seen_at, updated_at, is_read) VALUES (7001, 'pending', 'unpaid', 30000, ?, ?, ?, 0)",
      [ts, ts, ts]
    );
    env.db.run(
      "INSERT INTO store_orders (id, status, payment_status, amount, created_at, first_seen_at, updated_at, is_read) VALUES (7002, 'pending', 'unpaid', 50000, ?, ?, ?, 0)",
      [ts, ts, ts]
    );

    // Matched receipt
    const matched = await env.wa.localization.submitPaymentReceipt({
      orderId: 7001,
      customerPhone: '967770007001',
      gateway: 'kuraimi',
      mediaId: 'img_ok',
      ocrText: 'رقم المرجع KR-111 المبلغ 30000'
    });
    assert.equal(matched.amount_matched, 1);
    assert.equal(matched.match_diff, 0);
    assert.equal(matched.status, 'matched');
    assert.equal(env.db.get('SELECT payment_status FROM store_orders WHERE id = 7001').payment_status, 'paid');

    // Mismatched receipt
    const mismatch = await env.wa.localization.submitPaymentReceipt({
      orderId: 7002,
      customerPhone: '967770007002',
      gateway: 'amqi',
      mediaId: 'img_bad',
      ocrText: 'رقم المرجع AM-222 المبلغ 42000'
    });
    assert.equal(mismatch.amount_matched, 0);
    assert.equal(mismatch.match_diff, -8000);
    assert.equal(mismatch.status, 'mismatch');
    assert.equal(env.db.get('SELECT payment_status FROM store_orders WHERE id = 7002').payment_status, 'unpaid');

    // Manual review approves mismatch -> updates order payment_status to paid
    const reviewed = await env.wa.localization.reviewPaymentReceipt(mismatch.id, { status: 'verified', reviewedBy: 1 });
    assert.equal(reviewed.status, 'verified');
    assert.equal(env.db.get('SELECT payment_status FROM store_orders WHERE id = 7002').payment_status, 'paid');
  } finally {
    env.cleanup();
  }
});

test('sendPaymentRequest: <=3 gateways uses buttons, >3 uses list; pay_<code> and receipt_sent handlers work', async () => {
  const env = await makeEnv();
  try {
    const ch = env.channels.createChannel({ name: 'WA', type: 'whatsapp_cloud', status: 'active', config: { phoneNumberId: '1', accessToken: 't', appSecret: 's' } });
    const customer = env.messaging.upsertCustomer({ name: 'سعيد', phone: '967770000888', channelId: ch.id });
    const conv = env.messaging.findOrCreateConversation({ customerId: customer.id, channelId: ch.id });

    // Disable bank -> 3 active gateways -> Quick Reply Buttons
    env.db.run("UPDATE payment_methods SET enabled = 0 WHERE code = 'bank'");
    env.wa.localization.savePaymentMethod({ code: 'kuraimi', label: 'الكريمي', accountName: 'العالمية', accountNumber: '777111222', priority: 1, enabled: true });
    const req3 = await env.wa.localization.sendPaymentRequest({ id: 801, amount: 15000, currency: 'YER' }, '967770000888', { conversationId: conv.id });
    assert.equal(req3.mode, 'buttons');
    assert.equal(req3.buttons.length, 3);
    assert.equal(req3.buttons[0].id, 'pay_kuraimi');
    assert.equal(env.db.get('SELECT awaiting_receipt_order_id FROM conversations WHERE id = ?', [conv.id]).awaiting_receipt_order_id, 801);

    // Enable bank + add one more -> 5 active gateways -> List Message
    env.db.run("UPDATE payment_methods SET enabled = 1 WHERE code = 'bank'");
    env.wa.localization.savePaymentMethod({ code: 'floosak', label: 'فلوسك', accountName: 'العالمية', accountNumber: '770099', priority: 5, enabled: true });
    const req5 = await env.wa.localization.sendPaymentRequest({ id: 802, amount: 25000, currency: 'YER' }, '967770000888', { conversationId: conv.id });
    assert.equal(req5.mode, 'list');
    assert.equal(req5.rows.length, 5);

    // Customer presses pay_kuraimi -> returns account number + receipt_sent button
    const payAction = await env.wa.handleInteractiveAction({ channel: ch, phone: '967770000888', interactiveId: 'pay_kuraimi', conversationId: conv.id });
    assert.equal(payAction.handled, true);
    assert.match(payAction.replyText, /777111222/);
    assert.equal(payAction.buttons[0].id, 'receipt_sent');
    assert.equal(env.db.get('SELECT awaiting_receipt_gateway FROM conversations WHERE id = ?', [conv.id]).awaiting_receipt_gateway, 'kuraimi');

    // Customer presses receipt_sent
    const sentAction = await env.wa.handleInteractiveAction({ channel: ch, phone: '967770000888', interactiveId: 'receipt_sent', conversationId: conv.id });
    assert.equal(sentAction.handled, true);
    assert.equal(sentAction.replyText, 'أرسل صورة الإيصال الآن');
  } finally {
    env.cleanup();
  }
});
