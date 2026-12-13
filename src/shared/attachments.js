'use strict';

const ALLOWED = Object.freeze({
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
  'application/pdf': ['.pdf'],
  'text/plain': ['.txt']
});
const MAX_BYTES = 10 * 1024 * 1024;

function validateAttachment({ name, mimeType, size }) {
  const filename = String(name || '').trim();
  const mime = String(mimeType || '').toLowerCase().split(';')[0];
  const bytes = Number(size);
  if (!filename || !mime || !Number.isFinite(bytes) || bytes < 0) return { valid: false, reason: 'بيانات المرفق غير مكتملة' };
  if (!ALLOWED[mime]) return { valid: false, reason: 'نوع المرفق غير مسموح' };
  if (bytes > MAX_BYTES) return { valid: false, reason: 'حجم المرفق يتجاوز 10MB' };
  const dot = filename.lastIndexOf('.');
  const extension = dot >= 0 ? filename.slice(dot).toLowerCase() : '';
  if (!ALLOWED[mime].includes(extension)) return { valid: false, reason: 'امتداد الملف لا يطابق نوعه' };
  return { valid: true, mimeType: mime, size: bytes, extension };
}

module.exports = { ALLOWED, MAX_BYTES, validateAttachment };
