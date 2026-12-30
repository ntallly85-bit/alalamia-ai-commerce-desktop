'use strict';

const crypto = require('crypto');
const security = require('../backend/security');

const SETTING_TELEGRAM = 'monitoring.telegram_config';

function fallbackKey() {
  return crypto.createHash('sha256').update('alalamia-local-monitoring-key').digest();
}

function createNotifier({ db, machineKey = null, fetchImpl = global.fetch, logs = null } = {}) {
  const encKey = machineKey || fallbackKey();

  function configureTelegram({ botToken, chatId, enabled = true } = {}) {
    if (!db) return false;
    const encryptedToken = botToken ? security.encryptSecret(String(botToken), encKey) : null;
    const payload = {
      enabled: Boolean(enabled),
      chatId: String(chatId || '').trim(),
      botTokenEnc: encryptedToken
    };
    db.setSetting(SETTING_TELEGRAM, JSON.stringify(payload), true);
    return true;
  }

  function getTelegramConfig() {
    if (!db) return { enabled: false, chatId: '', botToken: null };
    const raw = db.getSetting(SETTING_TELEGRAM);
    if (!raw) return { enabled: false, chatId: '', botToken: null };
    try {
      const parsed = JSON.parse(raw);
      const botToken = parsed.botTokenEnc ? security.decryptSecret(parsed.botTokenEnc, encKey) : null;
      return { enabled: Boolean(parsed.enabled && parsed.chatId && botToken), chatId: parsed.chatId || '', botToken };
    } catch {
      return { enabled: false, chatId: '', botToken: null };
    }
  }

  async function notify({ rule, message } = {}) {
    const channels = [];
    if (rule?.in_app_enabled) channels.push('in_app');
    if (rule?.telegram_enabled) {
      const tg = getTelegramConfig();
      if (tg.enabled && typeof fetchImpl === 'function') {
        try {
          const url = `https://api.telegram.org/bot${encodeURIComponent(tg.botToken)}/sendMessage`;
          const res = await fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: tg.chatId, text: `[${rule.severity?.toUpperCase() || 'ALERT'}] ${message}` }),
            signal: AbortSignal.timeout(4000)
          });
          if (res?.ok) channels.push('telegram');
        } catch (error) {
          logs?.warn?.('monitoring', 'تعذر إرسال تنبيه تيليجرام', { error: error.message });
        }
      }
    }
    return channels;
  }

  return { configureTelegram, getTelegramConfig, notify };
}

module.exports = { createNotifier };
