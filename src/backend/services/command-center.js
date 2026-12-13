'use strict';

const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');
const { createProvider } = require('../../ai-engine/providers');

const AGENTS = Object.freeze([
  { key: 'analytics', name: 'وكيل التحليلات', capabilities: ['sales', 'reports', 'top_products'] },
  { key: 'customer_service', name: 'وكيل خدمة العملاء', capabilities: ['messages', 'customer_service'] },
  { key: 'products', name: 'وكيل المنتجات', capabilities: ['products', 'prices'] },
  { key: 'marketing', name: 'وكيل التسويق', capabilities: ['campaigns', 'marketing'] },
  { key: 'system_monitor', name: 'وكيل مراقبة النظام', capabilities: ['agents', 'system'] }
]);

function createCommandCenter({ db, logs, admin, messaging, store, providerFactory = createProvider }) {
  function ensureAgents() {
    for (const agent of AGENTS) {
      if (db.get('SELECT id FROM ai_agents WHERE agent_key = ?', [agent.key])) continue;
      db.run(`INSERT INTO ai_agents (agent_key, name, capabilities, instructions, autonomy, enabled, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?)`, [agent.key, agent.name, JSON.stringify(agent.capabilities), null, 'assistant', 1, now(), now()]);
    }
  }
  ensureAgents();

  function mapAgent(row) {
    if (!row) return AGENTS.find((agent) => agent.key === 'system_monitor');
    return {
      id: row.id, key: row.agent_key, name: row.name,
      capabilities: JSON.parse(row.capabilities || '[]'), instructions: row.instructions || null,
      autonomy: row.autonomy, modelProviderId: row.model_provider_id || null, enabled: !!row.enabled
    };
  }

  function listAgents() { return db.all('SELECT * FROM ai_agents ORDER BY id ASC').map(mapAgent); }
  function agentFor(key) { return mapAgent(db.get('SELECT * FROM ai_agents WHERE agent_key = ? AND enabled = 1', [key])); }

  function saveAgent(payload) {
    const key = String(payload.agentKey || payload.key || '').trim().toLowerCase();
    const name = String(payload.name || '').trim();
    const autonomy = ['assistant', 'approval', 'limited', 'automatic_limited'].includes(payload.autonomy) ? payload.autonomy : 'assistant';
    if (!/^[a-z][a-z0-9_]{2,40}$/.test(key) || !name) throw badRequest('مفتاح الوكيل واسمه مطلوبان بصيغة صحيحة');
    const capabilities = Array.isArray(payload.capabilities) ? payload.capabilities.slice(0, 20).map(String) : [];
    if (payload.id) {
      if (!db.get('SELECT id FROM ai_agents WHERE id = ?', [Number(payload.id)])) throw notFound('الوكيل غير موجود');
      db.run('UPDATE ai_agents SET agent_key=?, name=?, capabilities=?, instructions=?, autonomy=?, model_provider_id=?, enabled=?, updated_at=? WHERE id=?',
        [key, name, JSON.stringify(capabilities), payload.instructions || null, autonomy, payload.modelProviderId ? Number(payload.modelProviderId) : null, payload.enabled === false ? 0 : 1, now(), Number(payload.id)]);
      logs.info('ai_agents', 'تحديث وكيل AI', { id: Number(payload.id), key });
      return mapAgent(db.get('SELECT * FROM ai_agents WHERE id = ?', [Number(payload.id)]));
    }
    if (db.get('SELECT id FROM ai_agents WHERE agent_key = ?', [key])) throw badRequest('مفتاح الوكيل مستخدم بالفعل');
    db.run('INSERT INTO ai_agents (agent_key, name, capabilities, instructions, autonomy, model_provider_id, enabled, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [key, name, JSON.stringify(capabilities), payload.instructions || null, autonomy, payload.modelProviderId ? Number(payload.modelProviderId) : null, payload.enabled === false ? 0 : 1, now(), now()]);
    return mapAgent(db.get('SELECT * FROM ai_agents WHERE id = ?', [db.lastId()]));
  }

  function deleteAgent(id) {
    const row = db.get('SELECT * FROM ai_agents WHERE id = ?', [Number(id)]);
    if (!row) throw notFound('الوكيل غير موجود');
    if (AGENTS.some((agent) => agent.key === row.agent_key)) throw badRequest('لا يمكن حذف الوكلاء الافتراضيين؛ عطّل الوكيل بدلًا من ذلك');
    db.run('DELETE FROM ai_agents WHERE id = ?', [Number(id)]);
    return { deleted: true };
  }
  function normalizeArabic(text) {
    return String(text || '').trim().toLowerCase()
      .replace(/[ًٌٍَُِّْـ]/g, '')
      .replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ئ/g, 'ي').replace(/ؤ/g, 'و')
      .replace(/\s+/g, ' ');
  }

  function classify(text) {
    const value = String(text || '').trim();
    const normalized = normalizeArabic(value);
    if (!value) throw badRequest('اكتب أمرًا باللغة العربية أولًا');
    const rules = [
      { type: 'weekly_report', pattern: /(تقرير|اداء|ملخص).*(اسبوع|ايام|متجر)/, agent: 'analytics', label: 'تقرير أداء المتجر الأسبوعي' },
      { type: 'sales_analysis', pattern: /(حلل|تحليل|ملخص).*(مبيعات|متجر|اداء)/, agent: 'analytics', label: 'تحليل المبيعات' },
      { type: 'top_products', pattern: /(اكثر|اعرض|قائمه).*(منتج|مبيع|مبيعات)/, agent: 'analytics', label: 'أكثر المنتجات مبيعًا' },
      { type: 'unanswered_messages', pattern: /(رسائل|محادثات).*(لم يتم الرد|غير.*مجاب|بدون رد|بلا رد)/, agent: 'customer_service', label: 'الرسائل غير المجاب عنها' },
      { type: 'customer_language', pattern: /(اجعل|خلي|غير).*(خدمه العملاء|مساعد العملاء).*(عربي)/, agent: 'customer_service', label: 'تغيير لغة مساعد خدمة العملاء', mutating: true, approval: true },
      { type: 'price_policy', pattern: /(لا تسمح|امنع|منع).*(سعر|اسعار).*(غير موجود|قاعده البيانات)/, agent: 'customer_service', label: 'تفعيل سياسة عدم اختلاق الأسعار', mutating: true, approval: true },
      { type: 'campaign_prepare', pattern: /(جهز|انشئ|اعد).*(حمله|حملات)/, agent: 'marketing', label: 'تجهيز حملة تسويقية', mutating: true, approval: true },
      { type: 'pause_ai', pattern: /(اوقف|ايقاف|علق|تعليق).*(الرد|التلقائي|مساعد)/, agent: 'customer_service', label: 'إيقاف الرد التلقائي', mutating: true, approval: true },
      { type: 'agents_review', pattern: /(راجع|مراجعه|اداء).*(الوكلاء|الوكيل)/, agent: 'system_monitor', label: 'مراجعة أداء الوكلاء' }
    ];
    const rule = rules.find((item) => item.pattern.test(normalized));
    if (rule) return { ...rule, text: value };
    return { type: 'unsupported', agent: 'system_monitor', label: 'أمر غير مصنف', text: value };
  }

  function planFor(intent) {
    const steps = {
      sales_analysis: ['قراءة مؤشرات المبيعات المتاحة', 'تجميع ملخص الأداء', 'عرض النتائج للمستخدم'],
      top_products: ['استدعاء بيانات المنتجات من خدمة المتجر', 'ترتيب النتائج حسب البيانات المتاحة', 'عرض القائمة مع مصدرها'],
      unanswered_messages: ['فحص المحادثات المفتوحة', 'تحديد المحادثات التي لا تحتوي ردًا من المساعد أو الموظف', 'عرض القائمة'],
      customer_language: ['قراءة تعليمات المساعد الحالية', 'اقتراح تحديث تعليمات الوكيل', 'انتظار موافقة المستخدم قبل الحفظ'],
      price_policy: ['مراجعة تعليمات AI النشطة', 'اقتراح إضافة قاعدة منع اختلاق الأسعار', 'انتظار موافقة المستخدم قبل التفعيل'],
      campaign_prepare: ['تحديد المنتجات الجديدة أو المستهدفة', 'إعداد مسودة الحملة', 'عرض المعاينة', 'طلب موافقة صريحة قبل أي إرسال'],
      pause_ai: ['تحديد نطاق الرد التلقائي', 'عرض ما سيتغير', 'طلب موافقة صريحة قبل الإيقاف'],
      agents_review: ['قراءة سجلات AI المتاحة', 'تجميع مؤشرات الوكلاء', 'عرض الحالات والأخطاء'],
      weekly_report: ['قراءة تقرير آخر 7 أيام', 'تجميع المؤشرات اليومية', 'عرض التقرير']
    };
    return steps[intent.type] || ['تحليل الأمر وتحديد الخدمة المناسبة'];
  }

  function modelIntent(type, text) {
    const metadata = {
      sales_analysis: { agent: 'analytics', label: 'تحليل المبيعات' },
      top_products: { agent: 'analytics', label: 'أكثر المنتجات مبيعًا' },
      unanswered_messages: { agent: 'customer_service', label: 'الرسائل غير المجاب عنها' },
      customer_language: { agent: 'customer_service', label: 'تغيير لغة مساعد خدمة العملاء', mutating: true, approval: true },
      price_policy: { agent: 'customer_service', label: 'تفعيل سياسة عدم اختلاق الأسعار', mutating: true, approval: true },
      campaign_prepare: { agent: 'marketing', label: 'تجهيز حملة تسويقية', mutating: true, approval: true },
      pause_ai: { agent: 'customer_service', label: 'إيقاف الرد التلقائي', mutating: true, approval: true },
      agents_review: { agent: 'system_monitor', label: 'مراجعة أداء الوكلاء' },
      weekly_report: { agent: 'analytics', label: 'تقرير أداء المتجر الأسبوعي' }
    };
    return metadata[type] ? { type, ...metadata[type], text } : null;
  }

  function parseModelJson(content) {
    const raw = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
    try { return JSON.parse(raw); } catch {
      const match = raw.match(/\{[\s\S]*\}/);
      if (!match) return null;
      try { return JSON.parse(match[0]); } catch { return null; }
    }
  }

  async function understandWithModel(text) {
    const providers = (admin.listAiProviders?.(true) || [])
      .filter((row) => row.enabled && row.model && (row.type === 'ollama' || row.type === 'openai_compatible'))
      .sort((a, b) => (a.priority - b.priority) || (a.type === 'ollama' ? -1 : 1));
    const system = `أنت محلل نوايا لمركز أوامر عربي داخل نظام تجارة. لا تنفذ أي شيء ولا تستدع أدوات.
أعد JSON صالحًا فقط بالشكل: {"intent":"...","confidence":0.0,"needs_clarification":false}.
القيم المسموحة لـ intent فقط: sales_analysis, top_products, unanswered_messages, customer_language, price_policy, campaign_prepare, pause_ai, agents_review, weekly_report, unsupported.
اختر unsupported إذا كان الأمر غامضًا أو خارج هذه القائمة. لا تضف شرحًا ولا Markdown.`;
    for (const row of providers) {
      const provider = providerFactory(row);
      if (!provider) continue;
      try {
        const response = await provider.chat({
          messages: [{ role: 'system', content: system }, { role: 'user', content: String(text).slice(0, 4000) }],
          tools: [],
          temperature: 0,
          format: 'json'
        });
        const parsed = parseModelJson(response.content);
        const confidence = Number(parsed?.confidence);
        const intent = String(parsed?.intent || 'unsupported').trim().toLowerCase();
        if (parsed?.needs_clarification === true) {
          return {
            type: 'needs_clarification', agent: 'system_monitor', label: 'يحتاج إلى توضيح', text,
            clarification: String(parsed.clarification_question || 'ما النتيجة أو الفترة الزمنية التي تريدها تحديدًا؟').slice(0, 500),
            understanding: 'model', model: row.model, confidence: Number.isFinite(confidence) ? confidence : null
          };
        }
        if (parsed && Number.isFinite(confidence) && confidence >= 0.55) {
          const mapped = modelIntent(intent, text);
          if (mapped) {
            logs.info('ai_command', 'تم فهم الأمر عبر النموذج المحلي', { provider: provider.name, model: row.model, intent, confidence });
            return { ...mapped, understanding: 'model', model: row.model, confidence };
          }
        }
        logs.warn('ai_command', 'نتيجة فهم النموذج غير صالحة أو منخفضة الثقة', { provider: provider.name, model: row.model, intent, confidence });
      } catch (error) {
        logs.warn('ai_command', 'تعذر فهم الأمر عبر المزود، استخدام البديل الحتمي', { provider: provider.name, error: error.message });
      }
    }
    const fallback = classify(text);
    return { ...fallback, understanding: 'deterministic' };
  }

  async function understand(text) {
    const intent = await understandWithModel(text);
    return {
      text: intent.text,
      intent: intent.type,
      agent: agentFor(intent.agent),
      label: intent.label,
      confidence: intent.confidence ?? null,
      understanding: intent.understanding,
      model: intent.model || null,
      clarification: intent.clarification || null
    };
  }

  function createRecord(intent, actorId) {
    const normalized = normalizeArabic(intent.text);
    const recent = db.all('SELECT id, text, employee_id FROM ai_commands WHERE employee_id = ? ORDER BY id DESC LIMIT 20', [actorId || null])
      .find((row) => normalizeArabic(row.text) === normalized);
    if (recent) return { id: recent.id, reused: true };
    const plan = planFor(intent);
    db.run(`INSERT INTO ai_commands (text, intent, agent, status, plan, result, employee_id, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, [intent.text, intent.type, intent.agent, 'planned', JSON.stringify(plan), null, actorId || null, now(), now()]);
    const id = db.lastId();
    logs.info('ai_command', 'إنشاء خطة أمر AI', { commandId: id, intent: intent.type, agent: intent.agent, employeeId: actorId });
    return { id, reused: false };
  }

  async function readOnlyResult(intent) {
    if (intent.type === 'sales_analysis') return { summary: 'ملخص مؤشرات المبيعات الحالية', data: admin.reportSummary(1) };
    if (intent.type === 'weekly_report') return { summary: 'تقرير أداء المتجر خلال آخر 7 أيام', data: admin.reportSummary(7) };
    if (intent.type === 'top_products') return { summary: 'بيانات المنتجات المتاحة من خدمة المتجر', data: await store.listOffers({ type: 'featured', limit: 10 }) };
    if (intent.type === 'unanswered_messages') {
      const conversations = messaging.listConversations({ status: 'open', limit: 100 }).items;
      const items = conversations.filter((item) => !item.lastMessage || item.lastMessage.trim() === '').slice(0, 50);
      return { summary: 'المحادثات المفتوحة التي لا يظهر فيها رد أخير', data: { items, total: items.length } };
    }
    if (intent.type === 'agents_review') return { summary: 'الوكلاء المعرّفون في مركز الأوامر', data: { agents: AGENTS, ai: messaging.stats() } };
    return null;
  }

  async function submit({ text, execute = true, employeeId }) {
    const intent = await understandWithModel(text);
    const record = createRecord(intent, employeeId);
    const id = record.id;
    if (record.reused) return get(id);
    if (intent.type === 'needs_clarification') {
      update(id, 'needs_clarification', { message: intent.clarification });
      return get(id);
    }
    if (intent.type === 'unsupported') {
      update(id, 'rejected', { message: 'لم أتعرف على الأمر بأمان. جرّب صياغة أوضح أو اختر مهمة من الأمثلة.' });
      return get(id);
    }
    if (!execute) return get(id);
    if (intent.approval) {
      db.run(`INSERT INTO ai_approvals (command_id, status, reason, requested_by, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
        [id, 'pending', 'هذه العملية قد تغيّر النظام أو تؤدي إلى إرسال خارجي', employeeId || null, now(), now()]);
      update(id, 'awaiting_approval', { message: 'تحتاج هذه العملية إلى موافقة صريحة قبل التنفيذ.' });
      logs.info('ai_approval', 'طلب موافقة على أمر AI', { commandId: id, employeeId });
      return get(id);
    }
    try {
      const result = await readOnlyResult(intent);
      if (!result) {
        update(id, 'awaiting_approval', { message: 'تم إعداد الخطة، وتحتاج العملية التعديلية إلى موافقة.' });
        return get(id);
      }
      update(id, 'completed', result);
      logs.info('ai_command', 'تنفيذ أمر AI للقراءة', { commandId: id, intent: intent.type, employeeId });
      return get(id);
    } catch (error) {
      const message = `تعذر تنفيذ الأمر من الخدمة الحقيقية: ${String(error.message || error).slice(0, 500)}`;
      update(id, 'failed', { message });
      logs.error('ai_command', 'فشل تنفيذ أمر AI للقراءة', { commandId: id, intent: intent.type, error: String(error.message || error) });
      return get(id);
    }
  }

  function approve(id, employeeId) {
    const command = db.get('SELECT * FROM ai_commands WHERE id = ?', [Number(id)]);
    if (!command) throw notFound('الأمر غير موجود');
    const approval = db.get("SELECT * FROM ai_approvals WHERE command_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1", [command.id]);
    if (!approval) throw badRequest('لا توجد موافقة معلقة لهذا الأمر');
    db.run("UPDATE ai_approvals SET status = 'approved', approved_by = ?, updated_at = ? WHERE id = ?", [employeeId, now(), approval.id]);
    if (command.intent === 'pause_ai') {
      const conversations = messaging.listConversations({ status: 'open', limit: 100 }).items;
      conversations.forEach((item) => messaging.setAiEnabled(item.id, false));
      update(command.id, 'completed', { message: `تم إيقاف الرد التلقائي في ${conversations.length} محادثة مفتوحة.` });
    } else if (command.intent === 'customer_language') {
      const persona = admin.getAiPersona();
      admin.saveAiPersona({ ...persona, dialect: 'fusha' });
      update(command.id, 'completed', { message: 'تم تثبيت العربية الفصحى كلغة افتراضية لمساعد خدمة العملاء.' });
    } else if (command.intent === 'price_policy') {
      const current = admin.getActiveAiPrompt() || 'أنت مساعد متجر العالمية.';
      if (!current.includes('لا تخترع الأسعار')) admin.saveAiPrompt({ content: `${current}\nقاعدة إلزامية: لا تؤكد أي سعر أو مخزون أو مواصفة إلا من قاعدة بيانات المتجر.` });
      update(command.id, 'completed', { message: 'تم تفعيل قاعدة منع تأكيد الأسعار غير الموجودة في قاعدة البيانات.' });
    } else {
      // الحملات والإرسال الخارجي لا ينفذان من مركز الأوامر قبل ربط قناة تنفيذ معتمدة.
      update(command.id, 'approved', { message: 'تمت الموافقة. لم يتم إرسال أي رسالة أو تنفيذ عملية خارجية.' });
    }
    logs.info('ai_approval', 'اعتماد أمر AI', { commandId: command.id, employeeId });
    return get(command.id);
  }

  function reject(id, employeeId, reason) {
    const command = db.get('SELECT * FROM ai_commands WHERE id = ?', [Number(id)]);
    if (!command) throw notFound('الأمر غير موجود');
    db.run("UPDATE ai_approvals SET status = 'rejected', approved_by = ?, rejection_reason = ?, updated_at = ? WHERE command_id = ? AND status = 'pending'", [employeeId, String(reason || 'رفض المستخدم').slice(0, 500), now(), command.id]);
    update(command.id, 'rejected', { message: 'تم رفض العملية ولم يتم تنفيذ أي تغيير.' });
    return get(command.id);
  }

  function update(id, status, result) { db.run('UPDATE ai_commands SET status = ?, result = ?, updated_at = ? WHERE id = ?', [status, result ? JSON.stringify(result) : null, now(), id]); }

  function map(row) {
    return { id: row.id, text: row.text, intent: row.intent, status: row.status, agent: agentFor(row.agent), plan: row.plan ? JSON.parse(row.plan) : [], result: row.result ? JSON.parse(row.result) : null, employeeId: row.employee_id, createdAt: row.created_at, updatedAt: row.updated_at };
  }
  function get(id) { const row = db.get('SELECT * FROM ai_commands WHERE id = ?', [Number(id)]); return row ? map(row) : null; }
  function list(limit = 50) { return db.all('SELECT * FROM ai_commands ORDER BY id DESC LIMIT ?', [Math.min(100, Number(limit) || 50)]).map(map); }
  function approvals(limit = 50) { return db.all('SELECT * FROM ai_approvals ORDER BY id DESC LIMIT ?', [Math.min(100, Number(limit) || 50)]); }

  return { agents: listAgents, saveAgent, deleteAgent, classify, understand, submit, get, list, approvals, approve, reject };
}

module.exports = { createCommandCenter };
