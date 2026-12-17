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

module.exports = { DATA_STATUSES, dataStatus, provenance, mergeProvenance, unavailable };
