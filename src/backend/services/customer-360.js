'use strict';

// Customer 360 (Phase 2, Task 1): read-only aggregation over existing local
// tables — customer profile, conversations + recent messages, store insights,
// local store orders, and order drafts — plus a derived memory block for the
// AI engine (preferences / language / purchase history / asked-about products).
// No new tables, no writes, no migration: memory is computed from existing
// data so it is always current. A persistent memory table can be proposed
// later as a separate approved migration.

const { notFound } = require('../../shared/errors');

const LIMITS = {
  conversations: 20,
  messagesPerConversation: 20,
  storeOrders: 20,
  orderDrafts: 20,
  askedAboutProducts: 20,
  recentQueries: 10
};

function clamp(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function parseJson(value, fallback) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || value === '') return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function digitsOnly(value) {
  return String(value || '').replace(/\D+/g, '');
}

// Arabic-script share of a text sample; used only to label the customer's
// dominant language for the AI engine. Returns null when there is no signal.
function detectLanguage(texts) {
  const joined = texts.filter(Boolean).join('\n');
  if (!joined.trim()) return null;
  const arabic = (joined.match(/[\u0600-\u06FF]/g) || []).length;
  const latin = (joined.match(/[A-Za-z]/g) || []).length;
  if (arabic === 0 && latin === 0) return null;
  return arabic >= latin ? 'ar' : 'en';
}

