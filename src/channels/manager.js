'use strict';

const crypto = require('crypto');
const { notFound, badRequest } = require('../shared/errors');
const { createMessageDebouncer } = require('./message-debouncer');

const FALLBACK_TEXT = 'تعذر تجهيز رد الآن بسبب مشكلة مؤقتة في المحرك الآلي. تحب أحوّلك لموظف بشري يكمل معك؟';
const MAX_SUGGESTIONS = 200;

// Natural Arabic phrasing for a menu pick, so both the grounded agent and
// the customer simulator dialogue understand it (never a raw service key).
const MENU_NATURAL_TEXT = Object.freeze({
  products: 'أريد تصفح المنتجات والأسعار',
  suggestions: 'اقترح لي منتجًا مناسبًا لاحتياجي',
  new_order: 'أريد إنشاء طلب جديد',
  order_tracking: 'أريد متابعة حالة طلبي',
  payment_help: 'أريد الاستفسار عن طرق الدفع وكيف أدفع',
  returns: 'أريد الاستفسار عن الاستبدال والاسترجاع',
  employee: 'أريد التحدث مع موظف بشري',
  shipping: 'أريد الاستفسار عن الشحن والتوصيل ورسومه ومدته',
  offers: 'أريد رؤية العروض والخصومات الحالية',
  loyalty: 'أريد الاستفسار عن نقاط الولاء',
  sales_assistant: 'أحتاج مساعد مبيعات ذكيًا يساعدني أختار المنتج المناسب لاحتياجي',
  about_store: 'أريد معلومات عن المتجر وفروعه وساعات عمله'
});

// Textual numbered menu for non-interactive channels (WAHA, simulator,
// manual): same rows/order as the interactive list, plus 0 = main menu.
// Free text stays allowed — this is only the reply to a menu pick / "0".
function menuTextForProfile(profile, whatsappNumbers) {
  const items = whatsappNumbers?.activeMenuItems?.(profile) || [];
  if (!items.length) return null;
  const lines = items.map((item, index) => `${index + 1}) ${item.title}${item.description ? ` — ${item.description}` : ''}`);
  let contacts = '';
  try { contacts = whatsappNumbers.departmentContactsText?.(whatsappNumbers.getDepartments?.()) || ''; } catch { contacts = ''; }
  return `القائمة الرئيسية:\n${lines.join('\n')}\n0) القائمة الرئيسية\nاختر رقم الخدمة، أو اكتب سؤالك مباشرة وسأجيبك.${contacts ? `\n\nأرقام التواصل مع أقسامنا:\n${contacts}` : ''}`;
}

