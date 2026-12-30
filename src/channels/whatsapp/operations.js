'use strict';

const { now } = require('../../backend/db');
const { badRequest, notFound } = require('../../shared/errors');

function createOperationsService({ db, settings, logs, events }) {
  // ---------------------------------------------------------------------------
  // 1. Auto Segmentation (VIP, inactive_30d, new, abandoned_cart)
  // ---------------------------------------------------------------------------
  function recomputeSegments() {
    const cfg = settings.get().segmentation;
    if (!cfg.enabled) return { updated: 0, skipped: true };
    const ts = now();
    const vipThreshold = Number(cfg.vipSpentThreshold) || 500000;
    const inactiveCutoff = new Date(Date.now() - (Number(cfg.inactiveDays) || 30) * 86400000).toISOString();
    const newCutoff = new Date(Date.now() - (Number(cfg.newCustomerDays) || 14) * 86400000).toISOString();

    db.run('DELETE FROM customer_segments');
    let count = 0;

    // VIP from store_customer_insights
    const vips = db.all('SELECT phone, total_spent, orders_count FROM store_customer_insights WHERE total_spent >= ? AND phone IS NOT NULL', [vipThreshold]);
    for (const r of vips) {
      upsertSegment(r.phone, 'VIP', Number(r.total_spent) || 0, { orders: r.orders_count }, ts);
      count += 1;
    }

    // New customers
    const news = db.all('SELECT phone, created_at FROM customers WHERE created_at >= ? AND phone IS NOT NULL', [newCutoff]);
    for (const r of news) {
      upsertSegment(r.phone, 'new', 1, { createdAt: r.created_at }, ts);
      count += 1;
    }

    // Inactive 30d
    const inactive = db.all(
      `SELECT c.phone, MAX(cx.last_message_at) AS last_at
       FROM customers c LEFT JOIN conversations cx ON cx.customer_id = c.id
       WHERE c.phone IS NOT NULL
       GROUP BY c.id
       HAVING last_at IS NULL OR last_at < ?`,
      [inactiveCutoff]
    );
    for (const r of inactive) {
      upsertSegment(r.phone, 'inactive_30d', 1, { lastAt: r.last_at }, ts);
      count += 1;
    }

    // Abandoned cart
    const carts = db.all("SELECT customer_phone, cart_total FROM abandoned_carts WHERE status IN ('detected','notified')");
    for (const r of carts) {
      upsertSegment(r.customer_phone, 'abandoned_cart', Number(r.cart_total) || 0, {}, ts);
      count += 1;
    }

    return { updated: count, refreshedAt: ts };
  }

  function upsertSegment(phone, segmentKey, score, metadata, ts) {
    const clean = String(phone || '').replace(/[^\d]/g, '');
    if (!clean) return;
    db.run(
      `INSERT INTO customer_segments (customer_phone, segment_key, score, metadata_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(customer_phone, segment_key) DO UPDATE SET score=excluded.score, metadata_json=excluded.metadata_json, updated_at=excluded.updated_at`,
      [clean, segmentKey, score, JSON.stringify(metadata || {}), ts]
    );
  }

  function listSegmentsSummary() {
    return db.all(
      `SELECT segment_key, COUNT(*) AS count, MAX(updated_at) AS updated_at
       FROM customer_segments GROUP BY segment_key ORDER BY count DESC`
    );
  }

  function getSegmentMembers(segmentKey, limit = 200) {
    return db.all(
      'SELECT * FROM customer_segments WHERE segment_key = ? ORDER BY score DESC, updated_at DESC LIMIT ?',
      [String(segmentKey), Math.min(500, Number(limit) || 200)]
    );
  }

  // ---------------------------------------------------------------------------
  // 2. Smart Agent Routing & SLA (> 5 min waiting)
  // ---------------------------------------------------------------------------
  function syncAgentsFromEmployees() {
    const employees = db.all("SELECT id, name FROM employees WHERE status = 'active'");
    const ts = now();
    for (const emp of employees) {
      db.run(
        `INSERT INTO agents (employee_id, name, status, max_concurrent, active_count, updated_at)
         VALUES (?, ?, 'online', 10, 0, ?)
         ON CONFLICT(employee_id) DO UPDATE SET name=excluded.name, updated_at=excluded.updated_at`,
        [emp.id, emp.name, ts]
      );
    }
    refreshAgentLoad();
    return listAgents();
  }

  function refreshAgentLoad() {
    const agents = db.all('SELECT id, employee_id FROM agents');
    for (const ag of agents) {
      if (!ag.employee_id) continue;
      const row = db.get("SELECT COUNT(*) AS n FROM conversations WHERE assignee_id = ? AND status IN ('open','pending','assigned')", [ag.employee_id]);
      db.run('UPDATE agents SET active_count = ? WHERE id = ?', [Number(row?.n) || 0, ag.id]);
    }
  }

  function listAgents() {
    refreshAgentLoad();
    return db.all('SELECT * FROM agents ORDER BY active_count ASC, last_assigned_at ASC');
  }

  function autoAssignConversation(conversationId) {
    const cfg = settings.get().routing;
    if (!cfg.enabled || !cfg.autoAssignOnHandoff) return null;
    refreshAgentLoad();
    const agent = db.get(
      `SELECT * FROM agents
       WHERE status = 'online' AND employee_id IS NOT NULL AND active_count < max_concurrent
       ORDER BY active_count ASC, COALESCE(last_assigned_at, '') ASC LIMIT 1`
    );
    if (!agent) return null;
    const ts = now();
    db.run("UPDATE conversations SET assignee_id = ?, status = 'assigned' WHERE id = ?", [agent.employee_id, Number(conversationId)]);
    db.run('UPDATE agents SET active_count = active_count + 1, last_assigned_at = ?, updated_at = ? WHERE id = ?', [ts, ts, agent.id]);
    events?.emit?.('conversation.assigned', { id: Number(conversationId), employeeId: agent.employee_id, auto: true });
    return { conversationId: Number(conversationId), agentId: agent.id, employeeId: agent.employee_id, agentName: agent.name };
  }

  function getWaitingAlerts() {
    const slaMinutes = Number(settings.get().routing.slaMinutes) || 5;
    const cutoff = new Date(Date.now() - slaMinutes * 60000).toISOString();
    const rows = db.all(
      `SELECT c.id, c.status, c.assignee_id, c.waiting_since, c.last_message_at, cu.name AS customer_name, cu.phone AS customer_phone,
              e.name AS assignee_name
       FROM conversations c
       JOIN customers cu ON cu.id = c.customer_id
       LEFT JOIN employees e ON e.id = c.assignee_id
       WHERE c.status IN ('open','pending','assigned')
         AND COALESCE(c.waiting_since, c.last_message_at) <= ?
         AND (SELECT role FROM messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1) = 'user'
       ORDER BY COALESCE(c.waiting_since, c.last_message_at) ASC LIMIT 100`,
      [cutoff]
    );
    return {
      slaMinutes,
      count: rows.length,
      items: rows.map((r) => ({
        ...r,
        waitMinutes: Math.max(0, Math.round((Date.now() - Date.parse(r.waiting_since || r.last_message_at)) / 60000)),
        urgent: true
      }))
    };
  }

  // ---------------------------------------------------------------------------
  // 3. A/B Testing (50/50 Template Experiments)
  // ---------------------------------------------------------------------------
  function createExperiment({ name, templateA, templateB, trafficSplit = 0.5 }) {
    if (!name || !templateA || !templateB) throw badRequest('الاسم والقالبان A و B مطلوبة');
    const ts = now();
    const split = Math.max(0.1, Math.min(0.9, Number(trafficSplit) || 0.5));
    db.run(
      `INSERT INTO template_experiments (name, template_a, template_b, traffic_split, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'running', ?, ?)`,
      [String(name).trim(), String(templateA).trim(), String(templateB).trim(), split, ts, ts]
    );
    return getExperiment(db.lastId());
  }

  function assignVariant(experimentId, phone) {
    const exp = db.get('SELECT * FROM template_experiments WHERE id = ?', [Number(experimentId)]);
    if (!exp) throw notFound('التجربة غير موجودة');
    const clean = String(phone || '').replace(/[^\d]/g, '');
    const existing = db.get(
      "SELECT variant FROM template_experiment_events WHERE experiment_id = ? AND phone = ? AND event_type = 'sent' LIMIT 1",
      [exp.id, clean]
    );
    const variant = existing ? existing.variant : (Math.random() < Number(exp.traffic_split || 0.5) ? 'A' : 'B');
    return { experimentId: exp.id, variant, templateName: variant === 'A' ? exp.template_a : exp.template_b };
  }

  function recordExperimentEvent({ experimentId, variant, phone, eventType = 'sent', orderId = null, revenue = 0 }) {
    db.run(
      `INSERT INTO template_experiment_events (experiment_id, variant, phone, event_type, order_id, revenue, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [Number(experimentId), variant === 'B' ? 'B' : 'A', String(phone || ''), String(eventType), orderId ? Number(orderId) : null, Number(revenue) || 0, now()]
    );
  }

  function getExperiment(id) {
    const exp = db.get('SELECT * FROM template_experiments WHERE id = ?', [Number(id)]);
    if (!exp) throw notFound('التجربة غير موجودة');
    const stats = {};
    for (const v of ['A', 'B']) {
      const sent = Number(db.get("SELECT COUNT(*) AS n FROM template_experiment_events WHERE experiment_id=? AND variant=? AND event_type='sent'", [exp.id, v])?.n || 0);
      const conv = Number(db.get("SELECT COUNT(*) AS n FROM template_experiment_events WHERE experiment_id=? AND variant=? AND event_type='converted'", [exp.id, v])?.n || 0);
      const rev = Number(db.get("SELECT COALESCE(SUM(revenue),0) AS s FROM template_experiment_events WHERE experiment_id=? AND variant=? AND event_type='converted'", [exp.id, v])?.s || 0);
      stats[v] = { sent, converted: conv, revenue: rev, conversionRate: sent > 0 ? Math.round((conv / sent) * 10000) / 100 : 0 };
    }
    let winner = null;
    if (stats.A.sent >= 10 && stats.B.sent >= 10) {
      winner = stats.A.conversionRate > stats.B.conversionRate ? 'A' : stats.B.conversionRate > stats.A.conversionRate ? 'B' : 'tie';
    }
    return { ...exp, stats, winner };
  }

  function listExperiments() {
    return db.all('SELECT id FROM template_experiments ORDER BY id DESC').map((r) => getExperiment(r.id));
  }

  // ---------------------------------------------------------------------------
  // 4. Analytics Dashboard + CSV Export
  // ---------------------------------------------------------------------------
  function getAnalytics(days = 30) {
    const safeDays = Math.min(365, Math.max(1, Number(days) || 30));
    const since = new Date(Date.now() - safeDays * 86400000).toISOString();

    const totalConversations = Number(db.get('SELECT COUNT(*) AS n FROM conversations WHERE created_at >= ?', [since])?.n || 0);
    const totalOrders = Number(db.get('SELECT COUNT(*) AS n FROM store_orders WHERE COALESCE(created_at, first_seen_at) >= ?', [since])?.n || 0);
    const revenue = Number(db.get('SELECT COALESCE(SUM(amount),0) AS s FROM store_orders WHERE COALESCE(created_at, first_seen_at) >= ?', [since])?.s || 0);
    const aov = totalOrders > 0 ? Math.round((revenue / totalOrders) * 100) / 100 : 0;
    const conversionRate = totalConversations > 0 ? Math.round((totalOrders / totalConversations) * 10000) / 100 : 0;

    const avgRespRow = db.get(
      `SELECT AVG((julianday(first_response_at) - julianday(last_inbound_at)) * 86400.0) AS avg_sec
       FROM conversations WHERE first_response_at IS NOT NULL AND last_inbound_at IS NOT NULL AND created_at >= ?`,
      [since]
    );
    const avgResponseSeconds = avgRespRow?.avg_sec != null ? Math.max(0, Math.round(Number(avgRespRow.avg_sec))) : 0;

    const topTemplates = db.all(
      `SELECT template_name, COUNT(*) AS sent
       FROM whatsapp_message_events
       WHERE event_type = 'sent' AND template_name IS NOT NULL AND created_at >= ?
       GROUP BY template_name ORDER BY sent DESC LIMIT 10`,
      [since]
    );

    const sentimentBreakdown = db.all(
      `SELECT COALESCE(sentiment, 'neutral') AS sentiment, COUNT(*) AS count
       FROM messages WHERE role = 'user' AND created_at >= ?
       GROUP BY COALESCE(sentiment, 'neutral')`,
      [since]
    );

    const codSummary = db.all(
      `SELECT status, COUNT(*) AS count FROM wa_cod_confirmations WHERE created_at >= ? GROUP BY status`,
      [since]
    );

    const cartsTotal = Number(db.get('SELECT COUNT(*) AS n FROM abandoned_carts WHERE detected_at >= ?', [since])?.n || 0);
    const cartsRecovered = Number(db.get("SELECT COUNT(*) AS n FROM abandoned_carts WHERE status='recovered' AND detected_at >= ?", [since])?.n || 0);

    return {
      days: safeDays,
      since,
      kpis: {
        totalConversations,
        totalOrders,
        revenue,
        aov,
        conversionRate,
        avgResponseSeconds,
        abandonedCarts: cartsTotal,
        recoveredCarts: cartsRecovered,
        cartRecoveryRate: cartsTotal > 0 ? Math.round((cartsRecovered / cartsTotal) * 10000) / 100 : 0
      },
      topTemplates,
      sentimentBreakdown,
      codSummary,
      segments: listSegmentsSummary()
    };
  }

  function exportAnalyticsCsv(days = 30) {
    const data = getAnalytics(days);
    const lines = [
      'metric,value',
      `days,${data.days}`,
      `total_conversations,${data.kpis.totalConversations}`,
      `total_orders,${data.kpis.totalOrders}`,
      `revenue,${data.kpis.revenue}`,
      `aov,${data.kpis.aov}`,
      `conversion_rate_percent,${data.kpis.conversionRate}`,
      `avg_response_seconds,${data.kpis.avgResponseSeconds}`,
      `abandoned_carts,${data.kpis.abandonedCarts}`,
      `recovered_carts,${data.kpis.recoveredCarts}`,
      `cart_recovery_rate_percent,${data.kpis.cartRecoveryRate}`
    ];
    return lines.join('\n') + '\n';
  }

  return {
    recomputeSegments,
    listSegmentsSummary,
    getSegmentMembers,
    syncAgentsFromEmployees,
    listAgents,
    autoAssignConversation,
    getWaitingAlerts,
    createExperiment,
    assignVariant,
    recordExperimentEvent,
    getExperiment,
    listExperiments,
    getAnalytics,
    exportAnalyticsCsv
  };
}

module.exports = { createOperationsService };
