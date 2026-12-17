'use strict';

const { now } = require('../db');
const { badRequest, conflict } = require('../../shared/errors');

function createRestockNotificationsService({ ops, adapters, logs }) {
  async function pendingRows() {
    const result = await ops.unnotified(null, 1000);
    return Array.isArray(result) ? result : Array.isArray(result?.items) ? result.items : [];
  }

  async function preview({ channel, accountId = null, message = {} } = {}) {
    const adapter = adapters.get(channel);
    const status = adapter.status(accountId);
    const validation = adapter.validate(message, accountId);
    return { channel: adapter.code, status, validation };
  }

  async function send({ movementId, restockCustomerId, channel, accountId = null, message = {}, confirmSend = false } = {}, employeeId) {
    if (confirmSend !== true) throw badRequest('تأكيد الإرسال الحقيقي مطلوب');
    const movement = Number(movementId);
    const restockCustomer = Number(restockCustomerId);
    if (!Number.isSafeInteger(movement) || movement <= 0 || !Number.isSafeInteger(restockCustomer) || restockCustomer <= 0) {
      throw badRequest('معرّف حركة المخزون ومعرّف طلب الإشعار مطلوبان');
    }
    const rows = await pendingRows();
    const pending = rows.find((row) => Number(row?.movement?.id) === movement && Number(row?.request?.restock_customer_id) === restockCustomer);
    if (!pending) throw conflict('طلب الإشعار لم يعد غير مُرسل؛ حدّث الصفحة قبل المحاولة');
    const request = pending.request || {};
    const phone = String(request.phone || '').trim();
    if (['sms', 'whatsapp'].includes(channel) && !phone) throw badRequest('لا يوجد رقم هاتف مسجل لهذا العميل');
    if (channel === 'firebase' && !Number(request.customer_id)) throw badRequest('إشعار FCM يتطلب معرّف عميل مسجل');

    const adapter = adapters.get(channel);
    const status = adapter.status(accountId);
    if (status.status !== 'ready') throw badRequest(`قناة ${channel} غير مهيأة: ${(status.errors || []).join('، ') || status.status}`);
    const validation = adapter.validate(message, accountId);
    if (!validation.ok) throw badRequest(`الرسالة غير صالحة: ${(validation.errors || []).join('، ')}`);

    const recipient = {
      customerKey: `restock:${restockCustomer}:movement:${movement}`,
      phone: phone || null,
      name: request.customer_name || null,
      customerId: request.customer_id ? Number(request.customer_id) : null
    };
    const outbound = {
      ...validation.message,
      approvedBy: employeeId || null,
      approvedAt: now(),
      liveConfirmedBy: employeeId || null,
      liveConfirmedAt: now(),
      correlationId: `ops-restock-${movement}-${restockCustomer}`,
      idempotencyKey: `ops-restock:${movement}:${restockCustomer}`
    };

    let response;
    try {
      response = await adapter.sendBatch({
        recipients: [recipient],
        message: outbound,
        accountId,
        task: { approvedBy: employeeId, liveConfirmedBy: employeeId }
      });
    } catch (error) {
      logs?.warn('ops_notifications', 'فشل إرسال إشعار عودة المخزون', { movementId: movement, restockCustomerId: restockCustomer, error: error.message });
      throw error;
    }

    const result = (response.results || [])[0] || { status: 'failed', error: 'no_provider_result' };
    const statusValue = result.status === 'sent' || result.status === 'accepted'
      ? 'sent'
      : result.status === 'queued'
        ? 'queued'
        : result.status === 'uncertain'
          ? 'uncertain'
          : 'failed';
    if (statusValue !== 'failed') await ops.markNotified(movement, restockCustomer, statusValue);
    return {
      ok: statusValue !== 'failed',
      status: statusValue,
      provider: response.provider || null,
      result,
      request: { product_id: request.product_id ?? null, customer_id: request.customer_id ?? null, phone: phone || null }
    };
  }

  return { preview, send };
}

module.exports = { createRestockNotificationsService };
