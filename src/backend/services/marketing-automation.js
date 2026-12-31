'use strict';

/**
 * Phase 4 Task 3 — marketing & automation modules (built on existing services,
 * no duplication):
 *
 *  - abandoned-cart reminder flow (approval-gated): builds the audience +
 *    preflight + dry-run task through the EXISTING marketing services. It
 *    never sends; the existing human-approval path decides.
 *  - win-back campaign for inactive customers (draft only by default):
 *    same existing path, mode 'dry_run'.
 *  - monthly auto-report: conversations, conversion to cart, peak hours —
 *    generated locally from the local DB + store analytics. No external AI.
 *
 * Nothing here sends, schedules live, or writes store data.
 */

function hourOf(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.getHours();
}

function createMarketingAutomationService({ db, audience, marketingPreflight, marketingTasks, storeAnalytics, logs } = {}) {
  async function buildDraftTask({ mode, channel = 'sms', title = '', body, templateKey, templates, serviceType } = {}) {
    if (!audience || !marketingPreflight || !marketingTasks) throw new Error('خدمات التسويق غير متاحة');
    const template = templateKey ? templates?.getByKey?.(templateKey) : null;
    const messageBody = template?.body || body;
    const messageChannel = template?.channel || channel;
    if (!String(messageBody || '').trim()) throw new Error('نص الرسالة أو قالب معتمد مطلوب');
    const audienceData = await audience.build({ mode, limit: 5000 });
    if (audienceData.summary.matchingTotal > audienceData.summary.pageCount) {
      throw new Error(`الجمهور المطابق ${audienceData.summary.matchingTotal} أكبر من حد التجهيز ${audienceData.summary.pageCount}؛ ضيّق الفلاتر أولًا`);
    }
    const preflightData = await marketingPreflight.build({ audience: audienceData, channel: messageChannel, message: { title, body: messageBody } });
    if (preflightData.readiness?.ready !== true) {
      throw new Error(`Preflight غير جاهز: ${preflightData.readiness.blockers.join('، ')}`);
    }
    const task = await marketingTasks.create({ preflightId: preflightData.id, serviceType, mode: 'dry_run' });
    return {
      taskId: task.id,
      taskStatus: task.status,
      preflightId: preflightData.id,
      audienceTotal: audienceData.summary.matchingTotal,
      mode: 'dry_run',
      sendAttempted: false,
      approved: false
    };
  }

  async function abandonedCartReminder(params = {}) {
    return buildDraftTask({ ...params, mode: 'cart_abandoners', serviceType: 'reminder' });
  }

  async function winBackCampaign(params = {}) {
    return buildDraftTask({ ...params, mode: 'inactive', serviceType: 'campaign' });
  }

  async function monthlyReport({ days = 30 } = {}) {
    const windowDays = Math.min(90, Math.max(1, Number(days) || 30));
    const since = new Date(Date.now() - windowDays * 86400000).toISOString();

    let conversations = { total: 0, byHour: {} };
    let cartConversions = { drafts: 0, confirmed: 0 };
    try {
      const rows = db?.all
        ? db.all('SELECT created_at AS createdAt FROM conversations WHERE created_at >= ?', [since])
        : [];
      const byHour = {};
      for (const row of rows) {
        const h = hourOf(row.createdAt);
        if (h !== null) byHour[h] = (byHour[h] || 0) + 1;
      }
      conversations = { total: rows.length, byHour };
    } catch { /* report must still generate from analytics below */ }

    try {
      const drafts = db?.all
        ? db.all("SELECT status, COUNT(*) AS n FROM assistant_order_drafts WHERE created_at >= ? GROUP BY status", [since])
        : [];
      for (const row of drafts) {
        cartConversions.drafts += Number(row.n) || 0;
        if (['pending_approval', 'approved', 'awaiting_payment', 'paid'].includes(row.status)) {
          cartConversions.confirmed += Number(row.n) || 0;
        }
      }
    } catch { /* keep zeros */ }

    let analytics = null;
    try { analytics = storeAnalytics ? await storeAnalytics.overview({ days: windowDays }) : null; } catch { analytics = null; }

    const peakHours = Object.entries(conversations.byHour)
      .map(([hour, count]) => ({ hour: Number(hour), count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    return {
      generatedAt: new Date().toISOString(),
      periodDays: windowDays,
      localOnly: true,
      externalAiUsed: false,
      conversations: conversations.total,
      peakHours,
      cartConversion: {
        drafts: cartConversions.drafts,
        confirmed: cartConversions.confirmed,
        rate: cartConversions.drafts > 0 ? Number((cartConversions.confirmed / cartConversions.drafts).toFixed(4)) : 0
      },
      sales: analytics ? {
        orders: analytics.orders?.total ?? null,
        revenue: analytics.revenue?.total ?? null,
        limitations: analytics.limitations || []
      } : null
    };
  }

  return { abandonedCartReminder, winBackCampaign, monthlyReport };
}

module.exports = { createMarketingAutomationService };
