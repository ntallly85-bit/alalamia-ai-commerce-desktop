'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/dashboard/app.js'), 'utf8');

// Match the existing dialogue-dashboard tests: a small DOM, all APIs replaced in a VM.
function dashboard() {
  const nodes = new Map();
  const all = [];
  const calls = [];
  const decode = (value) => value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const queryAll = (selector, area) => all.filter((node) => (!area || node.area === area) && selector.split(',').some((part) => {
    part = part.trim();
    if (part.includes(' button')) {
      const root = nodes.get(part.split(' ')[0].slice(1));
      return node.tag === 'button' && (!root || node.area === root.area || node.area === root.attrs.id) && (!part.includes('[type="submit"]') || node.attrs.type === 'submit');
    }
    if (part.startsWith('#')) return node.attrs.id === part.slice(1);
    if (part.startsWith('[')) return Object.hasOwn(node.attrs, part.slice(1, -1));
    return part === 'button[type="submit"]' && node.tag === 'button' && node.attrs.type === 'submit';
  }));
  const query = (selector) => selector.startsWith('#') && !selector.includes(' ') ? nodes.get(selector.slice(1)) || null : queryAll(selector)[0] || null;
  const make = (tag, attrs = {}, area) => {
    const node = { tag, attrs, area, dataset: {}, value: decode(attrs.value || ''), disabled: 'disabled' in attrs, checked: 'checked' in attrs, style: {}, textContent: '', scrollHeight: 100,
      classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, focus() {},
      querySelector: (selector) => queryAll(selector, area)[0] || null };
    for (const [name, value] of Object.entries(attrs)) if (name.startsWith('data-')) node.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
    Object.defineProperty(node, 'innerHTML', {
      get() { return this.html || ''; },
      set(html) {
        this.html = html;
        const childArea = attrs.id === 'content' || attrs.id === 'modal-root' ? attrs.id : area;
        for (let i = all.length - 1; i >= 0; i--) if (all[i].area === childArea && all[i] !== node) {
          if (all[i].attrs.id) nodes.delete(all[i].attrs.id);
          all.splice(i, 1);
        }
        for (const match of html.matchAll(/<([a-z][\w-]*)\b([^>]*)>/g)) {
          const childAttrs = {};
          for (const attr of match[2].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) childAttrs[attr[1]] = decode(attr[2] || '');
          const child = make(match[1], childAttrs, childArea);
          all.push(child);
          if (childAttrs.id) nodes.set(childAttrs.id, child);
        }
      }
    });
    return node;
  };
  for (const id of ['login-form', 'logout-btn', 'nav', 'content', 'modal-root', 'toast', 'app', 'login-screen', 'view-title', 'view-subtitle']) {
    const node = make('div', { id }); nodes.set(id, node); all.push(node);
  }
  const context = vm.createContext({
    document: { querySelector: query, querySelectorAll: queryAll, addEventListener() {} }, window: { addEventListener() {} },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} }, location: { protocol: 'http:', host: 'fixture.invalid' },
    WebSocket: { OPEN: 1, CONNECTING: 0 }, setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {},
    FormData: class { constructor(form) { this.data = form.formData || {}; } entries() { return Object.entries(this.data); } },
    confirm: () => true, console
  });
  vm.runInContext(`${source}\nglobalThis.ui = { S, fcmPlanHtml, fcmPlansHtml, fcmPlanRequest, confirmFcmLive, scheduleFcmPlan, renderCommandCenter, renderCampaigns, renderMarketing, marketingState, setMarketingTab(tab) { marketingTab = tab; }, setApi(fn) { api = fn; } };`, context);
  const ui = context.ui;
  ui.S.user = { id: 1, role: 'admin' }; ui.S.token = 'fixture-token'; ui.S.view = 'command-center';
  const plan = { id: 5, title: 'عرض <خاص>', body: 'خصم & تفاصيل', customerCount: 2, tokenCount: 3, audience: { segment: 'custom', customerIds: [7, 9] }, status: 'approved', approvalStatus: 'approved', approvedBy: 1, approvedAt: '2026-12-16T12:00:00Z', providerMode: 'mock' };
  const info = { planId: 5, campaignId: 5, approvalFingerprint: 'fresh-fingerprint', campaignName: 'حملة <مراجعة>', title: 'عنوان <حديث>', body: 'محتوى & حديث', customerCount: 2, tokenCount: 3, segment: 'custom', channel: 'FCM', customerIds: [7, 9], mode: 'live', warning: 'تحذير <حديث>', approvedBy: 1, approvedAt: plan.approvedAt, liveEnabled: false, status: 'approved' };
  const response = (route) => {
    if (route.endsWith('/confirmation')) return { ...info };
    if (route === '/api/notifications/fcm/plans') return [plan];
    if (route.startsWith('/api/ai/chat')) return { messages: [], tasks: [], capabilities: [] };
    return { items: [] };
  };
  const setApi = (fn = response) => ui.setApi(async (route, options) => { calls.push({ route, ...(options || {}) }); return fn(route, options); });
  setApi();
  const submit = async (data) => {
    const form = nodes.get('modal-form');
    assert.ok(form, 'review modal exists');
    form.formData = data;
    await form.onsubmit({ target: form, preventDefault() {} });
  };
  return { ui, nodes, all, calls, plan, info, setApi, response, submit, context };
}

