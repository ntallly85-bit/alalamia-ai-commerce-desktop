'use strict';

const security = require('../security');
const { badRequest, AppError, ERROR_CODES } = require('../../shared/errors');

const nowIso = () => new Date().toISOString();
const DEFAULT_VERSION = 'v20.0';
const INSIGHT_FIELDS = 'spend,impressions,clicks,ctr,cpc,cpm,reach,actions,date_start,date_stop,campaign_name,campaign_id';

// ميتا تتطلب بادئة act_ قبل رقم الحساب الإعلاني.
function normaliseAdAccount(value) {
  const digits = String(value ?? '').replace(/[^\d]/g, '');
  return digits ? `act_${digits}` : null;
}

function toNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function createMetaAdsService({ db, key, logs, fetchImpl }) {
  const httpFetch = fetchImpl || fetch;

  function row() {
    return db.get('SELECT * FROM meta_ads_settings WHERE id = 1');
  }

  function getSettings() {
    const current = row();
    if (!current) {
      return { configured: false, enabled: false, adAccountId: '', graphVersion: DEFAULT_VERSION, hasAccessToken: false, updatedAt: null };
    }
    return {
      configured: Boolean(current.ad_account_id && current.access_token),
      enabled: Boolean(current.enabled),
      adAccountId: current.ad_account_id || '',
      graphVersion: current.graph_version || DEFAULT_VERSION,
      hasAccessToken: Boolean(current.access_token),
      updatedAt: current.updated_at || null
    };
  }

  function saveSettings({ enabled, adAccountId, accessToken, graphVersion } = {}) {
    const previous = row();
    const nextAccount = adAccountId === undefined ? (previous?.ad_account_id || '') : normaliseAdAccount(adAccountId) || '';
    if (adAccountId !== undefined && String(adAccountId).trim() && !nextAccount) throw badRequest('معرّف الحساب الإعلاني غير صالح');

    let storedToken = previous?.access_token || null;
    if (accessToken !== undefined && String(accessToken).trim() !== '') {
      storedToken = security.encryptSecret(String(accessToken).trim(), key);
    }
    if (storedToken && !security.decryptSecret(storedToken, key)) storedToken = null;

    const version = /^v\d{1,2}\.\d$/.test(String(graphVersion || '')) ? String(graphVersion) : (previous?.graph_version || DEFAULT_VERSION);
    const nextEnabled = enabled === undefined ? Boolean(previous?.enabled) : Boolean(enabled);
    if (nextEnabled && (!nextAccount || !storedToken)) throw badRequest('لتفعيل قراءة الإعلانات تحتاج معرّف الحساب الإعلاني وAccess Token');

    const timestamp = nowIso();
    if (previous) {
      db.run(
        'UPDATE meta_ads_settings SET enabled = ?, ad_account_id = ?, access_token = ?, graph_version = ?, updated_at = ? WHERE id = 1',
        [nextEnabled ? 1 : 0, nextAccount || null, storedToken, version, timestamp]
      );
    } else {
      db.run(
        'INSERT INTO meta_ads_settings (id, enabled, ad_account_id, access_token, graph_version, updated_at) VALUES (1,?,?,?,?,?)',
        [nextEnabled ? 1 : 0, nextAccount || null, storedToken, version, timestamp]
      );
    }
    return getSettings();
  }

  function connection() {
    const current = row();
    if (!current || !current.enabled) throw badRequest('قراءة الإعلانات غير مفعّلة');
    const token = security.decryptSecret(current.access_token, key);
    if (!token || !current.ad_account_id) throw badRequest('بيانات حساب الإعلانات غير مكتملة');
    return { token, account: current.ad_account_id, version: current.graph_version || DEFAULT_VERSION };
  }

  async function graph(path, params) {
    const { token, version } = connection();
    const query = new URLSearchParams({ ...params, access_token: token });
    const url = `https://graph.facebook.com/${version}/${path}?${query}`;
    let response;
    try {
      response = await httpFetch(url, { method: 'GET', signal: AbortSignal.timeout(15000) });
    } catch (error) {
      logs.error('meta-ads', 'تعذر الاتصال بميتا', { error: error.message });
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'تعذر الاتصال بميتا', 502);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = data?.error?.message || `فشل الطلب (${response.status})`;
      logs.error('meta-ads', 'رفضت ميتا الطلب', { status: response.status, error: message });
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, message, 502);
    }
    return data;
  }

  // قراءة فقط: ملخص الأداء على مستوى الحساب أو الحملة.
  async function insights({ since, until, level = 'account', limit = 25 } = {}) {
    const { account } = connection();
    const safeLevel = level === 'campaign' ? 'campaign' : 'account';
    const dateRange = since && until ? { time_range: JSON.stringify({ since: String(since), until: String(until) }) } : {};
    const data = await graph(`${account}/insights`, {
      fields: INSIGHT_FIELDS,
      level: safeLevel,
      limit: String(Math.min(200, Math.max(1, Number(limit) || 25))),
      ...dateRange
    });
    const items = (data.data || []).map((item) => ({
      campaignId: item.campaign_id || null,
      campaignName: item.campaign_name || null,
      spend: toNumber(item.spend),
      impressions: toNumber(item.impressions),
      clicks: toNumber(item.clicks),
      reach: toNumber(item.reach),
      ctr: toNumber(item.ctr),
      cpc: toNumber(item.cpc),
      cpm: toNumber(item.cpm),
      purchases: toNumber((item.actions || []).find((action) => action.action_type === 'purchase')?.value),
      from: item.date_start || since || null,
      to: item.date_stop || until || null
    }));
    return {
      level: safeLevel,
      items,
      totals: {
        spend: items.reduce((sum, item) => sum + item.spend, 0),
        impressions: items.reduce((sum, item) => sum + item.impressions, 0),
        clicks: items.reduce((sum, item) => sum + item.clicks, 0),
        purchases: items.reduce((sum, item) => sum + item.purchases, 0)
      },
      paging: data.paging?.next ? { next: true } : { next: false }
    };
  }

  // قراءة فقط: قائمة الحملات وحالتها.
  async function campaigns({ limit = 50 } = {}) {
    const { account } = connection();
    const data = await graph(`${account}/campaigns`, {
      fields: 'id,name,status,objective,daily_budget,lifetime_budget,created_time',
      limit: String(Math.min(200, Math.max(1, Number(limit) || 50)))
    });
    return {
      items: (data.data || []).map((item) => ({
        id: item.id,
        name: item.name,
        status: item.status,
        objective: item.objective || null,
        dailyBudget: item.daily_budget ? toNumber(item.daily_budget) / 100 : null,
        lifetimeBudget: item.lifetime_budget ? toNumber(item.lifetime_budget) / 100 : null,
        createdAt: item.created_time || null
      }))
    };
  }

  return { getSettings, saveSettings, insights, campaigns };
}

module.exports = { createMetaAdsService, normaliseAdAccount };
