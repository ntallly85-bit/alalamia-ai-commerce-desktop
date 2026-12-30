'use strict';

const crypto = require('crypto');

const DIACRITICS_RE = /[\u064B-\u065F\u0670\u0640]/g;
const PUNCTUATION_RE = /[^\p{L}\p{N}\s]/gu;

const BLACKLIST_PATTERNS = [
  /شكو[ىي]/i,
  /استرجاع/i,
  /مشكلة|مشكله/i,
  /خطأ|خطا/i,
  /كلمة\s*مرور|كلمه\s*مرور|password/i,
  /بيانات\s*بطاقة|بيانات\s*بطاقه|بطاقة\s*ائتمان|card\s*number/i,
  /(?:طلب|طلبي|اوردر|order)\s*(?:رقم|#|no\.?|id)?\s*\d{3,}/i,
  /#\d{3,}/
];

function normalizeQuestion(text) {
  return String(text || '')
    .toLowerCase()
    .replace(DIACRITICS_RE, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(PUNCTUATION_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hashQuestion(text) {
  const normalized = normalizeQuestion(text);
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function isBlacklisted(text) {
  const raw = String(text || '');
  const norm = normalizeQuestion(raw);
  return BLACKLIST_PATTERNS.some((re) => re.test(raw) || re.test(norm));
}

module.exports = { normalizeQuestion, hashQuestion, isBlacklisted };
