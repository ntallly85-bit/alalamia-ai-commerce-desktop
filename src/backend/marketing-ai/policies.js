'use strict';

const crypto = require('crypto');
const { badRequest } = require('../../shared/errors');
const { findInventedNumbers } = require('../../ai-engine/grounding');

const STATES = Object.freeze({
  DRAFT: 'draft',
  NEEDS_CLARIFICATION: 'needs_clarification',
  READY_FOR_REVIEW: 'ready_for_review',
  AWAITING_APPROVAL: 'awaiting_approval',
  APPROVED: 'approved',
  EXECUTING: 'executing',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled'
});

const TRANSITIONS = Object.freeze({
  draft: ['needs_clarification', 'ready_for_review', 'cancelled'],
  needs_clarification: ['draft', 'ready_for_review', 'cancelled'],
  ready_for_review: ['awaiting_approval', 'draft', 'cancelled'],
  awaiting_approval: ['approved', 'draft', 'cancelled'],
  approved: ['executing', 'cancelled'],
  executing: ['completed', 'failed'],
  failed: ['draft'],
  completed: [],
  cancelled: ['draft']
});

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  return value;
}

function hash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

function assertTransition(from, to) {
  if (from === to) return true;
  if (!(TRANSITIONS[from] || []).includes(to)) throw badRequest(`انتقال حملة غير مسموح: ${from} -> ${to}`);
  return true;
}

function requireEmployee(employeeId) {
  const id = Number(employeeId);
  if (!Number.isSafeInteger(id) || id <= 0) throw badRequest('هوية الموظف الموافق مطلوبة');
  return id;
}

function recipientHash(items = []) {
  return hash([...new Set(items.map((item) => String(item.customerKey || item.customer_key || item)))].sort());
}

function commercialFacts(product = null, offer = null) {
  const parts = [];
  if (product) {
    parts.push(product.id, product.name, product.price, product.unitPrice, product.priceLabel, product.stock, product.currency);
    if (product.discountedPrice != null) parts.push(product.discountedPrice);
    if (product.discount != null) parts.push(product.discount);
  }
  if (offer) parts.push(offer.type, offer.value, offer.status);
  return parts.filter((value) => value != null && value !== '').join(' | ');
}

function assertNoInventedNumbers(content, product = null, offer = null) {
  if (!product && !offer) return true;
  const facts = commercialFacts(product, offer);
  const text = [content?.title, content?.body, content?.text, content?.templateName].filter(Boolean).join('\n');
  const invented = findInventedNumbers(text, facts);
  if (invented.length) throw badRequest(`المحتوى يحتوي أرقامًا تجارية غير مؤكدة من Laravel: ${invented.join('، ')}`);
  return true;
}

function approvalFingerprint({ channel, accountId = null, audience = {}, content = {}, product = null, offer = null, template = null, mode = 'live' } = {}) {
  return hash({
    channel: channel || null,
    accountId: accountId == null ? null : Number(accountId),
    recipients: recipientHash(audience.items || audience.recipients || []),
    recipientCount: Number(audience.eligibleCount ?? audience.items?.length ?? 0),
    content: { title: content.title || null, body: content.body || null, text: content.text || null, templateName: content.templateName || null },
    template: template ? { id: template.id, version: template.updatedAt || null, bodyHash: hash(template.body || '') } : null,
    product: product ? { id: product.id, name: product.name, price: product.price, unitPrice: product.unitPrice ?? null, priceLabel: product.priceLabel || null, stock: product.stock, currency: product.currency || null, discountedPrice: product.discountedPrice ?? null } : null,
    offer: offer ? { type: offer.type, value: offer.value, verified: offer.verified === true, status: offer.status || null } : null,
    mode
  });
}

function isExpired(expiresAt, at = new Date()) {
  if (!expiresAt) return true;
  return Date.parse(expiresAt) <= at.getTime();
}

function assertApprovals(plan, currentFingerprint) {
  if (!plan.approvedBy || !plan.approvedAt) throw badRequest('موافقة خطة التسويق مطلوبة');
  if (!plan.contentApprovedBy || !plan.contentApprovedAt) throw badRequest('موافقة المحتوى والجمهور والقناة مطلوبة');
  if (plan.approvalFingerprint !== currentFingerprint) throw badRequest('تغير الجمهور أو المحتوى أو المنتج أو القناة؛ أُبطلت الموافقة');
  if (isExpired(plan.approvalExpiresAt)) throw badRequest('انتهت صلاحية الموافقة؛ أعد الاعتماد');
  return true;
}

function assertLiveConfirmation(plan, currentFingerprint) {
  if (!plan.liveConfirmedBy || !plan.liveConfirmedAt) throw badRequest('تأكيد الإرسال الحي المستقل مطلوب');
  if (plan.liveFingerprint !== currentFingerprint) throw badRequest('تأكيد الإرسال لا يطابق البصمة الحالية');
  return true;
}

module.exports = {
  STATES, TRANSITIONS, stable, hash, assertTransition, requireEmployee, recipientHash,
  commercialFacts, assertNoInventedNumbers, approvalFingerprint, isExpired, assertApprovals, assertLiveConfirmation
};
