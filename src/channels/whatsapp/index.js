'use strict';

const { createWhatsAppSettingsService } = require('./settings');
const { createComplianceService } = require('./compliance');
const { createWhatsAppSender } = require('./sender');
const { parseWhatsAppWebhookFull } = require('./webhook');
const { createSalesCoreService } = require('./sales-core');
const { createExperienceAiService } = require('./experience-ai');
const { createOperationsService } = require('./operations');
const { createLocalizationService } = require('./localization');
const { now } = require('../../backend/db');

function createWhatsAppEngine({ db, channels, messaging, cartRecovery, store, bridge, logs, events, fetchImpl = global.fetch }) {
  const settings = createWhatsAppSettingsService({ db });
  const compliance = createComplianceService({ db, settings, logs });
  const sender = createWhatsAppSender({ db, compliance, logs, fetchImpl });
  const sales = createSalesCoreService({ db, settings, compliance, sender, cartRecovery, store, bridge, logs, events });
  const experience = createExperienceAiService({ db, settings, store, logs, events, fetchImpl });
  const operations = createOperationsService({ db, settings, logs, events });
  const localization = createLocalizationService({ db, settings, sender, bridge, logs });

  function getActiveCloudChannel() {
    return channels?.listChannels?.().find((c) => c.type === 'whatsapp_cloud' && c.status === 'active' && c.config?.phoneNumberId && c.config?.accessToken) || null;
  }

  async function handleWebhookStatus(statusUpdate) {
    sender.recordEvent({
      providerMessageId: statusUpdate.providerMessageId,
      phone: statusUpdate.recipientId,
      eventType: statusUpdate.status,
      payload: { errors: statusUpdate.errors, timestamp: statusUpdate.timestamp }
    });
    return statusUpdate;
  }

  async function handleInteractiveAction({ channel, phone, interactiveId, conversationId = null }) {
    const id = String(interactiveId || '');
    if (id.startsWith('cod_confirm:')) {
      const orderId = Number(id.split(':')[1]);
      const res = await sales.handleCodResponse({ orderId, action: 'confirm' });
      return { handled: true, replyText: `تم تأكيد طلبك رقم #${orderId} بنجاح ✅. جاري تجهيز الطلب للشحن.`, result: res };
    }
    if (id.startsWith('cod_cancel:')) {
      const orderId = Number(id.split(':')[1]);
      const res = await sales.handleCodResponse({ orderId, action: 'cancel', reason: 'customer_button' });
      return { handled: true, replyText: `تم إلغاء طلبك رقم #${orderId} وتحرير المخزون. يسعدنا خدمتك في أي وقت.`, result: res };
    }
    if (id.startsWith('cart_complete:')) {
      const cartId = Number(id.split(':')[1]);
      const cart = sales.trackCartClick(cartId, phone);
      if (cart?.checkout_url) {
        return { handled: true, replyText: `أهلاً بك! تفضل رابط إكمال سلتك مباشرة:\n${cart.checkout_url}` };
      }
      return { handled: true, replyText: 'أهلاً بك! سلتك ما زالت جاهزة، كيف أساعدك في إكمال الطلب؟' };
    }
    if (id.startsWith('upsell_add:')) {
      const productId = Number(id.split(':')[1]);
      if (bridge?.call && productId) {
        try { await bridge.call('cart.add', { product_id: productId, quantity: 1 }); } catch { /* ignore */ }
      }
      try {
        db.run("UPDATE recommendation_events SET status='accepted' WHERE conversation_id=? AND product_id=?", [conversationId, productId]);
      } catch { /* ignore */ }
      return { handled: true, replyText: `تمت إضافة المنتج (#${productId}) إلى سلتك بنجاح 🛒.` };
    }
    if (id.startsWith('bundle_add:')) {
      const bundleId = Number(id.split(':')[1]);
      const res = await sales.addBundleToCart(bundleId, { phone, conversationId });
      return { handled: true, replyText: `تمت إضافة حزمة «${res.bundle.name}» كاملة إلى سلتك بسعر ${res.bundle.bundlePrice} ${res.bundle.currency} 🎉.`, result: res };
    }
    if (id.startsWith('pay_')) {
      const gatewayCode = id.slice('pay_'.length);
      const gw = localization.listPaymentMethods(true).find((m) => m.code === gatewayCode);
      if (!gw) {
        return { handled: true, replyText: 'عذرًا، طريقة الدفع المحددة غير مفعلة حاليًا.' };
      }
      if (conversationId) {
        db.run('UPDATE conversations SET awaiting_receipt_gateway = ? WHERE id = ?', [gatewayCode, Number(conversationId)]);
      }
      const lines = [
        `بيانات الدفع عبر *${gw.label}*:`,
        `• اسم الحساب: ${gw.accountName || 'العالمية للتجارة'}`
      ];
      if (gw.accountNumber) lines.push(`• رقم الحساب: ${gw.accountNumber}`);
      if (gw.instructions) lines.push(gw.instructions);
      const buttons = [{ id: 'receipt_sent', title: 'أرسلت الإيصال' }];
      return { handled: true, replyText: lines.join('\n'), buttons };
    }
    if (id === 'receipt_sent') {
      return { handled: true, replyText: 'أرسل صورة الإيصال الآن' };
    }
    if (id.startsWith('receipt_upload:')) {
      const [, gateway, orderIdStr] = id.split(':');
      const orderId = Number(orderIdStr) || null;
      if (conversationId) {
        db.run('UPDATE conversations SET awaiting_receipt_gateway = ?, awaiting_receipt_order_id = ? WHERE id = ?', [gateway || 'kuraimi', orderId, Number(conversationId)]);
      }
      return { handled: true, replyText: `ممتاز! أرسل الآن صورة إيصال التحويل عبر ${gateway}${orderId ? ` للطلب #${orderId}` : ''} وسنراجعه فورًا.` };
    }
    return { handled: false };
  }

  /**
   * Pre-process an inbound WhatsApp message before AI reply.
   * Handles: STOP opt-out, referral code tracking, timestamps, sentiment/escalation,
   * interactive buttons, voice STT, image receipt/visual search, and bounded negotiation.
   */
  async function preProcessInbound({ channel, message, conversation, savedMessage }) {
    const phone = compliance.normalizePhone(message.from);
    const ts = now();

    // Track 24h window & waiting SLA timestamps
    if (conversation?.id) {
      db.run('UPDATE conversations SET last_inbound_at = ?, waiting_since = COALESCE(waiting_since, ?) WHERE id = ?', [ts, ts, conversation.id]);
    }

    // Referral code tracking
    if (message.referralCode) {
      sales.trackReferral({ code: message.referralCode, referredPhone: phone });
    }

    // Opt-out keyword interception
    if (compliance.isStopKeyword(message.text)) {
      compliance.setOptIn(phone, false, { source: 'webhook_keyword', reason: message.text });
      return { intercepted: true, replyText: 'تم إيقاف الرسائل التسويقية لك بناءً على طلبك. يمكنك مراسلتنا في أي وقت.' };
    }

    // Interactive button reply
    if (message.interactiveId) {
      const inter = await handleInteractiveAction({
        channel,
        phone,
        interactiveId: message.interactiveId,
        conversationId: conversation?.id || null
      });
      if (inter.handled) return { intercepted: true, replyText: inter.replyText, actionResult: inter.result };
    }

    // Sentiment & escalation
    const sentiment = experience.analyzeSentiment(message.text, conversation?.id || null);
    if (savedMessage?.id) experience.saveMessageSentiment(savedMessage.id, sentiment.sentiment);
    if (sentiment.shouldEscalate && conversation?.id) {
      messaging.handoff(conversation.id, sentiment.alert || '⚠️ عميل غاضب');
      const assigned = operations.autoAssignConversation(conversation.id);
      events?.emit?.('whatsapp.alert', { type: 'angry_customer', alert: '⚠️ عميل غاضب', conversationId: conversation.id, phone, assigned });
      return {
        intercepted: true,
        escalated: true,
        alert: sentiment.alert,
        assigned,
        replyText: 'نعتذر بشدة عن أي إزعاج واجهته. تم تحويل محادثتك فورًا لأحد موظفي خدمة العملاء لمتابعة طلبك بأولوية.'
      };
    }

    // Bounded negotiation check
    if (message.type === 'text' && conversation?.id) {
      const neg = experience.evaluateNegotiation({ conversationId: conversation.id, phone, text: message.text });
      if (neg.triggered) {
        if (neg.escalate) {
          messaging.handoff(conversation.id, `طلب خصم يتجاوز السقف (${neg.cap}%)`);
          operations.autoAssignConversation(conversation.id);
        }
        return { intercepted: true, replyText: neg.message, negotiation: neg };
      }
    }

    // Record FAQ candidate for frequent questions
    if (message.type === 'text' && message.text && message.text.length >= 12) {
      experience.recordFaqCandidate({ question: message.text, conversationId: conversation?.id || null });
    }

    // Voice STT placeholder/adapter
    if ((message.type === 'audio' || message.type === 'voice') && message.mediaId) {
      const voiceCfg = settings.get().voice;
      if (voiceCfg.enabled && voiceCfg.sttEnabled && channel) {
        const media = await sender.downloadMedia(channel, message.mediaId);
        if (media?.buffer) {
          const stt = await experience.transcribeAudio(media);
          if (stt.ok && stt.text) return { intercepted: false, overrideText: stt.text, stt };
        }
      }
    }

    // Auto-detect customer dialect & persist on existing preference profile
    if (message.type === 'text' && message.text) {
      const detected = localization.detectDialect(message.text);
      if (detected) {
        try {
          db.run('UPDATE customer_preferences SET preferred_dialect = ?, updated_at = ? WHERE phone = ?', [detected, ts, phone]);
        } catch { /* ignore */ }
      }
    }

    // Image receipt (either awaiting_receipt state with NO caption OR matching caption)
    if (message.type === 'image' && message.mediaId) {
      const caption = String(message.caption || '');
      const convState = conversation?.id
        ? db.get('SELECT awaiting_receipt_gateway, awaiting_receipt_order_id FROM conversations WHERE id = ?', [Number(conversation.id)])
        : null;
      const awaitingGateway = convState?.awaiting_receipt_gateway || null;
      const awaitingOrderId = convState?.awaiting_receipt_order_id || null;
      const hasReceiptCaption = /ايصال|إيصال|تحويل|حوالة|كريمي|امقي|أمقي|جوالي/.test(caption);
      if (awaitingGateway || hasReceiptCaption) {
        const gateway = awaitingGateway || (/كريمي/.test(caption) ? 'kuraimi' : /امقي|أمقي/.test(caption) ? 'amqi' : /جوالي/.test(caption) ? 'jawali' : 'bank');
        const ocrText = await localization.extractReceiptOcrText({ channel, mediaId: message.mediaId, caption });
        const receipt = await localization.submitPaymentReceipt({
          orderId: awaitingOrderId,
          customerPhone: phone,
          gateway,
          mediaId: message.mediaId,
          ocrText,
          channel
        });
        if (conversation?.id && awaitingGateway) {
          db.run('UPDATE conversations SET awaiting_receipt_gateway = NULL, awaiting_receipt_order_id = NULL WHERE id = ?', [Number(conversation.id)]);
        }
        return { intercepted: true, replyText: `تم استلام صورة الإيصال بنجاح (#${receipt.id}) وجاري مراجعته وتأكيد الطلب.`, receipt };
      }
    }

    return { intercepted: false, sentiment };
  }

  function recordAssistantResponse(conversationId) {
    if (!conversationId) return;
    db.run('UPDATE conversations SET first_response_at = COALESCE(first_response_at, ?), waiting_since = NULL WHERE id = ?', [now(), Number(conversationId)]);
  }

  return {
    settings,
    compliance,
    sender,
    sales,
    experience,
    operations,
    localization,
    parseWebhook: parseWhatsAppWebhookFull,
    getActiveCloudChannel,
    handleWebhookStatus,
    handleInteractiveAction,
    preProcessInbound,
    recordAssistantResponse
  };
}

module.exports = { createWhatsAppEngine };
