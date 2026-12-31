'use strict';

const crypto = require('crypto');
const security = require('../security');
const { now } = require('../db');
const appVersion = require('./app-version');
const { badRequest, notFound, conflict, unauthorized } = require('../../shared/errors');

const UUID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
// A short, single-use pairing code carries the approval decision from the dashboard
// to the phone. The long-lived credential never has to be transcribed by hand.
const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIRING_CODE_LENGTH = 8;
const PAIRING_TTL_MS = 10 * 60 * 1000;

function generatePairingCode() {
  const bytes = crypto.randomBytes(PAIRING_CODE_LENGTH);
  let raw = '';
  for (let i = 0; i < PAIRING_CODE_LENGTH; i += 1) raw += PAIRING_ALPHABET[bytes[i] % PAIRING_ALPHABET.length];
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

function normalizePairingCode(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

// Presence is derived for display only: a device that heartbeated within the
// window below is shown as online. It never gates sync or commands.
const ONLINE_WINDOW_MS = 120 * 1000;

function derivePresence(row, nowMs = Date.now()) {
  if (!row.last_seen_at) return 'never_seen';
  const seenMs = Date.parse(row.last_seen_at);
  if (!Number.isFinite(seenMs)) return 'unknown';
  return nowMs - seenMs <= ONLINE_WINDOW_MS ? 'online' : 'offline';
}

function createDeviceService({ db, logs, events, deviceAuth, pushTokens, autoApprove = false }) {
  function publicDevice(row) {
    return {
      id: row.id,
      deviceUuid: row.device_uuid,
      deviceName: row.device_name,
      platform: row.platform,
      appVersion: row.app_version,
      // توافق إصدار التطبيق مع قدرات الخادم (مثال: إرسال واتساب من الهاتف).
      capabilities: {
        whatsappSend: {
          supported: appVersion.supports(row.app_version, appVersion.minVersionFor('device.send_whatsapp')),
          minAppVersion: appVersion.minVersionFor('device.send_whatsapp')
        }
      },
      osVersion: row.os_version,
      status: row.status,
      approvalStatus: row.approval_status,
      paired: Boolean(row.credential_hash),
      autoApproved: Boolean(row.auto_approved),
      keyFingerprint: row.device_key_fingerprint,
      keyAlgorithm: row.device_key_algorithm,
      lastIp: row.last_ip,
      provisionedAt: row.provisioned_at,
      scopes: row.scopes ? String(row.scopes).split(',').filter(Boolean) : [],
      syncScope: row.sync_scope === 'all' ? 'all' : 'own',
      pairingExpiresAt: row.pairing_expires_at,
      registeredAt: row.registered_at,
      lastSeenAt: row.last_seen_at,
      lastSyncAt: row.last_sync_at,
      // Phase 2 Task 4 (read-only status page data): derived presence plus
      // whether an FCM push token is registered. Token hashes are never exposed.
      presence: derivePresence(row),
      pushTokenRegistered: Boolean(
        db.get('SELECT id FROM android_device_push_tokens WHERE device_id = ? LIMIT 1', [row.id])
      ),
      whatsappAccessibilityEnabled: Boolean(row.whatsapp_accessibility_enabled),
      whatsappAccessibilityPackage: row.whatsapp_accessibility_package || null,
      whatsappAccessibilitySeenAt: row.whatsapp_accessibility_seen_at || null,
      revokedAt: row.revoked_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  function getRow(id) {
    const row = db.get('SELECT * FROM android_devices WHERE id = ?', [Number(id)]);
    if (!row) throw notFound('جهاز Android غير موجود');
    return row;
  }

  function validateRegistration(payload = {}) {
    const deviceUuid = String(payload.deviceUuid || payload.device_uuid || '').trim();
    const deviceName = String(payload.deviceName || payload.device_name || '').trim();
    if (!UUID_PATTERN.test(deviceUuid)) throw badRequest('معرّف الجهاز مطلوب وبصيغة غير صالحة');
    if (!deviceName || deviceName.length > 160) throw badRequest('اسم الجهاز مطلوب وبحد أقصى 160 حرفًا');
    if (payload.platform && String(payload.platform).toLowerCase() !== 'android') throw badRequest('المنصة يجب أن تكون Android');
    return {
      deviceUuid,
      deviceName,
      appVersion: String(payload.appVersion || payload.app_version || '').trim().slice(0, 40) || null,
      osVersion: String(payload.osVersion || payload.os_version || '').trim().slice(0, 80) || null,
      publicKey: String(payload.devicePublicKey || payload.device_public_key || '').trim().slice(0, 4096) || null
    };
  }

  function register(payload) {
    const input = validateRegistration(payload);
    const timestamp = now();
    let created = false;
    let device;
    db.transaction(() => {
      const before = db.get('SELECT id FROM android_devices WHERE device_uuid = ?', [input.deviceUuid]);
      if (!before) {
        db.run(`INSERT OR IGNORE INTO android_devices
          (device_uuid, device_name, platform, app_version, os_version, device_public_key, status, approval_status, registered_at, last_seen_at, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          [input.deviceUuid, input.deviceName, 'android', input.appVersion, input.osVersion, input.publicKey, 'pending', 'pending', timestamp, timestamp, timestamp, timestamp]);
        created = Number(db.get('SELECT changes() AS count')?.count || 0) === 1;
      }
      device = getRow(db.get('SELECT id FROM android_devices WHERE device_uuid = ?', [input.deviceUuid]).id);
      if (device.status === 'revoked') throw conflict('اعتماد هذا الجهاز مبطل، ويجب تسجيل جهاز جديد');
      if (!created) {
        db.run(`UPDATE android_devices SET device_name=?, app_version=?, os_version=?, device_public_key=?, last_seen_at=?, updated_at=? WHERE id=?`,
          [input.deviceName, input.appVersion, input.osVersion, input.publicKey, timestamp, timestamp, device.id]);
        device = getRow(device.id);
      }
    });
    if (created) {
      logs.info('android_devices', autoApprove ? 'تسجيل واعتماد جهاز Android تلقائيًا وفق السياسة' : 'تسجيل جهاز Android جديد بانتظار الموافقة', { id: device.id, deviceUuid: input.deviceUuid });
      events.emit('android.device.registered', publicDevice(device));
    }
    if (autoApprove) {
      const approvedRow = markApproved(device, { id: null, type: 'auto-policy' });
      const credential = issueCredential(approvedRow);
      return { device: publicDevice(getRow(device.id)), credential, requiresApproval: false };
    }
    return { device: publicDevice(device), credential: null, requiresApproval: true };
  }

  function list({ status, approvalStatus } = {}) {
    const where = [];
    const params = [];
    if (status) { where.push('status = ?'); params.push(String(status)); }
    if (approvalStatus) { where.push('approval_status = ?'); params.push(String(approvalStatus)); }
    return db.all(`SELECT * FROM android_devices ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC`, params).map(publicDevice);
  }

  function get(id) { return publicDevice(getRow(id)); }


  function setSyncScope(id, scope, actor) {
    const value = String(scope || '').trim().toLowerCase();
    if (!['own', 'all'].includes(value)) throw badRequest('نطاق المزامنة يجب أن يكون own أو all');
    const row = getRow(id);
    db.run('UPDATE android_devices SET sync_scope = ?, updated_at = ? WHERE id = ?', [value, now(), row.id]);
    logs.info('android_devices', 'تغيير نطاق مزامنة الجهاز', { id: row.id, scope: value, by: actor?.id });
    events.emit('android.device.updated', publicDevice(getRow(row.id)));
    return publicDevice(getRow(row.id));
  }

  function markApproved(row, actor) {
    const timestamp = now();
    db.run("UPDATE android_devices SET status='active', approval_status='approved', revoked_at=NULL, updated_at=? WHERE id=?",
      [timestamp, row.id]);
    deviceAuth?.revokeSessions(row.id);
    const updated = getRow(row.id);
    logs.info('android_devices', 'اعتماد جهاز Android', { id: row.id, by: actor?.id });
    events.emit('android.device.updated', publicDevice(updated));
    return updated;
  }

  function issueCredential(row) {
    const credential = security.newToken();
    db.run("UPDATE android_devices SET status='active', approval_status='approved', credential_hash=?, pairing_code_hash=NULL, pairing_expires_at=NULL, revoked_at=NULL, updated_at=? WHERE id=?",
      [security.sha256(credential), now(), row.id]);
    deviceAuth?.revokeSessions(row.id);
    logs.info('android_devices', 'إصدار اعتماد جهاز Android', { id: row.id });
    return credential;
  }

  function issuePairingCode(row) {
    const code = generatePairingCode();
    const expiresAt = new Date(Date.now() + PAIRING_TTL_MS).toISOString();
    db.run('UPDATE android_devices SET credential_hash=NULL, pairing_code_hash=?, pairing_expires_at=?, updated_at=? WHERE id=?',
      [security.sha256(normalizePairingCode(code)), expiresAt, now(), row.id]);
    return { code, expiresAt };
  }

  function approve(id, actor) {
    const row = getRow(id);
    if (row.status === 'revoked') throw conflict('لا يمكن اعتماد جهاز مبطل');
    const approvedRow = markApproved(row, actor);
    const { code, expiresAt } = issuePairingCode(approvedRow);
    return { device: publicDevice(getRow(row.id)), pairingCode: code, pairingExpiresAt: expiresAt };
  }

  /** Redeems a one-time pairing code for the long-lived device credential. */
  function pair(deviceUuid, pairingCode) {
    const row = db.get('SELECT * FROM android_devices WHERE device_uuid = ?', [String(deviceUuid || '').trim()]);
    if (!row || !row.pairing_code_hash) throw unauthorized('كود الاقتران غير صالح');
    if (row.status !== 'active' || row.approval_status !== 'approved') throw unauthorized('الجهاز غير معتمد');
    if (!row.pairing_expires_at || new Date(row.pairing_expires_at).getTime() < Date.now()) {
      db.run('UPDATE android_devices SET pairing_code_hash=NULL, pairing_expires_at=NULL WHERE id=?', [row.id]);
      throw unauthorized('انتهت صلاحية كود الاقتران');
    }
    const normalized = normalizePairingCode(pairingCode);
    if (!normalized || !security.safeEqual(row.pairing_code_hash, security.sha256(normalized))) {
      logs.warn('android_devices', 'كود اقتران غير صالح', { id: row.id });
      throw unauthorized('كود الاقتران غير صالح');
    }
    const credential = issueCredential(row);
    events.emit('android.device.paired', publicDevice(getRow(row.id)));
    return { device: publicDevice(getRow(row.id)), credential };
  }

  function setStatus(id, status, actor) {
    if (!['active', 'disabled'].includes(status)) throw badRequest('حالة الجهاز غير صالحة');
    const row = getRow(id);
    if (row.status === 'revoked') throw conflict('لا يمكن تعديل جهاز مبطل');
    const updatedAt = now();
    db.run('UPDATE android_devices SET status=?, updated_at=? WHERE id=?', [status, updatedAt, row.id]);
    if (status === 'disabled') deviceAuth?.revokeSessions(row.id);
    const updated = getRow(row.id);
    logs.info('android_devices', status === 'active' ? 'تفعيل جهاز Android' : 'تعطيل جهاز Android', { id: row.id, by: actor?.id });
    events.emit('android.device.updated', publicDevice(updated));
    return publicDevice(updated);
  }

  function revoke(id, actor) {
    const row = getRow(id);
    const updatedAt = now();
    db.run('UPDATE android_devices SET status=?, approval_status=?, credential_hash=NULL, refresh_token_hash=NULL, refresh_expires_at=NULL, revoked_at=?, updated_at=? WHERE id=?',
      ['revoked', 'revoked', updatedAt, updatedAt, row.id]);
    db.run('DELETE FROM android_device_challenges WHERE device_id = ?', [row.id]);
    deviceAuth?.revokeSessions(row.id);
    pushTokens?.removeForDevice(row.id);
    const updated = getRow(row.id);
    logs.info('android_devices', 'إبطال اعتماد جهاز Android', { id: row.id, by: actor?.id });
    events.emit('android.device.updated', publicDevice(updated));
    return publicDevice(updated);
  }

  return { register, list, get, approve, pair, setStatus, revoke,
    setSyncScope
  };
}

module.exports = { createDeviceService, derivePresence, ONLINE_WINDOW_MS };