function createCustomer360Service({ db } = {}) {
  if (!db) throw new Error('customer-360 service requires db');

  function tableExists(name) {
    return Boolean(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name = ?", [name]));
  }

  function getCustomer360(id, options = {}) {
    const customerId = Number(id);
    if (!Number.isInteger(customerId) || customerId <= 0) throw notFound('العميل غير موجود');
    const customer = db.get('SELECT * FROM customers WHERE id = ?', [customerId]);
    if (!customer) throw notFound('العميل غير موجود');

    const convLimit = clamp(options.conversations, 1, 50, LIMITS.conversations);
    const msgLimit = clamp(options.messages, 1, 50, LIMITS.messagesPerConversation);

    const conversationRows = db.all(
      `SELECT id, status, subject, last_message_at, created_at FROM conversations
        WHERE customer_id = ? ORDER BY COALESCE(last_message_at, created_at) DESC, id DESC LIMIT ?`,
      [customerId, convLimit]
    );

    const conversations = conversationRows.map((row) => {
      const messages = db.all(
        `SELECT id, role, content, created_at FROM messages
          WHERE conversation_id = ? ORDER BY id DESC LIMIT ?`,
        [row.id, msgLimit]
      ).reverse();
      return {
        id: row.id,
        status: row.status,
        subject: row.subject || null,
        lastMessageAt: row.last_message_at || null,
        createdAt: row.created_at,
        messages: messages.map((message) => ({
          id: message.id,
          role: message.role,
          content: message.content,
          createdAt: message.created_at
        }))
      };
    });

    // Store insights are keyed by the store's customer_id; the local link is
    // the phone number (normalized to digits), which is how the audience and
    // segmentation services already join guests/registered customers.
    let storeInsights = null;
    const phoneDigits = digitsOnly(customer.phone);
    if (phoneDigits && tableExists('store_customer_insights')) {
      const candidates = db.all(
        `SELECT * FROM store_customer_insights
          WHERE REPLACE(REPLACE(REPLACE(phone, '+', ''), ' ', ''), '-', '') LIKE ?`,
        [`%${phoneDigits.slice(-9)}`]
      );
      storeInsights = candidates.length === 1 ? mapInsights(candidates[0]) : null;
    }

    let storeOrders = [];
    if (tableExists('store_orders')) {
      const rows = db.all(
        `SELECT id, status, payment_status, amount, created_at, payload_json FROM store_orders
          ORDER BY created_at DESC, id DESC LIMIT ?`,
        [clamp(options.storeOrders, 1, 100, LIMITS.storeOrders)]
      );
      // store_orders has no customer column; match on the synced payload's
      // phone/customer fields when present, otherwise leave the list empty
      // rather than attributing other customers' orders.
      storeOrders = rows
        .map((row) => ({ row, payload: parseJson(row.payload_json, {}) }))
        .filter(({ payload }) => orderBelongsTo(payload, customer, phoneDigits))
        .map(({ row, payload }) => ({
          id: row.id,
          status: row.status || payload.status || null,
          paymentStatus: row.payment_status || payload.payment_status || null,
          amount: row.amount ?? payload.amount ?? null,
          createdAt: row.created_at || payload.created_at || null
        }));
    }

    let orderDrafts = [];
    if (tableExists('assistant_order_drafts')) {
      const conversationIds = conversationRows.map((row) => row.id);
      const byConversation = conversationIds.length
        ? db.all(
            `SELECT id, conversation_id, status, total, currency, payment_method, checkout_link, created_at, updated_at
               FROM assistant_order_drafts WHERE conversation_id IN (${conversationIds.map(() => '?').join(',')})
               ORDER BY created_at DESC, id DESC LIMIT ?`,
            [...conversationIds, clamp(options.orderDrafts, 1, 100, LIMITS.orderDrafts)]
          )
        : [];
      const byPhone = phoneDigits
        ? db.all(
            `SELECT id, conversation_id, status, total, currency, payment_method, checkout_link, created_at, updated_at
               FROM assistant_order_drafts
               WHERE REPLACE(REPLACE(REPLACE(phone, '+', ''), ' ', ''), '-', '') LIKE ?
               ORDER BY created_at DESC, id DESC LIMIT ?`,
            [`%${phoneDigits.slice(-9)}`, clamp(options.orderDrafts, 1, 100, LIMITS.orderDrafts)]
          )
        : [];
      const seen = new Set();
      orderDrafts = [...byConversation, ...byPhone]
        .filter((draft) => (seen.has(draft.id) ? false : (seen.add(draft.id), true)))
        .map((draft) => ({
          id: draft.id,
          conversationId: draft.conversation_id,
          status: draft.status,
          total: draft.total,
          currency: draft.currency || null,
          paymentMethod: draft.payment_method,
          checkoutLink: draft.checkout_link || null,
          createdAt: draft.created_at,
          updatedAt: draft.updated_at
        }))
        .slice(0, clamp(options.orderDrafts, 1, 100, LIMITS.orderDrafts));
    }

    const memory = buildMemory({ customer, conversations, storeInsights, storeOrders, orderDrafts, db });

    const interactionTimes = [
      customer.updated_at,
      ...conversations.map((conversation) => conversation.lastMessageAt || conversation.createdAt),
      storeInsights?.lastOrderAt,
      ...storeOrders.map((order) => order.createdAt),
      ...orderDrafts.map((draft) => draft.updatedAt || draft.createdAt)
    ].filter(Boolean).sort();

    return {
      customer: {
        id: customer.id,
        name: customer.name || null,
        phone: customer.phone || null,
        channelId: customer.channel_id ?? null,
        notes: customer.notes || null,
        createdAt: customer.created_at,
        updatedAt: customer.updated_at
      },
      conversations,
      storeInsights,
      storeOrders,
      orderDrafts,
      memory,
      lastInteractionAt: interactionTimes.length ? interactionTimes[interactionTimes.length - 1] : null
    };
  }

  function orderBelongsTo(payload, customer, phoneDigits) {
    if (!payload || typeof payload !== 'object') return false;
    const payloadPhone = digitsOnly(payload.phone || payload.customer_phone || payload.shipping?.phone || '');
    if (phoneDigits && payloadPhone) return payloadPhone.endsWith(phoneDigits.slice(-9)) || phoneDigits.endsWith(payloadPhone.slice(-9));
    const payloadCustomerId = payload.customer_id ?? payload.customerId;
    return payloadCustomerId != null && String(payloadCustomerId) === String(customer.id);
  }

  function mapInsights(row) {
    return {
      customerId: row.customer_id,
      name: row.name || null,
      phone: row.phone || null,
      ordersCount: row.orders_count || 0,
      totalSpent: row.total_spent || 0,
      avgOrderValue: row.avg_order_value || 0,
      firstOrderAt: row.first_order_at || null,
      lastOrderAt: row.last_order_at || null,
      abandonedCartCount: row.abandoned_cart_count || 0,
      lastCartAt: row.last_cart_at || null,
      productIds: parseJson(row.product_ids, []),
      productNames: parseJson(row.product_names, []).filter(Boolean),
      source: row.source || null,
      refreshedAt: row.refreshed_at || null
    };
  }

  function buildMemory({ customer, conversations, storeInsights, storeOrders, orderDrafts, db }) {
    const texts = [];
    for (const conversation of conversations) {
      for (const message of conversation.messages) {
        if (message.role === 'user') texts.push(message.content);
      }
    }

    // Products the customer asked about: distinct product_ids recorded by the
    // bot insights events on this customer's conversations (when available).
    let askedAboutProductIds = [];
    if (tableExists('bot_insights_events') && conversations.length) {
      const ids = conversations.map((conversation) => conversation.id);
      const rows = db.all(
        `SELECT product_id FROM bot_insights_events
          WHERE type = 'product_asked' AND product_id IS NOT NULL
            AND conversation_id IN (${ids.map(() => '?').join(',')})
          ORDER BY created_at DESC, id DESC LIMIT ?`,
        [...ids, LIMITS.askedAboutProducts * 4]
      );
      askedAboutProductIds = [...new Set(rows.map((row) => row.product_id))].slice(0, LIMITS.askedAboutProducts);
    }

    const purchasedProductNames = storeInsights?.productNames || [];
    const purchasedProductIds = storeInsights?.productIds || [];

    return {
      language: detectLanguage(texts),
      // Preferences are derived, never invented: explicit notes stay on the
      // profile; here we surface payment/channel signals from real activity.
      preferredPaymentMethod: orderDrafts.find((draft) => draft.paymentMethod)?.paymentMethod || null,
      purchaseHistory: {
        ordersCount: storeInsights?.ordersCount ?? storeOrders.length,
        totalSpent: storeInsights?.totalSpent ?? null,
        avgOrderValue: storeInsights?.avgOrderValue ?? null,
        firstOrderAt: storeInsights?.firstOrderAt || storeOrders[storeOrders.length - 1]?.createdAt || null,
        lastOrderAt: storeInsights?.lastOrderAt || storeOrders[0]?.createdAt || null,
        productIds: purchasedProductIds,
        productNames: purchasedProductNames
      },
      askedAboutProductIds,
      recentQueries: texts.slice(-LIMITS.recentQueries),
      abandonedCartCount: storeInsights?.abandonedCartCount ?? null,
      lastCartAt: storeInsights?.lastCartAt || null,
      profileNotesPresent: Boolean(customer.notes && String(customer.notes).trim())
    };
  }

  return { getCustomer360 };
}

module.exports = { createCustomer360Service, LIMITS };
