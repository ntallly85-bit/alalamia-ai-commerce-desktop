'use strict';

const { priceOf, stockOf } = require('../../ai-engine/grounding');

function mapProduct(product) {
  const price = priceOf(product);
  const stock = stockOf(product);
  const currency = price.currency || product.currency || product.currency_code || null;
  const discountedPrice = product.discounted_price == null ? null : Number(product.discounted_price);
  const priceLabel = product.discounted_price_formatted
    || (discountedPrice != null ? `${discountedPrice}${currency ? ` ${currency}` : ''}` : price.label);
  return {
    id: product.id ?? product.product_id ?? null,
    name: product.name || product.title || null,
    price: price.value,
    unitPrice: product.unit_price == null ? null : Number(product.unit_price),
    priceLabel,
    currency,
    discountedPrice,
    discount: product.discount == null ? null : product.discount,
    stock: stock.known ? stock.count : null,
    stockKnown: stock.known,
    stockAvailable: stock.available ?? null,
    stockText: stock.text,
    categoryId: product.category_id ?? null,
    source: 'Laravel',
    raw: product
  };
}

function createProductIntelligence({ store, logs } = {}) {
  async function search(query, limit = 10) {
    if (!String(query || '').trim()) return { available: true, query: null, items: [], source: 'Laravel' };
    try {
      const data = await store.searchProducts({ query: String(query).trim(), limit: Math.min(20, Math.max(1, Number(limit) || 10)) });
      const items = (data.products || data.items || []).map(mapProduct);
      return { available: true, query: String(query).trim(), items, total: data.total ?? items.length, source: data.source || 'Laravel' };
    } catch (error) {
      logs?.warn?.('marketing_ai', 'تعذر جلب المنتجات من Laravel', { error: error.message });
      return { available: false, query: String(query).trim(), items: [], reason: error.message, source: null };
    }
  }

  async function resolve(query) {
    if (!query) return { available: true, product: null, source: 'Laravel' };
    const result = await search(query, 5);
    if (!result.available) return { ...result, product: null };
    const product = result.items[0] || null;
    return { ...result, product, reason: product ? null : 'product_not_found' };
  }

  function verifyOffer(product, offer) {
    if (!offer) return null;
    if (!product) return { ...offer, verified: false, status: 'proposed_unapproved', reason: 'product_not_verified' };
    if (offer.type === 'discount_percent') {
      const base = Number(product.price);
      const discounted = Number(product.discountedPrice);
      const computed = Number.isFinite(base) && Number.isFinite(discounted) && base > 0
        ? Math.round((1 - discounted / base) * 100) : null;
      const verified = Number(product.discount) === Number(offer.value) || computed === Number(offer.value);
      return { ...offer, verified, status: verified ? 'verified_from_laravel' : 'proposed_unapproved', computedPercent: computed };
    }
    return { ...offer, verified: false, status: 'proposed_unapproved', reason: 'offer_not_in_laravel' };
  }

  return { search, resolve, verifyOffer, mapProduct };
}

module.exports = { createProductIntelligence, mapProduct };
