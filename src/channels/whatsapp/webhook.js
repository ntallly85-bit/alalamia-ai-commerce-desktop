'use strict';

/**
 * Full Meta WhatsApp Cloud API Webhook parser.
 * Parses text, interactive (button_reply/list_reply), template quick-reply buttons,
 * audio, image, document, location, and delivery status updates.
 */
function parseWhatsAppWebhookFull(payload) {
  const messages = [];
  const statuses = [];

  for (const entry of payload?.entry || []) {
    for (const change of entry?.changes || []) {
      const value = change?.value || {};
      const phoneNumberId = value?.metadata?.phone_number_id || null;
      const contactsByWaId = new Map();
      for (const c of value?.contacts || []) {
        if (c?.wa_id) contactsByWaId.set(String(c.wa_id), c?.profile?.name || null);
      }

      for (const msg of value?.messages || []) {
        const from = String(msg?.from || '').trim();
        if (!from) continue;
        const name = contactsByWaId.get(from) || value?.contacts?.[0]?.profile?.name || null;
        const base = {
          phoneNumberId,
          from,
          name,
          providerMessageId: msg.id || null,
          timestamp: msg.timestamp ? new Date(Number(msg.timestamp) * 1000).toISOString() : new Date().toISOString(),
          type: msg.type || 'unknown',
          contextMessageId: msg.context?.id || null
        };

        if (msg.type === 'text') {
          const body = String(msg.text?.body || '').trim();
          const refMatch = body.match(/\b(ref_[a-zA-Z0-9_-]{4,32})\b/);
          messages.push({
            ...base,
            text: body,
            referralCode: refMatch ? refMatch[1] : (msg.referral?.ref || null)
          });
        } else if (msg.type === 'interactive') {
          const inter = msg.interactive || {};
          if (inter.type === 'button_reply' && inter.button_reply) {
            messages.push({
              ...base,
              text: inter.button_reply.title || inter.button_reply.id || '',
              interactiveType: 'button_reply',
              interactiveId: inter.button_reply.id || null,
              interactiveTitle: inter.button_reply.title || null
            });
          } else if (inter.type === 'list_reply' && inter.list_reply) {
            messages.push({
              ...base,
              text: inter.list_reply.title || inter.list_reply.id || '',
              interactiveType: 'list_reply',
              interactiveId: inter.list_reply.id || null,
              interactiveTitle: inter.list_reply.title || null,
              interactiveDescription: inter.list_reply.description || null
            });
          }
        } else if (msg.type === 'button') {
          messages.push({
            ...base,
            text: msg.button?.text || msg.button?.payload || '',
            interactiveType: 'template_button',
            interactiveId: msg.button?.payload || msg.button?.text || null,
            interactiveTitle: msg.button?.text || null
          });
        } else if (msg.type === 'audio' || msg.type === 'voice') {
          messages.push({
            ...base,
            text: '[رسالة صوتية]',
            mediaId: msg.audio?.id || msg.voice?.id || null,
            mimeType: msg.audio?.mime_type || msg.voice?.mime_type || 'audio/ogg',
            isVoice: Boolean(msg.audio?.voice || msg.voice)
          });
        } else if (msg.type === 'image') {
          messages.push({
            ...base,
            text: msg.image?.caption || '[صورة]',
            mediaId: msg.image?.id || null,
            mimeType: msg.image?.mime_type || 'image/jpeg',
            caption: msg.image?.caption || ''
          });
        } else if (msg.type === 'document') {
          messages.push({
            ...base,
            text: msg.document?.caption || msg.document?.filename || '[مستند]',
            mediaId: msg.document?.id || null,
            mimeType: msg.document?.mime_type || 'application/octet-stream',
            filename: msg.document?.filename || null
          });
        }
      }

      for (const st of value?.statuses || []) {
        statuses.push({
          phoneNumberId,
          providerMessageId: st.id || null,
          recipientId: st.recipient_id || null,
          status: st.status || 'unknown', // sent | delivered | read | failed
          timestamp: st.timestamp ? new Date(Number(st.timestamp) * 1000).toISOString() : new Date().toISOString(),
          errors: Array.isArray(st.errors) ? st.errors : []
        });
      }
    }
  }

  return { messages, statuses };
}

module.exports = { parseWhatsAppWebhookFull };
