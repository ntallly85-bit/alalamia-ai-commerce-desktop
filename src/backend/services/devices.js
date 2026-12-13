'use strict';

const security = require('../security');
const { now } = require('../db');
const { badRequest, notFound, conflict } = require('../../shared/errors');

const UUID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

function createDeviceService({ db, logs, events, deviceAuth, pushTokens, autoApprove = false }) {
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
    const existing = db.get('SELECT * FROM android_devices WHERE device_uuid = ?', [input.deviceUuid]);
    const timestamp = now();
    if (existing) {
      if (existing.status === 'revoked') throw conflict('اعتماد هذا الجهاز مبطل، ويجب تسجيل جهاز جديد');
      db.run(`UPDATE android_devices SET device_name=?, app_version=?, os_version=?, device_public_key=?, last_seen_at=?, updated_at=? WHERE id=?`,
        [input.deviceName, input.appVersion, input.osVersion, input.publicKey, timestamp, timestamp, existing.id]);
      const current = getRow(existing.id);
      if (autoApprove && current.approval_status === 'pending') {
        const approved = approve(current.id, { id: null, type: 'auto-policy' });
        return { device: approved.device, credential: approved.credential, requiresApproval: false };
      }
      return { device: publicDevice(current), credential: null, requiresApproval: current.approval_status !== 'approved' };
    }
    db.run(`INSERT INTO android_devices
      (device_uuid, device_name, platform, app_version, os_version, device_public_key, status, approval_status, registered_at, last_seen_at, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [input.deviceUuid, input.deviceName, 'android', input.appVersion, input.osVersion, input.publicKey, 'pending', 'pending', timestamp, timestamp, timestamp, timestamp]);
    let device = getRow(db.lastId());
    logs.info('android_devices', autoApprove ? 'تسجيل واعتماد جهاز Android تلقائيًا وفق السياسة' : 'تسجيل جهاز Android جديد بانتظار الموافقة', { id: device.id, deviceUuid: input.deviceUuid });
    events.emit('android.device.registered', publicDevice(device));
    if (autoApprove) {
      const approved = approve(device.id, { id: null, type: 'auto-policy' });
      return { device: approved.device, credential: approved.credential, requiresApproval: false };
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

  function approve(id, actor) {
    const row = getRow(id);
    if (row.status === 'revoked') throw conflict('لا يمكن اعتماد جهاز مبطل');
    const credential = security.newToken();
    const timestamp = now();
    db.run('UPDATE android_devices SET status=?, approval_status=?, credential_hash=?, revoked_at=NULL, updated_at=? WHERE id=?',
      ['active', 'approved', security.sha256(credential), timestamp, row.id]);
    deviceAuth?.revokeSessions(row.id);
    const updated = getRow(row.id);
    logs.info('android_devices', 'اعتماد جهاز Android', { id: row.id, by: actor?.id });
    events.emit('android.device.updated', publicDevice(updated));
    return { device: publicDevice(updated), credential };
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
    db.run('UPDATE android_devices SET status=?, approval_status=?, credential_hash=NULL, revoked_at=?, updated_at=? WHERE id=?',
      ['revoked', 'revoked', updatedAt, updatedAt, row.id]);
    deviceAuth?.revokeSessions(row.id);
    pushTokens?.removeForDevice(row.id);
    const updated = getRow(row.id);
    logs.info('android_devices', 'إبطال اعتماد جهاز Android', { id: row.id, by: actor?.id });
    events.emit('android.device.updated', publicDevice(updated));
    return publicDevice(updated);
  }

  return { register, list, get, approve, setStatus, revoke };
}

module.exports = { createDeviceService };
