'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Database } = require('../src/backend/db');
const { createCartRecoveryService } = require('../src/campaigns');

async function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-cart-'));
  const db = await new Database(dir).init();
  try {
    await fn(db);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('webhook ingests abandoned cart in under 200ms and deduplicates by (phone, detected_at)', async () => {
  await withDb(async (db) => {
    const svc = createCartRecoveryService({ db });
    const detectedAt = '2026-12-22T10:00:00.000Z';
    const start = performance.now();
    const res = svc.ingestWebhook({
      store_id: 'alalamia',
      customer_phone: '+967777000111',
      customer_name: 'أحمد',
      cart_snapshot: { items: [{ name: 'عسل سدر', qty: 2 }] },
      cart_total: 45000,
      currency: 'YER',
      checkout_url: 'https://alalamia.shop/checkout/abc',
      detected_at: detectedAt
    });
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 200, `Expected <200ms, got ${elapsed.toFixed(1)}ms`);
    assert.equal(res.created, true);
    assert.equal(res.status, 'detected');

    // Duplicate webhook with same (phone, detected_at)
    const dup = svc.ingestWebhook({
      customer_phone: '+967777000111',
      cart_total: 45000,
      detected_at: detectedAt
    });
    assert.equal(dup.created, false);
  });
});

test('100% respect for customer opt-out consent and 30-day ignore cooldown', async () => {
  await withDb(async (db) => {
    const svc = createCartRecoveryService({ db });
    svc.consent.setConsent('+967777000222', false);

    const res = svc.ingestWebhook({
      customer_phone: '+967777000222',
      cart_total: 50000,
      detected_at: '2026-12-22T10:00:00.000Z'
    });
    assert.equal(res.status, 'skipped_consent');

    // Customer ignored twice -> 30-day cooldown
    svc.consent.recordNoReply('+967777000333');
    svc.consent.recordNoReply('+967777000333');
    const cooled = svc.ingestWebhook({
      customer_phone: '+967777000333',
      cart_total: 50000,
      detected_at: '2026-12-22T10:00:00.000Z'
    });
    assert.equal(cooled.status, 'skipped_consent');
  });
});

test('daily rate limit of 1000 messages/day/number is never exceeded', async () => {
  await withDb(async (db) => {
    const svc = createCartRecoveryService({ db, dailyLimit: 1000 });
    const sender = 'whatsapp_primary';
    const day = '2026-12-22';
    for (let i = 0; i < 1000; i += 1) {
      assert.equal(svc.rateLimiter.tryConsume(sender, day), true);
    }
    assert.equal(svc.rateLimiter.tryConsume(sender, day), false);

    // Next cart gets skipped_rate
    const res = svc.ingestWebhook({
      customer_phone: '+967777000444',
      cart_total: 50000,
      detected_at: `${day}T12:00:00.000Z`,
      senderKey: sender
    });
    assert.equal(res.status, 'skipped_rate');
  });
});

test('zero second message sent for a recovered cart and order cancels follow-up immediately', async () => {
  await withDb(async (db) => {
    const sent = [];
    const svc = createCartRecoveryService({
      db,
      sendTemplate: async (payload) => {
        sent.push(payload);
        return { messageId: `msg-${sent.length}` };
      }
    });

    const detectedAt = '2026-12-22T08:00:00.000Z';
    const cart = svc.ingestWebhook({
      customer_phone: '+967777000555',
      customer_name: 'سارة',
      cart_snapshot: { items: [{ name: 'بن يمني', qty: 1 }] },
      cart_total: 35000,
      checkout_url: 'https://alalamia.shop/checkout/555',
      detected_at: detectedAt
    });

    // Send 1st follow-up
    const first = await svc.sendFollowUp(cart.id, { attemptNo: 1, senderKey: 'wa-1', nowMs: Date.parse(detectedAt) + 3600 * 1000 });
    assert.equal(first.sent, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].templateName, 'abandoned_cart_1');

    // Duplicate 2nd attempt within 24h blocked
    const tooSoon = await svc.sendFollowUp(cart.id, { attemptNo: 2, senderKey: 'wa-1', nowMs: Date.parse(detectedAt) + 2 * 3600 * 1000 });
    assert.equal(tooSoon.sent, false);

    // Order arrives -> mark recovered immediately
    const start = performance.now();
    const rec = svc.onOrderPlaced({ customer_phone: '+967777000555', order_id: 'ORD-900', placed_at: '2026-12-22T11:00:00.000Z' });
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 5000);
    assert.equal(rec.recoveredCount, 1);

    // Attempting 2nd message after recovery -> strictly zero sent
    const afterRecovery = await svc.sendFollowUp(cart.id, { attemptNo: 2, senderKey: 'wa-1', nowMs: Date.parse(detectedAt) + 30 * 3600 * 1000 });
    assert.equal(afterRecovery.sent, false);
    assert.equal(sent.length, 1);

    // Agent context helper
    const ctx = svc.buildAgentContext('+967777000555');
    assert.equal(ctx, null); // recovered -> no active cart recovery context

    // Analytics metrics
    const stats = svc.analytics();
    assert.equal(stats.totalCarts, 1);
    assert.equal(stats.recoveredCarts, 1);
    assert.equal(stats.recoveryRate, 1);
    assert.equal(stats.recoveredRevenue, 35000);
    assert.ok(typeof stats.avgRecoveryMinutes === 'number' && stats.avgRecoveryMinutes >= 0);
  });
});

test('minimum cart value policy blocks small carts from follow-up', async () => {
  await withDb(async (db) => {
    const svc = createCartRecoveryService({ db, minCartTotal: 20000 });
    const res = svc.ingestWebhook({
      customer_phone: '+967777000666',
      cart_total: 15000,
      detected_at: '2026-12-22T10:00:00.000Z'
    });
    assert.equal(res.status, 'expired');
  });
});
