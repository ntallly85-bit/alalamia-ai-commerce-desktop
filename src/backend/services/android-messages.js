'use strict';

const { now } = require('../db');
const { badRequest } = require('../../shared/errors');

const CLIENT_MESSAGE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function createAndroidMessagesService({ db, messaging, logs }) {
  function send(deviceSession, conversationId, payload = {}) {
    const clientMessageId = String(payload.clientMessageId || payload.client_message_id || '').trim();
    const text = String(payload.text || '').trim();
    if (!CLIENT_MESSAGE_ID.test(clientMessageId)) throw badRequest('clientMessageId مطلوب وبصيغة غير صالحة');
    if (!text || text.length > 10000) throw badRequest('نص الرسالة مطلوب وبحد أقصى 10000 حرف');

    const existing = db.get(
      'SELECT response FROM android_write_idempotency WHERE device_id = ? AND client_message_id = ?',
      [deviceSession.deviceId, clientMessageId]
    );
    if (existing) {
      return { ...safeJson(existing.response), duplicate: true };
    }

    const message = messaging.addMessage(Number(conversationId), 'user', text, {
      source: 'android',
      deviceId: deviceSession.deviceId,
      clientMessageId
    });
    const response = { message, duplicate: false };
    db.run(
      'INSERT INTO android_write_idempotency (device_id, client_message_id, response, created_at) VALUES (?,?,?,?)',
      [deviceSession.deviceId, clientMessageId, JSON.stringify(response), now()]
    );
    logs?.info('android_messages', 'رسالة Android جديدة', {
      deviceId: deviceSession.deviceId,
      conversationId: Number(conversationId),
      clientMessageId
    });
    return response;
  }

  function safeJson(value) {
    try { return JSON.parse(value); } catch { return { message: null }; }
  }

  return { send };
}

module.exports = { createAndroidMessagesService };
