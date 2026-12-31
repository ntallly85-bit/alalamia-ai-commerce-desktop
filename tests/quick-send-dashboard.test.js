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
        // Root containers replace everything inside them; nested partial updates only replace their own previous children.
        const root = attrs.id === 'content' || attrs.id === 'modal-root';
        this.generation = (this.generation || 0) + 1;
        const childArea = root ? attrs.id : `sub:${attrs.id}#${this.generation}`;
        const prefix = root ? childArea : `sub:${attrs.id}#`;
        for (let i = all.length - 1; i >= 0; i--) if (all[i] !== node && (root ? all[i].area === childArea : String(all[i].area || '').startsWith(prefix))) {
          if (all[i].attrs.id && nodes.get(all[i].attrs.id) === all[i]) nodes.delete(all[i].attrs.id);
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

const last = (fixture, predicate) => fixture.all.filter(predicate).at(-1);
const tick = () => new Promise((resolve) => setImmediate(resolve));
const posts = (fixture) => fixture.calls.filter((call) => call.method === 'POST');

function quickFixture(overrides = {}) {
  const fixture = dashboard();
  fixture.ui.S.view = 'marketing';
  const state = { previewCalls: 0, sendCalls: 0, logCalls: 0, products: 0 };
  fixture.setApi((route, options = {}) => {
    const body = options.body || {};
    if (route === '/api/marketing/channels') return { items: [
      { code: 'whatsapp', label: 'WhatsApp Cloud', status: 'ready', accounts: [{ id: 3, name: 'رقم المتجر', configured: true }], requirements: [{ code: 'whatsapp_ready', ok: true, label: 'WhatsApp Cloud مهيأ' }] },
      { code: 'firebase', label: 'Firebase Cloud Messaging', status: 'preview_only', accounts: [], requirements: [{ code: 'fcm_live_enabled', ok: false, label: 'وضع FCM = live مع allowLive = true صراحةً' }], detail: 'وضع FCM الحالي mock; لذلك القناة للمعاينة وDry Run فقط.' }
    ] };
    if (route === '/api/marketing/audience/segments') return { items: [{ id: 'vip', name: 'VIP' }, { id: 'custom', name: 'مخصصة' }] };
    if (route === '/api/marketing/audience/groups') return { items: [{ id: 4, name: 'عملاء دائمون', kind: 'static' }] };
    if (route === '/api/marketing/templates') return { items: [{ id: 1, templateKey: 'vip_promo', name: 'عرض VIP', channel: 'whatsapp', body: 'مرحبًا {{name}}، عرض VIP', variables: ['name'], status: 'active' }] };
    if (route === '/api/marketing/audience/preview') {
      return { label: 'عملاء مطابقون', source: 'Laravel', summary: { total: 2, registered: 2, guests: 0, duplicates: 0 }, items: [
        { customerKey: 'user:7', customerId: 7, name: 'عميل سبعة', phone: '+967700000007', metrics: { ordersCount: 2 }, provenance: { data_status: 'verified' } },
        { customerKey: 'user:8', customerId: 8, name: 'عميل ثمانية', phone: '+967700000008', metrics: { ordersCount: 1 }, provenance: { data_status: 'verified' } }
      ] };
    }
    if (route.startsWith('/api/store/products/search')) {
      state.products += 1;
      return { products: [{ id: 55, name: 'ساعة ذكية', unit_price: 120, unit_price_formatted: '120.00 USD', current_stock: 12, status: 'active' }], total: 1 };
    }
    if (route === '/api/marketing/quick-send/preview') {
      state.previewCalls += 1;
      return {
        previewHash: 'b'.repeat(64), mode: body.mode || 'live', channel: { code: body.channel, label: body.channel === 'whatsapp' ? 'WhatsApp Cloud' : 'Firebase Cloud Messaging', status: 'ready', requirements: [{ code: 'channel_ready', ok: true, label: 'القناة مهيأة' }] }, sendType: body.productId ? 'product' : 'message',
        product: body.productId ? { id: 55, name: 'ساعة ذكية' } : null, template: body.templateKey ? { key: 'vip_promo', name: 'عرض VIP', variables: ['name'] } : null,
        selection: { mode: body.audience.mode, label: 'عميل سبعة', source: 'Laravel' }, audience: { total: 2, dataStatus: { verified: 2, unverified: 0 } },
        eligibleCount: 1, excludedCount: 1, excluded: { opted_out: 1 }, eligible: [{ customerKey: 'user:7', name: 'عميل سبعة', phone: '+967700000007' }],
        excludedItems: [{ customerKey: 'user:8', name: 'عميل ثمانية', phone: '+967700000008', reason: 'opted_out' }],
        preview: { items: [{ customerKey: 'user:7', name: 'عميل سبعة', content: 'مرحبًا عميل سبعة، ساعة ذكية', missing: [] }], missingVariables: [] },
        readiness: { ready: true, blockers: [] }, sendAttempted: false, storedAudience: false, storedCampaign: false, ...overrides.preview
      };
    }
    if (route === '/api/marketing/quick-send') {
      state.sendCalls += 1;
      return { deduplicated: false, sendAttempted: true, send: {
        id: 9, operationId: '11111111-2222-3333-4444-555555555555', channel: body.channel, sendType: body.productId ? 'product' : 'message', product: { id: 55, name: 'ساعة ذكية' }, productId: 55,
        mode: body.mode, status: 'completed', statusLabel: 'مكتملة', selectionLabel: 'عميل سبعة', template: { key: 'vip_promo', variables: ['name'] }, messageText: 'عرض VIP',
        createdAt: '2026-12-17T10:00:00Z', approvedAt: '2026-12-17T10:00:01Z', approvedBy: 1, createdBy: 1,
        counts: { eligible: 1, excluded: 1, accepted: 0, sent: 1, queued: 0, failed: 0, uncertain: 0, not_sent: 1, dry_run: 0 },
        result: { deliveryNote: 'قبول المزود لا يعني وصول الرسالة؛ لا توجد إيصالات تسليم مسجلة', delivered: false }, storedAudience: false, storedCampaign: false,
        recipients: [
          { customerKey: 'user:7', name: 'عميل سبعة', phone: '+967700000007', eligibility: 'eligible', status: 'sent', providerMessageId: 'wamid.1', providerStatus: 'accepted', source: { reference: 'users/7', dataStatus: 'verified' } },
          { customerKey: 'user:8', name: 'عميل ثمانية', phone: '+967700000008', eligibility: 'excluded', status: 'not_sent', exclusionReason: 'opted_out', source: { reference: 'users/8', dataStatus: 'verified' } }
        ] } };
    }
    if (route === '/api/marketing/quick-sends') { state.logCalls += 1; return { items: [{ id: 9, channel: 'whatsapp', sendType: 'message', selectionLabel: 'عميل سبعة', counts: { eligible: 1, excluded: 1 }, status: 'completed', mode: 'live', createdAt: '2026-12-17T10:00:00Z' }] }; }
    return { items: [] };
  });
  fixture.state = state;
  return fixture;
}

const addCustomer = (fixture, key, id, name, phone) => {
  fixture.nodes.get('qs-search').value = name;
  last(fixture, (node) => node.dataset.pickerSearch === 'qs').onclick();
  return Promise.resolve().then(() => Promise.resolve()).then(() => {
    const add = last(fixture, (node) => node.dataset.pickerAdd === 'qs' && node.dataset.key === key);
    assert.ok(add, `customer ${key} listed from Laravel search`);
    add.onclick();
  });
};

test('quick send screen renders the full flow with shared pickers and no manual product id field', async () => {
  const fixture = quickFixture();
  fixture.ui.setMarketingTab('quick');
  await fixture.ui.renderMarketing();
  await tick();
  const html = fixture.nodes.get('content').innerHTML;
  for (const id of ['qs-channel', 'qs-recipient-mode', 'qs-search', 'qs-template', 'qs-body', 'qs-product-link', 'qs-preview-btn', 'qs-log']) assert.ok(fixture.nodes.has(id), id);
  assert.match(html, /إرسال سريع مباشر/);
  assert.match(html, /لا يُنشأ جمهور محفوظ ولا حملة ولا مهمة تسويق/);
  assert.doesNotMatch(html, /type="number"[^>]*id="qs-product-id"|id="mkt-product-id"|id="mkt-customer-ids"/);
  assert.equal(posts(fixture).filter((call) => call.route === '/api/marketing/quick-send').length, 0);
  assert.equal(fixture.state.logCalls, 1, 'the operational log is loaded');
  assert.match(fixture.nodes.get('qs-log').innerHTML, /عملية|التفاصيل/);
});

test('quick send resolves customers and product from real searches, previews, then sends directly once without approval', async () => {
  const fixture = quickFixture();
  fixture.ui.setMarketingTab('quick');
  await fixture.ui.renderMarketing();
  await tick();
  const { nodes } = fixture;
  nodes.get('qs-channel').value = 'whatsapp';
  nodes.get('qs-run-mode').value = 'live';
  nodes.get('qs-recipient-mode').value = 'single';
  nodes.get('qs-product-link').value = 'message';
  await addCustomer(fixture, 'user:7', 7, 'عميل سبعة', '+967700000007');
  assert.match(nodes.get('qs-selected').innerHTML, /عميل سبعة/);
  nodes.get('qs-product-link').value = 'product';
  nodes.get('qs-product-link').onchange();
  nodes.get('qs-product-search').value = 'ساعة';
  await last(fixture, (node) => node.dataset.productSearch === 'qs').onclick();
  const search = fixture.calls.find((call) => call.route.startsWith('/api/store/products/search'));
  assert.match(search.route, /q=%D8%B3%D8%A7%D8%B9%D8%A9/, 'product search hits the real Laravel search route');
  assert.equal(fixture.state.products, 1);
  last(fixture, (node) => node.dataset.productPick === 'qs').onclick();
  assert.match(nodes.get('qs-product-selected').innerHTML, /ساعة ذكية/);
  nodes.get('qs-template').value = 'vip_promo';
  nodes.get('qs-template-name').value = 'vip_promo_v2';
  nodes.get('qs-body').value = 'مرحبًا {{name}}، {{product_name}}';
  // الإرسال السريع مباشر بنقرة واحدة: الزر الرئيسي يرسل فورًا (المعاينة الداخلية تُجلب ضمن الإرسال نفسه)
  assert.match(nodes.get('qs-preview-btn').textContent || nodes.get('content').innerHTML, /إرسال فوري الآن/);
  assert.ok(!nodes.has('qs-send-btn'), 'لا زر إرسال ثانٍ بعد خطوة معاينة');
  await nodes.get('qs-preview-btn').onclick();
  const previewCall = posts(fixture).find((call) => call.route === '/api/marketing/quick-send/preview');
  assert.ok(previewCall, 'readiness preview is fetched internally before sending');
  assert.deepEqual([...previewCall.body.audience.customerIds], [7]);
  assert.equal(previewCall.body.productId, 55);
  assert.equal(previewCall.body.templateKey, 'vip_promo');
  assert.ok(!nodes.has('modal-form'), 'لا نافذة موافقة في الإرسال السريع');
  const sends = posts(fixture).filter((call) => call.route === '/api/marketing/quick-send');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].body.confirm, true);
  assert.equal(sends[0].body.approvalMode, 'direct');
  assert.equal(sends[0].body.approvalFingerprint, undefined, 'لا بصمة موافقة مطلوبة');
  assert.equal(sends[0].body.mode, 'live');
  assert.equal(sends[0].body.productId, 55);
  assert.deepEqual(JSON.parse(JSON.stringify(sends[0].body.audience)), { mode: 'single', customerIds: [7], customerKeys: ['user:7'] });
  assert.match(nodes.get('qs-result').innerHTML, /عملية الإرسال السريع #9/);
  assert.match(nodes.get('qs-result').innerHTML, /قبول المزود لا يعني وصول الرسالة/);
  assert.match(nodes.get('qs-result').innerHTML, /wamid\.1/);
  assert.match(nodes.get('qs-result').innerHTML, /انسحب العميل من الاستلام/);
  assert.ok(!fixture.calls.some((call) => /\/api\/marketing\/tasks/.test(call.route) && call.method === 'POST'), 'quick send never creates a marketing task');
});

