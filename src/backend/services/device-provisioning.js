'use strict';

const crypto = require('crypto');
const { now } = require('../db');
const security = require('../security');
const { AppError, ERROR_CODES, badRequest, unauthorized, conflict } = require('../../shared/errors');

const INSTALL_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const REFRESH_PREFIX = 'ALALAMIA-REFRESH-V1';
const MAX_PUBLIC_KEY_BYTES = 4096;
const DEVICE_SCOPES = ['device.data.write', 'device.sync.read', 'device.commands.read'];
// Two physical phones sharing one install id (cloned firmware/ROM images with a duplicated
// ANDROID_ID, a copied app backup, or an app cloner) would otherwise silently overwrite each
// other's refresh token and sessions, so only one of them could stay connected at a time.
const DEVICE_ID_CONFLICT = 'DEVICE_ID_CONFLICT';

/** Strips IPv4-mapped prefixes, brackets and zone ids so addresses compare reliably. */
function normalizeIp(value) {
  let ip = String(value || '').trim();
  if (ip.startsWith('[')) ip = ip.slice(1, ip.indexOf(']') === -1 ? undefined : ip.indexOf(']'));
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  const zone = ip.indexOf('%');
  if (zone !== -1) ip = ip.slice(0, zone);
  return ip.toLowerCase();
}

function isStableAndroidDeviceId(value) {
  return String(value || '').startsWith('android-');
}

function isPrivateIp(value) {
  const ip = normalizeIp(value);
  if (!ip) return false;
  // Loopback can be the apparent source of an HTTPS reverse proxy (for example,
  // Tailscale Serve). It is not proof that the original Android client is on LAN.
  if (ip === '::1' || ip === 'localhost' || ip === '127.0.0.1') return false;
  const v4 = ip.split('.');
  if (v4.length === 4 && v4.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) {
    const [a, b] = v4.map(Number);
    return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  }
  if (ip.includes(':')) {
    // IPv6 unique-local (fc00::/7) and link-local (fe80::/10)
    return ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb');
  }
  return false;
}

