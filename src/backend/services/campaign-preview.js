'use strict';

const crypto = require('crypto');

const VARIABLE_PATTERN = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g;
const VARIABLE_FIELDS = Object.freeze({
  name: 'name',
  phone: 'phone',
  channel: 'channelName',
  last_activity: 'lastActivity'
});

function canonical(value) {
  return JSON.stringify(value, Object.keys(value || {}).sort());
}

function fingerprint(value) {
  return crypto.createHash('sha256').update(canonical(value)).digest('hex');
}

function renderMessage(template, customer) {
  const missing = new Set();
  const rendered = String(template || '').replace(VARIABLE_PATTERN, (_, variable) => {
    const field = VARIABLE_FIELDS[variable];
    const value = field ? customer[field] : undefined;
    if (value === undefined || value === null || value === '') {
      missing.add(variable);
      return `[[${variable}:مفقود]]`;
    }
    return String(value);
  });
  return { rendered, missing: [...missing] };
}

function buildCampaignPreview({ audience, message, channel, scheduledAt, campaignType = 'broadcast', segment, days }) {
  const items = Array.isArray(audience?.items) ? audience.items : [];
  const recipients = items.map((customer) => {
    const rendered = renderMessage(message, customer);
    return {
      customerId: customer.id,
      name: customer.name || null,
      phone: customer.phone || null,
      content: rendered.rendered,
      missingVariables: rendered.missing,
      ready: rendered.missing.length === 0
    };
  });
  const snapshot = {
    audience: {
      segment: audience?.segment || segment || 'active',
      days: audience?.days || days || null,
      since: audience?.since || null,
      customerIds: items.map((item) => item.id).sort((a, b) => Number(a) - Number(b))
    },
    message: String(message || ''),
    channel: channel || null,
    scheduledAt: scheduledAt || null,
    campaignType
  };
  return {
    previewId: fingerprint(snapshot),
    localOnly: true,
    sendAttempted: false,
    audience: {
      total: items.length,
      segment: audience?.segment || segment || 'active',
      days: audience?.days || days || null,
      since: audience?.since || null,
      criteria: audience?.criteria || null,
      source: audience?.source || 'قاعدة بيانات التطبيق',
      customerIds: snapshot.audience.customerIds
    },
    content: {
      template: String(message || ''),
      recipients,
      missingVariables: [...new Set(recipients.flatMap((item) => item.missingVariables))]
    },
    channel: channel || null,
    scheduledAt: scheduledAt || null,
    campaignType,
    requiresApproval: true,
    staleIfInputsChange: true
  };
}

module.exports = { buildCampaignPreview, renderMessage, fingerprint };
