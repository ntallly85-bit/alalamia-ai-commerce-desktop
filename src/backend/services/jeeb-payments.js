'use strict';

// Phase 2 Task 3 — Jeeb wallet payment confirmation from Android notifications.
//
// Flow (owner clarification, 2026-12-31): payment is NOT taken inside WhatsApp.
// The bot instructs the customer to pay via Jeeb wallet at a specific point.
// When the Jeeb payment-arrival notification is read from the Android device
// (ingested via android-data), we match it against local order drafts that are
// `awaiting_payment`, transition the uniquely matched draft to `paid` through
// the guarded state machine from Task 2, then notify the customer on WhatsApp
// (in the conversation) and via FCM.
//
// Safety rules:
// - No live sends by default: WhatsApp/FCM notification dispatch is gated by
//   `notify` being provided AND `allowLiveNotify === true`. Otherwise the
//   intended notifications are recorded in the result as `dryRun` previews.
// - Ambiguous matches (0 or >1 candidates, or no extractable amount) never
//   change order state; they are recorded as `payment_needs_review` events.
// - Amount match is exact (after rounding to 2dp). Phone match, when a phone
//   can be extracted from the notification text, must also agree.

const JEEB_PACKAGES = new Set([
  'com.jeeb.wallet',
  'com.jeebpay.jeeb',
  'com.jeeb.jeeb'
]);

const JEEB_APP_HINTS = ['جيب', 'jeeb'];

function digitsOnly(value) {
  return String(value || '').replace(/\D+/g, '');
}

