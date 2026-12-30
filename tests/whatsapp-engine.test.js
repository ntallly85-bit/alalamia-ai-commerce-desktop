'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { Database } = require('../src/backend/db');
const { createMessagingService } = require('../src/backend/services/messaging');
const { createChannelsService, migrateChannelSecrets, isEncryptedChannelSecret } = require('../src/backend/services/channels');
const { createCartRecoveryService } = require('../src/campaigns');
const { createWhatsAppEngine } = require('../src/channels/whatsapp');

async function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-engine-'));
  const db = await new Database(dir, { forceSqlJs: true }).init();
  const events = { emit() {} };
  const logs = { info() {}, warn() {}, error() {} };
  const messaging = createMessagingService({ db, logs, events });
  const channels = createChannelsService({ db, key: Buffer.alloc(32, 1), logs, events });
  const cartRecovery = createCartRecoveryService({ db, logs });
  const bridgeCalls = [];
  const bridge = {
    async call(action, payload) {
      bridgeCalls.push({ action, payload });
      if (action === 'products.related') {
        return { products: [{ id: 101, name: 'شاحن سريع', price: 5000 }, { id: 102, name: 'كابل أصلي', price: 2000 }] };
      }
      return { ok: true, action, payload };
    }
  };
  const wa = createWhatsAppEngine({ db, channels, messaging, cartRecovery, bridge, logs, events });
  return { dir, db, messaging, channels, cartRecovery, wa, bridgeCalls, cleanup: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('webhook parser handles text, interactive, audio, image, referral, and statuses', async () => {
  const env = await makeEnv();
  try {
    const parsed = env.wa.parseWebhook({
      entry: [{
        changes: [{
          value: {
            metadata: { phone_number_id: '12345' },
            contacts: [{ wa_id: '967770000111', profile: { name: 'أحمد' } }],
            messages: [
              { id: 'm1', from: '967770000111', type: 'text', text: { body: 'مرحبا ref_abc12345' }, timestamp: '1700000000' },
              { id: 'm2', from: '967770000111', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'cod_confirm:77', title: 'تأكيد' } } },
              { id: 'm3', from: '967770000111', type: 'audio', audio: { id: 'aud_1', mime_type: 'audio/ogg', voice: true } },
              { id: 'm4', from: '967770000111', type: 'image', image: { id: 'img_1', mime_type: 'image/jpeg', caption: 'إيصال الكريمي 50000' } }
            ],
            statuses: [{ id: 'm1', recipient_id: '967770000111', status: 'read', timestamp: '1700000010' }]
          }
        }]
      }]
    });
    assert.equal(parsed.messages.length, 4);
    assert.equal(parsed.messages[0].referralCode, 'ref_abc12345');
    assert.equal(parsed.messages[1].interactiveId, 'cod_confirm:77');
    assert.equal(parsed.messages[2].mediaId, 'aud_1');
    assert.equal(parsed.messages[3].mediaId, 'img_1');
    assert.equal(parsed.statuses[0].status, 'read');
  } finally {
    env.cleanup();
  }
});

test('webhook signature verification validates X-Hub-Signature-256', async () => {
  const env = await makeEnv();
  try {
    const raw = JSON.stringify({ test: true });
    const secret = 'my-meta-secret';
    const good = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
    assert.equal(env.channels.verifyWebhookSignature(raw, good, secret), true);
    assert.equal(env.channels.verifyWebhookSignature(raw, 'sha256=deadbeef', secret), false);
  } finally {
    env.cleanup();
  }
});

test('compliance enforces 24h window, opt-in for marketing, and stop keyword', async () => {
  const env = await makeEnv();
  try {
    const phone = '967771112223';
    assert.equal(env.wa.compliance.isStopKeyword('إيقاف'), true);
    assert.equal(env.wa.compliance.isStopKeyword('STOP'), true);
    assert.equal(env.wa.compliance.canSend({ phone, messageType: 'text', category: 'service' }).reason, 'outside_24h_window');
    assert.equal(env.wa.compliance.canSend({ phone, messageType: 'template', category: 'marketing' }).reason, 'opt_in_required');
    env.wa.compliance.setOptIn(phone, true, { source: 'checkout' });
    assert.equal(env.wa.compliance.canSend({ phone, messageType: 'template', category: 'marketing' }).allowed, true);
    env.wa.compliance.setOptIn(phone, false, { source: 'stop_keyword' });
    assert.equal(env.wa.compliance.canSend({ phone, messageType: 'template', category: 'marketing' }).reason, 'opted_out');
  } finally {
    env.cleanup();
  }
});

