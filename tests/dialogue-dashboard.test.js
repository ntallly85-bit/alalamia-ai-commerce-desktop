'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/dashboard/app.js'), 'utf8');

// A deliberately small DOM stub: exercises existing browser functions without a server or dependencies.
function dashboard() {
  const nodes = new Map();
  const all = [];
  const decode = (text) => text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const make = (tag = 'div', attrs = {}) => {
    const classes = new Set((attrs.class || '').split(/\s+/));
    const node = {
      tag, attrs, dataset: {}, value: decode(attrs.value || ''), disabled: 'disabled' in attrs,
      checked: 'checked' in attrs, style: {}, textContent: '', children: [], scrollHeight: 200, scrollTop: 0,
      classList: {
        add: (name) => classes.add(name), remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name),
        toggle: (name, force) => { const on = force == null ? !classes.has(name) : force; if (on) classes.add(name); else classes.delete(name); return on; }
      },
      addEventListener() {}, focus() {}, remove() { this.removed = true; },
      appendChild(child) { this.children.push(child); },
      insertAdjacentHTML(_position, html) { this._html += html; },
      querySelector(selector) {
        if (selector === 'button[type="submit"]') return this.attrs.id === 'customer-chat-form'
          ? all.findLast((item) => item.tag === 'button' && item.attrs.type === 'submit' && !item.attrs.id)
          : nodes.get('run-command');
        return query(selector);
      },
      querySelectorAll: (selector) => queryAll(selector),
      _html: ''
    };
    for (const [key, value] of Object.entries(attrs)) if (key.startsWith('data-')) {
      node.dataset[key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
    }
    Object.defineProperty(node, 'innerHTML', {
      get() { return this._html; },
      set(html) {
        this._html = html;
        if (attrs.id === 'content') {
          for (const [id, item] of nodes) if (item.dynamic) nodes.delete(id);
          for (let i = all.length - 1; i >= 0; i--) if (all[i].dynamic) all.splice(i, 1);
        }
        for (const match of html.matchAll(/<([a-z][\w-]*)\b([^>]*)>/g)) {
          const childAttrs = {};
          for (const attr of match[2].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) childAttrs[attr[1]] = decode(attr[2] || '');
          const child = make(match[1], childAttrs);
          child.dynamic = true;
          if (childAttrs.id) {
            nodes.set(childAttrs.id, child);
            if (match[1] === 'textarea') {
              const tail = html.slice(match.index + match[0].length);
              child.value = decode(tail.split('</textarea>')[0]);
            }
          }
          all.push(child);
        }
      }
    });
    return node;
  };
  const query = (selector) => selector.startsWith('#') ? nodes.get(selector.slice(1)) || null : queryAll(selector)[0] || null;
  const queryAll = (selector) => {
    if (selector.includes(' button')) return all.filter((node) => node.tag === 'button');
    return all.filter((node) => selector.split(',').some((part) => {
      part = part.trim();
      if (part.startsWith('#')) return node.attrs.id === part.slice(1);
      if (part.startsWith('[')) return Object.hasOwn(node.attrs, part.slice(1, -1));
      if (part.includes('.nav-item')) return node.classList.contains('nav-item');
      if (part.startsWith('.')) return node.classList.contains(part.slice(1));
      return false;
    }));
  };
  for (const id of ['login-form', 'logout-btn', 'nav', 'content', 'toast', 'app', 'login-screen', 'view-title', 'view-subtitle']) {
    const node = make('div', { id });
    nodes.set(id, node); all.push(node);
  }
  const context = vm.createContext({
    document: { querySelector: query, querySelectorAll: queryAll, createElement: make, addEventListener() {} },
    window: { addEventListener() {} }, localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    location: { protocol: 'http:', host: 'localhost' }, WebSocket: class { static OPEN = 1; static CONNECTING = 0; constructor(url) { this.url = url; this.readyState = 1; } close() {} send() {} },
    setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {},
    confirm() { return true; }, console
  });
  vm.runInContext(`${source}\nglobalThis.ui = { S, isAdmin, esc, adminDialogueHistory, adminDialogueMessage, draftPlanHtml, customerDiagnosticsHtml, loadCustomerDiagnostics, adminChatRequest, renderCommandCenter, renderAI, renderConversations, navigate, openWhatsappWebManually, environmentBarHtml, environmentDetailsBlock, adminEmptyStateHtml, executionPanelHtml, taskFilterMatch, aiProviderRows, aiModelsHtml, aiPriorityHtml, aiContextHtml, chatSessionsList, chatSessionCurrent, chatSessionTitle, chatSessionCreate, chatSessionSwitch, chatSessionRename, chatSessionForget, withChatSession, setApi(fn) { api = fn; } };`, context);
  return { ui: context.ui, nodes, all, window: context.window };
}

