'use strict';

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

function createAuthService({ db, config, logs, events }) {
  const sessionHours = config.server.sessionHours || 12;

  function login(username, password, meta = {}) {
    if (!username || !password) throw badRequest('اسم المستخدم وكلمة المرور مطلوبان');
    const employee = db.get('SELECT * FROM employees WHERE username = ?', [String(username).trim().toLowerCase()]);
    if (!employee || employee.status !== 'active' || !security.verifyPassword(password, employee.password_hash)) {
      logs?.warn('auth', 'محاولة تسجيل دخول فاشلة', { username, ip: meta.ip });
      throw new AppError(ERROR_CODES.UNAUTHORIZED, 'اسم المستخدم أو كلمة المرور غير صحيحة', 401);
    }
    const token = security.newToken();
    const expiresAt = new Date(Date.now() + sessionHours * 3600 * 1000).toISOString();
    db.run(
      'INSERT INTO sessions (employee_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?,?,?,?,?)',
      [employee.id, security.sha256(token), now(), expiresAt, now()]
    );
    db.run('UPDATE employees SET last_login_at = ? WHERE id = ?', [now(), employee.id]);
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

  function changePassword(employeeId, currentPassword, newPassword) {
    if (!newPassword || String(newPassword).length < 8) throw badRequest('كلمة المرور الجديدة يجب أن تكون 8 أحرف على الأقل');
    const employee = db.get('SELECT * FROM employees WHERE id = ?', [employeeId]);
    if (!employee) throw unauthorized();
    if (!security.verifyPassword(currentPassword, employee.password_hash)) {
      throw new AppError(ERROR_CODES.VALIDATION, 'كلمة المرور الحالية غير صحيحة', 400);
    }
    db.run('UPDATE employees SET password_hash = ? WHERE id = ?', [security.hashPassword(newPassword), employeeId]);
    db.run('DELETE FROM sessions WHERE employee_id = ?', [employeeId]);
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

  function permissionsFor(employee) {
    return employee ? permissionsForRole(employee.role) : [];
  }

  return { login, authenticate, logout, changePassword, requirePermission, cleanupSessions, publicEmployee, permissionsFor };
}

module.exports = { createAuthService, publicEmployee };