test('quick send supports several customers, saved groups and dynamic segments with conditions', async () => {
  const fixture = quickFixture();
  fixture.ui.setMarketingTab('quick');
  await fixture.ui.renderMarketing();
  await tick();
  const { nodes } = fixture;
  nodes.get('qs-recipient-mode').value = 'selected';
  nodes.get('qs-recipient-mode').onchange();
  await addCustomer(fixture, 'user:7', 7, 'عميل سبعة', '+967700000007');
  await addCustomer(fixture, 'user:8', 8, 'عميل ثمانية', '+967700000008');
  assert.match(nodes.get('qs-selected').innerHTML, /عميل سبعة/);
  assert.match(nodes.get('qs-selected').innerHTML, /عميل ثمانية/);
  last(fixture, (node) => node.dataset.pickerRemove === 'qs' && node.dataset.key === 'user:8').onclick();
  await addCustomer(fixture, 'user:8', 8, 'عميل ثمانية', '+967700000008');
  nodes.get('qs-body').value = 'مرحبًا {{name}}';
  nodes.get('qs-template-name').value = 'promo';
  nodes.get('qs-run-mode').value = 'dry_run';
  await nodes.get('qs-preview-btn').onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(posts(fixture).find((c) => c.route === '/api/marketing/quick-send/preview').body.audience)), { mode: 'selected', customerIds: [7, 8], customerKeys: ['user:7', 'user:8'] });
  nodes.get('qs-recipient-mode').value = 'group';
  nodes.get('qs-recipient-mode').onchange();
  assert.ok(nodes.has('qs-group'), 'saved groups are selectable');
  nodes.get('qs-group').value = '4';
  fixture.ui.marketingState.quick.preview = null; fixture.ui.marketingState.quick.stalePayload = null;
  await nodes.get('qs-preview-btn').onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(posts(fixture).filter((c) => c.route === '/api/marketing/quick-send/preview').at(-1).body.audience)), { mode: 'group', groupId: 4 });
  nodes.get('qs-recipient-mode').value = 'segment';
  nodes.get('qs-recipient-mode').onchange();
  nodes.get('qs-segment').value = 'custom';
  nodes.get('qs-orders-min').value = '2';
  nodes.get('qs-rules').value = JSON.stringify({ operator: 'AND', conditions: [{ field: 'total_spent', operator: 'gte', value: 150 }] });
  fixture.ui.marketingState.quick.preview = null; fixture.ui.marketingState.quick.stalePayload = null;
  await nodes.get('qs-preview-btn').onclick();
  const segment = posts(fixture).filter((c) => c.route === '/api/marketing/quick-send/preview').at(-1).body.audience;
  assert.equal(segment.mode, 'segment');
  assert.equal(segment.segment, 'custom');
  assert.equal(segment.rules.conditions[0].value, 150);
  assert.equal(segment.filters.ordersMin, 2);
  nodes.get('qs-recipient-mode').value = 'product_buyers';
  nodes.get('qs-recipient-mode').onchange();
  await nodes.get('qs-preview-btn').onclick().catch(() => {});
  assert.match(nodes.get('toast').textContent, /اختر منتجًا حقيقيًا/, 'product buyers require a real product from the store search');
});

