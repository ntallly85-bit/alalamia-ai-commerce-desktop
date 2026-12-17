'use strict';

function createChannelIntelligence({ adapters } = {}) {
  function list() {
    return adapters.list().map((item) => ({
      code: item.code,
      label: item.label,
      configured: item.configured === true,
      status: item.status,
      liveEnabled: item.liveEnabled === true,
      errors: item.errors || [],
      accounts: item.accounts || [],
      source: 'Desktop channel adapters'
    }));
  }

  function status(code, accountId = null) {
    const adapter = adapters.get(code);
    return { code, ...adapter.status(accountId), source: 'Desktop channel adapters' };
  }

  function recommend({ audience = null } = {}) {
    const channels = list();
    const eligible = channels.filter((channel) => channel.configured && channel.status === 'ready');
    return {
      channels,
      recommended: eligible[0]?.code || null,
      eligible: eligible.map((channel) => channel.code),
      note: 'الجاهزية هنا تعني تهيئة القناة فقط؛ أهلية كل مستلم تُحسم في preflight وليس بالذكاء الاصطناعي.',
      audience: audience ? { total: audience.summary?.total ?? audience.items?.length ?? 0 } : null
    };
  }

  return { list, status, recommend };
}

module.exports = { createChannelIntelligence };
