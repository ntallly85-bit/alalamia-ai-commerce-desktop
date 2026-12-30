'use strict';

const SENSITIVE_PATTERNS = [
  /\b\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}\b/, // card number
  /\b(?:cvv|cvc)\b/i,
  /(?:كلمة\s*المرور|كلمة\s*السر|باسوورد|password)\s*[:=]?\s*\S+/i,
  /(?:رقم\s*الهوية|الهوية\s*الوطنية|الرقم\s*الوطني|national\s*id)\s*[:=]?\s*\d{6,}/i,
  /(?:مرض|السكري|ضغط\s*الدم|علاج|تشخيص\s*طبي|طبية)/i
];

function containsSensitiveData(value) {
  const text = String(value || '');
  return SENSITIVE_PATTERNS.some((re) => re.test(text));
}

function stripSensitiveSegments(text) {
  let out = String(text || '');
  for (const re of SENSITIVE_PATTERNS) {
    out = out.replace(new RegExp(re.source, re.flags.includes('i') ? 'gi' : 'g'), ' ');
  }
  return out;
}

function extractFactsFromMessages(messages = []) {
  const facts = [];
  const userMessages = (messages || []).filter((m) => m && m.role === 'user' && m.content);

  for (const msg of userMessages) {
    const safeText = stripSensitiveSegments(msg.content);

    // Location / city
    const cityMatch = safeText.match(/(?:في|من|إلى|الى|توصيل\s+إلى|توصيل\s+الى)\s+(صنعاء|عدن|تعز|الحديدة|إب|اب|المكلا|حضرموت|ذمار|مأرب|مارب|الرياض|جدة|دبي)/);
    if (cityMatch && !containsSensitiveData(cityMatch[1])) {
      facts.push({ factType: 'location', factKey: 'city', factValue: cityMatch[1], confidence: 0.9, sourceMessageId: msg.id ?? null });
    }

    // Color preference
    const colorMatch = safeText.match(/(?:اللون|لون)\s+(الأسود|الاسود|الأبيض|الابيض|الأزرق|الازرق|الأحمر|الاحمر|الأخضر|الاخضر|الذهبي|الفضي|الرمادي|البني|الوردي)/);
    if (colorMatch && !containsSensitiveData(colorMatch[1])) {
      facts.push({ factType: 'preference', factKey: 'color', factValue: colorMatch[1], confidence: 0.85, sourceMessageId: msg.id ?? null });
    }

    // Size preference
    const sizeMatch = safeText.match(/(?:مقاس|المقاس|حجم)\s+(XXXL|XXL|XL|XS|S|M|L|\d{2})\b/i);
    if (sizeMatch && !containsSensitiveData(sizeMatch[1])) {
      facts.push({ factType: 'size', factKey: 'clothing_size', factValue: sizeMatch[1].toUpperCase(), confidence: 0.85, sourceMessageId: msg.id ?? null });
    }

    // Complaint signal (non-sensitive summary)
    if (/(?:شكوى|تأخير|مكسور|تالف)/.test(safeText)) {
      facts.push({ factType: 'complaint', factKey: 'recent_issue', factValue: 'أبلغ عن مشكلة سابقة في الطلب/التوصيل', confidence: 0.75, sourceMessageId: msg.id ?? null });
    }
  }

  return facts.filter((f) => !containsSensitiveData(f.factValue));
}

module.exports = { extractFactsFromMessages, containsSensitiveData, stripSensitiveSegments };
