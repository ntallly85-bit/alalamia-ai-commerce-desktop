'use strict';

const ERROR_CODES = Object.freeze({
  VALIDATION: 'VALIDATION_ERROR',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  RATE_LIMITED: 'RATE_LIMITED',
  UPSTREAM_UNAVAILABLE: 'UPSTREAM_UNAVAILABLE',
  UPSTREAM_AUTH: 'UPSTREAM_AUTH_ERROR',
  UPSTREAM_TIMEOUT: 'UPSTREAM_TIMEOUT',
  BRIDGE_DISABLED: 'BRIDGE_DISABLED',
  BRIDGE_REPLAY: 'BRIDGE_REPLAY_DETECTED',
  BRIDGE_CONFIG: 'BRIDGE_NOT_CONFIGURED',
  STORE_SECRET_UNREADABLE: 'STORE_SECRET_UNREADABLE',
  INTERNAL: 'INTERNAL_ERROR'
});

class AppError extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function badRequest(message, details) {
  return new AppError(ERROR_CODES.VALIDATION, message, 400, details);
}

function unauthorized(message = 'يجب تسجيل الدخول') {
  return new AppError(ERROR_CODES.UNAUTHORIZED, message, 401);
}

function forbidden(message = 'لا تملك صلاحية تنفيذ هذا الإجراء') {
  return new AppError(ERROR_CODES.FORBIDDEN, message, 403);
}

function notFound(message = 'العنصر غير موجود') {
  return new AppError(ERROR_CODES.NOT_FOUND, message, 404);
}

function conflict(message = 'تعارض في البيانات') {
  return new AppError(ERROR_CODES.CONFLICT, message, 409);
}

module.exports = {
  ERROR_CODES,
  AppError,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  conflict
};
