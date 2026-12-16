'use strict';

const { now } = require('../backend/db');

function createChannelManager({ db, channels, messaging, agent, logs, events }) {
  async function handleInbound({ channelId, phone, name, text, meta, autoReply = true }) {
    const inboundResult = messaging.inbound({ channelId, phone, name, text, meta });
    if (inboundResult.duplicate) return { ...inboundResult, replied: false };
    const { conversation, message, customer } = inboundResult;
    events.emit('conversation.updated', { conversationId: conversation.id });

    const fresh = messaging.getConversation(conversation.id);
    if (!autoReply || !fresh.aiEnabled || fresh.status === 'pending' || fresh.status === 'assigned') {
      return { conversation, message, replied: false };
    }

    try {
      const result = await agent.generateReply(conversation.id, text);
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
      if (channel && channel.type !== 'manual') {
        try { await channels.sendText(channel, phone, fallbackText); }
        catch (sendError) { logs.warn('channels', 'تعذر إرسال الرد الاحتياطي', { error: sendError.message }); }
      }
      events.emit('message.created', { conversationId: conversation.id, id: saved.id, role: 'assistant' });
      return { conversation, message, reply: saved, replied: true, provider: 'unavailable', error: error.message };
    }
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

  return { handleInbound, sendFromEmployee };
}

module.exports = { createChannelManager };
