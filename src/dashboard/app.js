'use strict';

const S = {
  token: localStorage.getItem('alalamia_token') || null,
  user: null,
  perms: [],
  view: 'dashboard',
  conversations: [],
  activeConversation: null,
  ws: null,
  wsGeneration: 0,
  wsReconnectTimer: null,
  wsReconnectDelay: 1000,
  wsState: { label: 'غير متصل', state: 'off' },
  employees: [],
  statusTimer: null,
  pillTimer: null
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (value) => value ? new Date(value).toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' }) : '—';
const money = (value) => Number(value || 0).toLocaleString('ar-EG', { maximumFractionDigits: 2 });

const TITLES = {
  dashboard: ['لوحة الإحصائيات', 'نظرة سريعة على المحادثات والاتصال'],
  conversations: ['المحادثات', 'إدارة المحادثات النشطة والردود'],
  customers: ['العملاء', 'بيانات العملاء القادمة من القنوات'],
  employees: ['الموظفون', 'الحسابات والصلاحيات'],
  roles: ['الأدوار والصلاحيات', 'مصفوفة الصلاحيات لكل دور'],
  'android-devices': ['أجهزة Android', 'تسجيل الأجهزة واعتمادها ومتابعة حالتها'],
  'android-data': ['إدارة بيانات الهواتف', 'بيانات يرسلها الهاتف بعد موافقة مالكه والأذونات الرسمية'],
  channels: ['القنوات', 'قنوات التواصل وربط واتساب'],
  whatsapp: ['حسابات واتساب', 'أرقام واتساب المرتبطة بالقنوات'],
  campaigns: ['الحملات', 'الرسائل الجماعية تتطلب موافقة صريحة'],
  'command-center': ['مركز قيادة الذكاء الاصطناعي', 'أرسل أوامر عربية، راجع الخطة، ووافق على العمليات الحساسة'],
  ai: ['إعدادات الذكاء الاصطناعي', 'مزودات النماذج المحلية والتحقق منها'],
  knowledge: ['معرفة المتجر', 'التصنيفات والعلامات والبائعون'],
  connection: ['الاتصال والجسر', 'عنوان جسر Laravel ومفتاح الأمان'],
  logs: ['سجل الأخطاء', 'أحداث النظام والأخطاء'],
  reports: ['التقارير', 'ملخص الأداء اليومي'],
  backup: ['النسخ الاحتياطي', 'حفظ واستعادة قاعدة البيانات المحلية'],
  settings: ['الإعدادات', 'إعدادات التطبيق والحساب']
};

function hasPerm(permission) {
  return S.perms.includes('*') || S.perms.includes(permission);
}

async function api(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (S.token) headers.Authorization = `Bearer ${S.token}`;
  const res = await fetch(path, { method: options.method || 'GET', headers, body: options.body ? JSON.stringify(options.body) : undefined });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok || payload.ok === false) {
    const error = new Error(payload?.error?.message || `فشل الطلب (${res.status})`);
    error.code = payload?.error?.code;
    if (res.status === 401) logout();
    throw error;
  }
  return payload.data;
}

function toast(message, type = '') {
  const node = $('#toast');
  node.textContent = message;
  node.className = `toast ${type}`;
  setTimeout(() => node.classList.add('hidden'), 3200);
}

function guard(fn) {
  return async (...args) => {
    try { await fn(...args); } catch (error) { toast(error.message, 'error'); }
  };
}

function modal(title, body, onSubmit, { wide = false } = {}) {
  $('#modal-root').innerHTML = `<div class="modal-backdrop"><div class="modal ${wide ? 'wide' : ''}">
    <h3>${esc(title)}</h3><form id="modal-form">${body}<div class="modal-actions">
    <button type="button" class="btn" id="modal-cancel">إلغاء</button>
    <button type="submit" class="btn primary">حفظ</button></div></form></div></div>`;
  $('#modal-cancel').onclick = () => { $('#modal-root').innerHTML = ''; };
  $('#modal-form').onsubmit = async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.target).entries());
    try {
      await onSubmit(data);
      $('#modal-root').innerHTML = '';
    } catch (error) { toast(error.message, 'error'); }
  };
}

function closeModal() { $('#modal-root').innerHTML = ''; }

/* ----------------------------- auth ----------------------------- */

$('#login-form').onsubmit = async (event) => {
  event.preventDefault();
  $('#login-error').textContent = '';
  try {
    const data = await api('/api/auth/login', { method: 'POST', body: { username: $('#login-username').value, password: $('#login-password').value, totpCode: $('#login-totp').value || undefined } });
    S.token = data.token;
    localStorage.setItem('alalamia_token', data.token);
    await boot();
  } catch (error) {
    if (error.code === 'TOTP_REQUIRED') $('#totp-login-field').classList.remove('hidden');
    $('#login-error').textContent = error.message;
  }
};

$('#logout-btn').onclick = () => logout();

function logout() {
  if (S.token) api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  S.token = null; S.user = null; S.perms = [];
  localStorage.removeItem('alalamia_token');
  S.wsGeneration += 1;
  if (S.wsReconnectTimer) { clearTimeout(S.wsReconnectTimer); S.wsReconnectTimer = null; }
  if (S.ws) { S.ws.close(1000, 'logout'); S.ws = null; }
  setWsStatus('غير متصل', 'off');
  $('#app').classList.add('hidden');
  $('#login-screen').classList.remove('hidden');
}

async function boot() {
  if (!S.token) return;
  try {
    const me = await api('/api/auth/me');
    S.user = me.user;
    S.perms = me.permissions;
    $('#user-name').textContent = me.user.name;
    $('#user-role').textContent = me.user.role;
    $('#login-screen').classList.add('hidden');
    $('#app').classList.remove('hidden');
    $$('#nav .nav-item').forEach((btn) => {
      const perm = btn.dataset.perm;
      btn.classList.toggle('hidden', !!perm && !hasPerm(perm));
    });
    connectWs();
    await navigate('dashboard');
    refreshBridgePill();
    if (S.pillTimer) clearInterval(S.pillTimer);
    S.pillTimer = setInterval(refreshBridgePill, 60000);
  } catch {
    logout();
  }
}

function connectWs() {
  if (!S.token) return;
  if (S.wsReconnectTimer) { clearTimeout(S.wsReconnectTimer); S.wsReconnectTimer = null; }
  const generation = ++S.wsGeneration;
  if (S.ws) S.ws.close(1000, 'reconnect');
  setWsStatus('جاري الاتصال', 'warn');
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const wsUrl = `${proto}://${location.host}/ws?token=${encodeURIComponent(S.token)}`;
  const ws = new WebSocket(wsUrl);
  S.ws = ws;
  ws.onopen = () => {
    if (generation !== S.wsGeneration || S.ws !== ws) return;
    S.wsReconnectDelay = 1000;
    setWsStatus('متصل', 'ok');
  };
  ws.onerror = () => {
    if (generation === S.wsGeneration && S.ws === ws) setWsStatus('غير متصل', 'off');
  };
  ws.onclose = (event) => {
    if (generation !== S.wsGeneration || S.ws !== ws) return;
    S.ws = null;
    setWsStatus('غير متصل', 'off');
    if (event.code === 1000 && !S.token) return;
    const delay = S.wsReconnectDelay;
    S.wsReconnectDelay = Math.min(S.wsReconnectDelay * 2, 30000);
    S.wsReconnectTimer = setTimeout(() => connectWs(), delay);
  };
  ws.onmessage = (event) => {
    try {
      const { event: name } = JSON.parse(event.data);
      if (name === 'message.created' || name === 'conversation.updated') {
        if (S.view === 'conversations') renderConversations().catch(() => {});
        if (S.view === 'dashboard') renderDashboard().catch(() => {});
      }
    } catch { /* ignore */ }
  };
}

function setWsStatus(label, state) {
  S.wsState = { label, state };
  const pill = $('#ws-status');
  if (pill) {
    pill.textContent = label;
    pill.className = `status-pill ${state}`;
    pill.title = state === 'ok'
      ? 'الخادم المحلي متصل — قناة التحديث الفوري تعمل'
      : 'الخادم المحلي غير متصل — تُعاد المحاولة تلقائيًا';
  }
  const local = $('#local-server-pill');
  if (local) {
    local.textContent = label;
    local.className = `status-pill ${state}`;
  }
}

function ensureWs() {
  if (!S.token) return;
  if (S.ws && (S.ws.readyState === WebSocket.OPEN || S.ws.readyState === WebSocket.CONNECTING)) return;
  connectWs();
}

setInterval(ensureWs, 15000);
window.addEventListener('online', ensureWs);
document.addEventListener('visibilitychange', () => { if (!document.hidden) ensureWs(); });

async function refreshBridgePill() {
  try {
    const status = await api('/api/bridge/status');
    const pill = $('#bridge-pill');
    if (!status.configured) { pill.textContent = 'الجسر: غير مهيأ'; pill.className = 'status-pill off'; }
    else if (status.connected) { pill.textContent = 'الجسر: متصل'; pill.className = 'status-pill ok'; }
    else if (status.secretError || status.stage === 'config') { pill.textContent = 'الجسر: مشكلة بالسر'; pill.className = 'status-pill warn'; }
    else { pill.textContent = 'الجسر: غير متصل'; pill.className = 'status-pill warn'; }
  } catch { /* ignore */ }
}

/* ----------------------------- navigation ----------------------------- */

$('#nav').addEventListener('click', (event) => {
  const btn = event.target.closest('.nav-item');
  if (!btn) return;
  navigate(btn.dataset.view);
});

