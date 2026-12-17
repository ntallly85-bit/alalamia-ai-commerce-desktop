'use strict';

const { summarizeSales } = require('../services/sales-analytics');
const { buildSalesRecommendations } = require('../services/sales-insights');

function createDataIntelligence({ store, logs } = {}) {
  async function sales({ days = 7, from = null, to = null } = {}) {
    try {
      const data = await store.salesSummary({ days, from, to });
      return { available: true, data, summary: summarizeSales(data, { days, from, to }), source: data.source || 'Laravel' };
    } catch (error) {
      logs?.warn?.('marketing_ai', 'تعذر جلب ملخص المبيعات من Laravel', { error: error.message });
      return { available: false, data: null, summary: null, reason: error.message, source: null };
    }
  }

  async function recommendations({ days = 7 } = {}) {
    const result = await sales({ days });
    if (!result.available) return { available: false, recommendations: [], blocked: [{ reason: 'sales_data_unavailable', detail: result.reason }] };
    return { available: true, ...buildSalesRecommendations(result.data), summary: result.summary };
  }

  async function lowStock({ threshold = 5, limit = 20 } = {}) {
    try {
      return { available: true, ...(await store.lowStock({ threshold, limit })), source: 'Laravel' };
    } catch (error) {
      return { available: false, items: [], reason: error.message, source: null };
    }
  }

  return { sales, recommendations, lowStock };
}

module.exports = { createDataIntelligence };
