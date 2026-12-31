'use strict';

/**
 * Phase 4 Task 4 — inventory & finance basics (read-only reporting).
 *
 *  - Low-stock alerts: wraps the existing store.lowStock bridge call.
 *  - Supplier/product cost fields: the bridge/store exposes NO cost fields
 *    today (verified in Phase 3). This service therefore reports cost
 *    coverage honestly per product instead of inventing numbers, and the
 *    profit summary reuses the finance.profit_summary capability semantics:
 *    revenue is real, net profit stays null until a cost field exists.
 *  - No automatic price changes. Nothing here writes store data.
 */

function costOf(product) {
  const raw = product?.cost_price ?? product?.purchase_price ?? product?.costPrice ?? null;
  const value = raw === null ? null : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function createInventoryFinanceService({ store } = {}) {
  async function lowStockAlerts({ threshold = 5, limit = 20 } = {}) {
    const data = await store.lowStock({ threshold, limit });
    return {
      generatedAt: new Date().toISOString(),
      threshold: data.threshold ?? threshold,
      total: data.total ?? (data.items || []).length,
      source: data.source || null,
      coverage: data.coverage || null,
      items: (data.items || []).map((item) => ({
        id: item.id ?? null,
        name: item.name || item.title || '—',
        stock: item.stock ?? item.quantity ?? null,
        costPrice: costOf(item)
      })),
      priceChangesApplied: false
    };
  }

  async function costCoverage({ limit = 50 } = {}) {
    const data = await store.lowStock({ threshold: 0, limit });
    const items = data.items || [];
    const withCost = items.filter((item) => costOf(item) !== null).length;
    return {
      generatedAt: new Date().toISOString(),
      sampled: items.length,
      withCost,
      withoutCost: items.length - withCost,
      limitation: withCost === 0
        ? 'لا توجد حقول تكلفة شراء (cost_price) في بيانات الجسر/المتجر حاليًا؛ التغطية صفر والأرباح غير قابلة للحساب حتى تضاف الحقول بصلاحية مستقلة.'
        : 'التغطية جزئية؛ صافي الربح يُحسب فقط للمنتجات ذات التكلفة المسجلة.'
    };
  }

  async function profitSummary({ days = 7 } = {}) {
    const summary = await store.salesSummary({ days });
    return {
      ...summary,
      profit: null,
      profitComputable: false,
      limitation: 'لا توجد حقول تكلفة شراء (cost_price) في بيانات الجسر/المتجر، لذا لا يمكن حساب صافي الربح. الإيراد المعروض فعلي من المتجر، وأي رقم ربح سيكون مخترعًا.'
    };
  }

  return { lowStockAlerts, costCoverage, profitSummary };
}

module.exports = { createInventoryFinanceService, costOf };
