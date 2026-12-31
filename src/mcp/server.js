'use strict';

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema
} = require('@modelcontextprotocol/sdk/types.js');
const { buildToolRegistry } = require('./tool-map');
const { createMcpGateway } = require('./gateway');

const SERVER_INFO = Object.freeze({ name: 'alalamia-ops', version: '0.1.0' });
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_RATE_LIMIT = Object.freeze({ windowMs: 60000, maxCalls: 60 });

// Phase 3 Task 1 (read-only resources): fixed URIs backed only by existing
// read-only capabilities, executed through the same audited path as tools.
// No new data access is introduced here.
const RESOURCE_DEFINITIONS = Object.freeze([
  { uri: 'alalamia://system/health', name: 'system_health', capabilityId: 'system.health', mimeType: 'application/json', description: 'صحة النظام والأجزاء الداخلية' },
  { uri: 'alalamia://store/sales-summary', name: 'store_sales_summary', capabilityId: 'store.sales.summary', mimeType: 'application/json', description: 'ملخص مبيعات المتجر (آخر 7 أيام)' },
  { uri: 'alalamia://inventory/low-stock', name: 'inventory_low_stock', capabilityId: 'store.products.low_stock', mimeType: 'application/json', description: 'قائمة المنتجات منخفضة المخزون' },
  { uri: 'alalamia://operations/daily-report', name: 'operations_daily_report', capabilityId: 'operations.daily_report', mimeType: 'application/json', description: 'تقرير العمليات اليومي' }
]);

// Phase 3 Task 1 (prompt templates): fixed Arabic templates that only instruct
// a model to call existing read-only tools. They execute nothing by themselves.
const PROMPT_DEFINITIONS = Object.freeze([
  {
    name: 'sales_analysis',
    description: 'تحليل المبيعات من أدوات المتجر للقراءة فقط',
    arguments: [{ name: 'days', description: 'عدد الأيام (1-90)', required: false }],
    template: (a) => `استخدم أداة store_sales_summary لأآخر ${a.days || 7} يومًا ثم أداة store_products_sales إن لزم. لخّص الإيردات والاتجاه، واذكر أن صافي الربح غير قابل للحساب لغياب بيانات التكلفة. لا تقترح أي إجراء كتابي.`
  },
  {
    name: 'inventory_analysis',
    description: 'تحليل المخزون المنخفض من أداة الفحص للقراءة فقط',
    arguments: [{ name: 'threshold', description: 'حد المخزون المنخفض', required: false }],
    template: (a) => `استخدم أداة inventory_check بحد ${a.threshold || 5}. صنّف المنتجات حسب الخطورة واقترح إعادة طلب دون تنفيذ أي تعديل.`
  },
  {
    name: 'customer_analysis',
    description: 'تحليل العملاء من أدوات CRM للقراءة فقط',
    arguments: [{ name: 'query', description: 'اسم أو رقم العميل (اختياري)', required: false }],
    template: (a) => `استخدم أدوات crm_customers_search وcrm_customers_insights${a.query ? ` مع بحث «${a.query}»` : ''}. لخّص الأنماط دون إرسال أي رسائل ودون كشف بيانات حساسة زائدة.`
  },
  {
    name: 'management_report',
    description: 'تقرير إداري يومي من الموارد للقراءة فقط',
    arguments: [],
    template: () => 'اجمع موارد alalamia://system/health وalalamia://store/sales-summary وalalamia://operations/daily-report واكتب تقريرًا إداريًا موجزًا بالعربية: الصحة، المبيعات، المهام الفاشلة، وأي مخاطر. لا تنفّذ أي إجراء.'
  },
  {
    name: 'campaign_draft_prep',
    description: 'تحضير مسودة حملة (إعداد فقط، بلا إرسال)',
    arguments: [{ name: 'segment', description: 'شريحة الجمهور المقترحة', required: false }],
    template: (a) => `استخدم أدوات marketing_audience_preview وmarketing_templates_list${a.segment ? ` لشريحة «${a.segment}»` : ''} لاقتراح مسودة حملة للمراجعة البشرية فقط. ممنوع الإرسال أو الجدولة في هذه المرحلة.`
  }
]);

/**
 * Fixed-window per-tool limiter. Returns true when the call may proceed.
 * Counters are keyed by the resolved capability id so a tool alias shares the
 * same budget as its canonical tool.
 */
function createRateLimiter({ windowMs, maxCalls } = {}) {
  const window = Number(windowMs) > 0 ? Number(windowMs) : DEFAULT_RATE_LIMIT.windowMs;
  const max = Number(maxCalls) > 0 ? Math.floor(Number(maxCalls)) : DEFAULT_RATE_LIMIT.maxCalls;
  const buckets = new Map();
  return {
    windowMs: window,
    maxCalls: max,
    tryAcquire(capabilityId, now = Date.now()) {
      const key = String(capabilityId);
      const bucket = buckets.get(key);
      if (!bucket || now - bucket.startedAt >= window) {
        buckets.set(key, { startedAt: now, count: 1 });
        return true;
      }
      if (bucket.count >= max) return false;
      bucket.count += 1;
      return true;
    }
  };
}

