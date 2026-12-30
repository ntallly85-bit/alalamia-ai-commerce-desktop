'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { Database } = require('../src/backend/db');
const { createMetaAdsService, normaliseAdAccount } = require('../src/backend/services/meta-ads');

const quietLogs = { info() {}, warn() {}, error() {} };

async function fixture(t, responder) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-ads-'));
  const db = await new Database(dir).init();
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return responder ? responder(url, options) : { ok: true, json: async () => ({ data: [] }) };
  };
  const service = createMetaAdsService({ db, key: crypto.randomBytes(32), logs: quietLogs, fetchImpl });
  t.after(() => db.close());
  return { db, service, calls };
}

test('معرّف الحساب الإعلاني يُطبّع ببادئة act_', () => {
  assert.strictEqual(normaliseAdAccount('1234567890'), 'act_1234567890');
  assert.strictEqual(normaliseAdAccount('act_1234567890'), 'act_1234567890');
  assert.strictEqual(normaliseAdAccount('abc'), null);
});

test('الإعداد يحفظ التوكن مشفّرًا ويشترط الحساب والتوكن للتفعيل', async (t) => {
  const { service, db } = await fixture(t);
  assert.strictEqual(service.getSettings().configured, false);
  assert.throws(() => service.saveSettings({ enabled: true, adAccountId: '1234567890' }), /الحساب الإعلاني وAccess Token/);

  const saved = service.saveSettings({ enabled: true, adAccountId: '1234567890', accessToken: 'EAAG-ads', graphVersion: 'v22.0' });
  assert.strictEqual(saved.enabled, true);
  assert.strictEqual(saved.adAccountId, 'act_1234567890');
  assert.strictEqual(saved.hasAccessToken, true);
  assert.strictEqual(saved.accessToken, undefined);
  assert.strictEqual(saved.graphVersion, 'v22.0');

  const stored = db.get('SELECT access_token FROM meta_ads_settings WHERE id = 1').access_token;
  assert.match(stored, /^v1:/);
  assert.doesNotMatch(stored, /EAAG-ads/);
});

test('ملخص الأداء يقرأ من Graph ويجمع الإجماليات', async (t) => {
  const { service, calls } = await fixture(t, async () => ({
    ok: true,
    json: async () => ({
      data: [
        { campaign_id: 'c1', campaign_name: 'حملة العسل', spend: '120.50', impressions: '1000', clicks: '40', ctr: '4', cpc: '3.01', cpm: '120.5', reach: '800', actions: [{ action_type: 'purchase', value: '3' }], date_start: '2026-12-24', date_stop: '2026-12-30' },
        { campaign_id: 'c2', campaign_name: 'حملة العطور', spend: '79.5', impressions: '500', clicks: '10', ctr: '2', cpc: '7.95', cpm: '159', reach: '400', actions: [] }
      ],
      paging: { next: 'https://graph.facebook.com/next' }
    })
  }));
  service.saveSettings({ enabled: true, adAccountId: 'act_999', accessToken: 'tok', graphVersion: 'v21.0' });

  const result = await service.insights({ since: '2026-12-24', until: '2026-12-30', level: 'campaign' });
  assert.strictEqual(result.items.length, 2);
  assert.strictEqual(result.items[0].spend, 120.5);
  assert.strictEqual(result.items[0].purchases, 3);
  assert.strictEqual(result.totals.spend, 200);
  assert.strictEqual(result.totals.purchases, 3);
  assert.strictEqual(result.paging.next, true);

  assert.match(calls[0].url, /graph\.facebook\.com\/v21\.0\/act_999\/insights\?/);
  assert.match(calls[0].url, /level=campaign/);
  assert.match(calls[0].url, /time_range=/);
  assert.match(calls[0].url, /access_token=tok/);
});

test('الحملات تُقرأ مع الميزانية اليومية محوّلة من السنتات', async (t) => {
  const { service } = await fixture(t, async () => ({
    ok: true,
    json: async () => ({ data: [{ id: 'c1', name: 'حملة', status: 'ACTIVE', objective: 'OUTCOME_SALES', daily_budget: '50000', created_time: '2026-12-01T10:00:00+0000' }] })
  }));
  service.saveSettings({ enabled: true, adAccountId: 'act_1', accessToken: 'tok' });

  const result = await service.campaigns({ limit: 10 });
  assert.strictEqual(result.items[0].dailyBudget, 500);
  assert.strictEqual(result.items[0].status, 'ACTIVE');
  assert.strictEqual(result.items[0].objective, 'OUTCOME_SALES');
});

test('القراءة تُرفض قبل التفعيل، وأخطاء ميتا تُترجم', async (t) => {
  const { service, calls } = await fixture(t);
  await assert.rejects(() => service.insights({}), /غير مفعّلة/);
  assert.strictEqual(calls.length, 0);
});

test('خطأ Graph يعيد رسالة ميتا كخطأ 502', async (t) => {
  const { service } = await fixture(t, async () => ({ ok: false, status: 400, json: async () => ({ error: { message: '(#100) Invalid parameter' } }) }));
  service.saveSettings({ enabled: true, adAccountId: 'act_1', accessToken: 'tok' });
  await assert.rejects(() => service.campaigns({}), /Invalid parameter/);
});
