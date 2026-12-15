'use strict';

const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');
const { createProvider } = require('../../ai-engine/providers');
const commandIntents = require('../../ai-engine/command-intents');
const { productLine } = require('../../ai-engine/grounding');

const AGENTS = Object.freeze([
  { key: 'analytics', name: 'وكيل التحليلات', capabilities: ['sales', 'reports', 'top_products'] },
  { key: 'customer_service', name: 'وكيل خدمة العملاء', capabilities: ['messages', 'customer_service'] },
  { key: 'products', name: 'وكيل المنتجات', capabilities: ['products', 'prices'] },
  { key: 'marketing', name: 'وكيل التسويق', capabilities: ['campaigns', 'marketing'] },
  { key: 'system_monitor', name: 'وكيل مراقبة النظام', capabilities: ['agents', 'system'] }
]);

function createCommandCenter({ db, logs, admin, messaging, store, capabilities, providerFactory = createProvider }) {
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
    return commandIntents.normalizeArabic(text);
  }

  function classify(text) {
    const value = String(text || '').trim();
    if (!value) throw badRequest('اكتب أمرًا باللغة العربية أولًا');
    return commandIntents.classifyCommand(value);
  }

  function planFor(intent) {
    return commandIntents.PLAN[intent.type] || commandIntents.PLAN.unsupported;
  }

  function intentFromType(type, text, extra = {}) {
    const meta = commandIntents.INTENT_META[type];
    if (!meta) return null;
    const approval = type === 'price_policy' ? commandIntents.isPolicyMutation(text) : meta.approval === true;
    return {
      type,
      agent: meta.agent,
      label: type === 'price_policy' && !approval ? 'عرض سياسة الأسعار' : meta.label,
      mutating: !!meta.mutating,
      approval,
      text,
      ...extra
    };
  }

  async function askModel(provider, text, strict = false) {
    const response = await provider.chat({
      messages: [
        { role: 'system', content: `${commandIntents.modelPrompt()}${strict ? '\nأعد كائن JSON واحدًا فقط دون أي نص أو شرح.' : ''}` },
        { role: 'user', content: String(text).slice(0, 4000) }
      ],
      tools: [],
      temperature: 0,
      format: 'json'
    });
    return commandIntents.parseModelOutput(response.content);
  }

  function mergeUnderstandings({ local, fields, text, model }) {
    const localStrong = !['unsupported', 'needs_clarification'].includes(local.type) && (local.confidence || 0) >= 0.8;
    if (fields.needsClarification && !localStrong) {
      return {
        type: 'needs_clarification', agent: 'system_monitor', label: 'يحتاج إلى توضيح', text,
        clarification: fields.question || 'هل تقصد تحليل مبيعات اليوم أم تقرير الأسبوع؟',
        confidence: fields.confidence ?? 0.4, understanding: 'model', model
      };
    }
    if (!fields.intent) return null;
    if (fields.intent === 'unsupported') {
      return localStrong
        ? { ...local, understanding: 'hybrid', model, notice: 'لم يتعرف النموذج على الأمر، لكن المحلل المحلي فهمه ونُفّذ.' }
        : null;
    }
    if (fields.intent === local.type) {
      return {
        ...local,
        confidence: Math.max(local.confidence || 0, fields.confidence ?? 0),
        period: local.period || fields.period || null,
        understanding: 'hybrid',
        model
      };
    }
    if (['unsupported', 'needs_clarification'].includes(local.type)) {
      if ((fields.confidence ?? 0.6) < 0.35) return null;
      return intentFromType(fields.intent, text, {
        confidence: fields.confidence ?? 0.6,
        period: fields.period || local.period || null,
        understanding: 'model',
        model
      });
    }
    if (localStrong) {
      return { ...local, understanding: 'hybrid', model, notice: 'اعتُمد المحلل المحلي لأن الأمر واضح.' };
    }
    if ((fields.confidence ?? 0) >= 0.75) {
      return intentFromType(fields.intent, text, {
        confidence: fields.confidence, period: fields.period || local.period || null, understanding: 'model', model
      });
    }
    return {
      type: 'needs_clarification', agent: 'system_monitor', label: 'يحتاج إلى توضيح', text,
      clarification: `هل تقصد «${local.label}» أم «${commandIntents.INTENT_META[fields.intent].label}»؟`,
      confidence: 0.4, understanding: 'hybrid', model
    };
  }

  async function understandWithModel(text) {
    const local = commandIntents.classifyCommand(text);
    const providers = (admin.listAiProviders?.(true) || [])
      .filter((row) => row.enabled && row.model && (row.type === 'ollama' || row.type === 'openai_compatible'))
      .sort((a, b) => (a.priority - b.priority) || (a.type === 'ollama' ? -1 : 1));
    if (!providers.length) {
      return { ...local, understanding: 'deterministic', notice: 'النموذج غير متاح، استُخدم محلل الأوامر المحلي.' };
    }
    let failure = null;
    for (const row of providers) {
      const provider = providerFactory(row);
      if (!provider) continue;
      try {
        let parsed = await askModel(provider, text);
        if (!parsed.ok) {
          logs.warn('ai_command', 'استجابة النموذج غير صالحة، إعادة المحاولة بصيغة أبسط', { provider: provider.name, model: row.model, error: parsed.error });
          parsed = await askModel(provider, text, true);
        }
        if (!parsed.ok) { failure = 'تعذر تحليل استجابة النموذج'; continue; }
        const fields = commandIntents.readModelFields(parsed.value);
        const decision = mergeUnderstandings({ local, fields, text, model: row.model });
        if (decision) {
          logs.info('ai_command', 'تم فهم الأمر', {
            provider: provider.name, model: row.model, intent: decision.type,
            understanding: decision.understanding, confidence: decision.confidence,
            strategy: parsed.strategy, localIntent: local.type
          });
          return decision;
        }
        failure = 'نتيجة النموذج غير حاسمة';
      } catch (error) {
        failure = error.message;
        logs.warn('ai_command', 'تعذر فهم الأمر عبر المزود، تجربة البديل', { provider: provider.name, error: error.message });
      }
    }
    return {
      ...local,
      understanding: 'deterministic',
      notice: failure ? 'النموذج غير متاح أو أعاد نتيجة غير صالحة، استُخدم محلل الأوامر المحلي.' : undefined
    };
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
      clarification: intent.clarification || null,
      period: intent.period || null,
      days: intent.period?.days || null,
      limit: intent.limit || null,
      approval: intent.approval === true,
      notice: intent.notice || null
    };
  }

  function createRecord(intent, actorId) {
    const normalized = normalizeArabic(intent.text);
    const recent = db.all('SELECT id, text, employee_id, status FROM ai_commands WHERE employee_id = ? ORDER BY id DESC LIMIT 20', [actorId || null])
      .find((row) => normalizeArabic(row.text) === normalized && ['completed', 'awaiting_approval'].includes(row.status));
    if (recent) return { id: recent.id, reused: true };
    const plan = planFor(intent);
    db.run(`INSERT INTO ai_commands (text, intent, agent, status, plan, result, employee_id, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, [intent.text, intent.type, intent.agent, 'planned', JSON.stringify(plan), null, actorId || null, now(), now()]);
    const id = db.lastId();
    logs.info('ai_command', 'إنشاء خطة أمر AI', { commandId: id, intent: intent.type, agent: intent.agent, employeeId: actorId });
    return { id, reused: false };
  }

  function sumDaily(daily) {
    return (daily || []).reduce((total, day) => ({
      conversations: total.conversations + (day.conversations || 0),
      messages: total.messages + (day.messages || 0),
      aiReplies: total.aiReplies + (day.aiReplies || 0),
      customers: total.customers + (day.customers || 0)
    }), { conversations: 0, messages: 0, aiReplies: 0, customers: 0 });
  }

  function activityResult(intent, days, title) {
    const report = admin.reportSummary(days);
    const totals = sumDaily(report.daily);
    const periodLabel = intent.period?.label || (days === 1 ? 'اليوم' : `آخر ${days} أيام`);
    return {
      summary: `${title} — ${periodLabel}: ${totals.conversations} محادثة، ${totals.messages} رسالة، ${totals.aiReplies} رد آلي، ${totals.customers} عميل جديد. المصدر: قاعدة بيانات التطبيق.`,
      data: { ...report, totals, period: { days, label: periodLabel } },
      source: 'قاعدة بيانات التطبيق'
    };
  }

  async function topProductsResult(requestedLimit) {
    const max = Math.min(20, Math.max(1, Number(requestedLimit) || 10));
    const collected = [];
    for (const type of ['featured', 'flash', 'offers']) {
      try {
        const result = await store.listOffers({ type, limit: max });
        if (result?.products?.length) collected.push(...result.products);
      } catch (error) {
        logs.warn('ai_command', 'تعذر جلب عروض المتجر', { type, error: error.message });
      }
      if (collected.length >= max) break;
    }
    if (!collected.length) {
      let categories = [];
      try { categories = (await store.listCategories())?.categories || []; }
      catch (error) { logs.warn('ai_command', 'تعذر جلب أقسام المتجر', { error: error.message }); }
      for (const category of categories.slice(0, 3)) {
        const name = String(category.name || '').trim();
        if (!name) continue;
        for (const query of [name, name.split(' ')[0]]) {
          try {
            const result = await store.searchProducts({ query, sort: 'popularity', limit: max });
            if (result?.products?.length) { collected.push(...result.products); break; }
          } catch (error) {
            logs.warn('ai_command', 'تعذر جلب منتجات القسم', { category: name, error: error.message });
          }
        }
        if (collected.length >= max) break;
      }
    }
    const seen = new Set();
    const products = collected.filter((product) => {
      const id = product.id ?? product.product_id;
      if (!id || seen.has(id)) return false;
      seen.add(id);
      return true;
    }).slice(0, max);
    if (!products.length) {
      return {
        summary: 'فهمت طلبك لأفضل المنتجات، لكن المتجر لم يُرجع بيانات منتجات أو مبيعات الآن.',
        message: 'لا توجد بيانات منتجات متاحة من جسر المتجر حاليًا. تحقق من الاتصال أو أضف عروضًا في المتجر.',
        data: { items: [], total: 0 },
        source: 'جسر المتجر'
      };
    }
    return {
      summary: `أفضل المنتجات حسب بيانات المتجر:\n${products.map((product, index) => productLine(product, index)).join('\n')}`,
      data: { items: products, total: products.length },
      source: 'جسر المتجر'
    };
  }

  function unansweredResult() {
    const rows = db.all(`SELECT c.id, cu.name AS customer_name, cu.phone AS customer_phone, ch.name AS channel_name,
      (SELECT content FROM messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1) AS last_message,
      (SELECT created_at FROM messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1) AS last_at
      FROM conversations c
      JOIN customers cu ON cu.id = c.customer_id
      LEFT JOIN channels ch ON ch.id = c.channel_id
      WHERE c.status != 'closed'
        AND (SELECT role FROM messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1) = 'user'
      ORDER BY last_at DESC LIMIT 50`);
    const preview = rows.slice(0, 5)
      .map((row) => `• ${row.customer_name || row.customer_phone || `#${row.id}`}: ${String(row.last_message || '').slice(0, 80)}`)
      .join('\n');
    return {
      summary: rows.length ? `${rows.length} محادثة بانتظار الرد:\n${preview}` : 'لا توجد محادثات مفتوحة آخر رسالة فيها من العميل دون رد.',
      data: { items: rows, total: rows.length },
      source: 'قاعدة بيانات المحادثات'
    };
  }

  function agentsReviewResult() {
    const agents = listAgents();
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    const commandCount = db.get('SELECT COUNT(*) AS n FROM ai_commands WHERE created_at >= ?', [since])?.n || 0;
    const failures = db.get("SELECT COUNT(*) AS n FROM ai_commands WHERE status IN ('failed','rejected') AND created_at >= ?", [since])?.n || 0;
    const errors = db.get("SELECT COUNT(*) AS n FROM logs WHERE level = 'error' AND created_at >= ?", [since])?.n || 0;
    return {
      summary: `${agents.length} وكلاء مسجلين (${agents.filter((agent) => agent.enabled).length} مفعّل). آخر 7 أيام: ${commandCount} أمر، ${failures} أمر فاشل/مرفوض، ${errors} خطأ في السجلات.`,
      data: { agents, commands: { total: commandCount, failed: failures }, errors, ai: messaging.stats() },
      source: 'قاعدة بيانات مركز الأوامر'
    };
  }

  async function systemStatusResult() {
    const health = await store.health().catch((error) => ({ ok: false, error: error.message, stage: 'internal' }));
    const providers = (admin.listAiProviders?.() || []).map((row) => ({ name: row.name, type: row.type, model: row.model, enabled: !!row.enabled }));
    const stats = messaging.stats();
    const dbReady = !!db.db;
    return {
      summary: `قاعدة البيانات ${dbReady ? 'جاهزة' : 'غير جاهزة'} · الجسر ${health.ok ? `متصل (Laravel ${health.laravel || '—'} / PHP ${health.php || '—'})` : `غير متصل (${health.stage || 'شبكة'}: ${health.error || ''})`} · ${providers.filter((provider) => provider.enabled).length}/${providers.length} مزود AI مفعّل · ${stats.conversationsOpen} محادثة مفتوحة.`,
      data: { database: { ready: dbReady, file: db.file || null }, bridge: health, providers, stats, uptimeSeconds: Math.round(process.uptime()) },
      source: 'فحص حي للنظام'
    };
  }

  async function bridgeCheckResult() {
    const health = await store.health();
    return {
      summary: health.ok
        ? `الاتصال بالمتجر سليم — Laravel ${health.laravel || '—'} — PHP ${health.php || '—'}${health.latencyMs ? ` — ${health.latencyMs}ms` : ''}.`
        : `فشل الاتصال بالمتجر عند مرحلة ${health.stage || 'شبكة'}: ${health.error || 'سبب غير معروف'}${health.hint ? ` — ${health.hint}` : ''}`,
      data: health,
      ok: health.ok === true,
      source: 'جسر Laravel'
    };
  }

  function pricePolicyResult() {
    const prompt = admin.getActiveAiPrompt?.() || '';
    const persona = admin.getAiPersona?.() || {};
    const combined = `${prompt}\n${persona.customerRules || ''}`;
    const enabled = /لا تخترع|لا تؤكد أي سعر|الأسعار|السعر/.test(combined);
    const excerpt = (prompt || persona.customerRules || '').trim().slice(0, 300);
    return {
      summary: enabled
        ? `سياسة الأسعار مفعّلة: لا يؤكد المساعد أي سعر أو مخزون خارج بيانات المتجر.${excerpt ? `\nالنص النشط: ${excerpt}` : ''}`
        : 'لا توجد قاعدة صريحة لمنع اختلاق الأسعار في التعليمات النشطة. يمكنك تفعيلها بأمر: «امنع تأكيد أسعار غير موجودة».',
      data: { enabled, prompt: prompt || null, customerRules: persona.customerRules || null },
      source: 'تعليمات AI النشطة'
    };
  }

  async function salesResult(intent, days) {
    const periodLabel = intent.period?.label || (days === 1 ? 'اليوم' : `آخر ${days} أيام`);
    try {
      const data = await store.salesSummary({ days });
      if (Array.isArray(data?.daily) && data.daily.length) {
        const totals = data.totals || {};
        return {
          summary: `مبيعات ${periodLabel}: ${totals.orders ?? data.daily.length} طلب، الإيراد ${totals.revenue ?? 'غير متاح'} ${data.currency || ''}. المصدر: ${data.source || 'جسر المتجر'}.`,
          data: { ...data, period: { days, label: periodLabel } },
          source: data.source || 'جسر المتجر'
        };
      }
      throw new Error('لم يرجع جسر المتجر بيانات مبيعات');
    } catch (error) {
      const activity = activityResult(intent, days, 'نشاط المحادثات');
      return {
        summary: `لا تتوفر مبيعات فعلية من جسر المتجر حاليًا (${String(error.message || error).slice(0, 160)}). هذا ملخص نشاط المحادثات وليس مبيعات: ${activity.summary}`,
        data: { ...activity.data, metric: 'conversation_activity', salesAvailable: false, salesError: String(error.message || error).slice(0, 300) },
        source: 'قاعدة بيانات المحادثات (نشاط وليس مبيعات)'
      };
    }
  }

  async function readOnlyResult(intent) {
    const days = intent.period?.days || (intent.type === 'weekly_report' ? 7 : 1);
    if (intent.type === 'sales_analysis') return salesResult(intent, days);
    if (intent.type === 'weekly_report') return activityResult(intent, 7, 'نشاط المحادثات الأسبوعي');
    if (intent.type === 'top_products') return topProductsResult(intent.limit);
    if (intent.type === 'unanswered_messages') return unansweredResult();
    if (intent.type === 'agents_review') return agentsReviewResult();
    if (intent.type === 'system_status') return systemStatusResult();
    if (intent.type === 'bridge_check') return bridgeCheckResult();
    if (intent.type === 'price_policy') return pricePolicyResult();
    return null;
  }

  function capabilityAgent(capability) {
    if (String(capability).startsWith('device.')) return 'system_monitor';
    if (String(capability).startsWith('store.')) return 'analytics';
    return 'customer_service';
  }

  function describeDesktop(result) {
    const data = result?.result || {};
    if (data.report) return data.report;
    if (Array.isArray(data.products)) return `${data.total ?? data.products.length} منتج من المتجر.`;
    if (Array.isArray(data.items)) return `${data.items.length} عنصر.`;
    if (Array.isArray(data.orders)) return `${data.orders.length} طلب.`;
    if (Array.isArray(data.daily)) return `ملخص مبيعات ${data.days || ''} يوم.`;
    return 'تم التنفيذ والتحقق من النتيجة.';
  }

  async function runCapability(id, planned, employeeId, approvedBy = null, throwOnError = false) {
    try {
      const result = await capabilities.dispatch({
        capability: planned.capability,
        params: planned.params,
        deviceId: planned.deviceId,
        aiCommandId: id,
        employeeId,
        approvedBy
      });
      if (result.status === 'failed') {
        update(id, 'failed', {
          message: result.error || 'فشل تنفيذ إحدى خطوات المهمة',
          data: result.result,
          capability: result.capability,
          plan: result.plan
        });
      } else if (result.status === 'queued') {
        update(id, 'queued', {
          message: `تم إرسال الأمر إلى ${result.deviceName || 'الهاتف'} وهو بانتظار التنفيذ.`,
          commandId: result.commandId,
          deviceName: result.deviceName,
          capability: result.capability,
          expiresAt: result.expiresAt,
          plan: result.plan
        });
      } else {
        const summary = result.result?.summary || describeDesktop(result);
        update(id, 'completed', {
          summary,
          message: summary,
          data: result.result,
          source: result.result?.source || null,
          capability: result.capability,
          plan: result.plan
        });
      }
      return get(id);
    } catch (error) {
      update(id, 'failed', {
        message: `فشل تنفيذ ${planned.capability}: ${String(error.message || error).slice(0, 500)}`,
        capability: planned.capability
      });
      logs.error('ai_command', 'فشل تنفيذ قدرة', { commandId: id, capability: planned.capability, error: error.message });
      if (throwOnError) throw error;
      return get(id);
    }
  }

  const CAPABILITY_INTENTS = new Set(['device_status', 'device_open_app', 'device_send_sms', 'low_stock', 'orders_today', 'sales_report', 'customer_search']);

  function daysFromText(text, fallback = 1) {
    const normalized = normalizeArabic(text);
    const explicit = normalized.match(/(\d{1,2})\s*(?:يوم|يومًا|ايام|أيام|days?)/);
    if (explicit) return Math.min(90, Math.max(1, Number(explicit[1])));
    if (hasAny(normalized, ['اسبوع', 'أسبوع', 'week', 'weekly'])) return 7;
    if (hasAny(normalized, ['شهر', 'month', 'monthly'])) return 30;
    return fallback;
  }

  function hasAny(text, words) { return words.some((word) => text.includes(word)); }

  function parsePhone(text) {
    const match = String(text).match(/\+?\d[\d\s()\-]{5,}\d/);
    return match ? match[0].replace(/[\s()\-]/g, '') : null;
  }

  function parseSmsBody(text) {
    const quoted = String(text).match(/["“”']([^"“”']{2,1000})["“”']/);
    if (quoted) return quoted[1].trim();
    const labeled = String(text).split(/(?:النص|نص الرسالة|نص:|محتوى|يقول)\s*:?/).slice(1).join(' ').trim();
    if (labeled) return labeled;
    const colon = String(text).indexOf(':');
    if (colon >= 0) return String(text).slice(colon + 1).trim();
    return null;
  }

  function capabilityForIntent(intent, text) {
    const normalized = normalizeArabic(text);
    const deviceMatch = normalized.match(/(?:الهاتف|الجهاز|device)\s*#?(\d+)/);
    const deviceId = deviceMatch ? Number(deviceMatch[1]) : undefined;
    if (intent.type === 'device_status') return { capability: 'device.status', params: {}, deviceId };
    if (intent.type === 'device_open_app') {
      let app = null;
      if (hasAny(normalized, ['واتساب بزنس', 'whatsapp business', 'whatsapp_business'])) app = 'whatsapp_business';
      else if (hasAny(normalized, ['واتساب', 'whatsapp'])) app = 'whatsapp';
      else if (hasAny(normalized, ['اعدادات', 'إعدادات', 'settings'])) app = 'settings';
      else if (hasAny(normalized, ['كاميرا', 'camera'])) app = 'camera';
      else if (hasAny(normalized, ['كروم', 'chrome', 'متصفح', 'browser'])) app = 'chrome';
      if (!app) return { clarification: 'حدد التطبيق المطلوب: واتساب، الإعدادات، الكاميرا، أو كروم.' };
      return { capability: 'device.open_app', params: { app }, deviceId };
    }
    if (intent.type === 'device_send_sms') {
      const to = parsePhone(text);
      const body = parseSmsBody(text);
      if (!to) return { clarification: 'حدد رقم الهاتف الذي ستُرسل إليه الرسالة.' };
      if (!body) return { clarification: 'حدد نص رسالة SMS.' };
      return { capability: 'device.send_sms', params: { to, text: body }, deviceId };
    }
    if (intent.type === 'low_stock') {
      const threshold = normalized.match(/(?:اقل من|أقل من|حد|threshold)\s*(\d{1,3})/) || normalized.match(/(\d{1,3})\s*(?:قطعه|وحده|منتج)/);
      return { capability: 'store.products.low_stock', params: { threshold: threshold ? Number(threshold[1]) : 5 } };
    }
    if (intent.type === 'orders_today') return { capability: 'store.orders.today', params: { days: daysFromText(text, 1) } };
    if (intent.type === 'sales_report') return { capability: 'store.sales.summary', params: { days: daysFromText(text, 7) } };
    if (intent.type === 'customer_search') {
      const quoted = String(text).match(/["“”']([^"“”']{2,120})["“”']/);
      const query = quoted ? quoted[1].trim() : String(text)
        .replace(/ابحث|بحث|عن|عميل|عميلة|customer|اعرض|جد|search|find/gi, ' ')
        .replace(/\s+/g, ' ').trim();
      if (!query) return { clarification: 'اكتب اسم العميل أو رقم هاتفه للبحث.' };
      return { capability: 'crm.customers.search', params: { query } };
    }
    return null;
  }

  async function submitCapability({ capability, params, deviceId, employeeId, execute = true, throwOnError = false }) {
    let planned;
    try {
      planned = capabilities.plan(capability, params, deviceId);
    } catch (error) {
      if (Array.isArray(error.devices)) {
        const list = error.devices.map((item) => `#${item.id} ${item.name}`).join('، ');
        db.run(`INSERT INTO ai_commands (text, intent, agent, status, plan, result, employee_id, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?)`, [`${capability}`, `capability:${capability}`, capabilityAgent(capability), 'needs_clarification', '[]', JSON.stringify({ message: `أكثر من جهاز متاح: ${list}. أعد الأمر مع رقم الجهاز.`, devices: error.devices }), employeeId || null, now(), now()]);
        return get(db.lastId());
      }
      throw error;
    }
    const plan = {
      capability: planned.capability,
      scope: planned.scope,
      params: planned.params,
      deviceId: planned.deviceId,
      deviceName: planned.deviceName,
      steps: planned.steps,
      summary: planned.summary,
      approval: planned.approval
    };
    db.run(`INSERT INTO ai_commands (text, intent, agent, status, plan, result, employee_id, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, [planned.summary, `capability:${planned.capability}`, capabilityAgent(planned.capability), 'planned', JSON.stringify(plan), null, employeeId || null, now(), now()]);
    const id = db.lastId();
    const meta = { capability: planned.capability, summary: planned.summary, deviceId: planned.deviceId, deviceName: planned.deviceName, steps: planned.steps, plan: plan.steps };
    if (!execute) {
      update(id, 'planned', { ...meta, message: 'تم إعداد الخطة فقط. اضغط «تحليل وتنفيذ» لتنفيذ العملية.' });
      return get(id);
    }
    if (planned.approval) {
      db.run('INSERT INTO ai_approvals (command_id, status, reason, requested_by, created_at, updated_at) VALUES (?,?,?,?,?,?)',
        [id, 'pending', 'هذه العملية ترسل بيانات خارج النظام أو تنفذ إجراءً حساسًا', employeeId || null, now(), now()]);
      update(id, 'awaiting_approval', { ...meta, message: `تحتاج موافقة إدارية قبل التنفيذ:\n${planned.summary}` });
      logs.info('ai_approval', 'طلب موافقة على قدرة', { commandId: id, capability: planned.capability, employeeId });
      return get(id);
    }
    return runCapability(id, planned, employeeId, null, throwOnError);
  }

  async function submit({ text, execute = true, employeeId }) {
    const intent = await understandWithModel(text);
    if (CAPABILITY_INTENTS.has(intent.type)) {
      const mapped = capabilityForIntent(intent, text);
      if (mapped?.clarification) {
        const record = createRecord(intent, employeeId);
        update(record.id, 'needs_clarification', { message: mapped.clarification });
        return get(record.id);
      }
      if (mapped?.capability) {
        try {
          return await submitCapability({ ...mapped, employeeId, execute });
        } catch (error) {
          const record = createRecord(intent, employeeId);
          update(record.id, 'failed', { message: error.message });
          return get(record.id);
        }
      }
    }
    const record = createRecord(intent, employeeId);
    const id = record.id;
    if (record.reused) return get(id);
    const meta = {
      understanding: intent.understanding || 'deterministic',
      confidence: intent.confidence ?? null,
      intent: intent.type,
      period: intent.period || null,
      limit: intent.limit || null,
      notice: intent.notice || null
    };
    if (intent.type === 'needs_clarification') {
      update(id, 'needs_clarification', { ...meta, message: intent.clarification || 'أحتاج توضيحًا بسيطًا لإكمال الأمر.' });
      return get(id);
    }
    if (intent.type === 'unsupported') {
      update(id, 'rejected', {
        ...meta,
        message: 'لم أتمكن من تحديد الأمر بأمان. جرّب مثلًا: «حلل مبيعات اليوم»، «اعرض أكثر المنتجات مبيعًا»، أو «افحص اتصال المتجر».'
      });
      return get(id);
    }
    if (!execute) {
      update(id, 'planned', { ...meta, message: 'تم إعداد الخطة فقط. اضغط «تحليل وتنفيذ» لتنفيذ العملية.' });
      return get(id);
    }
    if (intent.approval) {
      db.run(`INSERT INTO ai_approvals (command_id, status, reason, requested_by, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
        [id, 'pending', 'هذه العملية قد تغيّر النظام أو تؤدي إلى إرسال خارجي', employeeId || null, now(), now()]);
      update(id, 'awaiting_approval', { ...meta, message: 'هذا الأمر يحتاج موافقة إدارية قبل التنفيذ.' });
      logs.info('ai_approval', 'طلب موافقة على أمر AI', { commandId: id, employeeId });
      return get(id);
    }
    try {
      const result = await readOnlyResult(intent);
      if (!result) {
        update(id, 'awaiting_approval', { ...meta, message: 'تم إعداد الخطة، وتحتاج العملية التعديلية إلى موافقة.' });
        return get(id);
      }
      update(id, 'completed', { ...meta, ...result });
      logs.info('ai_command', 'تنفيذ أمر AI للقراءة', { commandId: id, intent: intent.type, employeeId, understanding: meta.understanding });
      return get(id);
    } catch (error) {
      const message = `فهمت أنك تريد ${intent.label}، لكن تعذر الوصول إلى البيانات: ${String(error.message || error).slice(0, 400)}`;
      update(id, 'failed', { ...meta, message });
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
    if (String(command.intent || '').startsWith('capability:')) {
      const plan = command.plan ? JSON.parse(command.plan) : null;
      if (!plan?.capability) throw badRequest('خطة الأمر غير صالحة');
      return runCapability(command.id, plan, employeeId, employeeId, true);
    }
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

  return { agents: listAgents, saveAgent, deleteAgent, classify, understand, submit, submitCapability, get, list, approvals, approve, reject };
}

module.exports = { createCommandCenter };