function createDeviceProvisioningService({ db, config, logs, events }) {
  const settings = () => config.androidConnection?.zeroTouch || {};
  const accessMinutes = () => Math.max(5, Number(settings().accessTokenMinutes) || 60);
  const refreshDays = () => Math.max(1, Number(settings().refreshTokenDays) || 90);
  const challengeSeconds = () => Math.max(15, Number(settings().challengeSeconds) || 60);
  const registrationHits = new Map();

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
      paired: Boolean(row.credential_hash),
      autoApproved: Boolean(row.auto_approved),
      keyFingerprint: row.device_key_fingerprint,
      keyAlgorithm: row.device_key_algorithm,
      lastIp: row.last_ip,
      provisionedAt: row.provisioned_at,
      scopes: row.scopes ? String(row.scopes).split(',').filter(Boolean) : [],
      pairingExpiresAt: row.pairing_expires_at,
      registeredAt: row.registered_at,
      lastSeenAt: row.last_seen_at,
      lastSyncAt: row.last_sync_at,
      revokedAt: row.revoked_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  function getRow(id) {
    return db.get('SELECT * FROM android_devices WHERE id = ?', [Number(id)]);
  }

  function getByUuid(deviceUuid) {
    return db.get('SELECT * FROM android_devices WHERE device_uuid = ?', [String(deviceUuid || '').trim()]);
  }

  function resolveClient(req) {
    const remote = normalizeIp(req?.socket?.remoteAddress || req?.connection?.remoteAddress || '');
    const trustedProxies = Array.isArray(settings().trustedProxies) ? settings().trustedProxies.map(normalizeIp) : [];
    const viaTrustedProxy = Boolean(settings().trustProxy) && trustedProxies.includes(remote);
    if (viaTrustedProxy) {
      const forwarded = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
      if (forwarded) return { ip: normalizeIp(forwarded), viaTrustedProxy };
    }
    return { ip: remote, viaTrustedProxy };
  }

  function parsePublicKey(base64) {
    const value = String(base64 || '').trim();
    if (!value || value.length > MAX_PUBLIC_KEY_BYTES * 2) throw badRequest('المفتاح العام للجهاز مطلوب');
    let der;
    try { der = Buffer.from(value, 'base64'); } catch { throw badRequest('المفتاح العام غير صالح'); }
    if (!der.length || der.length > MAX_PUBLIC_KEY_BYTES) throw badRequest('المفتاح العام غير صالح');
    let keyObject;
    try {
      keyObject = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    } catch {
      throw badRequest('المفتاح العام غير صالح');
    }
    if (keyObject.asymmetricKeyType !== 'ec' || keyObject.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
      throw badRequest('يجب أن يكون المفتاح EC P-256');
    }
    return { keyObject, fingerprint: crypto.createHash('sha256').update(der).digest('hex') };
  }

  function validate(payload = {}) {
    const installId = String(payload.installId || payload.install_id || payload.deviceUuid || payload.device_uuid || '').trim();
    const deviceName = String(payload.deviceName || payload.device_name || '').trim();
    if (!INSTALL_ID_PATTERN.test(installId)) throw badRequest('معرّف التثبيت مطلوب وبصيغة غير صالحة');
    if (!deviceName || deviceName.length > 160) throw badRequest('اسم الجهاز مطلوب وبحد أقصى 160 حرفًا');
    if (payload.platform && String(payload.platform).toLowerCase() !== 'android') throw badRequest('المنصة يجب أن تكون Android');
    return {
      installId,
      deviceName,
      appVersion: String(payload.appVersion || payload.app_version || '').trim().slice(0, 40) || null,
      osVersion: String(payload.osVersion || payload.os_version || '').trim().slice(0, 80) || null,
      publicKey: payload.publicKey || payload.devicePublicKey || payload.device_public_key
    };
  }

  function exceededRegistrationRate(ip) {
    const limit = Math.max(1, Number(settings().registrationsPerHourPerIp) || 20);
    const windowMs = 60 * 60 * 1000;
    const at = Date.now();
    const recent = (registrationHits.get(ip) || []).filter((stamp) => at - stamp < windowMs);
    if (recent.length >= limit) {
      registrationHits.set(ip, recent);
      return true;
    }
    recent.push(at);
    registrationHits.set(ip, recent);
    return false;
  }

  function devicesFromIp(ip) {
    return db.get(
      "SELECT COUNT(*) AS n FROM android_devices WHERE last_ip = ? AND status != 'revoked' AND created_at > ?",
      [ip, new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()]
    ).n;
  }

  function autoApprovalReason() {
    const mode = String(settings().mode || 'auto-lan');
    if (settings().enabled === false) return 'zero-touch-disabled';
    if (mode === 'manual') return 'manual-approval-required';
    return null;
  }

  function shouldAutoApprove(trusted, ip) {
    if (autoApprovalReason()) return false;
    const mode = String(settings().mode || 'auto-lan');
    if (mode === 'auto-any') return true;
    if (!trusted) return false;
    const limit = Math.max(1, Number(settings().maxDevicesPerIp) || 5);
    return devicesFromIp(ip) < limit;
  }

  function issueTokens(row) {
    const accessToken = security.newToken();
    const accessExpiresAt = new Date(Date.now() + accessMinutes() * 60 * 1000).toISOString();
    db.run(
      'INSERT INTO android_device_sessions (device_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?,?,?,?,?)',
      [row.id, security.sha256(accessToken), now(), accessExpiresAt, now()]
    );
    const refreshToken = security.newToken();
    const refreshExpiresAt = new Date(Date.now() + refreshDays() * 24 * 60 * 60 * 1000).toISOString();
    db.run('UPDATE android_devices SET refresh_token_hash = ?, refresh_expires_at = ?, updated_at = ? WHERE id = ?',
      [security.sha256(refreshToken), refreshExpiresAt, now(), row.id]);
    return { accessToken, accessTokenExpiresAt: accessExpiresAt, refreshToken, refreshExpiresAt };
  }

  function approveAutomatically(row, ip) {
    const timestamp = now();
    db.run(
      "UPDATE android_devices SET status='active', approval_status='approved', auto_approved=1, provisioned_at=COALESCE(provisioned_at, ?), revoked_at=NULL, updated_at=? WHERE id=?",
      [timestamp, timestamp, row.id]
    );
    logs?.info('android_provisioning', 'اعتماد تلقائي لجهاز Android وفق سياسة الشبكة الموثوقة', { id: row.id, ip });
    events?.emit('android.device.provisioned', publicDevice(getRow(row.id)));
    return getRow(row.id);
  }

  function provision(payload, context = {}) {
    const input = validate(payload);
    const key = parsePublicKey(input.publicKey);
    const ip = normalizeIp(context.ip);
    const trusted = Boolean(context.viaTrustedProxy) || isPrivateIp(ip);
    const timestamp = now();
    let row = getByUuid(input.installId);

    if (row) {
      if (row.status === 'revoked') throw conflict('هذا الجهاز محظور. أعد تثبيت التطبيق أو سجّل جهازًا جديدًا.');
      const keyChanged = row.device_key_fingerprint && !security.safeEqual(row.device_key_fingerprint, key.fingerprint);
      if (keyChanged && !isStableAndroidDeviceId(input.installId)) {
        logs?.warn('android_provisioning', 'محاولة إعادة تسجيل بمفتاح مختلف', { id: row.id, ip });
        throw conflict('معرّف التثبيت مسجل بمفتاح جهاز آخر');
      }
      if (keyChanged) {
        // A different key for a device that was active moments ago from another address is not
        // a reinstall; it is a second phone presenting the same install id.
        const graceMs = Math.max(0, Number(settings().keyRotationGraceMinutes ?? 10)) * 60 * 1000;
        const lastSeenMs = row.last_seen_at ? new Date(row.last_seen_at).getTime() : 0;
        const lastIp = normalizeIp(row.last_ip);
        const activeElsewhere = isStableAndroidDeviceId(input.installId)
          && Boolean(lastIp) && Boolean(ip) && lastIp !== ip && Date.now() - lastSeenMs < graceMs;
        if (activeElsewhere) {
          logs?.warn('android_provisioning', 'معرّف الجهاز مستخدم من هاتف آخر نشط مؤخرًا', { id: row.id, lastIp, ip });
          throw new AppError(DEVICE_ID_CONFLICT, 'معرّف الجهاز مستخدم حاليًا من هاتف آخر. سيعيد التطبيق إنشاء هوية جديدة لهذا الهاتف.', 409);
        }
        // Reinstalling the same signed Android app creates a new Keystore key. Keep the
        // device row and its approval/sync scope, but invalidate credentials from the old install.
        db.run('DELETE FROM android_device_sessions WHERE device_id = ?', [row.id]);
        db.run('DELETE FROM android_device_challenges WHERE device_id = ?', [row.id]);
        db.run("UPDATE android_commands SET status='cancelled', finished_at=?, error=? WHERE device_id=? AND status IN ('queued','delivered')",
          [timestamp, 'أُلغي بعد إعادة تثبيت تطبيق Android وتدوير مفتاح الجهاز', row.id]);
      }
      db.run(
        'UPDATE android_devices SET device_name=?, app_version=?, os_version=?, device_public_key=?, device_key_algorithm=?, device_key_fingerprint=?, credential_hash=CASE WHEN ? THEN NULL ELSE credential_hash END, refresh_token_hash=CASE WHEN ? THEN NULL ELSE refresh_token_hash END, refresh_expires_at=CASE WHEN ? THEN NULL ELSE refresh_expires_at END, command_secret=CASE WHEN ? THEN NULL ELSE command_secret END, last_ip=?, last_seen_at=?, updated_at=? WHERE id=?',
        [input.deviceName, input.appVersion, input.osVersion, String(input.publicKey).trim(), 'ES256', key.fingerprint,
          keyChanged ? 1 : 0, keyChanged ? 1 : 0, keyChanged ? 1 : 0, keyChanged ? 1 : 0,
          ip, timestamp, timestamp, row.id]
      );
      row = getRow(row.id);
    } else {
      if (exceededRegistrationRate(ip)) {
        throw new AppError(ERROR_CODES.RATE_LIMITED, 'عدد محاولات التسجيل كبير، حاول لاحقًا', 429);
      }
      const auto = shouldAutoApprove(trusted, ip);
      db.run(
        `INSERT INTO android_devices
          (device_uuid, device_name, platform, app_version, os_version, device_public_key, device_key_algorithm, device_key_fingerprint,
           status, approval_status, auto_approved, provisioned_at, last_ip, scopes, registered_at, last_seen_at, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [input.installId, input.deviceName, 'android', input.appVersion, input.osVersion, String(input.publicKey).trim(), 'ES256', key.fingerprint,
          auto ? 'active' : 'pending', auto ? 'approved' : 'pending', auto ? 1 : 0, auto ? timestamp : null, ip, 'device',
          timestamp, timestamp, timestamp, timestamp]
      );
      row = getRow(db.lastId());
      logs?.info('android_provisioning', auto ? 'تسجيل جهاز Android واعتماده تلقائيًا' : 'تسجيل جهاز Android بانتظار الاعتماد', { id: row.id, ip });
      events?.emit('android.device.registered', publicDevice(row));
    }

    if (row.approval_status !== 'approved') {
      if (shouldAutoApprove(trusted, ip)) row = approveAutomatically(row, ip);
      else {
        return {
          device: publicDevice(row),
          requiresApproval: true,
          reason: autoApprovalReason() || (trusted ? 'device-limit-reached' : 'untrusted-network'),
          scopes: []
        };
      }
    }

    const tokens = issueTokens(row);
    return { device: publicDevice(getRow(row.id)), requiresApproval: false, scopes: DEVICE_SCOPES, ...tokens };
  }

  function challenge(payload = {}) {
    const deviceUuid = String(payload.deviceUuid || payload.device_uuid || payload.installId || '').trim();
    const row = getByUuid(deviceUuid);
    if (!row || row.status === 'revoked') throw unauthorized('الجهاز غير معروف أو محظور');
    const nonce = crypto.randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + challengeSeconds() * 1000).toISOString();
    db.run('INSERT INTO android_device_challenges (device_id, nonce_hash, created_at, expires_at) VALUES (?,?,?,?)',
      [row.id, security.sha256(nonce), now(), expiresAt]);
    db.run('DELETE FROM android_device_challenges WHERE expires_at < ?', [now()]);
    return { nonce, expiresAt, algorithm: 'ES256', messagePrefix: REFRESH_PREFIX };
  }

  function verifySignature(publicKey, message, signature) {
    const der = Buffer.from(String(publicKey || ''), 'base64');
    const keyObject = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    return crypto.verify('sha256', Buffer.from(message, 'utf8'), keyObject, Buffer.from(String(signature || ''), 'base64'));
  }

  function refresh(payload = {}) {
    const deviceUuid = String(payload.deviceUuid || payload.device_uuid || '').trim();
    const refreshToken = String(payload.refreshToken || payload.refresh_token || '');
    const nonce = String(payload.nonce || '');
    const signature = String(payload.signature || '');
    if (!deviceUuid || !refreshToken || !nonce || !signature) throw badRequest('بيانات التجديد غير مكتملة');

    const row = getByUuid(deviceUuid);
    const validToken = row && row.status === 'active' && row.approval_status === 'approved' && row.refresh_token_hash
      && security.safeEqual(row.refresh_token_hash, security.sha256(refreshToken));
    if (!validToken) {
      logs?.warn('android_provisioning', 'فشل تجديد توكن جهاز', { deviceUuid });
      throw unauthorized('جلسة التجديد غير صالحة');
    }
    if (!row.refresh_expires_at || new Date(row.refresh_expires_at).getTime() < Date.now()) {
      db.run('UPDATE android_devices SET refresh_token_hash=NULL, refresh_expires_at=NULL WHERE id=?', [row.id]);
      throw unauthorized('انتهت صلاحية جلسة التجديد');
    }
    if (!row.device_public_key) throw unauthorized('الجهاز بلا مفتاح مسجل');

    const stored = db.get('SELECT * FROM android_device_challenges WHERE nonce_hash = ? AND device_id = ?', [security.sha256(nonce), row.id]);
    if (!stored || stored.used_at) throw unauthorized('تحدي غير صالح');
    if (new Date(stored.expires_at).getTime() < Date.now()) {
      db.run('DELETE FROM android_device_challenges WHERE id = ?', [stored.id]);
      throw unauthorized('انتهت صلاحية التحدي');
    }
    db.run('UPDATE android_device_challenges SET used_at = ? WHERE id = ?', [now(), stored.id]);

    const message = `${REFRESH_PREFIX}|${deviceUuid}|${nonce}`;
    const verified = runCatching(() => verifySignature(row.device_public_key, message, signature));
    if (!verified) {
      logs?.warn('android_provisioning', 'توقيع تجديد غير صالح', { id: row.id });
      throw unauthorized('توقيع الجهاز غير صالح');
    }

    const tokens = issueTokens(row);
    events?.emit('android.device.token-refreshed', publicDevice(getRow(row.id)));
    return { device: publicDevice(getRow(row.id)), scopes: DEVICE_SCOPES, ...tokens };
  }

  function runCatching(fn) {
    try { return fn() === true; } catch { return false; }
  }

  function revokeFor(deviceId) {
    db.run('UPDATE android_devices SET refresh_token_hash=NULL, refresh_expires_at=NULL WHERE id=?', [Number(deviceId)]);
    db.run('DELETE FROM android_device_challenges WHERE device_id = ?', [Number(deviceId)]);
  }

  function cleanup() {
    db.run('DELETE FROM android_device_challenges WHERE expires_at < ?', [now()]);
  }

  return { provision, challenge, refresh, revokeFor, cleanup, resolveClient, publicDevice };
}

module.exports = { createDeviceProvisioningService, isPrivateIp, normalizeIp, DEVICE_ID_CONFLICT };