async function navigate(view) {
  S.view = view;
  if (S.statusTimer) { clearInterval(S.statusTimer); S.statusTimer = null; }
  $$('#nav .nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  const [title, subtitle] = TITLES[view] || ['', ''];
  $('#view-title').textContent = title;
  $('#view-subtitle').textContent = subtitle;
  $('#content').innerHTML = '<div class="empty">جارٍ التحميل…</div>';
  const render = RENDERERS[view];
  if (!render) return;
  try { await render(); } catch (error) { $('#content').innerHTML = `<div class="note danger">${esc(error.message)}</div>`; }
}

/* ----------------------------- dashboard ----------------------------- */

async function renderDashboard() {
  const [stats, conversations] = await Promise.all([
    api('/api/stats'),
    api('/api/conversations?limit=6')
  ]);
  const cards = [
    ['المحادثات المفتوحة', stats.conversationsOpen, '💬'],
    ['محادثات اليوم', stats.conversationsToday, '📥'],
    ['رسائل اليوم', stats.messagesToday, '✉️'],
    ['ردود آلية اليوم', stats.aiRepliesToday, '🤖'],
    ['العملاء', stats.customers, '👥'],
    ['موظفون نشطون', stats.employeesActive, '🧑‍💼'],
    ['قنوات نشطة', stats.channelsActive, '📡'],
    ['عناصر المعرفة', stats.knowledge.total, '📚']
  ];
  const bridge = stats.bridge;
  const bridgeClass = !bridge.configured ? 'off' : bridge.connected ? 'ok' : 'warn';
  const bridgeText = !bridge.configured ? 'غير مهيأ' : bridge.connected ? 'متصل' : 'غير متصل';
  $('#content').innerHTML = `
    <div class="grid cards">${cards.map(([label, value, icon]) => `<div class="card stat"><div><div class="num">${esc(value)}</div><div class="lbl">${label}</div></div><div class="ico">${icon}</div></div>`).join('')}</div>
    <div class="two-col" style="margin-top:16px">
      <div class="card">
        <div class="toolbar"><h3>أحدث المحادثات</h3><button class="btn sm" onclick="navigate('conversations')">عرض الكل</button></div>
        <div class="table-wrap"><table><thead><tr><th>العميل</th><th>القناة</th><th>الحالة</th><th>آخر رسالة</th></tr></thead><tbody>
        ${conversations.items.map((c) => `<tr><td>${esc(c.customerName || c.customerPhone)}</td><td>${esc(c.channelName || 'محلي')}</td><td><span class="badge ${esc(c.status)}">${statusLabel(c.status)}</span></td><td>${fmt(c.lastMessageAt)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">لا توجد محادثات بعد</td></tr>'}
        </tbody></table></div>
      </div>
      <div class="card">
        <h3>حالة الاتصال</h3>
        <div class="kv">
          <dt>الخادم المحلي</dt><dd><span class="status-pill ${S.wsState?.state || 'off'}" id="local-server-pill">${esc(S.wsState?.label || 'غير متصل')}</span></dd>
          <dt>الجسر</dt><dd><span class="status-pill ${bridgeClass}">${bridgeText}</span></dd>
          <dt>عنوان الجسر</dt><dd class="small">${esc(bridge.baseUrl || '—')}</dd>
          <dt>آخر فحص</dt><dd>${fmt(bridge.lastCheckAt)}</dd>
          <dt>آخر خطأ</dt><dd class="small">${esc(bridge.lastError || '—')}</dd>
          <dt>آخر مزامنة معرفة</dt><dd>${fmt(stats.knowledge.lastSync)}</dd>
          <dt>المهام الأخيرة</dt><dd>${stats.tasks.length ? esc(stats.tasks[0].status) : '—'}</dd>
        </div>
        <div class="actions" style="margin-top:14px">
          <button class="btn sm" onclick="checkBridge()">إعادة الاتصال والفحص</button>
          <button class="btn sm" onclick="navigate('connection')">الإعدادات</button>
        </div>
      </div>
    </div>`;
}

async function checkBridge() {
  try {
    const health = await api('/api/bridge/check', { method: 'POST' });
    const detail = health.ok
      ? `الجسر متصل — Laravel ${health.laravel || '—'} — PHP ${health.php || '—'}`
      : `الجسر غير متصل (${health.stage || 'شبكة'}): ${health.error || ''}${health.hint ? ` — ${health.hint}` : ''}`;
    toast(detail, health.ok ? 'ok' : 'error');
    refreshBridgePill();
  } catch (error) { toast(error.message, 'error'); }
}

function statusLabel(status) {
  return { open: 'مفتوحة', pending: 'بانتظار الموظف', assigned: 'مسندة', closed: 'مغلقة' }[status] || esc(status);
}

/* ----------------------------- conversations ----------------------------- */

async function renderConversations() {
  const data = await api('/api/conversations?limit=80');
  S.conversations = data.items;
  $('#content').innerHTML = `<div class="chat-layout">
    <div class="card conv-list" id="conv-list">
      <div class="toolbar" style="padding:12px 12px 0"><strong>المحادثات (${data.total})</strong><button class="btn sm primary" id="new-conv">جديدة</button></div>
      ${S.conversations.map((c) => `<div class="conv-item ${S.activeConversation === c.id ? 'active' : ''}" data-id="${c.id}">
        <div class="row"><span class="name">${esc(c.customerName || c.customerPhone)}</span><span class="badge ${esc(c.status)}">${statusLabel(c.status)}</span></div>
        <div class="preview">${esc(c.lastMessage || 'لا رسائل')}</div>
        <div class="row small muted"><span>${esc(c.channelName || 'محلي')}</span><span>${fmt(c.lastMessageAt)}</span></div>
      </div>`).join('') || '<div class="empty">لا توجد محادثات</div>'}
    </div>
    <div class="card chat-panel" id="chat-panel"><div class="empty">اختر محادثة من القائمة</div></div>
  </div>`;
  $('#new-conv').onclick = newConversationModal;
  $$('.conv-item').forEach((item) => { item.onclick = () => openConversation(Number(item.dataset.id)); });
  if (S.activeConversation) openConversation(S.activeConversation).catch(() => {});
}

async function openConversation(id) {
  S.activeConversation = id;
  $$('.conv-item').forEach((item) => item.classList.toggle('active', Number(item.dataset.id) === id));
  const [conv, employees] = await Promise.all([api(`/api/conversations/${id}`), api('/api/employees').catch(() => ({ items: [] }))]);
  S.employees = employees.items;
  const panel = $('#chat-panel');
  panel.innerHTML = `
    <div class="chat-head">
      <div><strong>${esc(conv.customerName || conv.customerPhone)}</strong><div class="small muted">${esc(conv.customerPhone)} · ${esc(conv.channelName || 'محلي')} · <span class="badge ${esc(conv.status)}">${statusLabel(conv.status)}</span></div></div>
      <div class="actions">
        <select id="assign-select" title="إسناد"><option value="">بدون إسناد</option>${employees.items.map((e) => `<option value="${e.id}" ${conv.assigneeId === e.id ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}</select>
        <button class="btn sm" id="ai-toggle">${conv.aiEnabled ? 'إيقاف الرد الآلي' : 'تفعيل الرد الآلي'}</button>
        <button class="btn sm" id="handoff">تحويل لموظف</button>
        <button class="btn sm danger" id="close-conv">${conv.status === 'closed' ? 'إعادة فتح' : 'إغلاق'}</button>
      </div>
    </div>
    <div class="chat-body" id="chat-body">
      ${conv.messages.map((m) => `<div class="msg ${esc(m.role)}">${esc(m.content)}<div class="meta">${m.role === 'assistant' ? 'مساعد آلي' : m.role === 'employee' ? 'موظف' : m.role === 'system' ? 'نظام' : 'عميل'} · ${fmt(m.createdAt)}</div></div>`).join('') || '<div class="empty">لا رسائل بعد</div>'}
    </div>
    <form class="chat-input" id="chat-form"><input id="chat-text" placeholder="اكتب ردك للعميل…" autocomplete="off"><button class="btn primary" type="submit">إرسال</button></form>`;
  const body = $('#chat-body');
  body.scrollTop = body.scrollHeight;

  $('#assign-select').onchange = async (event) => {
    try { await api(`/api/conversations/${id}/assign`, { method: 'POST', body: { employeeId: event.target.value || null } }); toast('تم تحديث الإسناد', 'ok'); openConversation(id); }
    catch (error) { toast(error.message, 'error'); }
  };
  $('#ai-toggle').onclick = async () => {
    try { await api(`/api/conversations/${id}/ai`, { method: 'POST', body: { enabled: !conv.aiEnabled } }); openConversation(id); }
    catch (error) { toast(error.message, 'error'); }
  };
  $('#handoff').onclick = async () => {
    try { await api(`/api/conversations/${id}/handoff`, { method: 'POST', body: { reason: 'تحويل يدوي من لوحة التحكم' } }); toast('تم تحويل المحادثة', 'ok'); openConversation(id); }
    catch (error) { toast(error.message, 'error'); }
  };
  $('#close-conv').onclick = async () => {
    try { await api(`/api/conversations/${id}/status`, { method: 'POST', body: { status: conv.status === 'closed' ? 'open' : 'closed' } }); openConversation(id); renderConversations(); }
    catch (error) { toast(error.message, 'error'); }
  };
  $('#chat-form').onsubmit = async (event) => {
    event.preventDefault();
    const text = $('#chat-text').value.trim();
    if (!text) return;
    $('#chat-text').disabled = true;
    try {
      await api(`/api/conversations/${id}/messages`, { method: 'POST', body: { text } });
      await openConversation(id);
    } catch (error) { toast(error.message, 'error'); $('#chat-text').disabled = false; }
  };
}

function newConversationModal() {
  modal('محادثة جديدة (اختبار محلي)', `
    <div class="form-grid">
      <label class="field">اسم العميل<input name="name" required value="عميل تجريبي"></label>
      <label class="field">رقم/معرّف العميل<input name="phone" required value="local-${Date.now()}"></label>
    </div>
    <label class="field" style="margin-top:12px">نص رسالة العميل<textarea name="text" required>مرحبًا، أبحث عن منتجات</textarea></label>
    <label class="field" style="margin-top:12px"><span><input type="checkbox" name="autoReply" checked style="width:auto"> تشغيل رد المساعد الآلي</span></label>
  `, async (data) => {
    const result = await api('/api/conversations', { method: 'POST', body: { name: data.name, phone: data.phone, text: data.text, autoReply: data.autoReply === 'on' } });
    S.activeConversation = result.conversation.id;
    toast('تم إنشاء المحادثة', 'ok');
    await renderConversations();
  });
}

/* ----------------------------- customers ----------------------------- */

async function renderCustomers() {
  const data = await api('/api/customers?limit=200');
  $('#content').innerHTML = `<div class="card"><div class="toolbar"><h3>العملاء (${data.total})</h3><input id="cust-search" placeholder="بحث بالاسم أو الرقم" style="max-width:260px"></div>
    <div class="table-wrap"><table><thead><tr><th>الاسم</th><th>الرقم</th><th>القناة</th><th>محادثات</th><th>آخر نشاط</th><th></th></tr></thead><tbody id="cust-body">
    ${data.items.map(customerRow).join('') || '<tr><td colspan="6" class="empty">لا يوجد عملاء</td></tr>'}
    </tbody></table></div></div>`;
  $('#cust-search').oninput = debounce(async (event) => {
    const res = await api(`/api/customers?q=${encodeURIComponent(event.target.value)}`);
    $('#cust-body').innerHTML = res.items.map(customerRow).join('') || '<tr><td colspan="6" class="empty">لا نتائج</td></tr>';
    bindCustomerButtons();
  }, 300);
  bindCustomerButtons();
}

function customerRow(c) {
  return `<tr><td>${esc(c.name || '—')}</td><td>${esc(c.phone)}</td><td>${esc(c.channelName || 'محلي')}</td><td>${c.conversationsCount}</td><td>${fmt(c.lastActivity)}</td><td><button class="btn sm" data-customer="${c.id}">تعديل</button></td></tr>`;
}

function bindCustomerButtons() {
  $$('[data-customer]').forEach((btn) => {
    btn.onclick = async () => {
      const c = await api(`/api/customers/${btn.dataset.customer}`);
      modal('تعديل العميل', `
        <label class="field">الاسم<input name="name" value="${esc(c.name || '')}"></label>
        <label class="field">الهاتف<input name="phone" value="${esc(c.phone || '')}"></label>
        <label class="field">ملاحظات<textarea name="notes">${esc(c.notes || '')}</textarea></label>
      `, async (data) => { await api(`/api/customers/${c.id}`, { method: 'PATCH', body: data }); toast('تم الحفظ', 'ok'); renderCustomers(); });
    };
  });
}

/* ----------------------------- employees & roles ----------------------------- */

async function renderEmployees() {
  const data = await api('/api/employees');
  $('#content').innerHTML = `<div class="card"><div class="toolbar"><h3>الموظفون</h3><button class="btn primary" id="add-emp">إضافة موظف</button></div>
    <div class="table-wrap"><table><thead><tr><th>الاسم</th><th>المستخدم</th><th>الدور</th><th>الحالة</th><th>محادثات نشطة</th><th>آخر دخول</th><th></th></tr></thead><tbody>
    ${data.items.map((e) => `<tr><td>${esc(e.name)}</td><td>${esc(e.username)}</td><td>${roleLabel(e.role)}</td><td><span class="badge ${e.status === 'active' ? 'active' : 'inactive'}">${e.status === 'active' ? 'نشط' : 'معطّل'}</span></td><td>${e.activeConversations}</td><td>${fmt(e.lastLoginAt)}</td>
    <td class="actions"><button class="btn sm" data-edit-emp="${e.id}">تعديل</button><button class="btn sm" data-reset-emp="${e.id}">كلمة المرور</button></td></tr>`).join('')}
    </tbody></table></div></div>`;
  $('#add-emp').onclick = () => employeeModal();
  $$('[data-edit-emp]').forEach((btn) => {
    btn.onclick = () => { const e = data.items.find((x) => x.id === Number(btn.dataset.editEmp)); employeeModal(e); };
  });
  $$('[data-reset-emp]').forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm('إعادة تعيين كلمة المرور؟ سيتم إنهاء جلسات الموظف.')) return;
      try { const res = await api(`/api/employees/${btn.dataset.resetEmp}/reset-password`, { method: 'POST' }); modal('كلمة المرور المؤقتة', `<div class="note">سلّم هذه الكلمة للموظف واطلب تغييرها فور الدخول:<br><strong dir="ltr" style="font-size:18px">${esc(res.password)}</strong></div>`, async () => closeModal()); }
      catch (error) { toast(error.message, 'error'); }
    };
  });
}

