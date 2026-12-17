'use strict';

const { assertNoInventedNumbers } = require('./policies');

const GOAL_TEXT = {
  sales: 'فرصة لا تفوت',
  winback: 'نشتاق لك',
  reminder: 'تذكير ودّي',
  launch: 'جديدنا وصل',
  engagement: 'خبر يهمك'
};

function createContentStudio({ templates, logs } = {}) {
  function productLine(product) {
    if (!product) return null;
    const parts = [product.name];
    if (product.priceLabel) parts.push(product.priceLabel);
    if (product.stockText) parts.push(product.stockText);
    return parts.filter(Boolean).join(' — ');
  }

  function draft({ channel, product = null, audience = null, goal = 'sales', offer = null, templateId = null, tone = 'ودّي' } = {}) {
    let template = null;
    if (templateId) {
      template = templates.get(templateId);
      if (template.channel !== channel) throw new Error('قالب المحتوى لا يطابق القناة');
    }
    const verifiedOffer = offer?.verified === true;
    const line = productLine(product);
    const audienceLabel = audience?.label || 'عملائنا';
    const base = template?.body
      || (channel === 'firebase'
        ? `${GOAL_TEXT[goal] || 'خبر من العالمية'}\n${line ? `${line}\n` : ''}${verifiedOffer ? `خصم ${offer.value}% مؤكد من المتجر.\n` : ''}اطلب الآن من متجر العالمية.`
        : `${audienceLabel}، ${GOAL_TEXT[goal] || 'لدينا خبر يهمك'}${line ? `: ${line}` : ''}${verifiedOffer ? ` — خصم ${offer.value}% مؤكد من المتجر` : ''}. اطلب الآن من العالمية.`);
    const content = channel === 'firebase'
      ? { title: template?.name || GOAL_TEXT[goal] || 'العالمية', body: base }
      : { body: base };
    if (channel === 'whatsapp' && template) content.templateName = template.templateKey;
    const warnings = [];
    if (offer && !verifiedOffer) warnings.push('الخصم المذكور اقتراح غير معتمد وغير مثبت في بيانات Laravel؛ لن يُعرض كحقيقة.');
    if (product && product.stockKnown === false) warnings.push('المخزون غير متاح من Laravel؛ لن يُذكر كرقم.');
    assertNoInventedNumbers(content, product, verifiedOffer ? offer : null);
    logs?.info?.('marketing_ai', 'إنشاء مسودة محتوى تسويقي دون إرسال', { channel, goal, productId: product?.id || null, templateId: template?.id || null });
    return {
      content,
      template: template ? { id: template.id, templateKey: template.templateKey, version: template.updatedAt, body: template.body } : null,
      facts: { product: line, price: product?.priceLabel || null, stock: product?.stockText || null, offer: verifiedOffer ? offer : null },
      warnings,
      sendAttempted: false,
      requiresApproval: true
    };
  }

  return { draft };
}

module.exports = { createContentStudio };
