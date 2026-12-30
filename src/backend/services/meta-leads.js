'use strict';

// عملاء Meta Lead Ads: يصلون إلى ويب هوك leadads-webhook.php ثم تُقرأ من قاعدة المنصة.
function createMetaLeadsService({ bridge }) {
  function mapLead(row) {
    return {
      id: row.id,
      leadgenId: row.leadgen_id,
      pageId: row.page_id || null,
      formId: row.form_id || null,
      adId: row.ad_id || null,
      fullName: row.full_name || null,
      email: row.email || null,
      phone: row.phone || null,
      status: row.status || 'new',
      error: row.error || null,
      createdTime: row.created_time || null,
      createdAt: row.created_at || null
    };
  }

  async function list({ status, limit = 50 } = {}) {
    const payload = { limit: Math.min(200, Math.max(1, Number(limit) || 50)) };
    if (status) payload.status = String(status);
    const result = await bridge.request('meta.leads.list', payload);
    const rows = Array.isArray(result.data?.items) ? result.data.items : [];
    return {
      items: rows.map(mapLead),
      total: Number(result.data?.total ?? rows.length) || 0,
      counts: Array.isArray(result.data?.counts) ? result.data.counts : [],
      tableReady: result.data?.table_ready !== false,
      source: result.data?.source || 'قاعدة منصة التسويق'
    };
  }

  return { list };
}

module.exports = { createMetaLeadsService };
