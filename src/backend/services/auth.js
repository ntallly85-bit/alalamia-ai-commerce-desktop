'use strict';

const fs = require('fs');
const path = require('path');
const { now } = require('../db');
const security = require('../security');
const { roleHasPermission, permissionsForRole } = require('../../shared/permissions');
const { AppError, ERROR_CODES, badRequest, unauthorized } = require('../../shared/errors');

function publicEmployee(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    username: row.username,
    role: row.role,
    status: row.status,
    phone: row.phone,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at
  };
}

function createAuthService({ db, config, logs, events, key, dataDir }) {
  const sessionHours = config.server.sessionHours || 12;

  function clearInitialPasswordFile() {
    if (!dataDir) return;
    try {
      fs.rmSync(path.join(dataDir, 'INITIAL_ADMIN_PASSWORD.txt'), { force: true });
    } catch (error) {
      logs?.warn('auth', 'تعذر حذف ملف كلمة المرور الأولية', { error: error.message });
    }
  }

  function login(username, password, meta = {}) {
    if (!username || !password) throw badRequest('اسم المستخدم وكلمة المرور مطلوبان');
    const employee = db.get('SELECT * FROM employees WHERE username = ?', [String(username).trim().toLowerCase()]);
    if (!employee || employee.status !== 'active' || !security.verifyPassword(password, employee.password_hash)) {
      logs?.warn('auth', 'محاولة تسجيل دخول فاشلة', { username, ip: meta.ip });
      throw new AppError(ERROR_CODES.UNAUTHORIZED, 'اسم المستخدم أو كلمة المرور غير صحيحة', 401);
    }
    if (employee.totp_enabled && !security.verifyTotp(decryptTotp(employee.totp_secret), meta.totpCode)) {
      throw new AppError('TOTP_REQUIRED', 'رمز المصادقة الثنائية غير صحيح أو مطلوب', 401);
    }
    const token = security.newToken();
    const expiresAt = new Date(Date.now() + sessionHours * 3600 * 1000).toISOString();
    db.run(
      'INSERT INTO sessions (employee_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?,?,?,?,?)',
      [employee.id, security.sha256(token), now(), expiresAt, now()]
    );
    db.run('UPDATE employees SET last_login_at = ? WHERE id = ?', [now(), employee.id]);
    clearInitialPasswordFile();
    logs?.info('auth', 'تسجيل دخول ناجح', { employeeId: employee.id });
    events?.emit('auth.login', { employeeId: employee.id });
    return { token, expiresAt, user: publicEmployee(employee) };
  }

  function authenticate(token) {
    if (!token) throw unauthorized();
    const row = db.get(
      `SELECT s.id AS session_id, s.expires_at, e.*
       FROM sessions s JOIN employees e ON e.id = s.employee_id
       WHERE s.token_hash = ?`,
      [security.sha256(token)]
    );
    if (!row) throw unauthorized('جلسة غير صالحة');
    if (new Date(row.expires_at).getTime() < Date.now()) {
      db.run('DELETE FROM sessions WHERE id = ?', [row.session_id]);
      throw unauthorized('انتهت صلاحية الجلسة');
    }
    if (row.status !== 'active') throw unauthorized('الحساب معطّل');
    db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', [now(), row.session_id]);
    return publicEmployee(row);
  }

  function logout(token) {
    if (!token) return;
    db.run('DELETE FROM sessions WHERE token_hash = ?', [security.sha256(token)]);
  }

  function revokeAllSessions(employeeId) {
    if (!employeeId) throw unauthorized();
    db.run('DELETE FROM sessions WHERE employee_id = ?', [employeeId]);
    logs?.info('auth', 'إبطال جميع جلسات الموظف', { employeeId });
    return { revoked: true };
  }

  function changePassword(employeeId, currentPassword, newPassword) {
    if (!newPassword || String(newPassword).length < 8) throw badRequest('كلمة المرور الجديدة يجب أن تكون 8 أحرف على الأقل');
    const employee = db.get('SELECT * FROM employees WHERE id = ?', [employeeId]);
    if (!employee) throw unauthorized();
    if (!security.verifyPassword(currentPassword, employee.password_hash)) {
      throw new AppError(ERROR_CODES.VALIDATION, 'كلمة المرور الحالية غير صحيحة', 400);
    }
    db.run('UPDATE employees SET password_hash = ? WHERE id = ?', [security.hashPassword(newPassword), employeeId]);
    db.run('DELETE FROM sessions WHERE employee_id = ?', [employeeId]);
    clearInitialPasswordFile();
    logs?.info('auth', 'تم تغيير كلمة المرور', { employeeId });
  }

  function requirePermission(employee, permission) {
    if (!employee) throw unauthorized();
    if (!roleHasPermission(employee.role, permission)) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'لا تملك صلاحية تنفيذ هذا الإجراء', 403);
    }
  }

  function cleanupSessions() {
    db.run('DELETE FROM sessions WHERE expires_at < ?', [now()]);
  }

  function getTotpStatus(employeeId) {
    const employee = db.get('SELECT totp_enabled FROM employees WHERE id = ?', [employeeId]);
    if (!employee) throw unauthorized();
    return { enabled: !!employee.totp_enabled };
  }

  function setupTotp(employeeId, password) {
    const employee = db.get('SELECT username, password_hash FROM employees WHERE id = ?', [employeeId]);
    if (!employee || !security.verifyPassword(password || '', employee.password_hash)) {
      throw new AppError(ERROR_CODES.VALIDATION, 'كلمة المرور الحالية غير صحيحة', 400);
    }
    const secret = security.generateTotpSecret();
    db.run('UPDATE employees SET totp_secret = ?, totp_enabled = 0 WHERE id = ?', [encryptTotp(secret), employeeId]);
    logs?.info('auth', 'إنشاء إعداد مصادقة ثنائية', { employeeId });
    return { secret, issuer: 'Alalamia AI Commerce System', account: employee.username };
  }

  function enableTotp(employeeId, code) {
    const employee = db.get('SELECT totp_secret FROM employees WHERE id = ?', [employeeId]);
    if (!employee?.totp_secret || !security.verifyTotp(decryptTotp(employee.totp_secret), code)) {
      throw new AppError(ERROR_CODES.VALIDATION, 'رمز المصادقة الثنائية غير صحيح', 400);
    }
    db.run('UPDATE employees SET totp_enabled = 1 WHERE id = ?', [employeeId]);
    logs?.info('auth', 'تفعيل المصادقة الثنائية', { employeeId });
    return { enabled: true };
  }

  function disableTotp(employeeId, code, password) {
    const employee = db.get('SELECT * FROM employees WHERE id = ?', [employeeId]);
    const valid = employee && (security.verifyPassword(password || '', employee.password_hash)
      || security.verifyTotp(decryptTotp(employee.totp_secret), code));
    if (!valid) throw new AppError(ERROR_CODES.VALIDATION, 'كلمة المرور أو رمز المصادقة الثنائية غير صحيح', 400);
    db.run('UPDATE employees SET totp_secret = NULL, totp_enabled = 0 WHERE id = ?', [employeeId]);
    logs?.info('auth', 'تعطيل المصادقة الثنائية', { employeeId });
    return { enabled: false };
  }

  function encryptTotp(secret) { return key ? security.encryptSecret(secret, key) : secret; }
  function decryptTotp(secret) { return key ? security.decryptSecret(secret, key) : secret; }

  function permissionsFor(employee) {
    return employee ? permissionsForRole(employee.role) : [];
  }

  return { login, authenticate, logout, revokeAllSessions, changePassword, requirePermission, cleanupSessions, publicEmployee, permissionsFor,
    getTotpStatus, setupTotp, enableTotp, disableTotp };
}

module.exports = { createAuthService, publicEmployee };
