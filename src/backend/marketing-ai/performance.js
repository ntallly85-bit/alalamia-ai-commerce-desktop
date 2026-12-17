'use strict';

const { summarizeSales } = require('../services/sales-analytics');

function createPerformance({ store, marketingTasks, logs } = {}) {
  async function sales({ days = 7, from = null, to = null } = {}) {
    try {
      const data = await store.salesSummary({ days, from, to });
      return { available: true, ...summarizeSales(data, { days, from, to }), rawSource: data.source || 'Laravel' };
    } catch (error) {
      logs?.warn?.('marketing_ai', 'تعذر جلب أداء المبيعات', { error: error.message });
      return { available: false, reason: error.message, source: null };
    }
  }

  function task(taskId) {
    const current = marketingTasks.get(Number(taskId));
    const recipients = current.recipients || [];
    const count = (status) => recipients.filter((item) => item.status === status).length;
    return {
      available: true,
      taskId: current.id,
      status: current.status,
      channel: current.channel,
      mode: current.mode,
      recipients: recipients.length,
      accepted: count('sent') + count('queued') + count('accepted'),
      failed: count('failed'),
      uncertain: count('uncertain'),
      delivered: recipients.filter((item) => Boolean(item.deliveredAt)).length,
      read: recipients.filter((item) => Boolean(item.readAt)).length,
      acceptedIsNotDelivered: true,
      note: 'accepted أو sent لا يعني delivered؛ التسليم لا يُثبت إلا عند وجود delivered_at.',
      source: 'Desktop marketing_recipients'
    };
  }

  async function report({ days = 7, taskId = null } = {}) {
    if (taskId) return task(taskId);
    return sales({ days });
  }

  return { sales, task, report };
}

module.exports = { createPerformance };
