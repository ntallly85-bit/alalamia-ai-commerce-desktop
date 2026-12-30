'use strict';

const { now } = require('../../backend/db');
const { badRequest, notFound } = require('../../shared/errors');

const DIALECT_PROMPTS = {
  sanaani: 'افهم اللهجة الصنعانية اليمنية (مثل: اشتي، كيف حالك، بشكم، ذلحين، ماشي، قدو، لو سمحت) ورد بلطف ووضوح قريب للعميل.',
  adeni: 'افهم اللهجة العدنية اليمنية (مثل: شتي، باقي، زين، كيف، كم سعر، توصيل، فين) ورد بأسلوب ودود ومباشر.',
  gulf: 'افهم اللهجة الخليجية (مثل: ابي، ودي، شلون، بكم، الحين، توصيل) ورد بأسلوب لبق وعملي.',
  egyptian: 'افهم اللهجة المصرية (مثل: عايز، بكام، دلوقتي، فيه، متوفر، شحن) ورد بوضوح وترحاب.',
  fusha: 'استخدم العربية الفصحى المبسطة والمهنية.'
};

const DIALECT_NAMES = {
  sanaani: 'صنعاني',
  adeni: 'عدني',
  gulf: 'خليجي',
  egyptian: 'مصري',
  fusha: 'فصحى'
};

const DIALECT_LEXICONS = {
  sanaani: { 'اشتي': 'أريد', 'بشكم': 'بكم السعر', 'ذلحين': 'الآن', 'ماشي': 'لا يوجد', 'راعي': 'خصم بسيط', 'قدو': 'أصبح' },
  adeni: { 'شتي': 'أريد', 'فين': 'أين', 'باقي': 'متوفر', 'زين': 'جيد' },
  gulf: { 'ابي': 'أريد', 'ودي': 'أريد', 'الحين': 'الآن', 'شلون': 'كيف', 'وين': 'أين' },
  egyptian: { 'عايز': 'أريد', 'بكام': 'بكم السعر', 'دلوقتي': 'الآن', 'فيه': 'يوجد' },
  fusha: {}
};

const LOCAL_LEXICON = {
  ...DIALECT_LEXICONS.sanaani,
  ...DIALECT_LEXICONS.adeni,
  ...DIALECT_LEXICONS.gulf,
  ...DIALECT_LEXICONS.egyptian,
  'الكريمي': 'حوالة الكريمي / حاسب',
  'الامقي': 'حوالة الأمقي',
  'الأمقي': 'حوالة الأمقي',
  'جوالي': 'محفظة جوالي',
  'الجوال': 'محفظة الجوال'
};

