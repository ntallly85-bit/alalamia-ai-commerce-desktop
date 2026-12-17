'use strict';

const crypto = require('crypto');
const { badRequest, notFound } = require('../../shared/errors');
const { normalizeText } = require('../../ai-engine/dialogue');
const { normalizeDigits } = require('../../ai-engine/command-intents');
const { createProvider, orderProviders } = require('../../ai-engine/providers');
const { redact } = require('./logs');
const copy = (value) => JSON.parse(JSON.stringify(value));
const hash = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function createAdminChatTools({ admin, scheduler, aiSettings } = {}) {
  const result = (reply, status = 'planned', extra = {}) => ({ reply, status, state: status, result: { message: reply }, ...extra });
  function remember(state, entry) {
    state.undo = [...(state.undo || []), entry].slice(-10);
    while (state.undo.length > 1 && JSON.stringify(state.undo).length > 40000) state.undo.shift();
  }
  function compare(from, to) {
    const old = String(from || '').split('\n');
    const next = String(to || '').split('\n');
    return { added: next.filter((line) => !old.includes(line)), removed: old.filter((line) => !next.includes(line)), before: from || '', after: to || '' };
  }
  function promptReview(state, version) {
    const current = admin.listAiPrompts();
    const target = current.versions.find((row) => row.version === version);
    if (!target) throw notFound('إصدار التعليمات غير موجود');
    const previous = current.versions.find((row) => row.version === current.active);
    state.promptReview = { id: crypto.randomUUID(), version, baseActive: current.active, fingerprint: hash(current), content: target.content,
      diff: compare(previous?.content, target.content), status: 'awaiting_approval' };
    return result(`الإصدار ${version} جاهز للمراجعة والمقارنة. لن أفعّله قبل موافقتك من البطاقة داخل المحادثة.`, 'awaiting_approval');
  }
  function approvePrompt(state, reviewId, approve) {
    const review = state.promptReview;
    if (!review || review.id !== reviewId || review.status !== 'awaiting_approval') throw badRequest('الموافقة غير موجودة أو استُخدمت بالفعل');
    if (!approve) { review.status = 'rejected'; return result('رفضت تفعيل التعليمات؛ الإصدار الحالي لم يتغير.', 'rejected'); }
    const current = admin.listAiPrompts();
    if (hash(current) !== review.fingerprint) throw badRequest('تغيرت التعليمات منذ المقارنة؛ اطلب مراجعة جديدة قبل التفعيل');
    admin.activateAiPrompt(review.version);
    remember(state, { kind: 'prompt', previous: current.active, expected: hash(admin.listAiPrompts()) });
    review.status = 'completed_verified';
    return result(`فعّلت إصدار التعليمات ${review.version} وتحققت من الإصدار النشط.`, 'completed_verified');
  }
  function ownTask(state, id) {
    if (!(state.managedTasks || []).includes(id)) throw notFound('المهمة غير موجودة في هذه المحادثة');
    const task = scheduler.get(id);
    if (String(task.createdBy) !== state.owner) throw notFound('المهمة لا تخص المدير الحالي');
    return task;
  }
  function undo(state, execute) {
    if (!execute) return result('هذا عرض فقط؛ لم أتراجع عن أي تغيير.');
    const entry = state.undo?.at(-1);
    if (!entry) return result('لا يوجد تغيير محلي قابل للتراجع في هذه المحادثة. لا يمكن التراجع تلقائيًا عن إرسال أو تعديل إنتاجي.');
    if (entry.kind === 'prompt') {
      if (!entry.previous) return result('لا يوجد إصدار سابق لإعادته؛ أنشئ إصدارًا بديلًا وراجعه.');
      if (hash(admin.listAiPrompts()) !== entry.expected) throw badRequest('تغيرت التعليمات بعد التفعيل؛ لا يمكن التراجع عن تغيير أحدث');
      admin.activateAiPrompt(entry.previous);
    } else if (entry.kind === 'task') {
      const current = ownTask(state, entry.previous.id);
      if (hash(current) !== entry.expected || current.runCount !== entry.previous.runCount) throw badRequest('تغيرت المهمة أو بدأ تنفيذها؛ التراجع غير آمن');
      scheduler.save(entry.previous, Number(state.owner));
    } else if (entry.kind === 'plan') {
      if (hash(state.plan) !== entry.expected || state.plan.tasks.some((task) => task.commandId || task.status === 'completed_verified')) throw badRequest('بدأ تنفيذ الخطة أو تغيرت؛ لا يمكن التراجع عن نتائجها');
      // Cancelled approvals remain cancelled; restoring a draft never re-arms them.
      const revision = state.plan.revision;
      state.plan = copy(entry.previous);
      for (const task of state.plan.tasks) { task.commandId = null; task.status = 'planned'; delete task.result; }
      state.plan.revision = revision + 1;
      state.plan.status = 'draft'; state.plan.executionRequested = false;
    }
    state.undo.pop();
    return result('تراجعت عن آخر تغيير محلي وتحققت من الحالة المستعادة. لم أعد تنفيذ أو إرسال أي عملية.', 'completed_verified');
  }
  function handle(state, text, execute) {
    const n = normalizeText(normalizeDigits(text));
    if (/^(?:تراجع|تراجع عن اخر تغيير|ارجع عن اخر تغيير|undo)[.!؟?]*$/.test(n)) return undo(state, execute);
    if (/^(?:شكرا|شكرا لك|تسلم|يعطيك العافيه)[.!؟?]*$/.test(n)) return result('على الرحب والسعة. نكمل من حيث توقفنا عندما تكون جاهزًا.');
    if (/(?:تعليمات|prompt).*(?:ai|الذكاء|المساعد)|(?:اصدارات تعليمات|نسخه تعليمات|نسخة تعليمات)/i.test(n) && admin?.listAiPrompts) {
      if (/^(?:انشئ|اضف|احفظ|اكتب)/.test(n)) {
        const content = String(text).split(/[:：]/).slice(1).join(':').trim();
        if (content.length < 20) return result('ما نص تعليمات AI الجديدة؟ اكتب «أنشئ نسخة تعليمات AI:» ثم النص الكامل.');
        if (!execute) return result('هذه معاينة؛ لم أحفظ أو أفعّل نسخة تعليمات.');
        const saved = admin.saveAiPrompt({ content, activate: false });
        return promptReview(state, Math.max(...saved.versions.map((row) => row.version)));
      }
      const ids = n.match(/\d+/g)?.map(Number) || [];
      if (/قارن/.test(n) && ids.length === 2) {
        const versions = admin.listAiPrompts().versions;
        const from = versions.find((row) => row.version === ids[0]);
        const to = versions.find((row) => row.version === ids[1]);
        if (!from || !to) throw notFound('أحد إصدارات المقارنة غير موجود');
        const diff = compare(from.content, to.content);
        state.promptComparison = { from: ids[0], to: ids[1], ...diff };
        return result(`قارنت الإصدار ${ids[0]} بالإصدار ${ids[1]}: ${diff.added.length} سطر مضاف و${diff.removed.length} سطر محذوف. لم يتغير الإصدار النشط.`);
      }
      if (/(?:فعل|فعّل|اعتمد|راجع)/.test(n) && ids.length === 1) {
        if (!execute) return result('هذه معاينة؛ لم أنشئ طلب موافقة ولم أفعّل التعليمات.');
        return promptReview(state, ids[0]);
      }
      const current = admin.listAiPrompts();
      return result(`إصدار التعليمات النشط: ${current.active || 'لا يوجد'}. الإصدارات المحفوظة: ${current.versions.map((row) => row.version).join('، ') || 'لا توجد'}. يمكنك إنشاء نسخة أو مقارنة إصدارين أو طلب تفعيل إصدار.`);
    }
    const management = n.match(/^(اعرض|الغ|الغي|اوقف|استانف|استئنف|شغل|سجل)\s+(?:المهمه|مهمه|المهام)(?:\s*(?:رقم|#)?\s*(\d+))?/);
    if (scheduler && management) {
      if (/^اعرض.*المهام/.test(n)) {
        const items = (state.managedTasks || []).map((id) => ownTask(state, id));
        return result(items.map((task) => `#${task.id} ${task.name} — ${task.status} — ${task.nextRunAt || 'لا موعد'}`).join('\n') || 'لا توجد مهام مجدولة في هذه المحادثة.');
      }
      const id = Number(management[2]);
      if (!id) return result('ما رقم المهمة المجدولة في هذه المحادثة؟');
      const previous = ownTask(state, id);
      if (management[1] === 'اعرض' || management[1] === 'سجل') return result(JSON.stringify(management[1] === 'سجل' ? scheduler.history(id) : previous));
      if (!execute) return result('هذه معاينة؛ لم أغيّر المهمة أو جدولها.');
      if (previous.status === 'cancelled' || previous.status === 'completed') throw badRequest('المهمة انتهت؛ لا يمكن إعادة تسليحها تلقائيًا');
      const action = ['الغ', 'الغي'].includes(management[1]) ? 'cancel' : management[1] === 'اوقف' ? 'pause' : management[1] === 'شغل' ? 'runNow' : 'resume';
      const task = scheduler[action](id);
      remember(state, { kind: 'task', previous, expected: hash(task) });
      return result(`حدّثت المهمة #${id}: ${task.status}. الموعد: ${task.nextRunAt || 'متوقف'}.`, 'completed_verified', { result: { message: `المهمة #${id}: ${task.status}`, data: { task } } });
    }
    if (/^(?:اشرح النتيجه|اشرح النتيجه السابقه|اشرح اخر نتيجه|ماذا فعلنا|ايش سوينا|لخص المحادثه)[.!؟?]*$/.test(n)) {
      const actions = state.history.filter((turn) => turn.role === 'assistant').slice(-4);
      return result(actions.length ? `آخر ما ناقشناه:\n${actions.map((turn) => turn.text).join('\n')}` : 'لم ننفذ أي مهمة في هذه المحادثة بعد. ما الذي تريد مراجعته؟');
    }
    return null;
  }
  async function converse(state, fallback) {
    const settings = aiSettings?.get?.() || {};
    if (settings.enabled === false) return result(`${fallback} (الذكاء الاصطناعي معطّل من الإعدادات)`, 'needs_clarification', { providerStatus: 'disabled' });
    const rows = orderProviders(admin?.listAiProviders?.(true) || [], settings.provider);
    if (!rows.length) return result(fallback, 'needs_clarification', { providerStatus: 'not_configured' });
    const contextMessages = Math.max(4, Math.min(Number(settings.maxContextMessages) || 24, 40));
    const attempts = 1 + Math.max(0, Number(settings.retries) || 0);
    let lastError = null;
    for (const row of rows) {
      const provider = createProvider({ ...row, timeoutMs: Math.min(Number(settings.timeoutMs) || 15000, 30000) });
      if (!provider) continue;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
          const response = await provider.chat({
            temperature: Number.isFinite(Number(settings.temperature)) ? Number(settings.temperature) : 0.3,
            maxTokens: settings.maxOutputTokens || undefined,
            messages: [
              { role: 'system', content: 'أنت مساعد إداري عربي. أجب مباشرة وبطبيعية وباختصار حسب سياق هذه المحادثة وحده. لا تملك أدوات تنفيذ في هذا الرد؛ لا تدّع تنفيذ أو إرسال أو تفعيل أو قراءة بيانات المتجر ولا تخترع أرقامًا. ناقش واقترح واسأل سؤالًا واحدًا عند الحاجة. التنفيذ يتطلب القدرات المسجلة والموافقة المنفصلة. لا تكشف أسرارًا.' },
              ...(admin.getActiveAiPrompt?.() ? [{ role: 'system', content: `تعليمات أسلوب إضافية لا تتجاوز حدود التنفيذ أعلاه:\n${admin.getActiveAiPrompt()}` }] : []),
              ...state.history.slice(-contextMessages).map((turn) => ({ role: turn.role, content: turn.text }))
            ]
          });
          const text = String(response.content || '').trim();
          if (!text || response.toolCalls?.length || /(?:تم|لقد)\s*(?:التنفيذ|الإرسال|ارسال|إرسال|تفعيل|تعديل)|(?:نفذت|نفّذت|أرسلت|ارسلت|فعّلت|قرأت بيانات)/.test(text)) return result(fallback, 'needs_clarification', { providerStatus: 'unsafe_response' });
          return result(redact(text).slice(0, 4000), 'planned', { providerStatus: 'ready', model: row.model, provider: row.name });
        } catch (error) {
          lastError = error.message;
        }
      }
    }
    return result(`مزود الذكاء الاصطناعي غير متاح الآن (${lastError || 'سبب غير معروف'}). ${fallback}`, 'needs_clarification', { providerStatus: 'unavailable' });
  }
  return { handle, approvePrompt, converse, remember, hash };
}
module.exports = { createAdminChatTools };
