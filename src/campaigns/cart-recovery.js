'use strict';

const { createConsentStore, normalizePhone } = require('./consent-store');
const { createRateLimiter, dayKey } = require('./rate-limiter');

const DEFAULT_MIN_CART_TOTAL = 20000;
const FIRST_FOLLOWUP_DELAY_MS = 60 * 60 * 1000;
const SECOND_FOLLOWUP_DELAY_MS = 24 * 60 * 60 * 1000;
const EXPIRY_MS = 48 * 60 * 60 * 1000;

function parseJson(value, fallback = {}) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function summarizeCart(snapshot) {
  const items = Array.isArray(snapshot?.items) ? snapshot.items : [];
  if (!items.length) return 'منتجات سلتك';
  return items
    .slice(0, 4)
    .map((item) => `${item.name || 'منتج'} (${Number(item.qty || item.quantity || 1)})`)
    .join('، ');
}

function createCartRecoveryService({
  db,
  logs = null,
  sendTemplate = null,
  dailyLimit = 1000,
  minCartTotal = DEFAULT_MIN_CART_TOTAL
} = {}) {
  const consent = createConsentStore({ db });
  const rateLimiter = createRateLimiter({ db, dailyLimit });

  function ingestWebhook(payload = {}) {
    const phone = normalizePhone(payload.customer_phone || payload.phone);
    if (!phone) throw new Error('customer_phone is required');

    const detectedAt = payload.detected_at ? new Date(payload.detected_at).toISOString() : new Date().toISOString();
    const detectedMs = Date.parse(detectedAt);
    const expiresAt = new Date(detectedMs + EXPIRY_MS).toISOString();
    const cartTotal = Number(payload.cart_total ?? payload.total ?? 0) || 0;
    const storeId = String(payload.store_id || 'default');
    const customerName = payload.customer_name ? String(payload.customer_name).trim() : null;
    const currency = String(payload.currency || 'YER');
    const checkoutUrl = payload.checkout_url ? String(payload.checkout_url).trim() : null;
    const snapshotJson = JSON.stringify(payload.cart_snapshot && typeof payload.cart_snapshot === 'object' ? payload.cart_snapshot : {});
    const senderKey = String(payload.senderKey || 'default');

    // Deduplicate by UNIQUE(customer_phone, detected_at)
    const existing = db.get(
      'SELECT * FROM abandoned_carts WHERE customer_phone = ? AND detected_at = ?',
      [phone, detectedAt]
    );
    if (existing) {
      return { id: existing.id, status: existing.status, created: false };
    }

    let status = 'detected';
    const consentCheck = consent.canMessage(phone, detectedMs);
    if (!consentCheck.allowed) {
      status = 'skipped_consent';
    } else if (cartTotal < Number(minCartTotal || 0)) {
      status = 'expired';
    } else {
      // Check if customer already has a notified cart in the last 24h
      const recentCutoff = new Date(detectedMs - SECOND_FOLLOWUP_DELAY_MS).toISOString();
      const recentNotified = db.get(
        `SELECT id FROM abandoned_carts
         WHERE customer_phone = ? AND status = 'notified' AND notified_at >= ?
         LIMIT 1`,
        [phone, recentCutoff]
      );
      if (recentNotified) {
        status = 'expired';
      } else if (!rateLimiter.canSend(senderKey, dayKey(detectedMs))) {
        status = 'skipped_rate';
      }
    }

    db.run(
      `INSERT INTO abandoned_carts
         (store_id, customer_phone, customer_name, cart_snapshot, cart_total, currency, checkout_url, detected_at, status, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [storeId, phone, customerName, snapshotJson, cartTotal, currency, checkoutUrl, detectedAt, status, expiresAt]
    );
    const id = db.lastId();
    logs?.info?.('cart_recovery', 'استقبال سلة متروكة', { id, phone, cartTotal, status });
    return { id, status, created: true, scheduledAt: new Date(detectedMs + FIRST_FOLLOWUP_DELAY_MS).toISOString() };
  }

  async function sendFollowUp(cartId, { attemptNo = 1, senderKey = 'default', nowMs = Date.now() } = {}) {
    const cart = db.get('SELECT * FROM abandoned_carts WHERE id = ?', [Number(cartId)]);
    if (!cart) return { sent: false, reason: 'not_found' };
    if (['recovered', 'expired', 'skipped_consent'].includes(cart.status)) {
      return { sent: false, reason: `cart_${cart.status}` };
    }
    if (Date.parse(cart.expires_at) <= nowMs) {
      db.run("UPDATE abandoned_carts SET status = 'expired' WHERE id = ?", [cart.id]);
      return { sent: false, reason: 'expired' };
    }

    const consentCheck = consent.canMessage(cart.customer_phone, nowMs);
    if (!consentCheck.allowed) {
      db.run("UPDATE abandoned_carts SET status = 'skipped_consent' WHERE id = ?", [cart.id]);
      return { sent: false, reason: consentCheck.reason };
    }

    const existingAttempt = db.get(
      'SELECT id FROM cart_followups WHERE cart_id = ? AND attempt_no = ?',
      [cart.id, Number(attemptNo)]
    );
    if (existingAttempt) return { sent: false, reason: 'already_attempted' };

    if (Number(attemptNo) === 2) {
      if (!cart.notified_at || nowMs - Date.parse(cart.notified_at) < SECOND_FOLLOWUP_DELAY_MS) {
        return { sent: false, reason: 'too_soon_for_second_attempt' };
      }
      const replied = db.get(
        "SELECT id FROM cart_followups WHERE cart_id = ? AND (replied_at IS NOT NULL OR outcome IN ('recovered', 'declined'))",
        [cart.id]
      );
      if (replied) return { sent: false, reason: 'customer_already_responded' };
    }

    if (!rateLimiter.tryConsume(senderKey, dayKey(nowMs))) {
      db.run("UPDATE abandoned_carts SET status = 'skipped_rate' WHERE id = ?", [cart.id]);
      return { sent: false, reason: 'rate_limit_exceeded' };
    }

    const snapshot = parseJson(cart.cart_snapshot, {});
    const variables = {
      name: cart.customer_name || 'عميلنا العزيز',
      cart_summary: summarizeCart(snapshot),
      checkout_url: cart.checkout_url || ''
    };

    const nowIso = new Date(nowMs).toISOString();
    let messageId = null;
    let outcome = 'no_reply';
    try {
      if (typeof sendTemplate === 'function') {
        const res = await sendTemplate({
          phone: cart.customer_phone,
          templateName: 'abandoned_cart_1',
          attemptNo: Number(attemptNo),
          variables,
          cart
        });
        messageId = res?.messageId || null;
      }
      db.run(
        'INSERT INTO cart_followups (cart_id, attempt_no, message_id, sent_at, outcome) VALUES (?, ?, ?, ?, ?)',
        [cart.id, Number(attemptNo), messageId, nowIso, outcome]
      );
      db.run(
        "UPDATE abandoned_carts SET status = 'notified', notified_at = COALESCE(notified_at, ?) WHERE id = ?",
        [nowIso, cart.id]
      );
      return { sent: true, messageId, attemptNo: Number(attemptNo), variables };
    } catch (error) {
      db.run(
        'INSERT INTO cart_followups (cart_id, attempt_no, message_id, sent_at, outcome) VALUES (?, ?, ?, ?, ?)',
        [cart.id, Number(attemptNo), null, nowIso, 'failed']
      );
      logs?.warn?.('cart_recovery', 'فشل إرسال متابعة السلة', { cartId: cart.id, error: error.message });
      return { sent: false, reason: 'send_failed', error: error.message };
    }
  }

  function onOrderPlaced({ customer_phone, phone, order_id, placed_at } = {}) {
    const cleanPhone = normalizePhone(customer_phone || phone);
    if (!cleanPhone) return { recoveredCount: 0 };
    const placedIso = placed_at ? new Date(placed_at).toISOString() : new Date().toISOString();
    const cutoff = new Date(Date.parse(placedIso) - SECOND_FOLLOWUP_DELAY_MS).toISOString();

    const active = db.all(
      `SELECT id FROM abandoned_carts
       WHERE customer_phone = ?
         AND status IN ('detected', 'notified', 'skipped_rate')
         AND detected_at >= ?`,
      [cleanPhone, cutoff]
    );

    for (const row of active) {
      db.run(
        "UPDATE abandoned_carts SET status = 'recovered', recovered_at = ?, recovery_order_id = ? WHERE id = ?",
        [placedIso, order_id ? String(order_id) : null, row.id]
      );
      db.run(
        "UPDATE cart_followups SET outcome = 'recovered' WHERE cart_id = ? AND outcome = 'no_reply'",
        [row.id]
      );
    }
    if (active.length) consent.resetIgnores(cleanPhone);
    return { recoveredCount: active.length };
  }

  function onCustomerReply({ customer_phone, phone, text, positive = true, replied_at } = {}) {
    const cleanPhone = normalizePhone(customer_phone || phone);
    if (!cleanPhone) return { updated: false };
    const nowIso = replied_at ? new Date(replied_at).toISOString() : new Date().toISOString();
    const cart = db.get(
      `SELECT * FROM abandoned_carts
       WHERE customer_phone = ? AND status IN ('detected', 'notified')
       ORDER BY detected_at DESC LIMIT 1`,
      [cleanPhone]
    );
    if (!cart) return { updated: false };

    consent.resetIgnores(cleanPhone);
    if (!positive) {
      db.run("UPDATE abandoned_carts SET status = 'expired' WHERE id = ?", [cart.id]);
    }
    db.run(
      `UPDATE cart_followups SET replied_at = ?, reply_text = ?, outcome = ?
       WHERE cart_id = ? AND id = (SELECT id FROM cart_followups WHERE cart_id = ? ORDER BY attempt_no DESC LIMIT 1)`,
      [nowIso, String(text || '').slice(0, 1000), positive ? 'no_reply' : 'declined', cart.id, cart.id]
    );
    return { updated: true, cartId: cart.id, context: positive ? buildAgentContext(cleanPhone) : null };
  }

  function buildAgentContext(phone) {
    const clean = normalizePhone(phone);
    if (!clean) return null;
    const cart = db.get(
      `SELECT * FROM abandoned_carts
       WHERE customer_phone = ? AND status IN ('detected', 'notified')
       ORDER BY detected_at DESC LIMIT 1`,
      [clean]
    );
    if (!cart) return null;
    return {
      scenario: 'cart_recovery',
      cart: {
        id: cart.id,
        total: cart.cart_total,
        currency: cart.currency,
        snapshot: parseJson(cart.cart_snapshot, {}),
        summary: summarizeCart(parseJson(cart.cart_snapshot, {}))
      },
      checkout_url: cart.checkout_url,
      policy: {
        maxDiscountPercent: 0,
        handoffOnComplaintOrRefund: true
      },
      instructions: 'اقترح إكمال الشراء بلطف دون ضغط'
    };
  }

  function analytics() {
    const all = db.all('SELECT status, cart_total, detected_at, recovered_at FROM abandoned_carts');
    const totalCarts = all.length;
    const recovered = all.filter((r) => r.status === 'recovered');
    const recoveredCarts = recovered.length;
    const recoveredRevenue = recovered.reduce((sum, r) => sum + (Number(r.cart_total) || 0), 0);
    const durations = recovered
      .map((r) => (Date.parse(r.recovered_at) - Date.parse(r.detected_at)) / 60000)
      .filter((m) => Number.isFinite(m) && m >= 0);
    const avgRecoveryMinutes = durations.length
      ? Math.round((durations.reduce((a, b) => a + b, 0) / durations.length) * 10) / 10
      : 0;
    return {
      totalCarts,
      recoveredCarts,
      recoveryRate: totalCarts > 0 ? recoveredCarts / totalCarts : 0,
      recoveredRevenue,
      avgRecoveryMinutes
    };
  }

  return {
    consent,
    rateLimiter,
    ingestWebhook,
    sendFollowUp,
    onOrderPlaced,
    onCustomerReply,
    buildAgentContext,
    analytics
  };
}

module.exports = { createCartRecoveryService, summarizeCart, DEFAULT_MIN_CART_TOTAL };