function errorResult(code, message, extra = {}) {
  return {
    content: [{ type: 'text', text: JSON.stringify({ ok: false, code, message, ...extra }) }],
    isError: true
  };
}

function withTimeout(promise, ms, onTimeout) {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Accepts either a capability dispatch outcome or a command-center record and
 * reduces both to one tool result shape. The command-center record is the backend
 * path, so MCP calls keep the existing approval and audit behaviour.
 */
function normalizeExecution(value) {
  if (!value) return { status: 'failed', error: 'لا توجد نتيجة من المنفذ' };
  if (value.status === 'succeeded' || value.status === 'failed') return value;
  if (value.state === 'completed_verified' || value.status === 'completed') {
    return {
      status: 'succeeded',
      result: value.result?.data ?? value.result ?? null,
      summary: value.result?.summary || value.result?.message || null,
      commandId: value.id ?? null
    };
  }
  if (value.state === 'awaiting_approval' || value.status === 'awaiting_approval') {
    return {
      status: 'approval_required',
      commandId: value.id ?? null,
      message: value.result?.message || 'تحتاج هذه العملية موافقة إدارية'
    };
  }
  return {
    status: 'failed',
    error: value.result?.message || value.result?.error || 'فشل تنفيذ الأداة',
    commandId: value.id ?? null
  };
}

/**
 * Creates the MCP server that exposes a curated slice of the existing capability
 * registry (read-only tier by default, plus the approval-gated draft tier).
 * The backend injects `execute` so every call goes through
 * commandCenter.submitCapability (audit + approvals); the standalone STDIO server
 * falls back to capabilities.dispatch for read-only use.
 *
 * Phase 3 Task 2 (gateway): every call is authorized per client (read vs draft
 * scopes) and audited. Draft-tier tools additionally require the existing
 * human-approval path — this server never approves anything itself, and when
 * no approving `execute` path is wired it refuses draft calls outright.
 */
function createMcpServer({ capabilities, logs, config = {}, exposed, timeoutMs, execute, rateLimit, gateway, clients, clientTokens } = {}) {
  const registry = buildToolRegistry({ capabilities, exposed });
  const toolTimeout = Number(timeoutMs ?? config?.mcp?.timeoutMs ?? process.env.ALALAMIA_MCP_TOOL_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  const rateLimiter = createRateLimiter({
    windowMs: rateLimit?.windowMs ?? config?.mcp?.rateLimit?.windowMs ?? process.env.ALALAMIA_MCP_RATE_WINDOW_MS,
    maxCalls: rateLimit?.maxCalls ?? config?.mcp?.rateLimit?.maxCalls ?? process.env.ALALAMIA_MCP_RATE_MAX_CALLS
  });
  const mcpGateway = gateway || createMcpGateway({
    clients: clients || config?.mcp?.clients,
    tokens: clientTokens || config?.mcp?.clientTokens,
    logs,
    audit: (entry) => logs?.info?.('mcp-audit', 'قرار بوابة MCP', entry)
  });
  const run = typeof execute === 'function'
    ? execute
    : ({ capability, params, employeeId }) => capabilities.dispatch({ capability, params, employeeId });
  const hasApprovingExecute = typeof execute === 'function';

  const server = new Server(SERVER_INFO, { capabilities: { tools: {}, resources: {}, prompts: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...registry.values()].map((entry) => entry.definition)
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request?.params?.name;
    const args = request?.params?.arguments;
    const entry = registry.get(name);
    if (!entry) {
      logs?.warn?.('mcp', 'رفض استدعاء أداة غير مسجلة', { tool: String(name || '') });
      return errorResult('UNKNOWN_TOOL', `الأداة غير مسجلة: ${String(name || '')}`);
    }
    const isDraftTier = entry.capability.approval === true;
    const tier = isDraftTier ? 'draft' : 'read';
    // Phase 3 Task 2: per-client authorization + audit for every call.
    const meta = request?.params?._meta || {};
    const clientId = String(meta.clientId || 'alalamia-backend');
    const auth = mcpGateway.authenticate({ clientId, token: meta.clientToken });
    if (!auth.ok) {
      return errorResult('UNAUTHORIZED', 'بيانات اعتماد عميل MCP غير صالحة', { capability: entry.capability.id });
    }
    const decision = mcpGateway.authorize({ client: auth.client, tool: name, tier });
    if (!decision.allowed) {
      return errorResult(decision.code, `صلاحية العميل لا تسمح بهذه الطبقة (${tier})`, {
        capability: entry.capability.id,
        reason: decision.reason
      });
    }
    // Draft tier: listing is not execution. Without the backend approving
    // execute path (commandCenter), refuse instead of dispatching directly.
    if (isDraftTier && !hasApprovingExecute) {
      return errorResult('APPROVAL_REQUIRED', 'أدوات المسودات تتطلب مسار موافقة بشرية مستقلًا ولا تُنفذ دون بوابة اعتماد', { capability: entry.capability.id });
    }
    if (!rateLimiter.tryAcquire(entry.capability.id)) {
      logs?.warn?.('mcp', 'تجاوز حد استدعاء أداة MCP', { tool: name, capability: entry.capability.id });
      return errorResult('RATE_LIMITED', `تم تجاوز حد الاستدعاء للأداة ${entry.capability.id}. حاول بعد انتهاء النافذة الحالية`, {
        capability: entry.capability.id,
        limit: rateLimiter.maxCalls,
        windowMs: rateLimiter.windowMs
      });
    }

    try {
      const employeeId = Number(request?.params?._meta?.employeeId) || null;
      const outcome = normalizeExecution(await withTimeout(
        run({ capability: entry.capability.id, params: args ?? {}, employeeId }),
        toolTimeout,
        () => Object.assign(new Error('انتهت مهلة تنفيذ أداة MCP'), { code: 'MCP_TOOL_TIMEOUT' })
      ));
      if (outcome.status === 'approval_required') {
        return errorResult('APPROVAL_REQUIRED', outcome.message, {
          capability: entry.capability.id,
          commandId: outcome.commandId ?? null
        });
      }
      if (outcome.status !== 'succeeded') {
        return errorResult('MCP_TOOL_FAILED', outcome.error || 'فشل تنفيذ الأداة', {
          capability: entry.capability.id,
          status: outcome.status || 'failed',
          commandId: outcome.commandId ?? null
        });
      }
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            capability: entry.capability.id,
            status: outcome.status,
            result: outcome.result ?? null,
            summary: outcome.summary ?? null,
            commandId: outcome.commandId ?? null
          })
        }]
      };
    } catch (error) {
      const code = error?.code || 'MCP_TOOL_FAILED';
      const message = String(error?.message || error).slice(0, 1000);
      logs?.warn?.('mcp', 'فشل استدعاء أداة MCP', { tool: name, capability: entry.capability.id, code });
      return errorResult(code, message, { capability: entry.capability.id });
    }
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: RESOURCE_DEFINITIONS
      .filter((resource) => registry.has(resource.capabilityId.replace(/\./g, '_')) || [...registry.values()].some((e) => e.capability.id === resource.capabilityId))
      .map(({ uri, name, mimeType, description }) => ({ uri, name, mimeType, description }))
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = String(request?.params?.uri || '');
    const resource = RESOURCE_DEFINITIONS.find((entry) => entry.uri === uri);
    if (!resource) throw Object.assign(new Error(`المورد غير موجود: ${uri}`), { code: 'RESOURCE_NOT_FOUND' });
    if (!rateLimiter.tryAcquire(resource.capabilityId)) {
      throw Object.assign(new Error('تم تجاوز حد الاستدعاء للمورد'), { code: 'RATE_LIMITED' });
    }
    const outcome = normalizeExecution(await withTimeout(
      run({ capability: resource.capabilityId, params: {}, employeeId: null }),
      toolTimeout,
      () => Object.assign(new Error('انتهت مهلة قراءة مورد MCP'), { code: 'MCP_TOOL_TIMEOUT' })
    ));
    if (outcome.status !== 'succeeded') {
      throw Object.assign(new Error(outcome.error || 'فشلت قراءة المورد'), { code: 'MCP_RESOURCE_FAILED' });
    }
    return {
      contents: [{
        uri: resource.uri,
        mimeType: resource.mimeType,
        text: JSON.stringify(outcome.result ?? null)
      }]
    };
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: PROMPT_DEFINITIONS.map(({ name, description, arguments: args }) => ({ name, description, arguments: args }))
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const name = String(request?.params?.name || '');
    const prompt = PROMPT_DEFINITIONS.find((entry) => entry.name === name);
    if (!prompt) throw Object.assign(new Error(`القالب غير موجود: ${name}`), { code: 'PROMPT_NOT_FOUND' });
    return {
      description: prompt.description,
      messages: [{ role: 'user', content: { type: 'text', text: prompt.template(request?.params?.arguments || {}) } }]
    };
  });

  return {
    server,
    registry,
    rateLimiter,
    gateway: mcpGateway,
    resources: RESOURCE_DEFINITIONS.map(({ uri, name, mimeType, description }) => ({ uri, name, mimeType, description })),
    prompts: PROMPT_DEFINITIONS.map(({ name, description, arguments: args }) => ({ name, description, arguments: args })),
    toolNames: [...registry.keys()],
    definitions: [...registry.values()].map((entry) => entry.definition),
    async close() { await server.close(); }
  };
}

module.exports = {
  createMcpServer,
  createRateLimiter,
  normalizeExecution,
  SERVER_INFO,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_RATE_LIMIT,
  RESOURCE_DEFINITIONS,
  PROMPT_DEFINITIONS
};
