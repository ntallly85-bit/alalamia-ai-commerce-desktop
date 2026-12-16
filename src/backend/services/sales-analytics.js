'use strict';

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function metricFrom(data, key) {
  const total = finiteNumber(data?.totals?.[key]);
  if (total !== null) return total;
  if (!Array.isArray(data?.daily)) return null;
  const values = data.daily.map((row) => finiteNumber(row?.[key]));
  return values.length && values.every((value) => value !== null)
    ? values.reduce((sum, value) => sum + value, 0)
    : null;
}

function periodFrom(data, requested = {}) {
  return {
    from: requested.from || data?.period?.from || data?.from || null,
    to: requested.to || data?.period?.to || data?.to || null,
    days: Number.isInteger(data?.days) ? data.days : (Number.isInteger(requested.days) ? requested.days : null)
  };
}

function summarizeSales(data, requested = {}) {
  const orders = metricFrom(data, 'orders');
  const revenue = metricFrom(data, 'revenue');
  const aov = orders !== null && orders > 0 && revenue !== null ? revenue / orders : null;
  return {
    period: periodFrom(data, requested),
    orders,
    revenue,
    aov,
    currency: data?.currency || null,
    source: data?.source || null,
    dailyRows: Array.isArray(data?.daily) ? data.daily.length : 0,
    dataQuality: {
      ordersAvailable: orders !== null,
      revenueAvailable: revenue !== null,
      aovAvailable: aov !== null,
      sourceAvailable: Boolean(data?.source),
      complete: orders !== null && revenue !== null && Boolean(data?.source)
    }
  };
}

function compareMetric(current, previous) {
  if (current === null || previous === null) return { current, previous, delta: null, percentage: null };
  const delta = current - previous;
  return {
    current,
    previous,
    delta,
    percentage: previous === 0 ? null : (delta / Math.abs(previous)) * 100
  };
}

function compareSalesPeriods(currentData, previousData, periods = {}) {
  const current = summarizeSales(currentData, periods.current || {});
  const previous = summarizeSales(previousData, periods.previous || {});
  const currenciesMatch = !current.currency || !previous.currency || current.currency === previous.currency;
  return {
    current,
    previous,
    comparison: {
      orders: compareMetric(current.orders, previous.orders),
      revenue: currenciesMatch ? compareMetric(current.revenue, previous.revenue) : { current: null, previous: null, delta: null, percentage: null },
      aov: currenciesMatch ? compareMetric(current.aov, previous.aov) : { current: null, previous: null, delta: null, percentage: null }
    },
    currency: currenciesMatch ? (current.currency || previous.currency || null) : null,
    source: { current: current.source, previous: previous.source },
    dataQuality: {
      currenciesMatch,
      comparable: currenciesMatch && current.dataQuality.complete && previous.dataQuality.complete,
      reason: !currenciesMatch ? 'اختلاف العملة بين الفترتين' : (!current.dataQuality.complete || !previous.dataQuality.complete ? 'بيانات الطلبات أو الإيراد أو المصدر ناقصة' : null)
    }
  };
}

module.exports = { summarizeSales, compareSalesPeriods };