function createChannelManager({ db, channels, messaging, agent, logs, events, config, whatsappNumbers }) {
  const debouncer = createMessageDebouncer({
    delayMs: config?.channels?.messageDebounceMs ?? config?.ai?.messageDebounceMs,
    maxWaitMs: config?.channels?.messageDebounceMaxMs ?? config?.ai?.messageDebounceMaxMs,
    onError: (error, context) => logs.error('ai', 'فشل الرد بعد تجميع رسائل العميل', { error: error.message, key: context.key })
  });
  const suggestions = new Map();

  const replyMode = () => (config?.ai?.replyMode === 'copilot' ? 'copilot' : 'auto');

  function rememberSuggestion({ conversationId, channelId, phone, result }) {
    const suggestion = {
      id: crypto.randomUUID(),
      conversationId,
      channelId: channelId || null,
      phone: phone || null,
      text: result.text,
      products: result.products || [],
      provider: result.provider || null,
      status: 'pending',
      createdAt: new Date().toISOString(),
      decidedAt: null,
      decidedBy: null,
      messageId: null
    };
    suggestions.set(suggestion.id, suggestion);
    if (suggestions.size > MAX_SUGGESTIONS) suggestions.delete(suggestions.keys().next().value);
    return suggestion;
  }

  function listSuggestions({ status } = {}) {
    const items = [...suggestions.values()]
      .filter((item) => !status || item.status === status)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return { items, pending: items.filter((item) => item.status === 'pending').length };
  }

  function requireSuggestion(id) {
    const suggestion = suggestions.get(String(id));
    if (!suggestion) throw notFound('الرد المقترح غير موجود');
    return suggestion;
  }

  async function deliver(channel, phone, text, { simulator }) {
    if (channel && channel.type !== 'manual') {
      try {
        return await channels.sendText(channel, phone, text);
      } catch (error) {
        logs.error('channels', 'تعذر إرسال رد المساعد إلى القناة', { error: error.message });
        return { sent: false, error: error.message };
      }
    }
    return { sent: false, recorded: true, simulated: simulator, provider: simulator ? 'simulator' : 'dashboard' };
  }

  async function respond({ conversationId, channelId, phone, text }) {
    const fresh = messaging.getConversation(conversationId);
    if (!fresh || !fresh.aiEnabled || fresh.status === 'pending' || fresh.status === 'assigned') {
      return { replied: false, skipped: 'not_replyable' };
    }
    // Interactive menu tap (list_reply id/title): answer with the number's own
    // menu intent so the same bot continues from that service. Free text that
    // is not a menu tap always falls through to the normal agent reply.
    let profile = null;
    try { profile = whatsappNumbers?.profileForChannelId?.(channelId) || null; } catch { profile = null; }
    const menuKey = profile ? whatsappNumbers.menuIntentForText(text, profile) : null;
    if (menuKey === 'main_menu') {
      const channel = channelId ? channels.getChannel?.(channelId) : null;
      if (channel?.type === 'whatsapp_cloud' && whatsappNumbers.buildListMessage) {
        try {
          const payload = whatsappNumbers.buildListMessage(profile);
          if (payload && channels.sendInteractiveList) {
            const delivery = await channels.sendInteractiveList(channel, phone, payload);
            const saved = messaging.addMessage(conversationId, 'assistant', 'القائمة الرئيسية — اختر خدمة أو اكتب سؤالك مباشرة.', { menu: true, provider: 'whatsapp_cloud', messageId: delivery?.messageId || null });
            events.emit('message.created', { conversationId, id: saved.id, role: 'assistant' });
            return { replied: true, reply: saved, delivery, provider: 'whatsapp_cloud', menu: true };
          }
        } catch (error) {
          logs.warn('channels', 'تعذر إعادة إرسال القائمة الرئيسية', { error: error.message, channelId });
        }
      }
      // Non-interactive channel (WAHA / simulator / manual): answer with the
      // numbered menu text directly — never a product search for "0".
      const textMenu = menuTextForProfile(profile, whatsappNumbers);
      if (textMenu) {
        const saved = messaging.addMessage(conversationId, 'assistant', textMenu, { provider: 'menu', menu: true });
        const channel2 = channelId ? channels.getChannel?.(channelId) : null;
        const delivery = await deliver(channel2, phone, textMenu, { simulator: messaging.isSimulatorConversation?.(fresh) === true });
        events.emit('message.created', { conversationId, id: saved.id, role: 'assistant' });
        return { replied: true, reply: saved, delivery, provider: 'menu', menu: true };
      }
      const result = await agent.generateReply(conversationId, 'أريد القائمة الرئيسية لخدمات المتجر');
      const saved = messaging.addMessage(conversationId, 'assistant', result.text, { provider: result.provider, products: result.products || [], menu: true });
      const channel2 = channelId ? channels.getChannel?.(channelId) : null;
      const delivery = await deliver(channel2, phone, result.text, { simulator: messaging.isSimulatorConversation?.(fresh) === true });
      events.emit('message.created', { conversationId, id: saved.id, role: 'assistant' });
      return { replied: true, reply: saved, delivery, provider: result.provider, menu: true };
    }
    const effectiveText = menuKey ? (MENU_NATURAL_TEXT[menuKey] || `أريد خدمة: ${menuKey}`) : text;
    const result = await agent.generateReply(conversationId, effectiveText);
    const simulator = messaging.isSimulatorConversation?.(fresh) === true;
    if (replyMode() === 'copilot') {
      // وضع copilot: الرد اقتراح للموظف ولا يُرسل للعميل تلقائيًا.
      const suggestion = rememberSuggestion({ conversationId, channelId, phone, result });
      events.emit('ai.reply.suggested', { conversationId, suggestionId: suggestion.id });
      logs.info('ai', 'حُفظ الرد كمقترح بانتظار الموظف', { conversationId, suggestionId: suggestion.id });
      return { replied: false, suggestion, provider: result.provider };
    }
    const saved = messaging.addMessage(conversationId, 'assistant', result.text, {
      provider: result.provider,
      products: result.products || [],
      checkoutUrl: result.checkoutUrl || null,
      usage: result.usage || null
    });
    const channel = !simulator && channelId ? channels.getChannel(channelId) : null;
    const delivery = await deliver(channel, phone, result.text, { simulator });
    events.emit('message.created', { conversationId, id: saved.id, role: 'assistant' });
    return { replied: true, reply: saved, delivery, provider: result.provider };
  }

  async function safeRespond(params) {
    try {
      return await respond(params);
    } catch (error) {
      logs.error('ai', 'فشل توليد رد المساعد', { error: error.message, conversationId: params.conversationId });
      const fresh = messaging.getConversation(params.conversationId);
      const simulator = messaging.isSimulatorConversation?.(fresh) === true;
      const saved = messaging.addMessage(params.conversationId, 'assistant', FALLBACK_TEXT, { provider: 'unavailable', error: error.message });
      const channel = !simulator && params.channelId ? channels.getChannel(params.channelId) : null;
      const delivery = await deliver(channel, params.phone, FALLBACK_TEXT, { simulator });
      events.emit('message.created', { conversationId: params.conversationId, id: saved.id, role: 'assistant' });
      return { replied: true, reply: saved, delivery, provider: 'unavailable', error: error.message };
    }
  }

  async function handleInbound({ channelId, phone, name, text, meta, autoReply = true, debounce = true }) {
    const inboundResult = messaging.inbound({ channelId, phone, name, text, meta });
    if (inboundResult.duplicate) return { ...inboundResult, replied: false };
    const { conversation, message } = inboundResult;
    events.emit('conversation.updated', { conversationId: conversation.id });

    // First inbound on a WhatsApp Cloud number: reply from that same number
    // with its interactive service list. This runs only because the customer
    // just wrote (inside the free 24h service window) — never proactively,
    // never as a paid template, and never outside WhatsApp Cloud.
    let menuDelivery = null;
    try {
      const channel = channelId ? channels.getChannel?.(channelId) : null;
      const profile = whatsappNumbers?.profileForChannelId?.(channelId) || null;
      const isFirstInbound = (conversation.messages?.length || 0) <= 1;
      if (channel?.type === 'whatsapp_cloud' && profile && whatsappNumbers.buildListMessage && isFirstInbound) {
        const payload = whatsappNumbers.buildListMessage(profile);
        if (payload && channels.sendInteractiveList) {
          const withinWindow = whatsappNumbers.isWithinCustomerServiceWindow?.(message?.createdAt) !== false;
          if (withinWindow) {
            menuDelivery = await channels.sendInteractiveList(channel, phone, payload);
            messaging.addMessage?.(conversation.id, 'assistant', 'قائمة خدمات المتجر', { menu: true, provider: 'whatsapp_cloud', messageId: menuDelivery?.messageId || null });
          }
        }
      }
    } catch (error) {
      logs?.warn?.('channels', 'تعذر إرسال قائمة WhatsApp التفاعلية', { error: error.message, channelId });
      menuDelivery = { sent: false, error: error.message };
    }

    const fresh = messaging.getConversation(conversation.id);
    if (!autoReply || !fresh.aiEnabled || fresh.status === 'pending' || fresh.status === 'assigned') {
      return { conversation, message, replied: false, menuDelivery };
    }

    const params = { conversationId: conversation.id, channelId, phone, text };
    if (debounce !== false && debouncer.isEnabled()) {
      const queued = debouncer.push(String(conversation.id), text, (merged) => safeRespond({ ...params, text: merged }));
      if (queued.buffered) {
        return { conversation, message, replied: false, buffered: true, pending: queued.count, waitMs: queued.waitMs, menuDelivery };
      }
    }
    return { conversation, message, menuDelivery, ...(await safeRespond(params)) };
  }

  async function sendFromEmployee(conversationId, employee, text) {
    const conversation = messaging.getConversation(conversationId);
    if (!conversation.channelId) {
      const saved = messaging.addMessage(conversationId, 'employee', text, { employeeId: employee.id });
      return { message: saved, delivery: { sent: true, provider: 'dashboard' } };
    }
    const channel = channels.getChannel(conversation.channelId);
    let delivery = { sent: true, provider: 'dashboard' };
    if (channel && channel.type !== 'manual') {
      delivery = await channels.sendText(channel, conversation.customerPhone, text);
    }
    const saved = messaging.addMessage(conversationId, 'employee', text, {
      employeeId: employee.id, employeeName: employee.name, delivery
    });
    db.run('UPDATE conversations SET assignee_id = COALESCE(assignee_id, ?) WHERE id = ?', [employee.id, conversationId]);
    events.emit('message.created', { conversationId, id: saved.id, role: 'employee' });
    return { message: saved, delivery };
  }

  async function sendSuggestion(id, employee) {
    const suggestion = requireSuggestion(id);
    if (suggestion.status !== 'pending') throw badRequest('تمت معالجة هذا الرد المقترح مسبقًا');
    const result = await sendFromEmployee(suggestion.conversationId, employee, suggestion.text);
    suggestion.status = 'sent';
    suggestion.decidedAt = new Date().toISOString();
    suggestion.decidedBy = employee?.id ?? null;
    suggestion.messageId = result.message?.id ?? null;
    events.emit('ai.reply.decided', { suggestionId: suggestion.id, conversationId: suggestion.conversationId, status: 'sent' });
    return suggestion;
  }

  function rejectSuggestion(id, employee, reason = '') {
    const suggestion = requireSuggestion(id);
    if (suggestion.status !== 'pending') throw badRequest('تمت معالجة هذا الرد المقترح مسبقًا');
    suggestion.status = 'rejected';
    suggestion.reason = String(reason || '').slice(0, 200);
    suggestion.decidedAt = new Date().toISOString();
    suggestion.decidedBy = employee?.id ?? null;
    events.emit('ai.reply.decided', { suggestionId: suggestion.id, conversationId: suggestion.conversationId, status: 'rejected' });
    return suggestion;
  }

  return {
    handleInbound,
    sendFromEmployee,
    listSuggestions,
    sendSuggestion,
    rejectSuggestion,
    close() {
      return debouncer.close();
    }
  };
}

module.exports = { createChannelManager };
