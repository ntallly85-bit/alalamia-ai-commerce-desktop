'use strict';

const { createProvider, orderProviders } = require('../ai-engine/providers');

const MAX_REASON = 200;
const MAX_TOKENS = 400;
const DEFAULT_TIMEOUT_MS = 15000;

function parseJsonObject(text) {
  const raw = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(raw.slice(start, end + 1));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

/**
 * Validates model-supplied arguments against the tool's own JSON Schema. Unknown
 * keys are dropped, types are coerced only when unambiguous, and any missing or
 * invalid required value is reported so the caller can ask instead of guessing.
 */
function validateToolArguments(definition, input) {
  const schema = definition?.inputSchema || {};
  const properties = schema.properties || {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const args = {};
  const missing = [];
  for (const [name, rule] of Object.entries(properties)) {
    const value = source[name];
    const absent = value === undefined || value === null || (typeof value === 'string' && !value.trim());
    if (absent) {
      if (required.has(name)) missing.push(name);
      continue;
    }
    if (rule.type === 'integer' || rule.type === 'number') {
      const num = Number(value);
      const valid = Number.isFinite(num)
        && (rule.type !== 'integer' || Number.isInteger(num))
        && (rule.minimum === undefined || num >= rule.minimum)
        && (rule.maximum === undefined || num <= rule.maximum);
      if (valid) args[name] = num; else missing.push(name);
    } else if (rule.type === 'boolean') {
      args[name] = value === true || value === 'true';
    } else if (Array.isArray(rule.enum)) {
      if (rule.enum.includes(value)) args[name] = value; else missing.push(name);
    } else {
      const str = String(value).trim();
      if (rule.maxLength && str.length > rule.maxLength) missing.push(name); else args[name] = str;
    }
  }
  if (missing.length) return { status: 'needs_clarification', arguments: args, missing };
  return { status: 'ready', arguments: args };
}

function questionFor(tool, field) {
  if (field === 'query') return /customer/i.test(tool) ? 'ما اسم العميل أو رقم هاتفه للبحث؟' : 'ما اسم المنتج أو نوعه للبحث؟';
  if (field === 'days') return 'أي فترة تريد: اليوم أم الأسبوع أم عدد أيام محدد؟';
  if (field === 'limit') return 'كم عدد النتائج التي تريد عرضها؟';
  if (field === 'threshold') return 'ما حد المخزون المنخفض الذي تريده؟';
  return 'ما القيمة المطلوبة لهذا الحقل؟';
}

function systemPrompt(tools) {
  return [
    'أنت محدد أدوات لنظام إدارة متجر عربي.',
    'مهمتك: اختيار أداة واحدة فقط من القائمة المسجلة أدناه، أو null.',
    'القواعد:',
    '- استخدم فقط الأسماء الموجودة في القائمة. لا تخترع أدوات ولا قدرات.',
    '- معظم الأدوات قراءة فقط. أداتان فقط تنشئان مسودات (orders_create_draft وcampaigns_create_draft) ولا تُرسلان ولا تعتمدان شيئًا؛ التنفيذ الفعلي يتطلب موافقة بشرية لاحقة منفصلة. لا تعتبر كلام المستخدم موافقة على إرسال أو تعديل أو اعتماد.',
    '- إن لم يطابق الطلب أي أداة، أعد tool=null.',
    '- لا تخمّن قيمة مطلوبة. إن نقصت، أعد الأداة مع missing بأسماء الحقول الناقصة.',
    '- أعد كائن JSON واحدًا فقط بلا شرح خارجي:',
    '{"tool":"<name>"|null,"arguments":{...},"missing":["field"],"confidence":0.0,"reason":"..."}',
    '',
    'الأدوات المسجلة:',
    ...tools.map((tool) => `- ${tool.name}: ${tool.title || ''} — ${tool.description || ''}\n  inputSchema=${JSON.stringify(tool.inputSchema || {})}`)
  ].join('\n');
}

/**
 * Chooses one registered MCP tool for an Arabic admin request. It never executes
 * anything: the caller validates the decision and invokes MCP itself. A model
 * failure returns `unavailable` so the existing chat fallback still works.
 */
function createMcpSelector({ mcp, admin, aiSettings, logs, providerFactory = createProvider } = {}) {
  function tools() {
    return Array.isArray(mcp?.tools) ? mcp.tools.filter((tool) => tool && tool.name) : [];
  }
  function available() {
    return Boolean(mcp) && mcp.unavailable !== true && typeof mcp.callTool === 'function'
      && mcp.isClosed?.() !== true && tools().length > 0;
  }

  function decide(list, parsed) {
    const requested = parsed.tool === null || parsed.tool === undefined || parsed.tool === '' ? null : String(parsed.tool);
    if (!requested) return { status: 'no_match', reason: String(parsed.reason || '').slice(0, MAX_REASON) };
    const definition = list.find((tool) => tool.name === requested);
    if (!definition) {
      logs?.warn?.('mcp', 'رفض النموذج أداة غير مسجلة', { tool: requested.slice(0, 80) });
      return { status: 'unknown_tool', tool: requested.slice(0, 80) };
    }
    const validation = validateToolArguments(definition, parsed.arguments);
    if (validation.status !== 'ready') {
      return {
        status: 'needs_clarification',
        tool: definition.name,
        arguments: validation.arguments,
        missing: validation.missing,
        question: questionFor(definition.name, validation.missing[0])
      };
    }
    return {
      status: 'ready',
      tool: definition.name,
      arguments: validation.arguments,
      confidence: Number.isFinite(Number(parsed.confidence)) ? Number(parsed.confidence) : null,
      reason: String(parsed.reason || '').slice(0, MAX_REASON)
    };
  }

  async function select(text) {
    const list = tools();
    if (!available()) return { status: 'unavailable', error: 'MCP غير متاح' };
    const settings = aiSettings?.get?.() || {};
    if (settings.enabled === false) return { status: 'disabled', error: 'الذكاء الاصطناعي معطّل من الإعدادات' };
    const rows = orderProviders(admin?.listAiProviders?.(true) || [], settings.provider);
    if (!rows.length) return { status: 'disabled', error: 'لا يوجد مزود ذكاء اصطناعي مفعّل' };
    const attempts = 1 + Math.max(0, Number(settings.retries) || 0);
    let lastError = null;
    for (const row of rows) {
      const provider = providerFactory({ ...row, timeoutMs: Math.min(Number(settings.timeoutMs) || DEFAULT_TIMEOUT_MS, 30000) });
      if (!provider) continue;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
          const response = await provider.chat({
            messages: [
              { role: 'system', content: systemPrompt(list) },
              { role: 'user', content: String(text).slice(0, 2000) }
            ],
            temperature: 0,
            format: 'json',
            maxTokens: MAX_TOKENS
          });
          const parsed = parseJsonObject(response?.content);
          if (!parsed) { lastError = 'استجابة النموذج ليست JSON صالحًا'; continue; }
          return decide(list, parsed);
        } catch (error) {
          lastError = error.message;
        }
      }
    }
    logs?.warn?.('mcp', 'تعذر اختيار أداة MCP', { error: lastError });
    return { status: 'unavailable', error: lastError || 'مزود الذكاء الاصطناعي غير متاح' };
  }

  function validate(tool, args) {
    const definition = tools().find((item) => item.name === tool);
    if (!definition) return { status: 'unknown_tool', tool };
    const validation = validateToolArguments(definition, args);
    if (validation.status !== 'ready') {
      return { ...validation, tool, question: questionFor(tool, validation.missing[0]) };
    }
    return { ...validation, tool };
  }

  return { select, validate, available, tools };
}

module.exports = { createMcpSelector, validateToolArguments, parseJsonObject, questionFor, systemPrompt };