test('a blocked preview cannot be sent live even in direct mode', async () => {
  const fixture = quickFixture({ preview: { readiness: { ready: false, blockers: ['audience_truncated', 'product_inactive'] }, mode: 'live' } });
  fixture.ui.setMarketingTab('quick');
  await fixture.ui.renderMarketing();
  await tick();
  const { nodes } = fixture;
  nodes.get('qs-channel').value = 'whatsapp';
  nodes.get('qs-recipient-mode').value = 'single';
  nodes.get('qs-product-link').value = 'message';
  await addCustomer(fixture, 'user:7', 7, 'عميل سبعة', '+967700000007');
  nodes.get('qs-body').value = 'مرحبًا';
  await nodes.get('qs-preview-btn').onclick();
  assert.equal(posts(fixture).filter((call) => call.route === '/api/marketing/quick-send').length, 0, 'blocked preview is never sent live');
  assert.match(nodes.get('toast').textContent, /غير جاهزة/);
});

test('preview-only channel explains the missing live requirements without enabling send', async () => {
  const fixture = quickFixture({ preview: {
    channel: { code: 'firebase', label: 'Firebase Cloud Messaging', status: 'preview_only', requirements: [{ code: 'fcm_live_enabled', ok: false, label: 'وضع FCM = live مع allowLive = true صراحةً' }], detail: 'وضع FCM الحالي mock; لذلك القناة للمعاينة وDry Run فقط.' },
    readiness: { ready: false, blockers: ['channel_preview_only'] }, mode: 'live'
  } });
  fixture.ui.setMarketingTab('quick');
  await fixture.ui.renderMarketing();
  await tick();
  const { nodes } = fixture;
  nodes.get('qs-channel').value = 'firebase';
  nodes.get('qs-recipient-mode').value = 'single';
  nodes.get('qs-product-link').value = 'message';
  await addCustomer(fixture, 'user:7', 7, 'عميل سبعة', '+967700000007');
  nodes.get('qs-body').value = 'مرحبًا';
  await nodes.get('qs-preview-btn').onclick();
  assert.equal(posts(fixture).filter((call) => call.route === '/api/marketing/quick-send').length, 0, 'preview-only channel is never sent live');
  assert.match(nodes.get('toast').textContent, /غير جاهزة/);
});

