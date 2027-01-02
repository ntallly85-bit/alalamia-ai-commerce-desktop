'use strict';

const { AppError, ERROR_CODES } = require('../../shared/errors');
const { now } = require('../db');

const CATEGORIES = ['product', 'policy', 'faq', 'ordering', 'shipping', 'payment', 'usage', 'contra', 'general'];
const STATUSES = ['draft', 'published', 'archived'];

function badRequest(message) {
  return new AppError(ERROR_CODES.VALIDATION, message, 400);
}

function parseJsonArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((v) => String(v));
  try {
    const parsed = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return String(value).split(/[,،]/).map((v) => v.trim()).filter(Boolean);
  }
}

function toJsonArray(value) {
  if (value === undefined || value === null || value === '') return null;
  const arr = parseJsonArray(Array.isArray(value) ? JSON.stringify(value) : value);
  return arr.length ? JSON.stringify(arr) : null;
}

function normalizeText(text) {
  return String(text || '')
    .replace(/[ً-ٟ]/g, '')
    .replace(/[إأآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function tokensOf(text) {
  return normalizeText(text).split(/[^a-z0-9\u0600-\u06FF]+/).filter((t) => t.length > 1);
}

// FTS5 unicode61 لا يقطّع العربية المتصلة جيدًا؛ نبني استعلام MATCH من كلمات
// المستخدم بأمان (نزيل كل ما ليس حرفًا/رقمًا)، ونكمل بتشابه كلمات عند الحاجة.
function ftsQuery(text) {
  const toks = tokensOf(text).slice(0, 12);
  if (!toks.length) return null;
  return toks.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
}

function rowToEntry(row) {
  if (!row) return null;
  return {
    ...row,
    questionVariants: parseJsonArray(row.question_variants),
    keywords: parseJsonArray(row.keywords),
    attachments: parseJsonArray(row.attachments),
  };
}

function validateInput(input, { partial = false } = {}) {
  const out = {};
  if (!partial || input.category !== undefined) {
    if (!input.category || !CATEGORIES.includes(input.category)) {
      throw badRequest(`الفئة يجب أن تكون واحدة من: ${CATEGORIES.join(', ')}`);
    }
    out.category = input.category;
  }
  if (!partial || input.title !== undefined) {
    const title = String(input.title || '').trim();
    if (!title) throw badRequest('عنوان المدخل مطلوب');
    out.title = title.slice(0, 300);
  }
  if (!partial || input.answer !== undefined) {
    const answer = String(input.answer || '').trim();
    if (!answer) throw badRequest('نص الإجابة مطلوب');
    out.answer = answer;
  }
  if (input.subcategory !== undefined) out.subcategory = String(input.subcategory || '').trim() || null;
  if (input.productSku !== undefined) out.productSku = String(input.productSku || '').trim() || null;
  out.language = String(input.language || 'ar').trim() || 'ar';
  out.priority = Number.isFinite(Number(input.priority)) ? Math.trunc(Number(input.priority)) : 0;
  if (input.status !== undefined) {
    if (!STATUSES.includes(input.status)) throw badRequest('حالة غير صالحة');
    out.status = input.status;
  }
  if (input.effectiveFrom !== undefined) out.effectiveFrom = String(input.effectiveFrom || '').trim() || null;
  if (input.effectiveTo !== undefined) out.effectiveTo = String(input.effectiveTo || '').trim() || null;
  out.questionVariants = toJsonArray(input.questionVariants ?? input.question_variants);
  out.keywords = toJsonArray(input.keywords);
  out.attachments = toJsonArray(input.attachments);
  return out;
}

function isEffectiveNow(row, nowIso) {
  if (row.effective_from && row.effective_from > nowIso) return false;
  if (row.effective_to && row.effective_to < nowIso) return false;
  return true;
}

function createKbService({ db, logs } = {}) {
  function listEntries({ category, status, q, page = 1, limit = 50 } = {}) {
    const where = [];
    const params = [];
    if (category) { where.push('category = ?'); params.push(category); }
    if (status) { where.push('status = ?'); params.push(status); }
    if (q) {
      where.push('(title LIKE ? OR answer LIKE ? OR subcategory LIKE ?)');
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = db.get(`SELECT COUNT(*) AS n FROM kb_entries ${whereSql}`, params)?.n || 0;
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const safePage = Math.max(Number(page) || 1, 1);
    const rows = db.all(
      `SELECT * FROM kb_entries ${whereSql} ORDER BY priority DESC, updated_at DESC LIMIT ? OFFSET ?`,
      [...params, safeLimit, (safePage - 1) * safeLimit]
    );
    return { items: rows.map(rowToEntry), total, page: safePage, limit: safeLimit };
  }

  function getEntry(id) {
    const row = db.get('SELECT * FROM kb_entries WHERE id = ?', [Number(id)]);
    if (!row) throw new AppError(ERROR_CODES.NOT_FOUND, 'مدخل قاعدة المعرفة غير موجود', 404);
    return rowToEntry(row);
  }

  function createEntry(input, employee = null) {
    const v = validateInput(input || {});
    const ts = now();
    db.run(
      `INSERT INTO kb_entries (category, subcategory, title, question_variants, answer, keywords,
         product_sku, attachments, language, priority, status, effective_from, effective_to,
         created_by, created_at, updated_at, version)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
      [v.category, v.subcategory, v.title, v.questionVariants, v.answer, v.keywords,
       v.productSku, v.attachments, v.language, v.priority, v.status || 'published',
       v.effectiveFrom, v.effectiveTo, employee?.username || employee?.name || null, ts, ts]
    );
    const id = db.get('SELECT last_insert_rowid() AS id')?.id;
    logs?.info?.('kb', 'أُنشئ مدخل معرفة', { id, category: v.category });
    return getEntry(id);
  }

  function updateEntry(id, input = {}) {
    const existing = getEntry(id);
    const v = validateInput(input, { partial: true });
    const next = {
      category: v.category ?? existing.category,
      subcategory: v.subcategory !== undefined ? v.subcategory : existing.subcategory,
      title: v.title ?? existing.title,
      question_variants: v.questionVariants !== undefined && v.questionVariants !== null ? v.questionVariants : (v.questionVariants === null && input.questionVariants !== undefined ? null : existing.question_variants),
      answer: v.answer ?? existing.answer,
      keywords: v.keywords !== undefined && v.keywords !== null ? v.keywords : (v.keywords === null && input.keywords !== undefined ? null : existing.keywords),
      product_sku: v.productSku !== undefined ? v.productSku : existing.product_sku,
      attachments: v.attachments !== undefined && v.attachments !== null ? v.attachments : (v.attachments === null && input.attachments !== undefined ? null : existing.attachments),
      language: v.language ?? existing.language,
      priority: v.priority ?? existing.priority,
      status: v.status ?? existing.status,
      effective_from: v.effectiveFrom !== undefined ? v.effectiveFrom : existing.effective_from,
      effective_to: v.effectiveTo !== undefined ? v.effectiveTo : existing.effective_to,
    };
    db.run(
      `UPDATE kb_entries SET category=?, subcategory=?, title=?, question_variants=?, answer=?,
         keywords=?, product_sku=?, attachments=?, language=?, priority=?, status=?,
         effective_from=?, effective_to=?, updated_at=?, version=version+1 WHERE id=?`,
      [next.category, next.subcategory, next.title, next.question_variants, next.answer,
       next.keywords, next.product_sku, next.attachments, next.language, next.priority, next.status,
       next.effective_from, next.effective_to, now(), Number(id)]
    );
    return getEntry(id);
  }

  function archiveEntry(id) {
    getEntry(id);
    db.run("UPDATE kb_entries SET status='archived', updated_at=?, version=version+1 WHERE id=?", [now(), Number(id)]);
    return getEntry(id);
  }

  function publishEntry(id) {
    getEntry(id);
    db.run("UPDATE kb_entries SET status='published', updated_at=?, version=version+1 WHERE id=?", [now(), Number(id)]);
    return getEntry(id);
  }

  function importEntries(items) {
    if (!Array.isArray(items)) throw badRequest('الاستيراد يتطلب مصفوفة مدخلات');
    let created = 0;
    const errors = [];
    items.forEach((item, index) => {
      try {
        createEntry(item);
        created += 1;
      } catch (error) {
        errors.push({ index, message: error.message });
      }
    });
    return { created, failed: errors.length, errors };
  }

  function exportEntries({ status } = {}) {
    const rows = status
      ? db.all('SELECT * FROM kb_entries WHERE status = ? ORDER BY id ASC', [status])
      : db.all('SELECT * FROM kb_entries ORDER BY id ASC');
    return rows.map(rowToEntry);
  }

  // استرجاع أفضل المدخلات المنشورة والسارية لرسالة عميل: FTS أولًا، ثم تشابه كلمات.
  // استرجاع أفضل المدخلات المنشورة والسارية لرسالة عميل بتشابه الكلمات العربي
  // (sql.js هنا بلا FTS5، وتشابه الكلمات أنسب أصلًا للعربية المتصلة).
  function retrieve(userText, { limit = 3 } = {}) {
    const nowIso = now();
    const rows = db.all(
      "SELECT * FROM kb_entries WHERE status = 'published' ORDER BY priority DESC, updated_at DESC LIMIT 200"
    );
    const userTokens = new Set(tokensOf(userText));
    const scored = rows
      .filter((row) => isEffectiveNow(row, nowIso))
      .map((row) => {
        const hay = normalizeText(`${row.title} ${row.question_variants || ''} ${row.keywords || ''} ${row.subcategory || ''} ${row.product_sku || ''}`);
        const hayTokens = new Set(tokensOf(hay));
        let hits = 0;
        for (const t of userTokens) if (hayTokens.has(t)) hits += 1;
        // مطابقة عبارة كاملة من صيغ الأسئلة ترفع الثقة بقوة.
        const variants = parseJsonArray(row.question_variants);
        const userNorm = normalizeText(userText);
        const exactVariant = variants.some((v) => normalizeText(v) && userNorm.includes(normalizeText(v)));
        const score = hits * 1 + (exactVariant ? 3 : 0) + (row.priority || 0) * 0.01;
        return { row, score, hits };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    return scored.map(({ row, score }) => ({
      id: row.id,
      category: row.category,
      title: row.title,
      answer: row.answer,
      confidence: Math.min(1, Math.round((score / 4) * 100) / 100),
    }));
  }

  // سطر جاهز للحقن في برومبت البوت الحالي (نفس نقطة حقن المعرفة الموجودة).
  function promptBlock(userText, { limit = 3 } = {}) {
    const hits = retrieve(userText, { limit });
    if (!hits.length) return '';
    const top = hits[0];
    const lines = hits.map((h) => `### [${h.category}] ${h.title}\n${h.answer}`);
    const header = top.confidence >= 0.75
      ? 'معلومات موثوقة من قاعدة معرفة المتجر (أولوية عالية — اعتمد على المدخل الأول عند انطباقه ولا تخترع خلافه):'
      : 'معلومات موثوقة من قاعدة معرفة المتجر (استخدمها عند انطباقها):';
    return `\n${header}\n${lines.join('\n\n')}`.slice(0, 8000);
  }

  function stats() {
    const total = db.get('SELECT COUNT(*) AS n FROM kb_entries')?.n || 0;
    const published = db.get("SELECT COUNT(*) AS n FROM kb_entries WHERE status='published'")?.n || 0;
    const variantsRow = db.all('SELECT question_variants FROM kb_entries');
    const questions = variantsRow.reduce((sum, r) => sum + parseJsonArray(r.question_variants).length, 0);
    const last = db.get('SELECT MAX(updated_at) AS v FROM kb_entries')?.v || null;
    return { total, published, questions, lastUpdatedAt: last };
  }

  return {
    categories: CATEGORIES,
    statuses: STATUSES,
    listEntries, getEntry, createEntry, updateEntry, archiveEntry, publishEntry,
    importEntries, exportEntries, retrieve, promptBlock, stats,
  };
}

module.exports = { createKbService, CATEGORIES, STATUSES, normalizeText, tokensOf };
