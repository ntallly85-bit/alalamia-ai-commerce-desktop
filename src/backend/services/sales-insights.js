'use strict';

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function buildSalesRecommendations(data) {
  const orders = finite(data?.totals?.orders);
  const revenue = finite(data?.totals?.revenue);
  const currency = data?.currency || null;
  const source = data?.source || null;
  const period = data?.period || { days: data?.days || null, from: data?.from || null, to: data?.to || null };
  const recommendations = [];
  const blocked = [];

  if (orders === null || revenue === null || !source) {
    blocked.push({
      reason: 'بيانات الطلبات أو الإيراد أو المصدر غير مكتملة',
      source,
      period,
      missing: { orders: orders === null, revenue: revenue === null, source: !source }
    });
    return { recommendations, blocked, source, period, currency };
  }

  recommendations.push({
    type: 'sales_review',
    action: 'مراجعة أداء المبيعات',
    reason: `الفترة تحتوي على ${orders} طلب وإيراد ${revenue}${currency ? ` ${currency}` : ''}.`,
    evidence: { orders, revenue, currency, source, period }
  });

  const daily = Array.isArray(data.daily) ? data.daily : [];
  const withRevenue = daily.filter((row) => finite(row?.revenue) !== null);
  if (withRevenue.length >= 2) {
    const previous = withRevenue[withRevenue.length - 2];
    const latest = withRevenue[withRevenue.length - 1];
    if (latest.revenue < previous.revenue) {
      recommendations.push({
        type: 'sales_trend_review',
        action: 'مراجعة سبب انخفاض الإيراد في آخر يوم متاح',
        reason: `انخفض الإيراد من ${previous.revenue} إلى ${latest.revenue}.`,
        evidence: {
          previous: { day: previous.day || previous.date || null, revenue: previous.revenue },
          latest: { day: latest.day || latest.date || null, revenue: latest.revenue },
          currency, source, period
        }
      });
    }
  }

  return { recommendations, blocked, source, period, currency };
}

module.exports = { buildSalesRecommendations };