function last9Digits(value) {
  const digits = digitsOnly(value);
  return digits.length >= 9 ? digits.slice(-9) : digits;
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

// Extract a monetary amount from notification text, e.g.
// "تم استلام مبلغ 12,000 ريال" / "Received YER 12,000.00" / "12000 YER".
function extractAmount(text) {
  const raw = String(text || '');
  const patterns = [
    /(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*(?:ريال|ر\.ي|YER|SAR|USD|دولار)?/i
  ];
  for (const pattern of patterns) {
    const match = raw.match(pattern);
    if (match) {
      const value = Number(String(match[1]).replace(/,/g, ''));
      if (Number.isFinite(value) && value > 0) return round2(value);
    }
  }
  return null;
}

// Extract a Yemeni/international phone-like sequence if present in the text.
function extractPhone(text) {
  const matches = String(text || '').match(/\+?\d[\d\s-]{7,}\d/g) || [];
  for (const candidate of matches) {
    const digits = digitsOnly(candidate);
    if (digits.length >= 9 && digits.length <= 15) return digits;
  }
  return null;
}

function isJeebNotification(notification) {
  const pkg = String(notification?.packageName || notification?.package_name || '').toLowerCase();
  if (JEEB_PACKAGES.has(pkg)) return true;
  const appName = String(notification?.appName || notification?.app_name || '').toLowerCase();
  return JEEB_APP_HINTS.some((hint) => appName.includes(hint.toLowerCase()));
}

function paymentInstructionText({ point, total, currency } = {}) {
  const target = point ? `عبر النقطة: ${point}` : 'عبر نقطة الدفع المحددة';
  const amountLine = total != null ? `\nالمبلغ المطلوب: ${total} ${currency || 'YER'}` : '';
  return [
    'لإتمام دفع طلبك، يرجى الدفع عبر محفظة جيب (Jeeb Wallet).',
    `قم بالتحويل من محفظتك إلى ${target}، ثم أرسل إشعار الوصول أو أكمل الخطوات في التطبيق.${amountLine}`,
    'بعد وصول الدفعة إلينا سنؤكد طلبك فورًا هنا في المحادثة.'
  ].join('\n');
}

function paidConfirmationText({ total, currency } = {}) {
  const amountLine = total != null ? ` (${total} ${currency || 'YER'})` : '';
  return `تم استلام دفعتك عبر محفظة جيب بنجاح${amountLine}، وتم تأكيد طلبك. شكرًا لثقتك.`;
}

function createJeebPaymentsService({
  orderDrafts,
  messaging,
  channels,
  fcmSender,
  logs,
  events,
  jeebPoint = '',
  allowLiveNotify = false
} = {}) {
  if (!orderDrafts?.list || !orderDrafts?.markPaid || !orderDrafts?.recordInsight) {
    throw new Error('jeeb-payments requires orderDrafts with list/markPaid/recordInsight');
  }

  function findAwaitingByAmount(amount, phone) {
    const listed = orderDrafts.list({ status: 'awaiting_payment', limit: 200 });
    const all = Array.isArray(listed) ? listed : (listed?.items || []);
    const candidates = all.filter((draft) => round2(draft.total) === amount);
    if (!phone) return candidates;
    const last9 = last9Digits(phone);
    if (!last9) return candidates;
    return candidates.filter((draft) => last9Digits(draft.phone) === last9);
  }

  async function notifyPaid(draft, notification, amount) {
    const plan = {
      whatsapp: null,
      fcm: null,
      dryRun: allowLiveNotify !== true
    };
    const conversationId = draft.conversationId ?? null;
    const text = paidConfirmationText({ total: draft.total, currency: draft.currency });

    if (allowLiveNotify !== true) {
      plan.whatsapp = { wouldSend: true, conversationId, phone: draft.phone, text, mode: 'dry_run' };
      plan.fcm = { wouldSend: true, conversationId, phone: draft.phone, mode: 'dry_run' };
      return plan;
    }

    // Live path (only when explicitly enabled by the owner): WhatsApp message
    // in the customer's conversation + FCM. FCM sender itself still enforces
    // its own mock/dry_run/live gates.
    if (conversationId && messaging?.getConversation && channels?.sendText) {
      try {
        const conversation = messaging.getConversation(conversationId);
        const channel = conversation.channelId ? channels.getChannel?.(conversation.channelId) : null;
        if (channel) {
          const delivery = await channels.sendText(channel, conversation.customerPhone || draft.phone, text);
          plan.whatsapp = { sent: delivery?.sent === true, provider: delivery?.provider || null, conversationId };
          messaging.addMessage?.(conversationId, 'employee', text, { jeebPayment: true, draftId: draft.id, delivery });
        } else {
          plan.whatsapp = { sent: false, reason: 'no_channel', conversationId };
        }
      } catch (error) {
        plan.whatsapp = { sent: false, reason: 'send_failed', error: String(error?.message || error).slice(0, 200) };
        logs?.warn?.('jeeb_payments', 'تعذر إرسال تأكيد واتساب بعد دفع جيب', { draftId: draft.id, error: error.message });
      }
    }

    if (fcmSender?.send) {
      try {
        const fcmResult = fcmSender.send({
          approvalStatus: 'approved',
          title: 'تم تأكيد الدفع',
          body: text,
          data: { draftId: String(draft.id), type: 'jeeb_payment_paid' },
          audience: { customerIds: [] },
          tokenCount: 0
        }, { dryRun: true });
        plan.fcm = { mode: fcmResult?.mode || null, sendAttempted: fcmResult?.sendAttempted === true };
      } catch (error) {
        plan.fcm = { mode: 'error', error: String(error?.message || error).slice(0, 200) };
      }
    }
    return plan;
  }

  async function handleNotification(notification) {
    const summary = {
      jeeb: isJeebNotification(notification),
      amount: null,
      outcome: 'ignored_not_jeeb',
      draftId: null,
      notification: null
    };
    if (!summary.jeeb) return summary;

    const text = `${notification?.title || ''} ${notification?.text || ''}`.trim();
    const amount = extractAmount(text);
    summary.amount = amount;
    const phone = extractPhone(text);
    const meta = {
      packageName: notification?.packageName || notification?.package_name || null,
      appName: notification?.appName || notification?.app_name || null,
      amount,
      phoneLast9: phone ? last9Digits(phone) : null,
      source: 'android_notification'
    };

    if (amount == null) {
      summary.outcome = 'payment_needs_review';
      orderDrafts.recordInsight('payment_needs_review', { meta: { ...meta, reason: 'amount_not_extractable' } });
      return summary;
    }

    const candidates = findAwaitingByAmount(amount, phone);
    if (candidates.length !== 1) {
      summary.outcome = 'payment_needs_review';
      orderDrafts.recordInsight('payment_needs_review', {
        conversationId: candidates[0]?.conversationId ?? null,
        draftId: candidates.length === 1 ? candidates[0].id : null,
        meta: { ...meta, reason: candidates.length === 0 ? 'no_matching_awaiting_payment' : 'ambiguous_amount_match', candidateDraftIds: candidates.map((d) => d.id) }
      });
      return summary;
    }

    const draft = candidates[0];
    const updated = orderDrafts.markPaid(draft.id, {
      source: 'jeeb_android_notification',
      reason: `jeeb_notification amount=${amount}`
    });
    summary.outcome = 'paid';
    summary.draftId = updated.id;
    summary.notification = await notifyPaid(updated, notification, amount);
    events?.emit?.('payment.jeeb.paid', { draftId: updated.id, amount, dryRun: allowLiveNotify !== true });
    logs?.info?.('jeeb_payments', 'تأكيد دفعة جيب من إشعار أندرويد', { draftId: updated.id, amount, liveNotify: allowLiveNotify === true });
    return summary;
  }

  return {
    handleNotification,
    isJeebNotification,
    extractAmount,
    extractPhone,
    paymentInstructionText: (options = {}) => paymentInstructionText({ point: options.point || jeebPoint, total: options.total, currency: options.currency }),
    config: () => ({ jeebPoint: jeebPoint || null, allowLiveNotify: allowLiveNotify === true })
  };
}

module.exports = {
  createJeebPaymentsService,
  isJeebNotification,
  extractAmount,
  extractPhone,
  paymentInstructionText,
  paidConfirmationText,
  JEEB_PACKAGES
};
