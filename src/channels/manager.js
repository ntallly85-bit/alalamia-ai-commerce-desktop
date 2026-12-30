'use strict';

const { now } = require('../backend/db');
const { createMessageDebouncer } = require('./message-debouncer');
const { notFound, badRequest } = require('../shared/errors');

function createChannelManager({ db, channels, messaging, agent, logs, events, config = null, debounceMs = 0, maxWaitMs = 10000 }) {
  // مجمّع الرسائل: معطّل افتراضيًا (0) لحفظ توافق الاختبارات القائمة، وفعّال عند تمرير debounceMs
  const debouncer = createMessageDebouncer({ delayMs: debounceMs, maxWaitMs });

  function getReplyMode() {
    const mode = config?.ai?.replyMode || 'auto';
    return mode === 'copilot' ? 'copilot' : 'auto';
  }

  async function processAiReply({ conversation, message, channelId, phone, combinedText }) {
    const fresh = messaging.getConversation(conversation.id);
    if (!fresh.aiEnabled || fresh.status === 'pending' || fresh.status === 'assigned') {
      return { conversation, message, replied: false };
    }
    const replyMode = getReplyMode();

    try {
      const result = await agent.generateReply(conversation.id, combinedText);
      if (replyMode === 'copilot') {
        // وضع Copilot: حفظ الرد كمقترح للموظف بدل الإرسال التلقائي
        const saved = messaging.addMessage(conversation.id, 'assistant', result.text, {
          provider: result.provider,
          products: result.products || [],
          checkoutUrl: result.checkoutUrl || null,
          usage: result.usage || null,
          copilot: true,
          status: 'pending_review'
        });
        events.emit('copilot.suggestion', { conversationId: conversation.id, messageId: saved.id });
        return {
          conversation,
          message,
          suggestion: saved,
          replied: false,
          replyMode: 'copilot',
          provider: result.provider
        };
      }

      const saved = messaging.addMessage(conversation.id, 'assistant', result.text, {
        provider: result.provider,
        products: result.products || [],
        checkoutUrl: result.checkoutUrl || null,
        usage: result.usage || null
      });
      const simulator = messaging.isSimulatorConversation?.(fresh) === true;
      const channel = !simulator && channelId ? channels.getChannel(channelId) : null;
      let delivery = { sent: false };
      if (channel && channel.type !== 'manual') {
        try {
          delivery = await channels.sendText(channel, phone, result.text);
        } catch (error) {
          logs.error('channels', 'تعذر إرسال رد المساعد إلى القناة', { error: error.message, conversationId: conversation.id });
        }
      } else {
        delivery = { sent: false, recorded: true, simulated: simulator, provider: simulator ? 'simulator' : 'dashboard' };
      }
      events.emit('message.created', { conversationId: conversation.id, id: saved.id, role: 'assistant' });
      return { conversation, message, reply: saved, replied: true, delivery, provider: result.provider };
    } catch (error) {
      logs.error('ai', 'فشل توليد رد المساعد', { error: error.message, conversationId: conversation.id });
      const fallbackText = 'تعذر تجهيز رد الآن بسبب مشكلة مؤقتة في المحرك الآلي. تحب أحوّلك لموظف بشري يكمل معك؟';
      const saved = messaging.addMessage(conversation.id, 'assistant', fallbackText, { provider: 'unavailable', error: error.message });
      const simulator = messaging.isSimulatorConversation?.(fresh) === true;
      const channel = !simulator && channelId ? channels.getChannel(channelId) : null;
      if (channel && channel.type !== 'manual' && replyMode !== 'copilot') {
        try { await channels.sendText(channel, phone, fallbackText); }
        catch (sendError) { logs.warn('channels', 'تعذر إرسال الرد الاحتياطي', { error: sendError.message }); }
      }
      events.emit('message.created', { conversationId: conversation.id, id: saved.id, role: 'assistant' });
      return { conversation, message, reply: saved, replied: replyMode !== 'copilot', provider: 'unavailable', error: error.message };
    }
  }

  async function handleInbound({ channelId, phone, name, text, meta, autoReply = true }) {
    const inboundResult = messaging.inbound({ channelId, phone, name, text, meta });
    if (inboundResult.duplicate) return { ...inboundResult, replied: false };
    const { conversation, message } = inboundResult;
    events.emit('conversation.updated', { conversationId: conversation.id });

    const fresh = messaging.getConversation(conversation.id);
    if (!autoReply || !fresh.aiEnabled || fresh.status === 'pending' || fresh.status === 'assigned') {
      return { conversation, message, replied: false };
    }

    return debouncer.enqueue(
      `conv:${conversation.id}`,
      text,
      ({ combinedText }) => processAiReply({ conversation, message, channelId, phone, combinedText })
    );
  }

  async function sendSuggestion(conversationId, messageId, employee = null) {
    const row = db.get('SELECT * FROM messages WHERE id = ? AND conversation_id = ?', [Number(messageId), Number(conversationId)]);
    if (!row) throw notFound('الرد المقترح غير موجود');
    let meta = {};
    try { meta = row.meta ? JSON.parse(row.meta) : {}; } catch { meta = {}; }
    if (!meta.copilot || meta.status !== 'pending_review') throw badRequest('هذه الرسالة ليست مقترحًا قيد المراجعة');

    const conversation = messaging.getConversation(Number(conversationId));
    let delivery = { sent: true, provider: 'dashboard' };
    if (conversation.channelId) {
      const channel = channels.getChannel(conversation.channelId);
      if (channel && channel.type !== 'manual') {
        delivery = await channels.sendText(channel, conversation.customerPhone, row.content);
      }
    }
    const updatedMeta = { ...meta, status: 'sent', approvedBy: employee?.id || null, sentAt: now(), delivery };
    db.run('UPDATE messages SET meta = ? WHERE id = ?', [JSON.stringify(updatedMeta), row.id]);
    events.emit('message.created', { conversationId: Number(conversationId), id: row.id, role: 'assistant' });
    return { message: db.get('SELECT * FROM messages WHERE id = ?', [row.id]), delivery };
  }

  function rejectSuggestion(conversationId, messageId, employee = null, reason = null) {
    const row = db.get('SELECT * FROM messages WHERE id = ? AND conversation_id = ?', [Number(messageId), Number(conversationId)]);
    if (!row) throw notFound('الرد المقترح غير موجود');
    let meta = {};
    try { meta = row.meta ? JSON.parse(row.meta) : {}; } catch { meta = {}; }
    if (!meta.copilot || meta.status !== 'pending_review') throw badRequest('هذه الرسالة ليست مقترحًا قيد المراجعة');

    const updatedMeta = { ...meta, status: 'rejected', rejectedBy: employee?.id || null, rejectedAt: now(), rejectionReason: reason || null };
    db.run('UPDATE messages SET meta = ? WHERE id = ?', [JSON.stringify(updatedMeta), row.id]);
    events.emit('copilot.suggestion.rejected', { conversationId: Number(conversationId), messageId: row.id });
    return { message: db.get('SELECT * FROM messages WHERE id = ?', [row.id]), rejected: true };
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

  function destroy() {
    debouncer.destroy();
  }

  return { handleInbound, sendFromEmployee, sendSuggestion, rejectSuggestion, destroy };
}

module.exports = { createChannelManager };
