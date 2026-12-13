'use strict';

const security = require('../security');
const { now } = require('../db');
const { badRequest, unauthorized } = require('../../shared/errors');

const MIN_TOKEN_LENGTH = 20;
const MAX_TOKEN_LENGTH = 4096;

function createAndroidPushTokenService({ db, logs, events }) {
  function normalize(token) {
    const value = String(token || '').trim();
    if (value.length < MIN_TOKEN_LENGTH || value.length > MAX_TOKEN_LENGTH) {
      throw badRequest('FCM Token غير صالح');
    }
    return value;
  }

  function activeDevice(deviceId) {
    const row = db.get('SELECT * FROM android_devices WHERE id = ?', [Number(deviceId)]);
    if (!row || row.status !== 'active' || row.approval_status !== 'approved') {
      throw unauthorized('الجهاز غير معتمد أو غير متاح');
    }
    return row;
  }

  function register(deviceId, token) {
    const device = activeDevice(deviceId);
    const value = normalize(token);
    const timestamp = now();
    const tokenHash = security.sha256(value);
    db.transaction(() => {
      db.run('DELETE FROM android_device_push_tokens WHERE token_hash = ? OR device_id = ?', [tokenHash, device.id]);
      db.run(
        'INSERT INTO android_device_push_tokens (device_id, provider, token_hash, created_at, updated_at) VALUES (?,?,?,?,?)',
        [device.id, 'fcm', tokenHash, timestamp, timestamp]
      );
    });
    logs?.info('android_push_tokens', 'تسجيل hash لـ FCM Token', { deviceId: device.id, provider: 'fcm' });
    events?.emit('android.device.push-token-registered', { deviceId: device.id });
    return { registered: true, provider: 'fcm' };
  }

  function remove(deviceId, token) {
    const device = activeDevice(deviceId);
    const value = normalize(token);
    const tokenHash = security.sha256(value);
    const existing = db.get('SELECT id FROM android_device_push_tokens WHERE device_id = ? AND token_hash = ?', [device.id, tokenHash]);
    db.run('DELETE FROM android_device_push_tokens WHERE device_id = ? AND token_hash = ?', [device.id, tokenHash]);
    const removed = !!existing;
    logs?.info('android_push_tokens', 'حذف hash لـ FCM Token', { deviceId: device.id, provider: 'fcm', removed });
    events?.emit('android.device.push-token-removed', { deviceId: device.id });
    return { removed, provider: 'fcm' };
  }

  function removeForDevice(deviceId) {
    db.run('DELETE FROM android_device_push_tokens WHERE device_id = ?', [Number(deviceId)]);
  }

  return { register, remove, removeForDevice };
}

module.exports = { createAndroidPushTokenService };