test('sales core: COD confirm/cancel, loyalty, referral, bundles, flash sales', async () => {
  const env = await makeEnv();
  try {
    env.db.run("INSERT INTO store_orders (id, status, payment_status, amount, created_at, first_seen_at, updated_at, is_read) VALUES (901, 'pending', 'cod', 45000, ?, ?, ?, 0)", [new Date().toISOString(), new Date().toISOString(), new Date().toISOString()]);
    await env.wa.sales.initiateCodConfirmation({ orderId: 901, customerPhone: '967770000901', amount: 45000 });
    const cancelled = await env.wa.sales.handleCodResponse({ orderId: 901, action: 'cancel', reason: 'no_longer_needed' });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.stockReleased, true);
    assert.ok(env.bridgeCalls.some((c) => c.action === 'orders.cancel' && c.payload.order_id === 901));

    // Loyalty earn & redeem
    const earn = env.wa.sales.awardLoyaltyPoints({ phone: '967770000901', orderId: 901, amount: 50000 });
    assert.equal(earn.awarded, 500);
    const redeem = env.wa.sales.redeemLoyaltyPoints({ phone: '967770000901', points: 100 });
    assert.equal(redeem.balance, 400);
    assert.equal(redeem.discountAmount, 1000);

    // Referral flow
    const code = env.wa.sales.getOrCreateReferralCode('967770000100');
    assert.match(code, /^ref_[a-f0-9]{8}$/);
    assert.equal(env.wa.sales.trackReferral({ code, referredPhone: '967770000200' }).tracked, true);
    const reward = env.wa.sales.completeReferralOnFirstOrder({ referredPhone: '967770000200', orderId: 999 });
    assert.equal(reward.rewarded, true);
    assert.equal(reward.rewardPoints, 100);

    // Bundle CRUD
    const bundle = env.wa.sales.saveBundle({ name: 'حزمة الهاتف', items: [{ product_id: 1, qty: 1 }, { product_id: 2, qty: 1 }], bundlePrice: 12000, discountPercent: 15 });
    assert.equal(bundle.name, 'حزمة الهاتف');
    const added = await env.wa.sales.addBundleToCart(bundle.id, { phone: '967770000100' });
    assert.equal(added.ok, true);

    // Flash sale sweep
    const expired = env.wa.sales.saveFlashSale({ name: 'عرض سريع', productIds: [1], discountPercent: 20, endsAt: new Date(Date.now() - 1000).toISOString() });
    assert.equal(env.wa.sales.sweepFlashSales().stopped, 1);
    assert.equal(env.wa.sales.listFlashSales().find((s) => s.id === expired.id).status, 'expired');
  } finally {
    env.cleanup();
  }
});

test('experience AI: sentiment escalation, FAQ candidates, negotiation cap', async () => {
  const env = await makeEnv();
  try {
    const sent = env.wa.experience.analyzeSentiment('الخدمة سيئة جدا وانا غاضب اريد شكوى');
    assert.equal(sent.sentiment, 'negative');
    assert.equal(sent.shouldEscalate, true);
    assert.equal(sent.alert, '⚠️ عميل غاضب');

    // FAQ candidate deduplication by similarity
    env.wa.experience.recordFaqCandidate({ question: 'كم سعر التوصيل الى صنعاء؟' });
    const cand2 = env.wa.experience.recordFaqCandidate({ question: 'كم سعر التوصيل الى صنعاء' });
    assert.equal(cand2.ask_count, 2);
    const approved = env.wa.experience.approveFaqCandidate(cand2.id, { answer: 'التوصيل داخل صنعاء 1000 ريال.' });
    assert.equal(approved.approved, true);

    // Negotiation cap
    const okNeg = env.wa.experience.evaluateNegotiation({ conversationId: 50, phone: '967770000500', text: 'ممكن خصم 5%' });
    assert.equal(okNeg.triggered, true);
    assert.equal(okNeg.escalate, false);
    const overNeg = env.wa.experience.evaluateNegotiation({ conversationId: 50, phone: '967770000500', text: 'اريد خصم 25%' });
    assert.equal(overNeg.escalate, true);
  } finally {
    env.cleanup();
  }
});

