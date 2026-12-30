'use strict';

function formatCustomerMemoryContext({ summary, facts = [] } = {}) {
  if (!summary && (!facts || !facts.length)) return '';
  const lines = ['=== ذاكرة العميل العائد (استخدمها بلطف دون اقتباس حرفي أو اختراع) ==='];
  if (summary?.summary) {
    lines.push(`ملخص العميل: ${String(summary.summary).slice(0, 200)}`);
  }
  if (summary?.last_order_at) {
    lines.push(`آخر طلب: ${summary.last_order_at}`);
  }
  const topFacts = (facts || []).slice(0, 8);
  if (topFacts.length) {
    lines.push('التفضيلات والحقائق المؤكدة:');
    for (const f of topFacts) {
      lines.push(`- ${f.fact_type}/${f.fact_key}: ${f.fact_value}`);
    }
  }
  lines.push('تعليمات: إن لم تتوفر معلومة، تعامل معه كعميل جديد ولا تخترع حقائق.');
  return lines.join('\n');
}

module.exports = { formatCustomerMemoryContext };