const posts = (fixture) => fixture.calls.filter((call) => call.method === 'POST');
const deferred = () => { let resolve; const promise = new Promise((yes) => { resolve = yes; }); return { promise, resolve }; };

test('FCM cards allowlist content and counts, escape text, and never claim provider acceptance is delivery', () => {
  const { ui, plan } = dashboard();
  const html = ui.fcmPlanHtml({ ...plan, data: { secret: 'PRIVATE_DATA_JSON' }, result: { acceptedByProvider: true, tokens: ['PRIVATE_FCM_TOKEN'], delivery_status: 'unknown' } });
  assert.match(html, /عرض &lt;خاص&gt;/);
  assert.match(html, /خصم &amp; تفاصيل/);
  assert.match(html, /عدد العملاء/);
  assert.match(html, /custom/);
  assert.match(html, /FCM/);
  assert.match(html, /موظف #1/);
  assert.match(html, /قبله المزود — ليس إثبات التسليم/);
  assert.match(html, /unknown/);
  assert.match(html, /تسجيل التأكيد لا يرسل/);
  assert.doesNotMatch(html, /PRIVATE_DATA_JSON|PRIVATE_FCM_TOKEN|<خاص>|<pre>/);
  for (const mode of ['mock', 'dry_run', 'live']) assert.match(ui.fcmPlanHtml({ ...plan, providerMode: mode }), new RegExp(mode === 'mock' ? 'Mock' : mode === 'live' ? 'Live' : 'Dry Run'));
});

test('current admin screen loads the array of local plans, keeps selectors and hides FCM debug JSON', async () => {
  const fixture = dashboard();
  fixture.setApi((route) => route.startsWith('/api/ai/chat') ? { messages: [{ id: 11, intent: 'notifications.fcm.preview', state: 'awaiting_approval', text: 'خطة', plan: [{ data: 'PRIVATE_PLAN_JSON' }], result: { capability: 'notifications.fcm.preview', params: { data: 'PRIVATE_PARAMS_JSON' }, data: { tokens: ['PRIVATE_RESULT_TOKEN'] } } }], tasks: [], capabilities: [] } : fixture.response(route));
  await fixture.ui.renderCommandCenter();
  const html = fixture.nodes.get('content').innerHTML;
  assert.match(html, /id="fcm-plans"/);
  assert.match(html, /id="admin-chat-form"/);
  assert.match(html, /id="command-text"/);
  assert.match(html, /data-fcm-confirm="5"/);
  assert.doesNotMatch(html, /PRIVATE_PLAN_JSON|PRIVATE_PARAMS_JSON|PRIVATE_RESULT_TOKEN/);
  assert.equal(posts(fixture).length, 0);
});

test('live confirmation fetches fresh exact campaign/count/content/IDs and only posts after explicit review', async () => {
  const fixture = dashboard();
  await fixture.ui.renderCommandCenter();
  const button = fixture.all.find((node) => node.dataset.fcmConfirm === '5');
  await button.onclick();
  assert.equal(fixture.calls.filter((call) => call.route.endsWith('/confirmation')).length, 1);
  const html = fixture.nodes.get('modal-root').innerHTML;
  for (const text of ['حملة &lt;مراجعة&gt; (#5)', 'عنوان &lt;حديث&gt;', 'محتوى &amp; حديث', '7, 9', 'عدد العملاء', 'عدد الأجهزة المستهدفة', 'موظف #1', 'غير مفعّل']) assert.ok(html.includes(text), text);
  assert.match(html, /name="confirmLive"[^>]*required/);
  assert.equal(posts(fixture).length, 0);
  await fixture.submit({});
  assert.equal(posts(fixture).length, 0, 'omitted checkbox cannot approve');
  assert.notEqual(fixture.nodes.get('modal-root').innerHTML, '', 'review remains open');
  await fixture.submit({ confirmLive: 'on' });
  assert.equal(posts(fixture).length, 1);
  assert.equal(posts(fixture)[0].route, '/api/notifications/fcm/plans/5/confirm-live');
  assert.deepEqual(JSON.parse(JSON.stringify(posts(fixture)[0].body)), { confirmLive: true, approvalFingerprint: 'fresh-fingerprint' });
  assert.equal(fixture.nodes.get('modal-root').innerHTML, '');
  assert.doesNotMatch(posts(fixture).map((call) => call.route).join(' '), /schedule|queue-simulation|\/send/);
});

test('canceling review makes no POST and reopening obtains a new fingerprint', async () => {
  const fixture = dashboard();
  await fixture.ui.confirmFcmLive(5);
  fixture.nodes.get('modal-cancel').onclick();
  assert.equal(posts(fixture).length, 0);
  fixture.info.approvalFingerprint = 'second-fresh-fingerprint';
  fixture.info.customerIds = [7]; fixture.info.customerCount = 1;
  await fixture.ui.confirmFcmLive(5);
  assert.equal(fixture.calls.filter((call) => call.route.endsWith('/confirmation')).length, 2);
  await fixture.submit({ confirmLive: 'on' });
  assert.equal(posts(fixture)[0].body.approvalFingerprint, 'second-fresh-fingerprint');
});

test('busy state blocks repeated confirmation clicks and form submissions', async () => {
  const fixture = dashboard();
  const pending = deferred();
  fixture.setApi((route) => route.endsWith('/confirmation') ? pending.promise : fixture.response(route));
  const opening = fixture.ui.confirmFcmLive(5);
  await fixture.ui.confirmFcmLive(5);
  assert.equal(fixture.calls.length, 1);
  pending.resolve(fixture.info); await opening;
  const post = deferred();
  fixture.setApi((route, options) => options?.method === 'POST' ? post.promise : fixture.response(route));
  const first = fixture.submit({ confirmLive: 'on' });
  await fixture.submit({ confirmLive: 'on' });
  assert.equal(posts(fixture).length, 1);
  post.resolve(fixture.plan); await first;
  assert.equal(fixture.ui.S.adminBusy, false);
});

test('malformed/stale confirmation fails safely; non-admin cannot fetch or post', async () => {
  const fixture = dashboard();
  fixture.setApi(() => ({ ...fixture.info, approvalFingerprint: '' }));
  await assert.rejects(fixture.ui.confirmFcmLive(5), /غير مكتملة/);
  assert.equal(fixture.nodes.get('modal-root').innerHTML, '');
  assert.equal(posts(fixture).length, 0);
  fixture.ui.S.user = { role: 'supervisor' }; fixture.calls.length = 0;
  await fixture.ui.renderCommandCenter(); await fixture.ui.confirmFcmLive(5); await fixture.ui.scheduleFcmPlan(fixture.plan); await fixture.ui.fcmPlanRequest(5, 'approve');
  assert.equal(fixture.calls.length, 0);
});

test('a pending confirmation cannot open a modal after navigation or an auth change', async () => {
  for (const change of [(ui) => { ui.S.view = 'dashboard'; }, (ui) => { ui.S.token = 'another-session'; }, (ui) => { ui.S.adminRenderGeneration++; }]) {
    const fixture = dashboard(); const pending = deferred();
    fixture.setApi(() => pending.promise);
    const opening = fixture.ui.confirmFcmLive(5); change(fixture.ui); pending.resolve(fixture.info); await opening;
    assert.equal(fixture.nodes.get('modal-root').innerHTML, '');
    assert.equal(posts(fixture).length, 0);
  }
});

test('stale fingerprint rejection preserves the review and never falls back to enqueue/send', async () => {
  const fixture = dashboard();
  await fixture.ui.confirmFcmLive(5);
  fixture.setApi(() => { throw new Error('تغيرت البصمة؛ أعد المراجعة'); });
  await fixture.submit({ confirmLive: 'on' });
  assert.notEqual(fixture.nodes.get('modal-root').innerHTML, '');
  assert.match(fixture.nodes.get('toast').textContent, /تغيرت البصمة/);
  assert.equal(posts(fixture).length, 1);
  assert.equal(fixture.ui.S.adminBusy, false);
});

test('schedule is an independent submit defaulting to dry_run, with mock/live clearly distinct', async () => {
  for (const mode of [undefined, 'mock']) {
    const fixture = dashboard();
    await fixture.ui.scheduleFcmPlan(fixture.plan);
    const html = fixture.nodes.get('modal-root').innerHTML;
    assert.match(html, /value="dry_run" selected/);
    assert.match(html, /value="live"[^>]*disabled/);
    assert.match(html, /Mock — محاكاة محلية/);
    assert.equal(posts(fixture).length, 0);
    await fixture.submit({ ...(mode ? { mode } : {}), runAt: '2099-12-20T10:00', timezone: 'UTC' });
    assert.equal(posts(fixture).length, 1);
    assert.equal(posts(fixture)[0].route, '/api/notifications/fcm/plans/5/schedule');
    assert.equal(posts(fixture)[0].body.mode, mode || 'dry_run');
    assert.equal(posts(fixture)[0].body.timezone, 'UTC');
    assert.match(posts(fixture)[0].body.runAt, /Z$/);
  }
});

test('live schedule requires fresh enabled state and its own explicit confirmation', async () => {
  const fixture = dashboard();
  await fixture.ui.scheduleFcmPlan(fixture.plan);
  await fixture.submit({ mode: 'live', runAt: '2099-12-20T10:00', timezone: 'UTC' });
  assert.equal(posts(fixture).length, 0);
  fixture.info.liveEnabled = true; fixture.info.liveConfirmedAt = '2026-12-16T13:00:00Z';
  await fixture.ui.scheduleFcmPlan(fixture.plan);
  fixture.context.confirm = () => false;
  await fixture.submit({ mode: 'live', runAt: '2099-12-20T10:00', timezone: 'UTC' });
  assert.equal(posts(fixture).length, 0);
  fixture.context.confirm = () => true;
  await fixture.submit({ mode: 'live', runAt: '2099-12-20T10:00', timezone: 'UTC' });
  assert.equal(posts(fixture).length, 1);
  assert.equal(posts(fixture)[0].route, '/api/notifications/fcm/plans/5/schedule');
  assert.equal(posts(fixture)[0].body.mode, 'live');
});

test('approval and queue-simulation buttons each perform only their own action', async () => {
  const fixture = dashboard();
  fixture.plan.status = 'awaiting_approval'; fixture.plan.approvalStatus = 'pending';
  await fixture.ui.renderCommandCenter();
  await fixture.all.find((node) => node.dataset.fcmApprove === '5').onclick();
  assert.equal(posts(fixture).length, 1);
  assert.equal(posts(fixture)[0].route, '/api/notifications/fcm/plans/5/approve');
  fixture.plan.status = 'approved'; fixture.plan.approvalStatus = 'approved';
  await fixture.ui.renderCommandCenter();
  await fixture.all.find((node) => node.dataset.fcmSimulate === '5').onclick();
  assert.equal(posts(fixture).length, 2);
  assert.equal(posts(fixture)[1].route, '/api/notifications/fcm/plans/5/queue-simulation');
  assert.doesNotMatch(posts(fixture).map((call) => call.route).join(' '), /confirm-live|\/send|schedule/);
});

test('campaigns view previews the real store audience and creates a plan without sending', async () => {
  const fixture = dashboard();
  fixture.ui.S.view = 'campaigns';
  fixture.setApi((route) => {
    if (route === '/api/notifications/fcm/plans') return [];
    if (route === '/api/notifications/fcm/preview') return { audience: { customerCount: 12, eligibleCustomerCount: 10, tokenCount: 14, tokenStatus: 'active', source: 'store orders' } };
    if (route === '/api/notifications/fcm/plan') return { id: 8 };
    return fixture.response(route);
  });
  await fixture.ui.renderCampaigns();
  assert.ok(fixture.nodes.has('campaign-title'));
  assert.ok(fixture.nodes.has('campaign-preview'));
  fixture.nodes.get('campaign-title').value = 'عرض';
  fixture.nodes.get('campaign-body').value = 'نص';
  await fixture.nodes.get('campaign-preview').onclick();
  const previewHtml = fixture.nodes.get('campaign-preview-result').innerHTML;
  assert.match(previewHtml, /12/);
  assert.match(previewHtml, /14/);
  await fixture.nodes.get('campaign-plan').onclick();
  const created = posts(fixture).find((call) => call.route === '/api/notifications/fcm/plan');
  assert.ok(created);
  assert.equal(created.body.preview.audience.customerCount, 12);
  assert.doesNotMatch(posts(fixture).map((call) => call.route).join(' '), /confirm-live|\/send|schedule/);
});

test('FCM list failure does not break admin chat and unsupported modes/timezones never post', async () => {
  const fixture = dashboard();
  fixture.setApi((route) => { if (route === '/api/notifications/fcm/plans') throw new Error('offline'); return fixture.response(route); });
  await fixture.ui.renderCommandCenter();
  assert.match(fixture.nodes.get('content').innerHTML, /تعذر تحميل خطط FCM/);
  assert.ok(fixture.nodes.has('command-text'));
  await fixture.ui.scheduleFcmPlan(fixture.plan);
  for (const data of [{ mode: 'send', runAt: '2099-12-20T10:00', timezone: 'UTC' }, { mode: 'dry_run', runAt: '2099-12-20T10:00', timezone: 'not/a-zone' }, { mode: 'dry_run', runAt: 'bad', timezone: 'UTC' }]) await fixture.submit(data);
  assert.equal(posts(fixture).length, 0);
});

test('accepted confirmation stays single-submit while dashboard refresh is pending', async () => {
  const fixture = dashboard();
  await fixture.ui.confirmFcmLive(5);
  const refresh = deferred();
  fixture.setApi((route, options) => options?.method === 'POST' ? fixture.plan : route.startsWith('/api/ai/chat') ? refresh.promise : fixture.response(route));
  const first = fixture.submit({ confirmLive: 'on' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fixture.ui.S.adminBusy, false, 'POST has completed, refresh is still pending');
  await fixture.submit({ confirmLive: 'on' });
  assert.equal(posts(fixture).length, 1);
  refresh.resolve({ messages: [], tasks: [], capabilities: [] }); await first;
});

test('confirmation refuses a customer-count mismatch or nonnumeric IDs', async () => {
  for (const customerIds of [[7], [7, '9'], [7, -9]]) {
    const fixture = dashboard();
    fixture.setApi(() => ({ ...fixture.info, customerIds }));
    await assert.rejects(fixture.ui.confirmFcmLive(5), /غير مكتملة/);
    assert.equal(posts(fixture).length, 0);
    assert.equal(fixture.nodes.get('modal-root').innerHTML, '');
  }
});


test('unified marketing screen builds a real audience and has no direct-send button', async () => {
  const fixture = dashboard();
  fixture.ui.S.view = 'marketing';
  fixture.setApi((route) => {
    if (route === '/api/marketing/channels') return { items: [{ code: 'whatsapp', label: 'WhatsApp Cloud', status: 'ready', accounts: [{ id: 3, name: 'رقم المتجر', configured: true }] }] };
    if (route === '/api/marketing/audience/segments') return { items: [{ id: 'vip', name: 'VIP' }] };
    if (route === '/api/marketing/audience/groups') return { items: [] };
    if (route === '/api/marketing/tasks') return { items: [] };
    if (route === '/api/marketing/audience/preview') return { label: 'جميع العملاء', source: 'Laravel', summary: { total: 2, registered: 1, guests: 1, duplicates: 0 }, items: [{ customerKey: 'user:7', name: 'عميل', phone: '+967700000007', metrics: { ordersCount: 2, totalSpent: 200, lastActivityAt: '2026-12-01T10:00:00Z' }, channels: { whatsapp: true } }] };
    return { items: [] };
  });
  fixture.ui.setMarketingTab('audience');
  await fixture.ui.renderMarketing();
  assert.ok(fixture.nodes.has('mkt-mode'));
  assert.ok(fixture.nodes.has('mkt-audience-preview'));
  assert.ok(fixture.nodes.has('mkt-tasks'));
  assert.doesNotMatch(fixture.nodes.get('content').innerHTML, /id="mkt-send"|\/send/);
  await fixture.nodes.get('mkt-audience-preview').onclick();
  const preview = posts(fixture).find((call) => call.route === '/api/marketing/audience/preview');
  assert.ok(preview);
  assert.equal(preview.body.mode, 'all');
  assert.match(fixture.nodes.get('mkt-audience-result').innerHTML, /2/);
});
