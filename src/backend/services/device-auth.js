'use strict';

const { now } = require('../db');
const security = require('../security');
const { badRequest, unauthorized } = require('../../shared/errors');

function createDeviceAuthService({ db, config, logs, events }) {
  const sessionMinutes = Math.max(5, Number(config.server.deviceSessionMinutes) || 30);
  const heartbeatMinIntervalMs = Math.max(1, Number(config.server.heartbeatMinIntervalSec) || 10) * 1000;
  const lastHeartbeats = new Map();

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
      whatsappAccessibilityEnabled: Boolean(row.whatsapp_accessibility_enabled),
      whatsappAccessibilityPackage: row.whatsapp_accessibility_package || null,
      whatsappAccessibilitySeenAt: row.whatsapp_accessibility_seen_at || null,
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
    if (row.status !== 'active' || row.approval_status !== 'approved' || (!row.credential_hash && !row.device_key_fingerprint)) {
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

  function heartbeat(sessionToken, payload = {}) {
    const session = authenticateSession(sessionToken);
    const nowMs = Date.now();
    const last = lastHeartbeats.get(session.deviceId) || 0;
    if (nowMs - last < heartbeatMinIntervalMs) {
      const current = db.get('SELECT * FROM android_devices WHERE id = ?', [session.deviceId]);
      return { accepted: true, throttled: true, device: publicDevice(current) };
    }

    const appVersion = String(payload.appVersion || payload.app_version || '').trim().slice(0, 40) || null;
    const osVersion = String(payload.osVersion || payload.os_version || '').trim().slice(0, 80) || null;
    const accessibilityPackage = String(payload.whatsappAccessibilityPackage || '').trim();
    // واتساب العادي وأعمال كلاهما مقبولان لتقرير الحالة (الإرسال يتم من تطبيق الهاتف نفسه).
    const accessibilityEnabled = ['com.whatsapp.w4b', 'com.whatsapp'].includes(accessibilityPackage) && payload.whatsappAccessibilityEnabled === true;
    const timestamp = now();
    db.run(
      'UPDATE android_devices SET app_version = COALESCE(?, app_version), os_version = COALESCE(?, os_version), whatsapp_accessibility_enabled = ?, whatsapp_accessibility_package = ?, whatsapp_accessibility_seen_at = ?, last_seen_at = ?, updated_at = ? WHERE id = ?',
      [appVersion, osVersion, accessibilityEnabled ? 1 : 0, accessibilityPackage || null, timestamp, timestamp, timestamp, session.deviceId]
    );
    lastHeartbeats.set(session.deviceId, nowMs);
    const current = db.get('SELECT * FROM android_devices WHERE id = ?', [session.deviceId]);
    return { accepted: true, throttled: false, device: publicDevice(current) };
  }

  function revokeSessions(deviceId) {
    db.run('DELETE FROM android_device_sessions WHERE device_id = ?', [Number(deviceId)]);
    events?.emit('android.device.sessions-revoked', { deviceId: Number(deviceId) });
  }

  function cleanupSessions() {
    db.run('DELETE FROM android_device_sessions WHERE expires_at < ?', [now()]);
  }

  return { authenticate, authenticateSession, renew, logout, heartbeat, revokeSessions, cleanupSessions };
}

module.exports = { createDeviceAuthService };