function roleLabel(role) {
  return { admin: 'المدير', supervisor: 'المشرف', support: 'خدمة العملاء', sales: 'المبيعات', followup: 'المتابعة' }[role] || esc(role);
}

function employeeModal(employee) {
  modal(employee ? 'تعديل موظف' : 'إضافة موظف', `
    <div class="form-grid">
      <label class="field">الاسم<input name="name" required value="${esc(employee?.name || '')}"></label>
      <label class="field">اسم المستخدم<input name="username" required ${employee ? 'disabled' : ''} value="${esc(employee?.username || '')}"></label>
      ${employee ? '' : '<label class="field">كلمة المرور<input name="password" type="password" required minlength="8"></label>'}
      <label class="field">الدور<select name="role">${Object.entries({ admin: 'المدير', supervisor: 'المشرف', support: 'خدمة العملاء', sales: 'المبيعات', followup: 'المتابعة' }).map(([k, v]) => `<option value="${k}" ${employee?.role === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label class="field">الهاتف<input name="phone" value="${esc(employee?.phone || '')}"></label>
      ${employee ? `<label class="field">الحالة<select name="status"><option value="active" ${employee.status === 'active' ? 'selected' : ''}>نشط</option><option value="disabled" ${employee.status === 'disabled' ? 'selected' : ''}>معطّل</option></select></label>` : ''}
    </div>`, async (data) => {
    if (employee) await api(`/api/employees/${employee.id}`, { method: 'PATCH', body: data });
    else await api('/api/employees', { method: 'POST', body: data });
    toast('تم الحفظ', 'ok'); renderEmployees();
  });
}

function renderRoles() {
  const roles = { admin: 'المدير', supervisor: 'المشرف', support: 'خدمة العملاء', sales: 'المبيعات', followup: 'المتابعة' };
  const groups = [
    ['المحادثات', ['عرض', 'رد', 'إسناد', 'إغلاق']],
    ['العملاء', ['عرض', 'تعديل']],
    ['الموظفون', ['عرض', 'إدارة']],
    ['القنوات', ['عرض', 'إدارة']],
    ['الذكاء الاصطناعي', ['عرض', 'إدارة']],
    ['المتجر', ['عرض', 'سلة']],
    ['التقارير والسجلات', ['عرض']],
    ['النسخ الاحتياطي', ['عرض', 'إدارة']]
  ];
  const matrix = { admin: 'الكل', supervisor: 'إدارة يومية واسعة', support: 'محادثات وخدمة عملاء', sales: 'محادثات ومبيعات', followup: 'متابعة وتقارير' };
  $('#content').innerHTML = `<div class="grid cards">${Object.entries(roles).map(([key, label]) => `<div class="card"><h3>${label}</h3><p class="muted small">${matrix[key]}</p><p class="small" style="margin-top:10px">الصلاحيات الممنوحة: ${key === 'admin' ? 'جميع الصلاحيات' : 'حسب المصفوفة المركزية'}</p></div>`).join('')}</div>
  <div class="card" style="margin-top:16px"><h3>ملاحظة</h3><p class="muted">تُطبق الصلاحيات في الخادم على كل مسار API، وليست مجرد إخفاء في الواجهة. تعديل المصفوفة يتم في الكود عبر ملف مركزي واحد.</p></div>`;
}

/* ----------------------------- Android devices ----------------------------- */

function deviceStatusLabel(device) {
  if (device.approvalStatus === 'pending') return 'بانتظار الموافقة';
  if (device.approvalStatus === 'revoked' || device.status === 'revoked') return 'مبطل';
  if (device.status === 'disabled') return 'معطّل';
  if (device.keyFingerprint) return device.autoApproved ? 'نشط (تلقائي)' : 'نشط (مفتاح)';
  if (!device.paired) return 'بانتظار إدخال الكود';
  return 'نشط';
}

async function renderAndroidDevices() {
  const data = await api('/api/android/devices');
  $('#content').innerHTML = `<div class="card"><div class="toolbar"><div><h3>أجهزة Android</h3><p class="muted small">الأجهزة على الشبكة المحلية تُسجَّل وتُعتمد تلقائيًا بمفتاح جهاز خاص (Zero-Touch). الأجهزة القادمة من شبكة غير موثوقة تبقى بانتظار الاعتماد ويُعرض لها كود اقتران. الإبطال يمنع إعادة التسجيل.</p></div><button class="btn" id="refresh-android-devices">تحديث</button></div>
    <div class="table-wrap"><table><thead><tr><th>الجهاز</th><th>المعرّف</th><th>الإصدار</th><th>الحالة</th><th>بصمة المفتاح</th><th>نطاق المزامنة</th><th>آخر IP</th><th>آخر اتصال</th><th></th></tr></thead><tbody>
    ${data.items.map((device) => `<tr><td>${esc(device.deviceName)}</td><td dir="ltr" class="small">${esc(device.deviceUuid)}</td><td dir="ltr">${esc(device.appVersion || '—')}</td><td><span class="badge ${device.status === 'active' ? 'active' : 'inactive'}">${deviceStatusLabel(device)}</span></td><td dir="ltr" class="small">${device.keyFingerprint ? `${esc(device.keyFingerprint.slice(0, 16))}…` : '—'}</td><td><span class="badge ${device.syncScope === 'all' ? 'pending' : 'inactive'}">${device.syncScope === 'all' ? 'كل البيانات' : 'جهات الهاتف'}</span></td><td dir="ltr" class="small">${esc(device.lastIp || '—')}</td><td>${fmt(device.lastSeenAt)}</td><td class="actions">
      ${device.approvalStatus === 'pending' ? `<button class="btn sm primary" data-approve-device="${device.id}">اعتماد</button>` : ''}
      ${device.approvalStatus === 'approved' && !device.paired && !device.keyFingerprint ? `<button class="btn sm primary" data-pair-device="${device.id}">كود اقتران</button>` : ''}
      ${device.status === 'active' ? `<button class="btn sm" data-disable-device="${device.id}">تعطيل</button>` : device.status === 'disabled' ? `<button class="btn sm" data-enable-device="${device.id}">تفعيل</button>` : ''}
      ${device.status !== 'revoked' ? `<button class="btn sm" data-sync-scope="${device.id}" data-current-scope="${device.syncScope || 'own'}">${device.syncScope === 'all' ? 'تقييد للمالك' : 'السماح بكل البيانات'}</button>` : ''}
      ${device.status !== 'revoked' ? `<button class="btn sm danger" data-revoke-device="${device.id}">إبطال</button>` : ''}
    </td></tr>`).join('') || '<tr><td colspan="9" class="empty">لا توجد أجهزة مسجلة</td></tr>'}
    </tbody></table></div></div>`;
  $('#refresh-android-devices').onclick = () => renderAndroidDevices();
  const approveDevice = async (id) => {
    if (!confirm('اعتماد هذا الجهاز؟ سيُنشأ كود اقتران يُعرض مرة واحدة فقط.')) return;
    try {
      const result = await api(`/api/android/devices/${id}/approve`, { method: 'POST' });
      modal('كود الاقتران', `<div class="note">أدخل هذا الكود في تطبيق الهاتف لإتمام الربط. صالح حتى ${fmt(result.pairingExpiresAt)} ويُستخدم مرة واحدة فقط.<br><code dir="ltr" style="word-break:break-all;font-size:18px">${esc(result.pairingCode)}</code></div>`, async () => closeModal());
      await renderAndroidDevices();
    } catch (error) { toast(error.message, 'error'); }
  };
  $$('[data-approve-device]').forEach((button) => { button.onclick = () => approveDevice(button.dataset.approveDevice); });
  $$('[data-pair-device]').forEach((button) => { button.onclick = () => approveDevice(button.dataset.pairDevice); });
  $$('[data-disable-device], [data-enable-device]').forEach((button) => {
    button.onclick = async () => {
      const action = button.dataset.disableDevice ? 'disable' : 'enable';
      try { await api(`/api/android/devices/${button.dataset.disableDevice || button.dataset.enableDevice}/${action}`, { method: 'POST' }); await renderAndroidDevices(); toast(action === 'disable' ? 'تم تعطيل الجهاز' : 'تم تفعيل الجهاز', 'ok'); }
      catch (error) { toast(error.message, 'error'); }
    };
  });
  $$('[data-sync-scope]').forEach((button) => {
    button.onclick = async () => {
      const next = button.dataset.currentScope === 'all' ? 'own' : 'all';
      if (next === 'all' && !confirm('السماح لهذا الجهاز بمزامنة كل العملاء والمحادثات؟ لا تفعل ذلك إلا لجهاز إداري موثوق.')) return;
      try { await api(`/api/android/devices/${button.dataset.syncScope}/sync-scope`, { method: 'POST', body: { scope: next } }); await renderAndroidDevices(); toast(next === 'all' ? 'تم تفعيل مزامنة كل البيانات' : 'تم تقييد المزامنة بجهات الهاتف', 'ok'); }
      catch (error) { toast(error.message, 'error'); }
    };
  });
  $$('[data-revoke-device]').forEach((button) => {
    button.onclick = async () => {
      if (!confirm('إبطال اعتماد الجهاز نهائيًا؟')) return;
      try { await api(`/api/android/devices/${button.dataset.revokeDevice}/revoke`, { method: 'POST' }); await renderAndroidDevices(); toast('تم إبطال اعتماد الجهاز', 'ok'); }
      catch (error) { toast(error.message, 'error'); }
    };
  });
}

async function renderAndroidData(kind = 'contacts') {
  const summary = await api('/api/android/data/summary');
  const tabs = { contacts: 'جهات الاتصال', messages: 'الرسائل', calls: 'سجل المكالمات', notifications: 'الإشعارات' };
  $('#content').innerHTML = `<div class="grid cards">${[
    ['الأجهزة المرتبطة', summary.devices.length], ['جهات الاتصال', summary.totals.contacts], ['الرسائل', summary.totals.messages], ['المكالمات', summary.totals.calls], ['الإشعارات', summary.totals.notifications]
  ].map(([label, value]) => `<div class="card stat"><div><div class="num">${esc(value)}</div><div class="lbl">${label}</div></div><div class="ico">📱</div></div>`).join('')}</div>
  <div class="card" style="margin-top:16px"><div class="toolbar"><div><h3>إدارة بيانات الهواتف</h3><p class="muted small">لا تظهر البيانات إلا بعد موافقة مالك الهاتف ومنح الأذونات الرسمية.</p></div><select id="android-data-device"><option value="">كل الأجهزة</option>${summary.devices.map((d) => `<option value="${d.id}">${esc(d.deviceName)}</option>`).join('')}</select></div>
  <div class="tabs" style="display:flex;gap:8px;margin-bottom:12px">${Object.entries(tabs).map(([key, label]) => `<button class="btn sm ${key === kind ? 'primary' : ''}" data-android-data-tab="${key}">${label}</button>`).join('')}</div>
  <div class="toolbar"><input id="android-data-search" placeholder="بحث في البيانات" style="max-width:280px"><button class="btn sm" id="android-data-refresh">تحديث</button></div><div id="android-data-table" class="table-wrap"><div class="empty">جارٍ التحميل…</div></div></div>`;
  async function load() {
    const deviceId = $('#android-data-device').value;
    const q = $('#android-data-search').value.trim();
    const data = await api(`/api/android/data/${kind}?limit=200${deviceId ? `&deviceId=${encodeURIComponent(deviceId)}` : ''}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
    const headers = kind === 'contacts' ? ['الاسم', 'الرقم', 'الجهاز', 'آخر تحديث'] : kind === 'messages' ? ['المرسل/المستلم', 'المحتوى', 'النوع', 'التاريخ', 'الجهاز'] : kind === 'calls' ? ['الرقم', 'الاسم', 'النوع', 'المدة', 'التاريخ', 'الجهاز'] : ['التطبيق', 'العنوان', 'المحتوى', 'التاريخ', 'الجهاز'];
    const rows = data.items.map((item) => {
      if (kind === 'contacts') return `<tr><td>${esc(item.name || '—')}</td><td dir="ltr">${esc(item.phone || '—')}</td><td>${esc(item.deviceName)}</td><td>${fmt(item.contactUpdatedAt || item.updatedAt)}</td></tr>`;
      if (kind === 'messages') return `<tr><td dir="ltr">${esc(item.address || '—')}</td><td style="white-space:pre-wrap">${esc(item.body || '')}</td><td>${esc(item.type || '—')}</td><td>${fmt(item.timestamp)}</td><td>${esc(item.deviceName)}</td></tr>`;
      if (kind === 'calls') return `<tr><td dir="ltr">${esc(item.phone || '—')}</td><td>${esc(item.personName || '—')}</td><td>${esc(item.type || '—')}</td><td>${esc(item.durationSeconds || '0')} ث</td><td>${fmt(item.timestamp)}</td><td>${esc(item.deviceName)}</td></tr>`;
      return `<tr><td dir="ltr">${esc(item.appName || item.packageName || '—')}</td><td>${esc(item.title || '—')}</td><td style="white-space:pre-wrap">${esc(item.text || '')}</td><td>${fmt(item.timestamp)}</td><td>${esc(item.deviceName)}</td></tr>`;
    }).join('');
    $('#android-data-table').innerHTML = `<table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows || `<tr><td colspan="${headers.length}" class="empty">لا توجد بيانات مستلمة</td></tr>`}</tbody></table>`;
  }
  $$('[data-android-data-tab]').forEach((button) => { button.onclick = () => renderAndroidData(button.dataset.androidDataTab); });
  $('#android-data-device').onchange = guard(load);
  $('#android-data-search').oninput = debounce(guard(load), 300);
  $('#android-data-refresh').onclick = guard(load);
  await load();
}

/* ----------------------------- channels & whatsapp ----------------------------- */

async function renderChannels() {
  const data = await api('/api/channels');
  $('#content').innerHTML = `<div class="card"><div class="toolbar"><h3>القنوات</h3><button class="btn primary" id="add-channel">إضافة قناة</button></div>
    <div class="table-wrap"><table><thead><tr><th>الاسم</th><th>النوع</th><th>الحالة</th><th>الحسابات</th><th></th></tr></thead><tbody>
    ${data.items.map((c) => `<tr><td>${esc(c.name)}</td><td>${esc(c.typeLabel)}</td><td><span class="badge ${esc(c.status)}">${channelStatus(c.status)}</span></td><td>${c.accounts.length}</td>
    <td class="actions"><button class="btn sm" data-test-channel="${c.id}">اختبار</button><button class="btn sm" data-edit-channel="${c.id}">تعديل</button></td></tr>`).join('') || '<tr><td colspan="5" class="empty">لا قنوات</td></tr>'}
    </tbody></table></div></div>`;
  $('#add-channel').onclick = () => channelModal();
  $$('[data-edit-channel]').forEach((btn) => { btn.onclick = () => channelModal(data.items.find((c) => c.id === Number(btn.dataset.editChannel))); });
  $$('[data-test-channel]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try { const res = await api(`/api/channels/${btn.dataset.testChannel}/test`, { method: 'POST' }); toast(res.message, res.ok ? 'ok' : 'error'); }
      catch (error) { toast(error.message, 'error'); }
      btn.disabled = false;
    };
  });
}