function adminFixture(ui, extra = {}) {
  ui.S.user = { id: 1, role: 'admin' };
  ui.S.token = 'test-token';
  ui.S.view = 'command-center';
  ui.setApi(async (route) => {
    if (route.startsWith('/api/ai/chat')) return { messages: [], tasks: [], capabilities: [], ...extra };
    if (route === '/api/ai/agents') return { items: [] };
    return { items: [] };
  });
}

const event = (target) => ({ target, preventDefault() {} });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('dialogue renders real roles and escapes text; legacy fallback uses actual results', () => {
  const { ui } = dashboard();
  const history = ui.adminDialogueHistory({ dialogue: { history: [{ role: 'assistant', text: '<img src=x onerror=alert(1)>' }] }, messages: [{ text: 'old command' }] });
  assert.equal(history.length, 1);
  assert.match(ui.adminDialogueMessage(history[0]), /&lt;img/);
  assert.doesNotMatch(ui.adminDialogueMessage(history[0]), /<img/);
  assert.match(ui.adminDialogueMessage({ role: 'bad" onclick="x', text: 'safe' }), /class="msg system"/);
  const fallback = ui.adminDialogueHistory({ messages: [{ text: 'طلب', result: { summary: 'نتيجة فعلية' } }] });
  assert.equal(fallback.length, 2);
  assert.equal(fallback[1].text, 'نتيجة فعلية');
  assert.equal(ui.adminDialogueHistory({ dialogue: { history: [] }, messages: [{ text: 'old' }] }).length, 0);
  assert.equal(ui.adminDialogueHistory({}).length, 0);
});

test('draft plan shows dependencies, actual status, expected result and safely escaped controls', () => {
  const { ui } = dashboard();
  const html = ui.draftPlanHtml({ goal: '<b>هدف</b>', plan: { id: 'p" onclick="bad', revision: 2, tasks: [
    { id: 'one', title: '<script>alert(1)</script>', status: 'failed', expectedResult: '<img src=x>', error: 'خطأ فعلي' },
    { id: 'two" onmouseover="bad', title: 'المهمة الثانية', dependsOn: ['one'], capability: 'store.read', status: 'blocked' }
  ] } });
  assert.match(html, /الاعتماديات: one:/);
  assert.match(html, /النتيجة المتوقعة: &lt;img/);
  assert.match(html, /خطأ فعلي/);
  assert.match(html, /فشل/);
  assert.match(html, /إضافة مهمة/);
  assert.match(html, /تشغيل الخطة/);
  assert.doesNotMatch(html, /<script>|<img|onclick="bad|onmouseover="bad/);
  assert.equal(ui.draftPlanHtml({}), '');
  const expired = ui.draftPlanHtml({ expired: true, plan: { id: 'p', tasks: [] } });
  assert.match(expired, /id="execute-chat-plan" data-locked="true" disabled/);
});

test('diagnostics are escaped and never fetched while off or for a non-admin', async () => {
  const { ui, nodes } = dashboard();
  let calls = 0;
  ui.setApi(async () => { calls++; return { items: [] }; });
  await ui.loadCustomerDiagnostics(1);
  ui.S.user = { role: 'supervisor' }; ui.S.simulatorDiagnostics = true;
  await ui.loadCustomerDiagnostics(1);
  assert.equal(calls, 0);
  const html = ui.customerDiagnosticsHtml({ items: [{ intent: '<script>x</script>', slots: { product: '<img src=x>' }, result: { status: 'trial' } }] });
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /<script>|<img/);
  assert.equal(nodes.get('content').innerHTML, '');
});

test('admin chat cannot be reached by permission or direct renderer without admin role', async () => {
  const { ui, nodes } = dashboard();
  let calls = 0;
  ui.S.user = { role: 'supervisor' }; ui.S.perms = ['*'];
  ui.setApi(async () => { calls++; return {}; });
  await ui.renderCommandCenter();
  await ui.navigate('command-center');
  assert.equal(calls, 0);
  assert.equal(ui.S.view, 'dashboard');
  assert.equal(nodes.get('content').innerHTML, '');
});

test('WhatsApp Web opens only as a manual external page and never sends or automates', () => {
  const { ui, window } = dashboard();
  const calls = [];
  window.open = (...args) => { calls.push(args); return {}; };
  assert.equal(ui.openWhatsappWebManually(), true);
  assert.deepEqual(calls, [['https://web.whatsapp.com', '_blank', 'noopener,noreferrer']]);
  assert.match(source, /لا يستخرج التطبيق Cookies أو مفاتيح الجلسة/);
  assert.doesNotMatch(source, /playwright|selenium/i);
});

