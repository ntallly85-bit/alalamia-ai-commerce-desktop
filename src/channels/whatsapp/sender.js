'use strict';

const { now } = require('../../backend/db');
const { AppError, ERROR_CODES } = require('../../shared/errors');
const { GRAPH_VERSION } = require('./constants');

function createWhatsAppSender({ db, compliance, logs, fetchImpl = global.fetch }) {
  function recordEvent({ providerMessageId, conversationId = null, phone, eventType, templateName = null, payload = {} }) {
    try {
      db.run(
        `INSERT INTO whatsapp_message_events (provider_message_id, conversation_id, phone, event_type, template_name, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [providerMessageId || null, conversationId, compliance.normalizePhone(phone), eventType, templateName, JSON.stringify(payload || {}), now()]
      );
    } catch { /* non-blocking telemetry */ }
  }

  async function postGraph(channel, body, { category = 'service', messageType = 'text', conversationId = null, templateName = null } = {}) {
    const cfg = channel?.config || {};
    if (!cfg.phoneNumberId || !cfg.accessToken) {
      throw new AppError(ERROR_CODES.BRIDGE_CONFIG, 'بيانات WhatsApp Cloud غير مكتملة', 503);
    }
    const to = compliance.normalizePhone(body.to);
    const check = compliance.canSend({ phone: to, messageType, category });
    if (!check.allowed) {
      recordEvent({ conversationId, phone: to, eventType: `blocked_${check.reason}`, templateName, payload: { messageType, category } });
      return { sent: false, blocked: true, reason: check.reason, provider: 'whatsapp_cloud' };
    }

    const res = await fetchImpl(`https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(cfg.phoneNumberId)}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.accessToken}`
      },
      body: JSON.stringify({ ...body, messaging_product: 'whatsapp', to }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      logs?.error?.('whatsapp_sender', 'فشل إرسال رسالة WhatsApp Cloud', { status: res.status, error: data?.error?.message, messageType });
      recordEvent({ conversationId, phone: to, eventType: 'failed', templateName, payload: { status: res.status, error: data?.error?.message } });
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, data?.error?.message || 'فشل إرسال الرسالة', 502);
    }
    const messageId = data?.messages?.[0]?.id || null;
    recordEvent({ providerMessageId: messageId, conversationId, phone: to, eventType: 'sent', templateName, payload: { messageType, category } });
    return { sent: true, provider: 'whatsapp_cloud', messageId };
  }

  async function sendText(channel, to, text, opts = {}) {
    return postGraph(channel, {
      to,
      type: 'text',
      text: { preview_url: false, body: String(text || '').slice(0, 4096) }
    }, { ...opts, messageType: 'text' });
  }

  async function sendTemplate(channel, to, { name, languageCode = 'ar', components = [], category = 'utility', conversationId = null }) {
    return postGraph(channel, {
      to,
      type: 'template',
      template: {
        name: String(name),
        language: { code: String(languageCode) },
        components: Array.isArray(components) ? components : []
      }
    }, { category, messageType: 'template', conversationId, templateName: name });
  }

  async function sendInteractiveButtons(channel, to, { bodyText, buttons = [], headerText = null, footerText = null, conversationId = null }) {
    const cleanButtons = buttons.slice(0, 3).map((btn, idx) => ({
      type: 'reply',
      reply: {
        id: String(btn.id || `btn_${idx}`).slice(0, 256),
        title: String(btn.title || '').slice(0, 20)
      }
    }));
    const interactive = {
      type: 'button',
      body: { text: String(bodyText || '').slice(0, 1024) },
      action: { buttons: cleanButtons }
    };
    if (headerText) interactive.header = { type: 'text', text: String(headerText).slice(0, 60) };
    if (footerText) interactive.footer = { type: 'text', text: String(footerText).slice(0, 60) };
    return postGraph(channel, { to, type: 'interactive', interactive }, { category: 'service', messageType: 'interactive', conversationId });
  }

  async function sendInteractiveList(channel, to, { bodyText, buttonText = 'عرض الخيارات', sections = [], headerText = null, footerText = null, conversationId = null }) {
    const interactive = {
      type: 'list',
      body: { text: String(bodyText || '').slice(0, 1024) },
      action: {
        button: String(buttonText).slice(0, 20),
        sections: sections.slice(0, 10)
      }
    };
    if (headerText) interactive.header = { type: 'text', text: String(headerText).slice(0, 60) };
    if (footerText) interactive.footer = { type: 'text', text: String(footerText).slice(0, 60) };
    return postGraph(channel, { to, type: 'interactive', interactive }, { category: 'service', messageType: 'interactive', conversationId });
  }

  async function sendImage(channel, to, { link, caption = '', conversationId = null }) {
    return postGraph(channel, {
      to,
      type: 'image',
      image: { link: String(link), caption: String(caption || '').slice(0, 1024) }
    }, { category: 'service', messageType: 'image', conversationId });
  }

  async function sendAudio(channel, to, { link, conversationId = null }) {
    return postGraph(channel, {
      to,
      type: 'audio',
      audio: { link: String(link) }
    }, { category: 'service', messageType: 'audio', conversationId });
  }

  async function downloadMedia(channel, mediaId) {
    const cfg = channel?.config || {};
    if (!cfg.accessToken || !mediaId) return null;
    const metaRes = await fetchImpl(`https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(mediaId)}`, {
      headers: { Authorization: `Bearer ${cfg.accessToken}` },
      signal: AbortSignal.timeout(15000)
    });
    if (!metaRes.ok) return null;
    const meta = await metaRes.json().catch(() => ({}));
    if (!meta?.url) return null;
    const binRes = await fetchImpl(meta.url, {
      headers: { Authorization: `Bearer ${cfg.accessToken}` },
      signal: AbortSignal.timeout(30000)
    });
    if (!binRes.ok) return null;
    const buffer = Buffer.from(await binRes.arrayBuffer());
    return { buffer, mimeType: meta.mime_type || 'application/octet-stream', fileSize: buffer.length };
  }

  return {
    recordEvent,
    sendText,
    sendTemplate,
    sendInteractiveButtons,
    sendInteractiveList,
    sendImage,
    sendAudio,
    downloadMedia
  };
}

module.exports = { createWhatsAppSender };