function channelStatus(status) {
  return { active: 'نشط', inactive: 'متوقف', pending_approval: 'بانتظار الموافقة', error: 'خطأ' }[status] || esc(status);
}

function channelModal(channel) {
  const cfg = channel?.config || {};
  modal(channel ? 'تعديل قناة' : 'إضافة قناة', `
    <div class="form-grid">
      <label class="field">الاسم<input name="name" required value="${esc(channel?.name || '')}"></label>
      <label class="field">النوع<select name="type">
        ${Object.entries({ manual: 'يدوي / اختبار', whatsapp_cloud: 'WhatsApp Business Platform', whatsapp_web: 'WhatsApp Web (يتطلب موافقة)' }).map(([k, v]) => `<option value="${k}" ${channel?.type === k ? 'selected' : ''}>${v}</option>`).join('')}
      </select></label>
      <label class="field">الحالة<select name="status">${Object.entries({ active: 'نشط', inactive: 'متوقف', pending_approval: 'بانتظار الموافقة' }).map(([k, v]) => `<option value="${k}" ${channel?.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
    </div>
    <h4 style="margin-top:16px">WhatsApp Cloud (إن اختير)</h4>
    <div class="form-grid">
      <label class="field">Phone Number ID<input name="phoneNumberId" value="${esc(cfg.phoneNumberId || '')}"></label>
      <label class="field">Access Token<input name="accessToken" type="password" value="${esc(cfg.accessToken || '')}"></label>
      <label class="field">Verify Token<input name="verifyToken" value="${esc(cfg.verifyToken || '')}"></label>
      <label class="field">App Secret<input name="appSecret" type="password" value="${esc(cfg.appSecret || '')}"></label>
    </div>`, async (data) => {
    const config = { phoneNumberId: data.phoneNumberId || '', accessToken: data.accessToken || '', verifyToken: data.verifyToken || '', appSecret: data.appSecret || '' };
    const payload = { name: data.name, type: data.type, status: data.status, config };
    if (channel) await api(`/api/channels/${channel.id}`, { method: 'PATCH', body: payload });
    else await api('/api/channels', { method: 'POST', body: payload });
    toast('تم الحفظ', 'ok'); renderChannels();
  }, { wide: true });
}

async function renderWhatsapp() {
  const data = await api('/api/channels');
  const whatsapp = data.items.filter((c) => c.type.startsWith('whatsapp'));
  $('#content').innerHTML = `<div class="note">الربط الرسمي يتم عبر WhatsApp Business Platform. قناة WhatsApp Web غير مفعّلة وتتطلب موافقتك الصريحة ومكوّن ربط منفصل، ولا يتم تجاوز حماية المنصة.</div>
    <div class="card" style="margin-top:14px"><div class="toolbar"><h3>الأرقام والحسابات</h3></div>
    <div class="table-wrap"><table><thead><tr><th>القناة</th><th>الرقم</th><th>التسمية</th><th>الحالة</th></tr></thead><tbody>
    ${whatsapp.flatMap((c) => c.accounts.map((a) => `<tr><td>${esc(c.name)}</td><td dir="ltr">${esc(a.phone)}</td><td>${esc(a.label || '—')}</td><td><span class="badge ${esc(a.status)}">${channelStatus(a.status)}</span></td></tr>`)).join('') || '<tr><td colspan="4" class="empty">لا حسابات مرتبطة</td></tr>'}
    </tbody></table></div></div>`;
}

/* ----------------------------- campaigns ----------------------------- */

function renderCampaigns() {
  $('#content').innerHTML = `<div class="card"><h3>الحملات والرسائل الجماعية</h3>
    <div class="note danger" style="margin-top:12px">إرسال الحملات والرسائل الجماعية غير مفعّل. المواصفات تتطلب موافقتك الصريحة قبل أي إرسال، ولا يتم تجاوز سياسات WhatsApp.</div>
    <div class="form-grid" style="margin-top:16px;opacity:.6">
      <label class="field">اسم الحملة<input disabled placeholder="غير متاح حاليًا"></label>
      <label class="field">القناة<select disabled><option>غير متاح حاليًا</option></select></label>
      <label class="field">نص الرسالة<textarea disabled placeholder="غير متاح حاليًا"></textarea></label>
    </div>
    <button class="btn" disabled style="margin-top:14px">إرسال الحملة</button></div>`;
}

/* -------------------------- command center -------------------------- */

async function renderCommandCenter() {
  const [commands, agents, automations, deviceCommands, capabilities] = await Promise.all([
    api('/api/ai/commands?limit=30'), api('/api/ai/agents'), api('/api/ai/automations'),
    api('/api/android/commands?limit=20').catch(() => ({ items: [] })), api('/api/capabilities').catch(() => ({ items: [] }))
  ]);
  const monitoring = await api('/api/ai/monitoring');
  const deviceStatusLabel = { queued: 'بانتظار الهاتف', delivered: 'وصل للهاتف', succeeded: 'نجح', failed: 'فشل', expired: 'منتهي', cancelled: 'ملغى', rejected: 'مرفوض' };
  const deviceRows = deviceCommands.items.map((item) => `<div class="list-row"><div><strong>${esc(item.capability)}</strong><div class="small muted">${esc(item.deviceName)} · ${fmt(item.createdAt)}${item.error ? ` · ${esc(item.error)}` : ''}</div>${item.result?.data?.battery ? `<div class="small">بطارية ${esc(String(item.result.data.battery.level))}% · شبكة ${esc(item.result.data.network?.type || '')}</div>` : ''}</div><div class="actions"><span class="badge ${item.status === 'succeeded' ? 'active' : ['failed','expired','cancelled','rejected'].includes(item.status) ? 'error' : 'pending'}">${esc(deviceStatusLabel[item.status] || item.status)}</span>${['queued','delivered'].includes(item.status) ? `<button class="btn sm danger" data-cancel-device-command="${item.id}">إلغاء</button>` : ''}</div></div>`).join('');
  const commandRows = commands.items.map((command) => `<div class="list-item command-item">
    <div><strong>${esc(command.text)}</strong><div class="small muted">${esc(command.agent.name)} · ${fmt(command.createdAt)}</div>
    <div class="small" style="margin-top:6px">${command.plan.map((step, index) => `${index + 1}. ${esc(step)}`).join(' · ')}</div>
    ${command.result?.message ? `<div class="note ${command.status === 'rejected' ? 'danger' : ''}" style="margin-top:8px">${esc(command.result.message)}</div>` : ''}
    </div><div class="actions"><span class="badge ${command.status === 'completed' ? 'active' : command.status === 'awaiting_approval' ? 'pending' : command.status === 'rejected' ? 'error' : 'inactive'}">${esc(command.status)}</span>
    ${command.status === 'awaiting_approval' ? `<button class="btn sm primary" data-approve-command="${command.id}">موافقة</button><button class="btn sm danger" data-reject-command="${command.id}">رفض</button>` : ''}</div></div>`).join('');
  $('#content').innerHTML = `<div class="two-col">
    <div class="card"><div class="toolbar"><div><h3>أرسل أمرًا للنظام</h3><p class="muted small">يتم فهم الأمر، إعداد خطة، تحديد الوكيل، ثم تنفيذ الاستعلامات الآمنة فقط مباشرة.</p></div></div>
      <label class="field">الأمر باللغة العربية<textarea id="command-text" rows="4" placeholder="مثال: حلل مبيعات اليوم"></textarea></label>
      <div class="actions" style="margin-top:12px"><button class="btn primary" id="run-command">تحليل وتنفيذ</button><button class="btn" id="plan-command">عرض الخطة فقط</button><button class="btn" id="understand-command">اختبار الفهم فقط</button></div>
      <div class="small muted" style="margin-top:14px">أمثلة: اعرض مبيعات آخر سبعة أيام، ما المنتجات التي أوشكت على النفاد؟، افتح تطبيق واتساب على الهاتف، اعرض حالة الهاتف المتصل، أرسل رسالة SMS إلى رقم محدد، اعرض طلبات اليوم، ابحث عن عميل، جهّز تقريرًا عن أداء المتجر.</div>
      <div class="small muted" style="margin-top:8px">القدرات المسجلة: ${capabilities.items.filter((item) => item.available !== false).map((item) => `<span class="badge inactive" title="${esc(item.description)}">${esc(item.name)}</span>`).join(' ')}</div>
      <div id="command-result" class="note" style="margin-top:14px;display:none"></div>
    </div>
    <div class="card"><div class="toolbar"><h3>الوكلاء المتاحون</h3><button class="btn sm" id="new-agent">إضافة وكيل</button></div><div class="list">${agents.items.map((agent) => `<div class="list-row"><div><strong>${esc(agent.name)}</strong><div class="small muted">${esc(agent.capabilities.join(' · '))} · استقلالية: ${esc(agent.autonomy)}</div></div><div class="actions"><span class="badge ${agent.enabled ? 'active' : 'inactive'}">${agent.enabled ? 'جاهز' : 'متوقف'}</span><button class="btn sm" data-edit-agent="${agent.id}">تعديل</button></div></div>`).join('')}</div></div>
  </div>
  <div class="card" style="margin-top:16px"><div class="toolbar"><div><h3>الأتمتة الآمنة</h3><p class="muted small">الاستعلامات للقراءة فقط؛ العمليات الحساسة مرفوضة من Backend.</p></div><button class="btn sm primary" id="new-automation">إضافة أتمتة</button></div><div class="list">${automations.items.map((item) => `<div class="list-row"><div><strong>${esc(item.name)}</strong><div class="small muted">${esc(item.commandText)} · كل ${item.intervalMinutes} دقيقة${item.lastStatus ? ` · ${esc(item.lastStatus)}` : ''}</div></div><div class="actions"><span class="badge ${item.enabled ? 'active' : 'inactive'}">${item.enabled ? 'مفعّلة' : 'متوقفة'}</span><button class="btn sm" data-run-automation="${item.id}">تشغيل</button><button class="btn sm" data-edit-automation="${item.id}">تعديل</button><button class="btn sm danger" data-delete-automation="${item.id}">حذف</button></div></div>`).join('') || '<div class="empty">لا توجد أتمتة بعد</div>'}</div></div>
  <div class="card" style="margin-top:16px"><div class="toolbar"><div><h3>مراقبة الذكاء الاصطناعي</h3><p class="muted small">${monitoring.providers.filter((provider) => provider.enabled).length} مزودًا مفعّلًا · ${monitoring.aiLogs.length} سجلًا حديثًا</p></div><button class="btn sm" id="refresh-monitoring">تحديث</button></div><div class="list">${monitoring.aiLogs.slice(0, 12).map((log) => `<div class="list-item"><div><strong>${esc(log.action || log.message || 'نشاط AI')}</strong><div class="small muted">${esc(log.source || '')} · ${fmt(log.createdAt)}</div></div><span class="badge inactive">${esc(log.level || 'info')}</span></div>`).join('') || '<div class="empty">لا توجد سجلات مراقبة بعد</div>'}</div></div>
  <div class="card" style="margin-top:16px"><div class="toolbar"><div><h3>أوامر الأجهزة</h3><p class="muted small">حالة التسليم والتنفيذ الفعلية من الهاتف. النجاح لا يُسجل قبل وصول نتيجة متحققة.</p></div><button class="btn sm" id="refresh-device-commands">تحديث</button></div><div class="list">${deviceRows || '<div class="empty">لا توجد أوامر أجهزة بعد</div>'}</div></div>
  <div class="card" style="margin-top:16px"><div class="toolbar"><h3>سجل الأوامر والموافقات</h3><button class="btn sm" id="refresh-commands">تحديث</button></div><div class="list">${commandRows || '<div class="empty">لا توجد أوامر بعد</div>'}</div></div>`;

  async function submitCommand(execute) {
    const text = $('#command-text').value.trim();
    if (!text) return toast('اكتب الأمر أولًا', 'error');
    const box = $('#command-result'); box.style.display = 'block'; box.textContent = 'جارٍ تحليل الأمر…';
    try {
      const command = await api('/api/ai/commands', { method: 'POST', body: { text, execute } });
      box.innerHTML = `<strong>${esc(command.agent.name)}</strong> — ${esc(command.status)}<br>${command.plan.map((step, index) => `${index + 1}. ${esc(step)}`).join('<br>')}${command.result?.summary ? `<hr>${esc(command.result.summary)}` : ''}${command.result?.message ? `<br>${esc(command.result.message)}` : ''}${command.result?.commandId ? `<br><span class="small muted">أمر الجهاز: ${esc(command.result.commandId)} · ${esc(command.result.deviceName || '')}</span>` : ''}`;
      await renderCommandCenter();
    } catch (error) { box.textContent = error.message; }
  }
  $('#understand-command').onclick = async () => {
    const text = $('#command-text').value.trim();
    if (!text) return toast('اكتب الأمر أولًا', 'error');
    const box = $('#command-result'); box.style.display = 'block'; box.textContent = 'جارٍ اختبار الفهم…';
    try {
      const result = await api('/api/ai/understand', { method: 'POST', body: { text } });
      box.innerHTML = `<strong>${esc(result.label)}</strong><br>الوكيل: ${esc(result.agent.name)}<br>المصدر: ${esc(result.understanding)}${result.model ? ` · النموذج: ${esc(result.model)}` : ''}<br>الثقة: ${result.confidence === null ? 'غير متاحة' : `${Math.round(result.confidence * 100)}%`}${result.clarification ? `<br>سؤال التوضيح: ${esc(result.clarification)}` : ''}`;
    } catch (error) { box.textContent = error.message; }
  };
  $('#run-command').onclick = () => submitCommand(true);
  $('#plan-command').onclick = () => submitCommand(false);
  $('#refresh-commands').onclick = () => renderCommandCenter();
  $('#refresh-device-commands').onclick = () => renderCommandCenter();
  $$('[data-cancel-device-command]').forEach((button) => { button.onclick = async () => { try { await api(`/api/android/commands/${button.dataset.cancelDeviceCommand}/cancel`, { method: 'POST' }); toast('تم إلغاء أمر الجهاز', 'ok'); renderCommandCenter(); } catch (error) { toast(error.message, 'error'); } }; });
  $('#refresh-monitoring').onclick = () => renderCommandCenter();
  $('#new-agent').onclick = () => agentModal();
  $('#new-automation').onclick = () => automationModal();
  $$('[data-edit-agent]').forEach((button) => { button.onclick = () => agentModal(agents.items.find((item) => item.id === Number(button.dataset.editAgent))); });
  $$('[data-approve-command]').forEach((button) => { button.onclick = async () => { try { await api(`/api/ai/commands/${button.dataset.approveCommand}/approve`, { method: 'POST' }); toast('تمت الموافقة وإرسال الأمر إلى المنفذ', 'ok'); renderCommandCenter(); } catch (error) { toast(error.message, 'error'); } }; });
  $$('[data-reject-command]').forEach((button) => { button.onclick = async () => { try { await api(`/api/ai/commands/${button.dataset.rejectCommand}/reject`, { method: 'POST', body: { reason: 'رفض من مركز الأوامر' } }); toast('تم رفض العملية', 'ok'); renderCommandCenter(); } catch (error) { toast(error.message, 'error'); } }; });
  $$('[data-run-automation]').forEach((button) => { button.onclick = async () => { try { await api(`/api/ai/automations/${button.dataset.runAutomation}/run`, { method: 'POST' }); toast('تم تشغيل الأتمتة', 'ok'); renderCommandCenter(); } catch (error) { toast(error.message, 'error'); } }; });
  $$('[data-delete-automation]').forEach((button) => { button.onclick = async () => { if (!confirm('حذف هذه الأتمتة؟')) return; try { await api(`/api/ai/automations/${button.dataset.deleteAutomation}`, { method: 'DELETE' }); toast('تم حذف الأتمتة', 'ok'); renderCommandCenter(); } catch (error) { toast(error.message, 'error'); } }; });
  $$('[data-edit-automation]').forEach((button) => { button.onclick = () => automationModal(automations.items.find((item) => item.id === Number(button.dataset.editAutomation))); });
}

function agentModal(agent) {
  modal(agent ? `تعديل ${agent.name}` : 'إضافة وكيل AI', `<div class="form-grid">
    <label class="field">المفتاح<input name="agentKey" required pattern="[a-z][a-z0-9_]{2,40}" value="${esc(agent?.key || '')}" ${agent ? 'readonly' : ''}></label>
    <label class="field">الاسم<input name="name" required value="${esc(agent?.name || '')}"></label>
    <label class="field">الاستقلالية<select name="autonomy">${Object.entries({ assistant: 'مساعد فقط', approval: 'تنفيذ بعد الموافقة', limited: 'تنفيذ محدود', automatic_limited: 'تشغيل تلقائي محدود' }).map(([key, label]) => `<option value="${key}" ${agent?.autonomy === key ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
    <label class="field">المهارات مفصولة بفواصل<input name="capabilities" value="${esc(agent?.capabilities?.join(', ') || '')}"></label>
    <label class="field" style="grid-column:1/-1">تعليمات خاصة بالوكيل<textarea name="instructions" rows="5">${esc(agent?.instructions || '')}</textarea></label>
    <label class="field"><span><input type="checkbox" name="enabled" ${agent?.enabled !== false ? 'checked' : ''} style="width:auto"> مفعّل</span></label>
  </div>`, async (data) => {
    const payload = { ...data, id: agent?.id, capabilities: String(data.capabilities || '').split(',').map((item) => item.trim()).filter(Boolean), enabled: data.enabled === 'on' };
    await api(agent ? `/api/ai/agents/${agent.id}` : '/api/ai/agents', { method: agent ? 'PATCH' : 'POST', body: payload });
    toast('تم حفظ الوكيل', 'ok'); renderCommandCenter();
  }, { wide: true });
}

function automationModal(item) {
  modal(item ? `تعديل ${item.name}` : 'إضافة أتمتة آمنة', `<div class="form-grid">
    <label class="field">الاسم<input name="name" required value="${esc(item?.name || '')}"></label>
    <label class="field">الفاصل بالدقائق<input name="intervalMinutes" type="number" min="5" max="10080" value="${item?.intervalMinutes || 60}"></label>
    <label class="field" style="grid-column:1/-1">الأمر الآمن<textarea name="commandText" rows="3" required>${esc(item?.commandText || '')}</textarea><span class="small muted">مثال: حلل مبيعات اليوم. الأوامر الحساسة مرفوضة تلقائيًا.</span></label>
    <label class="field"><span><input type="checkbox" name="enabled" ${item?.enabled ? 'checked' : ''} style="width:auto"> مفعّلة</span></label>
  </div>`, async (data) => {
    await api(item ? `/api/ai/automations/${item.id}` : '/api/ai/automations', { method: item ? 'PATCH' : 'POST', body: { ...data, id: item?.id, intervalMinutes: Number(data.intervalMinutes), enabled: data.enabled === 'on' } });
    toast('تم حفظ الأتمتة', 'ok'); renderCommandCenter();
  }, { wide: true });
}

/* ----------------------------- AI ----------------------------- */

async function renderAI() {
  const [providers, settings, prompts, persona, activePrompt, aiStatus] = await Promise.all([
    api('/api/ai/providers'),
    api('/api/settings/general'),
    api('/api/ai/prompts'),
    api('/api/ai/persona'),
    api('/api/ai/prompts/active').catch(() => ({})),
    api('/api/ai/status').catch(() => ({ providers: [] }))
  ]);
  const ollama = aiStatus.ollama;
  const modelLine = ollama
    ? `${esc(ollama.model || 'بدون نموذج')} — ${ollama.ok && ollama.hasModel ? 'جاهز' : `غير جاهز: ${esc(ollama.error || '')}`}`
    : 'لا يوجد مزود Ollama مُعد';
  $('#content').innerHTML = `<div class="two-col">
    <div class="card"><div class="toolbar"><h3>مزودات النماذج</h3><button class="btn primary" id="add-provider">إضافة مزود</button></div>
      <p class="muted small">حالة النموذج المحلي: <strong>${modelLine}</strong></p>
      <div class="list">${providers.items.map((p) => `<div class="list-item"><div><strong>${esc(p.name)}</strong><div class="small muted">${esc(p.type)} · ${esc(p.model || 'بدون نموذج')} · أولوية ${p.priority}</div></div>
      <div class="actions"><span class="badge ${p.enabled ? 'active' : 'inactive'}">${p.enabled ? 'مفعّل' : 'متوقف'}</span><button class="btn sm" data-test-ai="${p.id}">اختبار</button><button class="btn sm" data-edit-ai="${p.id}">تعديل</button><button class="btn sm danger" data-del-ai="${p.id}">حذف</button></div></div>`).join('') || '<div class="empty">لا مزودات. أضف Ollama محلي أو مزودًا متوافقًا مع OpenAI.</div>'}</div>
      <div class="note" style="margin-top:12px">لا يتم استخدام أي API مدفوع تلقائيًا. Ollama يعمل محليًا على ‎http://127.0.0.1:11434‎ بعد تثبيته وتنزيل نموذج مناسب.</div>
    </div>
    <div class="card"><h3>معاينة المحادثة</h3><p class="muted small">تجرب الرد الآلي عبر الأدوات الحقيقية دون إرسال رسالة فعلية.</p>
      <label class="field" style="margin-top:10px">رسالة العميل<textarea id="preview-text">كم سعر الشوكو؟</textarea></label>
      <button class="btn primary" id="preview-btn" style="margin-top:10px">توليد رد</button>
      <div id="preview-result" class="note" style="margin-top:12px;display:none"></div>
    </div>
    <div class="card"><div class="toolbar"><h3>إصدارات تعليمات AI</h3><button class="btn primary" id="new-prompt">إصدار جديد</button></div>
      <p class="muted small">الإصدار النشط: <strong>${prompts.active ? `v${prompts.active}` : 'لا يوجد'}</strong>. حفظ إصدار جديد يفعّله ويعطّل السابق. يُحتفظ بآخر 20 إصدارًا.</p>
      <div class="list">${prompts.versions.map((item) => `<div class="list-item"><div><strong>v${item.version}</strong><div class="small muted">${fmt(item.updatedAt)}</div><div class="small" style="white-space:pre-wrap;margin-top:5px">${esc(item.content.slice(0, 220))}${item.content.length > 220 ? '…' : ''}</div></div><div class="actions"><span class="badge ${item.version === prompts.active ? 'active' : 'inactive'}">${item.version === prompts.active ? 'نشط' : 'محفوظ'}</span><button class="btn sm" data-edit-prompt="${item.version}">تعديل</button>${item.version === prompts.active ? '' : `<button class="btn sm" data-activate-prompt="${item.version}">تفعيل</button>`}</div></div>`).join('') || '<div class="empty">لا توجد تعليمات محفوظة بعد</div>'}</div>
    </div>
    <div class="card"><div class="toolbar"><h3>التعليمات النشطة</h3><span class="badge ${activePrompt.content ? 'active' : 'inactive'}">${activePrompt.content ? `v${activePrompt.active}` : 'لا يوجد'}</span></div>
      <p class="muted small">هذه التعليمات تُدمج مع قواعد المساعد الأساسية. لا يمكنها إلغاء منع اختلاق الأسعار أو المخزون.</p>
      <div class="note" style="white-space:pre-wrap;margin-top:10px">${esc(activePrompt.content || 'لا توجد تعليمات مخصصة نشطة؛ تُطبق القواعد الأساسية فقط.')}</div>
    </div>
    <div class="card"><div class="toolbar"><h3>شخصية المساعد</h3><button class="btn primary" id="save-persona">حفظ الشخصية</button></div>
      <div class="form-grid"><label class="field">اللهجة<select id="persona-dialect"><option value="fusha" ${persona.dialect === 'fusha' ? 'selected' : ''}>فصحى</option><option value="gulf" ${persona.dialect === 'gulf' ? 'selected' : ''}>خليجية</option><option value="egyptian" ${persona.dialect === 'egyptian' ? 'selected' : ''}>مصرية</option><option value="levantine" ${persona.dialect === 'levantine' ? 'selected' : ''}>شامية</option></select></label>
      <label class="field">الأسلوب<select id="persona-tone"><option value="professional" ${persona.tone === 'professional' ? 'selected' : ''}>عملي</option><option value="friendly" ${persona.tone === 'friendly' ? 'selected' : ''}>ودود</option><option value="formal" ${persona.tone === 'formal' ? 'selected' : ''}>رسمي</option></select></label>
      <label class="field">التفصيل<select id="persona-verbosity"><option value="concise" ${persona.verbosity === 'concise' ? 'selected' : ''}>مختصر</option><option value="balanced" ${persona.verbosity === 'balanced' ? 'selected' : ''}>متوازن</option><option value="detailed" ${persona.verbosity === 'detailed' ? 'selected' : ''}>مفصل</option></select></label>
      <label class="field" style="grid-column:1/-1">قواعد التعامل مع العملاء<textarea id="persona-rules" rows="3">${esc(persona.customerRules || '')}</textarea></label></div>
    </div>
  </div>`;
  $('#add-provider').onclick = () => providerModal();
  $$('[data-edit-ai]').forEach((btn) => { btn.onclick = () => providerModal(providers.items.find((p) => p.id === Number(btn.dataset.editAi))); });
  $$('[data-del-ai]').forEach((btn) => {
    btn.onclick = async () => { if (!confirm('حذف المزود؟')) return; await api(`/api/ai/providers/${btn.dataset.delAi}`, { method: 'DELETE' }); renderAI(); };
  });
  $$('[data-test-ai]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try { const res = await api('/api/ai/test', { method: 'POST', body: { providerId: Number(btn.dataset.testAi) } }); toast(res.ok ? `المزود يعمل: ${res.reply}` : `فشل: ${res.error}`, res.ok ? 'ok' : 'error'); }
      catch (error) { toast(error.message, 'error'); }
      btn.disabled = false;
    };
  });
  $('#preview-btn').onclick = async () => {
    const box = $('#preview-result');
    box.style.display = 'block'; box.textContent = 'جارٍ التوليد…';
    try {
      const res = await api('/api/ai/preview', { method: 'POST', body: { text: $('#preview-text').value } });
      const products = (res.products || []).map((p) => `<li>${esc(p.name)}</li>`).join('');
      box.innerHTML = `<strong>المزود: ${esc(res.provider || '—')}</strong>${res.grounded ? ' · مؤرّض ببيانات المتجر' : ''}<br><span style="white-space:pre-wrap">${esc(res.text)}</span>${products ? `<hr><div class="small">منتجات من المتجر:</div><ul>${products}</ul>` : ''}`;
    } catch (error) { box.textContent = error.message; }
  };
  $('#save-persona').onclick = async () => {
    try {
      await api('/api/ai/persona', { method: 'PUT', body: { dialect: $('#persona-dialect').value, tone: $('#persona-tone').value, verbosity: $('#persona-verbosity').value, customerRules: $('#persona-rules').value } });
      toast('تم حفظ شخصية المساعد', 'ok');
    } catch (error) { toast(error.message, 'error'); }
  };
  $('#new-prompt').onclick = () => promptModal();
  $$('[data-edit-prompt]').forEach((button) => {
    button.onclick = () => promptModal(prompts.versions.find((item) => item.version === Number(button.dataset.editPrompt)));
  });
  $$('[data-activate-prompt]').forEach((button) => {
    button.onclick = async () => {
      try {
        await api(`/api/ai/prompts/${button.dataset.activatePrompt}/activate`, { method: 'POST' });
        toast('تم تفعيل إصدار تعليمات AI', 'ok'); renderAI();
      } catch (error) { toast(error.message, 'error'); }
    };
  });
}

function promptModal(promptVersion) {
  modal(promptVersion ? `تعديل تعليمات AI v${promptVersion.version}` : 'إصدار تعليمات AI جديد', `
    <label class="field">التعليمات<textarea name="content" required minlength="20" rows="14">${esc(promptVersion?.content || '')}</textarea></label>
    <div class="note" style="margin-top:10px">الحفظ يُفعّل هذا الإصدار ويعطّل السابق. التعليمات تُدمج مع قواعد المساعد الأساسية ولا يمكنها إلغاء منع اختلاق الأسعار أو المخزون.</div>`, async (data) => {
    await api('/api/ai/prompts', { method: 'POST', body: { content: data.content, version: promptVersion?.version, activate: true } });
    toast('تم حفظ إصدار تعليمات AI وتفعيله', 'ok'); renderAI();
  }, { wide: true });
}

function providerModal(provider) {
  modal(provider ? 'تعديل مزود' : 'إضافة مزود', `
    <div class="form-grid">
      <label class="field">الاسم<input name="name" required value="${esc(provider?.name || '')}"></label>
      <label class="field">النوع<select name="type">${Object.entries({ ollama: 'Ollama محلي', openai_compatible: 'متوافق مع OpenAI' }).map(([k, v]) => `<option value="${k}" ${provider?.type === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label class="field">Base URL<input name="baseUrl" dir="ltr" value="${esc(provider?.baseUrl || 'http://127.0.0.1:11434')}"></label>
      <label class="field">اسم النموذج<input name="model" dir="ltr" value="${esc(provider?.model || '')}" placeholder="llama3.1:8b"></label>
      <label class="field">مفتاح API (اختياري)<input name="apiKey" type="password" value=""></label>
      <label class="field">الأولوية<input name="priority" type="number" value="${provider?.priority || 10}"></label>
      <label class="field"><span><input type="checkbox" name="enabled" ${provider?.enabled ? 'checked' : ''} style="width:auto"> مفعّل</span></label>
    </div>`, async (data) => {
    await api('/api/ai/providers', { method: 'POST', body: { ...data, id: provider?.id, priority: Number(data.priority), enabled: data.enabled === 'on', apiKey: data.apiKey || undefined } });
    toast('تم الحفظ', 'ok'); renderAI();
  });
}

/* ----------------------------- knowledge ----------------------------- */

async function renderKnowledge() {
  const [status, documents] = await Promise.all([api('/api/knowledge/status'), api('/api/knowledge/documents')]);
  $('#content').innerHTML = `<div class="grid cards">
    <div class="card stat"><div><div class="num">${status.counts.category || 0}</div><div class="lbl">تصنيفات</div></div></div>
    <div class="card stat"><div><div class="num">${status.counts.brand || 0}</div><div class="lbl">علامات تجارية</div></div></div>
    <div class="card stat"><div><div class="num">${status.counts.vendor || 0}</div><div class="lbl">بائعون</div></div></div>
    <div class="card stat"><div><div class="num">${status.total + (status.documents || 0)}</div><div class="lbl">إجمالي عناصر المعرفة</div></div></div>
  </div>
  <div class="card" style="margin-top:16px"><div class="toolbar"><h3>مزامنة معرفة المتجر</h3><button class="btn primary" id="sync-knowledge">مزامنة الآن</button></div>
    <p class="muted">آخر مزامنة: ${fmt(status.lastSync)}. المنتجات تُجلب مباشرة عند البحث، ولا يتم تخزين أسعار قديمة.</p>
  </div>
  <div class="card" style="margin-top:16px"><div class="toolbar"><h3>مستندات معرفة محلية</h3><span class="muted">${documents.items.length} مستند</span></div>
    <p class="muted">أضف سياسات الشحن والاسترجاع والأسئلة الشائعة. تُحفظ محليًا وتُمرر للوكيل عند تطابق السؤال، دون تعديل بيانات Laravel.</p>
    <form id="knowledge-document-form" class="grid" style="margin-top:12px">
      <div class="form-grid"><label class="field">العنوان<input name="title" required maxlength="200" placeholder="سياسة الشحن"></label>
      <label class="field">النوع<input name="kind" value="general" maxlength="40" placeholder="shipping"></label></div>
      <label class="field">استيراد ملف نصي اختياري<input id="knowledge-file" type="file" accept=".txt,.md,.json,text/plain,text/markdown,application/json"></label>
      <label class="field">المحتوى<textarea name="content" required rows="7" maxlength="200000" placeholder="اكتب المعلومات الموثوقة هنا..."></textarea></label>
      <div class="actions"><button class="btn primary" type="submit">حفظ المستند</button></div>
    </form>
    <div id="knowledge-documents" style="margin-top:16px">${documents.items.map((doc) => `<div class="list-row"><div><strong>${esc(doc.title)}</strong><div class="muted small">${esc(doc.kind)} · ${fmt(doc.updatedAt)}</div><div class="small" style="white-space:pre-wrap;margin-top:4px">${esc(doc.content.slice(0, 300))}${doc.content.length > 300 ? '…' : ''}</div></div><button class="btn sm danger" data-delete-knowledge="${doc.id}">حذف</button></div>`).join('') || '<div class="empty">لا توجد مستندات محلية بعد</div>'}</div>
  </div>`;
  $('#knowledge-file').onchange = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 200000) { toast('حجم الملف يتجاوز 200KB', 'error'); event.target.value = ''; return; }
    $('#knowledge-document-form textarea[name="content"]').value = await file.text();
    if (!$('#knowledge-document-form input[name="title"]').value) $('#knowledge-document-form input[name="title"]').value = file.name.replace(/\.[^.]+$/, '');
  };
  $('#knowledge-document-form').onsubmit = async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.target).entries());
    try { await api('/api/knowledge/documents', { method: 'POST', body: data }); toast('تم حفظ مستند المعرفة', 'ok'); renderKnowledge(); }
    catch (error) { toast(error.message, 'error'); }
  };
  document.querySelectorAll('[data-delete-knowledge]').forEach((button) => {
    button.onclick = async () => { try { await api(`/api/knowledge/documents/${button.dataset.deleteKnowledge}`, { method: 'DELETE' }); toast('تم حذف المستند', 'ok'); renderKnowledge(); } catch (error) { toast(error.message, 'error'); } };
  });
  $('#sync-knowledge').onclick = async () => {
    const btn = $('#sync-knowledge'); btn.disabled = true; btn.textContent = 'جارٍ المزامنة…';
    try { const res = await api('/api/knowledge/sync', { method: 'POST' }); toast(`تمت المزامنة: ${res.categories} تصنيف، ${res.brands} علامة، ${res.vendors} بائع`, 'ok'); renderKnowledge(); }
    catch (error) { toast(error.message, 'error'); btn.disabled = false; btn.textContent = 'مزامنة الآن'; }
  };
}

/* ----------------------------- connection ----------------------------- */

function stageLabel(stage) {
  return {
    dns: 'DNS', tcp: 'اتصال TCP', tls: 'TLS', timeout: 'مهلة', http: 'استجابة Laravel',
    config: 'الإعدادات', network: 'شبكة', ok: 'سليم'
  }[stage] || stage || '—';
}

function statusBadge(ok, text) {
  const cls = ok === true ? 'active' : ok === false ? 'inactive' : 'pending';
  return `<span class="badge ${cls}">${esc(text)}</span>`;
}

function componentTable(diag) {
  const ai = diag.ai || {};
  const bridge = diag.bridge || {};
  const auth = diag.auth || {};
  const search = diag.search || {};
  const ollama = ai.ollama || null;
  const rows = [
    ['Ollama', ollama ? statusBadge(ollama.ok, ollama.ok ? 'متصل' : 'غير متصل') : statusBadge(null, 'لا يوجد مزود'), ollama?.error || ollama?.baseUrl || ''],
    ['النموذج المحلي', statusBadge(ai.model?.ready, ai.model?.ready ? 'جاهز' : 'غير جاهز'), ai.model?.name || ''],
    ['جسر Laravel', statusBadge(bridge.connected, bridge.connected ? 'متصل' : 'غير متصل'), bridge.stage ? `المرحلة: ${stageLabel(bridge.stage)}` : ''],
    ['المصادقة والمفتاح', statusBadge(auth.secretReadable, auth.secretReadable ? 'السر مقروء' : auth.secretConfigured ? 'السر غير قابل للفك' : 'لا يوجد سر'), auth.keyId ? `Key ID: ${auth.keyId}` : ''],
    ['آخر اتصال ناجح', null, fmt(bridge.lastSuccessAt)],
    ['آخر خطأ', bridge.lastError ? statusBadge(false, 'خطأ') : statusBadge(true, 'لا يوجد'), bridge.lastError ? `${bridge.lastError}${bridge.lastErrorStage ? ` (${stageLabel(bridge.lastErrorStage)})` : ''}` : ''],
    ['آخر فحص', null, fmt(bridge.lastCheckAt)],
    ['Laravel / PHP', null, bridge.connected ? `${bridge.laravel || '—'} / ${bridge.php || '—'}` : 'يظهر بعد نجاح الاتصال فقط'],
    ['البحث عن المنتجات', statusBadge(search.ok, search.ok === true ? 'يعمل' : search.ok === false ? 'فشل' : 'لم يُستخدم بعد'), search.query ? `«${search.query}» → ${search.count} نتيجة` : (search.error || '')]
  ];
  return `<div class="table-wrap"><table><thead><tr><th>المكوّن</th><th>الحالة</th><th>التفاصيل</th></tr></thead><tbody>${rows.map(([name, badge, detail]) => `<tr><td>${esc(name)}</td><td>${badge || '—'}</td><td class="small">${esc(detail || '')}</td></tr>`).join('')}</tbody></table></div>`;
}

function connectionKv(status) {
  return `
    <dt>السر مضبوط</dt><dd>${status.configured ? 'نعم' : 'لا'}</dd>
    <dt>السر قابل للفك</dt><dd>${status.secretReadable ? 'نعم' : (status.secretError ? esc(status.secretError) : 'لا')}</dd>
    <dt>الحالة</dt><dd>${status.connected ? statusBadge(true, 'متصل') : statusBadge(false, 'غير متصل')}</dd>
    <dt>مرحلة الفشل</dt><dd>${status.connected ? '—' : esc(stageLabel(status.stage))}</dd>
    <dt>آخر اتصال ناجح</dt><dd>${fmt(status.lastSuccessAt)}</dd>
    <dt>آخر خطأ</dt><dd class="small">${esc(status.lastError || '—')}</dd>
    <dt>آخر فحص</dt><dd>${fmt(status.lastCheckAt)}</dd>
    <dt>Laravel</dt><dd>${status.connected ? esc(status.versions?.laravel || '—') : '—'}</dd>
    <dt>PHP</dt><dd>${status.connected ? esc(status.versions?.php || '—') : '—'}</dd>
    <dt>عناوين DNS</dt><dd class="small" dir="ltr">${esc((status.addresses || []).join(', ') || '—')}</dd>`;
}

async function renderConnection() {
  const [settings, status, diag] = await Promise.all([
    api('/api/settings/connection'),
    api('/api/bridge/status'),
    api('/api/diagnostics').catch(() => ({}))
  ]);
  $('#content').innerHTML = `<div class="two-col">
    <div class="card"><h3>إعدادات جسر Laravel</h3>
      <form id="connection-form" class="grid" style="margin-top:12px">
        <label class="field">عنوان الجسر<input name="baseUrl" dir="ltr" value="${esc(settings.baseUrl)}"></label>
        <div class="form-grid">
          <label class="field">Key ID<input name="keyId" dir="ltr" value="${esc(settings.keyId)}"></label>
          <label class="field">السر (اتركه فارغًا للإبقاء على المحفوظ)<input name="secret" type="password" dir="ltr" placeholder="${settings.hasSecret ? '•••••••• محفوظ' : 'لم يُضبط'}"></label>
          <label class="field">مهلة الاتصال (ms)<input name="timeoutMs" type="number" value="${settings.timeoutMs}"></label>
          <label class="field">محاولات إعادة الاتصال<input name="retry" type="number" value="${settings.retry?.attempts || 3}"></label>
        </div>
        <div class="actions"><button class="btn primary" type="submit">حفظ الاتصال</button><button class="btn" type="button" id="check-connection">فحص الآن</button><button class="btn" type="button" id="diagnose-connection">تشخيص كامل</button><button class="btn" type="button" id="show-capabilities">القدرات المكتشفة</button></div>
      </form>
      <div id="connection-result" style="margin-top:12px"></div>
      <div class="note" style="margin-top:14px">السر يُخزَّن مشفرًا بـ AES-256-GCM على هذا الجهاز فقط، ولا يظهر في الواجهة ولا في السجلات ولا GitHub. حفظ عنوان أو مهلة جديدة لا يمسح السر.</div>
    </div>
    <div class="card"><h3>حالة الاتصال</h3>
      <div class="kv" id="conn-kv" style="margin-top:10px">${connectionKv(status)}</div>
    </div>
    <div class="card" style="grid-column:1/-1"><div class="toolbar"><div><h3>حالة المكوّنات</h3><p class="muted small">تحديث تلقائي كل 30 ثانية — لا يُظهر «متصل» إلا بعد نجاح طلب فعلي موقّع.</p></div><button class="btn sm" id="refresh-status">تحديث الآن</button></div>
      <div id="components">${diag.bridge ? componentTable(diag) : '<div class="empty">جارٍ جمع الحالة…</div>'}</div>
    </div>
  </div>`;
  $('#connection-form').onsubmit = async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.target).entries());
    try {
      await api('/api/settings/connection', { method: 'PUT', body: { baseUrl: data.baseUrl, keyId: data.keyId, secret: data.secret || undefined, timeoutMs: Number(data.timeoutMs), retry: { attempts: Number(data.retry), baseDelayMs: 500 } } });
      toast('تم حفظ الاتصال', 'ok'); refreshBridgePill(); renderConnection();
    } catch (error) { toast(error.message, 'error'); }
  };
  $('#check-connection').onclick = async () => {
    const box = $('#connection-result');
    box.innerHTML = 'جارٍ الفحص…';
    try {
      const res = await api('/api/bridge/check', { method: 'POST' });
      box.innerHTML = `<div class="note ${res.ok ? '' : 'danger'}">${esc(res.ok ? `متصل — Laravel ${res.laravel || ''} — PHP ${res.php || ''}` : `${res.error || 'فشل الاتصال'}${res.hint ? ` — ${res.hint}` : ''}`)}</div>`;
      refreshBridgePill(); refreshConnectionStatus();
    } catch (error) { box.innerHTML = `<div class="note danger">${esc(error.message)}</div>`; }
  };
  $('#diagnose-connection').onclick = async () => {
    const box = $('#connection-result');
    box.innerHTML = 'جارٍ التشخيص على مراحل…';
    try {
      const report = await api('/api/bridge/diagnose');
      box.innerHTML = `<div class="note ${report.ok ? '' : 'danger'}">
        <strong>${report.ok ? 'كل المراحل ناجحة' : 'توقف التشخيص عند مرحلة فاشلة'}</strong>
        <div class="small" style="margin-top:6px">${report.steps.map((step) => `${step.ok ? '✓' : '✗'} ${esc(step.name)}${step.ms !== undefined ? ` (${step.ms}ms)` : ''}${step.detail ? ` — ${esc(step.detail)}` : ''}${step.code ? ` — ${esc(step.code)}` : ''}${step.hint ? `<br><span class="muted">${esc(step.hint)}</span>` : ''}`).join('<br>')}</div>
      </div>`;
      refreshConnectionStatus();
    } catch (error) { box.innerHTML = `<div class="note danger">${esc(error.message)}</div>`; }
  };
  $('#show-capabilities').onclick = async () => {
    const box = $('#connection-result');
    try {
      const res = await api('/api/store/capabilities');
      const services = res.data.services || {};
      box.innerHTML = `<div class="table-wrap"><table><thead><tr><th>الخدمة</th><th>متوفرة</th></tr></thead><tbody>${Object.entries(services).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v ? '✓' : '✗'}</td></tr>`).join('')}</tbody></table></div>`;
    } catch (error) { box.innerHTML = `<div class="note danger">${esc(error.message)}</div>`; }
  };
  $('#refresh-status').onclick = () => refreshConnectionStatus();
  refreshConnectionStatus();
  S.statusTimer = setInterval(() => { if (S.view === 'connection') refreshConnectionStatus(); }, 30000);
}

async function refreshConnectionStatus() {
  try {
    const [status, diag] = await Promise.all([api('/api/bridge/status'), api('/api/diagnostics')]);
    const kv = $('#conn-kv');
    if (kv) kv.innerHTML = connectionKv(status);
    const box = $('#components');
    if (box) box.innerHTML = componentTable(diag);
    refreshBridgePill();
  } catch { /* keep the last known state */ }
}

/* ----------------------------- logs ----------------------------- */

async function renderLogs() {
  const data = await api('/api/logs?limit=150');
  $('#content').innerHTML = `<div class="card"><div class="toolbar"><h3>سجل الأحداث (${data.total})</h3>
    <select id="log-level"><option value="">كل المستويات</option><option value="error">أخطاء</option><option value="warn">تحذيرات</option><option value="info">معلومات</option></select></div>
    <div class="table-wrap"><table><thead><tr><th>الوقت</th><th>المستوى</th><th>المصدر</th><th>الرسالة</th></tr></thead><tbody id="log-body">${logRows(data.items)}</tbody></table></div></div>`;
  $('#log-level').onchange = async (event) => { const res = await api(`/api/logs?level=${event.target.value}&limit=150`); $('#log-body').innerHTML = logRows(res.items); };
}

function logRows(items) {
  return items.map((l) => `<tr><td class="small">${fmt(l.created_at)}</td><td><span class="badge ${l.level === 'error' ? 'error' : l.level === 'warn' ? 'pending' : 'inactive'}">${esc(l.level)}</span></td><td>${esc(l.source)}</td><td>${esc(l.message)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">لا سجلات</td></tr>';
}

/* ----------------------------- reports ----------------------------- */

async function renderReports() {
  const days = S.reportDays || 7;
  const data = await api(`/api/reports/summary?days=${days}`);
  const max = Math.max(1, ...data.daily.map((d) => d.messages));
  $('#content').innerHTML = `<div class="card"><div class="toolbar"><h3>آخر ${data.days} أيام</h3><div><select id="report-days"><option value="7">7 أيام</option><option value="14">14 يومًا</option><option value="30">30 يومًا</option></select> <button class="btn sm" id="download-report">تنزيل CSV</button></div></div>
    <div class="table-wrap"><table><thead><tr><th>اليوم</th><th>محادثات</th><th>رسائل</th><th>ردود آلية</th><th>عملاء جدد</th><th>الكثافة</th></tr></thead><tbody>
    ${data.daily.map((d) => `<tr><td>${esc(d.date)}</td><td>${d.conversations}</td><td>${d.messages}</td><td>${d.aiReplies}</td><td>${d.customers}</td><td style="min-width:120px"><div class="bar"><i style="width:${Math.round(d.messages / max * 100)}%"></i></div></td></tr>`).join('')}
    </tbody></table></div></div>
    <div class="two-col" style="margin-top:16px"><div class="card"><h3>حسب القناة</h3>${data.channels.map((c) => `<div class="list-item"><span>${esc(c.name)}</span><strong>${c.conversations}</strong></div>`).join('') || '<div class="empty">لا بيانات</div>'}</div>
    <div class="card"><h3>حسب الموظف</h3>${data.employees.map((e) => `<div class="list-item"><span>${esc(e.name)}</span><strong>${e.assigned}</strong></div>`).join('') || '<div class="empty">لا بيانات</div>'}</div></div>`;
  $('#report-days').value = String(days);
  $('#report-days').onchange = (event) => { S.reportDays = Number(event.target.value); renderReports(); };
  $('#download-report').onclick = async () => {
    try {
      const response = await fetch(`/api/reports/summary.csv?days=${days}`, { headers: { Authorization: `Bearer ${S.token}` } });
      if (!response.ok) throw new Error('تعذر تنزيل التقرير');
      const blob = await response.blob();
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `alalamia-report-${days}d.csv`;
      link.click();
      URL.revokeObjectURL(link.href);
    } catch (error) { toast(error.message, 'error'); }
  };
}


/* ----------------------------- backup ----------------------------- */

async function renderBackup() {
  const data = await api('/api/backups');
  $('#content').innerHTML = `<div class="card"><div class="toolbar"><h3>النسخ الاحتياطية</h3><button class="btn primary" id="create-backup">إنشاء نسخة الآن</button></div>
    <div class="table-wrap"><table><thead><tr><th>الملف</th><th>الحجم</th><th>التاريخ</th><th></th></tr></thead><tbody>
    ${data.items.map((b) => `<tr><td dir="ltr" class="small">${esc(b.filename)}</td><td>${(b.size / 1024).toFixed(1)} KB</td><td>${fmt(b.createdAt)}</td>
    <td class="actions"><button class="btn sm" data-restore="${b.id}">استعادة</button><button class="btn sm danger" data-del-backup="${b.id}">حذف</button></td></tr>`).join('') || '<tr><td colspan="4" class="empty">لا نسخ بعد</td></tr>'}
    </tbody></table></div>
    <div class="note" style="margin-top:14px">النسخ تُحفظ محليًا داخل مجلد بيانات البرنامج. الاستعادة تستبدل البيانات الحالية، استخدمها بحذر.</div></div>`;
  $('#create-backup').onclick = async () => { try { await api('/api/backups', { method: 'POST' }); toast('تم إنشاء النسخة', 'ok'); renderBackup(); } catch (error) { toast(error.message, 'error'); } };
  $$('[data-restore]').forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm('استعادة هذه النسخة؟ سيتم استبدال البيانات الحالية.')) return;
      try { await api(`/api/backups/${btn.dataset.restore}/restore`, { method: 'POST' }); toast('تمت الاستعادة، سيتم تحديث الصفحة', 'ok'); setTimeout(() => location.reload(), 800); }
      catch (error) { toast(error.message, 'error'); }
    };
  });
  $$('[data-del-backup]').forEach((btn) => {
    btn.onclick = async () => { if (!confirm('حذف النسخة؟')) return; await api(`/api/backups/${btn.dataset.delBackup}`, { method: 'DELETE' }); renderBackup(); };
  });
}

/* ----------------------------- settings ----------------------------- */

async function renderSettings() {
  const [settings, totp] = await Promise.all([api('/api/settings/general'), api('/api/auth/totp')]);
  $('#content').innerHTML = `<div class="two-col">
    <div class="card"><h3>إعدادات التطبيق</h3>
      <form id="general-form" class="grid" style="margin-top:12px">
        <label class="field"><span><input type="checkbox" name="autoStart" ${settings.autoStart ? 'checked' : ''} style="width:auto"> تشغيل تلقائي مع Windows (بموافقتك)</span></label>
        <label class="field"><span><input type="checkbox" name="minimizeToTray" ${settings.minimizeToTray ? 'checked' : ''} style="width:auto"> إبقاء البرنامج في شريط النظام عند إغلاق النافذة</span></label>
        <button class="btn primary" type="submit">حفظ</button>
      </form></div>
    <div class="card"><h3>تغيير كلمة المرور</h3>
      <form id="password-form" class="grid" style="margin-top:12px">
        <label class="field">كلمة المرور الحالية<input name="currentPassword" type="password" required></label>
        <label class="field">كلمة المرور الجديدة<input name="newPassword" type="password" required minlength="8"></label>
        <button class="btn primary" type="submit">تغيير كلمة المرور</button>
      </form></div>
    <div class="card"><h3>المصادقة الثنائية (TOTP)</h3>
      <p class="muted">الحالة: ${totp.enabled ? 'مفعّلة' : 'غير مفعّلة'}</p>
      ${totp.enabled ? '<button class="btn danger" id="disable-totp">تعطيل المصادقة الثنائية</button>' : '<button class="btn primary" id="setup-totp">إعداد المصادقة الثنائية</button>'}
    </div>
    <div class="card"><h3>جلسات الدخول</h3>
      <p class="muted small">إبطال جميع الجلسات يسجل خروج هذا الجهاز وكل الأجهزة الأخرى، ثم يتطلب تسجيل الدخول من جديد.</p>
      <button class="btn danger" id="revoke-sessions">إبطال جميع الجلسات</button>
    </div>
  </div>`;
  $('#general-form').onsubmit = async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.target).entries());
    try {
      const autoStart = data.autoStart === 'on';
      const minimize = data.minimizeToTray === 'on';
      await api('/api/settings/general', { method: 'PUT', body: { autoStart, minimizeToTray: minimize } });
      if (window.alalamia) {
        window.alalamia.setAutoStart(autoStart);
        window.alalamia.setMinimizeToTray(minimize);
      }
      toast('تم الحفظ', 'ok');
    }
    catch (error) { toast(error.message, 'error'); }
  };
  $('#password-form').onsubmit = async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.target).entries());
    try { await api('/api/auth/change-password', { method: 'POST', body: data }); toast('تم تغيير كلمة المرور، سجّل الدخول مجددًا', 'ok'); setTimeout(logout, 900); }
    catch (error) { toast(error.message, 'error'); }
  };
  $('#setup-totp')?.addEventListener('click', async () => {
    try {
      const setup = await api('/api/auth/totp/setup', { method: 'POST' });
      const code = prompt(`أضف هذا السر إلى تطبيق Authenticator ثم أدخل الرمز الحالي:\n\n${setup.secret}`);
      if (!code) return;
      await api('/api/auth/totp/enable', { method: 'POST', body: { code } });
      toast('تم تفعيل المصادقة الثنائية', 'ok');
      renderSettings();
    } catch (error) { toast(error.message, 'error'); }
  });
  $('#disable-totp')?.addEventListener('click', async () => {
    const password = prompt('أدخل كلمة المرور لتأكيد تعطيل المصادقة الثنائية');
    if (!password) return;
    try {
      await api('/api/auth/totp/disable', { method: 'POST', body: { password } });
      toast('تم تعطيل المصادقة الثنائية', 'ok');
      renderSettings();
    } catch (error) { toast(error.message, 'error'); }
  });
  $('#revoke-sessions')?.addEventListener('click', async () => {
    if (!confirm('إبطال جميع جلسات الدخول؟ سيتم تسجيل خروجك الآن.')) return;
    try {
      await api('/api/auth/sessions/revoke-all', { method: 'POST' });
      toast('تم إبطال جميع الجلسات', 'ok');
      setTimeout(logout, 500);
    } catch (error) { toast(error.message, 'error'); }
  });
}

function debounce(fn, wait) {
  let timer;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), wait); };
}

const RENDERERS = {
  dashboard: renderDashboard,
  conversations: renderConversations,
  customers: renderCustomers,
  employees: renderEmployees,
  roles: renderRoles,
  'android-devices': renderAndroidDevices,
  'android-data': renderAndroidData,
  channels: renderChannels,
  whatsapp: renderWhatsapp,
  campaigns: renderCampaigns,
  'command-center': renderCommandCenter,
  ai: renderAI,
  knowledge: renderKnowledge,
  connection: renderConnection,
  logs: renderLogs,
  reports: renderReports,
  backup: renderBackup,
  settings: renderSettings
};

window.navigate = navigate;
window.checkBridge = checkBridge;
boot();