test('admin renderer keeps original selectors, dialogue bubbles and command approval/result cards', async () => {
  const { ui, nodes } = dashboard();
  adminFixture(ui, {
    dialogue: { history: [{ role: 'user', text: 'مرحبا' }, { role: 'assistant', text: 'ما هدفك؟' }] },
    messages: [{ id: 7, text: 'أرسل', state: 'awaiting_approval', result: { summary: 'بانتظار الموافقة', params: { text: '<unsafe>' } } }]
  });
  await ui.renderCommandCenter();
  const html = nodes.get('content').innerHTML;
  assert.match(html, /class="msg user"/);
  assert.match(html, /class="msg assistant"/);
  assert.match(html, /ما هدفك؟/);
  assert.match(html, /data-approve-command="7"/);
  assert.match(html, /id="run-command"[^>]*>(?:(?!<\/button>)[\s\S])*إرسال/, 'the send control is labelled إرسال');
  assert.ok(nodes.has('command-text'));
  assert.ok(nodes.has('command-result'));
  assert.equal(nodes.get('run-command').onclick, undefined, 'send must only use form submit, not a second click handler');
});

test('admin double submission is blocked and a new draft survives response/refresh', async () => {
  const { ui, nodes } = dashboard();
  adminFixture(ui);
  await ui.renderCommandCenter();
  const sent = deferred();
  let posts = 0;
  ui.setApi(async (route, options) => {
    if (route === '/api/ai/chat' && options?.method === 'POST') { posts++; return sent.promise; }
    if (route.startsWith('/api/ai/chat')) return { messages: [], tasks: [], capabilities: [] };
    return { items: [] };
  });
  nodes.get('command-text').value = 'الرسالة الأولى';
  const form = nodes.get('admin-chat-form');
  form.onsubmit(event(form));
  form.onsubmit(event(form));
  assert.equal(posts, 1);
  assert.equal(ui.S.adminBusy, true);
  nodes.get('command-text').value = 'مسودة متابعة';
  nodes.get('command-text').oninput({ target: nodes.get('command-text') });
  sent.resolve({ status: 'pending', reply: 'ما التفاصيل؟', dialogue: { history: [{ role: 'assistant', text: 'ما التفاصيل؟' }] } });
  await tick();
  assert.equal(ui.S.adminBusy, false);
  assert.equal(ui.S.adminDraft, 'مسودة متابعة');
  assert.equal(nodes.get('command-text').value, 'مسودة متابعة');
  assert.match(nodes.get('content').innerHTML, /ما التفاصيل؟/);
});

test('admin failed send retains typed text and re-enables send', async () => {
  const { ui, nodes } = dashboard();
  adminFixture(ui);
  await ui.renderCommandCenter();
  ui.setApi(async () => { throw new Error('خطأ اختبار'); });
  nodes.get('command-text').value = 'لا تفقد هذه الرسالة';
  nodes.get('admin-chat-form').onsubmit(event(nodes.get('admin-chat-form')));
  await tick();
  assert.equal(ui.S.adminDraft, 'لا تفقد هذه الرسالة');
  assert.equal(nodes.get('command-text').value, 'لا تفقد هذه الرسالة');
  assert.equal(nodes.get('run-command').disabled, false);
  assert.match(nodes.get('command-result').textContent, /خطأ اختبار/);
});

test('plan editor sends add/replace/remove/run contract and preserves message draft', async () => {
  const { ui, nodes, all } = dashboard();
  const plan = { id: 'plan-1', revision: 1, tasks: [{ id: 'task-1', title: 'راجع الطلبات', text: 'راجع الطلبات' }] };
  const responses = [];
  const calls = [];
  adminFixture(ui, { dialogue: { history: [], plan } });
  ui.S.adminDraft = 'رسالة لم ترسل';
  ui.setApi(async (route, options) => {
    if (options?.method) { calls.push({ route, ...options }); return { reply: 'تحديث الخطة', dialogue: { history: [], plan } }; }
    if (route.startsWith('/api/ai/chat')) return { messages: [], tasks: [], capabilities: [], dialogue: { history: [], plan } };
    return { items: responses };
  });
  await ui.renderCommandCenter();
  nodes.get('plan-add-task').onclick();
  nodes.get('plan-task-text').value = 'مهمة جديدة';
  await nodes.get('plan-task-form').onsubmit(event(nodes.get('plan-task-form')));
  assert.equal(calls[0].route, '/api/ai/chat/plan');
  assert.equal(calls[0].method, 'PATCH');
  assert.equal(calls[0].body.action, 'add');
  assert.equal(calls[0].body.planId, 'plan-1');
  all.find((node) => node.dataset.planEdit === 'task-1').onclick();
  nodes.get('plan-task-text').value = 'تعديل فعلي';
  await nodes.get('plan-task-form').onsubmit(event(nodes.get('plan-task-form')));
  assert.equal(calls[1].body.action, 'replace');
  assert.equal(calls[1].body.taskId, 'task-1');
  await all.find((node) => node.dataset.planRemove === 'task-1').onclick();
  assert.equal(calls[2].body.action, 'remove');
  await nodes.get('execute-chat-plan').onclick();
  assert.equal(calls[3].route, '/api/ai/chat/plan/execute');
  assert.equal(calls[3].body.planId, 'plan-1');
  assert.equal(ui.S.adminDraft, 'رسالة لم ترسل');
});

