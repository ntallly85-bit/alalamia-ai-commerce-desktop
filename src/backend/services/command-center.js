'use strict';

const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');
const { createProvider, orderProviders } = require('../../ai-engine/providers');
const commandIntents = require('../../ai-engine/command-intents');
const { productLine } = require('../../ai-engine/grounding');
const { buildSalesRecommendations } = require('./sales-insights');

const AGENTS = Object.freeze([
  { key: 'analytics', name: 'وكيل التحليلات', capabilities: ['sales', 'reports', 'top_products'] },
  { key: 'customer_service', name: 'وكيل خدمة العملاء', capabilities: ['messages', 'customer_service'] },
  { key: 'products', name: 'وكيل المنتجات', capabilities: ['products', 'prices'] },
  { key: 'marketing', name: 'وكيل التسويق', capabilities: ['campaigns', 'marketing'] },
  { key: 'system_monitor', name: 'وكيل مراقبة النظام', capabilities: ['agents', 'system'] }
]);

function createCommandCenter({ db, logs, admin, messaging, store, capabilities, aiSettings, providerFactory = createProvider }) {
  const aiConfig = () => (aiSettings?.get ? aiSettings.get() : { enabled: true, provider: 'auto', timeoutMs: 120000, retries: 1, maxOutputTokens: 0 });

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
    const settings = aiConfig();
    if (settings.enabled === false) {
      return { ...local, understanding: 'deterministic', notice: 'الذكاء الاصطناعي معطّل من الإعدادات؛ استُخدم محلل الأوامر المحلي.' };
    }
    const providers = orderProviders(admin.listAiProviders?.(true) || [], settings.provider);
    if (!providers.length) {
      return { ...local, understanding: 'deterministic', notice: 'لا يوجد مزود مفعّل بنموذج محدد؛ استُخدم محلل الأوامر المحلي.' };
    }
    const attempts = 1 + Math.max(0, Number(settings.retries) || 0);
    let failure = null;
    for (const row of providers) {
      const provider = providerFactory({ ...row, timeoutMs: settings.timeoutMs });
      if (!provider) continue;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
          let parsed = await askModel(provider, text);
          if (!parsed.ok) {
            logs.warn('ai_command', 'استجابة النموذج غير صالحة، إعادة المحاولة بصيغة أبسط', { provider: provider.name, model: row.model, error: parsed.error });
            parsed = await askModel(provider, text, true);
          }
          if (!parsed.ok) { failure = 'تعذر تحليل استجابة النموذج'; break; }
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
          break;
        } catch (error) {
          failure = error.message;
          logs.warn('ai_command', 'تعذر فهم الأمر عبر المزود', { provider: provider.name, attempt: attempt + 1, error: error.message });
        }
      }
      if (failure) logs.warn('ai_command', 'الانتقال إلى مزود بديل بعد فشل المزود الأساسي', { provider: provider.name, model: row.model, error: failure });
    }
    return {
      ...local,
      understanding: 'deterministic',
      notice: failure ? 'تعذر استخدام النموذج أو أعاد نتيجة غير صالحة، استُخدم محلل الأوامر المحلي.' : undefined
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

  function createRecord(intent, actorId, freshRead = false) {
    const normalized = normalizeArabic(intent.text);
    const reuseCompleted = !freshRead || intent.mutating || intent.approval;
    const recent = db.all('SELECT id, text, employee_id, status FROM ai_commands WHERE employee_id = ? ORDER BY id DESC LIMIT 20', [actorId || null])
      .find((row) => normalizeArabic(row.text) === normalized && (row.status === 'awaiting_approval' || (reuseCompleted && row.status === 'completed')));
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
    if (typeof store.productsSales === 'function') {
      try {
        const sales = await store.productsSales({ days: 30, limit: max });
        const products = (sales?.products || []).map((item) => ({
          id: item.product_id ?? item.id,
          name: item.name,
          quantity_sold: item.quantity_sold,
          sales_total: item.sales_total,
          currency: item.currency || sales.currency || null
        })).filter((item) => item.id);
        if (products.length) {
          const days = sales.period?.days || sales.days || 30;
          const currency = sales.currency || products[0]?.currency || '';
          return {
            summary: `أفضل المنتجات مبيعًا خلال ${days} يومًا:\n${products.map((product, index) => `${index + 1}. ${product.name || `#${product.id}`} — الكمية: ${product.quantity_sold ?? '—'} — المبيعات: ${product.sales_total ?? '—'} ${product.currency || currency}`).join('\n')}`,
            data: { products, items: products, total: products.length, period: sales.period || { days }, currency, source: sales.source || 'جسر المتجر' },
            source: sales.source || 'جسر المتجر'
          };
        }
      } catch (error) {
        logs.warn('ai_command', 'تعذر جلب مبيعات المنتجات من المتجر', { error: error.message });
      }
    }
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
        const insights = buildSalesRecommendations({ ...data, period: { days, label: periodLabel } });
        return {
          summary: `مبيعات ${periodLabel}: ${totals.orders ?? data.daily.length} طلب، الإيراد ${totals.revenue ?? 'غير متاح'} ${data.currency || ''}. المصدر: ${data.source || 'جسر المتجر'}.`,
          data: { ...data, period: { days, label: periodLabel }, recommendations: insights.recommendations, recommendationBlocks: insights.blocked },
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
    if (String(capability).startsWith('device.') || String(capability).startsWith('worker.termux.')) return 'system_monitor';
    if (String(capability).startsWith('store.')) return 'analytics';
    return 'customer_service';
  }

  function describeDesktop(result) {
    const data = result?.result || {};
    if (data.report) return data.report;
    if (Array.isArray(data.products)) return `${data.total ?? data.products.length} منتج من المتجر.`;
    if (Array.isArray(data.items)) return `${data.items.length} عنصر.`;
    if (Array.isArray(data.orders)) return `${data.orders.length} طلب.`;
    if (data.customer) return `بيانات العميل ${data.customer.name || data.customer.phone || `#${data.customer.id}`} مع ${Array.isArray(data.customer.conversations) ? data.customer.conversations.length : 0} محادثة.`;
    if (data.order) return `حالة الطلب #${data.order.id || data.order.order_id || ''}: ${data.order.status || data.order.order_status || 'غير محددة'}.`;
    if (data.status && data.order_id) return `حالة الطلب #${data.order_id}: ${data.status}.`;
    if (data.archived) return `أُرشف المنتج #${data.id || data.product?.id || ''}.`;
    if (data.updated && data.product) return `حُدّث المنتج #${data.product.id || ''}${Array.isArray(data.changed) ? ` (${data.changed.join('، ')})` : ''}.`;
    if (data.updated && data.status) return `حُدّثت الحالة إلى ${data.status}.`;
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

  const CAPABILITY_INTENTS = new Set(['device_status', 'device_status_all', 'device_open_app', 'device_send_sms', 'low_stock', 'orders_today', 'sales_report', 'customer_search']);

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
    const runs = (String(text).match(/\+?\d+/g) || []).map((value) => value.replace(/\D/g, '')).filter(Boolean);
    const long = runs.find((value) => value.length >= 7 && value.length <= 15);
    if (long) return long;
    if (runs.length > 1 && runs[0].length <= 3) {
      const rest = runs.slice(1).join('');
      if (rest.length >= 7 && rest.length <= 15) return rest;
    }
    const joined = runs.join('');
    return joined.length >= 7 && joined.length <= 15 ? joined : null;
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
    if (intent.type === 'device_status_all') return { capability: 'device.status.all', params: {} };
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
    const meta = {
      capability: planned.capability,
      summary: planned.summary,
      deviceId: planned.deviceId,
      deviceName: planned.deviceName,
      steps: planned.steps,
      plan: plan.steps,
      risk: planned.risk,
      environment: planned.executor || (String(planned.capability).startsWith('worker.termux.') ? 'termux' : planned.scope === 'android' ? 'android' : 'desktop'),
      service: planned.scope === 'android' ? `${String(planned.capability).startsWith('worker.termux.') ? 'عامل Termux' : 'الهاتف'}: ${planned.deviceName || '—'}` : String(planned.capability).startsWith('ssh.') ? 'خادم SSH' : 'خدمة سطح المكتب',
      params: planned.params,
      recipient: planned.params?.to || null,
      messageText: planned.params?.text || null,
      expected: planned.approval
        ? 'لن يُنفذ أي إجراء قبل ضغط «موافقة»، وسيُعاد طلب الموافقة إذا تغيّرت التفاصيل.'
        : 'قراءة بيانات حقيقية والتحقق من النتيجة قبل عرضها.'
    };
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

  function directCapabilityCommand(text) {
    const n = normalizeArabic(text);
    const number = (n.match(/(?:#|رقم|طلب|منتج|عميل)\s*(\d{1,9})/) || n.match(/\b(\d{1,9})\b/));
    const id = number ? Number(number[1]) : null;
    if (/(تفاصيل|معلومات).*(المنتج|منتج)/.test(n) || /(المنتج|منتج)\s+(رقم|#)/.test(n) || /(اعرض|عرض)\s+(المنتج|منتج)\s*(رقم|#|\d)/.test(n)) {
      if (!id) return { clarification: 'حدد رقم المنتج المطلوب.' };
      return { capability: 'store.products.get', params: { id } };
    }
    if (/(ارسل|أرسل|send).*(واتساب|whatsapp)/.test(n)) {
      const conversation = n.match(/(?:محادثه|محادثة|رقم|#)\s*(\d{1,9})/);
      const body = parseSmsBody(text);
      if (!conversation) return { clarification: 'حدد رقم المحادثة التي ستُرسل إليها رسالة واتساب.' };
      if (!body) return { clarification: 'حدد نص رسالة واتساب.' };
      return { capability: 'messaging.send_whatsapp', params: { conversationId: Number(conversation[1]), text: body } };
    }
    if ((/(حاله|حالة|تتبع|تفاصيل)\s+(الطلب|طلب)/.test(n) || /(الطلب|طلب)\s+(رقم|#)/.test(n)) && !/(غير|حدث|عدل|عدّل)/.test(n)) {
      const phone = parsePhone(text);
      if (!id) return { clarification: 'حدد رقم الطلب المطلوب.' };
      if (!phone) return { clarification: 'لتأكيد الهوية، أرسل رقم الطلب مع رقم الهاتف المسجل في الطلب.' };
      return { capability: 'store.orders.get', params: { orderId: id, phone } };
    }
    if (/(تفاصيل|معلومات)\s+(العميل|عميل)/.test(n)) {
      if (!id) return { clarification: 'حدد رقم العميل المطلوب.' };
      return { capability: 'crm.customers.get', params: { id } };
    }
    if (/(ابحث|بحث|دور)\s+(عن|لي)?\s*(منتج|منتجات)/.test(n)) {
      const query = String(text).replace(/ابحث|بحث|دور|عن|لي|منتج|منتجات|في|المتجر|search|find/gi, ' ').replace(/\s+/g, ' ').trim();
      if (!query) return { clarification: 'اكتب اسم المنتج أو نوعه للبحث.' };
      return { capability: 'store.products.search', params: { query, limit: 10 } };
    }
    if (/(ارشف|أرشف|احذف|حذف|اخف|إخفاء|اوقف|أوقف).*(المنتج|منتج)/.test(n) && !/طلب/.test(n)) {
      if (!id) return { clarification: 'حدد رقم المنتج المطلوب أرشفته.' };
      return { capability: 'store.products.archive', params: { id } };
    }
    if (/(عدل|حدث|غير|عدّل).*(منتج|المنتج|سعر|مخزون)/.test(n)) {
      if (!id) return { clarification: 'حدد رقم المنتج المطلوب تعديله.' };
      const params = { id };
      const numbers = (String(text).match(/\d+(?:\.\d+)?/g) || []).map(Number);
      const newValue = numbers.find((value) => value !== id);
      const nameMatch = String(text).match(/(?:اسم|الاسم)\s*[:\-]?\s*["“”']?([^"“”']{2,80})["“”']?/);
      if (/(سعر|السعر)/.test(n) && newValue !== undefined) params.unitPrice = newValue;
      if (/(مخزون|الكميه|الكمية)/.test(n) && newValue !== undefined) params.currentStock = newValue;
      if (nameMatch) params.name = nameMatch[1].trim();
      if (/(اوقف|أوقف|عطل|اخف|إخفاء|غير نشط)/.test(n)) params.status = 'inactive';
      else if (/(فعل|نشط|اعادة|إعادة)/.test(n)) params.status = 'active';
      if (!Object.keys(params).some((key) => key !== 'id')) return { clarification: 'حدد القيمة الجديدة: سعر أو مخزون أو اسم أو حالة المنتج.' };
      return { capability: 'store.products.update', params };
    }
    if (/(غير|حدث|عدل).*(حاله|حالة|وضع).*(الطلب|طلب)/.test(n)) {
      if (!id) return { clarification: 'حدد رقم الطلب المطلوب.' };
      let status = null;
      if (/(مكتمل|مكتمله|اكتمل|completed)/.test(n)) status = 'completed';
      else if (/(قيد المعالجه|قيد المعالجة|معالجه|معالجة|processing)/.test(n)) status = 'processing';
      else if (/(ملغي|ملغى|الغاء|canceled)/.test(n)) status = 'canceled';
      else if (/(مرتجع|returned)/.test(n)) status = 'returned';
      else if (/(فشل|failed)/.test(n)) status = 'failed';
      else if (/(معلق|pending)/.test(n)) status = 'pending';
      if (!status) return { clarification: 'حدد الحالة الجديدة: pending أو processing أو completed أو canceled أو returned أو failed.' };
      return { capability: 'store.orders.update_status', params: { orderId: id, status } };
    }
    if (/(عدل|حدث|غير).*(بيانات|ملاحظات|هاتف|اسم).*(العميل|عميل)/.test(n)) {
      if (!id) return { clarification: 'حدد رقم العميل المطلوب.' };
      const params = { id };
      const nameMatch = String(text).match(/(?:اسم|الاسم)\s*[:\-]?\s*["“”']?([^"“”']{2,80})["“”']?/);
      const notesMatch = String(text).match(/(?:ملاحظات|ملاحظه|ملاحظة)\s*[:\-]?\s*["“”']?([^"“”']{2,300})["“”']?/);
      const phone = parsePhone(text);
      if (nameMatch) params.name = nameMatch[1].trim();
      if (notesMatch) params.notes = notesMatch[1].trim();
      if (phone) params.phone = phone;
      if (Object.keys(params).length === 1) return { clarification: 'حدد الاسم أو الهاتف أو الملاحظات الجديدة.' };
      return { capability: 'crm.customers.update', params };
    }
    return null;
  }

  let automation = null;
  function attachAutomation(service) { automation = service; }

  function taskCommandKind(text) {
    const n = normalizeArabic(text);
    const hasTaskWord = /(مهمه|مهمة|مهام|تذكير)/.test(n);
    const hasSchedule = /(كل يوم|يوميا|كل صباح|كل مساء|كل اسبوع|اسبوعيا|كل شهر|شهريا|كل ساعه|ساعيا|يوم الجمعه|يوم الجمعة|كل الجمعه|كل الجمعة|كل \d+ دقيق|بعد \d+|الساعه \d+)/.test(n);
    const hasCreateVerb = /(انشي|انشئ|أنشئ|اضف|أضف|اعمل|سجل|راقب|ذكرني|ارسل تقرير|أرسل تقرير)/.test(n);
    if (hasTaskWord && /(اوقف|أوقف|علق|عطل|ايقاف)/.test(n)) return 'pause';
    if (hasTaskWord && /(استينف|استئنف|استأنف|استانف|شغل|فعل|اعد تشغيل|أعد تشغيل)/.test(n)) return 'resume';
    if (hasTaskWord && /(الغ|ألغ|احذف|حذف|الغاء|إلغاء)/.test(n)) return 'cancel';
    if (hasTaskWord && /(سجل|تاريخ|تنفيذات|محاولات)/.test(n)) return 'history';
    if (/(غير|عدل|اجعل|أجعل|عدّل)/.test(n) && /(موعد|وقت|الساعه|الساعة)/.test(n) && (hasTaskWord || /تقرير|مهمه|مهمة/.test(n))) return 'update';
    if (hasTaskWord && /(اعرض|ما|ايش|قائمه|قائمة|المتاخره|المتأخرة)/.test(n) && !hasCreateVerb) return 'list';
    if (hasCreateVerb && (hasTaskWord || hasSchedule)) return 'create';
    if (hasSchedule && /(تقرير|راقب|ذكرني|ارسل|أرسل)/.test(n)) return 'create';
    if (/(راقب|ذكرني)/.test(n) && /(الطلبات الجديده|الطلبات الجديدة|المخزون|العملاء غير النشطين|غير النشطين)/.test(n)) return 'create';
    return null;
  }

  function scheduleFromText(text) {
    const n = normalizeArabic(text);
    const timeMatch = commandIntents.normalizeDigits(text).match(/(?:الساعه|الساعة|ساعه|ساعة)\s*(\d{1,2})(?::(\d{2}))?/);
    let timeOfDay = '09:00';
    if (timeMatch) {
      const hour = Math.min(23, Math.max(0, Number(timeMatch[1])));
      const minute = Math.min(59, Math.max(0, Number(timeMatch[2] || 0)));
      timeOfDay = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    }
    if (/(كل يوم|يوميا|كل صباح|كل مساء|كل مساء|يومي)/.test(n)) return { scheduleKind: 'daily', timeOfDay, taskType: 'recurring' };
    if (/(يوم الجمعه|يوم الجمعة|كل الجمعه|كل الجمعة)/.test(n)) return { scheduleKind: 'weekly', dayOfWeek: 5, timeOfDay, taskType: 'recurring' };
    if (/(كل اسبوع|اسبوعيا|أسبوعيا)/.test(n)) return { scheduleKind: 'interval', intervalMinutes: 10080, taskType: 'recurring' };
    if (/(كل شهر|شهريا|شهريا)/.test(n)) return { scheduleKind: 'interval', intervalMinutes: 43200, taskType: 'recurring' };
    if (/(كل ساعه|ساعيا|كل ساعة)/.test(n)) return { scheduleKind: 'interval', intervalMinutes: 60, taskType: 'recurring' };
    const everyMinutes = n.match(/كل\s*(\d{1,4})\s*دقيق/);
    if (everyMinutes) return { scheduleKind: 'interval', intervalMinutes: Math.max(5, Number(everyMinutes[1])), taskType: 'recurring' };
    const after = n.match(/(?:بعد|خلال)\s*(\d{1,3})\s*(دقيق|ساع)/);
    if (after) {
      const minutes = after[2] === 'ساع' ? Number(after[1]) * 60 : Number(after[1]);
      return { scheduleKind: 'once', runAt: new Date(Date.now() + minutes * 60000).toISOString(), taskType: 'scheduled' };
    }
    return { scheduleKind: 'interval', intervalMinutes: 60, taskType: 'recurring' };
  }

  function taskNameFromText(text) {
    let name = String(text).replace(/^(أنشئ|انشئ|أضف|اضف|اعمل|سجل|راقب|ذكرني|أرسل|ارسل)\s*(مهمة|مهمه|تذكير)?\s*(لـ|ل|بـ|ب)?\s*/i, '').trim();
    name = name.replace(/\s+(كل|بعد|عند|الساعة|الساعه).*$/i, '').trim();
    return (name || 'مهمة إدارية').slice(0, 80);
  }

  function taskCommandTextFromText(text) {
    const colon = String(text).search(/[:：](?!\d)/);
    if (colon >= 0 && colon < text.length - 2) return String(text).slice(colon + 1).trim();
    const n = normalizeArabic(text);
    if (/طلبات|اوردر|أوردر/.test(n)) return 'اعرض طلبات اليوم';
    if (/مخزون|نفاد|نفد/.test(n)) return 'ما المنتجات التي أوشكت على النفاد؟';
    if (/مبيعات|ايراد|إيراد|تقرير/.test(n)) return 'اعرض مبيعات آخر 7 أيام';
    if (/رسائل|عملاء|غير نشطين/.test(n)) return 'اعرض رسائل العملاء التي لم يتم الرد عليها';
    if (/هاتف|جهاز|بطاريه|بطارية/.test(n)) return 'اعرض حالة الهاتف';
    if (/مهام|مهمه|مهمة/.test(n)) return 'اعرض المهام المتأخرة';
    return String(text).trim();
  }

  function prepareTask(text) {
    const normalized = normalizeArabic(commandIntents.normalizeDigits(text));
    const actionText = normalizeArabic(taskNameFromText(text));
    const commandText = taskCommandTextFromText(text);
    const intent = classify(commandText);
    const hasAction = /طلبات|اوردر|مخزون|نفاد|نفد|مبيعات|ايراد|تقرير|رسائل|عملاء|هاتف|جهاز|بطاريه/.test(actionText)
      || (String(text).search(/[:：](?!\d)/) >= 0 && !['unsupported', 'needs_clarification'].includes(intent.type));
    if (!hasAction || ['unsupported', 'needs_clarification'].includes(intent.type)) return { field: 'action', question: 'ما الإجراء الذي تريد تنفيذه في المهمة: مراجعة الطلبات أم المبيعات أم المخزون؟' };
    if (!/(?:كل يوم|يوميا|كل صباح|كل مساء|يومي|كل اسبوع|اسبوعيا|كل شهر|شهريا|كل ساعه|ساعيا|يوم الجمعه|يوم الجمعة|كل الجمعه|كل الجمعة|كل\s*\d+\s*دقيق|(?:بعد|خلال)\s*\d+\s*(?:دقيق|ساع))/.test(normalized)) {
      return { field: 'schedule', question: 'متى تريد تشغيل المهمة: كل يوم أم كل ساعة أم بعد عدد محدد من الدقائق؟' };
    }
    return { commandText, schedule: scheduleFromText(text) };
  }

  function taskRecord(text, employeeId, plan, status, result) {
    db.run(`INSERT INTO ai_commands (text, intent, agent, status, plan, result, employee_id, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, [text, 'task', 'system_monitor', status, JSON.stringify(plan), JSON.stringify(result), employeeId || null, now(), now()]);
    return get(db.lastId());
  }

  function findTask(text) {
    const tasks = automation.list();
    const idMatch = normalizeArabic(text).match(/(?:#|رقم|مهمه|مهمة)\s*(\d{1,6})/);
    if (idMatch) return tasks.find((task) => task.id === Number(idMatch[1])) || null;
    const n = normalizeArabic(text);
    const byName = tasks.find((task) => n.includes(normalizeArabic(task.name)) || normalizeArabic(task.name).includes(n.replace(/^(اوقف|أوقف|علق|استئنف|استأنف|الغ|ألغ|احذف|حذف|اعرض|سجل|تاريخ)\s*/, '').trim()));
    if (byName) return byName;
    if (/(السابقه|السابقة|الاخيره|الأخيرة)/.test(n)) return tasks.find((task) => task.status !== 'cancelled') || null;
    if (tasks.length === 1) return tasks[0];
    return null;
  }

  async function handleTaskCommand(text, employeeId, execute = true) {
    if (!automation) return null;
    const kind = taskCommandKind(text);
    if (!kind) return null;
    const tasks = automation.list();
    if (kind === 'create') {
      const prepared = prepareTask(text);
      if (prepared.field) return taskRecord(text, employeeId, ['استيضاح تفاصيل المهمة'], 'needs_clarification', { message: prepared.question, field: prepared.field, source: 'محرك المهام' });
      if (!execute) return taskRecord(text, employeeId, ['معاينة المهمة'], 'planned', { message: 'أُعدت معاينة المهمة دون إنشائها أو تشغيلها.', data: prepared, source: 'محرك المهام' });
      const schedule = prepared.schedule;
      const task = automation.save({
        name: taskNameFromText(text),
        description: String(text).slice(0, 300),
        commandText: prepared.commandText,
        taskType: /موافقه|موافقة/.test(normalizeArabic(text)) ? 'approval' : schedule.taskType,
        scheduleKind: schedule.scheduleKind,
        intervalMinutes: schedule.intervalMinutes || 60,
        runAt: schedule.runAt,
        timeOfDay: schedule.timeOfDay,
        priority: /عاجل|فوري|مهم/.test(normalizeArabic(text)) ? 2 : 5,
        enabled: true
      }, employeeId);
      return taskRecord(text, employeeId, ['إنشاء المهمة', 'حساب موعد التنفيذ', 'تسجيلها في محرك المهام'], 'completed', {
        summary: `أُنشئت المهمة «${task.name}» (${task.taskType}) وتنفّذ: ${task.commandText}. الموعد القادم: ${task.nextRunAt ? new Date(task.nextRunAt).toLocaleString('ar-EG') : 'غير مجدول'}.`,
        data: { task }, source: 'محرك المهام'
      });
    }
    if (!execute && !['list', 'history'].includes(kind)) return taskRecord(text, employeeId, ['معاينة تعديل المهمة'], 'planned', { message: 'أُعدت معاينة الطلب دون تغيير أي مهمة.', source: 'محرك المهام' });
    if (kind === 'list') {
      const overdue = tasks.filter((task) => task.status === 'active' && task.nextRunAt && new Date(task.nextRunAt).getTime() < Date.now());
      const list = /متاخر|متأخر/.test(normalizeArabic(text)) ? overdue : tasks;
      const lines = list.slice(0, 20).map((task) => `• #${task.id} ${task.name} — ${task.status}${task.nextRunAt ? ` — القادم: ${new Date(task.nextRunAt).toLocaleString('ar-EG')}` : ''}`).join('\n');
      return taskRecord(text, employeeId, ['قراءة المهام', 'تصفية الحالة', 'عرض القائمة'], 'completed', {
        summary: list.length ? `${list.length} مهمة:\n${lines}` : 'لا توجد مهام مطابقة.',
        data: { tasks: list }, source: 'محرك المهام'
      });
    }
    const task = findTask(text);
    if (!task) {
      return taskRecord(text, employeeId, ['تحديد المهمة'], 'needs_clarification', {
        message: tasks.length ? `حدد رقم المهمة. المتاح: ${tasks.map((item) => `#${item.id} ${item.name}`).join('، ')}` : 'لا توجد مهام مسجلة بعد.',
        data: { tasks }, source: 'محرك المهام'
      });
    }
    if (kind === 'pause') return taskRecord(text, employeeId, ['إيقاف المهمة'], 'completed', { summary: `أُوقفت المهمة «${task.name}».`, data: { task: automation.pause(task.id, employeeId) }, source: 'محرك المهام' });
    if (kind === 'resume') return taskRecord(text, employeeId, ['استئناف المهمة'], 'completed', { summary: `استُئنفت المهمة «${task.name}».`, data: { task: automation.resume(task.id, employeeId) }, source: 'محرك المهام' });
    if (kind === 'cancel') return taskRecord(text, employeeId, ['إلغاء المهمة'], 'completed', { summary: `أُلغيت المهمة «${task.name}».`, data: { task: automation.cancel(task.id, employeeId) }, source: 'محرك المهام' });
    if (kind === 'history') return taskRecord(text, employeeId, ['قراءة سجل التنفيذ'], 'completed', { summary: `سجل المهمة «${task.name}».`, data: automation.history(task.id), source: 'محرك المهام' });
    if (kind === 'update') {
      const schedule = scheduleFromText(text);
      const updated = automation.save({ ...task, timeOfDay: schedule.timeOfDay, scheduleKind: schedule.scheduleKind, intervalMinutes: schedule.intervalMinutes || task.intervalMinutes }, employeeId);
      return taskRecord(text, employeeId, ['تعديل جدول المهمة'], 'completed', { summary: `حُدّث موعد المهمة «${updated.name}» إلى ${updated.nextRunAt ? new Date(updated.nextRunAt).toLocaleString('ar-EG') : 'غير مجدول'}.`, data: { task: updated }, source: 'محرك المهام' });
    }
    return null;
  }

  async function submit({ text, execute = true, employeeId, freshRead = false }) {
    const taskResult = await handleTaskCommand(text, employeeId, execute);
    if (taskResult) return taskResult;
    const direct = directCapabilityCommand(text);
    if (direct?.clarification) {
      const record = createRecord({ type: 'needs_clarification', agent: 'system_monitor', label: 'توضيح', text }, employeeId);
      update(record.id, 'needs_clarification', { message: direct.clarification });
      return get(record.id);
    }
    if (direct?.capability) {
      try {
        return await submitCapability({ ...direct, employeeId, execute });
      } catch (error) {
        const record = createRecord({ type: 'failed', agent: 'system_monitor', label: 'فشل', text }, employeeId);
        update(record.id, 'failed', { message: error.message });
        return get(record.id);
      }
    }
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
    const record = createRecord(intent, employeeId, freshRead);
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

  function cancel(id, employeeId) {
    const row = db.get('SELECT * FROM ai_commands WHERE id = ?', [Number(id)]);
    if (!row) throw notFound('الأمر غير موجود');
    if (!['planned', 'needs_clarification', 'awaiting_approval', 'approved'].includes(row.status)) {
      throw badRequest('لا يمكن إلغاء أمر بدأ تنفيذه');
    }
    db.run("UPDATE ai_commands SET status='cancelled', result=?, updated_at=? WHERE id=?", [JSON.stringify({ message: 'أُلغي الأمر من مركز القيادة.' }), now(), row.id]);
    db.run("UPDATE ai_approvals SET status='rejected', rejection_reason=?, updated_at=? WHERE command_id=? AND status='pending'", ['أُلغي الأمر', now(), row.id]);
    logs.info('ai_command', 'إلغاء أمر إداري', { commandId: row.id, employeeId });
    return get(row.id);
  }

  function approve(id, employeeId) {
    const command = db.get('SELECT * FROM ai_commands WHERE id = ?', [Number(id)]);
    if (!command) throw notFound('الأمر غير موجود');
    const approval = db.get("SELECT * FROM ai_approvals WHERE command_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1", [command.id]);
    if (!approval) throw badRequest('لا توجد موافقة معلقة لهذا الأمر');
    db.run("UPDATE ai_approvals SET status = 'approved', approved_by = ?, updated_at = ? WHERE id = ?", [employeeId, now(), approval.id]);
    db.run("UPDATE ai_commands SET status = 'approved', updated_at = ? WHERE id = ?", [now(), command.id]);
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

  const STATE_BY_STATUS = {
    planned: 'planned',
    needs_clarification: 'planned',
    awaiting_approval: 'awaiting_approval',
    approved: 'approved',
    queued: 'approved',
    delivered: 'running',
    running: 'running',
    completed: 'completed_verified',
    failed: 'failed',
    rejected: 'rejected',
    cancelled: 'cancelled',
    uncertain: 'uncertain'
  };

  function map(row) {
    return {
      id: row.id,
      text: row.text,
      intent: row.intent,
      status: row.status,
      state: STATE_BY_STATUS[row.status] || row.status,
      agent: agentFor(row.agent),
      plan: row.plan ? JSON.parse(row.plan) : [],
      result: row.result ? JSON.parse(row.result) : null,
      employeeId: row.employee_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }
  function get(id) { const row = db.get('SELECT * FROM ai_commands WHERE id = ?', [Number(id)]); return row ? map(row) : null; }
  function list(limit = 50) { return db.all('SELECT * FROM ai_commands ORDER BY id DESC LIMIT ?', [Math.min(100, Number(limit) || 50)]).map(map); }
  function approvals(limit = 50) { return db.all('SELECT * FROM ai_approvals ORDER BY id DESC LIMIT ?', [Math.min(100, Number(limit) || 50)]); }

  return { agents: listAgents, saveAgent, deleteAgent, classify, understand, submit, submitCapability, get, list, approvals, approve, reject, cancel, attachAutomation, prepareTask };
}

module.exports = { createCommandCenter };