test('operations & localization: A/B testing, payment receipts, dialect lexicon, CSV analytics', async () => {
  const env = await makeEnv();
  try {
    const exp = env.wa.operations.createExperiment({ name: 'Cart Test', templateA: 'cart_a', templateB: 'cart_b' });
    for (let i = 0; i < 10; i += 1) {
      env.wa.operations.recordExperimentEvent({ experimentId: exp.id, variant: 'A', phone: `967770001${i}`, eventType: 'sent' });
      env.wa.operations.recordExperimentEvent({ experimentId: exp.id, variant: 'B', phone: `967770002${i}`, eventType: 'sent' });
    }
    env.wa.operations.recordExperimentEvent({ experimentId: exp.id, variant: 'A', phone: '9677700010', eventType: 'converted', orderId: 1, revenue: 10000 });
    assert.equal(env.wa.operations.getExperiment(exp.id).winner, 'A');

    const guide = env.wa.localization.buildDialectInstruction('sanaani');
    assert.match(guide, /الصنعانية/);
    const pay = env.wa.localization.getPaymentInstructions('kuraimi', { orderId: 55, amount: 30000 });
    assert.equal(pay.buttons[0].title, 'أرسلت الإيصال');
    const receipt = await env.wa.localization.submitPaymentReceipt({ orderId: 55, customerPhone: '967770000555', gateway: 'kuraimi', ocrText: 'رقم المرجع KR-998877 المبلغ 30000' });
    assert.equal(receipt.extracted_amount, 30000);
    assert.equal(receipt.extracted_ref, 'KR-998877');

    const csv = env.wa.operations.exportAnalyticsCsv(30);
    assert.match(csv, /conversion_rate_percent/);
    assert.match(csv, /aov/);
  } finally {
    env.cleanup();
  }
});

test('security: channel secrets encrypted at rest, decrypted on read, and migration is idempotent', async () => {
  const env = await makeEnv();
  try {
    const ch = env.channels.createChannel({
      name: 'WA Main',
      type: 'whatsapp_cloud',
      status: 'active',
      config: {
        phoneNumberId: '999001',
        accessToken: 'EAAG_SECRET_TOKEN',
        appSecret: 'APP_SECRET_XYZ',
        verifyToken: 'VERIFY_TOKEN_123'
      }
    });

    // At rest in SQLite: must be enc:v1:... and NOT plaintext
    const rawRow = env.db.get('SELECT config FROM channels WHERE id = ?', [ch.id]);
    const stored = JSON.parse(rawRow.config);
    assert.equal(isEncryptedChannelSecret(stored.accessToken), true);
    assert.equal(isEncryptedChannelSecret(stored.appSecret), true);
    assert.equal(isEncryptedChannelSecret(stored.verifyToken), true);
    assert.ok(!rawRow.config.includes('EAAG_SECRET_TOKEN'));
    assert.ok(!rawRow.config.includes('APP_SECRET_XYZ'));
    assert.ok(!rawRow.config.includes('VERIFY_TOKEN_123'));

    // On read via channels service: must be decrypted plaintext
    const loaded = env.channels.getChannel(ch.id);
    assert.equal(loaded.config.accessToken, 'EAAG_SECRET_TOKEN');
    assert.equal(loaded.config.appSecret, 'APP_SECRET_XYZ');
    assert.equal(loaded.config.verifyToken, 'VERIFY_TOKEN_123');

    // Update preserves encryption
    env.channels.updateChannel(ch.id, {
      config: { ...loaded.config, accessToken: 'EAAG_NEW_TOKEN' }
    });
    const rawAfterUpdate = JSON.parse(env.db.get('SELECT config FROM channels WHERE id = ?', [ch.id]).config);
    assert.equal(isEncryptedChannelSecret(rawAfterUpdate.accessToken), true);
    assert.equal(env.channels.getChannel(ch.id).config.accessToken, 'EAAG_NEW_TOKEN');

    // Insert a legacy plaintext row and test idempotent migration
    env.db.run(
      'INSERT INTO channels (name, type, status, config, created_at) VALUES (?,?,?,?,?)',
      ['Legacy WA', 'whatsapp_cloud', 'active', JSON.stringify({ phoneNumberId: '111', accessToken: 'PLAIN_OLD', appSecret: 'PLAIN_SEC', verifyToken: 'PLAIN_VER' }), new Date().toISOString()]
    );
    const legacyId = env.db.lastId();
    const firstRun = migrateChannelSecrets(env.db, Buffer.alloc(32, 1));
    assert.equal(firstRun.migrated, 1);
    const afterFirst = env.db.get('SELECT config FROM channels WHERE id = ?', [legacyId]).config;
    assert.equal(isEncryptedChannelSecret(JSON.parse(afterFirst).accessToken), true);
    assert.equal(env.channels.getChannel(legacyId).config.accessToken, 'PLAIN_OLD');

    // Second run must be a no-op (never double-encrypts)
    const secondRun = migrateChannelSecrets(env.db, Buffer.alloc(32, 1));
    assert.equal(secondRun.migrated, 0);
    assert.equal(env.db.get('SELECT config FROM channels WHERE id = ?', [legacyId]).config, afterFirst);
  } finally {
    env.cleanup();
  }
});