function parseJson(value, fallback = {}) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function createLocalizationService({ db, settings, sender, bridge, logs, ocrFn = null }) {
  // ---------------------------------------------------------------------------
  // DB Seeding / Backfill (idempotent)
  // ---------------------------------------------------------------------------
  function seedDialects() {
    const ts = now();
    const defaultDialect = settings.get().localization?.defaultDialect || 'sanaani';
    for (const [code, promptInstruction] of Object.entries(DIALECT_PROMPTS)) {
      db.run(
        `INSERT OR IGNORE INTO arabic_dialects (code, name, prompt_instruction, lexicon_json, active, is_default, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`,
        [code, DIALECT_NAMES[code] || code, promptInstruction, JSON.stringify(DIALECT_LEXICONS[code] || {}), code === defaultDialect ? 1 : 0, ts]
      );
    }
  }

  function backfillPaymentMethodsFromSettings() {
    const gateways = settings.get().payments?.gateways || {};
    const ts = now();
    let migrated = 0;
    for (const [code, gw] of Object.entries(gateways)) {
      const exists = db.get('SELECT code FROM payment_methods WHERE code = ?', [code]);
      if (exists) continue;
      db.run(
        `INSERT INTO payment_methods (code, label, account_name, account_number, template_name, instructions, enabled, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          code,
          String(gw.label || code),
          String(gw.accountName || 'العالمية للتجارة'),
          String(gw.accountNumber || ''),
          String(gw.templateName || `payment_${code}`),
          `بعد التحويل اضغط زر «أرسلت الإيصال» وأرسل صورة الإيصال.`,
          gw.enabled === false ? 0 : 1,
          ts
        ]
      );
      migrated += 1;
    }
    return { migrated };
  }

  try { seedDialects(); } catch { /* ignore if table not ready */ }
  try { backfillPaymentMethodsFromSettings(); } catch { /* ignore if table not ready */ }

  // ---------------------------------------------------------------------------
  // Arabic Dialects (DB-backed with constant fallback)
  // ---------------------------------------------------------------------------
  function listDialects(activeOnly = false) {
    try {
      const rows = db.all(`SELECT * FROM arabic_dialects${activeOnly ? ' WHERE active = 1' : ''} ORDER BY is_default DESC, code ASC`);
      return rows.map((r) => ({
        code: r.code,
        name: r.name,
        promptInstruction: r.prompt_instruction,
        lexicon: parseJson(r.lexicon_json, {}),
        active: Number(r.active) === 1,
        isDefault: Number(r.is_default) === 1,
        updatedAt: r.updated_at
      }));
    } catch {
      return Object.entries(DIALECT_PROMPTS).map(([code, promptInstruction]) => ({
        code, name: DIALECT_NAMES[code] || code, promptInstruction, lexicon: DIALECT_LEXICONS[code] || {}, active: true, isDefault: code === 'sanaani'
      }));
    }
  }

  function saveDialect(input = {}) {
    const code = String(input.code || '').trim().toLowerCase();
    if (!/^[a-z0-9_]{2,32}$/.test(code)) throw badRequest('رمز اللهجة غير صالح');
    const name = String(input.name || DIALECT_NAMES[code] || code).trim();
    const promptInstruction = String(input.promptInstruction || DIALECT_PROMPTS[code] || '').trim();
    if (!promptInstruction) throw badRequest('تعليمات اللهجة مطلوبة');
    const lexicon = input.lexicon && typeof input.lexicon === 'object' ? input.lexicon : {};
    const active = input.active === false ? 0 : 1;
    const isDefault = input.isDefault === true ? 1 : 0;
    const ts = now();
    if (isDefault) db.run('UPDATE arabic_dialects SET is_default = 0');
    db.run(
      `INSERT INTO arabic_dialects (code, name, prompt_instruction, lexicon_json, active, is_default, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(code) DO UPDATE SET name=excluded.name, prompt_instruction=excluded.prompt_instruction,
         lexicon_json=excluded.lexicon_json, active=excluded.active, is_default=excluded.is_default, updated_at=excluded.updated_at`,
      [code, name, promptInstruction, JSON.stringify(lexicon), active, isDefault, ts]
    );
    return listDialects().find((d) => d.code === code);
  }

  function getMergedLexicon() {
    const merged = { ...LOCAL_LEXICON };
    for (const d of listDialects(true)) {
      Object.assign(merged, d.lexicon || {});
    }
    return merged;
  }

  function detectDialect(text) {
    const raw = String(text || '');
    if (!raw.trim()) return null;
    const scores = new Map();
    for (const d of listDialects(true)) {
      let score = 0;
      for (const term of Object.keys(d.lexicon || {})) {
        if (term && raw.includes(term)) score += 1;
      }
      if (score > 0) scores.set(d.code, score);
    }
    if (!scores.size) return null;
    return [...scores.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }

  function buildDialectInstruction(dialectOverride = null, phone = null) {
    const cfg = settings.get().localization;
    if (!cfg.enabled) return '';
    let preferred = null;
    if (phone) {
      const clean = String(phone).replace(/[^\d]/g, '');
      try {
        const pref = db.get('SELECT preferred_dialect FROM customer_preferences WHERE phone = ?', [clean]);
        if (pref?.preferred_dialect) preferred = pref.preferred_dialect;
      } catch { /* ignore */ }
    }
    const dialectCode = preferred || dialectOverride || cfg.defaultDialect || 'sanaani';
    const dialects = listDialects(true);
    const chosen = dialects.find((d) => d.code === dialectCode) || dialects.find((d) => d.isDefault);
    const guide = chosen?.promptInstruction || DIALECT_PROMPTS[dialectCode] || DIALECT_PROMPTS.fusha;
    const merged = getMergedLexicon();
    return `توجيه اللهجة المحلية (${chosen?.code || dialectCode}): ${guide}\nمعجم مختصر: ${Object.entries(merged).slice(0, 14).map(([k, v]) => `${k}=${v}`).join('، ')}.`;
  }

  function normalizeDialectTerms(text) {
    const raw = String(text || '');
    let normalized = raw;
    const hints = [];
    const merged = getMergedLexicon();
    for (const [colloquial, standard] of Object.entries(merged)) {
      if (colloquial && raw.includes(colloquial)) {
        hints.push(`${colloquial}→${standard}`);
        normalized = normalized.split(colloquial).join(standard);
      }
    }
    return { text: normalized, originalText: raw, detectedDialect: detectDialect(raw), hints };
  }

  // ---------------------------------------------------------------------------
  // Local Yemen Payment Methods (DB-backed) & Receipt Verification + OCR
  // ---------------------------------------------------------------------------
  function listPaymentMethods(enabledOnly = false) {
    try {
      const rows = db.all(`SELECT * FROM payment_methods${enabledOnly ? ' WHERE enabled = 1' : ''} ORDER BY priority ASC, code ASC`);
      return rows.map((r) => ({
        code: r.code,
        label: r.label,
        accountName: r.account_name || '',
        accountNumber: r.account_number || '',
        templateName: r.template_name || `payment_${r.code}`,
        instructions: r.instructions || '',
        priority: Number(r.priority ?? 10),
        enabled: Number(r.enabled) === 1,
        updatedAt: r.updated_at
      }));
    } catch {
      const gateways = settings.get().payments?.gateways || {};
      return Object.entries(gateways).map(([code, gw]) => ({ code, priority: 10, ...gw }));
    }
  }

  function savePaymentMethod(input = {}) {
    const code = String(input.code || '').trim().toLowerCase();
    if (!/^[a-z0-9_]{2,32}$/.test(code)) throw badRequest('رمز بوابة الدفع غير صالح');
    const label = String(input.label || code).trim();
    const priority = Number.isFinite(Number(input.priority)) ? Number(input.priority) : 10;
    const ts = now();
    db.run(
      `INSERT INTO payment_methods (code, label, account_name, account_number, template_name, instructions, priority, enabled, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(code) DO UPDATE SET label=excluded.label, account_name=excluded.account_name,
         account_number=excluded.account_number, template_name=excluded.template_name,
         instructions=excluded.instructions, priority=excluded.priority, enabled=excluded.enabled, updated_at=excluded.updated_at`,
      [code, label, String(input.accountName || ''), String(input.accountNumber || ''), String(input.templateName || `payment_${code}`), String(input.instructions || ''), priority, input.enabled === false ? 0 : 1, ts]
    );
    return listPaymentMethods().find((m) => m.code === code);
  }

  async function sendPaymentRequest(order = {}, phone, { channel = null, conversationId = null } = {}) {
    const methods = listPaymentMethods(true);
    if (!methods.length) throw badRequest('لا توجد بوابات دفع مفعلة');
    const orderId = order.id ?? order.order_id ?? 0;
    const amount = order.amount ?? 0;
    const currency = order.currency || 'YER';
    const bodyText = `طلبك #${orderId} بمبلغ ${amount} ${currency}.\n\nاختر طريقة الدفع:`;

    let result;
    if (methods.length <= 3) {
      const buttons = methods.map((m) => ({
        id: `pay_${m.code}`,
        title: String(m.label || m.code).slice(0, 20)
      }));
      let delivery = { sent: false, recorded: true };
      if (channel && sender?.sendInteractiveButtons) {
        delivery = await sender.sendInteractiveButtons(channel, phone, { bodyText, buttons, conversationId });
      }
      result = { mode: 'buttons', bodyText, buttons, delivery };
    } else {
      const rows = methods.slice(0, 10).map((m) => ({
        id: `pay_${m.code}`,
        title: String(m.label || m.code).slice(0, 24),
        description: String(m.accountName || '').slice(0, 72)
      }));
      const sections = [{ title: 'طرق الدفع المتاحة', rows }];
      let delivery = { sent: false, recorded: true };
      if (channel && sender?.sendInteractiveList) {
        delivery = await sender.sendInteractiveList(channel, phone, { bodyText, buttonText: 'اختر طريقة الدفع', sections, conversationId });
      }
      result = { mode: 'list', bodyText, sections, rows, delivery };
    }

    if (conversationId) {
      db.run(
        'UPDATE conversations SET awaiting_receipt_gateway = NULL, awaiting_receipt_order_id = ? WHERE id = ?',
        [orderId ? Number(orderId) : null, Number(conversationId)]
      );
    }
    return result;
  }

  function getPaymentInstructions(gatewayKey, { orderId = null, amount = 0, currency = 'YER' } = {}) {
    const gw = listPaymentMethods(true).find((m) => m.code === gatewayKey);
    if (!gw) throw badRequest('بوابة الدفع غير مفعلة');
    const lines = [
      `بيانات الدفع عبر *${gw.label}*${orderId ? ` للطلب #${orderId}` : ''}:`,
      `• المبلغ: ${amount} ${currency}`,
      `• اسم الحساب: ${gw.accountName || 'العالمية للتجارة'}`
    ];
    if (gw.accountNumber) lines.push(`• رقم الحساب / المحفظة: ${gw.accountNumber}`);
    lines.push(gw.instructions || 'بعد التحويل، اضغط زر «أرسلت الإيصال» وأرسل صورة الإيصال لتأكيد الطلب.');
    return {
      gateway: gatewayKey,
      label: gw.label,
      templateName: gw.templateName,
      text: lines.join('\n'),
      buttons: [{ id: `receipt_upload:${gatewayKey}:${orderId || 0}`, title: 'أرسلت الإيصال' }]
    };
  }

  async function extractReceiptOcrText({ channel = null, mediaId = null, caption = '' }) {
    let ocrText = String(caption || '').trim();
    if (ocrFn && mediaId && channel && sender?.downloadMedia) {
      try {
        const media = await sender.downloadMedia(channel, mediaId);
        if (media?.buffer) {
          const recognized = await ocrFn(media);
          if (recognized) ocrText = `${ocrText}\n${recognized}`.trim();
        }
      } catch (err) {
        logs?.warn?.('whatsapp_ocr', 'تعذر تشغيل OCR على صورة الإيصال', { mediaId, error: err.message });
      }
    }
    return ocrText;
  }

  async function submitPaymentReceipt({ orderId = null, customerPhone, gateway = 'kuraimi', mediaId = null, ocrText = '', channel = null, amountTolerance = null }) {
    const payCfg = settings.get().localization?.payments || {};
    const tolerance = amountTolerance != null ? Number(amountTolerance) : Number(payCfg.amountTolerance ?? 1);
    const autoConfirm = payCfg.autoConfirmOnMatch !== false;
    const ts = now();
    const cleanPhone = String(customerPhone || '').replace(/[^\d]/g, '');
    const fullText = ocrText ? String(ocrText) : (payCfg.ocrEnabled !== false ? await extractReceiptOcrText({ channel, mediaId, caption: '' }) : '');
    const labeledAmountMatch = fullText.match(/(?:المبلغ|مبلغ|amount|total)[:\s]*(\d[\d,.]*)/i);
    const amountMatch = labeledAmountMatch || fullText.match(/\b(\d[\d,.]{2,})\b/);
    const refMatch = fullText.match(/(?:ref|رقم|حوالة|المرجع)[:\s#-]*([A-Za-z0-9-]{4,32})/i);
    const extractedAmount = amountMatch ? Number(amountMatch[1].replace(/,/g, '')) : null;
    const extractedRef = refMatch ? refMatch[1] : null;

    let expectedAmount = null;
    if (orderId) {
      const orderRow = db.get('SELECT amount FROM store_orders WHERE id = ?', [Number(orderId)]);
      if (orderRow && orderRow.amount != null) expectedAmount = Number(orderRow.amount);
    }

    let amountMatched = 0;
    let matchDiff = null;
    let status = 'pending';
    if (expectedAmount != null && extractedAmount != null) {
      matchDiff = Math.round((extractedAmount - expectedAmount) * 100) / 100;
      if (Math.abs(matchDiff) <= tolerance) {
        amountMatched = 1;
        status = 'matched';
      } else {
        status = 'mismatch';
      }
    }

    db.run(
      `INSERT INTO payment_receipts (order_id, customer_phone, gateway, media_id, ocr_text, expected_amount, extracted_amount, extracted_ref, amount_matched, match_diff, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [orderId ? Number(orderId) : null, cleanPhone, String(gateway), mediaId, fullText.slice(0, 2000), expectedAmount, extractedAmount, extractedRef, amountMatched, matchDiff, status, ts, ts]
    );
    const id = db.lastId();

    // Keep legacy wa_payment_receipts table synced for backwards compatibility
    try {
      db.run(
        `INSERT INTO wa_payment_receipts (order_id, customer_phone, gateway, media_id, ocr_text, extracted_amount, extracted_ref, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [orderId ? Number(orderId) : null, cleanPhone, String(gateway), mediaId, fullText.slice(0, 2000), extractedAmount, extractedRef, status, ts, ts]
      );
    } catch { /* ignore */ }

    if (status === 'matched' && autoConfirm && orderId) {
      db.run("UPDATE store_orders SET payment_status = 'paid', updated_at = ? WHERE id = ?", [ts, Number(orderId)]);
      if (bridge?.call) {
        try {
          await bridge.call('payment.receipt_status', { order_id: Number(orderId), gateway: String(gateway), status: 'verified', receipt_ref: extractedRef });
        } catch (err) {
          logs?.warn?.('whatsapp_payments', 'تعذر تحديث حالة الطلب بعد مطابقة الإيصال', { orderId, error: err.message });
        }
      }
    }

    return db.get('SELECT * FROM payment_receipts WHERE id = ?', [id]);
  }

  async function reviewPaymentReceipt(id, { status = 'verified', reviewedBy = null, reason = null } = {}) {
    if (!['verified', 'rejected'].includes(status)) throw badRequest('حالة المراجعة غير صالحة');
    const row = db.get('SELECT * FROM payment_receipts WHERE id = ?', [Number(id)]);
    if (!row) throw notFound('الإيصال غير موجود');
    const ts = now();
    const rejectionReason = status === 'rejected' ? String(reason || '').slice(0, 500) : null;
    db.run('UPDATE payment_receipts SET status=?, reviewed_by=?, rejection_reason=?, updated_at=? WHERE id=?', [status, reviewedBy, rejectionReason, ts, row.id]);
    if (row.order_id) {
      const payStatus = status === 'verified' ? 'paid' : 'unpaid';
      db.run('UPDATE store_orders SET payment_status=?, updated_at=? WHERE id=?', [payStatus, ts, Number(row.order_id)]);
      if (bridge?.call) {
        try {
          await bridge.call('payment.receipt_status', { order_id: row.order_id, gateway: row.gateway, status, receipt_ref: row.extracted_ref, reason: rejectionReason });
        } catch (err) {
          logs?.warn?.('whatsapp_payments', 'تعذر تحديث حالة الإيصال في الجسر', { receiptId: row.id, error: err.message });
        }
      }
    }
    return db.get('SELECT * FROM payment_receipts WHERE id = ?', [row.id]);
  }

  async function rerunReceiptOcr(id, { channel = null } = {}) {
    const row = db.get('SELECT * FROM payment_receipts WHERE id = ?', [Number(id)]);
    if (!row) throw notFound('الإيصال غير موجود');
    const ocrText = await extractReceiptOcrText({ channel, mediaId: row.media_id, caption: row.ocr_text || '' });
    const labeledAmountMatch = ocrText.match(/(?:المبلغ|مبلغ|amount|total)[:\s]*(\d[\d,.]*)/i);
    const amountMatch = labeledAmountMatch || ocrText.match(/\b(\d[\d,.]{2,})\b/);
    const refMatch = ocrText.match(/(?:ref|رقم|حوالة|المرجع)[:\s#-]*([A-Za-z0-9-]{4,32})/i);
    const extractedAmount = amountMatch ? Number(amountMatch[1].replace(/,/g, '')) : row.extracted_amount;
    const extractedRef = refMatch ? refMatch[1] : row.extracted_ref;
    const tolerance = Number(settings.get().localization?.payments?.amountTolerance ?? 1);
    let amountMatched = 0;
    let matchDiff = null;
    let status = row.status;
    if (row.expected_amount != null && extractedAmount != null) {
      matchDiff = Math.round((extractedAmount - Number(row.expected_amount)) * 100) / 100;
      amountMatched = Math.abs(matchDiff) <= tolerance ? 1 : 0;
      status = amountMatched ? 'matched' : 'mismatch';
    }
    db.run(
      'UPDATE payment_receipts SET ocr_text=?, extracted_amount=?, extracted_ref=?, amount_matched=?, match_diff=?, status=?, updated_at=? WHERE id=?',
      [ocrText.slice(0, 2000), extractedAmount, extractedRef, amountMatched, matchDiff, status, now(), row.id]
    );
    return db.get('SELECT * FROM payment_receipts WHERE id = ?', [row.id]);
  }

  function listPaymentReceipts(opts = 50) {
    const isObj = opts && typeof opts === 'object';
    const limit = Math.min(200, Number(isObj ? opts.limit : opts) || 50);
    const status = isObj && opts.status ? String(opts.status).trim() : null;
    if (status && status !== 'all') {
      return db.all('SELECT * FROM payment_receipts WHERE status = ? ORDER BY id DESC LIMIT ?', [status, limit]);
    }
    return db.all('SELECT * FROM payment_receipts ORDER BY id DESC LIMIT ?', [limit]);
  }

  // ---------------------------------------------------------------------------
  // WhatsApp Business Calling / High-Value Order Verification
  // ---------------------------------------------------------------------------
  async function requestOrderVerificationCall({ orderId, customerPhone, amount = 0, channel = null }) {
    const cfg = settings.get().calling;
    if (!cfg.enabled) return { skipped: true, reason: 'calling_disabled' };
    if (Number(amount) < Number(cfg.minOrderAmount || 0)) {
      return { skipped: true, reason: 'below_threshold' };
    }
    const cleanPhone = String(customerPhone || '').replace(/[^\d]/g, '');
    const ts = now();
    db.run(
      `INSERT INTO wa_call_verifications (order_id, customer_phone, amount, method, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'requested', ?, ?)`,
      [Number(orderId), cleanPhone, Number(amount) || 0, cfg.mode || 'urgent_template', ts, ts]
    );
    const id = db.lastId();
    if (channel) {
      try {
        await sender.sendTemplate(channel, cleanPhone, {
          name: cfg.templateName || 'urgent_order_verify',
          languageCode: 'ar',
          category: 'utility',
          components: [
            { type: 'body', parameters: [{ type: 'text', text: String(orderId) }, { type: 'text', text: String(amount) }] }
          ]
        });
      } catch (err) {
        logs?.warn?.('whatsapp_calling', 'تعذر إرسال قالب التحقق العاجل', { orderId, error: err.message });
      }
    }
    return db.get('SELECT * FROM wa_call_verifications WHERE id = ?', [id]);
  }

  function listCallVerifications(limit = 50) {
    return db.all('SELECT * FROM wa_call_verifications ORDER BY id DESC LIMIT ?', [Math.min(200, Number(limit) || 50)]);
  }

  return {
    DIALECT_PROMPTS,
    LOCAL_LEXICON,
    seedDialects,
    backfillPaymentMethodsFromSettings,
    listDialects,
    saveDialect,
    detectDialect,
    buildDialectInstruction,
    normalizeDialectTerms,
    listPaymentMethods,
    savePaymentMethod,
    sendPaymentRequest,
    getPaymentInstructions,
    extractReceiptOcrText,
    submitPaymentReceipt,
    reviewPaymentReceipt,
    rerunReceiptOcr,
    listPaymentReceipts,
    requestOrderVerificationCall,
    listCallVerifications
  };
}

module.exports = { createLocalizationService, DIALECT_PROMPTS, LOCAL_LEXICON, DIALECT_NAMES, DIALECT_LEXICONS };
