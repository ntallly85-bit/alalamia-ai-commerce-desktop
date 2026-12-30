'use strict';

const crypto = require('crypto');
const { now } = require('../../backend/db');
const { badRequest, notFound } = require('../../shared/errors');

function parseJson(value, fallback = null) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function createSalesCoreService({ db, settings, compliance, sender, cartRecovery, store, bridge, logs, events }) {
  // ---------------------------------------------------------------------------
  // 1. Abandoned Cart Recovery Scheduler
  // ---------------------------------------------------------------------------
  async function runCartRecoveryTick({ getActiveChannel, nowMs = Date.now() } = {}) {
    const cfg = settings.get().cartRecovery;
    if (!cfg.enabled) return { skipped: true, reason: 'disabled' };
    const channel = typeof getActiveChannel === 'function' ? getActiveChannel() : null;
    const waitMs = cfg.waitMinutes * 60 * 1000;
    const secondWaitMs = (Number(cfg.secondReminderHours) || 24) * 3600 * 1000;
    const cutoff1 = new Date(nowMs - waitMs).toISOString();
    const cutoff2 = new Date(nowMs - secondWaitMs).toISOString();

    const firstDue = db.all(
      `SELECT * FROM abandoned_carts
       WHERE status = 'detected' AND detected_at <= ? AND expires_at > ?
       ORDER BY detected_at ASC LIMIT 50`,
      [cutoff1, new Date(nowMs).toISOString()]
    );

    let sent = 0;
    let skipped = 0;
    for (const cart of firstDue) {
      const res = await dispatchCartReminder(cart, 1, channel, cfg, nowMs);
      if (res.sent) sent += 1; else skipped += 1;
    }

    if (cfg.maxReminders >= 2) {
      const secondDue = db.all(
        `SELECT * FROM abandoned_carts
         WHERE status = 'notified' AND notified_at IS NOT NULL AND notified_at <= ? AND expires_at > ?
         ORDER BY notified_at ASC LIMIT 50`,
        [cutoff2, new Date(nowMs).toISOString()]
      );
      for (const cart of secondDue) {
        const res = await dispatchCartReminder(cart, 2, channel, cfg, nowMs);
        if (res.sent) sent += 1; else skipped += 1;
      }
    }
    return { sent, skipped, checked: firstDue.length };
  }

  async function dispatchCartReminder(cart, attemptNo, channel, cfg, nowMs) {
    const check = compliance.canSend({ phone: cart.customer_phone, messageType: 'template', category: 'marketing', nowMs });
    if (!check.allowed) {
      if (check.reason === 'opted_out') {
        db.run("UPDATE abandoned_carts SET status = 'skipped_consent' WHERE id = ?", [cart.id]);
      }
      return { sent: false, reason: check.reason };
    }
    const already = db.get('SELECT id FROM cart_followups WHERE cart_id = ? AND attempt_no = ?', [cart.id, attemptNo]);
    if (already) return { sent: false, reason: 'already_sent' };

    const snapshot = parseJson(cart.cart_snapshot, {});
    const items = Array.isArray(snapshot?.items) ? snapshot.items : [];
    const summary = items.slice(0, 3).map((i) => `${i.name || 'منتج'} (×${i.qty || i.quantity || 1})`).join('، ') || 'منتجاتك المختارة';

    let messageId = null;
    if (channel) {
      const delivery = await sender.sendTemplate(channel, cart.customer_phone, {
        name: cfg.templateName || 'abandoned_cart_recovery',
        languageCode: 'ar',
        category: 'marketing',
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: cart.customer_name || 'عميلنا العزيز' },
              { type: 'text', text: summary },
              { type: 'text', text: `${cart.cart_total} ${cart.currency || 'YER'}` }
            ]
          },
          {
            type: 'button',
            sub_type: 'quick_reply',
            index: '0',
            parameters: [{ type: 'payload', payload: `cart_complete:${cart.id}` }]
          }
        ]
      });
      if (!delivery.sent) return { sent: false, reason: delivery.reason || 'send_blocked' };
      messageId = delivery.messageId;
    }

    const ts = new Date(nowMs).toISOString();
    db.run(
      'INSERT INTO cart_followups (cart_id, attempt_no, message_id, sent_at, outcome) VALUES (?, ?, ?, ?, ?)',
      [cart.id, attemptNo, messageId, ts, 'no_reply']
    );
    db.run(
      "UPDATE abandoned_carts SET status = 'notified', notified_at = COALESCE(notified_at, ?) WHERE id = ?",
      [ts, cart.id]
    );
    return { sent: true, messageId, cartId: cart.id, attemptNo };
  }

  function trackCartClick(cartId, phone) {
    const id = Number(cartId);
    const cart = db.get('SELECT * FROM abandoned_carts WHERE id = ?', [id]);
    if (!cart) return null;
    sender.recordEvent({ phone, eventType: 'cart_button_clicked', templateName: settings.get().cartRecovery.templateName, payload: { cartId: id } });
    return cart;
  }

  // ---------------------------------------------------------------------------
  // 2. Upsell / Cross-sell
  // ---------------------------------------------------------------------------
  async function suggestUpsell({ baseProduct, phone, conversationId = null }) {
    const cfg = settings.get().upsell;
    if (!cfg.enabled || !baseProduct) return [];
    const maxItems = Math.min(3, Math.max(1, Number(cfg.maxSuggestions) || 3));
    let items = [];
    if (bridge?.call && baseProduct.id) {
      try {
        const res = await bridge.call('products.related', { product_id: baseProduct.id, limit: maxItems });
        items = Array.isArray(res?.products) ? res.products : [];
      } catch {
        try {
          if (store?.similarProducts) {
            const sim = await store.similarProducts(baseProduct.id, maxItems);
            items = Array.isArray(sim?.products) ? sim.products : [];
          }
        } catch { items = []; }
      }
    }
    const clean = items.slice(0, maxItems);
    if (clean.length) {
      for (const p of clean) {
        try {
          db.run(
            `INSERT INTO recommendation_events (conversation_id, phone, product_id, context_reason, cart_total, status, created_at)
             VALUES (?, ?, ?, 'whatsapp_upsell', ?, 'suggested', ?)`,
            [conversationId, compliance.normalizePhone(phone), Number(p.id) || 0, Number(p.price) || 0, now()]
          );
        } catch { /* ignore */ }
      }
    }
    return clean;
  }

  function buildUpsellButtons(products = []) {
    return products.slice(0, 3).map((p) => ({
      id: `upsell_add:${p.id}`,
      title: `+ ${String(p.name || 'منتج').slice(0, 17)}`
    }));
  }

  // ---------------------------------------------------------------------------
  // 3. Bundles
  // ---------------------------------------------------------------------------
  function listBundles(activeOnly = false) {
    const rows = db.all(`SELECT * FROM wa_bundles${activeOnly ? ' WHERE active = 1' : ''} ORDER BY id DESC`);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      items: parseJson(r.items_json, []),
      bundlePrice: Number(r.bundle_price) || 0,
      discountPercent: Number(r.discount_percent) || 0,
      currency: r.currency,
      active: Number(r.active) === 1,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  function saveBundle(input = {}) {
    const name = String(input.name || '').trim();
    if (!name) throw badRequest('اسم الحزمة مطلوب');
    const items = Array.isArray(input.items) ? input.items : [];
    const ts = now();
    if (input.id) {
      const existing = db.get('SELECT * FROM wa_bundles WHERE id = ?', [Number(input.id)]);
      if (!existing) throw notFound('الحزمة غير موجودة');
      db.run(
        `UPDATE wa_bundles SET name=?, description=?, items_json=?, bundle_price=?, discount_percent=?, currency=?, active=?, updated_at=? WHERE id=?`,
        [name, input.description ?? existing.description, JSON.stringify(items), Number(input.bundlePrice ?? existing.bundle_price) || 0, Number(input.discountPercent ?? existing.discount_percent) || 0, input.currency || existing.currency || 'YER', input.active === false ? 0 : 1, ts, existing.id]
      );
      return listBundles().find((b) => b.id === existing.id);
    }
    db.run(
      `INSERT INTO wa_bundles (name, description, items_json, bundle_price, discount_percent, currency, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [name, input.description || '', JSON.stringify(items), Number(input.bundlePrice) || 0, Number(input.discountPercent) || 0, input.currency || 'YER', input.active === false ? 0 : 1, ts, ts]
    );
    const id = db.lastId();
    return listBundles().find((b) => b.id === id);
  }

  function deleteBundle(id) {
    db.run('DELETE FROM wa_bundles WHERE id = ?', [Number(id)]);
    return { deleted: true };
  }

  async function addBundleToCart(bundleId, { phone, conversationId = null }) {
    const bundle = listBundles(true).find((b) => b.id === Number(bundleId));
    if (!bundle) throw notFound('الحزمة غير موجودة أو غير مفعلة');
    if (bridge?.call) {
      try {
        const result = await bridge.call('cart.add_bundle', { bundle_id: bundle.id, items: bundle.items, phone: compliance.normalizePhone(phone) });
        return { ok: true, bundle, result };
      } catch (err) {
        logs?.warn?.('whatsapp_bundles', 'تعذر إضافة الحزمة عبر الجسر', { bundleId: bundle.id, error: err.message });
      }
    }
    return { ok: true, bundle, queuedLocally: true, itemsAdded: bundle.items.length, conversationId };
  }

  // ---------------------------------------------------------------------------
  // 4. Flash Sales
  // ---------------------------------------------------------------------------
  function listFlashSales() {
    const rows = db.all('SELECT * FROM wa_flash_sales ORDER BY id DESC');
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      productIds: parseJson(r.product_ids_json, []),
      discountPercent: Number(r.discount_percent) || 0,
      startsAt: r.starts_at,
      endsAt: r.ends_at,
      maxQuantity: Number(r.max_quantity) || 0,
      soldQuantity: Number(r.sold_quantity) || 0,
      status: r.status,
      templateName: r.template_name,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  function saveFlashSale(input = {}) {
    const name = String(input.name || '').trim();
    if (!name) throw badRequest('اسم العرض الخاطف مطلوب');
    const startsAt = input.startsAt ? new Date(input.startsAt).toISOString() : now();
    const endsAt = input.endsAt ? new Date(input.endsAt).toISOString() : new Date(Date.now() + 6 * 3600 * 1000).toISOString();
    const ts = now();
    if (input.id) {
      db.run(
        `UPDATE wa_flash_sales SET name=?, product_ids_json=?, discount_percent=?, starts_at=?, ends_at=?, max_quantity=?, sold_quantity=?, status=?, template_name=?, updated_at=? WHERE id=?`,
        [name, JSON.stringify(input.productIds || []), Number(input.discountPercent) || 0, startsAt, endsAt, Number(input.maxQuantity) || 0, Number(input.soldQuantity) || 0, input.status || 'active', input.templateName || settings.get().flashSales.templateName, ts, Number(input.id)]
      );
      return listFlashSales().find((s) => s.id === Number(input.id));
    }
    db.run(
      `INSERT INTO wa_flash_sales (name, product_ids_json, discount_percent, starts_at, ends_at, max_quantity, sold_quantity, status, template_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'active', ?, ?, ?)`,
      [name, JSON.stringify(input.productIds || []), Number(input.discountPercent) || 0, startsAt, endsAt, Number(input.maxQuantity) || 0, input.templateName || settings.get().flashSales.templateName, ts, ts]
    );
    const id = db.lastId();
    return listFlashSales().find((s) => s.id === id);
  }

  function sweepFlashSales(nowMs = Date.now()) {
    const nowIso = new Date(nowMs).toISOString();
    const active = db.all("SELECT * FROM wa_flash_sales WHERE status = 'active'");
    let stopped = 0;
    for (const sale of active) {
      const expired = sale.ends_at <= nowIso;
      const soldOut = Number(sale.max_quantity) > 0 && Number(sale.sold_quantity) >= Number(sale.max_quantity);
      if (expired || soldOut) {
        const nextStatus = soldOut ? 'sold_out' : 'expired';
        db.run('UPDATE wa_flash_sales SET status = ?, updated_at = ? WHERE id = ?', [nextStatus, nowIso, sale.id]);
        stopped += 1;
        events?.emit?.('whatsapp.flash_sale.stopped', { id: sale.id, status: nextStatus });
      }
    }
    return { checked: active.length, stopped };
  }

  // ---------------------------------------------------------------------------
  // 5. COD Confirmation (Critical for Yemen)
  // ---------------------------------------------------------------------------
  function listCodConfirmations(limit = 50) {
    return db.all('SELECT * FROM wa_cod_confirmations ORDER BY id DESC LIMIT ?', [Math.min(200, Number(limit) || 50)]);
  }

  async function initiateCodConfirmation({ orderId, customerPhone, amount = 0, currency = 'YER', channel = null }) {
    const cfg = settings.get().cod;
    if (!cfg.enabled) return { skipped: true, reason: 'disabled' };
    const cleanPhone = compliance.normalizePhone(customerPhone);
    const ts = now();
    const existing = db.get('SELECT * FROM wa_cod_confirmations WHERE order_id = ?', [Number(orderId)]);
    if (!existing) {
      db.run(
        `INSERT INTO wa_cod_confirmations (order_id, customer_phone, amount, currency, status, prompt_sent_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
        [Number(orderId), cleanPhone, Number(amount) || 0, currency, ts, ts, ts]
      );
    }
    if (channel) {
      await sender.sendTemplate(channel, cleanPhone, {
        name: cfg.templateName || 'cod_order_confirm',
        languageCode: 'ar',
        category: 'utility',
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: String(orderId) },
              { type: 'text', text: `${amount} ${currency}` }
            ]
          },
          { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: `cod_confirm:${orderId}` }] },
          { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: `cod_cancel:${orderId}` }] }
        ]
      });
    }
    return db.get('SELECT * FROM wa_cod_confirmations WHERE order_id = ?', [Number(orderId)]);
  }

  async function handleCodResponse({ orderId, action, reason = 'cancelled_by_customer' }) {
    const id = Number(orderId);
    const row = db.get('SELECT * FROM wa_cod_confirmations WHERE order_id = ?', [id]);
    if (!row) throw notFound('طلب COD غير موجود');
    const ts = now();
    let bridgeSynced = 0;

    if (action === 'confirm') {
      if (bridge?.call) {
        try {
          await bridge.call('orders.confirm_cod', { order_id: id });
          bridgeSynced = 1;
        } catch (err) {
          logs?.warn?.('whatsapp_cod', 'تعذر تأكيد COD في الجسر', { orderId: id, error: err.message });
        }
      }
      db.run("UPDATE wa_cod_confirmations SET status='confirmed', responded_at=?, bridge_synced=?, updated_at=? WHERE order_id=?", [ts, bridgeSynced, ts, id]);
      db.run("UPDATE store_orders SET status='processing', updated_at=? WHERE id=?", [ts, id]);
      return { orderId: id, status: 'confirmed', bridgeSynced: Boolean(bridgeSynced) };
    }

    if (action === 'cancel') {
      if (bridge?.call) {
        try {
          await bridge.call('orders.cancel', { order_id: id, reason, release_stock: true });
          bridgeSynced = 1;
        } catch (err) {
          logs?.warn?.('whatsapp_cod', 'تعذر إلغاء COD في الجسر', { orderId: id, error: err.message });
        }
      }
      db.run("UPDATE wa_cod_confirmations SET status='cancelled', cancelled_reason=?, responded_at=?, bridge_synced=?, updated_at=? WHERE order_id=?", [reason, ts, bridgeSynced, ts, id]);
      db.run("UPDATE store_orders SET status='canceled', updated_at=? WHERE id=?", [ts, id]);
      return { orderId: id, status: 'cancelled', stockReleased: Boolean(bridgeSynced), bridgeSynced: Boolean(bridgeSynced) };
    }

    throw badRequest('إجراء COD غير صالح');
  }

  async function runCodReminderTick({ getActiveChannel, nowMs = Date.now() } = {}) {
    const cfg = settings.get().cod;
    if (!cfg.enabled) return { skipped: true };
    const channel = typeof getActiveChannel === 'function' ? getActiveChannel() : null;
    const cutoff = new Date(nowMs - (Number(cfg.reminderAfterMinutes) || 30) * 60000).toISOString();
    const due = db.all(
      `SELECT * FROM wa_cod_confirmations
       WHERE status = 'pending' AND reminder_sent = 0 AND prompt_sent_at <= ?`,
      [cutoff]
    );
    let reminded = 0;
    for (const row of due) {
      if (channel) {
        try {
          await sender.sendTemplate(channel, row.customer_phone, {
            name: cfg.reminderTemplateName || 'cod_order_reminder',
            languageCode: 'ar',
            category: 'utility',
            components: [{ type: 'body', parameters: [{ type: 'text', text: String(row.order_id) }] }]
          });
        } catch { continue; }
      }
      db.run('UPDATE wa_cod_confirmations SET reminder_sent=1, reminded_at=?, updated_at=? WHERE id=?', [new Date(nowMs).toISOString(), new Date(nowMs).toISOString(), row.id]);
      reminded += 1;
    }
    return { reminded, checked: due.length };
  }

  // ---------------------------------------------------------------------------
  // 6. Loyalty Points Program
  // ---------------------------------------------------------------------------
  function getLoyaltyBalance(phone) {
    const clean = compliance.normalizePhone(phone);
    const nowIso = now();
    const row = db.get(
      `SELECT COALESCE(SUM(points), 0) AS balance FROM loyalty_points
       WHERE customer_phone = ? AND (expires_at IS NULL OR expires_at > ?)`,
      [clean, nowIso]
    );
    return Number(row?.balance) || 0;
  }

  function awardLoyaltyPoints({ phone, orderId = null, amount = 0, pointsOverride = null, txType = 'earn', description = null }) {
    const cfg = settings.get().loyalty;
    if (!cfg.enabled) return { awarded: 0, balance: getLoyaltyBalance(phone) };
    const clean = compliance.normalizePhone(phone);
    const pts = pointsOverride != null ? Number(pointsOverride) : Math.floor(Number(amount || 0) * Number(cfg.earnPointsPerCurrency || 0.01));
    if (!pts) return { awarded: 0, balance: getLoyaltyBalance(clean) };
    const expiresAt = pts > 0 && Number(cfg.expiryDays) > 0
      ? new Date(Date.now() + Number(cfg.expiryDays) * 86400000).toISOString()
      : null;
    db.run(
      `INSERT INTO loyalty_points (customer_phone, order_id, points, tx_type, description, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [clean, orderId ? Number(orderId) : null, pts, txType, description || (orderId ? `طلب #${orderId}` : txType), expiresAt, now()]
    );
    return { awarded: pts, balance: getLoyaltyBalance(clean) };
  }

  function redeemLoyaltyPoints({ phone, points, orderId = null }) {
    const cfg = settings.get().loyalty;
    const clean = compliance.normalizePhone(phone);
    const reqPts = Math.floor(Number(points) || 0);
    if (reqPts <= 0) throw badRequest('عدد النقاط غير صالح');
    const balance = getLoyaltyBalance(clean);
    if (reqPts > balance) throw badRequest('رصيد النقاط غير كافٍ');
    db.run(
      `INSERT INTO loyalty_points (customer_phone, order_id, points, tx_type, description, expires_at, created_at)
       VALUES (?, ?, ?, 'redeem', ?, NULL, ?)`,
      [clean, orderId ? Number(orderId) : null, -reqPts, orderId ? `استبدال في طلب #${orderId}` : 'استبدال نقاط', now()]
    );
    const discountAmount = reqPts * Number(cfg.redeemValuePerPoint || 10);
    return { redeemed: reqPts, discountAmount, balance: getLoyaltyBalance(clean) };
  }

  function listLoyaltyHistory(phone, limit = 30) {
    const clean = compliance.normalizePhone(phone);
    return {
      phone: clean,
      balance: getLoyaltyBalance(clean),
      transactions: db.all('SELECT * FROM loyalty_points WHERE customer_phone = ? ORDER BY id DESC LIMIT ?', [clean, Math.min(100, Number(limit) || 30)])
    };
  }

  // ---------------------------------------------------------------------------
  // 7. Referral Program (ref_<hash>)
  // ---------------------------------------------------------------------------
  function getOrCreateReferralCode(phone) {
    const clean = compliance.normalizePhone(phone);
    const existing = db.get('SELECT * FROM wa_referral_codes WHERE owner_phone = ?', [clean]);
    if (existing) return existing.code;
    const hash = crypto.createHash('sha256').update(`${clean}:${Date.now()}`).digest('hex').slice(0, 8);
    const code = `ref_${hash}`;
    db.run('INSERT INTO wa_referral_codes (code, owner_phone, created_at) VALUES (?, ?, ?)', [code, clean, now()]);
    return code;
  }

  function trackReferral({ code, referredPhone }) {
    const cfg = settings.get().referral;
    if (!cfg.enabled) return { tracked: false, reason: 'disabled' };
    const cleanReferred = compliance.normalizePhone(referredPhone);
    const owner = db.get('SELECT * FROM wa_referral_codes WHERE code = ?', [String(code || '').trim()]);
    if (!owner) return { tracked: false, reason: 'invalid_code' };
    if (owner.owner_phone === cleanReferred) return { tracked: false, reason: 'self_referral' };
    const existing = db.get('SELECT * FROM wa_referrals WHERE referred_phone = ?', [cleanReferred]);
    if (existing) return { tracked: false, reason: 'already_referred' };
    const countRow = db.get('SELECT COUNT(*) AS n FROM wa_referrals WHERE referrer_phone = ?', [owner.owner_phone]);
    if ((Number(countRow?.n) || 0) >= (Number(cfg.maxReferralsPerUser) || 50)) {
      return { tracked: false, reason: 'limit_reached' };
    }
    db.run(
      `INSERT INTO wa_referrals (code, referrer_phone, referred_phone, status, reward_points, created_at)
       VALUES (?, ?, ?, 'pending', 0, ?)`,
      [owner.code, owner.owner_phone, cleanReferred, now()]
    );
    return { tracked: true, code: owner.code, referrerPhone: owner.owner_phone, referredPhone: cleanReferred };
  }

  function completeReferralOnFirstOrder({ referredPhone, orderId }) {
    const cfg = settings.get().referral;
    if (!cfg.enabled) return { rewarded: false };
    const clean = compliance.normalizePhone(referredPhone);
    const row = db.get("SELECT * FROM wa_referrals WHERE referred_phone = ? AND status = 'pending'", [clean]);
    if (!row) return { rewarded: false };
    const rewardPts = Number(cfg.rewardPoints) || 100;
    const ts = now();
    db.run(
      "UPDATE wa_referrals SET status='rewarded', reward_points=?, first_order_id=?, rewarded_at=? WHERE id=?",
      [rewardPts, orderId ? Number(orderId) : null, ts, row.id]
    );
    const award = awardLoyaltyPoints({
      phone: row.referrer_phone,
      orderId,
      pointsOverride: rewardPts,
      txType: 'referral',
      description: `مكافأة إحالة (${row.code})`
    });
    return { rewarded: true, referrerPhone: row.referrer_phone, rewardPoints: rewardPts, balance: award.balance };
  }

  function listReferrals(limit = 50) {
    return db.all('SELECT * FROM wa_referrals ORDER BY id DESC LIMIT ?', [Math.min(200, Number(limit) || 50)]);
  }

  return {
    runCartRecoveryTick,
    trackCartClick,
    suggestUpsell,
    buildUpsellButtons,
    listBundles,
    saveBundle,
    deleteBundle,
    addBundleToCart,
    listFlashSales,
    saveFlashSale,
    sweepFlashSales,
    listCodConfirmations,
    initiateCodConfirmation,
    handleCodResponse,
    runCodReminderTick,
    getLoyaltyBalance,
    awardLoyaltyPoints,
    redeemLoyaltyPoints,
    listLoyaltyHistory,
    getOrCreateReferralCode,
    trackReferral,
    completeReferralOnFirstOrder,
    listReferrals
  };
}

module.exports = { createSalesCoreService };
