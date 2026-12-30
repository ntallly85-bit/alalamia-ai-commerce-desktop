'use strict';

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
const { maskChannelSecrets } = require('./services/channels');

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
  route('GET', /^\/api\/android\/data\/summary$/, PERMISSIONS.ANDROID_DATA_VIEW, () => services.androidData.summary());
  route('GET', /^\/api\/android\/data\/(contacts|messages|calls|notifications)$/, PERMISSIONS.ANDROID_DATA_VIEW, ({ params, query }) => services.androidData.list(params[0], { deviceId: query.get('deviceId'), query: query.get('q'), limit: query.get('limit') }));

  route('GET', /^\/api\/stats$/, PERMISSIONS.DASHBOARD_VIEW, () => ({
    ...services.messaging.stats(),
    bridge: services.bridgeStatus(),
    knowledge: services.store.knowledgeStatus(),
    tasks: services.tasks.list(5)
  }));
  route('GET', /^\/api\/diagnostics$/, PERMISSIONS.SETTINGS_VIEW, () => services.diagnostics());
  route('GET', /^\/api\/analytics\/faq-cache$/, PERMISSIONS.DASHBOARD_VIEW, ({ query }) => {
    const faq = services.agent?.faqCache;
    if (!faq) return { daily: { day: new Date().toISOString().slice(0, 10), totalQueries: 0, exactHits: 0, semanticHits: 0, misses: 0, aiCalls: 0, hitRate: 0 }, topQuestions: [], unanswered: [] };
    return faq.analytics(query?.day);
  });
  route('GET', /^\/api\/analytics\/cart-recovery$/, PERMISSIONS.DASHBOARD_VIEW, () => {
    return services.cartRecovery ? services.cartRecovery.analytics() : { totalCarts: 0, recoveredCarts: 0, recoveryRate: 0, recoveredRevenue: 0, avgRecoveryMinutes: 0 };
  });
  route('GET', /^\/api\/analytics\/customer-memory$/, PERMISSIONS.DASHBOARD_VIEW, () => {
    return services.agent?.customerMemory ? services.agent.customerMemory.analytics() : { totalSuggested: 0, accepted: 0, acceptanceRate: 0, avgCartWithSuggestion: 0, avgCartWithoutSuggestion: 0, topProducts: [], memoryUsedConversations: 0 };
  });
  route('GET', /^\/api\/monitoring\/status$/, PERMISSIONS.DASHBOARD_VIEW, () => {
    return services.monitoring ? services.monitoring.statusSummary() : { latest: {}, activeAlerts: [], rules: [] };
  });
  route('POST', /^\/api\/monitoring\/alerts\/(\d+)\/dismiss$/, PERMISSIONS.DASHBOARD_VIEW, ({ params }) => {
    services.monitoring?.dismissAlert(Number(params[0]));
    return { dismissed: true };
  });
  route('POST', /^\/api\/evals\/run$/, PERMISSIONS.AI_MANAGE, async () => {
    return services.evalRunner ? services.evalRunner.runAll() : { total: 0, passed: 0, passRate: 0, gatePassed: false };
  });
  route('GET', /^\/api\/evals\/history$/, PERMISSIONS.AI_VIEW, ({ query }) => {
    return { items: services.evalRunner ? services.evalRunner.history(query?.limit) : [] };
  });
  route('GET', /^\/api\/system\/check-all$/, PERMISSIONS.DASHBOARD_VIEW, async () => {
    const checkedAt = new Date().toISOString();
    const checks = [];

    // 1. Laravel bridge
    try {
      const bridge = services.bridgeStatus();
      checks.push({
        id: 'bridge',
        label: 'جسر Laravel (alalamia.shop)',
        ok: Boolean(bridge?.configured && bridge?.connected),
        status: !bridge?.configured ? 'off' : bridge?.connected ? 'ok' : 'warn',
        detail: !bridge?.configured
          ? 'غير مهيأ (سر الجسر غير مضبوط)'
          : bridge?.connected
            ? `متصل · Laravel ${bridge.versions?.laravel || '—'} · PHP ${bridge.versions?.php || '—'}`
            : (bridge.lastError || 'غير متصل')
      });
    } catch (error) {
      checks.push({ id: 'bridge', label: 'جسر Laravel (alalamia.shop)', ok: false, status: 'off', detail: error.message });
    }

    // 2. Local AI / Ollama
    try {
      const providers = services.admin?.listAiProviders?.(true) || [];
      const ollama = providers.find((p) => p.type === 'ollama');
      if (ollama) {
        const base = String(ollama.baseUrl || ollama.base_url || 'http://127.0.0.1:11434').replace(/\/+$/, '');
        const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(3000) });
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          const models = (data.models || []).map((m) => m.name);
          const hasModel = !ollama.model || models.includes(ollama.model);
          checks.push({
            id: 'ollama',
            label: 'الذكاء المحلي (Ollama)',
            ok: hasModel,
            status: hasModel ? 'ok' : 'warn',
            detail: hasModel ? `متصل · ${ollama.model || models[0] || 'جاهز'}` : `متصل لكن النموذج ${ollama.model} غير موجود`
          });
        } else {
          checks.push({ id: 'ollama', label: 'الذكاء المحلي (Ollama)', ok: false, status: 'warn', detail: `HTTP ${res.status}` });
        }
      } else {
        checks.push({
          id: 'ai',
          label: 'مزود الذكاء الاصطناعي',
          ok: providers.length > 0,
          status: providers.length > 0 ? 'ok' : 'off',
          detail: providers.length > 0 ? `${providers.length} مزود مفعّل` : 'لا يوجد مزود مفعّل'
        });
      }
    } catch (error) {
      checks.push({ id: 'ollama', label: 'الذكاء المحلي (Ollama)', ok: false, status: 'off', detail: 'غير متصل (تأكد من تشغيل Ollama)' });
    }

    // 3. Android device + WebSocket
    try {
      const devices = services.db.all("SELECT id, device_name, status, approval_status, last_seen_at FROM android_devices WHERE status='active' AND approval_status='approved' ORDER BY id ASC");
      const freshCutoff = Date.now() - 5 * 60 * 1000;
      const connectedCount = devices.filter((d) => d.last_seen_at && Date.parse(d.last_seen_at) >= freshCutoff).length;
      const wsIds = [...deviceClients].filter((ws) => ws.readyState === ws.OPEN).map((ws) => ws.deviceId);
      const lastCmd = services.db.get('SELECT status, capability, error, finished_at FROM android_commands ORDER BY created_at DESC LIMIT 1');
      checks.push({
        id: 'android',
        label: 'هاتف Android والأوامر',
        ok: devices.length > 0 && (connectedCount > 0 || wsIds.length > 0),
        status: !devices.length ? 'off' : (wsIds.length > 0 || connectedCount > 0) ? 'ok' : 'warn',
        detail: !devices.length
          ? 'لا يوجد هاتف معتمد'
          : `${devices.length} معتمد · ${wsIds.length} WebSocket · ${connectedCount} نبضة حديثة${lastCmd?.error ? ` · آخر خطأ: ${String(lastCmd.error).slice(0, 60)}` : ''}`
      });
    } catch (error) {
      checks.push({ id: 'android', label: 'هاتف Android والأوامر', ok: false, status: 'off', detail: error.message });
    }

    // 4. FCM live config
    try {
      const fcm = services.channelAdapters.get('firebase').status();
      checks.push({
        id: 'fcm',
        label: 'إشعارات Firebase (FCM)',
        ok: Boolean(fcm?.liveEnabled),
        status: fcm?.liveEnabled ? 'ok' : 'warn',
        detail: fcm?.liveEnabled ? 'Live مفعّل وجاهز (يتطلب موافقة الخطة)' : `وضع ${fcm?.mode || 'mock'} (معاينة فقط)`
      });
    } catch (error) {
      checks.push({ id: 'fcm', label: 'إشعارات Firebase (FCM)', ok: false, status: 'off', detail: error.message });
    }

    // 5. WhatsApp channel
    try {
      const wa = services.channelAdapters.get('whatsapp').status();
      checks.push({
        id: 'whatsapp',
        label: 'قناة WhatsApp',
        ok: Boolean(wa?.configured),
        status: wa?.configured ? 'ok' : 'off',
        detail: wa?.detail || (wa?.configured ? 'جاهز' : 'غير مهيأ')
      });
    } catch (error) {
      checks.push({ id: 'whatsapp', label: 'قناة WhatsApp', ok: false, status: 'off', detail: error.message });
    }

    // 6. SSH connections
    try {
      const rows = services.ssh?.list?.() || [];
      const ready = rows.filter((r) => r.enabled && r.fingerprintTrusted).length;
      checks.push({
        id: 'ssh',
        label: 'اتصالات SSH',
        ok: ready > 0,
        status: ready > 0 ? 'ok' : rows.length > 0 ? 'warn' : 'off',
        detail: !rows.length ? 'لا توجد اتصالات مضافة' : `${rows.length} اتصال · ${ready} موثوق وجاهز`
      });
    } catch (error) {
      checks.push({ id: 'ssh', label: 'اتصالات SSH', ok: false, status: 'off', detail: error.message });
    }

    // 7. Windows CMD
    const isWin = process.platform === 'win32';
    checks.push({
      id: 'windows_cmd',
      label: 'Windows CMD',
      ok: isWin,
      status: isWin ? 'ok' : 'off',
      detail: isWin ? 'متاح عبر قدرة windows.exec (بموافقة صريحة)' : 'غير متاح خارج Windows'
    });

    // 8. MCP selector
    checks.push({
      id: 'mcp',
      label: 'خدمة MCP',
      ok: Boolean(services.mcp && !services.mcp.unavailable),
      status: services.mcp && !services.mcp.unavailable ? 'ok' : 'warn',
      detail: services.mcp && !services.mcp.unavailable ? `${(services.mcp.tools || []).length} أداة قراءة فقط جاهزة` : 'غير متاح'
    });

    return {
      checkedAt,
      okCount: checks.filter((c) => c.status === 'ok').length,
      total: checks.length,
      checks
    };
  });

  route('GET', /^\/api\/conversations$/, PERMISSIONS.CONVERSATIONS_VIEW, ({ query }) => {
    return services.messaging.listConversations({
      status: query.status, assigneeId: query.assignee, q: query.q,
      limit: query.limit || 50, offset: query.offset || 0
    });
  });
  route('POST', /^\/api\/conversations$/, PERMISSIONS.CONVERSATIONS_REPLY, ({ body }) => {
    return services.channelManager.handleInbound({
      channelId: body.channelId || null, phone: body.phone || `local-${Date.now()}`,
      name: body.name || 'عميل محلي', text: body.text, autoReply: body.autoReply !== false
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
      name: conversation.customer?.name, text: body.text, autoReply: body.autoReply !== false
    });
  });
  route('POST', /^\/api\/conversations\/(\d+)\/assign$/, PERMISSIONS.CONVERSATIONS_ASSIGN, ({ params, body }) => services.messaging.assign(Number(params[0]), body.employeeId ? Number(body.employeeId) : null));
  route('POST', /^\/api\/conversations\/(\d+)\/status$/, PERMISSIONS.CONVERSATIONS_CLOSE, ({ params, body }) => services.messaging.setStatus(Number(params[0]), body.status));
  route('POST', /^\/api\/conversations\/(\d+)\/ai$/, PERMISSIONS.AI_MANAGE, ({ params, body }) => services.messaging.setAiEnabled(Number(params[0]), !!body.enabled));
  route('POST', /^\/api\/conversations\/(\d+)\/handoff$/, PERMISSIONS.CONVERSATIONS_ASSIGN, ({ params, body }) => services.messaging.handoff(Number(params[0]), body.reason || 'طلب من الموظف'));
  route('POST', /^\/api\/conversations\/(\d+)\/suggestions\/(\d+)\/send$/, PERMISSIONS.CONVERSATIONS_REPLY, ({ params, employee }) => services.channelManager.sendSuggestion(Number(params[0]), Number(params[1]), employee));
  route('POST', /^\/api\/conversations\/(\d+)\/suggestions\/(\d+)\/reject$/, PERMISSIONS.CONVERSATIONS_REPLY, ({ params, body, employee }) => services.channelManager.rejectSuggestion(Number(params[0]), Number(params[1]), employee, body?.reason));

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
      autoReply: body.autoReply !== false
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
  route('POST', /^\/api\/customers\/sync-store$/, PERMISSIONS.CUSTOMERS_EDIT, async ({ body }) => {
    const refreshResult = await services.purchaseSegments.refresh({ limit: Math.min(5000, Math.max(1, Number(body?.limit) || 5000)) });
    const rows = services.db.all('SELECT customer_id, name, phone, orders_count, total_spent, last_order_at FROM store_customer_insights ORDER BY customer_id ASC');
    const ts = new Date().toISOString();
    let inserted = 0;
    let updated = 0;
    for (const row of rows) {
      const phone = String(row.phone || '').trim() || `laravel-${row.customer_id}`;
      const name = String(row.name || '').trim() || `عميل #${row.customer_id}`;
      const marker = `laravel_id:${row.customer_id}`;
      const notes = `${marker} · الطلبات: ${Number(row.orders_count) || 0} · الإجمالي: ${Number(row.total_spent) || 0}`;
      const existing = services.db.get('SELECT id FROM customers WHERE phone = ? OR notes LIKE ? LIMIT 1', [phone, `%${marker}%`]);
      if (existing) {
        services.db.run('UPDATE customers SET name = ?, phone = ?, notes = ?, updated_at = ? WHERE id = ?', [name, phone, notes, ts, existing.id]);
        updated += 1;
      } else {
        services.db.run('INSERT INTO customers (name, phone, channel_id, notes, created_at, updated_at) VALUES (?,?,?,?,?,?)', [name, phone, null, notes, ts, ts]);
        inserted += 1;
      }
    }
    const total = Number(services.db.get('SELECT COUNT(*) AS count FROM customers')?.count || 0);
    return { synced: rows.length, inserted, updated, total, source: refreshResult.source || 'Laravel', refreshedAt: refreshResult.refreshedAt || ts };
  });
  route('POST', /^\/api\/campaigns\/preview$/, PERMISSIONS.CUSTOMERS_VIEW, ({ body }) => services.messaging.previewCampaign(body || {}));
  route('POST', /^\/api\/campaigns\/plan$/, PERMISSIONS.CUSTOMERS_VIEW, ({ body }) => services.messaging.planCampaign(body?.preview, body?.schedule || {}));
  route('POST', /^\/api\/campaigns\/approve$/, PERMISSIONS.CUSTOMERS_VIEW, ({ body, employee }) => services.messaging.approveCampaignPlanLocal(body?.plan, { employeeId: employee?.id }));
  route('GET', /^\/api\/customers\/(\d+)$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params }) => services.messaging.getCustomer(Number(params[0])));
  route('POST', /^\/api\/crm\/customer-segments\/refresh$/, PERMISSIONS.CUSTOMERS_VIEW, ({ body }) => services.purchaseSegments.refresh(body || {}));
  route('POST', /^\/api\/crm\/customer-segments\/preview$/, PERMISSIONS.CUSTOMERS_VIEW, async ({ body }) => {
    await services.purchaseSegments.refresh({ limit: 5000 });
    return services.purchaseSegments.preview(body || {});
  });
  route('POST', /^\/api\/notifications\/fcm\/preview$/, PERMISSIONS.CUSTOMERS_VIEW, ({ body }) => services.fcmCampaigns.preview(body || {}));
  route('POST', /^\/api\/notifications\/fcm\/plan$/, PERMISSIONS.CUSTOMERS_VIEW, ({ body, employee }) => services.fcmCampaigns.plan(body || {}, employee?.id));
  route('POST', /^\/api\/notifications\/fcm\/plans\/(\d+)\/approve$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params, employee }) => services.fcmCampaigns.approve(Number(params[0]), employee?.id));
  route('GET', /^\/api\/notifications\/fcm\/plans\/(\d+)\/confirmation$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.fcmCampaigns.confirmation(Number(params[0])));
  route('POST', /^\/api\/notifications\/fcm\/plans\/(\d+)\/confirm-live$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.fcmCampaigns.confirmLive(Number(params[0]), body || {}, employee?.id));
  route('GET', /^\/api\/notifications\/fcm\/plans\/(\d+)\/preflight$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.fcmCampaigns.preflight(Number(params[0])));
  route('POST', /^\/api\/notifications\/fcm\/plans\/(\d+)\/schedule$/, PERMISSIONS.AI_MANAGE, ({ params, body, employee }) => services.fcmCampaigns.schedule(Number(params[0]), body || {}, employee?.id));
  route('POST', /^\/api\/notifications\/fcm\/plans\/(\d+)\/simulate$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params }) => services.fcmCampaigns.simulate(Number(params[0])));
  route('GET', /^\/api\/notifications\/fcm\/plans$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => services.fcmCampaigns.list(query.limit));
  route('GET', /^\/api\/marketing\/channels$/, PERMISSIONS.CUSTOMERS_VIEW, () => ({ items: services.channelAdapters.list() }));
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

  route('GET', /^\/api\/channels$/, PERMISSIONS.CHANNELS_VIEW, () => ({ items: services.channels.listChannels().map(maskChannelSecrets) }));
  route('POST', /^\/api\/channels$/, PERMISSIONS.CHANNELS_MANAGE, ({ body }) => maskChannelSecrets(services.channels.createChannel(body)));
  route('PATCH', /^\/api\/channels\/accounts\/(\d+)$/, PERMISSIONS.CHANNELS_MANAGE, ({ params, body }) => services.channels.updateAccount(Number(params[0]), body));
  route('DELETE', /^\/api\/channels\/accounts\/(\d+)$/, PERMISSIONS.CHANNELS_MANAGE, ({ params }) => { services.channels.deleteAccount(Number(params[0])); return { ok: true }; });
  route('PATCH', /^\/api\/channels\/(\d+)$/, PERMISSIONS.CHANNELS_MANAGE, ({ params, body }) => maskChannelSecrets(services.channels.updateChannel(Number(params[0]), body)));
  route('DELETE', /^\/api\/channels\/(\d+)$/, PERMISSIONS.CHANNELS_MANAGE, ({ params }) => { services.channels.deleteChannel(Number(params[0])); return { ok: true }; });
  route('POST', /^\/api\/channels\/(\d+)\/test$/, PERMISSIONS.CHANNELS_MANAGE, ({ params }) => services.channels.testChannel(Number(params[0])));
  route('POST', /^\/api\/channels\/(\d+)\/accounts$/, PERMISSIONS.CHANNELS_MANAGE, ({ params, body }) => services.channels.addAccount(Number(params[0]), body));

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
  route('GET', /^\/api\/store\/orders$/, PERMISSIONS.STORE_VIEW, ({ query }) => services.storeOrders.list({ days: Number(query.days) || 30, limit: Number(query.limit) || 50, offset: Number(query.offset) || 0, unreadOnly: query.unreadOnly === 'true' }));
  route('POST', /^\/api\/store\/orders\/sync$/, PERMISSIONS.STORE_VIEW, ({ body }) => services.storeOrders.sync({ days: Number(body?.days) || 7, limit: Number(body?.limit) || 50, offset: Number(body?.offset) || 0 }));
  route('GET', /^\/api\/store\/orders\/sync-status$/, PERMISSIONS.STORE_VIEW, () => services.storeOrders.status());
  route('GET', /^\/api\/store\/orders\/(\d+)$/, PERMISSIONS.STORE_VIEW, ({ params }) => services.storeOrders.getDetails(Number(params[0])));
  route('PUT', /^\/api\/store\/orders\/(\d+)\/status$/, PERMISSIONS.STORE_MANAGE, ({ params, body, employee }) => services.storeOrders.updateStatus(Number(params[0]), body?.status, employee?.id));
  route('POST', /^\/api\/store\/orders\/(\d+)\/read$/, PERMISSIONS.STORE_VIEW, ({ params }) => services.storeOrders.markRead(Number(params[0])));
  route('GET', /^\/api\/order-drafts$/, PERMISSIONS.STORE_VIEW, ({ query }) => ({ items: services.orderDrafts.list({ status: query.status || null, limit: query.limit }) }));
  route('POST', /^\/api\/order-drafts\/(\d+)\/approve$/, PERMISSIONS.STORE_MANAGE, ({ params, employee }) => services.orderDrafts.approve(Number(params[0]), employee?.id));
  route('POST', /^\/api\/order-drafts\/(\d+)\/cancel$/, PERMISSIONS.STORE_MANAGE, ({ params, body, employee }) => services.orderDrafts.cancel(Number(params[0]), employee?.id, body?.reason));
  route('GET', /^\/api\/bot\/insights$/, PERMISSIONS.DASHBOARD_VIEW, ({ query }) => services.orderDrafts.getInsights(query.days));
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

  const webhookNonces = new Map();
  function verifyBridgeWebhook(req, rawBody) {
    const secret = services.admin?.getStoreSecret?.();
    if (!secret) throw new AppError(ERROR_CODES.BRIDGE_CONFIG, 'سر الجسر غير مضبوط', 503);
    const timestamp = String(req.headers['x-alalamia-timestamp'] || '');
    const nonce = String(req.headers['x-alalamia-nonce'] || '');
    const signature = String(req.headers['x-alalamia-signature'] || '');
    const tsNum = Number(timestamp);
    if (!timestamp || !nonce || !signature || !Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum * 1000) > 300_000) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'توقيع Webhook منتهي أو ناقص', 403);
    }
    const nowMs = Date.now();
    for (const [k, exp] of webhookNonces) {
      if (exp <= nowMs) webhookNonces.delete(k);
    }
    if (webhookNonces.has(nonce)) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'تكرار nonce مرفوض', 403);
    }
    const crypto = require('crypto');
    const bodyHash = crypto.createHash('sha256').update(rawBody || '').digest('hex');
    const canonical = ['ALAMIA1', 'POST', req.url.split('?')[0], 'v1', timestamp, nonce, bodyHash].join('\n');
    const expected = crypto.createHmac('sha256', secret).update(canonical).digest('hex');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signature, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'توقيع HMAC غير صالح', 403);
    }
    webhookNonces.set(nonce, nowMs + 300_000);
  }

  route('POST', /^\/webhooks\/cart-abandoned$/, null, ({ req, rawBody }) => {
    verifyBridgeWebhook(req, rawBody);
    const payload = JSON.parse(rawBody || '{}');
    return services.cartRecovery.ingestWebhook(payload);
  });

  route('POST', /^\/webhooks\/order-placed$/, null, ({ req, rawBody }) => {
    verifyBridgeWebhook(req, rawBody);
    const payload = JSON.parse(rawBody || '{}');
    return services.cartRecovery.onOrderPlaced(payload);
  });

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
    const signature = req.headers['x-hub-signature-256'];
    const waEngine = services.whatsapp;
    const requireSig = waEngine ? waEngine.settings.get().security.requireWebhookSignature !== false : true;
    if (channel.config?.appSecret) {
      if (!services.channels.verifyWebhookSignature(rawBody, signature, channel.config.appSecret)) {
        throw new AppError(ERROR_CODES.FORBIDDEN, 'توقيع Webhook غير صالح', 403);
      }
    } else if (requireSig) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'يجب ضبط appSecret للتحقق من توقيع Webhook', 403);
    }

    if (waEngine) {
      const parsed = waEngine.parseWebhook(payload);
      for (const st of parsed.statuses) {
        await waEngine.handleWebhookStatus(st);
      }
      for (const msg of parsed.messages) {
        const inboundResult = services.messaging.inbound({
          channelId: channel.id,
          phone: msg.from,
          name: msg.name,
          text: msg.text || `[${msg.type}]`,
          meta: {
            providerMessageId: msg.providerMessageId,
            source: 'whatsapp_cloud',
            type: msg.type,
            interactiveId: msg.interactiveId || null,
            mediaId: msg.mediaId || null
          }
        });
        if (inboundResult.duplicate) continue;
        const pre = await waEngine.preProcessInbound({
          channel,
          message: msg,
          conversation: inboundResult.conversation,
          savedMessage: inboundResult.message
        });
        if (pre.intercepted) {
          if (pre.replyText) {
            const saved = services.messaging.addMessage(inboundResult.conversation.id, 'assistant', pre.replyText, { provider: 'whatsapp_engine' });
            waEngine.recordAssistantResponse(inboundResult.conversation.id);
            try { await waEngine.sender.sendText(channel, msg.from, pre.replyText, { conversationId: inboundResult.conversation.id }); } catch { /* logged */ }
            events.emit('message.created', { conversationId: inboundResult.conversation.id, id: saved.id, role: 'assistant' });
          }
          continue;
        }
        const effectiveText = pre.overrideText || msg.text;
        const fresh = services.messaging.getConversation(inboundResult.conversation.id);
        if (fresh.aiEnabled && fresh.status !== 'pending' && fresh.status !== 'assigned') {
          try {
            const reply = await services.agent.generateReply(fresh.id, effectiveText);
            const saved = services.messaging.addMessage(fresh.id, 'assistant', reply.text, { provider: reply.provider, products: reply.products || [] });
            waEngine.recordAssistantResponse(fresh.id);
            try { await waEngine.sender.sendText(channel, msg.from, reply.text, { conversationId: fresh.id }); } catch { /* logged */ }
            events.emit('message.created', { conversationId: fresh.id, id: saved.id, role: 'assistant' });
          } catch (err) {
            logs.error('whatsapp', 'فشل توليد رد الذكاء الاصطناعي', { error: err.message });
          }
        }
      }
      return { received: parsed.messages.length, statuses: parsed.statuses.length };
    }

    const messages = services.channels.parseWhatsAppWebhook(payload);
    for (const message of messages) {
      await services.channelManager.handleInbound({
        channelId: channel.id, phone: message.from, name: message.name, text: message.text,
        meta: { providerMessageId: message.providerMessageId, source: 'whatsapp_cloud' }
      });
    }
    return { received: messages.length };
  });

  // ---------------------------------------------------------------------------
  // WhatsApp Engine Management & Analytics APIs
  // ---------------------------------------------------------------------------
  route('GET', /^\/api\/whatsapp\/settings$/, PERMISSIONS.CHANNELS_VIEW, () => services.whatsapp.settings.get());
  route('PUT', /^\/api\/whatsapp\/settings$/, PERMISSIONS.CHANNELS_MANAGE, ({ body }) => services.whatsapp.settings.update(body || {}));
  route('GET', /^\/api\/whatsapp\/bundles$/, PERMISSIONS.CHANNELS_VIEW, ({ query }) => ({ items: services.whatsapp.sales.listBundles(query.active === '1') }));
  route('POST', /^\/api\/whatsapp\/bundles$/, PERMISSIONS.CHANNELS_MANAGE, ({ body }) => services.whatsapp.sales.saveBundle(body || {}));
  route('DELETE', /^\/api\/whatsapp\/bundles\/(\d+)$/, PERMISSIONS.CHANNELS_MANAGE, ({ params }) => services.whatsapp.sales.deleteBundle(Number(params[0])));
  route('GET', /^\/api\/whatsapp\/flash-sales$/, PERMISSIONS.CHANNELS_VIEW, () => ({ items: services.whatsapp.sales.listFlashSales() }));
  route('POST', /^\/api\/whatsapp\/flash-sales$/, PERMISSIONS.CHANNELS_MANAGE, ({ body }) => services.whatsapp.sales.saveFlashSale(body || {}));
  route('POST', /^\/api\/whatsapp\/flash-sales\/sweep$/, PERMISSIONS.CHANNELS_MANAGE, () => services.whatsapp.sales.sweepFlashSales());
  route('GET', /^\/api\/whatsapp\/cod$/, PERMISSIONS.STORE_VIEW, ({ query }) => ({ items: services.whatsapp.sales.listCodConfirmations(query.limit) }));
  route('POST', /^\/api\/whatsapp\/cod$/, PERMISSIONS.STORE_MANAGE, ({ body }) => services.whatsapp.sales.initiateCodConfirmation({ ...(body || {}), channel: services.whatsapp.getActiveCloudChannel() }));
  route('POST', /^\/api\/whatsapp\/cod\/(\d+)\/(confirm|cancel)$/, PERMISSIONS.STORE_MANAGE, ({ params, body }) => services.whatsapp.sales.handleCodResponse({ orderId: Number(params[0]), action: params[1], reason: body?.reason }));
  route('GET', /^\/api\/whatsapp\/loyalty\/([+\d]+)$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params }) => services.whatsapp.sales.listLoyaltyHistory(params[0]));
  route('POST', /^\/api\/whatsapp\/loyalty\/award$/, PERMISSIONS.CUSTOMERS_EDIT, ({ body }) => services.whatsapp.sales.awardLoyaltyPoints(body || {}));
  route('POST', /^\/api\/whatsapp\/loyalty\/redeem$/, PERMISSIONS.CUSTOMERS_EDIT, ({ body }) => services.whatsapp.sales.redeemLoyaltyPoints(body || {}));
  route('GET', /^\/api\/whatsapp\/referrals$/, PERMISSIONS.CUSTOMERS_VIEW, ({ query }) => ({ items: services.whatsapp.sales.listReferrals(query.limit) }));
  route('POST', /^\/api\/whatsapp\/referrals\/code$/, PERMISSIONS.CUSTOMERS_EDIT, ({ body }) => ({ code: services.whatsapp.sales.getOrCreateReferralCode(body?.phone) }));
  route('GET', /^\/api\/whatsapp\/faq-candidates$/, PERMISSIONS.AI_VIEW, ({ query }) => ({ items: services.whatsapp.experience.listFaqCandidates(query.status || 'pending', query.limit) }));
  route('POST', /^\/api\/whatsapp\/faq-candidates\/(\d+)\/approve$/, PERMISSIONS.AI_MANAGE, ({ params, body }) => services.whatsapp.experience.approveFaqCandidate(Number(params[0]), body || {}));
  route('POST', /^\/api\/whatsapp\/faq-candidates\/(\d+)\/reject$/, PERMISSIONS.AI_MANAGE, ({ params }) => services.whatsapp.experience.rejectFaqCandidate(Number(params[0])));
  route('GET', /^\/api\/whatsapp\/preferences\/([+\d]+)$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params }) => services.whatsapp.experience.getCustomerPreferences(params[0]));
  route('POST', /^\/api\/whatsapp\/preferences\/([+\d]+)\/rebuild$/, PERMISSIONS.CUSTOMERS_EDIT, ({ params }) => services.whatsapp.experience.rebuildCustomerPreferences(params[0]));
  route('GET', /^\/api\/whatsapp\/segments$/, PERMISSIONS.CUSTOMERS_VIEW, () => ({ items: services.whatsapp.operations.listSegmentsSummary() }));
  route('POST', /^\/api\/whatsapp\/segments\/recompute$/, PERMISSIONS.CUSTOMERS_EDIT, () => services.whatsapp.operations.recomputeSegments());
  route('GET', /^\/api\/whatsapp\/segments\/([a-z0-9_]+)$/, PERMISSIONS.CUSTOMERS_VIEW, ({ params, query }) => ({ items: services.whatsapp.operations.getSegmentMembers(params[0], query.limit) }));
  route('GET', /^\/api\/whatsapp\/agents$/, PERMISSIONS.CONVERSATIONS_VIEW, () => ({ items: services.whatsapp.operations.listAgents() }));
  route('POST', /^\/api\/whatsapp\/agents\/sync$/, PERMISSIONS.CONVERSATIONS_ASSIGN, () => ({ items: services.whatsapp.operations.syncAgentsFromEmployees() }));
  route('GET', /^\/api\/whatsapp\/waiting-alerts$/, PERMISSIONS.CONVERSATIONS_VIEW, () => services.whatsapp.operations.getWaitingAlerts());
  route('GET', /^\/api\/whatsapp\/experiments$/, PERMISSIONS.CUSTOMERS_VIEW, () => ({ items: services.whatsapp.operations.listExperiments() }));
  route('POST', /^\/api\/whatsapp\/experiments$/, PERMISSIONS.CHANNELS_MANAGE, ({ body }) => services.whatsapp.operations.createExperiment(body || {}));
  route('GET', /^\/api\/whatsapp\/receipts$/, PERMISSIONS.STORE_VIEW, ({ query }) => ({ items: services.whatsapp.localization.listPaymentReceipts({ status: query.status || null, limit: query.limit }) }));
  route('POST', /^\/api\/whatsapp\/receipts\/(\d+)\/review$/, PERMISSIONS.STORE_MANAGE, ({ params, body, employee }) => services.whatsapp.localization.reviewPaymentReceipt(Number(params[0]), { status: body?.status, reviewedBy: employee?.id, reason: body?.reason }));
  route('POST', /^\/api\/whatsapp\/receipts\/(\d+)\/reocr$/, PERMISSIONS.STORE_MANAGE, ({ params }) => services.whatsapp.localization.rerunReceiptOcr(Number(params[0]), { channel: services.whatsapp.getActiveCloudChannel() }));
  route('GET', /^\/api\/whatsapp\/dialects$/, PERMISSIONS.AI_VIEW, ({ query }) => ({ items: services.whatsapp.localization.listDialects(query.active === '1') }));
  route('POST', /^\/api\/whatsapp\/dialects$/, PERMISSIONS.AI_MANAGE, ({ body }) => services.whatsapp.localization.saveDialect(body || {}));
  route('GET', /^\/api\/whatsapp\/payment-methods$/, PERMISSIONS.STORE_VIEW, ({ query }) => ({ items: services.whatsapp.localization.listPaymentMethods(query.enabled === '1') }));
  route('POST', /^\/api\/whatsapp\/payment-methods$/, PERMISSIONS.STORE_MANAGE, ({ body }) => services.whatsapp.localization.savePaymentMethod(body || {}));
  route('GET', /^\/api\/whatsapp\/calls$/, PERMISSIONS.STORE_VIEW, ({ query }) => ({ items: services.whatsapp.localization.listCallVerifications(query.limit) }));
  route('GET', /^\/api\/whatsapp\/analytics$/, PERMISSIONS.DASHBOARD_VIEW, ({ query }) => services.whatsapp.operations.getAnalytics(query.days));
  route('GET', /^\/api\/whatsapp\/analytics\.csv$/, PERMISSIONS.REPORTS_VIEW, ({ query, res }) => {
    const csv = services.whatsapp.operations.exportAnalyticsCsv(query.days);
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="whatsapp-analytics.csv"',
      'Cache-Control': 'no-store'
    });
    res.end(csv);
    return undefined;
  });

  function findWhatsAppChannel(phoneNumberId) {
    if (!phoneNumberId) return null;
    return services.channels.listChannels().find((c) => c.type === 'whatsapp_cloud' && c.config?.phoneNumberId === String(phoneNumberId)) || null;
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

  function redactUrl(rawUrl) {
    try {
      const parsed = new URL(String(rawUrl || '/'), 'http://127.0.0.1');
      for (const key of ['hub.verify_token', 'verify_token', 'access_token', 'token', 'secret']) {
        if (parsed.searchParams.has(key)) parsed.searchParams.set(key, '[REDACTED]');
      }
      return `${parsed.pathname}${parsed.search}`;
    } catch {
      return String(rawUrl || '/').split('?')[0];
    }
  }

  function handleError(error, req, res, meta = {}) {
    const status = error instanceof AppError ? error.status : 500;
    const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
    const message = error instanceof AppError ? error.message : 'خطأ داخلي في الخادم';
    const safePath = redactUrl(req.url);
    if (status >= 500) {
      logs.error('server', 'خطأ في الطلب', { path: safePath, error: error.message, stack: error.stack?.split('\n').slice(0, 4) });
    } else {
      logs.warn('server', 'طلب مرفوض', { path: safePath, code, message });
    }
    if (res.headersSent) return;
    return sendJson(res, status, { ok: false, error: { code, message, details: error.details || null }, path: safePath });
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

  events.on('android.command.queued', (data) => {
    if (!data?.deviceId) return;
    for (const ws of deviceClients) {
      if (ws.readyState === ws.OPEN && Number(ws.deviceId) === Number(data.deviceId)) {
        ws.send(JSON.stringify({ event: 'android.command.queued', data }));
      }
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
