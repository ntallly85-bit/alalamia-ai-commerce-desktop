'use strict';

const DATA_STATUSES = Object.freeze(['verified', 'estimated', 'unverified', 'unavailable', 'stale', 'failed', 'pending_confirmation']);

function dataStatus(value, fallback = 'unverified') {
  return DATA_STATUSES.includes(String(value || '')) ? String(value) : fallback;
}

function provenance({
  sourceSystem = null,
  sourceRecordId = null,
  sourceReference = null,
  fetchedAt = null,
  verifiedAt = null,
  status = 'unverified',
  note = null
} = {}) {
  return {
    source_system: sourceSystem,
    source_record_id: sourceRecordId == null ? null : String(sourceRecordId),
    source_reference: sourceReference,
    fetched_at: fetchedAt,
    verified_at: verifiedAt,
    data_status: dataStatus(status),
    note
  };
}

function mergeProvenance(target, incoming) {
  const base = target && typeof target === 'object' ? target : {};
  const next = incoming && typeof incoming === 'object' ? incoming : {};
  return provenance({
    sourceSystem: next.source_system ?? base.source_system ?? null,
    sourceRecordId: next.source_record_id ?? base.source_record_id ?? null,
    sourceReference: next.source_reference ?? base.source_reference ?? null,
    fetchedAt: next.fetched_at ?? base.fetched_at ?? null,
    verifiedAt: next.verified_at ?? base.verified_at ?? null,
    status: next.data_status ?? base.data_status ?? 'unverified',
    note: next.note ?? base.note ?? null
  });
}

function unavailable(reason) {
  return provenance({ status: 'unavailable', note: reason || 'source_unavailable' });
}

const STATUS_PRIORITY = Object.freeze(['failed', 'unavailable', 'pending_confirmation', 'stale', 'unverified', 'estimated', 'verified']);

function countStatuses(items = []) {
  const counts = Object.fromEntries(DATA_STATUSES.map((status) => [status, 0]));
  for (const item of Array.isArray(items) ? items : []) {
    const status = dataStatus(item?.provenance?.data_status || item?.dataStatus, 'unverified');
    counts[status] = (counts[status] || 0) + 1;
  }
  return counts;
}

function aggregateStatus(counts = {}) {
  for (const status of STATUS_PRIORITY) {
    if (Number(counts?.[status] || 0) > 0) return status;
  }
  return 'verified';
}

module.exports = { DATA_STATUSES, dataStatus, provenance, mergeProvenance, unavailable, countStatuses, aggregateStatus };