test('customer simulator diagnostics stay outside bubbles and failed send keeps draft with one POST', async () => {
  const { ui, nodes } = dashboard();
  ui.S.user = { role: 'admin' }; ui.S.token = 'test-token'; ui.S.view = 'conversations'; ui.S.simulatorId = 4;
  const pending = deferred();
  let posts = 0;
  const conversation = { id: 4, status: 'open', messages: [{ role: 'assistant', content: 'طلبك التجريبي #12', createdAt: null }] };
  ui.setApi(async (route, options) => {
    if (route.endsWith('/messages')) { posts++; return pending.promise; }
    if (route.includes('?')) return { items: [conversation] };
    return conversation;
  });
  await ui.renderConversations();
  const html = nodes.get('content').innerHTML;
  assert.match(html, /customer-diagnostics hidden/);
  assert.match(html, /طلبك التجريبي #12/);
  assert.ok(html.indexOf('id="customer-diagnostics"') > html.indexOf('id="customer-chat-form"'));
  nodes.get('customer-chat-text').value = 'أريد منتجا';
  const form = nodes.get('customer-chat-form');
  const first = form.onsubmit(event(form));
  await form.onsubmit(event(form));
  assert.equal(posts, 1);
  pending.reject(new Error('تعذر الإرسال'));
  await first;
  assert.equal(ui.S.simulatorDrafts[4], 'أريد منتجا');
  assert.equal(nodes.get('customer-chat-text').value, 'أريد منتجا');
  assert.equal(ui.S.simulatorBusy, false);
});

test('customer next-message draft survives a successful send and a live refresh', async () => {
  const { ui, nodes } = dashboard();
  ui.S.user = { role: 'admin' }; ui.S.token = 'test-token'; ui.S.view = 'conversations'; ui.S.simulatorId = 4;
  const pending = deferred();
  const conversation = { id: 4, status: 'open', messages: [] };
  ui.setApi(async (route) => {
    if (route.endsWith('/messages')) return pending.promise;
    if (route.includes('?')) return { items: [conversation] };
    return conversation;
  });
  await ui.renderConversations();
  nodes.get('customer-chat-text').value = 'أريد هاتف';
  const form = nodes.get('customer-chat-form');
  const send = form.onsubmit(event(form));
  nodes.get('customer-chat-text').value = 'كم سعره؟';
  nodes.get('customer-chat-text').oninput({ target: nodes.get('customer-chat-text') });
  await ui.renderConversations();
  pending.resolve({});
  await send;
  assert.equal(ui.S.simulatorDrafts[4], 'كم سعره؟');
  assert.equal(nodes.get('customer-chat-text').value, 'كم سعره؟');
  assert.equal(nodes.get('customer-chat-form').querySelector('button[type="submit"]').disabled, false);
});

test('diagnostics toggle requests the active session only when explicitly enabled', async () => {
  const { ui, nodes } = dashboard();
  ui.S.user = { role: 'admin' }; ui.S.token = 'test-token'; ui.S.view = 'conversations'; ui.S.simulatorId = 9;
  const calls = [];
  ui.setApi(async (route) => {
    calls.push(route);
    if (route.endsWith('/diagnostics')) return { items: [{ intent: 'purchase', capability: 'trial.order.create', result: '<unsafe>' }] };
    if (route.includes('?')) return { items: [] };
    return { id: 9, messages: [] };
  });
  await ui.renderConversations();
  assert.equal(calls.filter((route) => route.endsWith('/diagnostics')).length, 0);
  const toggle = nodes.get('customer-diagnostics-toggle');
  toggle.checked = true;
  toggle.onchange();
  await tick();
  assert.ok(calls.includes('/api/customer-chat/sessions/9/diagnostics'));
  assert.match(nodes.get('customer-diagnostics-items').innerHTML, /trial.order.create/);
  assert.match(nodes.get('customer-diagnostics-items').innerHTML, /&lt;unsafe&gt;/);
  toggle.checked = false;
  toggle.onchange();
  assert.equal(nodes.get('customer-diagnostics-items').textContent, '');
  ui.S.user = { role: 'support' };
  await ui.renderConversations();
  assert.equal(nodes.has('customer-diagnostics-toggle'), false);
  assert.equal(nodes.has('customer-diagnostics'), false);
});

test('failed plan edit preserves editor text and admin send draft', async () => {
  const { ui, nodes } = dashboard();
  adminFixture(ui, { dialogue: { history: [], plan: { id: 'p', tasks: [] } } });
  ui.S.adminDraft = 'رسالة لاحقة';
  await ui.renderCommandCenter();
  nodes.get('plan-add-task').onclick();
  nodes.get('plan-task-text').value = 'مهمة غير محفوظة';
  ui.setApi(async () => { throw new Error('تعذر تعديل الخطة'); });
  await nodes.get('plan-task-form').onsubmit(event(nodes.get('plan-task-form')));
  assert.equal(ui.S.planEditor.text, 'مهمة غير محفوظة');
  assert.equal(ui.S.adminDraft, 'رسالة لاحقة');
  assert.equal(nodes.get('plan-task-text').value, 'مهمة غير محفوظة');
  assert.equal(ui.S.adminBusy, false);
});

test('environment bar shows real availability, disables unavailable Windows but keeps SSH management reachable', () => {
  const { ui } = dashboard();
  const environments = [
    { id: 'termux', name: 'Termux / Android Shell', available: false, connected: false, reason: 'لا يوجد عامل Termux معتمد', items: [], capabilities: [] },
    { id: 'windows', name: 'Windows CMD', available: false, connected: false, reason: 'غير متاح: لا يوجد عامل Windows مسجل', items: [], capabilities: [] },
    { id: 'ssh', name: 'SSH', available: false, connected: false, reason: 'غير متاح: لا توجد اتصالات SSH محفوظة', items: [], capabilities: [] },
    { id: 'desktop', name: 'سطح المكتب', available: true, connected: true, reason: null, items: [{ id: 'desktop', name: 'خدمات سطح المكتب', connected: true }], capabilities: [{ id: 'store.orders.today', name: 'طلبات اليوم', available: true }] }
  ];
  const html = ui.environmentBarHtml(environments, 'auto', { environmentReason: 'اخترت Termux لأن الطلب يذكره', autoEnvironment: 'termux' });
  assert.match(html, /data-env="auto"/);
  assert.match(html, /data-env="windows"[^>]*disabled/);
  assert.doesNotMatch(html, /data-env="ssh"[^>]*disabled/, 'SSH chip stays clickable so connections can be managed');
  assert.match(html, /id="open-ssh-manager"/, 'SSH management is reachable from the environment panel');
  assert.match(html, /لا يوجد عامل Windows/);
  assert.match(html, /البيئة المقترحة للطلب الأخير: Termux/);
  assert.match(html, /data-env="desktop"/);
  assert.match(html, /لا يوجد عامل Termux معتمد/);
  const selected = ui.environmentBarHtml(environments, 'ssh', {});
  assert.match(selected, /note danger/);
  assert.match(selected, /لا توجد اتصالات SSH/);
});

test('execution panel renders verification, environment and real retry/cancel actions', () => {
  const { ui } = dashboard();
  const failed = ui.executionPanelHtml({ id: 12, text: 'فحص', state: 'failed', status: 'failed', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:01:00Z', result: { environment: 'termux', service: 'عامل Termux: phone', error: 'فشل التحقق', summary: 'فشل الفحص' } });
  assert.match(failed, /Termux/);
  assert.match(failed, /لم تتحقق النتيجة/);
  assert.match(failed, /data-retry-command="12"/);
  assert.match(failed, /فشل التحقق/);
  const verified = ui.executionPanelHtml({ id: 13, text: 'طلبات', state: 'completed_verified', status: 'completed', result: { environment: 'desktop', summary: '5 طلبات' } });
  assert.match(verified, /تم التحقق من النتيجة/);
  assert.doesNotMatch(verified, /data-retry-command/);
  assert.equal(ui.executionPanelHtml(null), '<div class="empty">لا يوجد تنفيذ بعد. أرسل طلبًا لبدء مهمة.</div>');
});

test('task filters match the real task states', () => {
  const { ui } = dashboard();
  assert.equal(ui.taskFilterMatch({ status: 'active' }, 'active'), true);
  assert.equal(ui.taskFilterMatch({ status: 'cancelled' }, 'active'), false);
  assert.equal(ui.taskFilterMatch({ status: 'paused', lastStatus: 'failed' }, 'failed'), true);
  assert.equal(ui.taskFilterMatch({ status: 'active', lastStatus: 'succeeded' }, 'completed'), true);
  assert.equal(ui.taskFilterMatch({ status: 'active' }, 'all'), true);
});

test('command center renders the environment bar, execution monitor, task filters and real terminal panel', async () => {
  const { ui, nodes } = dashboard();
  ui.S.user = { id: 1, role: 'admin' };
  ui.S.token = 'token';
  ui.S.view = 'command-center';
  ui.setApi(async (route) => {
    if (route.startsWith('/api/ai/chat?limit=40')) return {
      messages: [{ id: 5, text: 'افحص مشروع', state: 'failed', status: 'failed', result: { environment: 'termux', error: 'فشل', summary: 'فشل الفحص' } }],
      tasks: [{ id: 2, name: 'تقرير', commandText: 'اعرض المبيعات', taskType: 'recurring', scheduleKind: 'daily', status: 'active', lastStatus: 'succeeded' }],
      capabilities: [], dialogue: { history: [], environment: 'auto', autoEnvironment: 'termux', environmentReason: 'الطلب يذكر Termux' },
      environments: [
        { id: 'termux', name: 'Termux', available: true, connected: true, items: [{ id: 1, name: 'phone', connected: true, tools: { npm: '10.0.0' } }], capabilities: [{ id: 'worker.termux.project.scan', name: 'فحص مشروع', available: true }] },
        { id: 'ssh', name: 'SSH', available: false, connected: false, reason: 'لا توجد اتصالات SSH', items: [], capabilities: [] }
      ]
    };
    if (route === '/api/ai/agents') return { items: [{ id: 1, name: 'وكيل', capabilities: ['sales'], enabled: true }] };
    if (route === '/api/ai/monitoring') return { providers: [{ id: 1, name: 'Ollama', enabled: true }], aiLogs: [] };
    if (route.startsWith('/api/ai/chat/logs')) return { items: [] };
    return { items: [] };
  });
  await ui.renderCommandCenter();
  const html = nodes.get('content').innerHTML;
  assert.match(html, /id="admin-chat-body"/);
  assert.match(html, /data-env="auto"/);
  assert.doesNotMatch(html, /data-env="ssh"[^>]*disabled/, 'SSH chip stays clickable so connections can be managed');
  assert.match(html, /id="open-ssh-manager"/, 'SSH management is reachable from the environment panel');
  assert.match(html, /مراقبة التنفيذ/);
  assert.match(html, /data-retry-command="5"/);
  assert.match(html, /data-task-filter="active"/);
  assert.match(html, /id="admin-terminal-output"/);
  assert.match(html, /فحص مشروع/);
  assert.match(html, /AI: Ollama/);
  assert.match(html, /data-open-view="ai"[^>]*title="المزود/, 'the provider pill opens AI settings');
  assert.match(html, /data-open-view="android-devices"/, 'Android devices stay reachable from the environment panel');
  assert.match(html, /data-open-view="connection"/, 'the bridge page stays reachable from the environment panel');
  assert.match(html, /class="ac-env-missing[^"]*"/, 'blocked environments list their reason instead of hiding it in a tooltip');
});

test('AI settings page renders real provider state, tabs and never a fake connected badge', async () => {
  const { ui, nodes } = dashboard();
  ui.S.user = { id: 1, role: 'admin' };
  ui.S.token = 'token';
  ui.S.view = 'ai';
  ui.S.aiTab = 'providers';
  ui.setApi(async (route) => {
    if (route === '/api/ai/providers') return { items: [{ id: 1, name: 'Ollama local', type: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:1.5b', enabled: true, priority: 1 }] };
    if (route === '/api/ai/prompts') return { active: 1, versions: [{ version: 1, content: 'تعليمات نشطة كافية للاختبار', updatedAt: '2026-01-01T00:00:00Z' }] };
    if (route === '/api/ai/persona') return { dialect: 'fusha', tone: 'professional', verbosity: 'concise', customerRules: '' };
    if (route === '/api/ai/prompts/active') return { active: 1, content: 'تعليمات نشطة' };
    if (route === '/api/ai/status') return { providers: [{ id: 1, name: 'Ollama local', ok: false, hasModel: false, error: 'Ollama غير متاح' }], ollama: { model: 'qwen2.5:1.5b', ok: false, hasModel: false, error: 'Ollama غير متاح' } };
    if (route === '/api/ai/tests') return { items: [{ at: '2026-01-01T00:00:00Z', provider: 'Ollama local', model: 'qwen2.5:1.5b', ok: false, error: 'Ollama غير متاح', steps: [] }], providerStatus: { 1: { ok: false, at: '2026-01-01T00:00:00Z' } } };
    if (route === '/api/ai/settings') return { settings: { enabled: true, provider: 'auto', maxIterations: 6, maxContextMessages: 24, temperature: 0.3, timeoutMs: 120000, retries: 1, maxOutputTokens: 0 }, limits: {} };
    if (route === '/api/ai/chat?limit=1') return { dialogue: { history: [{ role: 'user', text: 'x' }], environment: 'auto' } };
    return { items: [] };
  });
  await ui.renderAI();
  const html = nodes.get('content').innerHTML;
  assert.match(html, /data-ai-tab="providers"/);
  assert.match(html, /data-ai-tab="models"/);
  assert.match(html, /data-ai-tab="performance"/);
  assert.match(html, /Ollama local/);
  assert.match(html, /غير متاح/);
  assert.match(html, /Ollama غير متاح/);
  assert.doesNotMatch(html, /متصل والنموذج موجود/);
  assert.match(html, /data-test-ai="1"/);
  assert.match(html, /data-ai-models="1"/);
});

test('AI models, priority and context views expose only real values and explicit gaps', () => {
  const { ui } = dashboard();
  const providers = [{ id: 1, name: 'Ollama local', model: 'qwen2.5:1.5b', enabled: true, priority: 1, baseUrl: 'http://127.0.0.1:11434' }];
  const discovered = ui.aiModelsHtml(providers);
  assert.match(discovered, /لم يُجرَ الاكتشاف/);
  assert.doesNotMatch(discovered, /qwen2.5:1.5b<\/strong>/, 'no model is shown before real discovery');
  const context = ui.aiContextHtml({ maxContextMessages: 24 }, { dialogue: { history: [{ role: 'user' }], environment: 'termux' } });
  assert.match(context, /24/);
  assert.match(context, /رسائل الجلسة الحالية<\/dt><dd>1/);
  assert.match(context, /Termux/);
  assert.match(context, /منفصلة تمامًا/);
  const priority = ui.aiPriorityHtml({ provider: 'auto' }, providers, [{ ok: false, provider: 'Ollama local', at: '2026-01-01T00:00:00Z', error: 'انتهت المهلة' }]);
  assert.match(priority, /أساسي/);
  assert.match(priority, /انتهت المهلة/);
  assert.match(priority, /لا يُستخدم مزود متوقف كبديل/);
});

test('environment chips follow intent order and only non-SSH details fold', () => {
  const { ui } = dashboard();
  const environments = [
    { id: 'termux', name: 'Termux', available: false, connected: false, reason: 'لا يوجد عامل', items: [], capabilities: [] },
    { id: 'android', name: 'هاتف Android', available: false, connected: false, reason: 'لا يوجد جهاز', items: [], capabilities: [] },
    { id: 'desktop', name: 'سطح المكتب', available: true, connected: true, items: [{ id: 'desktop', name: 'خدمات سطح المكتب', connected: true }], capabilities: [] },
    { id: 'windows', name: 'Windows CMD', available: false, connected: false, reason: 'لا يوجد عامل', items: [], capabilities: [] },
    { id: 'ssh', name: 'SSH', available: false, connected: false, reason: 'لا توجد اتصالات', items: [], capabilities: [] },
    { id: 'store', name: 'جسر المتجر', available: false, connected: false, reason: 'غير مهيأ', items: [], capabilities: [] },
    { id: 'ai', name: 'مزود الذكاء', available: true, connected: null, items: [], capabilities: [] }
  ];
  const order = [...ui.environmentBarHtml(environments, 'auto', {}).matchAll(/data-env="([a-z]+)"/g)].map((match) => match[1]);
  assert.deepEqual(order, ['auto', 'ssh', 'ai', 'termux', 'windows', 'desktop', 'android', 'store']);
  assert.match(ui.environmentBarHtml(environments, 'desktop', {}), /<details class="env-details-fold">/);
  assert.doesNotMatch(ui.environmentBarHtml(environments, 'ssh', {}), /env-details-fold/, 'SSH keeps its manager expanded');
});

test('admin empty state offers examples that only fill the composer', () => {
  const { ui } = dashboard();
  const html = ui.adminEmptyStateHtml();
  assert.match(html, /data-suggestion="افحص مشروع Desktop في Termux"/);
  assert.match(html, /لا تنفّذ شيئًا/);
  assert.doesNotMatch(html, /data-approve-command|data-run-command/, 'examples never trigger execution');
});

test('AI page renders a real status strip and accessible tabs', async () => {
  const { ui, nodes } = dashboard();
  ui.S.user = { id: 1, role: 'admin' };
  ui.S.token = 'token';
  ui.S.view = 'ai';
  ui.S.aiTab = 'providers';
  ui.setApi(async (route) => {
    if (route === '/api/ai/providers') return { items: [{ id: 1, name: 'Ollama local', type: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:1.5b', enabled: true, priority: 1 }] };
    if (route === '/api/ai/prompts') return { active: 1, versions: [{ version: 1, content: 'تعليمات', updatedAt: '2026-01-01T00:00:00Z' }] };
    if (route === '/api/ai/persona') return { dialect: 'fusha', tone: 'professional', verbosity: 'concise', customerRules: '' };
    if (route === '/api/ai/prompts/active') return { active: 1, content: 'تعليمات' };
    if (route === '/api/ai/status') return { providers: [], ollama: { model: 'qwen2.5:1.5b', ok: false, hasModel: false, error: 'Ollama غير متاح' } };
    if (route === '/api/ai/tests') return { items: [{ at: '2026-01-01T00:00:00Z', provider: 'Ollama local', ok: false, latencyMs: 42, error: 'Ollama غير متاح', steps: [] }], providerStatus: {} };
    if (route === '/api/ai/settings') return { settings: { enabled: false, provider: 'auto' }, limits: {} };
    return { items: [] };
  });
  await ui.renderAI();
  const html = nodes.get('content').innerHTML;
  assert.equal((html.match(/class="ai-tile /g) || []).length, 4, 'four real status tiles');
  assert.match(html, /class="ai-tile warn"><span class="ai-tile-label">المزود الأساسي<\/span><span class="ai-tile-value" >تلقائي حسب الأولوية/);
  assert.match(html, /role="tab"[^>]*aria-selected="true"/);
  assert.match(html, /aria-controls="ai-tab-panel"/);
  assert.match(html, /id="ai-tab-panel"/);
  assert.match(html, /تحليل الذكاء معطّل/, 'disabled AI shows an explicit banner');
  assert.match(html, /42ms/, 'last test latency is shown when recorded');
});

test('admin chat sessions: new conversation, switching, rename and delete are real and session-scoped', async () => {
  const { ui, nodes } = dashboard();
  const calls = [];
  ui.S.user = { id: 1, role: 'admin' };
  ui.S.token = 'test-token';
  ui.S.view = 'command-center';
  ui.setApi(async (route, options) => {
    calls.push({ route, body: options?.body });
    if (route.startsWith('/api/ai/chat')) return { messages: [], tasks: [], capabilities: [], dialogue: { history: [], sessionId: ui.chatSessionCurrent() } };
    return { items: [] };
  });
  await ui.renderCommandCenter();
  let html = nodes.get('content').innerHTML;
  assert.match(html, /data-session-row="default"/);
  assert.match(html, /id="ac-new-chat"/);
  assert.match(html, /id="ac-clear-chat"/);
  assert.match(html, /id="ac-drawer-toggle"/);
  assert.match(html, /role="tab"[^>]*data-chat-drawer="conversations"/);
  assert.match(html, /role="tab"[^>]*data-chat-drawer="tasks"/);
  assert.match(html, /class="ac-drawer-panel" data-panel="conversations">/);
  assert.match(html, /class="ac-drawer-panel" hidden data-panel="tasks">/);
  assert.ok(calls.some((call) => call.route === '/api/ai/chat?limit=40&sessionId=default'), 'the first load reads the active session only');

  const created = ui.chatSessionCreate();
  assert.equal(ui.chatSessionSwitch(created), true);
  assert.equal(ui.chatSessionCurrent(), created);
  await ui.renderCommandCenter();
  assert.ok(calls.some((call) => call.route === `/api/ai/chat?limit=40&sessionId=${created}`), 'switching reloads that session');
  html = nodes.get('content').innerHTML;
  assert.match(html, new RegExp(`data-session-row="${created}"`));

  await ui.adminChatRequest('/api/ai/chat', { method: 'POST', body: { text: 'اعرض الطلبات' } });
  const sent = calls.filter((call) => call.route === '/api/ai/chat').pop();
  assert.equal(sent.body.sessionId, created, 'every chat call carries the active session');

  assert.equal(ui.chatSessionRename(created, 'مبيعات الأسبوع'), true);
  assert.equal(ui.chatSessionTitle(created), 'مبيعات الأسبوع');
  assert.equal(ui.chatSessionRename(created, '   '), false);

  assert.equal(ui.chatSessionForget(created), true);
  assert.equal(ui.chatSessionCurrent(), 'default');
  assert.equal(ui.chatSessionForget('default'), false, 'the default conversation is never removed');
});

test('new chat button opens a fresh server session instead of wiping the visible one', async () => {
  const { ui, nodes } = dashboard();
  const posts = [];
  adminFixture(ui);
  const baseApi = async (route) => ({ messages: [], tasks: [], capabilities: [] });
  ui.setApi(async (route, options) => { if (options?.method === 'POST') posts.push({ route, body: options.body }); return baseApi(route, options); });
  await ui.renderCommandCenter();
  const before = ui.chatSessionCurrent();
  await nodes.get('reset-admin-chat').onclick();
  const after = ui.chatSessionCurrent();
  assert.notEqual(after, before);
  const reset = posts.filter((post) => post.route === '/api/ai/chat/reset').pop();
  assert.equal(reset.body.sessionId, after, 'the reset targets the new conversation');
  assert.ok(ui.chatSessionsList().some((item) => item.id === before), 'the previous conversation stays in the list');
});

test('assistant replies expose copy/retry/details and execution detail stays inside the conversation', async () => {
  const { ui, nodes } = dashboard();
  const history = [{ role: 'user', text: 'افحص مشروع Desktop' }, { role: 'assistant', text: 'سأفحص المشروع بعد موافقتك.' }];
  const reply = ui.adminDialogueMessage(history[1], history, 1);
  assert.match(reply, /class="msg assistant"/);
  assert.match(reply, /data-copy-reply/);
  assert.match(reply, /data-retry-text="افحص مشروع Desktop"/);
  assert.match(reply, /data-reply-details/);
  assert.doesNotMatch(reply, /<div class="bubble">/, 'assistant text is not wrapped in a user bubble');

  adminFixture(ui, { messages: [{ id: 9, text: 'افحص', state: 'completed_verified', status: 'completed', result: { environment: 'termux', summary: 'تم الفحص' } }], dialogue: { history } });
  await ui.renderCommandCenter();
  const html = nodes.get('content').innerHTML;
  const body = html.indexOf('id="admin-chat-body"');
  const exec = html.indexOf('id="ac-exec"');
  const terminal = html.indexOf('id="admin-terminal-output"');
  assert.ok(body > -1 && exec > body && terminal > exec, 'execution log is rendered inside the conversation body');
  assert.match(html, /<summary><span>مراقبة التنفيذ<\/span>/);
  assert.match(html, /id="run-command"[^>]*aria-label="إرسال"/);
  assert.match(html, /id="environment-result"/);
});
