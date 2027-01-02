'use strict';

const { createRelayPoller } = require('./services/relay-poller');

const http = require('http');
const dgram = require('dgram');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { WebSocketServer } = require('ws');
const { PERMISSIONS } = require('../shared/permissions');
const { AppError, ERROR_CODES, badRequest, unauthorized, notFound, forbidden } = require('../shared/errors');
const { APP_VERSION } = require('../shared/constants');
const { validateAttachment } = require('../shared/attachments');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

// Route handlers read query values both as properties (query.limit) and through
// URLSearchParams (query.get('limit')), so the context exposes both shapes.
function queryParams(searchParams) {
  const values = {};
  for (const [key, value] of searchParams.entries()) {
    if (!Object.prototype.hasOwnProperty.call(values, key)) values[key] = value;
  }
  return { ...values, get: (name) => searchParams.get(name) };
}

function createApiServer({ config, db, services, logs, events }) {
  const dashboardDir = path.join(__dirname, '..', 'dashboard');
  const clients = new Set();
  const deviceClients = new Set();
  let discoverySocket = null;

  const routes = [];
  const route = (method, pattern, permission, handler) => routes.push({ method, pattern, permission, handler });

  function dialogueSession(value) {
    const id = String(value ?? 'default').trim();
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw badRequest('معرف جلسة الحوار غير صالح');
    return id;
  }

  route('GET', /^\/health$/, null, () => {
    let bridgeConfigured = false;
    try { bridgeConfigured = !!services.admin.getStoreSecret(); } catch { bridgeConfigured = false; }
    return {
      status: 'ok',
      app: 'Alalamia AI Commerce System',
      version: APP_VERSION,
      // علامات الميزات تسمح للسكربت بمعرفة هل الخادم المشغّل يشمل الإصلاحات الحديثة.
      features: ['app-version-gate', 'quick-send-lifecycle'],
      time: new Date().toISOString(),
      bridgeConfigured
    };
  });

  route('POST', /^\/api\/auth\/login$/, null, ({ body, req }) => {
    return services.auth.login(body.username, body.password, { ip: req.socket.remoteAddress, totpCode: body.totpCode });
  });
  route('POST', /^\/api\/auth\/logout$/, null, ({ employee, token }) => {
    services.auth.logout(token);
    return { ok: true };
  });
  route('POST', /^\/api\/auth\/sessions\/revoke-all$/, null, ({ employee }) => services.auth.revokeAllSessions(employee.id));
  route('GET', /^\/api\/auth\/me$/, null, ({ employee }) => ({ user: employee, permissions: services.auth.permissionsFor(employee) }));
  route('POST', /^\/api\/auth\/change-password$/, null, ({ employee, body }) => {
    services.auth.changePassword(employee.id, body.currentPassword, body.newPassword);
    return { ok: true };
  });
  route('GET', /^\/api\/auth\/totp$/, null, ({ employee }) => services.auth.getTotpStatus(employee.id));
  route('POST', /^\/api\/auth\/totp\/setup$/, null, ({ employee }) => services.auth.setupTotp(employee.id));
  route('POST', /^\/api\/auth\/totp\/enable$/, null, ({ employee, body }) => services.auth.enableTotp(employee.id, body.code));
  route('POST', /^\/api\/auth\/totp\/disable$/, null, ({ employee, body }) => services.auth.disableTotp(employee.id, body.code, body.password));

  route('POST', /^\/api\/v1\/android\/devices\/register$/, null, ({ body }) => services.devices.register(body));
  route('POST', /^\/api\/v1\/android\/provision$/, null, ({ body, req }) => services.provisioning.provision(body, services.provisioning.resolveClient(req)));
  route('POST', /^\/api\/v1\/android\/devices\/challenge$/, null, ({ body }) => services.provisioning.challenge(body));
  route('POST', /^\/api\/v1\/android\/devices\/refresh$/, null, ({ body }) => services.provisioning.refresh(body));
  route('POST', /^\/api\/v1\/android\/devices\/pair$/, null, ({ body }) => services.devices.pair(body.deviceUuid || body.device_uuid, body.pairingCode || body.pairing_code));
  route('POST', /^\/api\/v1\/android\/devices\/authenticate$/, null, ({ body }) => services.deviceAuth.authenticate(body.deviceUuid || body.device_uuid, body.credential));
  route('POST', /^\/api\/v1\/android\/devices\/heartbeat$/, null, ({ body, token }) => services.deviceAuth.heartbeat(token, body));
  route('POST', /^\/api\/v1\/android\/devices\/push-token$/, null, ({ body, deviceSession }) => services.pushTokens.register(deviceSession.deviceId, body.token));
  route('DELETE', /^\/api\/v1\/android\/devices\/push-token$/, null, ({ body, deviceSession }) => services.pushTokens.remove(deviceSession.deviceId, body.token));
  route('GET', /^\/api\/v1\/android\/sync$/, null, ({ query, deviceSession }) => services.sync.pull(deviceSession.deviceId, query.get('cursor'), query.get('limit')));
  route('POST', /^\/api\/v1\/android\/sync\/ack$/, null, ({ body, deviceSession }) => services.sync.ack(deviceSession.deviceId, body.cursor));
  route('POST', /^\/api\/v1\/android\/data\/batch$/, null, ({ body, deviceSession }) => services.androidData.ingest(deviceSession, body));
  route('POST', /^\/api\/v1\/android\/conversations\/(\d+)\/messages$/, null, ({ params, body, deviceSession }) => services.androidMessages.send(deviceSession, Number(params[0]), body));
  route('POST', /^\/api\/v1\/android\/devices\/(\d+)\/renew$/, null, ({ params, deviceSession, token }) => services.deviceAuth.renew(Number(params[0]), token));
  route('POST', /^\/api\/v1\/android\/devices\/(\d+)\/logout$/, null, ({ params, deviceSession, token }) => {
    if (deviceSession.deviceId !== Number(params[0])) throw unauthorized('جلسة الجهاز لا تطابق الجهاز المطلوب');
    return services.deviceAuth.logout(token);
  });
  route('GET', /^\/api\/android\/devices$/, PERMISSIONS.ANDROID_DEVICES_VIEW, ({ query }) => ({ items: services.devices.list({ status: query.status, approvalStatus: query.approvalStatus }) }));
  route('GET', /^\/api\/android\/devices\/(\d+)$/, PERMISSIONS.ANDROID_DEVICES_VIEW, ({ params }) => services.devices.get(Number(params[0])));
  route('POST', /^\/api\/android\/devices\/(\d+)\/approve$/, PERMISSIONS.ANDROID_DEVICES_MANAGE, ({ params, employee }) => services.devices.approve(Number(params[0]), employee));
  route('POST', /^\/api\/android\/devices\/(\d+)\/disable$/, PERMISSIONS.ANDROID_DEVICES_MANAGE, ({ params, employee }) => services.devices.setStatus(Number(params[0]), 'disabled', employee));
  route('POST', /^\/api\/android\/devices\/(\d+)\/enable$/, PERMISSIONS.ANDROID_DEVICES_MANAGE, ({ params, employee }) => services.devices.setStatus(Number(params[0]), 'active', employee));
  route('POST', /^\/api\/android\/devices\/(\d+)\/revoke$/, PERMISSIONS.ANDROID_DEVICES_MANAGE, ({ params, employee }) => services.devices.revoke(Number(params[0]), employee));
  route('POST', /^\/api\/android\/devices\/(\d+)\/sync-scope$/, PERMISSIONS.ANDROID_DEVICES_MANAGE, ({ params, body, employee }) => services.devices.setSyncScope(Number(params[0]), body.scope, employee));
  route('POST', /^\/api\/v1\/android\/devices\/command-key$/, null, ({ deviceSession }) => services.capabilities.rotateCommandKey(deviceSession.deviceId));
  route('GET', /^\/api\/v1\/android\/commands$/, null, ({ query, deviceSession }) => services.capabilities.pullForDevice(deviceSession.deviceId, query.get('after')));
  route('POST', /^\/api\/v1\/android\/commands\/([A-Za-z0-9-]+)\/ack$/, null, ({ params, deviceSession }) => services.capabilities.acknowledge(deviceSession.deviceId, params[0]));
  route('POST', /^\/api\/v1\/android\/commands\/([A-Za-z0-9-]+)\/result$/, null, ({ params, body, deviceSession }) => services.capabilities.reportResult(deviceSession.deviceId, params[0], body));
  route('GET', /^\/api\/capabilities$/, PERMISSIONS.AI_VIEW, () => ({ items: services.capabilities.list() }));
  route('GET', /^\/api\/mcp\/status$/, PERMISSIONS.AI_VIEW, async ({ query }) => {
    const mcp = services.mcp;
    const available = Boolean(mcp) && mcp.unavailable !== true && mcp.isClosed?.() !== true;
    if (!available) return { available: false, toolCount: 0, tools: [], error: mcp?.error || 'خدمة MCP غير متاحة حاليًا' };
    const startedAt = Date.now();
    const result = await mcp.listTools();
    const tools = Array.isArray(result?.tools) ? result.tools : [];
    const metadata = Array.isArray(mcp.toolMetadata) ? mcp.toolMetadata : [];
    const metadataByName = new Map(metadata.map((item) => [item.name, item]));
    const byCapability = new Map(metadata.map((item) => [item.capability, item]));
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    const rows = db.all(`SELECT c.id, c.intent, c.status, c.plan, c.result, c.employee_id, c.created_at, c.updated_at,
      e.name AS employee_name FROM ai_commands c LEFT JOIN employees e ON e.id = c.employee_id
      WHERE c.created_at >= ? ORDER BY c.id DESC LIMIT 250`, [since]);
    const calls = rows.map((row) => {
      let plan = null;
      let resultData = null;
      try { plan = row.plan ? JSON.parse(row.plan) : null; } catch { plan = null; }
      try { resultData = row.result ? JSON.parse(row.result) : null; } catch { resultData = null; }
      const tool = byCapability.get(plan?.capability);
      if (!tool) return null;
      return {
        commandId: row.id,
        tool: tool.name,
        capability: tool.capability,
        status: row.status,
        state: row.status === 'completed' ? 'completed_verified' : row.status,
        employeeName: row.employee_name || 'النظام/غير معروف',
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        resultSummary: resultData?.summary || resultData?.message || resultData?.error || null
      };
    }).filter(Boolean);
    const statusFilter = String(query.get('status') || '').trim();
    const filteredCalls = statusFilter ? calls.filter((item) => item.status === statusFilter) : calls;
    const counts = calls.reduce((acc, item) => { acc.total += 1; acc[item.status] = (acc[item.status] || 0) + 1; return acc; }, { total: 0 });
    const successful = counts.completed || 0;
    const failed = (counts.failed || 0) + (counts.rejected || 0);
    return {
      available: true,
      toolCount: tools.length,
      tools: tools.map((tool) => ({
        name: tool.name,
        title: tool.title || tool.name,
        description: tool.description || '',
        inputSchema: tool.inputSchema || { type: 'object', properties: {} },
        ...(metadataByName.get(tool.name) || {})
      })),
      diagnostics: { client: 'in-process', server: 'connected', listToolsMs: Date.now() - startedAt, checkedAt: new Date().toISOString() },
      stats: { windowDays: 7, total: counts.total, successful, failed, pending: (counts.awaiting_approval || 0) + (counts.planned || 0), byStatus: counts },
      calls: filteredCalls.slice(0, Math.min(100, Math.max(1, Number(query.get('limit')) || 50)))
    };
  });
  route('POST', /^\/api\/android\/devices\/(\d+)\/commands$/, PERMISSIONS.ANDROID_DEVICES_MANAGE, ({ params, body, employee }) => services.commandCenter.submitCapability({ capability: body.capability, params: body.params, deviceId: Number(params[0]), employeeId: employee.id, throwOnError: true }));
  route('GET', /^\/api\/android\/commands$/, PERMISSIONS.ANDROID_DEVICES_VIEW, ({ query }) => services.capabilities.listCommands({ deviceId: query.get('deviceId'), status: query.get('status'), limit: query.get('limit') }));
  route('GET', /^\/api\/android\/commands\/([A-Za-z0-9-]+)$/, PERMISSIONS.ANDROID_DEVICES_VIEW, ({ params }) => services.capabilities.getCommand(params[0]));
  route('POST', /^\/api\/android\/commands\/([A-Za-z0-9-]+)\/cancel$/, PERMISSIONS.ANDROID_DEVICES_MANAGE, ({ params, employee }) => services.capabilities.cancelCommand(params[0], employee.id));
  route('POST', /^\/api\/android\/data\/dedupe$/, PERMISSIONS.ANDROID_DATA_MANAGE, ({ body }) => services.androidData.dedupe({ kind: body?.kind || 'all', scope: body?.scope || 'all', dryRun: body?.dryRun === true }));
  route('GET', /^\/api\/android\/data\/summary$/, PERMISSIONS.ANDROID_DATA_VIEW, () => services.androidData.summary());
  route('GET', /^\/api\/android\/data\/(contacts|messages|calls|notifications)$/, PERMISSIONS.ANDROID_DATA_VIEW, ({ params, query }) => services.androidData.list(params[0], { deviceId: query.get('deviceId'), query: query.get('q'), limit: query.get('limit') }));

  route('GET', /^\/api\/stats$/, PERMISSIONS.DASHBOARD_VIEW, () => ({
    ...services.messaging.stats(),
    bridge: services.bridgeStatus(),
    knowledge: services.store.knowledgeStatus(),
    tasks: services.tasks.list(5)
  }));
  route('GET', /^\/api\/diagnostics$/, PERMISSIONS.SETTINGS_VIEW, () => services.diagnostics());

  route('GET', /^\/api\/conversations$/, PERMISSIONS.CONVERSATIONS_VIEW, ({ query }) => {
    return services.messaging.listConversations({
      status: query.status, assigneeId: query.assignee, q: query.q,
      limit: query.limit || 50, offset: query.offset || 0
    });
  });
  route('POST', /^\/api\/conversations$/, PERMISSIONS.CONVERSATIONS_REPLY, ({ body }) => {
    return services.channelManager.handleInbound({
      channelId: body.channelId || null, phone: body.phone || `local-${Date.now()}`,
      name: body.name || 'عميل محلي', text: body.text, autoReply: body.autoReply !== false,
      debounce: false
    });
  });
  route('POST', /^\/api\/attachments\/validate$/, PERMISSIONS.CONVERSATIONS_REPLY, ({ body }) => validateAttachment(body));
  route('GET', /^\/api\/conversations\/(\d+)$/, PERMISSIONS.CONVERSATIONS_VIEW, ({ params }) => services.messaging.getConversation(Number(params[0])));
  route('POST', /^\/api\/conversations\/(\d+)\/messages$/, PERMISSIONS.CONVERSATIONS_REPLY, async ({ params, body, employee }) => {
    return services.channelManager.sendFromEmployee(Number(params[0]), employee, body.text);
  });
  route('POST', /^\/api\/conversations\/(\d+)\/inbound$/, PERMISSIONS.CONVERSATIONS_REPLY, ({ params, body }) => {
    const conversation = services.messaging.getConversation(Number(params[0]));
    return services.channelManager.handleInbound({
      channelId: conversation.channelId, phone: conversation.customerPhone,
      name: conversation.customer?.name, text: body.text, autoReply: body.autoReply !== false,
      debounce: false
    });
  });
  route('POST', /^\/api\/conversations\/(\d+)\/assign$/, PERMISSIONS.CONVERSATIONS_ASSIGN, ({ params, body }) => services.messaging.assign(Number(params[0]), body.employeeId ? Number(body.employeeId) : null));
  route('POST', /^\/api\/conversations\/(\d+)\/status$/, PERMISSIONS.CONVERSATIONS_CLOSE, ({ params, body }) => services.messaging.setStatus(Number(params[0]), body.status));
  route('POST', /^\/api\/conversations\/(\d+)\/ai$/, PERMISSIONS.AI_MANAGE, ({ params, body }) => services.messaging.setAiEnabled(Number(params[0]), !!body.enabled));
  route('POST', /^\/api\/conversations\/(\d+)\/handoff$/, PERMISSIONS.CONVERSATIONS_ASSIGN, ({ params, body }) => services.messaging.handoff(Number(params[0]), body.reason || 'طلب من الموظف'));
  // وضع copilot: مراجعة ردود المساعد المقترحة قبل إرسالها للعميل.
  route('GET', /^\/api\/ai\/replies$/, PERMISSIONS.AI_VIEW, ({ query }) => services.channelManager.listSuggestions({ status: query.status }));
  route('POST', /^\/api\/ai\/replies\/([A-Za-z0-9-]+)\/send$/, PERMISSIONS.CONVERSATIONS_REPLY, async ({ params, employee }) => {
    return services.channelManager.sendSuggestion(params[0], employee);
  });
  route('POST', /^\/api\/ai\/replies\/([A-Za-z0-9-]+)\/reject$/, PERMISSIONS.CONVERSATIONS_REPLY, ({ params, body, employee }) => {
    return services.channelManager.rejectSuggestion(params[0], employee, body?.reason);
  });

  // قاعدة المعرفة: مدخلات يديرها مدير المتجر ويستشيرها البوت الحالي عند الرد.
  route('GET', /^\/api\/kb\/entries$/, PERMISSIONS.AI_VIEW, ({ query }) => services.kb.listEntries({
    category: query.category, status: query.status, q: query.q, page: query.page, limit: query.limit
  }));
  route('GET', /^\/api\/kb\/stats$/, PERMISSIONS.AI_VIEW, () => ({ ...services.kb.stats(), categories: services.kb.categories }));
  route('POST', /^\/api\/kb\/entries$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.kb.createEntry(body || {}, employee));
  route('GET', /^\/api\/kb\/entries\/(\d+)$/, PERMISSIONS.AI_VIEW, ({ params }) => services.kb.getEntry(Number(params[0])));
  route('PUT', /^\/api\/kb\/entries\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params, body }) => services.kb.updateEntry(Number(params[0]), body || {}));
  route('DELETE', /^\/api\/kb\/entries\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.kb.archiveEntry(Number(params[0])));
  route('POST', /^\/api\/kb\/entries\/(\d+)\/publish$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.kb.publishEntry(Number(params[0])));
  route('POST', /^\/api\/kb\/import$/, PERMISSIONS.AI_MANAGE, ({ body }) => services.kb.importEntries(body?.items || body));
  route('GET', /^\/api\/kb\/export$/, PERMISSIONS.AI_MANAGE, ({ query }) => ({ items: services.kb.exportEntries({ status: query.status }) }));
  route('POST', /^\/api\/kb\/search$/, PERMISSIONS.AI_VIEW, ({ body }) => ({ items: services.kb.retrieve(body?.q || body?.text || '', { limit: body?.limit || 3 }) }));

  // مسودات الطلبات المحادثية وإحصاءات البوت.
  route('GET', /^\/api\/order-drafts$/, PERMISSIONS.CONVERSATIONS_VIEW, ({ query }) => services.orderDrafts.list({
    status: query.status, phone: query.phone, limit: query.limit
  }));
  route('POST', /^\/api\/order-drafts\/(\d+)\/approve$/, PERMISSIONS.CONVERSATIONS_REPLY, ({ params, employee }) => {
    return services.orderDrafts.approve(Number(params[0]), employee);
  });
  route('POST', /^\/api\/order-drafts\/(\d+)\/cancel$/, PERMISSIONS.CONVERSATIONS_REPLY, ({ params, body, employee }) => {
    return services.orderDrafts.cancel(Number(params[0]), { employee, reason: body?.reason });
  });
  route('GET', /^\/api\/order-drafts\/(\d+)\/flow$/, PERMISSIONS.CONVERSATIONS_VIEW, ({ params }) => services.orderDrafts.getFlow(Number(params[0])));
  route('POST', /^\/api\/order-drafts\/(\d+)\/payment\/awaiting$/, PERMISSIONS.CONVERSATIONS_REPLY, ({ params, body, employee }) => services.orderDrafts.markAwaitingPayment(Number(params[0]), { employee, reason: body?.reason, source: body?.source || 'manual' }));
  route('POST', /^\/api\/order-drafts\/(\d+)\/payment\/paid$/, PERMISSIONS.CONVERSATIONS_REPLY, ({ params, body, employee }) => services.orderDrafts.markPaid(Number(params[0]), { employee, reason: body?.reason, source: body?.source || 'manual' }));
  route('POST', /^\/api\/order-drafts\/(\d+)\/payment\/failed$/, PERMISSIONS.CONVERSATIONS_REPLY, ({ params, body, employee }) => services.orderDrafts.markFailed(Number(params[0]), { employee, reason: body?.reason, source: body?.source || 'manual' }));
  // Phase 6: Jeeb payment review queue (read-only; resolution uses the guarded payment endpoints above).
  route('GET', /^\/api\/order-drafts\/payment-review$/, PERMISSIONS.CONVERSATIONS_VIEW, ({ query }) => services.orderDrafts.paymentReviewQueue({ limit: query.limit }));
  route('GET', /^\/api\/bot\/insights$/, PERMISSIONS.AI_VIEW, ({ query }) => services.orderDrafts.insights({ days: query.days }));

  // قاعدة منصة التسويق المستقلة (قراءة فقط).
  // تكامل ميتا Conversions API (أحداث المتجر لتحسين الإعلانات).
  route('GET', /^\/api\/meta\/capi\/settings$/, PERMISSIONS.SETTINGS_VIEW, () => services.conversionsApi.getSettings());
  route('POST', /^\/api\/meta\/capi\/settings$/, PERMISSIONS.SETTINGS_MANAGE, ({ body }) => services.conversionsApi.saveSettings(body));
  route('POST', /^\/api\/meta\/capi\/events$/, PERMISSIONS.SETTINGS_MANAGE, ({ body }) => services.conversionsApi.sendEvent(body));
  route('GET', /^\/api\/meta\/capi\/events$/, PERMISSIONS.SETTINGS_VIEW, ({ query }) => services.conversionsApi.listEvents({ limit: query.limit }));

  // قراءة إعلانات ميتا (حساب إعلاني وحملات وملخص أداء) — بلا كتابة.
  route('GET', /^\/api\/meta\/ads\/settings$/, PERMISSIONS.SETTINGS_VIEW, () => services.metaAds.getSettings());
  route('POST', /^\/api\/meta\/ads\/settings$/, PERMISSIONS.SETTINGS_MANAGE, ({ body }) => services.metaAds.saveSettings(body));
  route('GET', /^\/api\/meta\/ads\/insights$/, PERMISSIONS.SETTINGS_VIEW, ({ query }) => {
    return services.metaAds.insights({ since: query.since, until: query.until, level: query.level, limit: query.limit });
  });
  route('GET', /^\/api\/meta\/ads\/campaigns$/, PERMISSIONS.SETTINGS_VIEW, ({ query }) => services.metaAds.campaigns({ limit: query.limit }));
  // عملاء Meta Lead Ads المقروءون من قاعدة المنصة (يستقبلهم ويب هوك على السيرفر).
  route('GET', /^\/api\/meta\/leads$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => services.metaLeads.list({ status: query.status, limit: query.limit }));
  route('POST', /^\/api\/meta\/leads\/(\d+)\/status$/, PERMISSIONS.CUSTOMERS_EDIT, ({ params, body }) => services.metaLeads.mark({ id: Number(params[0]), status: body.status }));

  route('GET', /^\/api\/marketing\/platform\/status$/, PERMISSIONS.STORE_VIEW, () => services.store.marketingPlatformStatus());
  route('GET', /^\/api\/marketing\/platform\/([a-z_]+)$/, PERMISSIONS.STORE_VIEW, ({ params, query }) => {
    return services.store.marketingPlatformList(params[0], { status: query.status, limit: query.limit });
  });

  route('POST', /^\/api\/customer-chat\/sessions$/, PERMISSIONS.CONVERSATIONS_REPLY, ({ body }) => services.messaging.createSimulatorConversation({ name: body.name }));
  route('GET', /^\/api\/customer-chat\/sessions$/, PERMISSIONS.CONVERSATIONS_VIEW, ({ query }) => services.messaging.listSimulatorConversations(Number(query.limit) || 20));
  route('GET', /^\/api\/customer-chat\/sessions\/(\d+)$/, PERMISSIONS.CONVERSATIONS_VIEW, ({ params }) => services.messaging.simulatorConversation(Number(params[0])));
  route('POST', /^\/api\/customer-chat\/sessions\/(\d+)\/messages$/, PERMISSIONS.CONVERSATIONS_REPLY, async ({ params, body }) => {
    const conversation = services.messaging.simulatorConversation(Number(params[0]));
    const text = String(body.text || '').trim();
    if (!text) throw badRequest('نص رسالة العميل مطلوب');
    await services.channelManager.handleInbound({
      channelId: null,
      phone: conversation.customerPhone,
      name: conversation.customer?.name,
      text,
      autoReply: body.autoReply !== false,
      debounce: false
    });
    return services.messaging.simulatorConversation(conversation.id);
  });
  route('GET', /^\/api\/customer-chat\/sessions\/(\d+)\/diagnostics$/, PERMISSIONS.AI_MANAGE, ({ params }) => {
    const conversation = services.messaging.simulatorConversation(Number(params[0]));
    return services.agent.simulatorDiagnostics(conversation.id);
  });
  route('POST', /^\/api\/customer-chat\/sessions\/(\d+)\/reset$/, PERMISSIONS.CONVERSATIONS_REPLY, async ({ params }) => {
    const conversation = services.messaging.simulatorConversation(Number(params[0]));
    await services.agent.resetSimulator(conversation.id);
    return services.messaging.resetSimulatorConversation(conversation.id);
  });

  route('GET', /^\/api\/customers$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => query.segment
    ? services.messaging.segmentCustomers({ segment: query.segment, days: query.days, limit: query.limit })
    : services.messaging.listCustomers({ q: query.q, limit: query.limit || 100, offset: query.offset || 0 }));
  route('POST', /^\/api\/campaigns\/preview$/, PERMISSIONS.CUSTOMERS_VIEW, ({ body }) => services.messaging.previewCampaign(body || {}));
  route('POST', /^\/api\/campaigns\/plan$/, PERMISSIONS.CUSTOMERS_VIEW, ({ body }) => services.messaging.planCampaign(body?.preview, body?.schedule || {}));
  route('POST', /^\/api\/campaigns\/approve$/, PERMISSIONS.CUSTOMERS_VIEW, ({ body, employee }) => services.messaging.approveCampaignPlanLocal(body?.plan, { employeeId: employee?.id }));
  route('GET', /^\/api\/customers\/(\d+)$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params }) => services.messaging.getCustomer(Number(params[0])));
  route('GET', /^\/api\/customers\/(\d+)\/360$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params, query }) => services.customer360.getCustomer360(Number(params[0]), { conversations: query.conversations, messages: query.messages }));
  route('POST', /^\/api\/crm\/customer-segments\/refresh$/, PERMISSIONS.CUSTOMERS_VIEW, ({ body }) => services.purchaseSegments.refresh(body || {}));
  route('POST', /^\/api\/crm\/customer-segments\/preview$/, PERMISSIONS.CUSTOMERS_VIEW, async ({ body }) => {
    await services.purchaseSegments.refresh({ limit: 5000 });
    return services.purchaseSegments.preview(body || {});
  });
  route('POST', /^\/api\/notifications\/fcm\/preview$/, PERMISSIONS.CUSTOMERS_VIEW, ({ body }) => services.fcmCampaigns.preview(body || {}));
  route('POST', /^\/api\/notifications\/fcm\/plan$/, PERMISSIONS.CUSTOMERS_VIEW, ({ body, employee }) => services.fcmCampaigns.plan(body || {}, employee?.id));
  route('POST', /^\/api\/notifications\/fcm\/plans\/(\d+)\/approve$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params, employee }) => services.fcmCampaigns.approve(Number(params[0]), employee?.id));
  route('POST', /^\/api\/notifications\/fcm\/plans\/(\d+)\/cancel$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => services.fcmCampaigns.cancel(Number(params[0]), employee?.id));
  route('GET', /^\/api\/notifications\/fcm\/plans\/(\d+)\/confirmation$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.fcmCampaigns.confirmation(Number(params[0])));
  route('POST', /^\/api\/notifications\/fcm\/plans\/(\d+)\/confirm-live$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.fcmCampaigns.confirmLive(Number(params[0]), body || {}, employee?.id));
  route('GET', /^\/api\/notifications\/fcm\/plans\/(\d+)\/preflight$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.fcmCampaigns.preflight(Number(params[0])));
  route('POST', /^\/api\/notifications\/fcm\/plans\/(\d+)\/schedule$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.fcmCampaigns.schedule(Number(params[0]), body || {}, employee?.id));
  route('POST', /^\/api\/notifications\/fcm\/plans\/(\d+)\/simulate$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params }) => services.fcmCampaigns.simulate(Number(params[0])));
  route('GET', /^\/api\/notifications\/fcm\/plans$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => services.fcmCampaigns.list(query.limit));
  route('GET', /^\/api\/notifications\/fcm\/settings$/, PERMISSIONS.AI_MANAGE, () => services.fcmSettings.snapshot());
  route('PUT', /^\/api\/notifications\/fcm\/settings$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.fcmSettings.update(body || {}, employee?.id));
  route('POST', /^\/api\/notifications\/fcm\/probe$/, PERMISSIONS.CUSTOMERS_VIEW, ({ body }) => services.fcmSettings.probe(body || {}));
  route('GET', /^\/api\/marketing\/channels$/, PERMISSIONS.CUSTOMERS_VIEW, () => ({ items: services.channelAdapters.list() }));
  // اختبار إرسال حقيقي لقناة واحدة إلى هدف واحد صريح (رقم/عميل) — بموافقة AI_MANAGE
  // وتأكيد صريح في الجسم. يُستخدم للتحقق من SMS/واتساب/Firebase قبل أي إرسال جماعي.
  route('POST', /^\/api\/marketing\/channels\/test-send$/, PERMISSIONS.AI_MANAGE, async ({ body, employee }) => {
    const input = body || {};
    if (input.confirmTest !== true) throw badRequest('إرسال الاختبار يتطلب تأكيدًا صريحًا (confirmTest)');
    const channel = String(input.channel || '').trim();
    const adapter = services.channelAdapters.get(channel);
    const message = {
      title: String(input.title || '').trim(),
      body: String(input.body || '').trim(),
      templateName: String(input.templateName || '').trim(),
      languageCode: String(input.languageCode || 'ar').trim() || 'ar'
    };
    if (!message.body && !message.templateName) throw badRequest('اكتب نص رسالة الاختبار أو اسم قالب واتساب معتمد');
    let recipient;
    if (channel === 'firebase') {
      const customerId = Number(input.customerId);
      if (!Number.isSafeInteger(customerId) || customerId <= 0) throw badRequest('اختبار FCM يتطلب customerId صريحًا');
      recipient = { customerId, customerKey: `user:${customerId}` };
    } else {
      const phone = String(input.phone || '').trim();
      if (!/^\+?\d{6,15}$/.test(phone.replace(/[^\d+]/g, ''))) throw badRequest('اختبار SMS/واتساب يتطلب رقم هاتف صريحًا صالحًا');
      recipient = { phone, customerKey: `test:${phone.replace(/[^\d+]/g, '')}` };
    }
    const accountId = input.accountId !== undefined && input.accountId !== null && input.accountId !== '' ? Number(input.accountId) : null;
    const result = await adapter.sendTest({ recipient, message, confirmTest: true, accountId, employeeId: employee?.id });
    logs?.info('marketing_channel_test', 'أُرسل اختبار قناة إلى هدف صريح', { channel, employeeId: employee?.id, sent: result?.sent === true, status: result?.status || null });
    return { channel, test: true, result };
  });
  route('GET', /^\/api\/marketing\/audience\/segments$/, PERMISSIONS.CUSTOMERS_VIEW, () => ({ items: services.audience.listSegments() }));
  route('GET', /^\/api\/marketing\/audience\/groups$/, PERMISSIONS.CUSTOMERS_VIEW, () => ({ items: services.audience.listGroups() }));
  route('POST', /^\/api\/marketing\/audience\/groups$/, PERMISSIONS.CUSTOMERS_EDIT, ({ body, employee }) => services.audience.saveGroup(body || {}, employee?.id));
  route('PATCH', /^\/api\/marketing\/audience\/groups\/(\d+)$/, PERMISSIONS.CUSTOMERS_EDIT, ({ params, body, employee }) => services.audience.saveGroup({ ...(body || {}), id: Number(params[0]) }, employee?.id));
  route('DELETE', /^\/api\/marketing\/audience\/groups\/(\d+)$/, PERMISSIONS.CUSTOMERS_EDIT, ({ params }) => services.audience.deleteGroup(Number(params[0])));
  route('POST', /^\/api\/marketing\/audience\/preview$/, PERMISSIONS.CUSTOMERS_VIEW, async ({ body }) => services.audience.build(body || {}));
  route('POST', /^\/api\/marketing\/preflight$/, PERMISSIONS.CUSTOMERS_VIEW, async ({ body, employee }) => services.marketingPreflight.build({ ...(body || {}), employeeId: employee?.id }));
  route('GET', /^\/api\/marketing\/preflights\/(\d+)$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params }) => services.marketingPreflight.get(Number(params[0])));
  route('POST', /^\/api\/marketing\/preflights\/(\d+)\/test-send$/, PERMISSIONS.AI_MANAGE, async ({ params, body, employee }) => services.marketingPreflight.testSend(Number(params[0]), { ...(body || {}), employeeId: employee?.id }));
  route('GET', /^\/api\/marketing\/tasks$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => ({ items: services.marketingTasks.list(query.limit) }));
  route('POST', /^\/api\/marketing\/tasks$/, PERMISSIONS.AI_MANAGE, async ({ body, employee }) => services.marketingTasks.create(body || {}, employee?.id));
  route('GET', /^\/api\/marketing\/tasks\/(\d+)$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params }) => services.marketingTasks.get(Number(params[0])));
  route('GET', /^\/api\/marketing\/tasks\/(\d+)\/audit$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params, query }) => ({ items: services.marketingTasks.auditList(Number(params[0]), query.limit) }));
  route('POST', /^\/api\/marketing\/tasks\/(\d+)\/approve$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => services.marketingTasks.approve(Number(params[0]), employee?.id));
  route('POST', /^\/api\/marketing\/tasks\/(\d+)\/confirm-live$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.marketingTasks.confirmLive(Number(params[0]), body || {}, employee?.id));
  route('POST', /^\/api\/marketing\/tasks\/(\d+)\/schedule$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.marketingTasks.schedule(Number(params[0]), body || {}, employee?.id));
  route('POST', /^\/api\/marketing\/tasks\/(\d+)\/queue$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => services.marketingTasks.enqueue(Number(params[0]), employee?.id));
  route('POST', /^\/api\/marketing\/tasks\/(\d+)\/cancel$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => services.marketingTasks.cancel(Number(params[0]), employee?.id));
  route('POST', /^\/api\/marketing\/tasks\/(\d+)\/retry$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => services.marketingTasks.retry(Number(params[0]), employee?.id));

  route('POST', /^\/api\/marketing-ai\/engine\/understand$/, PERMISSIONS.CUSTOMERS_VIEW, ({ body }) => services.marketingAi.understand({ text: body.text, sessionId: body.sessionId }));
  route('POST', /^\/api\/marketing-ai\/engine\/plans$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.marketingAi.createPlan({ text: body.text, sessionId: body.sessionId, employeeId: employee?.id, overrides: body.overrides || {} }));
  route('GET', /^\/api\/marketing-ai\/engine\/plans$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => ({ items: services.marketingAi.list(query.limit) }));
  route('GET', /^\/api\/marketing-ai\/engine\/plans\/(\d+)$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params }) => services.marketingAi.get(Number(params[0])));
  route('PATCH', /^\/api\/marketing-ai\/engine\/plans\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.marketingAi.updatePlan(Number(params[0]), body || {}, employee?.id));
  route('POST', /^\/api\/marketing-ai\/engine\/plans\/(\d+)\/clarify$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.marketingAi.clarify(Number(params[0]), body.text, employee?.id));
  route('POST', /^\/api\/marketing-ai\/engine\/plans\/(\d+)\/submit$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => services.marketingAi.submit(Number(params[0]), employee?.id));
  route('POST', /^\/api\/marketing-ai\/engine\/plans\/(\d+)\/approve$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => services.marketingAi.approvePlan(Number(params[0]), employee?.id));
  route('POST', /^\/api\/marketing-ai\/engine\/plans\/(\d+)\/approve-content$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => services.marketingAi.approveContent(Number(params[0]), employee?.id));
  route('GET', /^\/api\/marketing-ai\/engine\/plans\/(\d+)\/confirmation$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.marketingAi.confirmation(Number(params[0])));
  route('POST', /^\/api\/marketing-ai\/engine\/plans\/(\d+)\/confirm-live$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.marketingAi.confirmLive(Number(params[0]), body || {}, employee?.id));
  route('POST', /^\/api\/marketing-ai\/engine\/plans\/(\d+)\/execute$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => services.marketingAi.execute(Number(params[0]), employee?.id));
  route('POST', /^\/api\/marketing-ai\/engine\/plans\/(\d+)\/sync$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => services.marketingAi.syncExecution(Number(params[0]), employee?.id));
  route('POST', /^\/api\/marketing-ai\/engine\/plans\/(\d+)\/cancel$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => services.marketingAi.cancel(Number(params[0]), employee?.id));
  route('POST', /^\/api\/marketing-ai\/engine\/plans\/(\d+)\/clone$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => services.marketingAi.clonePlan(Number(params[0]), employee?.id));
  route('GET', /^\/api\/marketing-ai\/engine\/plans\/(\d+)\/decisions$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params, query }) => ({ items: services.marketingAi.decisions(Number(params[0]), query.limit) }));
  route('GET', /^\/api\/marketing-ai\/engine\/context\/([A-Za-z0-9_-]+)$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params }) => services.marketingAi.context(params[0]));
  route('GET', /^\/api\/marketing-ai\/engine\/capabilities$/, PERMISSIONS.AI_VIEW, () => services.marketingAi.capabilities());
  route('GET', /^\/api\/marketing-ai\/intelligence$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => services.marketingAi.intelligence({ days: Number(query.days) || 7, productQuery: query.productQuery || query.q || null, lowStockThreshold: Number(query.lowStockThreshold) || 5 }));
  route('GET', /^\/api\/marketing-ai\/performance$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => services.marketingAi.performance.report({ days: Number(query.days) || 7, taskId: query.taskId ? Number(query.taskId) : null }));
  route('POST', /^\/api\/marketing-ai\/optimizer\/recommend$/, PERMISSIONS.CUSTOMERS_VIEW, ({ body }) => services.marketingAi.optimizer.recommend({ performance: body.performance, plan: body.planId ? services.marketingAi.get(Number(body.planId)) : null }));

  route('GET', /^\/api\/marketing\/reminders$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => ({ items: services.reminders.list(query.limit) }));
  route('POST', /^\/api\/marketing\/reminders$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.reminders.save(body || {}, employee?.id));
  route('GET', /^\/api\/marketing\/reminders\/(\d+)$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params }) => services.reminders.get(Number(params[0])));
  route('PATCH', /^\/api\/marketing\/reminders\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.reminders.save({ ...(body || {}), id: Number(params[0]) }, employee?.id));
  route('DELETE', /^\/api\/marketing\/reminders\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.reminders.remove(Number(params[0])));
  route('GET', /^\/api\/marketing\/reminders\/(\d+)\/candidates$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params, query }) => ({ items: services.reminders.candidateRows(Number(params[0]), query.limit) }));
  route('GET', /^\/api\/marketing\/reminders\/(\d+)\/runs$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params, query }) => ({ items: services.reminders.runs(Number(params[0]), query.limit) }));
  route('POST', /^\/api\/marketing\/reminders\/(\d+)\/evaluate$/, PERMISSIONS.CUSTOMERS_VIEW, async ({ params, body }) => services.reminders.evaluate(Number(params[0]), body || {}));
  route('POST', /^\/api\/marketing\/reminders\/(\d+)\/prepare-task$/, PERMISSIONS.AI_MANAGE, async ({ params, body, employee }) => services.reminders.prepareTask(Number(params[0]), { ...(body || {}), employeeId: employee?.id }));
  route('POST', /^\/api\/marketing\/reminders\/(\d+)\/schedule$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.reminders.schedule(Number(params[0]), body || {}, employee?.id));
  route('GET', /^\/api\/marketing\/events$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => ({ items: services.eventCalendar.list(query) }));
  route('GET', /^\/api\/marketing\/events\/upcoming$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => ({ items: services.eventCalendar.upcoming(query) }));
  route('POST', /^\/api\/marketing\/events$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.eventCalendar.saveEvent(body || {}, employee?.id));
  route('POST', /^\/api\/marketing\/events\/(\d+)\/confirm$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.eventCalendar.confirmEvent(Number(params[0]), { ...(body || {}), employeeId: employee?.id }));
  route('GET', /^\/api\/marketing\/event-sources$/, PERMISSIONS.CUSTOMERS_VIEW, () => ({ items: services.eventCalendar.listSources() }));
  route('POST', /^\/api\/marketing\/event-sources$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.eventCalendar.saveSource(body || {}, employee?.id));
  route('POST', /^\/api\/marketing\/event-sources\/(\d+)\/import$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => services.eventCalendar.importSource(Number(params[0]), { employeeId: employee?.id }));
  route('GET', /^\/api\/marketing\/templates$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => ({ items: services.templates.list(query) }));
  route('POST', /^\/api\/marketing\/templates$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.templates.save(body || {}, employee?.id));
  route('PATCH', /^\/api\/marketing\/templates\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.templates.save({ ...(body || {}), id: Number(params[0]) }, employee?.id));
  route('DELETE', /^\/api\/marketing\/templates\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.templates.remove(Number(params[0])));
  route('POST', /^\/api\/marketing\/quick-send\/preview$/, PERMISSIONS.CUSTOMERS_VIEW, async ({ body, employee }) => services.quickSend.preview(body || {}, employee?.id));
  route('POST', /^\/api\/marketing\/quick-send$/, PERMISSIONS.AI_MANAGE, async ({ body, employee }) => services.quickSend.send(body || {}, employee?.id));
  route('GET', /^\/api\/marketing\/quick-sends$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => ({ items: services.quickSend.list(query.limit) }));
  route('GET', /^\/api\/marketing\/quick-sends\/(\d+)$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params }) => services.quickSend.get(Number(params[0])));
  route('POST', /^\/api\/marketing\/quick-sends\/(\d+)\/reconcile$/, PERMISSIONS.AI_MANAGE, async ({ params, employee }) => services.quickSend.reconcile(Number(params[0]), employee?.id));
  route('GET', /^\/api\/marketing\/ops\/inventory\/stats$/, PERMISSIONS.CUSTOMERS_VIEW, () => services.ops.stats());
  route('GET', /^\/api\/marketing\/ops\/inventory\/movements$/, PERMISSIONS.CUSTOMERS_VIEW, async ({ query }) => ({ items: await services.ops.movements({ product_id: query.product_id ? Number(query.product_id) : undefined, limit: Number(query.limit) || 100 }) }));
  route('GET', /^\/api\/marketing\/ops\/inventory\/back-in-stock$/, PERMISSIONS.CUSTOMERS_VIEW, async ({ query }) => ({ items: await services.ops.backInStock({ product_id: query.product_id ? Number(query.product_id) : undefined, limit: Number(query.limit) || 100 }) }));
  route('GET', /^\/api\/marketing\/ops\/inventory\/restock-demand$/, PERMISSIONS.CUSTOMERS_VIEW, async ({ query }) => ({ items: await services.ops.restockDemand(query.product_id ? Number(query.product_id) : null) }));
  route('GET', /^\/api\/marketing\/ops\/inventory\/unnotified$/, PERMISSIONS.CUSTOMERS_VIEW, async ({ query }) => ({ items: await services.ops.unnotified(query.product_id ? Number(query.product_id) : null, Number(query.limit) || 100) }));
  route('GET', /^\/api\/marketing\/ops\/inventory\/notifications$/, PERMISSIONS.CUSTOMERS_VIEW, async ({ query }) => ({ items: await services.ops.notifications(Number(query.limit) || 100) }));
  route('POST', /^\/api\/marketing\/ops\/inventory\/snapshot$/, PERMISSIONS.AI_MANAGE, () => services.ops.snapshot());
  route('POST', /^\/api\/marketing\/ops\/inventory\/notify$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.restockNotifications.send(body || {}, employee?.id));
  route('POST', /^\/api\/marketing\/ops\/inventory\/notifications$/, PERMISSIONS.AI_MANAGE, ({ body }) => services.ops.markNotified(body?.movementId, body?.restockCustomerId, body?.status));
  route('GET', /^\/api\/marketing\/ops\/calendar\/sources$/, PERMISSIONS.CUSTOMERS_VIEW, async ({ query }) => ({ items: await services.ops.calendarSources(query.enabled_only === '1') }));
  route('POST', /^\/api\/marketing\/ops\/calendar\/sources$/, PERMISSIONS.AI_MANAGE, ({ body }) => services.ops.saveCalendarSource(body || {}));
  route('GET', /^\/api\/marketing\/ops\/calendar\/events$/, PERMISSIONS.CUSTOMERS_VIEW, async ({ query }) => ({ items: await services.ops.calendarEvents({ source_id: query.source_id ? Number(query.source_id) : undefined, date_status: query.date_status, limit: Number(query.limit) || 100 }) }));
  route('POST', /^\/api\/marketing\/ops\/calendar\/sources\/(\d+)\/sync$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.ops.syncCalendar(Number(params[0])));
  route('POST', /^\/api\/marketing\/ops\/calendar\/events\/(\d+)\/confirm$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.ops.confirmCalendarEvent(Number(params[0]), body?.sourceUrl, employee?.id));

  route('GET', /^\/api\/execution\/jobs$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => ({ items: services.execution.list(query.limit) }));
  route('GET', /^\/api\/execution\/jobs\/dead-letters$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => ({ items: services.execution.deadLetters(query.limit) }));
  route('POST', /^\/api\/execution\/jobs\/(\d+)\/cancel$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.execution.cancel(Number(params[0])));
  route('POST', /^\/api\/execution\/jobs\/(\d+)\/retry$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.execution.retry(Number(params[0])));
  route('POST', /^\/api\/notifications\/fcm\/plans\/(\d+)\/queue-simulation$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params }) => services.execution.enqueue('notifications.fcm.simulate', { planId: Number(params[0]) }, { idempotencyKey: `fcm-simulate:${Number(params[0])}` }));
  route('GET', /^\/api\/scheduler\/tasks$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => ({ items: services.scheduler.list(query.limit) }));
  route('POST', /^\/api\/scheduler\/tasks$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.scheduler.save(body || {}, employee?.id));
  route('PATCH', /^\/api\/scheduler\/tasks\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.scheduler.save({ ...(body || {}), id: Number(params[0]) }, employee?.id));
  route('GET', /^\/api\/scheduler\/tasks\/(\d+)\/history$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params, query }) => services.scheduler.history(Number(params[0]), query.limit));
  route('POST', /^\/api\/scheduler\/tasks\/(\d+)\/pause$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.scheduler.pause(Number(params[0])));
  route('POST', /^\/api\/scheduler\/tasks\/(\d+)\/resume$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.scheduler.resume(Number(params[0])));
  route('POST', /^\/api\/scheduler\/tasks\/(\d+)\/cancel$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.scheduler.cancel(Number(params[0])));
  route('POST', /^\/api\/scheduler\/tasks\/(\d+)\/approve$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.scheduler.approve(Number(params[0])));
  route('POST', /^\/api\/scheduler\/tasks\/(\d+)\/run-now$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.scheduler.runNow(Number(params[0])));
  route('GET', /^\/api\/scheduler\/status$/, PERMISSIONS.CUSTOMERS_VIEW, () => services.scheduler.status());
  route('PATCH', /^\/api\/customers\/(\d+)$/, PERMISSIONS.CUSTOMERS_EDIT, ({ params, body }) => services.messaging.updateCustomer(Number(params[0]), body));

  route('GET', /^\/api\/employees$/, PERMISSIONS.EMPLOYEES_VIEW, () => ({ items: services.admin.listEmployees() }));
  route('POST', /^\/api\/employees$/, PERMISSIONS.EMPLOYEES_MANAGE, ({ body, employee }) => services.admin.createEmployee(body, employee));
  route('PATCH', /^\/api\/employees\/(\d+)$/, PERMISSIONS.EMPLOYEES_MANAGE, ({ params, body, employee }) => services.admin.updateEmployee(Number(params[0]), body, employee));
  route('POST', /^\/api\/employees\/(\d+)\/reset-password$/, PERMISSIONS.EMPLOYEES_MANAGE, ({ params, employee }) => services.admin.resetPassword(Number(params[0]), employee));
  route('GET', /^\/api\/roles$/, PERMISSIONS.EMPLOYEES_VIEW, () => ({ items: services.admin.roles() }));

  route('GET', /^\/api\/channels$/, PERMISSIONS.CHANNELS_VIEW, () => ({ items: services.channels.listChannels() }));
  route('POST', /^\/api\/channels$/, PERMISSIONS.CHANNELS_MANAGE, ({ body }) => services.channels.createChannel(body));
  route('PATCH', /^\/api\/channels\/accounts\/(\d+)$/, PERMISSIONS.CHANNELS_MANAGE, ({ params, body }) => services.channels.updateAccount(Number(params[0]), body));
  route('DELETE', /^\/api\/channels\/accounts\/(\d+)$/, PERMISSIONS.CHANNELS_MANAGE, ({ params }) => { services.channels.deleteAccount(Number(params[0])); return { ok: true }; });
  route('PATCH', /^\/api\/channels\/(\d+)$/, PERMISSIONS.CHANNELS_MANAGE, ({ params, body }) => services.channels.updateChannel(Number(params[0]), body));

  // جسر واتساب (relay): Meta يرسل للسيرفر، والديسكتوب يسحب الحدث ويعالجه ثم يؤكده.
  route('GET', /^\/api\/whatsapp\/relay\/status$/, PERMISSIONS.CHANNELS_VIEW, () => services.whatsappRelay.status());
  const handleRelayEvent = async (event) => {
    const payload = JSON.parse(event.body || '{}');
    const phoneNumberId = payload?.entry?.[0]?.changes?.[0]?.value?.metadata?.phone_number_id;
    const channel = services.channels.listChannels({ includeSecrets: true })
      .find((item) => item.type === 'whatsapp_cloud' && item.config?.phoneNumberId === String(phoneNumberId));
    if (!channel) throw notFound('القناة غير معروفة');
    const messages = services.channels.parseWhatsAppWebhook(payload);
    for (const message of messages) {
      await services.channelManager.handleInbound({
        channelId: channel.id, phone: message.from, name: message.name, text: message.text,
        meta: { providerMessageId: message.providerMessageId, source: 'whatsapp_relay' }
      });
    }
    return { messages: messages.length };
  };
  route('POST', /^\/api\/whatsapp\/relay\/poll$/, PERMISSIONS.CHANNELS_MANAGE, () => services.whatsappRelay.pollOnce({ onEvent: handleRelayEvent }));

  // سحب دوري تلقائي لرسائل واتساب الواردة (تشغيل/إيقاف من الواجهة).
  const relayPoller = createRelayPoller({
    relay: services.whatsappRelay,
    pollOnce: () => services.whatsappRelay.pollOnce({ onEvent: handleRelayEvent }),
    logs
  });
  services.relayPoller = relayPoller;
  route('GET', /^\/api\/whatsapp\/relay\/poller$/, PERMISSIONS.CHANNELS_VIEW, () => relayPoller.status());
  route('POST', /^\/api\/whatsapp\/relay\/poller\/start$/, PERMISSIONS.CHANNELS_MANAGE, () => relayPoller.start());
  route('POST', /^\/api\/whatsapp\/relay\/poller\/stop$/, PERMISSIONS.CHANNELS_MANAGE, () => relayPoller.stop());
  // Unified service supervisor: one-click startup + dashboard control over
  // the EXISTING services (background workers, WAHA via waha-manager,
  // relay poller). Health = real HTTP/state checks, never "spawned".
  // Auto-start at boot only when the relay is actually configured; WAHA
  // ensure() pings first so an already-running WAHA (port 3000) is never
  // duplicated and its session login is preserved.
  const { createServiceSupervisor } = require('./services/service-supervisor');
  const supervisor = createServiceSupervisor({
    getBackground: () => services.background,
    getWaha: () => services.waha,
    getWahaManager: () => services.waha?.manager || null,
    getRelayPoller: () => relayPoller,
    isRelayConfigured: () => services.whatsappRelay?.status?.().configured === true,
    dbHealth: () => Boolean(db?.db),
    botHealth: () => services.agent?.status?.() || null,
    ollamaHealth: async () => {
      try {
        const res = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(1500) });
        if (!res.ok) return { ok: false };
        const data = await res.json().catch(() => ({}));
        const count = (data.models || []).length;
        return { ok: true, detail: count ? `متصل · ${count} نموذج` : 'متصل بلا نماذج منزّلة' };
      } catch { return { ok: false }; }
    },
    logs,
    events,
    port: Number(config?.server?.port) || 4711
  });
  services.supervisor = supervisor;
  route('GET', /^\/api\/services$/, PERMISSIONS.SETTINGS_VIEW, () => supervisor.refreshAll());
  route('POST', /^\/api\/services\/start-all$/, PERMISSIONS.SETTINGS_MANAGE, () => supervisor.startAll());
  route('POST', /^\/api\/services\/stop-all$/, PERMISSIONS.SETTINGS_MANAGE, () => supervisor.stopAll());
  route('POST', /^\/api\/services\/boot$/, PERMISSIONS.SETTINGS_MANAGE, () => supervisor.bootAll());
  route('POST', /^\/api\/services\/([\w-]+)\/start$/, PERMISSIONS.SETTINGS_MANAGE, ({ params }) => supervisor.start(params[0]));
  route('POST', /^\/api\/services\/([\w-]+)\/stop$/, PERMISSIONS.SETTINGS_MANAGE, ({ params }) => supervisor.stop(params[0]));
  route('POST', /^\/api\/services\/([\w-]+)\/restart$/, PERMISSIONS.SETTINGS_MANAGE, ({ params }) => supervisor.restart(params[0]));
  // One-click boot sequence (best-effort, ordered, health-verified).
  // Background workers are started by index.js right after listen();
  // here we ensure WAHA + relay poller (only when configured) without
  // blocking the first response, and start the bounded supervisor loop.
  // Tests boot many throwaway servers; the 1.5s timer would fire after
  // their DB is closed. Opt out with ALALAMIA_DISABLE_AUTO_BOOT=1 (tests).
  if (process.env.ALALAMIA_DISABLE_AUTO_BOOT !== '1') {
    setTimeout(() => {
      supervisor.bootAll().catch((error) => logs.warn('services', 'فشل الإقلاع الموحد', { error: error.message }));
      supervisor.startSupervisor();
    }, 1500).unref?.();
  }
  route('DELETE', /^\/api\/channels\/(\d+)$/, PERMISSIONS.CHANNELS_MANAGE, ({ params }) => { services.channels.deleteChannel(Number(params[0])); return { ok: true }; });
  route('POST', /^\/api\/channels\/(\d+)\/test$/, PERMISSIONS.CHANNELS_MANAGE, ({ params }) => services.channels.testChannel(Number(params[0])));
  // قوالب واتساب المعتمدة من ميتا: قراءة وإرسال قالب فقط.
  route('GET', /^\/api\/channels\/(\d+)\/templates$/, PERMISSIONS.CHANNELS_MANAGE, ({ params, query }) => services.channels.listTemplates(Number(params[0]), { status: query.status, limit: query.limit }));
  route('POST', /^\/api\/channels\/(\d+)\/templates\/send$/, PERMISSIONS.CHANNELS_MANAGE, ({ params, body }) => {
    return services.channels.sendTemplate(Number(params[0]), body.phone, { name: body.name, language: body.language, components: body.components });
  });
  route('POST', /^\/api\/channels\/(\d+)\/accounts$/, PERMISSIONS.CHANNELS_MANAGE, ({ params, body }) => services.channels.addAccount(Number(params[0]), body));

  // WhatsApp Business numbers: one bot, per-number general/custom profile.
  // Reply-only phase — these routes only store profiles; nothing is sent
  // proactively and no paid template is ever triggered from here.
  route('GET', /^\/api\/whatsapp\/numbers$/, PERMISSIONS.CHANNELS_VIEW, () => ({ items: services.whatsappNumbers.listNumbers(), serviceKeys: services.whatsappNumbers.serviceKeys, defaultMenu: services.whatsappNumbers.defaultMenu }));
  route('GET', /^\/api\/whatsapp\/numbers\/(\d+)$/, PERMISSIONS.CHANNELS_VIEW, ({ params }) => services.whatsappNumbers.getNumber(Number(params[0])));
  route('PUT', /^\/api\/whatsapp\/numbers\/(\d+)\/profile$/, PERMISSIONS.CHANNELS_MANAGE, ({ params, body }) => services.whatsappNumbers.updateNumberProfile(Number(params[0]), body || {}));
  // Department routing numbers (sales/delivery/wholesale/support): editable
  // settings only — never auto-forwarded, never assumed to be live sessions.
  route('GET', /^\/api\/whatsapp\/departments$/, PERMISSIONS.CHANNELS_VIEW, () => ({ departments: services.whatsappNumbers.getDepartments(), keys: services.whatsappNumbers.departmentKeys }));
  route('PUT', /^\/api\/whatsapp\/departments$/, PERMISSIONS.CHANNELS_MANAGE, ({ body }) => ({ departments: services.whatsappNumbers.updateDepartments(body || {}) }));
  route('POST', /^\/api\/whatsapp\/numbers\/(\d+)\/menu-preview$/, PERMISSIONS.CHANNELS_MANAGE, ({ params, body }) => {
    const number = services.whatsappNumbers.getNumber(Number(params[0]));
    const profile = body?.profile ? services.whatsappNumbers.updateNumberProfile(Number(params[0]), body.profile).profile : number.profile;
    return { profile, menu: services.whatsappNumbers.activeMenuItems(profile), listMessage: services.whatsappNumbers.buildListMessage(profile), promptOverlay: services.whatsappNumbers.promptOverlay(profile) };
  });

  route('GET', /^\/api\/ai\/providers$/, PERMISSIONS.AI_VIEW, () => ({ items: services.admin.listAiProviders() }));
  route('GET', /^\/api\/ai\/persona$/, PERMISSIONS.AI_VIEW, () => services.admin.getAiPersona());
  route('PUT', /^\/api\/ai\/persona$/, PERMISSIONS.AI_MANAGE, ({ body }) => services.admin.saveAiPersona(body));
  route('GET', /^\/api\/ai\/monitoring$/, PERMISSIONS.AI_VIEW, () => ({
    providers: services.admin.listAiProviders(),
    aiLogs: ['ai', 'ai_command', 'ai_approval', 'ai_agents', 'ai_automation'].flatMap((source) => services.admin.listLogs({ source, limit: 50 }).items).sort((a, b) => b.id - a.id).slice(0, 200)
  }));
  route('GET', /^\/api\/ai\/prompts$/, PERMISSIONS.AI_VIEW, () => services.admin.listAiPrompts());
  route('POST', /^\/api\/ai\/prompts$/, PERMISSIONS.AI_MANAGE, ({ body }) => services.admin.saveAiPrompt(body));
  route('POST', /^\/api\/ai\/prompts\/(\d+)\/activate$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.admin.activateAiPrompt(Number(params[0])));
  route('POST', /^\/api\/ai\/providers$/, PERMISSIONS.AI_MANAGE, ({ body }) => services.admin.saveAiProvider(body));
  route('DELETE', /^\/api\/ai\/providers\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params }) => { services.admin.deleteAiProvider(Number(params[0])); return { ok: true }; });
  route('POST', /^\/api\/ai\/test$/, PERMISSIONS.AI_MANAGE, async ({ body }) => {
    const result = await services.agent.testProvider(body.providerId, { deep: body.deep === true });
    services.aiSettings.recordTest(result);
    return result;
  });
  route('GET', /^\/api\/ai\/tests$/, PERMISSIONS.AI_VIEW, ({ query }) => ({
    items: services.aiSettings.testLog().slice(0, Math.min(50, Number(query.limit) || 20)),
    providerStatus: Object.fromEntries(services.aiSettings.providerStatus())
  }));
  route('GET', /^\/api\/ai\/settings$/, PERMISSIONS.AI_VIEW, () => ({
    settings: services.aiSettings.get(),
    defaults: services.aiSettings.defaults(),
    limits: services.aiSettings.limits,
    providerStatus: Object.fromEntries(services.aiSettings.providerStatus())
  }));
  route('PUT', /^\/api\/ai\/settings$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => {
    const settings = services.aiSettings.save(body);
    services.logs.info('ai', 'تحديث إعدادات أداء الذكاء', { by: employee.id, provider: settings.provider, maxIterations: settings.maxIterations, maxContextMessages: settings.maxContextMessages, temperature: settings.temperature });
    return { settings };
  });
  route('GET', /^\/api\/ai\/environments$/, PERMISSIONS.AI_VIEW, () => ({ items: services.environments.list(), checkedAt: new Date().toISOString() }));
  route('POST', /^\/api\/ai\/environments\/resolve$/, PERMISSIONS.AI_VIEW, ({ body }) => services.environments.resolve(body.text));
  route('GET', /^\/api\/ai\/providers\/(\d+)\/models$/, PERMISSIONS.AI_VIEW, ({ params }) => services.aiProviderModels(Number(params[0])));
  route('POST', /^\/api\/ai\/prompts\/test$/, PERMISSIONS.AI_MANAGE, ({ body }) => services.agent.testPrompt(body));
  route('GET', /^\/api\/ssh\/connections$/, PERMISSIONS.AI_VIEW, () => ({ items: services.sshConnections.list() }));
  route('POST', /^\/api\/ssh\/connections$/, PERMISSIONS.AI_MANAGE, ({ body }) => services.sshConnections.save(body));
  route('PATCH', /^\/api\/ssh\/connections\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params, body }) => services.sshConnections.save(body, Number(params[0])));
  route('DELETE', /^\/api\/ssh\/connections\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.sshConnections.remove(Number(params[0])));
  route('POST', /^\/api\/ssh\/connections\/(\d+)\/test$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.sshConnections.test(Number(params[0])));
  route('POST', /^\/api\/ssh\/connections\/(\d+)\/trust$/, PERMISSIONS.AI_MANAGE, ({ params, body }) => services.sshConnections.trust(Number(params[0]), body.fingerprint));
  route('POST', /^\/api\/ssh\/connections\/(\d+)\/exec$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.sshConnections.exec(Number(params[0]), body.command, { actorId: employee.id, confirm: body.confirm === true }));
  route('GET', /^\/api\/ssh\/connections\/(\d+)\/runs$/, PERMISSIONS.AI_VIEW, ({ params, query }) => ({ items: services.sshConnections.runs(Number(params[0]), Number(query.limit) || 20) }));
  route('POST', /^\/api\/ai\/preview$/, PERMISSIONS.AI_MANAGE, async ({ body }) => {
    let conversationId = Number(body.conversationId) || null;
    if (!conversationId) {
      const customer = services.messaging.upsertCustomer({ name: 'معاينة', phone: `preview-${Date.now()}`, channelId: null });
      const conversation = services.messaging.findOrCreateConversation({ customerId: customer.id, channelId: null, subject: 'معاينة' });
      conversationId = conversation.id;
    }
    return services.agent.generateReply(conversationId, body.text || 'مرحبًا', { preview: true });
  });
  route('GET', /^\/api\/ai\/agents$/, PERMISSIONS.AI_VIEW, () => ({ items: services.commandCenter.agents() }));
  route('POST', /^\/api\/ai\/agents$/, PERMISSIONS.AI_MANAGE, ({ body }) => services.commandCenter.saveAgent(body));
  route('PATCH', /^\/api\/ai\/agents\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params, body }) => services.commandCenter.saveAgent({ ...body, id: Number(params[0]) }));
  route('DELETE', /^\/api\/ai\/agents\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.commandCenter.deleteAgent(Number(params[0])));
  route('POST', /^\/api\/ai\/understand$/, PERMISSIONS.AI_VIEW, ({ body }) => services.commandCenter.understand(body.text));
  route('GET', /^\/api\/ai\/commands$/, PERMISSIONS.AI_VIEW, ({ query }) => ({ items: services.commandCenter.list(Number(query.limit) || 50) }));
  route('POST', /^\/api\/ai\/commands$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.commandCenter.submit({ text: body.text, execute: body.execute !== false, employeeId: employee.id }));
  const commandTrace = (id, employeeId, operation) => {
    let trace;
    try { trace = JSON.parse(db.getSetting(`admin.command.context.${id}`) || 'null'); } catch { trace = null; }
    return logs.withContext(trace || { employeeId, sessionId: 'default', aiCommandId: Number(id) }, operation);
  };
  route('GET', /^\/api\/ai\/commands\/(\d+)$/, PERMISSIONS.AI_VIEW, ({ params }) => services.commandCenter.get(Number(params[0])));
  route('GET', /^\/api\/ai\/approvals$/, PERMISSIONS.AI_VIEW, ({ query }) => ({ items: services.commandCenter.approvals(Number(query.limit) || 50) }));
  route('POST', /^\/api\/ai\/commands\/(\d+)\/approve$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => commandTrace(params[0], employee.id, () => services.commandCenter.approve(Number(params[0]), employee.id)));
  route('POST', /^\/api\/ai\/commands\/(\d+)\/reject$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => commandTrace(params[0], employee.id, () => services.commandCenter.reject(Number(params[0]), employee.id, body.reason)));
  route('POST', /^\/api\/ai\/commands\/(\d+)\/cancel$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => commandTrace(params[0], employee.id, () => services.commandCenter.cancel(Number(params[0]), employee.id)));
  route('GET', /^\/api\/ai\/chat$/, PERMISSIONS.AI_VIEW, ({ query, employee }) => ({
    messages: services.commandCenter.list(Number(query.limit) || 40).filter((item) => item.employeeId === employee.id),
    tasks: [...services.automation.list(), ...services.scheduler.list(200).filter((task) => task.createdBy === employee.id)],
    capabilities: services.capabilities.list(),
    devices: services.devices.list({ status: 'active' }),
    environments: services.environments.list(),
    aiSettings: services.aiSettings.get(),
    dialogue: services.adminDialogue.getHistory(employee.id, dialogueSession(query.sessionId))
  }));
  route('POST', /^\/api\/ai\/chat$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.adminDialogue.send({ text: body.text, execute: body.execute !== false, environment: body.environment, employeeId: employee.id, sessionId: dialogueSession(body.sessionId) }));
  route('POST', /^\/api\/ai\/chat\/reset$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.adminDialogue.reset(employee.id, dialogueSession(body.sessionId)));
  route('PATCH', /^\/api\/ai\/chat\/plan$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.adminDialogue.editPlan({ planId: body.planId, action: body.action, taskId: body.taskId, text: body.text, employeeId: employee.id, sessionId: dialogueSession(body.sessionId) }));
  route('POST', /^\/api\/ai\/chat\/plan\/execute$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.adminDialogue.executePlan({ planId: body.planId, employeeId: employee.id, sessionId: dialogueSession(body.sessionId) }));
  route('GET', /^\/api\/ai\/chat\/logs$/, PERMISSIONS.AI_VIEW, ({ query, employee }) => services.logs.chat(employee.id, dialogueSession(query.sessionId), query.after));
  route('POST', /^\/api\/ai\/chat\/prompts\/review$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.adminDialogue.reviewPrompt({ employeeId: employee.id, sessionId: dialogueSession(body.sessionId), reviewId: body.reviewId, approve: body.approve }));
  route('POST', /^\/api\/ai\/chat\/route$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => body.execute === true ? services.executionRouter.submit({ capability: body.capability, params: body.params, deviceId: body.deviceId, employeeId: employee.id }) : services.executionRouter.route(body));
  const scheduledTaskOrNull = (id) => { try { return services.scheduler?.get(Number(id)) || null; } catch { return null; } };
  const adminTasks = (status) => {
    const legacy = services.automation.list({ status: status || null });
    const scheduled = (services.scheduler?.list(200) || []).filter((item) => !status || item.status === status);
    return [...legacy, ...scheduled];
  };
  const taskAction = (id, action, employeeId) => {
    if (scheduledTaskOrNull(id)) return services.scheduler[action](Number(id));
    return services.automation[action](Number(id), employeeId);
  };
  route('GET', /^\/api\/ai\/tasks$/, PERMISSIONS.AI_VIEW, ({ query }) => ({ items: adminTasks(query.status || null) }));
  route('POST', /^\/api\/ai\/tasks$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.automation.save(body, employee.id));
  route('GET', /^\/api\/ai\/tasks\/(\d+)$/, PERMISSIONS.AI_VIEW, ({ params }) => scheduledTaskOrNull(params[0]) || services.automation.get(Number(params[0])));
  route('PATCH', /^\/api\/ai\/tasks\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.automation.save({ ...body, id: Number(params[0]) }, employee.id));
  route('DELETE', /^\/api\/ai\/tasks\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params }) => scheduledTaskOrNull(params[0]) ? services.scheduler.cancel(Number(params[0])) : services.automation.remove(Number(params[0])));
  route('POST', /^\/api\/ai\/tasks\/(\d+)\/run$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => scheduledTaskOrNull(params[0]) ? services.scheduler.runNow(Number(params[0])) : services.automation.run(Number(params[0]), employee.id));
  route('POST', /^\/api\/ai\/tasks\/(\d+)\/pause$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => taskAction(params[0], 'pause', employee.id));
  route('POST', /^\/api\/ai\/tasks\/(\d+)\/resume$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => taskAction(params[0], 'resume', employee.id));
  route('POST', /^\/api\/ai\/tasks\/(\d+)\/cancel$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => taskAction(params[0], 'cancel', employee.id));
  route('GET', /^\/api\/ai\/tasks\/(\d+)\/history$/, PERMISSIONS.AI_VIEW, ({ params, query }) => scheduledTaskOrNull(params[0]) ? services.scheduler.history(Number(params[0]), Number(query.limit) || 50) : services.automation.history(Number(params[0]), Number(query.limit) || 50));
  route('GET', /^\/api\/ai\/automations$/, PERMISSIONS.AI_VIEW, () => ({ items: services.automation.list() }));
  route('POST', /^\/api\/ai\/automations$/, PERMISSIONS.AI_MANAGE, ({ body, employee }) => services.automation.save(body, employee.id));
  route('PATCH', /^\/api\/ai\/automations\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.automation.save({ ...body, id: Number(params[0]) }, employee.id));
  route('DELETE', /^\/api\/ai\/automations\/(\d+)$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.automation.remove(Number(params[0])));
  route('POST', /^\/api\/ai\/automations\/(\d+)\/run$/, PERMISSIONS.AI_MANAGE, ({ params, employee }) => services.automation.run(Number(params[0]), employee.id));

  route('GET', /^\/api\/store\/health$/, PERMISSIONS.STORE_VIEW, () => services.store.health());
  route('GET', /^\/api\/store\/capabilities$/, PERMISSIONS.STORE_VIEW, () => services.bridge.capabilities());
  route('GET', /^\/api\/store\/customers$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => services.storeCustomers.list({
    search: query.q || query.search || '',
    page: Number(query.page) || 1,
    pageSize: Number(query.pageSize) || 50,
    registeredOnly: query.registered === 'true' ? true : query.registered === 'false' ? false : null,
    force: query.refresh === 'true'
  }));
  route('GET', /^\/api\/store\/customers\/summary$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => services.storeCustomers.summary({ force: query.refresh === 'true' }));
  route('GET', /^\/api\/store\/analytics$/, PERMISSIONS.STORE_VIEW, ({ query }) => services.storeAnalytics.overview({ days: Number(query.days) || 90, force: query.refresh === 'true' }));
  route('GET', /^\/api\/store\/sales\/summary$/, PERMISSIONS.STORE_VIEW, ({ query }) => services.store.salesSummary({ days: Number(query.days) || 30 }));
  route('GET', /^\/api\/store\/orders$/, PERMISSIONS.STORE_VIEW, ({ query }) => services.storeOrders.list({ days: Number(query.days) || 30, limit: Number(query.limit) || 50, offset: Number(query.offset) || 0, unreadOnly: query.unreadOnly === 'true' }));
  route('POST', /^\/api\/store\/orders\/sync$/, PERMISSIONS.STORE_VIEW, ({ body }) => services.storeOrders.sync({ days: Number(body?.days) || 7, limit: Number(body?.limit) || 50, offset: Number(body?.offset) || 0 }));
  route('GET', /^\/api\/store\/orders\/sync-status$/, PERMISSIONS.STORE_VIEW, () => services.storeOrders.status());
  route('GET', /^\/api\/store\/orders\/(\d+)$/, PERMISSIONS.STORE_VIEW, ({ params }) => services.storeOrders.getDetails(Number(params[0])));
  route('PUT', /^\/api\/store\/orders\/(\d+)\/status$/, PERMISSIONS.STORE_MANAGE, ({ params, body, employee }) => services.storeOrders.updateStatus(Number(params[0]), body?.status, employee?.id));
  route('POST', /^\/api\/store\/orders\/(\d+)\/read$/, PERMISSIONS.STORE_VIEW, ({ params }) => services.storeOrders.markRead(Number(params[0])));
  route('GET', /^\/api\/store\/products\/search$/, PERMISSIONS.STORE_VIEW, ({ query }) => services.store.searchProducts({
    query: query.q || query.query || '', category: query.category, brand: query.brand, store: query.store,
    limit: Number(query.limit) || 10, max_price: query.max_price ? Number(query.max_price) : undefined,
    currency_code: query.currency_code, sort: query.sort
  }));
  route('GET', /^\/api\/store\/products\/(\d+)$/, PERMISSIONS.STORE_VIEW, ({ params }) => services.store.getProduct(Number(params[0])));
  route('GET', /^\/api\/store\/products\/(\d+)\/similar$/, PERMISSIONS.STORE_VIEW, ({ params, query }) => services.store.similarProducts(Number(params[0]), Number(query.limit) || 5));
  route('GET', /^\/api\/store\/categories$/, PERMISSIONS.STORE_VIEW, () => services.store.listCategories());
  route('GET', /^\/api\/store\/brands$/, PERMISSIONS.STORE_VIEW, ({ query }) => services.store.listBrands(query.q, Number(query.limit) || 15));
  route('GET', /^\/api\/store\/vendors$/, PERMISSIONS.STORE_VIEW, ({ query }) => services.store.listVendors(query.q, Number(query.limit) || 10));
  route('GET', /^\/api\/store\/offers$/, PERMISSIONS.STORE_VIEW, ({ query }) => services.store.listOffers({ type: query.type || 'offers', query: query.q, limit: Number(query.limit) || 5 }));

  route('GET', /^\/api\/knowledge\/status$/, PERMISSIONS.KNOWLEDGE_VIEW, () => services.store.knowledgeStatus());
  route('POST', /^\/api\/knowledge\/sync$/, PERMISSIONS.KNOWLEDGE_SYNC, () => services.store.syncKnowledge());
  route('GET', /^\/api\/knowledge\/documents$/, PERMISSIONS.KNOWLEDGE_VIEW, ({ query }) => ({ items: services.store.listKnowledgeDocuments(Number(query.limit) || 100) }));
  route('POST', /^\/api\/knowledge\/documents$/, PERMISSIONS.KNOWLEDGE_MANAGE, ({ body }) => services.store.saveKnowledgeDocument(body));
  route('DELETE', /^\/api\/knowledge\/documents\/(\d+)$/, PERMISSIONS.KNOWLEDGE_MANAGE, ({ params }) => { services.store.deleteKnowledgeDocument(Number(params[0])); return { ok: true }; });
  route('GET', /^\/api\/knowledge\/(categories|brands|vendors)$/, PERMISSIONS.KNOWLEDGE_VIEW, ({ params, query }) => {
    const type = { categories: 'category', brands: 'brand', vendors: 'vendor' }[params[0]];
    return { items: services.store.searchKnowledge(type, query.q, Number(query.limit) || 100) };
  });

  route('GET', /^\/api\/settings\/general$/, PERMISSIONS.SETTINGS_VIEW, () => services.admin.getGeneralSettings());
  route('PUT', /^\/api\/settings\/general$/, PERMISSIONS.SETTINGS_MANAGE, ({ body }) => {
    const settings = services.admin.updateGeneralSettings(body);
    services.onGeneralSettings?.(settings);
    return settings;
  });
  route('GET', /^\/api\/settings\/connection$/, PERMISSIONS.SETTINGS_VIEW, () => services.admin.getConnectionSettings());
  route('PUT', /^\/api\/settings\/connection$/, PERMISSIONS.SETTINGS_MANAGE, ({ body }) => services.admin.updateConnectionSettings(body));

  route('GET', /^\/api\/bridge\/status$/, PERMISSIONS.SETTINGS_VIEW, () => services.bridgeStatus());
  route('GET', /^\/api\/bridge\/diagnose$/, PERMISSIONS.SETTINGS_VIEW, () => services.diagnose());
  route('POST', /^\/api\/bridge\/check$/, PERMISSIONS.SETTINGS_VIEW, () => services.store.health());
  route('GET', /^\/api\/ai\/status$/, PERMISSIONS.AI_VIEW, () => services.agent.status());
  route('GET', /^\/api\/ai\/prompts\/active$/, PERMISSIONS.AI_VIEW, () => services.admin.getActiveAiPromptInfo());

  route('GET', /^\/api\/logs$/, PERMISSIONS.LOGS_VIEW, ({ query }) => services.admin.listLogs({
    level: query.level, source: query.source, limit: Number(query.limit) || 100, offset: Number(query.offset) || 0
  }));
  route('GET', /^\/api\/reports\/summary$/, PERMISSIONS.REPORTS_VIEW, ({ query }) => services.admin.reportSummary(Math.min(90, Math.max(1, Number(query.days) || 7))));
  // Phase 4: monthly marketing report (local-only, no external AI) +
  // inventory/finance basics (read-only). Draft flows stay behind the
  // existing approval-gated capability/MCP paths — no direct send routes.
  // Phase 6: marketing automation drafts (dry-run only, approval-gated downstream).
  route('POST', /^\/api\/marketing\/automation\/abandoned-cart$/, PERMISSIONS.AI_MANAGE, ({ body }) => services.marketingAutomation.abandonedCartReminder(body || {}));
  route('POST', /^\/api\/marketing\/automation\/win-back$/, PERMISSIONS.AI_MANAGE, ({ body }) => services.marketingAutomation.winBackCampaign(body || {}));
  route('GET', /^\/api\/reports\/monthly$/, PERMISSIONS.REPORTS_VIEW, ({ query }) => services.marketingAutomation.monthlyReport({ days: Number(query.days) || 30 }));
  route('GET', /^\/api\/inventory\/low-stock$/, PERMISSIONS.STORE_VIEW, ({ query }) => services.inventoryFinance.lowStockAlerts({ threshold: Number(query.threshold) || 5, limit: Number(query.limit) || 20 }));
  route('GET', /^\/api\/inventory\/cost-coverage$/, PERMISSIONS.STORE_VIEW, () => services.inventoryFinance.costCoverage({}));
  route('GET', /^\/api\/finance\/profit-summary$/, PERMISSIONS.REPORTS_VIEW, ({ query }) => services.inventoryFinance.profitSummary({ days: Number(query.days) || 7 }));
  route('GET', /^\/api\/reports\/summary\.csv$/, PERMISSIONS.REPORTS_VIEW, ({ query, res }) => {
    const csv = services.admin.reportCsv(Math.min(90, Math.max(1, Number(query.days) || 7)));
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="alalamia-report.csv"',
      'Cache-Control': 'no-store'
    });
    res.end(csv);
    return undefined;
  });

  route('GET', /^\/api\/backups$/, PERMISSIONS.BACKUP_VIEW, () => ({ items: services.backup.listBackups() }));
  route('POST', /^\/api\/backups$/, PERMISSIONS.BACKUP_MANAGE, () => services.backup.createBackup('manual'));
  route('POST', /^\/api\/backups\/(\d+)\/restore$/, PERMISSIONS.BACKUP_MANAGE, ({ params }) => {
    const row = services.backup.listBackups().find((b) => b.id === Number(params[0]));
    if (!row) throw notFound('النسخة غير موجودة');
    return services.backup.restoreBackup(row.filename);
  });
  route('DELETE', /^\/api\/backups\/(\d+)$/, PERMISSIONS.BACKUP_MANAGE, ({ params }) => { services.backup.deleteBackup(Number(params[0])); return { ok: true }; });

  route('GET', /^\/api\/tasks$/, PERMISSIONS.LOGS_VIEW, ({ query }) => ({ items: services.tasks.list(Number(query.limit) || 50) }));

  route('GET', /^\/webhooks\/whatsapp$/, null, ({ query, res }) => {
    const channel = findWhatsAppChannel(query.get('phone_number_id'));
    const challenge = query.get('hub.challenge') || '';
    if (query.get('hub.mode') === 'subscribe' && channel && channel.config?.verifyToken === query.get('hub.verify_token')) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(challenge);
      return undefined;
    }
    throw new AppError(ERROR_CODES.FORBIDDEN, 'فشل التحقق من Webhook', 403);
  });
  route('POST', /^\/webhooks\/whatsapp$/, null, async ({ req, rawBody }) => {
    const payload = JSON.parse(rawBody || '{}');
    const phoneNumberId = payload?.entry?.[0]?.changes?.[0]?.value?.metadata?.phone_number_id;
    const channel = findWhatsAppChannel(phoneNumberId);
    if (!channel) throw notFound('القناة غير معروفة');
    // لا نقبل أي webhook بلا appSecret أو بتوقيع غير صحيح.
    services.channels.verifyWebhookRequest({
      rawBody,
      signature: req.headers['x-hub-signature-256'],
      channel
    });
    const messages = services.channels.parseWhatsAppWebhook(payload);
    for (const message of messages) {
      await services.channelManager.handleInbound({
        channelId: channel.id, phone: message.from, name: message.name, text: message.text,
        meta: { providerMessageId: message.providerMessageId, source: 'whatsapp_cloud' }
      });
    }
    return { received: messages.length };
  });

  // Phase 7.2 — WAHA webhook (reply-only channel). HMAC-SHA512 over raw body;
  // ACK 200 fast after verification, process async (WAHA retries non-2xx).
  route('POST', /^\/webhooks\/waha$/, null, async ({ req, rawBody, res }) => {
    services.waha.verifyWebhook({ rawBody, signature: req.headers['x-webhook-hmac'] });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    let envelope;
    try { envelope = JSON.parse(rawBody || '{}'); } catch { return undefined; }
    const parsed = services.waha.parseWebhook(envelope);
    if (!parsed) return undefined;
    // Auto-provision the local WAHA channel on first inbound message.
    let channel = services.channels.listChannels({ includeSecrets: true })
      .find((c) => c.type === 'whatsapp_web');
    if (!channel) {
      channel = services.channels.createChannel({ type: 'whatsapp_web', name: 'WhatsApp Web (WAHA)', config: { session: services.waha.session } });
    }
    if (parsed.meta.messageIds?.length) {
      services.waha.sendSeen(parsed.meta.chatId, parsed.meta.messageIds).catch(() => {});
    }
    await services.channelManager.handleInbound({
      channelId: channel.id, phone: parsed.phone, name: parsed.name, text: parsed.text, meta: parsed.meta
    });
    return undefined;
  });
  route('GET', /^\/api\/waha\/status$/, PERMISSIONS.CHANNELS_VIEW, async () => services.waha.status());
  route('GET', /^\/api\/waha\/sessions$/, PERMISSIONS.CHANNELS_VIEW, async () => ({ items: await services.waha.listSessions() }));
  // تشغيل/فحص عملية WAHA من الخادم نفسه (يعمل على Termux دون Electron):
  // يبدأ الحزمة المحلية المكتشفة أو يكتفي بفحص جلسة قائمة. بدون حزمة
  // مثبّتة يرجع reason واضحًا دون أي تأثير على بقية النظام.
  route('POST', /^\/api\/waha\/ensure$/, PERMISSIONS.CHANNELS_MANAGE, async () => {
    const manager = services.waha?.manager;
    if (!manager) return { up: false, spawned: false, reason: 'manager-unavailable', entryFound: false };
    const result = await manager.ensure();
    return { ...result, entryFound: result.reason !== 'entrypoint-missing' };
  });
  route('GET', /^\/api\/waha\/qr$/, PERMISSIONS.CHANNELS_VIEW, async () => {
    const qr = await services.waha.getQrBase64();
    return { mimetype: qr.mimetype, data: qr.data };
  });

  function findWhatsAppChannel(phoneNumberId) {
    if (!phoneNumberId) return null;
    // البحث يحتاج appSecret/verifyToken، لذا تُقرأ الأسرار داخليًا فقط.
    return services.channels.listChannels({ includeSecrets: true })
      .find((c) => c.type === 'whatsapp_cloud' && c.config?.phoneNumberId === String(phoneNumberId)) || null;
  }

  function authenticate(req) {
    const header = req.headers.authorization || '';
    const match = header.match(/^Bearer\s+(.+)$/i);
    return match ? services.auth.authenticate(match[1]) : null;
  }

  async function handle(req, res) {
    const started = Date.now();
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      return sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: 'طلب غير صالح' } });
    }

    if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/webhooks/') && url.pathname !== '/health') {
      return serveStatic(url.pathname, res);
    }

    let body = {};
    let rawBody = '';
    try {
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
        const length = Number(req.headers['content-length'] || 0);
        if (length > config.server.maxBodyBytes) throw new AppError('PAYLOAD_TOO_LARGE', 'حجم الطلب كبير', 413);
        rawBody = await readBody(req, config.server.maxBodyBytes);
        if (rawBody) {
          try { body = JSON.parse(rawBody); } catch { throw badRequest('JSON غير صالح'); }
        }
      }
    } catch (error) {
      return handleError(error, req, res);
    }

    for (const entry of routes) {
      if (entry.method !== req.method) continue;
      const match = entry.pattern.exec(url.pathname);
      if (!match) continue;
      try {
        let employee = null;
        let deviceSession = null;
        let token = null;
        const isPublic = url.pathname === '/health' || url.pathname === '/api/auth/login' || url.pathname === '/api/v1/android/devices/register' || url.pathname === '/api/v1/android/provision' || url.pathname === '/api/v1/android/devices/challenge' || url.pathname === '/api/v1/android/devices/refresh' || url.pathname === '/api/v1/android/devices/pair' || url.pathname === '/api/v1/android/devices/authenticate' || url.pathname.startsWith('/webhooks/');
        const isDeviceSessionRoute = url.pathname === '/api/v1/android/devices/heartbeat'
          || url.pathname === '/api/v1/android/devices/push-token'
          || url.pathname === '/api/v1/android/sync'
          || url.pathname === '/api/v1/android/sync/ack'
          || url.pathname === '/api/v1/android/data/batch'
          || url.pathname === '/api/v1/android/devices/command-key'
          || url.pathname === '/api/v1/android/commands'
          || /^\/api\/v1\/android\/commands\/[A-Za-z0-9-]+\/(ack|result)$/.test(url.pathname)
          || /^\/api\/v1\/android\/conversations\/\d+\/messages$/.test(url.pathname)
          || /^\/api\/v1\/android\/devices\/\d+\/(renew|logout)$/.test(url.pathname);
        if (isDeviceSessionRoute) {
          const header = req.headers.authorization || '';
          const tokenMatch = header.match(/^Bearer\s+(.+)$/i);
          token = tokenMatch ? tokenMatch[1] : null;
          deviceSession = services.deviceAuth.authenticateSession(token);
        } else if (!isPublic) {
          const header = req.headers.authorization || '';
          const tokenMatch = header.match(/^Bearer\s+(.+)$/i);
          token = tokenMatch ? tokenMatch[1] : null;
          employee = authenticate(req);
          if (!employee) throw unauthorized();
          if (entry.permission) services.auth.requirePermission(employee, entry.permission);
          const adminDialoguePath = /^\/api\/ai\/(?:chat|commands|approvals|understand)(?:\/|$)/.test(url.pathname);
          const privateDiagnostics = /^\/api\/customer-chat\/sessions\/\d+\/diagnostics$/.test(url.pathname);
          if ((adminDialoguePath || privateDiagnostics) && employee.role !== 'admin') {
            throw forbidden('الحوار الإداري وتشخيص المحاكي مخصصان للمدير فقط');
          }
        }
        const result = await entry.handler({ params: match.slice(1), query: queryParams(url.searchParams), body, employee, deviceSession, token, req, res, rawBody });
        if (res.headersSent) return;
        if (result !== undefined) return sendJson(res, 200, { ok: true, data: result });
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        return handleError(error, req, res, { employee: null, path: url.pathname, duration: Date.now() - started });
      }
    }
    return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'المسار غير موجود' } });
  }

  function handleError(error, req, res, meta = {}) {
    const status = error instanceof AppError ? error.status : 500;
    const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
    const message = error instanceof AppError ? error.message : 'خطأ داخلي في الخادم';
    if (status >= 500) {
      logs.error('server', 'خطأ في الطلب', { path: req.url, error: error.message, stack: error.stack?.split('\n').slice(0, 4) });
    } else {
      logs.warn('server', 'طلب مرفوض', { path: req.url, code, message });
    }
    if (res.headersSent) return;
    return sendJson(res, status, { ok: false, error: { code, message, details: error.details || null }, path: req.url });
  }

  function sendJson(res, status, payload) {
    const data = JSON.stringify(payload);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store' });
    res.end(data);
  }

  function serveStatic(pathname, res) {
    const file = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const full = path.join(dashboardDir, file);
    if (!full.startsWith(dashboardDir) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const ext = path.extname(full);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    return fs.createReadStream(full).pipe(res);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => handleError(error, req, res));
  });

  function startDiscovery(port) {
    discoverySocket = dgram.createSocket('udp4');
    discoverySocket.on('error', (error) => {
      logs?.warn?.('server', 'تعذر تشغيل خدمة اكتشاف الأجهزة', { error: error.message });
      try { discoverySocket.close(); } catch { /* already closed */ }
    });
    discoverySocket.on('message', (message, remote) => {
      if (message.toString('utf8').trim() !== 'ALALAMIA_DISCOVER_V1') return;
      const interfaces = os.networkInterfaces();
      const addresses = Object.values(interfaces).flat()
        .filter((item) => item && item.family === 'IPv4' && !item.internal)
        .map((item) => item.address);
      const address = addresses[0];
      if (!address) return;
      const payload = Buffer.from(JSON.stringify({
        service: 'alalamia-ai-commerce',
        version: 1,
        baseUrl: `http://${address}:${port}`,
        baseUrls: addresses.map((item) => `http://${item}:${port}`),
        healthPath: '/health',
        provisionPath: '/api/v1/android/provision',
        challengePath: '/api/v1/android/devices/challenge',
        refreshPath: '/api/v1/android/devices/refresh',
        externalBaseUrl: config.androidConnection?.externalBaseUrl || null,
        zeroTouch: config.androidConnection?.zeroTouch?.enabled !== false
      }));
      discoverySocket.send(payload, remote.port, remote.address);
    });
    try { discoverySocket.bind(4712, '0.0.0.0'); }
    catch (error) { logs?.warn?.('server', 'تعذر ربط منفذ الاكتشاف', { error: error.message }); }
  }

  // A single upgrade router is required: attaching two WebSocketServer
  // instances to the same HTTP server makes the non-matching one abort the
  // socket with HTTP 400 after the handshake, corrupting the WebSocket stream.
  const wss = new WebSocketServer({ noServer: true });
  const deviceWss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; } catch { pathname = ''; }
    const target = pathname === '/ws' ? wss : pathname === '/ws/android' ? deviceWss : null;
    if (!target) { socket.destroy(); return; }
    target.handleUpgrade(req, socket, head, (ws) => target.emit('connection', ws, req));
  });

  wss.on('connection', (ws, req) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const token = url.searchParams.get('token');
      const employee = services.auth.authenticate(token);
      ws.employee = employee;
      ws.authToken = token;
      ws.dialogueSession = dialogueSession(url.searchParams.get('sessionId') || 'default');
      clients.add(ws);
      ws.send(JSON.stringify({ event: 'hello', data: { user: employee.name, time: new Date().toISOString() } }));
      ws.on('close', () => clients.delete(ws));
      ws.on('error', () => clients.delete(ws));
    } catch (error) {
      logs.warn('websocket', 'رفض اتصال لوحة التحكم عبر WebSocket', { error: error.message });
      ws.close(1008, 'Unauthorized');
    }
  });

  deviceWss.on('connection', (ws, req) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const token = url.searchParams.get('token');
      const session = services.deviceAuth.authenticateSession(token);
      ws.deviceId = session.deviceId;
      deviceClients.add(ws);
      ws.send(JSON.stringify({ event: 'hello', data: { deviceId: session.deviceId, time: new Date().toISOString() } }));
      ws.on('close', () => deviceClients.delete(ws));
      ws.on('error', () => deviceClients.delete(ws));
    } catch {
      ws.close(1008, 'Unauthorized');
    }
  });

  events.on('broadcast', (event, data) => {
    for (const ws of clients) {
      if (event === 'log.created') {
        try {
          const current = services.auth.authenticate(ws.authToken);
          if (current.role !== 'admin' || current.id !== Number(data?.meta?.employeeId) || ws.dialogueSession !== data?.meta?.sessionId) continue;
          services.auth.requirePermission(current, PERMISSIONS.AI_VIEW);
        } catch { continue; }
      }
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ event, data }));
    }
    if (!event.startsWith('android.') || !data?.deviceId) return;
    for (const ws of deviceClients) {
      if (ws.readyState === ws.OPEN && ws.deviceId === data.deviceId) ws.send(JSON.stringify({ event, data }));
    }
  });

  events.on('android.device.sessions-revoked', ({ deviceId }) => {
    for (const ws of deviceClients) {
      if (ws.deviceId === deviceId) ws.close(1008, 'Device session revoked');
    }
  });

  return { server, wss, deviceWss, listen: (port, host) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { startDiscovery(server.address().port); resolve(server.address()); });
  }), close: () => { for (const ws of clients) ws.close(); for (const ws of deviceClients) ws.close(); wss.close(); deviceWss.close(); try { discoverySocket?.close(); } catch { /* not bound */ } server.close(); } };
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new AppError('PAYLOAD_TOO_LARGE', 'حجم الطلب كبير', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

module.exports = { createApiServer, queryParams };