test('زر «معاينة فقط» يعرض المعاينة دون أي إرسال', async () => {
  const fixture = quickFixture();
  fixture.ui.setMarketingTab('quick');
  await fixture.ui.renderMarketing();
  await tick();
  const { nodes } = fixture;
  assert.ok(nodes.has('qs-only-preview-btn'), 'preview-only button exists');
  nodes.get('qs-channel').value = 'whatsapp';
  nodes.get('qs-recipient-mode').value = 'single';
  nodes.get('qs-product-link').value = 'message';
  await addCustomer(fixture, 'user:7', 7, 'عميل سبعة', '+967700000007');
  nodes.get('qs-body').value = 'مرحبًا {{name}}';
  await nodes.get('qs-only-preview-btn').onclick();
  assert.equal(fixture.state.previewCalls, 1, 'preview fetched once');
  assert.equal(posts(fixture).filter((call) => call.route === '/api/marketing/quick-send').length, 0, 'preview-only never sends');
  assert.match(nodes.get('qs-preview').innerHTML, /جاهزة للإرسال|المستلمون المقبولون/);
  assert.match(nodes.get('toast').textContent, /لم يُرسل شيء/);
});

test('فشل طلب المعاينة يظهر في صندوق المعاينة نفسه', async () => {
  const fixture = quickFixture();
  fixture.ui.setMarketingTab('quick');
  await fixture.ui.renderMarketing();
  await tick();
  const { nodes } = fixture;
  nodes.get('qs-channel').value = 'whatsapp';
  nodes.get('qs-recipient-mode').value = 'single';
  nodes.get('qs-product-link').value = 'message';
  await addCustomer(fixture, 'user:7', 7, 'عميل سبعة', '+967700000007');
  nodes.get('qs-body').value = 'مرحبًا';
  fixture.setApi((route) => { if (route === '/api/marketing/quick-send/preview') throw new Error('اتصال المتجر غير مهيأ: السر غير مضبوط'); return { items: [] }; });
  await nodes.get('qs-only-preview-btn').onclick();
  assert.match(nodes.get('qs-preview').innerHTML, /تعذّرت المعاينة/);
  assert.match(nodes.get('qs-preview').innerHTML, /السر غير مضبوط/);
  assert.equal(posts(fixture).filter((call) => call.route === '/api/marketing/quick-send').length, 0);
});

