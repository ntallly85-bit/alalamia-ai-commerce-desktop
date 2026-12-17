'use strict';

const { AppError, ERROR_CODES } = require('../../shared/errors');
const { OpsBridgeClient, deriveOpsBaseUrl } = require('../../store-integration/ops-bridge-client');

function createOpsService({ admin, logs, config = {} }) {
  function client() {
    const connection = admin.getConnectionSettings();
    if (!connection.baseUrl) {
      throw new AppError(ERROR_CODES.BRIDGE_CONFIG, 'عنوان جسر المتجر غير مضبوط', 503);
    }
    const secret = admin.getStoreSecret();
    if (!secret) {
      throw new AppError(ERROR_CODES.BRIDGE_CONFIG, 'سر الجسر غير مضبوط', 503);
    }
    return new OpsBridgeClient({
      getConfig: () => ({
        baseUrl: deriveOpsBaseUrl(connection.baseUrl),
        keyId: connection.keyId,
        secret,
        timeoutMs: connection.timeoutMs || config.store?.timeoutMs,
        connectTimeoutMs: config.store?.connectTimeoutMs
      }),
      logs,
      timeoutMs: config.store?.timeoutMs,
      connectTimeoutMs: config.store?.connectTimeoutMs
    });
  }

  return {
    snapshot: () => client().snapshot(),
    stats: () => client().stats(),
    movements: (filters) => client().movements(filters || {}),
    backInStock: (filters) => client().backInStock(filters || {}),
    restockDemand: (productId) => client().restockDemand(productId ? Number(productId) : null),
    unnotified: (productId, limit) => client().unnotified(productId ? Number(productId) : null, Number(limit) || 100),
    notifications: (limit) => client().notifications(Number(limit) || 100),
    markNotified: (movementId, restockCustomerId, status) => client().markNotified(Number(movementId), Number(restockCustomerId), status || 'recorded'),
    calendarSources: (enabledOnly) => client().calendarSources(Boolean(enabledOnly)),
    saveCalendarSource: (payload) => client().saveCalendarSource(payload || {}),
    calendarEvents: (filters) => client().calendarEvents(filters || {}),
    syncCalendar: (sourceId) => client().syncCalendar(Number(sourceId)),
    confirmCalendarEvent: (eventId, sourceUrl, employeeId) => client().confirmCalendarEvent(Number(eventId), sourceUrl, employeeId ? Number(employeeId) : null)
  };
}

module.exports = { createOpsService };
