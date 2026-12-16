'use strict';

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Aggregate the provider envelope by customer. A single delivery must never
 * define the campaign status when other customers have a different outcome.
 */
function aggregateFcmResult(provider = {}) {
  const deliveries = Array.isArray(provider.deliveries)
    ? provider.deliveries.filter((item) => item && typeof item === 'object')
    : [];
  const dryRun = provider.dry_run === true || provider.mode === 'dry_run';
  let successes = 0;
  let failures = 0;
  let succeededCustomers = 0;
  let failedCustomers = 0;
  let blockedCustomers = 0;
  let uncertainCustomers = 0;

  for (const delivery of deliveries) {
    const status = String(delivery.delivery_status || delivery.attempt_status || 'unknown');
    const customerSuccesses = delivery.successes == null
      ? (['sent', 'delivered', 'read'].includes(status) ? 1 : 0)
      : number(delivery.successes);
    const customerFailures = delivery.failures == null
      ? (['failed', 'blocked', 'uncertain', 'missing'].includes(status) ? 1 : 0)
      : number(delivery.failures);
    const uncertain = delivery.uncertain === true;
    successes += customerSuccesses;
    failures += customerFailures;
    if (uncertain) uncertainCustomers += 1;
    if (status === 'blocked') blockedCustomers += 1;
    else if (customerFailures > 0) failedCustomers += 1;
    else if (customerSuccesses > 0 && !uncertain) succeededCustomers += 1;
  }

  if (deliveries.length === 0) {
    successes = number(provider.successes);
    failures = number(provider.failures);
  }

  const total = deliveries.length;
  const partial = !dryRun && succeededCustomers > 0
    && (failedCustomers + blockedCustomers + uncertainCustomers) > 0;
  const allBlocked = total > 0 && blockedCustomers === total;
  const allUncertain = total > 0 && uncertainCustomers === total;
  const allSucceeded = total > 0 && succeededCustomers === total;
  const hasUncertainWithoutSuccess = !dryRun && uncertainCustomers > 0 && succeededCustomers === 0;

  let status = provider.status || 'unknown';
  let attemptStatus = provider.attempt_status || provider.attemptStatus || null;
  let deliveryStatus = provider.delivery_status || provider.deliveryStatus || null;

  if (dryRun) {
    status = 'dry_run';
    attemptStatus = 'dry_run';
    deliveryStatus = 'dry_run';
  } else if (total === 0 && ['failed', 'blocked', 'uncertain'].includes(String(provider.status))) {
    status = provider.status;
    attemptStatus = provider.attempt_status || provider.attemptStatus || provider.status;
    deliveryStatus = provider.delivery_status || provider.deliveryStatus || provider.status;
  } else if (allUncertain || hasUncertainWithoutSuccess) {
    status = 'uncertain';
    attemptStatus = 'uncertain';
    deliveryStatus = 'uncertain';
  } else if (partial) {
    status = 'partially_succeeded';
    attemptStatus = 'partial';
    deliveryStatus = 'partial';
  } else if (allSucceeded) {
    status = 'succeeded';
    attemptStatus = 'sent';
    deliveryStatus = 'sent';
  } else if (allBlocked) {
    status = 'blocked';
    attemptStatus = 'blocked';
    deliveryStatus = 'blocked';
  } else if (total > 0 && failures > 0) {
    status = 'failed';
    attemptStatus = 'failed';
    deliveryStatus = 'failed';
  } else if (total === 0 && successes > 0 && failures > 0) {
    status = 'partially_succeeded';
    attemptStatus = 'partial';
    deliveryStatus = 'partial';
  } else if (total === 0 && successes > 0) {
    status = 'succeeded';
    attemptStatus = 'sent';
    deliveryStatus = 'sent';
  } else if (total === 0 && failures > 0) {
    status = 'failed';
    attemptStatus = 'failed';
    deliveryStatus = 'failed';
  }

  if (dryRun) {
    successes = 0;
    failures = 0;
    succeededCustomers = 0;
    failedCustomers = 0;
    blockedCustomers = 0;
    uncertainCustomers = 0;
  }

  const receiptDelivery = deliveries.find((item) => item.message_id != null || item.delivery_id != null) || {};
  return {
    dry_run: dryRun,
    mode: dryRun ? 'dry_run' : (provider.mode === 'live' ? 'live' : (provider.mode || 'unknown')),
    status,
    attempt_status: attemptStatus,
    delivery_status: deliveryStatus,
    successes,
    failures,
    customers_total: total,
    succeeded_customers: succeededCustomers,
    failed_customers: failedCustomers,
    blocked_customers: blockedCustomers,
    uncertain_customers: uncertainCustomers,
    partial,
    uncertain: uncertainCustomers > 0,
    send_attempted: !dryRun && provider.send_attempted !== false && provider.sendAttempted !== false,
    accepted_by_provider: !dryRun && (provider.accepted_by_provider === true || provider.acceptedByProvider === true || successes > 0),
    delivered: false,
    message_id: provider.message_id ?? receiptDelivery.message_id ?? null,
    delivery_id: provider.delivery_id ?? receiptDelivery.delivery_id ?? null,
    delivered_at_present: deliveries.some((item) => item.delivered_at_present === true),
    read_at_present: deliveries.some((item) => item.read_at_present === true),
    delivery_count: total || null,
  };
}

module.exports = { aggregateFcmResult };
