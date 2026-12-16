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
    location: { protocol: 'http:', host: 'localhost' }, WebSocket: { OPEN: 1, CONNECTING: 0 },
    setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {},
    confirm() { return true; }, console
  });
  vm.runInContext(`${source}\nglobalThis.ui = { S, isAdmin, esc, adminDialogueHistory, adminDialogueMessage, draftPlanHtml, customerDiagnosticsHtml, loadCustomerDiagnostics, adminChatRequest, renderCommandCenter, renderConversations, navigate, openWhatsappWebManually, setApi(fn) { api = fn; } };`, context);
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
  assert.match(html, /id="run-command">إرسال/);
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
