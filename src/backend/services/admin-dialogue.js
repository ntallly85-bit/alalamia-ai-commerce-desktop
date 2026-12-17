'use strict';

const crypto = require('crypto');
const { badRequest, notFound } = require('../../shared/errors');
const { normalizeText, splitRequests, analyzeMessage, createDialogueStore } = require('../../ai-engine/dialogue');
const { normalizeDigits, extractPeriod } = require('../../ai-engine/command-intents');
const { createAdminChatTools } = require('./admin-chat-tools');

// These command-center operations have actual executors; campaign_prepare deliberately does not.
const COMMAND_ACTIONS = new Set(['sales_analysis', 'weekly_report', 'top_products', 'unanswered_messages',
  'agents_review', 'system_status', 'bridge_check', 'price_policy', 'customer_language', 'pause_ai']);
const FINISHED = new Set(['completed_verified', 'failed', 'rejected', 'cancelled', 'uncertain']);
const clone = (value) => JSON.parse(JSON.stringify(value));
const stamp = () => new Date().toISOString();
const digits = (text) => normalizeDigits(String(text || ''));

function createAdminDialogue({ db, commandCenter, capabilities, admin, store, messaging, dialogueStore, scheduler, logs, executionRouter, environments, aiSettings, sshConnections, audience, reminders, eventCalendar, marketingPreflight, marketingTasks, mcp, mcpSelector } = {}) {
  if (!commandCenter || !capabilities) throw new Error('Admin dialogue requires commandCenter and capabilities');
  const contexts = dialogueStore || createDialogueStore({ db });
  const chatTools = createAdminChatTools({ admin, scheduler, aiSettings });
  // admin/store/messaging stay behind the registered read/execute paths. No customer dialogue is read.
  void admin; void store; void messaging; void audience; void reminders; void eventCalendar; void marketingPreflight; void marketingTasks;

  function identity(employeeId, sessionId = 'default') {
    if (!Number.isInteger(Number(employeeId)) || Number(employeeId) <= 0) throw badRequest('هوية المدير مطلوبة');
    if (!String(sessionId).trim() || String(sessionId).length > 120) throw badRequest('معرّف الجلسة غير صالح');
    return { owner: String(Number(employeeId)), sessionId: String(sessionId) };
  }
  function save(state) { return contexts.save('admin', state.owner, state.sessionId, state); }
  function descriptors() { return capabilities.list().filter((item) => item.available !== false); }
  function registered(id) { return descriptors().find((item) => item.id === id); }
  function selectedEnvironment(state) {
    const id = state.environment && state.environment !== 'auto' ? state.environment : null;
    return id && environments ? environments.get(id) : null;
  }
  function environmentForCapability(a) {
    if (String(a.capability).startsWith('worker.termux.')) return 'termux';
    if (String(a.capability).startsWith('device.')) return 'android';
    if (String(a.capability).startsWith('ssh.')) return 'ssh';
    return 'desktop';
  }
  function environmentMismatch(state, a) {
    const selected = selectedEnvironment(state);
    if (!selected) return null;
    const needed = environmentForCapability(a);
    if (needed !== 'desktop' && selected.id !== needed) {
      const required = needed === 'termux' ? 'عامل Termux معتمد' : needed === 'ssh' ? 'اتصال SSH معتمد' : 'هاتف Android معتمد';
      return `البيئة المختارة «${selected.name}» لا تنفذ هذه القدرة. المطلوب ${required}. اختر «تلقائي» أو البيئة الصحيحة.`;
    }
    if (!selected.available) return `${selected.name} غير متاحة: ${selected.reason}`;
    return null;
  }
  function environmentDevice(state) {
    const selected = selectedEnvironment(state);
    if (!selected || !['termux', 'android'].includes(selected.id)) return null;
    return environments.deviceFor(selected.id);
  }
  function applyEnvironment(state, environment) {
    if (environment === undefined || environment === null || environment === '') return;
    if (environment !== 'auto' && environments && !environments.get(environment)) throw badRequest('بيئة التنفيذ غير معروفة');
    state.environment = environment;
    if (environment === 'auto') { state.autoEnvironment = null; state.environmentReason = null; }
  }
  function ownedCommand(state, id) {
    const command = commandCenter.get(id);
    if (!command || String(command.employeeId) !== state.owner) throw notFound('الأمر غير موجود في سياق المدير');
    return command;
  }
  function compactResult(value) {
    if (!value) return null;
    const copy = clone(value);
    if (JSON.stringify(copy).length <= 4000) return copy;
    return { summary: String(copy.summary || copy.message || '').slice(0, 2000), truncated: true };
  }
  function dialogue(state) { return clone(state); }
  function answer(state, reply, status = 'needs_clarification', extra = {}) {
    return { id: null, status, state: status, result: { message: reply }, plan: state.plan || [],
      agent: commandCenter.agents?.().find((item) => item.key === 'system_monitor') || null,
      ...extra, reply, dialogue: dialogue(state) };
  }
  function turn(state, role, text, meta = {}) {
    state.history.push({ role, text: String(text).slice(0, 2000), at: stamp(), ...meta });
    state.history = state.history.slice(-40);
    while (state.history.length > 1 && JSON.stringify(state.history).length > 24000) state.history.shift();
  }
  function finish(state, response) {
    if (response.id) db?.setSetting(`admin.command.context.${response.id}`, JSON.stringify({ employeeId: Number(state.owner), sessionId: state.sessionId }));
    logs?.withContext?.({ employeeId: Number(state.owner), sessionId: state.sessionId }, () => logs.info('admin_chat', 'نتيجة المحادثة', { status: response.state || response.status, aiCommandId: response.id || null }));
    turn(state, 'assistant', response.reply, { status: response.status, commandId: response.id || null });
    save(state);
    return { ...response, dialogue: dialogue(state) };
  }
  function replyFor(command) {
    if (command.status === 'awaiting_approval') return `${command.result?.message || 'هذه العملية تحتاج موافقة.'}\nالموافقة تتم من بطاقة الأمر في لوحة الإدارة؛ لم أنفّذ العملية.`;
    if (['queued', 'delivered', 'running', 'approved'].includes(command.status)) return command.result?.message || 'الأمر بانتظار التنفيذ والتحقق؛ لم تتأكد النتيجة بعد.';
    if (command.status === 'failed') return command.result?.message || command.result?.error || 'تعذر تنفيذ الأمر والتحقق من النتيجة.';
    return command.result?.summary || command.result?.message || (command.state === 'completed_verified' ? 'تم التنفيذ والتحقق من النتيجة.' : 'تم إعداد الطلب ولم يُنفّذ بعد.');
  }
  function action(capability, params, text, more = {}) {
    return { capability, params, text, ...more };
  }

  function mcpReady() {
    return Boolean(mcp) && mcp.unavailable !== true && typeof mcp.callTool === 'function' && mcp.isClosed?.() !== true;
  }
  function parseToolBody(raw) {
    try {
      const text = raw?.content?.find?.((item) => item.type === 'text')?.text;
      return text ? JSON.parse(text) : null;
    } catch { return null; }
  }
  function formatMcpResult(data) {
    if (!data || typeof data !== 'object') return 'تم التنفيذ دون بيانات إضافية.';
    if (Array.isArray(data.products) && data.products.some((item) => item.quantity_sold !== undefined || item.sales_total !== undefined)) {
      const days = data.period?.days ?? data.days;
      const currency = data.currency || data.products[0]?.currency || '';
      const lines = data.products.slice(0, 5).map((item, index) => `${index + 1}. ${item.name || `#${item.product_id ?? '—'}`} — الكمية: ${item.quantity_sold ?? '—'} — المبيعات: ${item.sales_total ?? '—'} ${item.currency || currency}`.trim()).join('\n');
      return `أفضل المنتجات مبيعًا${days ? ` خلال ${days} يومًا` : ''}:\n${lines || 'لا توجد مبيعات في الفترة المحددة.'}${data.source ? `\nالمصدر: ${data.source}.` : ''}`;
    }
    if (Array.isArray(data.products)) {
      const sample = data.products.slice(0, 5).map((item) => {
        const stock = item.stock ?? item.current_stock;
        return `#${item.id ?? '—'} ${item.name ?? 'منتج'}${item.price !== undefined ? ` — ${item.price}` : ''}${stock !== undefined ? ` — مخزون ${stock}` : ''}`;
      }).join('، ');
      return `وجدت ${data.total ?? data.products.length} منتجًا${sample ? `: ${sample}` : ''}.${data.source ? ` المصدر: ${data.source}.` : ''}`;
    }
    if (Array.isArray(data.orders)) {
      const sample = data.orders.slice(0, 5).map((item) => `#${item.id ?? '—'} ${item.status ?? ''}`.trim()).join('، ');
      return `وجدت ${data.total ?? data.orders.length} طلبًا${data.days ? ` خلال ${data.days} يوم` : ''}${sample ? `: ${sample}` : ''}.${data.source ? ` المصدر: ${data.source}.` : ''}`;
    }
    if (Array.isArray(data.daily)) {
      const totals = data.totals || {};
      return `ملخص ${data.days ?? ''} يوم: ${totals.orders ?? '—'} طلبًا، الإيراد ${totals.revenue ?? '—'} ${data.currency || ''}.${data.source ? ` المصدر: ${data.source}.` : ''}`.replace(/\s+/g, ' ');
    }
    if (Array.isArray(data.devices)) {
      const sample = data.devices.slice(0, 5).map((item) => `#${item.id ?? '—'} ${item.name ?? 'جهاز'} — ${item.connected ? 'متصل' : 'غير متصل'} (${item.presence ?? 'unknown'})`).join('، ');
      return `الأجهزة: ${data.total ?? data.devices.length}${sample ? ` — ${sample}` : ' — لا توجد أجهزة مسجلة'}.`;
    }
    if (Array.isArray(data.candidates)) {
      return `المرشحون: ${data.candidates.length}${data.source ? ` — المصدر: ${data.source}` : ''}. لم يُرسل شيء.`;
    }
    if (data.task) {
      const task = data.task;
      const label = task.name || task.title || task.serviceType || '';
      return `المهمة #${task.id ?? '—'} ${label} — الحالة: ${task.status ?? '—'}${task.lastError ? ` — آخر خطأ: ${task.lastError}` : ''}${Array.isArray(data.runs) ? ` — سجل التشغيل: ${data.runs.length}` : ''}.`;
    }
    if (Array.isArray(data.sample) && Number.isInteger(data.total)) {
      return `الجمهور: ${data.total} مطابقًا (مسجلون ${data.registered ?? '—'}، ضيوف ${data.guests ?? '—'}، مستبعدون ${data.excluded ?? '—'}). لم يُرسل شيء.`;
    }
    if (data.customer) {
      return `العميل #${data.customer.id ?? '—'} ${data.customer.name ?? ''}${data.customer.phone ? ` — ${data.customer.phone}` : ''}.`;
    }
    if (data.order) {
      return `الطلب #${data.order.id ?? '—'} — الحالة: ${data.order.status ?? '—'}.`;
    }
    if (data.product) {
      const product = data.product;
      return `المنتج #${product.id ?? '—'} ${product.name ?? ''}${product.price !== undefined ? ` — ${product.price}` : ''}${product.stock !== undefined ? ` — مخزون ${product.stock}` : ''}.`;
    }
    if (typeof data.report === 'string') return data.report;
    if (Number.isInteger(data.count) && !Array.isArray(data.items)) {
      return `تم تحديث ${data.count} سجلًا من مؤشرات العملاء.${data.source ? ` المصدر: ${data.source}.` : ''}`;
    }
    if (Array.isArray(data.items) && data.source === 'خدمة الجدولة') {
      const sample = data.items.slice(0, 5).map((task) => `#${task.id ?? '—'} ${task.name ?? ''} (${task.status ?? '—'})`).join('، ');
      return `المهام: ${data.total ?? data.items.length}${sample ? ` — ${sample}` : ' — لا توجد مهام'}.`;
    }
    if (Array.isArray(data.items) && data.source === 'مهام التسويق') {
      const sample = data.items.slice(0, 5).map((task) => `#${task.id ?? '—'} ${task.serviceType ?? 'حملة'} (${task.status ?? '—'})`).join('، ');
      return `الحملات: ${data.total ?? data.items.length}${sample ? ` — ${sample}` : ' — لا توجد حملات'}.`;
    }
    if (Array.isArray(data.items) && data.source === 'قوالب الرسائل') {
      const sample = data.items.slice(0, 5).map((item) => `#${item.id ?? '—'} ${item.name ?? item.templateKey ?? 'قالب'} (${item.channel ?? '—'})`).join('، ');
      return `القوالب: ${data.total ?? data.items.length}${sample ? ` — ${sample}` : ' — لا توجد قوالب'}.`;
    }
    if (Array.isArray(data.items) && (data.source === 'شرائح الجمهور' || data.source === 'مجموعات الجمهور')) {
      const sample = data.items.slice(0, 5).map((item) => `#${item.id ?? '—'} ${item.name ?? '—'}`).join('، ');
      return `${data.source}: ${data.total ?? data.items.length}${sample ? ` — ${sample}` : ''}.`;
    }
    if (Array.isArray(data.items)) {
      const sample = data.items.slice(0, 5).map((item) => `#${item.id ?? '—'} ${item.name ?? item.phone ?? 'عميل'}`).join('، ');
      return `وجدت ${data.total ?? data.items.length} نتيجة${sample ? `: ${sample}` : ''}.${data.source ? ` المصدر: ${data.source}.` : ''}`;
    }
    return data.summary || data.message || 'تم التنفيذ والتحقق من النتيجة.';
  }
  async function executeMcp(state, tool, args) {
    const definition = mcp?.tools?.find?.((item) => item.name === tool) || null;
    const title = definition?.title || tool;
    const fingerprint = JSON.stringify([tool, args]);
    if (state.lastMcp?.fingerprint === fingerprint && state.lastMcp.commandId && commandCenter?.get) {
      const existing = commandCenter.get(state.lastMcp.commandId);
      if (existing && !['cancelled', 'rejected'].includes(existing.status)) {
        const detail = formatMcpResult(existing.result?.data);
        const reply = `${state.lastMcp.prefix}\n${detail === 'تم التنفيذ دون بيانات إضافية.' ? replyFor(existing) : detail}`;
        return { ...existing, reply, mcp: { tool, deduped: true } };
      }
    }
    const prefix = `فهمت أنك تريد ${title}.\nاستخدمت أداة MCP ${tool} (قراءة فقط).`;
    let raw;
    try {
      raw = await mcp.callTool(tool, args, { employeeId: Number(state.owner) });
    } catch (error) {
      logs?.warn?.('mcp', 'تعذر استدعاء أداة MCP من المحادثة', { tool, error: error.message });
      return answer(state, `${prefix}\nتعذر الوصول إلى MCP: ${String(error.message || error).slice(0, 300)}. لم أنفذ أي إجراء.`, 'failed');
    }
    const body = parseToolBody(raw);
    if (!body) return answer(state, `${prefix}\nتعذر قراءة نتيجة الأداة. لم أعتمد أي نتيجة.`, 'failed');
    if (raw.isError || body.ok === false) {
      const message = body.message || body.error || 'فشل تنفيذ الأداة';
      const status = body.code === 'APPROVAL_REQUIRED' ? 'awaiting_approval' : 'failed';
      return answer(state, `${prefix}\nتعذر التنفيذ: ${String(message).slice(0, 400)}.`, status, {
        mcp: { tool, code: body.code || null, commandId: body.commandId || null }
      });
    }
    state.pending = null;
    state.slots = { ...state.slots, ...args };
    if (body.commandId && commandCenter?.get) {
      const command = commandCenter.get(body.commandId);
      if (command) {
        state.lastMcp = { fingerprint, commandId: command.id, prefix, tool };
        const detail = formatMcpResult(command.result?.data);
        const reply = `${prefix}\n${detail === 'تم التنفيذ دون بيانات إضافية.' ? replyFor(command) : detail}`;
        return { ...command, reply, mcp: { tool, capability: body.capability, commandId: command.id } };
      }
    }
    state.lastMcp = { fingerprint, commandId: null, prefix, tool };
    const reply = `${prefix}\n${formatMcpResult(body.result)}`;
    return answer(state, reply, 'completed_verified', {
      state: 'completed_verified',
      result: { message: reply, data: body.result ?? null, tool },
      mcp: { tool, capability: body.capability || null }
    });
  }
  async function continueMcp(state, text) {
    const pending = state.pending;
    const field = pending.missing?.[0];
    const args = { ...pending.arguments };
    if (field) {
      const numeric = normalizeDigits(String(text || '')).match(/-?\d+(?:\.\d+)?/);
      const definition = mcp?.tools?.find?.((item) => item.name === pending.tool);
      const rule = definition?.inputSchema?.properties?.[field];
      if (rule && (rule.type === 'integer' || rule.type === 'number') && numeric) args[field] = Number(numeric[0]);
      else args[field] = String(text).trim();
    }
    const validated = mcpSelector.validate(pending.tool, args);
    if (validated.status === 'unknown_tool') {
      state.pending = null;
      return answer(state, 'الأداة المطلوبة لم تعد مسجلة. لم أنفذ أي إجراء. أعد صياغة الطلب.');
    }
    if (validated.status !== 'ready') {
      state.pending = { kind: 'mcp_action', tool: pending.tool, arguments: validated.arguments || args, missing: validated.missing || [field] };
      return answer(state, validated.question || 'ما القيمة المطلوبة؟');
    }
    state.pending = null;
    return executeMcp(state, validated.tool, validated.arguments);
  }
  function looksLikeToolRequest(text) {
    const n = normalizeText(digits(text));
    if (/(?:منتج|طلب|مبيعات|مبيع|ايراد|ارباح|دخل|عميل|مخزون|سعر|كتالوج|احصائ|تقرير|ملخص|اداء|حمل|جمهور|جماه|قوالب|مناسب|تذكير|مهم|مهام|جهاز|اجهز|تسويق)/.test(n)) return true;
    return /(?:ابحث|بحث|اعرض|عرض|كم|عدد|من هو|ما هو|اي|بعنا|بعت|حققنا)/.test(n)
      && /(?:متجر|المنصه|اليوم|الاسبوع|الشهر)/.test(n);
  }
  async function tryMcp(state, text) {
    if (!mcpSelector || !mcpReady() || !looksLikeToolRequest(text)) return null;
    let selection;
    try {
      selection = await mcpSelector.select(text);
    } catch (error) {
      logs?.warn?.('mcp', 'فشل محدد أدوات MCP', { error: error.message });
      return null;
    }
    if (selection.status === 'ready') return executeMcp(state, selection.tool, selection.arguments);
    if (selection.status === 'needs_clarification') {
      state.pending = { kind: 'mcp_action', tool: selection.tool, arguments: selection.arguments, missing: selection.missing };
      return answer(state, selection.question);
    }
    if (selection.status === 'unknown_tool') {
      logs?.warn?.('mcp', 'رفض أداة غير مسجلة من المحادثة', { tool: selection.tool });
      state.pending = null;
      return answer(state, 'اقترح النموذج أداة غير مسجلة، فرفضتها ولم أنفذ أي إجراء. أعد صياغة الطلب أو حدد ما تريد مراجعته.');
    }
    return null;
  }
  function phone(text) { return digits(text).match(/\+?\d{6,15}(?!\d)/)?.[0] || null; }
  function body(text) {
    const quoted = String(text).match(/["“”']([^"“”']+)["“”']/);
    if (quoted) return quoted[1].trim();
    return String(text).match(/(?:نص الرسالة|النص|محتوى|يقول|نص)\s*[:：]?\s*(.+)$/)?.[1]?.trim() || null;
  }
  function messageChannel(text) {
    const n = normalizeText(text);
    if (/(?:sms|رساله نصيه|رسالة نصية|نصيه|نصية)/.test(n)) return 'sms';
    if (/(?:واتساب|whatsapp)/.test(n)) return 'whatsapp';
    return null;
  }
  function orderStatus(text) {
    const n = normalizeText(text);
    return /مكتمل|completed/.test(n) ? 'completed' : /معالجه|processing/.test(n) ? 'processing'
      : /ملغي|ملغى|الغاء|canceled|cancelled/.test(n) ? 'canceled' : /مرتجع|returned/.test(n) ? 'returned'
        : /فشل|failed/.test(n) ? 'failed' : /معلق|pending/.test(n) ? 'pending' : null;
  }
  function messageConversation(text) {
    const match = normalizeText(text).match(/(?:محادثه|محادثة|conversation)\s*(?:رقم|#)?\s*(\d+)/);
    return match ? Number(match[1]) : null;
  }
  function productId(n) {
    const found = n.match(/(?:منتج|المنتج|product)\s*(?:رقم|#|id)?\s*(\d{1,9})(?!\d)/);
    return found ? Number(found[1]) : null;
  }
  function scheduled(text) {
    const header = normalizeText(String(text).split(/(?:النص|نص الرسالة|محتوى|يقول)\s*[:：]?/)[0].replace(/["“”'][^"“”']*["“”']/g, ''));
    return /(?:انشئ|انشي|اضف|اعمل|سجل|راقب|ذكرني).*(?:مهمه|تذكير)|(?:كل يوم|كل اسبوع|كل شهر|كل ساعه|يوميا|اسبوعيا)/.test(header);
  }
  function missing(a) {
    if (a.deviceOptions?.length && !a.deviceId) return 'deviceId';
    if (a.capability === 'store.products.update') {
      if (!a.params.id) return 'id';
      if (!['unitPrice', 'currentStock', 'name', 'status'].some((key) => a.params[key] !== undefined)) return a.field || 'value';
    }
    if (a.capability === 'device.open_app' && !a.params.app && !a.params.package) return 'app';
    if (a.requiresPeriod && !a.params.days) return 'days';
    const spec = registered(a.capability);
    return Object.entries(spec?.inputs || {}).find(([key, rule]) => rule.required && (a.params[key] === undefined || a.params[key] === null || a.params[key] === ''))?.[0] || null;
  }
  function question(a, field) {
    if (field === 'deviceId') return `أي جهاز تريد استخدامه: ${a.deviceOptions.map((item) => `#${item.id} ${item.name}`).join('، ')}؟`;
    if (field === 'days') return 'أي فترة تريد تحليلها: اليوم أم الأسبوع أم عدد أيام محدد؟';
    if (field === 'to' || field === 'phone') return a.capability === 'store.orders.get' ? 'ما رقم الهاتف المسجل في الطلب للتحقق من الهوية؟' : 'ما رقم الهاتف الذي أرسل إليه رسالة SMS؟';
    if (field === 'text') return 'ما نص الرسالة الذي تريد إرساله؟';
    if (field === 'id') return /customers/.test(a.capability) ? 'ما رقم العميل المطلوب؟' : 'ما رقم المنتج أو اسمه؟';
    if (field === 'orderId') return 'ما رقم الطلب المطلوب؟';
    if (field === 'unitPrice') return 'ما السعر الجديد للمنتج؟';
    if (field === 'currentStock') return 'ما كمية المخزون الجديدة؟';
    if (field === 'value') return 'ما الحقل والقيمة الجديدة للمنتج؟';
    if (field === 'query') return /customers/.test(a.capability) ? 'ما اسم العميل أو رقم هاتفه للبحث؟' : 'ما اسم المنتج أو نوعه للبحث؟';
    if (field === 'app') return 'أي تطبيق أفتح: واتساب أم الإعدادات أم الكاميرا أم كروم؟';
    if (field === 'path') return 'ما مسار المشروع داخل Termux؟ مثال: ~/alalamia-ai-commerce-desktop';
    if (field === 'conversationId') return 'ما رقم محادثة واتساب المطلوب إرسال الرسالة إليها؟';
    if (field === 'status') return 'ما حالة الطلب الجديدة: معلق أم قيد المعالجة أم مكتمل أم ملغي؟';
    return 'ما التفاصيل الناقصة للطلب؟';
  }

  function sshCommandFrom(raw) {
    const quoted = raw.match(/["“”'`]([^"“”'`]{1,500})["“”'`]/);
    if (quoted) return quoted[1].trim();
    const labeled = raw.match(/(?:الأمر|الامر|command)\s*[:：]\s*([\w\s./-]{1,200})/i);
    if (labeled) return labeled[1].trim();
    const inline = raw.match(/(?:نفذ|شغل|run|exec(?:ute)?)\s+(?:الأمر\s+)?([\w][\w\s./-]{0,120})/i);
    const candidate = inline ? inline[1].replace(/\s+(?:على|عبر|في|داخل)\s+.*$/i, '').trim() : '';
    if (candidate) return candidate;
    return ['uptime', 'df -h', 'free -m', 'uname -a', 'whoami'].find((cmd) => raw.toLowerCase().includes(cmd)) || null;
  }

  async function interpret(text, { model = true } = {}) {
    const raw = digits(text).trim();
    const n = normalizeText(raw);
    const period = extractPeriod(raw);
    const device = n.match(/(?:الجهاز|الهاتف|device)\s*(?:رقم|#)?\s*(\d{1,9})(?!\d)/);
    const deviceId = device ? Number(device[1]) : undefined;
    const id = productId(n);
    const wantsSsh = /(?:ssh|vps)/.test(n) || (/(?:خادم|سيرفر|server)/.test(n) && /(?:انتاج|production|بعيد|remote|اتصال|connect)/.test(n));
    if (wantsSsh) {
      const connections = (sshConnections?.list?.() || []).filter((item) => item.enabled);
      if (!connections.length) {
        const environment = environments?.get?.('ssh');
        return { unavailable: true, question: `${environment?.reason || 'لا توجد اتصالات SSH محفوظة.'} أضف اتصالًا من «إدارة اتصالات SSH» ثم اختبره واعتمد بصمة مفتاح المضيف.` };
      }
      const named = connections.filter((item) => n.includes(normalizeText(item.name)) || n.includes(normalizeText(item.host)));
      const chosen = named[0] || (connections.length === 1 ? connections[0] : null);
      const wantsExec = /(?:نفذ|تشغيل|شغل|run|exec(?:ute)?)/.test(n);
      if (wantsExec) {
        if (!chosen) return { question: `أي خادم SSH تقصد؟ الاتصالات المتاحة: ${connections.map((item) => `${item.name} (${item.host})`).join('، ')}` };
        const command = sshCommandFrom(raw);
        if (!command) return { question: 'ما الأمر الذي تريد تنفيذه على خادم SSH؟ سيُعرض في خطة للموافقة قبل التنفيذ.' };
        return action('ssh.exec', { connectionId: chosen.id, command }, raw, { contextual: true });
      }
      if (/(?:افحص|اتصل|فحص|connect|check|حاله|حالة|status|ادخل|login)/.test(n)) {
        if (!chosen) return { question: `أي خادم SSH تقصد؟ الاتصالات المتاحة: ${connections.map((item) => `${item.name} (${item.host})`).join('، ')}` };
        return action('ssh.diagnose', { connectionId: chosen.id }, raw, { contextual: true });
      }
    }
    if (/(?:windows|ويندوز|cmd|powershell)/.test(n) && /(?:افحص|نفذ|شغل|فحص|run|exec|فتح)/.test(n)) {
      const environment = environments?.get?.('windows');
      return { unavailable: true, question: `${environment?.reason || 'Windows CMD غير متاح في هذا الإصدار.'}` };
    }
    if (/(?:termux|ترمكس|تيرمكس|ترموكس)/i.test(n) && /(?:مشروع|project|ملفات|files|scan)/.test(n) && !/(?:حاله|حالة|status)/.test(n)) {
      const explicit = raw.match(/(?:المسار|path)\s*[:：]?\s*([\w./~-]{2,200})/);
      return action('worker.termux.project.scan', explicit ? { path: explicit[1] } : {}, raw, { deviceId, contextual: true });
    }
    if (/(?:termux|ترمكس|تيرمكس|ترموكس)/i.test(n) && /حاله|افحص|اعرض|status/.test(n)) return action('worker.termux.status', {}, raw, { deviceId, contextual: true });
    if (/(?:متى|موعد|تاريخ|اعرض|عرض|وريني|شوف).*(?:عيد|رمضان|حج|عرفه|عرفة|مولد|عاشوراء|مناسبه|مناسبة)|(?:المناسبات|مناسبات).*(?:قادمه|قادمة|مؤكده|مؤكدة)/.test(n)) {
      const country = /السعودية|سعودي|saudi/.test(n) ? 'SA' : /اليمن|يمني|yemen/.test(n) ? 'YE' : /الامارات|الإمارات|امارات|uae/.test(n) ? 'AE' : null;
      const type = /وطني|وطنية|استقلال|تأسيس|national/.test(n) ? 'national' : /تجاري|تجارية|black friday|cyber monday/.test(n) ? 'commercial' : /ديني|دينية|رمضان|عيد|حج|عرفه|عرفة|مولد|عاشوراء|religious/.test(n) ? 'religious' : null;
      const dateQuestion = /(?:متى|موعد|تاريخ)/.test(n);
      return action('marketing.events.upcoming', { ...(country ? { country } : {}), ...(type ? { type } : {}), ...(dateQuestion || /مؤكد|مؤكدة|confirmed/.test(n) ? { confirmedOnly: true } : {}) }, raw);
    }
    const reminderType = /سلة|سلال|cart/.test(n) ? 'abandoned_cart' : /عودة المخزون|عاد.*المخزون|back.*stock/.test(n) ? 'back_in_stock' : /اعادة شراء|إعادة شراء|repurchase/.test(n) ? 'product_repurchase' : null;
    if (reminderType && /(?:انشئ|أنشئ|اضف|أضف|اعمل|جهز|ذكرني)/.test(n)) {
      const product = n.match(/(?:منتج|product)\s*(?:رقم|#|id)?\s*(\d{1,9})/);
      const days = n.match(/(?:بعد|خلال)\s*(\d{1,4})\s*(?:يوم|يومًا|days?)/);
      const hours = n.match(/(?:بعد|خلال)\s*(\d{1,4})\s*(?:ساعه|ساعة|hours?)/);
      return action('marketing.reminder.create', {
        name: `تذكير ${reminderType === 'abandoned_cart' ? 'سلة متروكة' : reminderType === 'back_in_stock' ? 'عودة مخزون' : 'إعادة شراء'}${product ? ` #${product[1]}` : ''}`,
        type: reminderType,
        channel: messageChannel(raw) || 'sms',
        ...(product ? { productId: Number(product[1]) } : {}),
        ...(days ? { daysSincePurchase: Number(days[1]) } : {}),
        ...(hours ? { minHours: Number(hours[1]) } : {}),
        ...(body(text) ? { body: body(text) } : {})
      }, raw);
    }
    if (scheduled(text)) return { question: 'المهام المجدولة تستخدم محرك المهام الحالي. هل تريد مراجعة البيانات الآن دون جدولة؟' };
    if (/(?:ارسل|ابعث|ابعت|send).*(?:رساله|رسالة|رسائل).*(?:العميل|عميل)/.test(n)) return { messageRequest: true, text: raw };
    if (/(?:ارسل|ابعث|ابعت|send).*(?:sms|رساله نصيه)/.test(n)) {
      return action('device.send_sms', { ...(phone(raw) ? { to: phone(raw) } : {}), ...(body(text) ? { text: body(text) } : {}) }, raw, { deviceId, contextual: digits(text) !== String(text) });
    }
    if (/(?:ارسل|ابعث|ابعت|send).*(?:واتساب|whatsapp)/.test(n)) {
      const conversation = n.match(/(?:محادثه|conversation)\s*(?:رقم|#)?\s*(\d+)/);
      return action('messaging.send_whatsapp', { ...(conversation ? { conversationId: Number(conversation[1]) } : {}), ...(body(text) ? { text: body(text) } : {}) }, raw);
    }
    if (/(حمله|حملات|campaign|اعلان)/.test(n)) {
      const campaignBody = body(text);
      if (campaignBody) return action('marketing.campaign.prepare', {
        serviceType: /مناسب/.test(n) ? 'occasion' : 'campaign',
        audienceMode: /سلال/.test(n) ? 'cart_abandoners' : /غير نشط/.test(n) ? 'inactive' : /متكرر/.test(n) ? 'repeat' : /منتج/.test(n) ? 'product_buyers' : 'all',
        channel: messageChannel(raw) || 'sms',
        ...(productId(n) ? { productId: productId(n) } : {}),
        ...(/منتج/.test(n) ? {} : {}),
        ...(body(text) ? { body: body(text) } : {})
      }, raw);
      return { unavailable: true, question: 'تنفيذ الحملات غير مربوط بمنفّذ حاليًا. هل تريد تحليل المبيعات بدلًا منه؟' };
    }
    if (/(?:افتح|شغل|open|launch).*(?:تطبيق|واتساب|whatsapp|اعدادات|settings|كاميرا|camera|كروم|chrome|متصفح)/.test(n)) {
      const app = /واتساب بزنس|whatsapp business/.test(n) ? 'whatsapp_business' : /واتساب|whatsapp/.test(n) ? 'whatsapp'
        : /اعدادات|settings/.test(n) ? 'settings' : /كاميرا|camera/.test(n) ? 'camera' : /كروم|chrome|متصفح/.test(n) ? 'chrome' : null;
      return action('device.open_app', app ? { app } : {}, raw, { deviceId });
    }
    if (/(?:اجهزه|اجهزة|devices).*(?:متصل|متصله|متصلة|حاله|حالة|status)|(?:افحص|اعرض|عرض).*(?:الاجهزه|الأجهزة)/.test(n)) return action('device.status.all', {}, raw);
    if (/(?:حاله|وضع|بطاريه|status|battery).*(?:الهاتف|الجهاز|هاتف|phone|android)|(?:الهاتف|الجهاز|phone).*(?:حاله|متصل|بطاريه|status|battery)/.test(n)) return action('device.status', {}, raw, { deviceId });
    const customer = n.match(/(?:العميل|عميل)\s*(?:رقم|#)?\s*(\d{1,9})(?!\d)/);
    if (/(?:عدل|حدث|غير).*(?:بيانات|ملاحظات|هاتف|اسم).*(?:العميل|عميل)/.test(n)) {
      const params = customer ? { id: Number(customer[1]) } : {};
      const name = String(text).match(/(?:الاسم|اسم)\s*[:：]\s*["“”']?([^"“”']+)["“”']?/);
      const notes = String(text).match(/(?:ملاحظات|ملاحظه|ملاحظة)\s*[:：]\s*["“”']?([^"“”']+)["“”']?/);
      if (name) params.name = name[1].trim();
      if (notes) params.notes = notes[1].trim();
      if (phone(raw)) params.phone = phone(raw);
      return action('crm.customers.update', params, raw);
    }
    if (/(?:تفاصيل|معلومات).*(?:العميل|عميل)/.test(n)) return action('crm.customers.get', customer ? { id: Number(customer[1]) } : {}, raw);
    if (/(?:اشعار|إشعار|تنبيه|اعلام).*(?:عميل|عملاء|vip|متكرر|غير نشط|سلال|منتج)/.test(n)) {
      const segment = /vip|في اي بي|كبار العملاء/.test(n) ? 'vip' : /متكرر/.test(n) ? 'repeat' : /غير نشط/.test(n) ? 'inactive' : /سلال/.test(n) ? 'cart_abandoners' : /منتج/.test(n) ? 'product_buyers' : 'all';
      const productMatch = n.match(/(?:منتج|product)\s*(?:رقم|#)?\s*(\d+)/);
      const titleMatch = String(text).match(/(?:بعنوان|عنوان)\s*[:：]?\s*["“]?(.+?)["”]?(?:\s+(?:ونص|النص|محتوى)|$)/i);
      const bodyMatch = String(text).match(/(?:ونص|النص|محتوى)\s*[:：]?\s*["“]?(.+?)["”]?$/i);
      return action('notifications.fcm.preview', { title: titleMatch?.[1]?.trim(), body: bodyMatch?.[1]?.trim(), segment, ...(productMatch ? { productId: Number(productMatch[1]) } : {}) }, raw);
    }
    if (/(?:اعرض|عرض|وريني|شوف).*(?:غير نشط|غير النشط|غير نشطين)/.test(n)) return action('crm.customers.segment_preview', { segment: 'inactive' }, raw);
    if (/(?:اعرض|عرض|وريني|شوف).*(?:متكرر|المتكررين|متكررين)/.test(n)) return action('crm.customers.segment_preview', { segment: 'repeat' }, raw);
    if (/(?:اعرض|عرض|وريني|شوف).*(?:سلال? متروك|السلال المتروكة|سلات متروكة)/.test(n)) return action('crm.customers.segment_preview', { segment: 'cart_abandoners' }, raw);
    if (/(?:اعرض|عرض|وريني|شوف).*(?:مرة واحدة|مره واحده)/.test(n)) return action('crm.customers.segment_preview', { segment: 'one_time' }, raw);
    if (/(?:اعرض|عرض|وريني|شوف).*(?:vip|في اي بي|كبار العملاء)/.test(n)) return action('crm.customers.segment_preview', { segment: 'vip' }, raw);
    const segmentProduct = n.match(/(?:مشتري|مشترو|اشتروا|اشترى).*(?:منتج|product)\s*(?:رقم|#)?\s*(\d+)/);
    if (segmentProduct) return action('marketing.audience.preview', { mode: 'product_buyers', productId: Number(segmentProduct[1]) }, raw);
    if (/(?:ابحث|دور|بحث|اعرض|جد|find|search).*(?:عميل|عملاء|customer)/.test(n) && !/رد|مجاب/.test(n)) {
      const query = raw.replace(/ابحث|دور|بحث|اعرض|جد|عن|عميل|عملاء|customer|find|search/gi, ' ').replace(/\s+/g, ' ').trim();
      return action('crm.customers.search', query ? { query } : {}, raw);
    }
    if (/(?:عدل|حدث|غير|خلي|بدل).*(?:منتج|سعر|مخزون)/.test(n)) {
      const field = /سعر/.test(n) ? 'unitPrice' : /مخزون|كميه/.test(n) ? 'currentStock' : null;
      const value = n.match(/(?:الي|الى|بـ?|=|خليه|خليها)\s*(\d+(?:\.\d+)?)(?!\d)/)
        || n.match(/(?:سعر|مخزون|الكميه)\s*(?:الجديد)?\s*[:=]\s*(\d+(?:\.\d+)?)/);
      const params = id ? { id } : {};
      if (value && field) params[field] = Number(value[1]);
      const named = String(text).match(/(?:اسم|الاسم)\s*[:=]\s*["“”']?([^"“”']+)["“”']?/);
      if (named) params.name = named[1].trim();
      if (/غير نشط|اخف|اوقف/.test(n)) params.status = 'inactive';
      if (/فعل|نشط/.test(n) && !/غير نشط/.test(n)) params.status = 'active';
      const productName = !id ? raw.match(/(?:المنتج|منتج|سعر)\s+(.+?)(?:\s+(?:إلى|الى|الي|بـ?|الجديد)\s*\d|$)/)?.[1]?.trim() : null;
      return action('store.products.update', params, raw, { field, productName: productName && !/^(?:\d|المنتج$|منتج$)/.test(productName) ? productName : null });
    }
    if (/(?:ارشف|احذف|اخف|اوقف).*(?:المنتج|منتج)/.test(n)) return action('store.products.archive', id ? { id } : {}, raw);
    if (/(?:غير|حدث|عدل).*(?:حاله|وضع).*(?:طلب)/.test(n)) {
      const order = n.match(/(?:الطلب|طلب)\s*(?:رقم|#)?\s*(\d+)/);
      const status = orderStatus(raw);
      return action('store.orders.update_status', { ...(order ? { orderId: Number(order[1]) } : {}), ...(status ? { status } : {}) }, raw);
    }
    if (/(?:حاله|تتبع|تفاصيل).*(?:الطلب|طلب)|(?:الطلب|طلب)\s+(?:رقم|#)/.test(n)) {
      const order = n.match(/(?:الطلب|طلب)\s*(?:رقم|#)?\s*(\d+)/);
      return action('store.orders.get', { ...(order ? { orderId: Number(order[1]) } : {}), ...(phone(raw) ? { phone: phone(raw) } : {}) }, raw);
    }
    if (/(?:ابحث|دور|فتش).*(?:منتج|منتجات)/.test(n)) {
      const query = raw.replace(/(?:ابحث|دور|فتش|عن|لي|منتجات|المنتج|منتج|في المتجر)/g, ' ').replace(/\s+/g, ' ').trim();
      return action('store.products.search', query ? { query, limit: 10 } : {}, raw);
    }
    if (/(?:تفاصيل|معلومات|اعرض|وريني|شوف).*(?:المنتج|منتج)|(?:المنتج|منتج)\s+(?:رقم|#)/.test(n) && !/افضل|اكثر|منخفض|نفاد|اوشك|مخزون.*قليل/.test(n)) return action('store.products.get', id ? { id } : {}, raw);
    if (/مخزون.*(?:منخفض|قليل)|(?:اوشك|نفاد|نفد|منخفض).*مخزون|اوشكت.*النفاد/.test(n)) {
      const threshold = n.match(/(?:اقل من|حد|threshold)\s*(\d+)/);
      return action(/تقرير/.test(n) ? 'composite.low_stock_report' : 'store.products.low_stock', { threshold: threshold ? Number(threshold[1]) : 5 }, raw);
    }
    if (/طلبات|طلبا|طلبية|اوردرات/.test(n)) return action('store.orders.today', { days: period?.days || 1 }, raw);
    if (/مبيعات|ايراد|ارباح/.test(n) && !/افضل|اكثر|منتجات/.test(n)) {
      return action('store.sales.summary', period ? { days: period.days } : {}, raw, { requiresPeriod: true });
    }
    let understood = commandCenter.classify(raw);
    if (model && ['unsupported', 'needs_clarification'].includes(understood.type) && commandCenter.understand) {
      const understoodByModel = await commandCenter.understand(raw);
      if (understoodByModel.intent && !['unsupported', 'needs_clarification'].includes(understoodByModel.intent)) understood = { ...understood, ...understoodByModel, type: understoodByModel.intent };
    }
    if (COMMAND_ACTIONS.has(understood.type)) return action(`command:${understood.type}`, {}, raw, { title: understood.label });
    return { question: 'ما الذي تريد مراجعته تحديدًا: المبيعات أم المخزون أم خدمة العملاء؟' };
  }

  function validate(state, a) {
    if (a.capability?.startsWith('command:')) {
      if (!COMMAND_ACTIONS.has(a.capability.slice(8))) throw badRequest('الإجراء غير منفّذ');
      return a;
    }
    if (!registered(a.capability)) throw badRequest('هذه القدرة غير مسجلة أو غير متاحة حاليًا');
    const mismatch = environmentMismatch(state, a);
    if (mismatch) throw badRequest(mismatch);
    if (missing(a)) return a;
    const envDevice = a.deviceId ? null : environmentDevice(state);
    let planned;
    try { planned = capabilities.plan(a.capability, a.params, a.deviceId || envDevice?.id); }
    catch (error) {
      if (error.devices?.length && !a.deviceId) return { ...a, deviceOptions: error.devices };
      throw error;
    }
    return { ...a, params: planned.params, deviceId: planned.deviceId || undefined, title: planned.summary, environment: environmentForCapability(a) };
  }
  async function resolveProduct(state, a) {
    if (a.params.id || !a.productName || !registered('store.products.search')) return a;
    const read = await commandCenter.submitCapability({ capability: 'store.products.search', params: { query: a.productName, limit: 10 }, employeeId: Number(state.owner) });
    if (read.state !== 'completed_verified') return { ...a, lookupError: replyFor(read) };
    const products = (read.result?.data?.products || []).slice(0, 10);
    if (products.length === 1 && Number(products[0].id)) return { ...a, params: { ...a.params, id: Number(products[0].id) }, productName: null, contextual: true };
    return { ...a, options: products.map((item) => ({ id: item.id, name: item.name })), productName: null };
  }
  function ask(state, a, rest = null, draft = false) {
    const field = missing(a);
    state.pending = { kind: 'action', action: a, field, rest, draft };
    state.goal = state.goal || a.text;
    const options = a.options?.length ? `وجدت: ${a.options.map((item) => `#${item.id} ${item.name}`).join('، ')}. ` : '';
    const q = a.lookupError ? `${a.lookupError}\nما رقم المنتج المطلوب؟` : `${options}${question(a, field)}`;
    return answer(state, q);
  }
  async function collect(state, text) {
    const pending = state.pending;
    const a = clone(pending.action);
    const n = normalizeText(text);
    const numeric = n.match(/\d+(?:\.\d+)?/);
    const parsed = await interpret(text);
    // Corrections replace only explicitly supplied fields, not old values from an appended sentence.
    if (parsed.capability === a.capability) Object.assign(a.params, parsed.params);
    const field = pending.field;
    if (field === 'deviceId') {
      const selection = n.match(/^(?:(?:الجهاز|الهاتف|جهاز|هاتف|device)\s*(?:رقم|#)?\s*|#)?(\d+)[.!؟?]*$/);
      const selected = selection && a.deviceOptions.find((item) => item.id === Number(selection[1]));
      if (selected) { a.deviceId = selected.id; a.contextual = true; }
      return a;
    }
    if (analyzeMessage(text).isCorrection) {
      const correctedId = productId(n);
      if (correctedId && a.capability.startsWith('store.products.')) {
        a.params.id = correctedId; a.contextual = true;
        if (field !== 'id') return resolveProduct(state, a);
      }
      if (a.capability === 'device.send_sms' && phone(text)) {
        a.params.to = phone(text); a.contextual = true;
        if (field === 'text' && !body(text)) return a;
      }
    }
    if (field === 'days') {
      const period = extractPeriod(text);
      if (period) a.params.days = period.days;
      else if (/^\d{1,2}$/.test(n) && Number(n) >= 1 && Number(n) <= 90) a.params.days = Number(n);
    } else if (field === 'to' || field === 'phone') {
      if (phone(text)) a.params[field] = phone(text);
    } else if (field === 'id' || field === 'orderId' || field === 'conversationId') {
      if (numeric && Number.isInteger(Number(numeric[0])) && Number(numeric[0]) > 0) a.params[field] = Number(numeric[0]);
      else if (field === 'id' && /products/.test(a.capability)) a.productName = String(text).replace(/^(?:لا[،, ]+)?(?:اقصد|أقصد|قصدي)\s*/, '').trim();
    } else if (field === 'text') a.params.text = body(text) || String(text).replace(/^(?:لا[،, ]+)?(?:اقصد|أقصد|قصدي)\s*/, '').trim();
    else if (['unitPrice', 'currentStock'].includes(field) && numeric) a.params[field] = Number(numeric[0]);
    else if (field === 'status' && a.capability === 'store.orders.update_status') {
      const status = orderStatus(text);
      if (status) a.params.status = status;
    }
    else if (field === 'query') a.params.query = String(text).trim();
    else if (field === 'value') {
      const valueField = /سعر/.test(n) ? 'unitPrice' : /مخزون|كميه/.test(n) ? 'currentStock' : null;
      if (valueField && numeric) a.params[valueField] = Number(numeric[0]);
    } else if (field === 'path') {
      a.params.path = String(text).trim().replace(/^["'`]|["'`]$/g, '');
    } else if (field === 'app') {
      a.params.app = /واتساب|whatsapp/.test(n) ? 'whatsapp' : /اعدادات|settings/.test(n) ? 'settings' : /كاميرا|camera/.test(n) ? 'camera' : /كروم|chrome/.test(n) ? 'chrome' : undefined;
    }
    a.contextual = true;
    return resolveProduct(state, a);
  }
  function task(a) {
    return { id: crypto.randomUUID(), title: a.title || registered(a.capability)?.name || a.text, text: a.text,
      capability: a.capability, params: a.params, status: 'planned', dependsOn: [],
      expectedResult: a.capability.startsWith('command:') ? 'نتيجة فعلية من خدمة مركز الأوامر مع مصدرها.' : registered(a.capability)?.description,
      commandId: null, ...(a.deviceId ? { deviceId: a.deviceId } : {}) };
  }
  function reindex(plan) {
    plan.tasks.forEach((item, index) => { item.order = index + 1; item.dependsOn = index ? [plan.tasks[index - 1].id] : []; });
  }
  function planReply(plan) {
    const lines = plan.tasks.map((item) => `${item.order}. ${item.title} — ${item.status}${item.dependsOn.length ? ` (بعد المهمة ${item.order - 1})` : ''}\n   الطلب: ${item.text}\n   المتوقع: ${item.expectedResult}`).join('\n');
    return `الخطة (مراجعة ${plan.revision}):\n${lines}\nيمكنك حذف مهمة أو إضافتها أو استبدالها. قل «نفذ الخطة» لبدء التنفيذ؛ العمليات الحساسة تنتظر موافقة لوحة الإدارة.`;
  }
  function cancelUnexecuted(state, item) {
    if (!item.commandId) return;
    const current = ownedCommand(state, item.commandId);
    if (['planned', 'needs_clarification', 'awaiting_approval'].includes(current.status)) commandCenter.cancel(current.id, Number(state.owner));
    else if (['queued', 'delivered', 'running', 'approved'].includes(current.status)) throw badRequest('بدأ تنفيذ أمر؛ انتظر نتيجته قبل تغيير الخطة');
  }
  function refresh(state) {
    capabilities.expireStale?.();
    if (state.lastAction?.commandId) {
      const current = ownedCommand(state, state.lastAction.commandId);
      state.lastAction.status = current.status;
      state.lastAction.state = current.state;
      state.lastAction.result = compactResult(current.result);
    }
    if (!state.plan) return;
    for (const item of state.plan.tasks) {
      if (!item.commandId) continue;
      const current = ownedCommand(state, item.commandId);
      item.status = current.state === 'completed_verified' ? 'completed_verified' : current.status;
      item.result = compactResult(current.result);
    }
    if (state.plan.cancelled) { state.plan.status = 'cancelled'; return; }
    state.plan.status = state.plan.tasks.length && state.plan.tasks.every((item) => item.status === 'completed_verified') ? 'completed_verified'
      : state.plan.tasks.some((item) => ['failed', 'rejected', 'cancelled', 'uncertain'].includes(item.status)) ? 'failed'
        : state.plan.tasks.some((item) => item.status === 'awaiting_approval') ? 'awaiting_approval'
          : state.plan.tasks.some((item) => ['queued', 'delivered', 'running', 'approved', 'submitting'].includes(item.status)) ? 'running' : 'draft';
  }
  function checkPlan(state, planId) {
    if (!state.plan || (planId && state.plan.id !== String(planId))) throw notFound('الخطة غير موجودة في هذه الجلسة');
    refresh(state);
    return state.plan;
  }
  async function draft(state, texts, previous = []) {
    const actions = [...previous];
    for (let index = 0; index < texts.length; index += 1) {
      let a = await interpret(texts[index]);
      if (!a.capability) return answer(state, a.question);
      try { a = validate(state, await resolveProduct(state, a)); }
      catch (error) { return answer(state, `${error.message}. هل تريد إجراءً آخر من القدرات المتاحة؟`); }
      if (missing(a)) return ask(state, a, { texts: texts.slice(index + 1), actions }, true);
      actions.push(a);
    }
    if (state.plan) {
      for (const item of state.plan.tasks) cancelUnexecuted(state, item);
    }
    state.plan = { id: crypto.randomUUID(), revision: 1, status: 'draft', goal: state.goal || texts.join(' ثم '), tasks: actions.map(task), createdAt: stamp(), executionRequested: false };
    reindex(state.plan);
    state.pending = null;
    return answer(state, planReply(state.plan), 'planned');
  }
  async function runAction(state, a, execute, direct = false) {
    const fingerprint = JSON.stringify([a.capability, a.params, a.deviceId || null, execute]);
    const mismatch = environmentMismatch(state, a);
    if (mismatch) return answer(state, mismatch);
    const descriptor = registered(a.capability);
    const intent = a.capability.startsWith('command:') ? commandCenter.classify(a.text) : null;
    const readOnly = descriptor ? descriptor.scope === 'desktop' && !descriptor.approval : intent && !intent.mutating && !intent.approval;
    if (state.lastAction?.fingerprint === fingerprint && state.lastAction.commandId) {
      const existing = ownedCommand(state, state.lastAction.commandId);
      if (!['cancelled', 'rejected'].includes(existing.status) && !(readOnly && ['completed', 'failed'].includes(existing.status))) return { ...existing, reply: replyFor(existing), dialogue: dialogue(state) };
    }
    let result;
    try {
      // Approval must cover the exact parameters already validated by the dialogue.
      if (registered(a.capability)?.approval) direct = false;
      // Legacy submit checks scheduling before SMS, including its body. Keep message content out of that path.
      if (['device.send_sms', 'messaging.send_whatsapp'].includes(a.capability) && /كل يوم|كل اسبوع|كل شهر|كل ساعه|يوميا|اسبوعيا|(?:انشئ|اضف|اعمل).*مهمه/.test(normalizeText(a.text))) direct = false;
      // Keep existing submit return shape and its guard for complete, direct commands.
      result = direct || a.capability.startsWith('command:')
        ? await commandCenter.submit({ text: a.text, employeeId: Number(state.owner), execute, freshRead: !!readOnly })
        : await (executionRouter ? executionRouter.submit({ capability: a.capability, params: a.params, deviceId: a.deviceId, employeeId: Number(state.owner), execute }) : commandCenter.submitCapability({ capability: a.capability, params: a.params, deviceId: a.deviceId, employeeId: Number(state.owner), execute }));
    } catch (error) { return answer(state, `تعذر تنفيذ الطلب: ${error.message}`, 'failed'); }
    state.pending = null;
    state.lastAction = { fingerprint, commandId: result.id, action: a, status: result.status, state: result.state, result: compactResult(result.result) };
    state.slots = { ...state.slots, ...a.params };
    return { ...result, reply: replyFor(result), dialogue: dialogue(state) };
  }
  async function executeInternal(state, planId) {
    const plan = checkPlan(state, planId);
    if (plan.cancelled) throw badRequest('الخطة ملغاة؛ راجع مسودة جديدة قبل التنفيذ');
    if (!plan.tasks.length) return answer(state, 'الخطة فارغة. ما المهمة التي تريد إضافتها؟');
    plan.executionRequested = true;
    for (const item of plan.tasks) {
      if (item.status === 'completed_verified') continue;
      if (item.commandId || FINISHED.has(item.status) || item.status === 'submitting') break;
      if (item.dependsOn.some((id) => plan.tasks.find((t) => t.id === id)?.status !== 'completed_verified')) { item.status = 'blocked'; break; }
      // Persist before submitting. A restart in this window remains uncertain rather than replaying a sensitive action.
      item.status = 'submitting'; save(state);
      try {
        validate(state, action(item.capability, item.params, item.text, { deviceId: item.deviceId }));
        const result = item.capability.startsWith('command:')
          ? await commandCenter.submit({ text: item.text, employeeId: Number(state.owner), execute: true, freshRead: true })
          : await (executionRouter ? executionRouter.submit({ capability: item.capability, params: item.params, deviceId: item.deviceId, employeeId: Number(state.owner), execute: true }) : commandCenter.submitCapability({ capability: item.capability, params: item.params, deviceId: item.deviceId, employeeId: Number(state.owner), execute: true }));
        item.commandId = result.id;
        if (result.id) db?.setSetting(`admin.command.context.${result.id}`, JSON.stringify({ employeeId: Number(state.owner), sessionId: state.sessionId }));
        item.status = result.state === 'completed_verified' ? 'completed_verified' : result.status;
        item.result = compactResult(result.result);
      } catch (error) { item.status = 'failed'; item.result = { message: error.message }; }
      save(state);
      if (item.status !== 'completed_verified') break;
    }
    let blocked = false;
    for (const item of plan.tasks) {
      if (blocked && !item.commandId && !FINISHED.has(item.status)) item.status = 'blocked';
      if (item.status !== 'completed_verified') blocked = true;
    }
    refresh(state);
    const pending = plan.tasks.find((item) => item.status !== 'completed_verified');
    const reply = !pending ? 'اكتملت جميع مهام الخطة وتحققت نتائجها.'
      : pending.status === 'awaiting_approval' ? `المهمة ${pending.order} تحتاج موافقة من بطاقة الأمر #${pending.commandId} في لوحة الإدارة. توقفت المهام التابعة؛ لم أنفّذ العملية الحساسة.`
        : ['failed', 'rejected', 'cancelled'].includes(pending.status) ? `توقفت الخطة عند المهمة ${pending.order}: ${pending.result?.message || pending.status}. لم تُنفّذ المهام التابعة.`
          : `المهمة ${pending.order} بانتظار نتيجة موثقة (${pending.status}). توقفت المهام التابعة؛ قل «نفذ الخطة» بعد وصول النتيجة للمتابعة.`;
    const status = !pending ? 'completed' : plan.status === 'failed' ? 'failed' : pending.status === 'awaiting_approval' ? 'awaiting_approval' : 'planned';
    return answer(state, reply, status, { state: !pending ? 'completed_verified' : status, result: { message: reply, tasks: clone(plan.tasks) } });
  }
  function selectedTask(plan, taskId) {
    return plan.tasks.find((item) => item.id === String(taskId)) || plan.tasks[Number(taskId) - 1];
  }
  async function editInternal(state, { planId, action: operation, taskId, text }, prepared = null) {
    const plan = checkPlan(state, planId);
    const aliases = { delete: 'remove', update: 'replace', 'حذف': 'remove', 'إضافة': 'add', 'اضافة': 'add', 'استبدال': 'replace' };
    operation = aliases[operation] || operation;
    if (!['add', 'remove', 'replace'].includes(operation)) throw badRequest('التعديل يدعم إضافة أو حذف أو استبدال مهمة');
    const target = operation === 'add' ? null : selectedTask(plan, taskId);
    if (operation !== 'add' && !target) throw notFound('المهمة غير موجودة في الخطة');
    if (target?.status === 'completed_verified') throw badRequest('المهمة نُفذت بالفعل؛ أضف مهمة جديدة بدل تغيير نتيجتها');
    let replacement;
    if (operation !== 'remove') {
      if (operation === 'add' && plan.tasks.length >= 8) throw badRequest('الحد الأقصى للخطة ثماني مهام');
      if (!prepared && (!String(text || '').trim() || splitRequests(text).length !== 1)) throw badRequest('أرسل إجراءً واحدًا مكتملًا للمهمة');
      replacement = prepared || await interpret(text);
      if (!replacement.capability) return answer(state, replacement.question);
      try { replacement = validate(state, await resolveProduct(state, replacement)); }
      catch (error) { return answer(state, `${error.message}. ما الإجراء البديل؟`); }
      if (missing(replacement)) {
        const response = ask(state, replacement);
        state.pending.edit = { planId: plan.id, action: operation, taskId: target?.id };
        return response;
      }
    }
    // Preflight every pending command before cancelling any approval or changing the draft.
    for (const item of plan.tasks) {
      if (item.commandId && ['queued', 'delivered', 'running', 'approved'].includes(ownedCommand(state, item.commandId).status)) throw badRequest('بدأ تنفيذ أمر؛ انتظر نتيجته قبل تغيير الخطة');
      if (item.status === 'submitting') throw badRequest('حالة إرسال مهمة غير مؤكدة؛ تحقق من مركز الأوامر قبل التعديل');
    }
    const previousPlan = clone(plan);
    for (const item of plan.tasks) {
      if (item.status === 'completed_verified') continue;
      cancelUnexecuted(state, item);
      item.commandId = null; item.status = 'planned'; delete item.result;
    }
    if (operation === 'add') plan.tasks.push(task(replacement));
    else if (operation === 'remove') plan.tasks.splice(plan.tasks.indexOf(target), 1);
    else plan.tasks.splice(plan.tasks.indexOf(target), 1, task(replacement));
    plan.revision += 1; plan.status = 'draft'; plan.executionRequested = false;
    reindex(plan); state.pending = null;
    chatTools.remember(state, { kind: 'plan', previous: previousPlan, expected: chatTools.hash(plan) });
    return answer(state, `عدّلت الخطة وألغيت طلبات الموافقة غير المنفذة السابقة.\n${planReply(plan)}`, 'planned');
  }

  async function scheduledTask(state, text, execute) {
    const prepared = commandCenter.prepareTask(text);
    if (prepared.field) {
      state.pending = { kind: 'scheduled_task', text, field: prepared.field };
      return answer(state, prepared.question);
    }
    if (!execute) {
      state.pending = { kind: 'scheduled_task', text, field: 'ready' };
      return answer(state, 'طلب المهمة المجدولة محفوظ كمناقشة فقط؛ لم أنشئ مهمة ولم أغيّر جدول التنفيذ.', 'planned');
    }
    try {
      if (scheduler) {
        const task = scheduler.save({
          name: commandCenter.prepareTask(text).commandText,
          taskType: prepared.schedule.taskType,
          jobType: 'admin.command',
          payload: { text: prepared.schedule.commandText || prepared.commandText, employeeId: Number(state.owner), sessionId: state.sessionId },
          scheduleKind: prepared.schedule.scheduleKind,
          runAt: prepared.schedule.runAt,
          intervalMinutes: prepared.schedule.intervalMinutes,
          timeOfDay: prepared.schedule.timeOfDay,
          timezone: 'UTC'
        }, Number(state.owner));
        state.pending = null;
        state.managedTasks = [...new Set([...(state.managedTasks || []), task.id])].slice(-100);
        const message = `تم إنشاء المهمة المجدولة «${task.name}». الموعد القادم: ${task.nextRunAt || 'بانتظار الموافقة'}.`;
        return { id: null, status: 'completed_verified', state: 'completed_verified', result: { message, data: { task } }, plan: [], agent: null, reply: message, dialogue: dialogue(state) };
      }
      const result = await commandCenter.submit({ text: digits(text), employeeId: Number(state.owner), execute: true });
      state.pending = null;
      return { ...result, reply: replyFor(result), dialogue: dialogue(state) };
    } catch (error) {
      return answer(state, `${error.message}. ما الإجراء البديل للمهمة؟`);
    }
  }

  async function send({ text, employeeId, sessionId = 'default', execute = true, environment } = {}) {
    const who = identity(employeeId, sessionId);
    if (!String(text || '').trim() || String(text).length > 4000) throw badRequest('اكتب رسالة لا تتجاوز 4000 حرف');
    return contexts.run('admin', who.owner, who.sessionId, async (state) => {
      const analysis = analyzeMessage(text);
      const n = analysis.normalized;
      applyEnvironment(state, environment);
      if (!state.environment || state.environment === 'auto') {
        const resolved = environments?.resolve?.(text) || null;
        state.autoEnvironment = resolved?.environment || null;
        state.environmentReason = resolved?.reason || null;
      }
      turn(state, 'user', text);
      refresh(state);
      let response = chatTools.handle(state, text, execute);
      if (response) { /* Management commands use existing prompt/scheduler stores. */ }
      else if (analysis.isReset) {
        if (state.plan) for (const item of state.plan.tasks) cancelUnexecuted(state, item);
        if (state.lastAction?.commandId) cancelUnexecuted(state, state.lastAction);
        state = contexts.reset('admin', who.owner, who.sessionId);
        applyEnvironment(state, environment);
        turn(state, 'user', text);
        response = answer(state, 'بدأنا محادثة جديدة. ما الذي تريد العمل عليه؟', 'planned');
      } else if (analysis.intent === 'greeting') response = answer(state, 'أهلًا، أقدر أراجع بيانات المتجر وأرتب معك خطة قابلة للتنفيذ. ما هدفك الآن؟', 'planned');
      else if (state.pending?.kind === 'scheduled_task') {
        const pending = state.pending;
        const schedule = digits(pending.text).match(/\s+((?:كل|يوميا|يوميًا|يومي|أسبوعيا|اسبوعيا|شهريا|ساعيا|بعد|خلال)(?:\s|$).*)$/)?.[1] || '';
        const combined = pending.field === 'action' ? `أنشئ مهمة ${text} ${schedule}` : `${pending.text} ${text}`;
        response = await scheduledTask(state, combined, execute);
      }
      else if ((!state.plan || /^(?:انشئ|اعمل|سجل|ذكرني)\s/.test(n)) && !state.pending && splitRequests(text).length === 1 && scheduled(text)) {
        response = await scheduledTask(state, text, execute);
      }
      else if (state.lastAction?.action && /sales|orders.today/.test(state.lastAction.action.capability) && /^(?:و|طيب\s*)?(?:اليوم|الاسبوع|الشهر)[.!؟?]*$/.test(n) && extractPeriod(text)) {
        const a = clone(state.lastAction.action);
        a.params.days = extractPeriod(text).days; a.text = String(text); a.contextual = true;
        response = await runAction(state, a, execute, false);
      }
      else if (state.plan && /^(?:الغ|الغي|اوقف)\s+الخطه[.!؟?]*$/.test(n)) {
        if (!execute) response = answer(state, 'هذه معاينة؛ لم ألغ الخطة.', 'planned');
        else {
          const plan = checkPlan(state, state.plan.id);
          for (const item of plan.tasks) {
            if (item.status === 'submitting' || (item.commandId && ['queued', 'delivered', 'running', 'approved'].includes(ownedCommand(state, item.commandId).status))) throw badRequest('بدأ تنفيذ أمر؛ يجب انتظار نتيجته قبل إلغاء الخطة');
          }
          const previous = clone(plan);
          for (const item of plan.tasks) {
            if (item.status === 'completed_verified') continue;
            cancelUnexecuted(state, item); item.status = 'cancelled';
          }
          plan.cancelled = true; plan.status = 'cancelled'; plan.executionRequested = false;
          chatTools.remember(state, { kind: 'plan', previous, expected: chatTools.hash(plan) });
          response = answer(state, 'ألغيت المهام غير المنفذة في الخطة، وأبقيت نتائج المهام المكتملة. لم أتراجع عن إرسال أو تعديل خارجي.', 'cancelled');
        }
      }
      else if (analysis.isConfirmation && state.plan) response = execute ? await executeInternal(state, state.plan.id) : answer(state, planReply(state.plan), 'planned');
      else if (state.plan && /^(?:اعرض|وريني|شوف|ما هي|ايش)?\s*(?:الخطه|خطه التنفيذ|الخطة الحاليه)[.!؟?]*$/.test(n)) response = answer(state, planReply(state.plan), 'planned');
      else if (analysis.isConfirmation && state.lastAction?.commandId) {
        const previous = ownedCommand(state, state.lastAction.commandId);
        response = { ...previous, reply: replyFor(previous), dialogue: dialogue(state) };
      } else if (/^(?:نفذ|اعتمد)\s*(?:الخطه|الخطة)?[.!؟?]*$/.test(n)) response = answer(state, 'لا توجد خطة محفوظة في هذه الجلسة. ما المهام التي تريد تنفيذها؟');
      else if (state.plan && /^(?:احذف|الغ|اضف|ضيف|عدل|غير|استبدل).*(?:مهمه|خطوه|للخطه|الخطه)/.test(n)) {
        const ordinal = n.match(/(?:مهمه|خطوه)\s*(\d+)/)?.[1] || (/الاول/.test(n) ? 1 : /الثاني/.test(n) ? 2 : /الثالث/.test(n) ? 3 : null);
        const operation = /^(?:احذف|الغ)/.test(n) ? 'remove' : /^(?:اضف|ضيف)/.test(n) ? 'add' : 'replace';
        const taskText = String(text).replace(/^(?:اضف|أضف|ضيف|عدل|عدّل|غير|غيّر|استبدل)\s*(?:مهمة|مهمه|خطوة|خطوه)?\s*(?:للخطة|للخطه|الأولى|الاولى|الثانية|الثانيه|الثالثة|الثالثه|\d+)?\s*(?:بـ|ب|:|إلى|الى)?\s*/, '');
        response = await editInternal(state, { planId: state.plan.id, action: operation, taskId: ordinal, text: taskText });
      } else if (state.pending?.kind === 'goal_period') {
        const period = extractPeriod(text);
        if (!period) response = answer(state, 'نبدأ بتحليل أي فترة: اليوم أم الأسبوع أم الشهر؟');
        else { state.slots.days = period.days; response = await draft(state, [`اعرض مبيعات آخر ${period.days} أيام`, 'اعرض المنتجات منخفضة المخزون']); }
      } else if (state.pending?.kind === 'message_request') {
        const pending = state.pending;
        const channel = messageChannel(text) || pending.channel;
        const conversationId = messageConversation(text) || pending.conversationId;
        const recipient = phone(text) || pending.recipient;
        const messageText = body(text) || pending.text;
        pending.channel = channel;
        pending.conversationId = conversationId;
        pending.recipient = recipient;
        pending.text = messageText;
        if (!channel) response = answer(state, 'أي قناة تريد استخدامها: SMS أم واتساب؟');
        else if (channel === 'whatsapp' && !conversationId) response = answer(state, 'ما رقم محادثة واتساب أو معرّف المحادثة؟');
        else if (channel === 'sms' && !recipient) response = answer(state, 'ما رقم الهاتف الذي أرسل إليه رسالة SMS؟');
        else if (!messageText) response = answer(state, 'ما نص الرسالة الذي تريد إرساله؟');
        else {
          const a = channel === 'whatsapp'
            ? action('messaging.send_whatsapp', { conversationId, text: messageText }, pending.original)
            : action('device.send_sms', { to: recipient, text: messageText }, pending.original);
          try {
            const validated = validate(state, a);
            response = missing(validated) ? ask(state, validated) : await runAction(state, validated, execute, false);
          } catch (error) { response = answer(state, `${error.message}. لم يتم الإرسال.`); }
        }
      } else if (state.pending?.kind === 'mcp_action') {
        response = await continueMcp(state, text);
      } else if (state.pending?.kind === 'action') {
        let a;
        // A complete new action changes direction; a slot-only reply continues the pending action.
        const newAction = await interpret(text);
        if (newAction.capability && newAction.capability !== state.pending.action.capability && !analysis.isCorrection) {
          state.pending = null; a = newAction;
          try { a = validate(state, await resolveProduct(state, a)); response = missing(a) ? ask(state, a) : await runAction(state, a, execute); }
          catch (error) { response = answer(state, `${error.message}. ما الإجراء البديل؟`); }
        } else {
          const pending = clone(state.pending);
          a = await collect(state, text);
          try {
            a = validate(state, a);
            if (missing(a)) response = ask(state, a, pending.rest, pending.draft);
            else if (pending.edit) response = await editInternal(state, pending.edit, a);
            else if (pending.draft) response = await draft(state, pending.rest?.texts || [], [...(pending.rest?.actions || []), a]);
            else response = await runAction(state, a, execute);
            if (missing(a) && pending.edit && state.pending) state.pending.edit = pending.edit;
          } catch (error) { response = answer(state, `${error.message}. ${question(a, pending.field)}`); }
        }
      } else if (analysis.isCorrection && state.plan) {
        const corrected = await interpret(text);
        const matches = state.plan.tasks.filter((item) => item.status !== 'completed_verified' && item.capability === corrected.capability);
        response = matches.length === 1
          ? await editInternal(state, { planId: state.plan.id, action: 'replace', taskId: matches[0].id, text: String(text).replace(/^.*?(?:اقصد|أقصد|قصدي)\s*/, '') })
          : answer(state, 'أي مهمة في الخطة تريد تصحيحها، وما الإجراء البديل؟');
      } else if (analysis.isCorrection && state.lastAction?.action) {
        const previous = state.lastAction.action;
        let a = await interpret(text);
        if (!a.capability || a.capability !== previous.capability) {
          a = clone(previous);
          const period = extractPeriod(text);
          const value = n.match(/\d+(?:\.\d+)?/);
          const id = productId(n);
          if (period && /sales|orders.today/.test(a.capability)) a.params.days = period.days;
          else if (id) a.params.id = id;
          else if (value && a.capability === 'store.products.update' && (a.field || a.params.unitPrice !== undefined || a.params.currentStock !== undefined)) a.params[a.field || (a.params.unitPrice !== undefined ? 'unitPrice' : 'currentStock')] = Number(value[0]);
          else if (a.capability === 'device.send_sms' && phone(text)) a.params.to = phone(text);
          else if (a.capability === 'device.send_sms') a.params.text = body(text) || String(text).replace(/^.*?(?:اقصد|أقصد|قصدي)\s*/, '');
          else return finish(state, answer(state, 'ما التفاصيل التي تريد تصحيحها؟'));
        } else a.params = { ...previous.params, ...a.params };
        a.text = String(text); a.contextual = true;
        try {
          a = validate(state, a);
          cancelUnexecuted(state, state.lastAction);
          state.lastAction = null;
          response = missing(a) ? ask(state, a) : await runAction(state, a, execute);
        } catch (error) { response = answer(state, `${error.message}. ما التصحيح المطلوب؟`); }
      } else if (/(?:ازود|ازيد|اريد.*زياده|ارفع|احسن|اطور|نزود|نزيد|تحسين|زياده).*(?:مبيعات|بيع|متجر)|(?:المبيعات|مبيعاتنا).*(?:ضعيف|قليل)/.test(n)) {
        const period = extractPeriod(text);
        state.goal = String(text); state.pending = period ? null : { kind: 'goal_period' };
        let facts = 'أقترح أن نبدأ بتحليل المبيعات ثم فحص المخزون من بيانات المتجر.';
        if (execute && registered('store.sales.summary')) {
          const days = period?.days || 7;
          const read = await commandCenter.submitCapability({ capability: 'store.sales.summary', params: { days }, employeeId: Number(state.owner) });
          state.slots.baseline = { commandId: read.id, status: read.status, result: compactResult(read.result) };
          facts = read.state === 'completed_verified' ? `راجعت آخر ${days} أيام: ${read.result?.data?.totals?.orders ?? 'غير محدد'} طلب، الإيراد ${read.result?.data?.totals?.revenue ?? 'غير متاح'} ${read.result?.data?.currency || ''}. المصدر: ${read.result?.data?.source || 'جسر المتجر'}.` : `تعذرت قراءة المبيعات: ${replyFor(read)}`;
        }
        if (period) {
          state.slots.days = period.days;
          response = await draft(state, [`اعرض مبيعات آخر ${period.days} أيام`, 'اعرض المنتجات منخفضة المخزون']);
          response.reply = `${facts}\n${response.reply}`;
        } else response = answer(state, `${facts}\nنبدأ بتحليل أي فترة: اليوم أم الأسبوع أم الشهر؟`);
      } else {
        const clauses = splitRequests(text);
        if (clauses.length > 1) { state.goal = String(text); response = await draft(state, clauses); }
        else {
          let a = await interpret(text, { model: !mcpSelector });
          if (a.messageRequest) {
            state.pending = { kind: 'message_request', channel: messageChannel(text), conversationId: messageConversation(text), recipient: phone(text), text: body(text), original: a.text };
            response = answer(state, 'ما القناة المطلوبة، ومن المستلم تحديدًا، وما نص الرسالة؟ لن أرسل شيئًا قبل اكتمال البيانات والموافقة.');
          } else if (!a.capability) {
            const viaMcp = await tryMcp(state, text);
            if (viaMcp) response = viaMcp;
            else response = a.unavailable || state.expired ? answer(state, `${state.expired ? 'انتهى السياق السابق. ' : ''}${a.question}`) : await chatTools.converse(state, a.question);
          } else {
            try {
              a = validate(state, await resolveProduct(state, a));
              state.goal = a.text;
              response = missing(a) ? ask(state, a) : await runAction(state, a, execute, !a.contextual && !/وريني|ابعث|ابعت|فتش|شوف|خلي/.test(n));
            } catch (error) { response = answer(state, `${error.message}. هل تريد إجراءً آخر من القدرات المتاحة؟`); }
          }
        }
      }
      return finish(state, response);
    });
  }
  function getHistory(employeeId, sessionId = 'default') {
    const who = identity(employeeId, sessionId);
    const state = contexts.load('admin', who.owner, who.sessionId);
    refresh(state); save(state);
    return dialogue(state);
  }
  async function reset(employeeId, sessionId = 'default') {
    const who = identity(employeeId, sessionId);
    return contexts.run('admin', who.owner, who.sessionId, (state) => {
      if (state.plan) for (const item of state.plan.tasks) cancelUnexecuted(state, item);
      if (state.lastAction?.commandId) cancelUnexecuted(state, state.lastAction);
      return contexts.reset('admin', who.owner, who.sessionId);
    });
  }
  async function editPlan({ employeeId, sessionId = 'default', ...changes } = {}) {
    const who = identity(employeeId, sessionId);
    return contexts.run('admin', who.owner, who.sessionId, async (state) => finish(state, await editInternal(state, changes)));
  }
  async function executePlan({ employeeId, sessionId = 'default', planId } = {}) {
    const who = identity(employeeId, sessionId);
    return contexts.run('admin', who.owner, who.sessionId, async (state) => finish(state, await executeInternal(state, planId)));
  }
  async function reviewPrompt({ employeeId, sessionId = 'default', reviewId, approve } = {}) {
    const who = identity(employeeId, sessionId);
    return contexts.run('admin', who.owner, who.sessionId, (state) => finish(state, chatTools.approvePrompt(state, reviewId, approve === true)));
  }
  const traced = (fn) => (input = {}) => logs?.withContext ? logs.withContext({ employeeId: input.employeeId, sessionId: input.sessionId || 'default' }, () => fn(input)) : fn(input);
  return { send: traced(send), getHistory, reset, editPlan: traced(editPlan), executePlan: traced(executePlan), reviewPrompt: traced(reviewPrompt) };
}

module.exports = { createAdminDialogue };
