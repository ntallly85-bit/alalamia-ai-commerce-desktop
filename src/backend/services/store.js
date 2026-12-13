'use strict';

const crypto = require('crypto');
const { now } = require('../db');
const { badRequest, AppError, ERROR_CODES } = require('../../shared/errors');

function createStoreService({ bridge, admin, db, logs }) {
  const searchCache = new Map();

  function config() {
    const connection = admin.getConnectionSettings();
    return {
      baseUrl: connection.baseUrl,
      apiVersion: connection.apiVersion,
      keyId: connection.keyId,
      timeoutMs: connection.timeoutMs,
      retry: connection.retry,
      secret: admin.getStoreSecret()
    };
  }

  async function health() {
    if (!admin.getStoreSecret()) {
      return { ok: false, error: 'لم يتم ضبط سر الجسر بعد', code: ERROR_CODES.BRIDGE_CONFIG };
    }
    return bridge.health();
  }

  function getCartSession(conversationId) {
    return db.get('SELECT * FROM cart_sessions WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1', [conversationId]);
  }

  async function ensureCart(conversationId) {
    let session = getCartSession(conversationId);
    if (session && session.remote_session) return session.remote_session;
    const result = await bridge.createCart();
    const guestId = String(result.data?.guest_id || '');
    if (!guestId) throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'لم يُرجع المتجر معرّف جلسة ضيف صالحًا', 502);
    const id = crypto.randomUUID();
    db.run('INSERT INTO cart_sessions (id, conversation_id, remote_session, created_at, updated_at) VALUES (?,?,?,?,?)',
      [id, conversationId, guestId, now(), now()]);
    return guestId;
  }

  async function searchProducts(params) {
    const key = JSON.stringify(params);
    const cached = searchCache.get(key);
    if (cached && cached.expires > Date.now()) return cached.data;
    const result = await bridge.searchProducts(params);
    searchCache.set(key, { data: result.data, expires: Date.now() + 120000 });
    if (searchCache.size > 200) searchCache.delete(searchCache.keys().next().value);
    return result.data;
  }

  async function getProduct(id) {
    if (!id) throw badRequest('معرّف المنتج مطلوب');
    return (await bridge.getProduct(Number(id))).data;
  }

  async function similarProducts(id, limit = 5) {
    return (await bridge.similarProducts(Number(id))).data;
  }

  async function listCategories() {
    return (await bridge.listCategories()).data;
  }

  async function listBrands(query, limit) {
    return (await bridge.listBrands({ query, limit })).data;
  }

  async function listVendors(query, limit) {
    return (await bridge.listVendors({ query, limit })).data;
  }

  async function listOffers(params = {}) {
    return (await bridge.listOffers(params)).data;
  }

  async function getCart(conversationId) {
    const guestId = await ensureCart(conversationId);
    return (await bridge.getCart(guestId)).data;
  }

  async function addToCart(conversationId, args) {
    const guestId = await ensureCart(conversationId);
    const result = await bridge.addToCart(guestId, Number(args.product_id), Number(args.quantity) || 1, args.color || null, {
      options: args.options || {},
      variations: args.variations,
      buy_now: Boolean(args.buy_now),
      idempotencyKey: `cart_add_${conversationId}_${args.product_id}_${Date.now()}`
    });
    return result.data;
  }

  async function updateCartQuantity(conversationId, itemId, quantity) {
    const guestId = await ensureCart(conversationId);
    return (await bridge.updateCartQuantity(guestId, Number(itemId), Number(quantity))).data;
  }

  async function removeCartItem(conversationId, itemId) {
    const guestId = await ensureCart(conversationId);
    return (await bridge.removeCartItem(guestId, Number(itemId))).data;
  }

  async function checkoutLink(conversationId) {
    const guestId = await ensureCart(conversationId);
    return (await bridge.checkoutLink(guestId)).data;
  }

  async function syncKnowledge() {
    const started = Date.now();
    const summary = { categories: 0, brands: 0, vendors: 0, errors: [] };
    const jobs = [
      ['category', listCategories, (d) => d.categories || []],
      ['brand', listBrands, (d) => d.brands || []],
      ['vendor', listVendors, (d) => d.vendors || []]
    ];
    for (const [type, loader, extract] of jobs) {
      try {
        const data = extract(await loader());
        summary[`${type}s`] = data.length;
        for (const item of data) {
          const refId = String(item.id || item.name);
          db.run(
            `INSERT INTO store_knowledge (type, ref_id, data, updated_at) VALUES (?,?,?,?)
             ON CONFLICT(type, ref_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at`,
            [type, refId, JSON.stringify(item), now()]
          );
        }
      } catch (error) {
        summary.errors.push(`${type}: ${error.message}`);
        logs.warn('knowledge', `فشل مزامنة ${type}`, { error: error.message });
      }
    }
    summary.durationMs = Date.now() - started;
    db.setSetting('knowledge.last_sync', now());
    logs.info('knowledge', 'مزامنة معرفة المتجر', summary);
    return summary;
  }

  function knowledgeStatus() {
    const counts = {};
    for (const row of db.all('SELECT type, COUNT(*) AS n FROM store_knowledge GROUP BY type')) counts[row.type] = row.n;
    return {
      lastSync: db.getSetting('knowledge.last_sync'),
      counts,
      total: Object.values(counts).reduce((sum, n) => sum + n, 0)
    };
  }

  function searchKnowledge(type, query, limit = 50) {
    const params = [`%${query || ''}%`, Number(limit)];
    return db.all(
      'SELECT type, ref_id, data, updated_at FROM store_knowledge WHERE type = ? AND data LIKE ? ORDER BY updated_at DESC LIMIT ?',
      [type, ...params]
    ).map((row) => ({ ...JSON.parse(row.data), updatedAt: row.updated_at }));
  }

  return {
    config, health, ensureCart, searchProducts, getProduct, similarProducts, listCategories,
    listBrands, listVendors, listOffers, getCart, addToCart, updateCartQuantity, removeCartItem,
    checkoutLink, syncKnowledge, knowledgeStatus, searchKnowledge
  };
}

module.exports = { createStoreService };