test('campaign, occasion and reminder tabs reuse the same customer and product pickers', async () => {
  const fixture = quickFixture();
  fixture.ui.setMarketingTab('audience');
  await fixture.ui.renderMarketing();
  await tick();
  assert.ok(fixture.nodes.has('mkt-search'), 'customer picker search exists on the audience builder');
  assert.ok(fixture.nodes.has('mktBuyers-product-search'), 'product picker exists on the audience builder');
  assert.doesNotMatch(fixture.nodes.get('content').innerHTML, /id="mkt-customer-ids"|id="mkt-product-id"/);
  fixture.nodes.get('mkt-mode').value = 'selected';
  fixture.nodes.get('mkt-search').value = 'عميل سبعة';
  await last(fixture, (node) => node.dataset.pickerSearch === 'mkt').onclick();
  last(fixture, (node) => node.dataset.pickerAdd === 'mkt' && node.dataset.key === 'user:7').onclick();
  await fixture.nodes.get('mkt-audience-preview').onclick();
  assert.deepEqual([...posts(fixture).at(-1).body.customerIds], [7]);
  fixture.ui.setMarketingTab('campaign');
  await fixture.ui.renderMarketing();
  await tick();
  assert.ok(fixture.nodes.has('mktCampaignProduct-product-search'));
  const serviceOptions = fixture.nodes.get('content').innerHTML.match(/id="mkt-service"[^<]*<\/select>|id="mkt-service">.*?<\/select>/);
  assert.ok(serviceOptions);
  assert.doesNotMatch(serviceOptions[0], /value="quick"/, 'campaign form no longer offers a quick service type');
  fixture.ui.setMarketingTab('reminders');
  await fixture.ui.renderMarketing();
  await tick();
  assert.ok(fixture.nodes.has('mktReminder-product-search'));
  assert.doesNotMatch(fixture.nodes.get('content').innerHTML, /id="mkt-reminder-product"/);
  fixture.nodes.get('mkt-reminder-name').value = 'إعادة شراء';
  fixture.nodes.get('mkt-reminder-type').value = 'product_repurchase';
  fixture.nodes.get('mkt-reminder-channel').value = 'whatsapp';
  await fixture.nodes.get('mkt-reminder-save').onclick();
  assert.match(fixture.nodes.get('toast').textContent, /اختر منتج التذكير/);
  fixture.nodes.get('mktReminder-product-search').value = 'ساعة';
  await last(fixture, (node) => node.dataset.productSearch === 'mktReminder').onclick();
  last(fixture, (node) => node.dataset.productPick === 'mktReminder').onclick();
  await fixture.nodes.get('mkt-reminder-save').onclick();
  const saved = posts(fixture).find((call) => call.route === '/api/marketing/reminders');
  assert.equal(saved.body.params.productId, 55);
});
