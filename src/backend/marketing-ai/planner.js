'use strict';

const DRY_RUN_ALLOWED_BLOCKERS = new Set(['channel_not_configured', 'channel_preview_only']);

function readinessForMode(readiness, mode) {
  const blockers = readiness?.blockers || [];
  const blocking = blockers.filter((blocker) => mode === 'live' || !DRY_RUN_ALLOWED_BLOCKERS.has(blocker));
  return { ready: blocking.length === 0, blockers: blocking };
}

function mergeIntent(previous = {}, parsed = {}, overrides = {}) {
  const merged = { ...previous, ...parsed };
  for (const key of ['audience', 'channel', 'goal', 'productQuery', 'offer', 'schedule']) {
    if (parsed[key] != null) merged[key] = parsed[key];
  }
  if (overrides.audience) merged.audience = overrides.audience;
  if (overrides.channel) merged.channel = overrides.channel;
  if (overrides.goal) merged.goal = overrides.goal;
  if (overrides.productQuery) merged.productQuery = overrides.productQuery;
  if (overrides.offer) merged.offer = overrides.offer;
  if (overrides.schedule) merged.schedule = overrides.schedule;
  merged.missing = [];
  if (!merged.audience) merged.missing.push('audience');
  if (!merged.channel) merged.missing.push('channel');
  if (!merged.goal) merged.missing.push('goal');
  if (merged.offer && !merged.productQuery) merged.missing.push('product');
  return merged;
}

function planSummary({ intent, audience, channel, product }) {
  return [
    intent.goal || 'هدف غير محدد',
    audience?.label || 'جمهور غير محدد',
    channel?.code || 'قناة غير محددة',
    product?.name || 'بدون منتج محدد'
  ].join(' • ');
}

module.exports = { DRY_RUN_ALLOWED_BLOCKERS, readinessForMode, mergeIntent, planSummary };
