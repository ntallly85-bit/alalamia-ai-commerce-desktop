'use strict';

const { now } = require('../db');
const security = require('../security');
const { badRequest, unauthorized } = require('../../shared/errors');

function createDeviceAuthService({ db, config, logs, events }) {
  const sessionMinutes = Math.max(5, Number(config.server.deviceSessionMinutes) || 30);

  function sessionExpiry() {
    return new Date(Date.now() + sessionMinutes * 60 * 1000).toISOString();
  }

  function publicDevice(row) {
    return {
      id: row.id,
      deviceUuid: row.device_uuid,
      deviceName: row.device_name,
      platform: row.platform,
      appVersion: row.app_version,
      osVersion: row.os_version,
      status: row.status,
      approvalStatus: row.approval_status,
      registeredAt: row.registered_at,
      lastSeenAt: row.last_seen_at,
      lastSyncAt: row.last_sync_at,
      revokedAt: row.revoked_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  function issueSession(device) {
    const token = security.newToken();
    const expiresAt = sessionExpiry();
    db.run(
      'INSERT INTO android_device_sessions (device_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?,?,?,?,?)',
      [device.id, security.sha256(token), now(), expiresAt, now()]
    );
    return { token, expiresAt };
  }

  function authenticate(deviceUuid, credential) {
    const normalizedUuid = String(deviceUuid || '').trim();
    const suppliedCredential = String(credential || '');
    if (!normalizedUuid || !suppliedCredential) throw badRequest('معرّف الجهاز والاعتماد مطلوبان');

    const row = db.get('SELECT * FROM android_devices WHERE device_uuid = ?', [normalizedUuid]);
    const valid = row && row.status === 'active' && row.approval_status === 'approved' && row.credential_hash
      && security.safeEqual(row.credential_hash, security.sha256(suppliedCredential));
    if (!valid) {
      logs?.warn('android_device_auth', 'فشل اعتماد جهاز Android', { deviceUuid: normalizedUuid });
      throw unauthorized('اعتماد الجهاز غير صالح أو الجهاز غير متاح');
    }

    const session = issueSession(row);
    logs?.info('android_device_auth', 'إنشاء جلسة جهاز Android', { deviceId: row.id });
    events?.emit('android.device.authenticated', { deviceId: row.id });
    return { device: publicDevice(row), ...session };
  }

  function authenticateSession(token) {
    if (!token) throw unauthorized('جلسة الجهاز مطلوبة');
    const row = db.get(
      `SELECT s.id AS session_id, s.expires_at, d.*
       FROM android_device_sessions s JOIN android_devices d ON d.id = s.device_id
       WHERE s.token_hash = ?`,
      [security.sha256(token)]
    );
    if (!row) throw unauthorized('جلسة الجهاز غير صالحة');
    if (new Date(row.expires_at).getTime() < Date.now()) {
      db.run('DELETE FROM android_device_sessions WHERE id = ?', [row.session_id]);
      throw unauthorized('انتهت صلاحية جلسة الجهاز');
    }
    if (row.status !== 'active' || row.approval_status !== 'approved' || !row.credential_hash) {
      db.run('DELETE FROM android_device_sessions WHERE id = ?', [row.session_id]);
      throw unauthorized('الجهاز معطل أو مبطل');
    }
    db.run('UPDATE android_device_sessions SET last_seen_at = ? WHERE id = ?', [now(), row.session_id]);
    return { sessionId: row.session_id, device: publicDevice(row), deviceId: row.id };
  }

  function renew(deviceId, sessionToken) {
    const session = authenticateSession(sessionToken);
    if (session.deviceId !== Number(deviceId)) throw unauthorized('جلسة الجهاز لا تطابق الجهاز المطلوب');
    const row = db.get('SELECT * FROM android_devices WHERE id = ?', [Number(deviceId)]);
    if (!row || row.status !== 'active' || row.approval_status !== 'approved') throw unauthorized('الجهاز غير متاح');

    const credential = security.newToken();
    const timestamp = now();
    const nextSession = db.transaction(() => {
      db.run('UPDATE android_devices SET credential_hash = ?, updated_at = ? WHERE id = ?', [security.sha256(credential), timestamp, row.id]);
      db.run('DELETE FROM android_device_sessions WHERE device_id = ?', [row.id]);
      return issueSession({ id: row.id });
    });
    const updated = db.get('SELECT * FROM android_devices WHERE id = ?', [row.id]);
    logs?.info('android_device_auth', 'تجديد اعتماد جهاز Android', { deviceId: row.id });
    events?.emit('android.device.credential-renewed', { deviceId: row.id });
    return { device: publicDevice(updated), credential, ...nextSession };
  }

  function logout(token) {
    if (!token) return { ok: true };
    db.run('DELETE FROM android_device_sessions WHERE token_hash = ?', [security.sha256(token)]);
    return { ok: true };
  }

  function revokeSessions(deviceId) {
    db.run('DELETE FROM android_device_sessions WHERE device_id = ?', [Number(deviceId)]);
  }

  function cleanupSessions() {
    db.run('DELETE FROM android_device_sessions WHERE expires_at < ?', [now()]);
  }

  return { authenticate, authenticateSession, renew, logout, revokeSessions, cleanupSessions };
}

module.exports = { createDeviceAuthService };
