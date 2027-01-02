'use strict';

const S = {
  token: localStorage.getItem('alalamia_token') || null,
  user: null,
  perms: [],
  view: 'dashboard',
  conversations: [],
  activeConversation: null,
  chatMode: 'customer',
  simulatorId: Number(localStorage.getItem('alalamia_sim_conversation')) || null,
  lastCommandStatus: '',
  adminDraft: '',
  adminDialogue: null,
  adminCommands: [],
  adminBusy: false,
  planEditor: null,
  commandEnv: 'auto',
  commandTaskFilter: 'all',
  commandEnvironments: [],
  sshForm: null,
  sshNote: '',
  aiTab: 'providers',
  aiModels: {},
  aiTest: null,
  aiTests: [],
  simulatorDrafts: {},
  simulatorBusy: false,
  simulatorDiagnostics: false,
  customerRenderGeneration: 0,
  adminRenderGeneration: 0,
  ws: null,
  wsGeneration: 0,
  wsReconnectTimer: null,
  wsReconnectDelay: 1000,
  wsState: { label: 'غير متصل', state: 'off' },
  employees: [],
  statusTimer: null,
  ordersPollTimer: null,
  ordersNextOffset: 0,
  ordersHasMore: false,
  orderAudioContext: null,
  pillTimer: null,
  chatSession: 'default',
  chatSessions: [],
  chatDrawer: null,
  chatSearch: '',
  chatEnvOpen: false
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const CHAT_SESSIONS_KEY = 'alalamia_chat_sessions_v1';
const CHAT_SESSION_KEY = 'alalamia_chat_active_session_v1';
const CHAT_SESSION_DEFAULT = 'default';

function chatStorageRead(key, fallback) {
  try { const raw = localStorage.getItem(key); return raw == null ? fallback : JSON.parse(raw); } catch { return fallback; }
}

function chatStorageWrite(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode: keep in memory only */ }
}

function chatSessionsList() {
  if (!Array.isArray(S.chatSessions) || !S.chatSessions.length) {
    const stored = chatStorageRead(CHAT_SESSIONS_KEY, []);
    S.chatSessions = Array.isArray(stored) ? stored.filter((item) => item && /^[A-Za-z0-9_-]{1,80}$/.test(String(item.id))) : [];
  }
  if (!S.chatSessions.some((item) => item.id === CHAT_SESSION_DEFAULT)) {
    S.chatSessions.unshift({ id: CHAT_SESSION_DEFAULT, title: 'المحادثة الإدارية', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  }
  return S.chatSessions;
}

function chatSessionsSave() { chatStorageWrite(CHAT_SESSIONS_KEY, chatSessionsList()); }

function chatSessionCurrent() {
  const list = chatSessionsList();
  if (!list.some((item) => item.id === S.chatSession)) S.chatSession = CHAT_SESSION_DEFAULT;
  return S.chatSession;
}

function chatSessionTitle(id = chatSessionCurrent()) {
  return chatSessionsList().find((item) => item.id === id)?.title || 'محادثة';
}

function chatSessionTouch(id = chatSessionCurrent()) {
  const item = chatSessionsList().find((row) => row.id === id);
  if (item) item.updatedAt = new Date().toISOString();
  chatSessionsSave();
}

function chatSessionSwitch(id) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(id))) return false;
  chatSessionsList();
  if (!S.chatSessions.some((item) => item.id === id)) return false;
  S.chatSession = id;
  S.adminDialogue = null;
  S.adminCommands = [];
  S.adminLogs = [];
  S.planEditor = null;
  S.lastCommandStatus = '';
  chatStorageWrite(CHAT_SESSION_KEY, id);
  if (S.token) connectWs();
  return true;
}

function chatSessionCreate() {
  const list = chatSessionsList();
  const id = `chat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  list.unshift({ id, title: `محادثة ${list.filter((item) => item.id !== CHAT_SESSION_DEFAULT).length + 1}`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  chatSessionsSave();
  return id;
}

function chatSessionRename(id, title) {
  const clean = String(title || '').trim().slice(0, 80);
  const item = chatSessionsList().find((row) => row.id === id);
  if (!item || !clean) return false;
  item.title = clean;
  chatSessionsSave();
  return true;
}

function chatSessionForget(id) {
  if (id === CHAT_SESSION_DEFAULT) return false;
  S.chatSessions = chatSessionsList().filter((item) => item.id !== id);
  chatSessionsSave();
  if (S.chatSession === id) { S.chatSession = CHAT_SESSION_DEFAULT; chatStorageWrite(CHAT_SESSION_KEY, CHAT_SESSION_DEFAULT); }
  return true;
}
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeHttpUrl = (value) => {
  const text = String(value ?? '').trim();
  return /^https?:\/\//i.test(text) ? text : null;
};
const fmt = (value) => value ? new Date(value).toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' }) : '—';
const money = (value) => Number(value || 0).toLocaleString('ar-EG', { maximumFractionDigits: 2 });

const TITLES = {
  dashboard: ['لوحة الإحصائيات', 'نظرة سريعة على المحادثات والاتصال'],
  conversations: ['محادثة العميل وصندوق الموظف', 'محاكي محادثة طبيعية مع مساعد المتجر، وصندوق المحادثات الفعلية'],
  customers: ['العملاء', 'بيانات العملاء القادمة من القنوات'],
  orders: ['طلبات المتجر', 'طلبات المتجر المحفوظة محليًا مع تنبيه للطلبات الجديدة'],
  catalog: ['بيانات المتجر', 'المنتجات والتصنيفات والعلامات والبائعون والعروض من متجر Laravel'],
  'store-analytics': ['إحصاءات المبيعات', 'مبيعات يومية وشهرية وطلبات وأفضل المنتجات ونواقص المخزون من Laravel'],
  employees: ['الموظفون', 'الحسابات والصلاحيات'],
  roles: ['الأدوار والصلاحيات', 'مصفوفة الصلاحيات لكل دور'],
  'android-devices': ['أجهزة Android', 'تسجيل الأجهزة واعتمادها ومتابعة حالتها'],
  'android-data': ['إدارة بيانات الهواتف', 'بيانات يرسلها الهاتف بعد موافقة مالكه والأذونات الرسمية'],
  channels: ['القنوات', 'قنوات التواصل وربط واتساب'],
  whatsapp: ['حسابات واتساب', 'أرقام واتساب المرتبطة بالقنوات'],
  'ai-replies': ['ردود المساعد المقترحة', 'وضع copilot: راجع الرد قبل إرساله للعميل'],
  'order-drafts': ['مسودات الطلبات', 'طلبات جُمعت من المحادثة بأسعار المتجر وتحتاج اعتماد الموظف'],
  'bot-insights': ['إحصاءات البوت', 'الأسئلة المتكررة، النواقص، التحويل البشري، ومسودات الطلبات'],
  campaigns: ['الحملات', 'الرسائل الجماعية تتطلب موافقة صريحة'],
  marketing: ['التسويق الموحد', 'جمهور واحد، رسائل، قنوات، مهام وموافقات من محرك التنفيذ المركزي'],
  'marketing-platform': ['قاعدة منصة التسويق', 'جداول التسويق في قاعدة MySQL المستقلة (قراءة فقط)'],
  'meta-capi': ['تكامل ميتا CAPI', 'إرسال أحداث المتجر إلى Meta Conversions API لتحسين الإعلانات'],
  'meta-ads': ['إعلانات ميتا', 'قراءة أداء الحساب الإعلاني والحملات من Meta Ads (بلا كتابة)'],
  'meta-leads': ['عملاء ميتا المحتملون', 'عملاء نماذج Lead Ads الواصلون عبر ويب هوك السيرفر'],
  'command-center': ['مركز قيادة الذكاء الاصطناعي', 'أرسل أوامر عربية، راجع الخطة، ووافق على العمليات الحساسة'],
  ai: ['إعدادات الذكاء الاصطناعي', 'مزودات النماذج المحلية والتحقق منها'],
  mcp: ['MCP والأدوات', 'حالة طبقة MCP والأدوات القراءة فقط المسجلة في النظام'],
  knowledge: ['معرفة المتجر', 'التصنيفات والعلامات والبائعون'],
  connection: ['الاتصال والجسر', 'عنوان جسر Laravel ومفتاح الأمان'],
  logs: ['سجل الأخطاء', 'أحداث النظام والأخطاء'],
  reports: ['التقارير', 'ملخص الأداء اليومي'],
  backup: ['النسخ الاحتياطي', 'حفظ واستعادة قاعدة البيانات المحلية'],
  services: ['الخدمات والتشغيل الموحد', 'حالة Backend وقاعدة البيانات وWAHA والبوت والطوابير — تشغيل وإيقاف وإعادة من مكان واحد'],
  settings: ['الإعدادات', 'إعدادات التطبيق والحساب']
};

function hasPerm(permission) {
  return S.perms.includes('*') || S.perms.includes(permission);
}

function isAdmin() { return S.user?.role === 'admin'; }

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
  S.adminDraft = ''; S.adminDialogue = null; S.adminCommands = []; S.planEditor = null; S.adminLogs = [];
  S.lastCommandStatus = ''; S.simulatorDiagnostics = false; S.simulatorDrafts = {};
  S.customerRenderGeneration += 1; S.adminRenderGeneration += 1;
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
      btn.classList.toggle('hidden', (!!perm && !hasPerm(perm)) || (btn.dataset.view === 'command-center' && !isAdmin()));
    });
    initNavGroups();
    S.chatSession = chatStorageRead(CHAT_SESSION_KEY, CHAT_SESSION_DEFAULT);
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
  const wsUrl = `${proto}://${location.host}/ws?token=${encodeURIComponent(S.token)}&sessionId=${encodeURIComponent(chatSessionCurrent())}`;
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
      const { event: name, data } = JSON.parse(event.data);
      if (name === 'log.created' && isAdmin()) receiveAdminLog(data);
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

/* ---------------------- مجموعات القائمة الجانبية ---------------------- */

const NAV_GROUPS_KEY = 'alalamia.nav.groups';

function navGroupsStored() {
  try {
    const list = JSON.parse(localStorage.getItem(NAV_GROUPS_KEY) || '[]');
    return Array.isArray(list) ? new Set(list) : null;
  } catch {
    return null;
  }
}

function navGroupsSave(open) {
  try { localStorage.setItem(NAV_GROUPS_KEY, JSON.stringify([...open])); } catch { /* التخزين المحلي قد يكون معطلاً */ }
}

function navGroupSetOpen(group, open) {
  group.dataset.open = open ? 'true' : 'false';
  const toggle = group.querySelector('.nav-group-toggle');
  if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function navGroupItems(group) {
  return $$('.nav-item', group);
}

function navItemGroup(item) {
  return typeof item.closest === 'function' ? item.closest('.nav-group') : null;
}

function navNormalize(text) {
  return String(text || '').replace(/[\u064B-\u0652\u0670]/g, '').replace(/\s+/g, ' ').trim();
}

// يفتح المجموعة التي تحتوي الصفحة الحالية حتى لا تختفي الصفحة النشطة.
function revealNavGroup(view) {
  const item = $$('#nav .nav-item').find((button) => button.dataset.view === view);
  const group = item ? navItemGroup(item) : null;
  if (!group) return;
  navGroupSetOpen(group, true);
  const open = navGroupsStored() || new Set();
  open.add(group.dataset.group);
  navGroupsSave(open);
}

// يطبّق البحث والصلاحيات: يخفي الصفحات غير المطابقة والمجموعات الفارغة.
function syncNavVisibility() {
  const term = navNormalize($('#nav-search') ? $('#nav-search').value : '');
  const groups = $$('#nav .nav-group');
  for (const group of groups) {
    let visible = 0;
    for (const item of navGroupItems(group)) {
      const matches = !term || navNormalize(item.textContent).includes(term);
      item.classList.toggle('nav-filtered', !matches);
      if (matches && !item.classList.contains('hidden')) visible += 1;
    }
    group.classList.toggle('hidden', visible === 0);
    if (term) navGroupSetOpen(group, visible > 0);
  }
}

function initNavGroups() {
  const groups = $$('#nav .nav-group');
  if (!groups.length) return;
  const stored = navGroupsStored();
  for (const group of groups) {
    const toggle = group.querySelector('.nav-group-toggle');
    navGroupSetOpen(group, stored ? stored.has(group.dataset.group) : group.dataset.open === 'true');
    if (!toggle || typeof toggle.addEventListener !== 'function') continue;
    toggle.addEventListener('click', () => {
      const next = group.dataset.open !== 'true';
      navGroupSetOpen(group, next);
      const open = navGroupsStored() || new Set();
      if (next) open.add(group.dataset.group); else open.delete(group.dataset.group);
      navGroupsSave(open);
    });
  }
  const search = $('#nav-search');
  if (search && typeof search.addEventListener === 'function') search.addEventListener('input', syncNavVisibility);
  syncNavVisibility();
}

async function navigate(view) {
  if (view === 'command-center' && !isAdmin()) return toast('المحادثة الإدارية مخصصة للمدير فقط', 'error');
  S.view = view;
  if (S.statusTimer) { clearInterval(S.statusTimer); S.statusTimer = null; }
  if (S.ordersPollTimer) { clearInterval(S.ordersPollTimer); S.ordersPollTimer = null; }
  if (S.wahaTimer) { clearInterval(S.wahaTimer); S.wahaTimer = null; }
  if (S.servicesTimer) { clearInterval(S.servicesTimer); S.servicesTimer = null; }
  $$('#nav .nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  revealNavGroup(view);
  const [title, subtitle] = TITLES[view] || ['', ''];
  $('#view-title').textContent = title;
  $('#view-subtitle').textContent = subtitle;
  $('#content').innerHTML = '<div class="empty">جارٍ التحميل…</div>';
  const render = RENDERERS[view];
  if (!render) return;
  try { await render(); } catch (error) { $('#content').innerHTML = `<div class="note danger">${esc(error.message)}</div>`; }
}

/* ----------------------------- store orders inbox ----------------------------- */

function orderStatusLabel(value) {
  const labels = { pending: 'معلق', processing: 'قيد المعالجة', completed: 'مكتمل', delivered: 'تم التسليم', canceled: 'ملغي', cancelled: 'ملغي', returned: 'مرتجع', failed: 'فشل' };
  return labels[String(value || '').toLowerCase()] || value || 'غير محدد';
}

function orderAmount(value) { return value == null ? '—' : money(value); }
function orderCustomer(order) { return order.source?.customer || order.source || {}; }
function orderCustomerName(order) { const c = orderCustomer(order); return c.name || c.full_name || [c.first_name, c.last_name].filter(Boolean).join(' ') || 'غير متوفر'; }
function orderCustomerPhone(order) { const c = orderCustomer(order); return c.phone || c.mobile || 'غير متوفر'; }
function orderAddress(order) {
  const address = order.source?.shipping_address || order.source?.shipping || order.source?.customer?.address;
  if (typeof address === 'string') return address;
  if (!address || typeof address !== 'object') return 'غير متوفر';
  const parts = ['address', 'city', 'state', 'country', 'zip'].map((key) => address[key]).filter(Boolean);
  return parts.join('، ') || 'غير متوفر';
}

function playNewOrderSound() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    S.orderAudioContext ||= new Ctx();
    if (S.orderAudioContext.state === 'suspended') S.orderAudioContext.resume().catch(() => {});
    const ctx = S.orderAudioContext;
    [880, 1174].forEach((frequency, index) => {
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = ctx.currentTime + index * 0.16;
      oscillator.type = 'sine'; oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.18, start + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.22);
      oscillator.connect(gain); gain.connect(ctx.destination);
      oscillator.start(start); oscillator.stop(start + 0.24);
    });
  } catch { /* صوت التنبيه تحسين اختياري ولا يعطل استقبال الطلب */ }
}

function showNewOrderModal(order, count = 1) {
  const source = order.source || {};
  const details = [
    ['رقم الطلب', `#${order.id}`], ['الحالة', orderStatusLabel(order.status)],
    ['حالة الدفع', orderStatusLabel(order.payment_status)], ['الإجمالي', orderAmount(order.amount)],
    ['تاريخ الإنشاء', fmt(order.created_at)], ['العميل', orderCustomerName(order)], ['الهاتف', orderCustomerPhone(order)]
  ];
  $('#modal-root').innerHTML = `<div class="modal-backdrop"><section class="modal" role="dialog" aria-modal="true" aria-labelledby="order-alert-title">
    <h3 id="order-alert-title">طلب متجر جديد${count > 1 ? ` — ${count} طلبات` : ''}</h3>
    <p class="small muted">تم حفظ الطلب محليًا. افتح تفاصيله لقراءة العنوان وبنود المنتجات.</p>
    <dl class="kv">${details.map(([label, value]) => `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>`).join('')}</dl>
    <div class="modal-actions"><button type="button" class="btn" id="order-alert-close">إغلاق</button><button type="button" class="btn primary" id="order-alert-open">عرض صندوق الطلبات</button></div>
  </section></div>`;
  $('#order-alert-close').onclick = () => closeModal();
  $('#order-alert-open').onclick = async () => { closeModal(); await navigate('orders'); };
}

function orderRows(items) {
  return items.map((order) => `<tr><td><button class="btn sm" data-open-order="${esc(order.id)}">#${esc(order.id)}</button>${order.is_read ? '' : ' <span class="badge pending">جديد</span>'}</td><td>${esc(orderCustomerName(order))}</td><td>${esc(orderCustomerPhone(order))}</td><td>${esc(orderStatusLabel(order.status))}</td><td>${esc(orderStatusLabel(order.payment_status))}</td><td>${esc(orderAmount(order.amount))}</td><td>${esc(fmt(order.created_at))}</td></tr>`).join('') || '<tr><td colspan="7" class="empty">لا توجد طلبات محفوظة في الفترة المحددة</td></tr>';
}

function bindOrderRows() {
  $$('[data-open-order]').forEach((button) => { button.onclick = guard(async () => {
    const order = await api(`/api/store/orders/${encodeURIComponent(button.dataset.openOrder)}`);
    const source = order.source || {};
    const customer = orderCustomer(order);
    const details = [['رقم الطلب', `#${order.id}`], ['العميل', orderCustomerName(order)], ['الهاتف', orderCustomerPhone(order)], ['البريد', customer.email || 'غير متوفر'], ['الحالة', orderStatusLabel(order.status)], ['الدفع', orderStatusLabel(order.payment_status)], ['الإجمالي', orderAmount(order.amount)], ['التاريخ', fmt(order.created_at)], ['عنوان الشحن', orderAddress(order)], ['طريقة الدفع', source.payment_method || 'غير متوفر']];
    const staleNote = order.details_stale ? '<p class="note warn">تعذر الاتصال بالجسر؛ هذه نسخة محلية قديمة وقد لا تتضمن بيانات العميل أو البنود.</p>' : '';
    const items = Array.isArray(source.items) ? source.items : Array.isArray(source.order_details) ? source.order_details : [];
    const itemRows = items.length ? `<div class="table-wrap"><table><thead><tr><th>المنتج</th><th>الكمية</th><th>السعر</th><th>الإجمالي</th></tr></thead><tbody>${items.map((item) => `<tr><td>${esc(item.name || item.product_name || item.title || `منتج ${item.product_id || ''}`)}</td><td>${esc(item.quantity ?? item.qty ?? '—')}</td><td>${esc(orderAmount(item.price ?? item.unit_price))}</td><td>${esc(orderAmount(item.total ?? item.line_total))}</td></tr>`).join('')}</tbody></table></div>` : '<p class="small muted">لم يرسل الجسر بنود المنتجات لهذا الطلب.</p>';
    const statusChoices = ['pending', 'processing', 'completed', 'canceled', 'returned', 'failed'];
    const statusControl = hasPerm('store.manage') ? `<label>تغيير الحالة<select name="status" required>${statusChoices.map((value) => `<option value="${value}" ${value === order.status ? 'selected' : ''}>${esc(orderStatusLabel(value))}</option>`).join('')}</select></label>` : '<p class="small muted">ليس لديك صلاحية تغيير حالة الطلب.</p>';
    modal(`تفاصيل الطلب #${order.id}`, `${staleNote}<dl class="kv">${details.map(([label, value]) => `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>`).join('')}</dl><h4>المنتجات</h4>${itemRows}${statusControl}`, async (data) => {
      if (!hasPerm('store.manage') || data.status === order.status) return;
      if (!window.confirm(`تأكيد تغيير حالة الطلب #${order.id} إلى «${orderStatusLabel(data.status)}»؟`)) return;
      await api(`/api/store/orders/${order.id}/status`, { method: 'PUT', body: { status: data.status } });
      toast('تم تحديث حالة الطلب في المتجر', 'ok');
      await renderStoreOrders({ sync: false });
    }, { wide: true });
    $('#modal-cancel').textContent = 'إغلاق';
    if (!hasPerm('store.manage')) $('#modal-form button[type="submit"]').classList.add('hidden');
    /* Marking read is separate from the status form to avoid unintended writes. */
    await api(`/api/store/orders/${order.id}/read`, { method: 'POST' });
  }); });
}

async function syncStoreOrders({ notify = true, paint = true, offset = 0, preservePagination = false } = {}) {
  const days = Number($('#store-orders-days')?.value) || 30;
  const result = await api('/api/store/orders/sync', { method: 'POST', body: { days, limit: 50, offset } });
  if (!preservePagination) {
    S.ordersNextOffset = Number(result.nextOffset) || offset + (result.items?.length || 0);
    S.ordersHasMore = Boolean(result.hasMore);
  }
  if (notify && result.newOrders?.length) {
    playNewOrderSound();
    showNewOrderModal(result.newOrders[0], result.newOrders.length);
  }
  if (paint && S.view === 'orders') {
    const data = await api(`/api/store/orders?days=${days}&limit=50&offset=${offset}`);
    const body = $('#store-orders-body');
    if (body) body.innerHTML = offset ? body.innerHTML + orderRows(data.items || []) : orderRows(data.items || []);
    bindOrderRows();
    const state = $('#store-orders-updated');
    if (state) state.textContent = `آخر مزامنة ناجحة: ${fmt(result.syncedAt)} — المصدر: ${result.source || 'جسر المتجر'}`;
    const more = $('#store-orders-more');
    if (more) more.classList.toggle('hidden', !S.ordersHasMore);
  }
  return result;
}

async function renderStoreOrders({ sync = true } = {}) {
  $('#content').innerHTML = `<div class="card"><div class="toolbar"><div><h3>صندوق طلبات المتجر</h3><p class="small muted" id="store-orders-updated">جارٍ قراءة حالة المزامنة…</p></div><div class="actions"><select id="store-orders-days" aria-label="الفترة"><option value="1">آخر يوم</option><option value="7">آخر 7 أيام</option><option value="30" selected>آخر 30 يومًا</option></select><button class="btn primary" id="store-orders-sync">مزامنة الآن</button></div></div>
    <div class="table-wrap"><table><thead><tr><th>الطلب</th><th>العميل</th><th>الهاتف</th><th>الحالة</th><th>الدفع</th><th>الإجمالي</th><th>تاريخ الإنشاء</th></tr></thead><tbody id="store-orders-body"><tr><td colspan="7" class="empty">جارٍ التحميل…</td></tr></tbody></table></div><div class="actions" style="margin-top:12px"><button class="btn hidden" id="store-orders-more">تحميل 50 طلبًا أخرى</button></div>
    <p class="small muted">تُحفظ بيانات الطلب التي يوفرها جسر المتجر في قاعدة Desktop المحلية. التحديث التلقائي كل دقيقة أثناء فتح هذه الصفحة.</p></div>`;
  const loadRows = async () => {
    const days = Number($('#store-orders-days')?.value) || 30;
    const data = await api(`/api/store/orders?days=${days}&limit=50&offset=0`);
    $('#store-orders-body').innerHTML = orderRows(data.items || []);
    bindOrderRows();
    const more = $('#store-orders-more');
    if (more) more.classList.toggle('hidden', !(S.ordersHasMore || data.hasMore));
    const syncState = await api('/api/store/orders/sync-status');
    $('#store-orders-updated').textContent = syncState.last_success_at ? `آخر مزامنة ناجحة: ${fmt(syncState.last_success_at)}${syncState.last_error ? ` — خطأ حديث: ${syncState.last_error}` : ''}` : 'لم تتم المزامنة بعد';
  };
  try {
    if (sync) await syncStoreOrders({ notify: true, paint: false });
    await loadRows();
  } catch (error) {
    $('#store-orders-updated').textContent = `تعذرت المزامنة: ${error.message}`;
    const cached = await api('/api/store/orders?days=30&limit=50&offset=0').catch(() => ({ items: [], hasMore: false }));
    $('#store-orders-body').innerHTML = orderRows(cached.items || []); bindOrderRows();
  }
  $('#store-orders-days').onchange = guard(async () => { S.ordersNextOffset = 0; S.ordersHasMore = false; await syncStoreOrders({ notify: true, paint: false }); await loadRows(); });
  $('#store-orders-sync').onclick = guard(async () => { S.ordersNextOffset = 0; const result = await syncStoreOrders({ notify: true, paint: false }); await loadRows(); if (!result.newOrders?.length) toast('تم تحديث قائمة الطلبات', 'ok'); });
  $('#store-orders-more').onclick = guard(async () => { const offset = S.ordersNextOffset; const result = await syncStoreOrders({ notify: true, paint: true, offset }); if (!result.items?.length) toast('لا توجد طلبات أخرى في هذه الفترة', 'ok'); });
  if (S.ordersPollTimer) clearInterval(S.ordersPollTimer);
  S.ordersPollTimer = setInterval(() => {
    if (S.view === 'orders' && !document.hidden) syncStoreOrders({ notify: true, paint: false, preservePagination: true }).catch((error) => toast(`فشلت مزامنة الطلبات: ${error.message}`, 'error'));
  }, 60000);
}

/* ----------------------------- store catalog ----------------------------- */

function analyticsBar(value, max, tone = '') {
  const width = max > 0 ? Math.max(2, Math.round((Number(value) || 0) / max * 100)) : 0;
  return `<div class="bar-track"><div class="bar-fill ${tone}" style="width:${width}%"></div></div>`;
}

async function renderStoreAnalytics(days = 90) {
  $('#content').innerHTML = '<div class="empty">جارٍ حساب إحصاءات المتجر من Laravel…</div>';
  let data;
  try {
    data = await api(`/api/store/analytics?days=${days}`);
  } catch (error) {
    $('#content').innerHTML = `<div class="note danger">تعذر جلب إحصاءات المتجر: ${esc(error.message)}
      <div class="small" style="margin-top:6px">${esc(storeErrorHint(error))}</div></div>`;
    return;
  }
  const card = (label, value, sub = '') => `<div class="card stat"><div><div class="num">${esc(value)}</div><div class="lbl">${label}</div>${sub ? `<div class="small muted">${esc(sub)}</div>` : ''}</div><div class="ico">📈</div></div>`;
  const growth = data.growthPercent == null ? '—' : `${data.growthPercent > 0 ? '+' : ''}${data.growthPercent}%`;
  const maxMonth = Math.max(1, ...data.months.map((row) => row.revenue));
  const maxDay = Math.max(1, ...data.daily.map((row) => row.revenue));
  const statusLabels = { pending: 'معلّق', processing: 'قيد المعالجة', completed: 'مكتمل', delivered: 'تم التسليم', canceled: 'ملغي', cancelled: 'ملغي', returned: 'مرتجع', failed: 'فشل', unknown: 'غير محدد' };
  $('#content').innerHTML = `
    <div class="toolbar">
      <h3>إحصاءات المتجر (Laravel)</h3>
      <div class="chat-tabs">
        ${[30, 60, 90].map((value) => `<button class="btn sm ${Number(days) === value ? 'primary' : ''}" data-analytics-days="${value}">${value} يومًا</button>`).join('')}
      </div>
      <button class="btn sm" id="analytics-refresh">تحديث من المتجر</button>
    </div>
    <div class="grid cards">
      ${card('طلبات اليوم', data.today.orders, `${money(data.today.revenue)} ${data.currency}`)}
      ${card('آخر 7 أيام', data.last7.orders, `${money(data.last7.revenue)} ${data.currency}`)}
      ${card('آخر 30 يومًا', data.last30.orders, `${money(data.last30.revenue)} ${data.currency}`)}
      ${card('نمو 30 يومًا', growth, `السابق: ${money(data.previous30.revenue)}`)}
      ${card('متوسط الطلب', money(data.averageOrder), data.currency)}
      ${card('إجمالي النافذة', data.window.orders, `${money(data.window.revenue)} ${data.currency}`)}
      ${data.customers ? card('عملاء المتجر', data.customers.total, `${data.customers.registered} مسجّل · ${data.customers.guests} زائر`) : ''}
    </div>
    <div class="two-col" style="margin-top:16px">
      <div class="card">
        <div class="toolbar"><h3>المبيعات شهريًا</h3><span class="small muted">النافذة ${data.windowDays} يومًا</span></div>
        <div class="table-wrap"><table><thead><tr><th>الشهر</th><th>الطلبات</th><th>المبيعات</th><th>المتوسط</th><th></th></tr></thead><tbody>
        ${data.months.map((row) => `<tr><td>${esc(row.month)}</td><td>${row.orders}</td><td>${money(row.revenue)}</td><td>${money(row.avgOrder)}</td><td style="min-width:120px">${analyticsBar(row.revenue, maxMonth)}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">لا مبيعات في النافذة</td></tr>'}
        </tbody></table></div>
        <p class="small muted" style="margin-top:8px">${esc((data.limitations || []).join(' · '))}</p>
      </div>
      <div class="card">
        <div class="toolbar"><h3>حالات الطلبات</h3><span class="small muted">${data.ordersInWindow} طلبًا في النافذة</span></div>
        <div class="table-wrap"><table><thead><tr><th>الحالة</th><th>العدد</th></tr></thead><tbody>
        ${Object.entries(data.statuses).map(([status, count]) => `<tr><td>${esc(statusLabels[status] || status)}</td><td>${count}</td></tr>`).join('') || '<tr><td colspan="2" class="empty">لا طلبات</td></tr>'}
        </tbody></table></div>
        <div class="toolbar" style="margin-top:14px"><h3>أفضل المنتجات</h3></div>
        <div class="table-wrap"><table><thead><tr><th>المنتج</th><th>الكمية</th><th>الإيراد</th></tr></thead><tbody>
        ${data.topProducts.map((row) => `<tr><td>${esc(row.name)}</td><td>${row.quantity}</td><td>${money(row.revenue)}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">لا بيانات منتجات</td></tr>'}
        </tbody></table></div>
      </div>
    </div>
    <div class="two-col" style="margin-top:16px">
      <div class="card">
        <div class="toolbar"><h3>المبيعات اليومية (آخر 30 يومًا)</h3><span class="small muted">أفضل يوم: ${data.bestDay ? `${esc(data.bestDay.day)} — ${money(data.bestDay.revenue)}` : '—'}</span></div>
        <div class="table-wrap"><table><thead><tr><th>اليوم</th><th>الطلبات</th><th>المبيعات</th><th></th></tr></thead><tbody>
        ${data.daily.slice().reverse().map((row) => `<tr><td>${esc(row.day)}</td><td>${row.orders}</td><td>${money(row.revenue)}</td><td style="min-width:110px">${analyticsBar(row.revenue, maxDay, 'ok')}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">لا بيانات</td></tr>'}
        </tbody></table></div>
      </div>
      <div class="card">
        <div class="toolbar"><h3>نواقص المخزون</h3><span class="small muted">حد التنبيه 5 قطع</span></div>
        <div class="table-wrap"><table><thead><tr><th>المنتج</th><th>المخزون</th></tr></thead><tbody>
        ${data.lowStock.map((row) => `<tr><td>${esc(row.name)}</td><td>${row.stock == null ? '—' : esc(String(row.stock))}</td></tr>`).join('') || '<tr><td colspan="2" class="empty">لا نواقص</td></tr>'}
        </tbody></table></div>
        <p class="small muted" style="margin-top:8px">آخر حساب: ${fmt(data.generatedAt)}</p>
      </div>
    </div>`;
  $$('[data-analytics-days]').forEach((button) => { button.onclick = () => renderStoreAnalytics(Number(button.dataset.analyticsDays)); });
  if ($('#analytics-refresh')) $('#analytics-refresh').onclick = async () => {
    await api('/api/store/analytics?refresh=true&days=1').catch(() => null);
    renderStoreAnalytics(Number(days));
  };
}

async function renderStoreCatalog() {
  const tabs = [
    ['products', 'المنتجات'], ['categories', 'التصنيفات'], ['brands', 'العلامات التجارية'],
    ['vendors', 'البائعون'], ['offers', 'العروض']
  ];
  let active = 'categories';
  let query = '';
  const results = {};
  const tabButtons = () => tabs.map(([key, label]) => `<button class="btn sm ${key === active ? 'primary' : ''}" data-catalog-tab="${key}">${label}</button>`).join('');
  $('#content').innerHTML = `<div class="grid cards" id="catalog-stats"><div class="card stat"><div><div class="num">—</div><div class="lbl">التصنيفات</div></div></div><div class="card stat"><div><div class="num">—</div><div class="lbl">العلامات التجارية</div></div></div><div class="card stat"><div><div class="num">—</div><div class="lbl">البائعون</div></div></div><div class="card stat"><div><div class="num">—</div><div class="lbl">العروض</div></div></div></div>
    <div class="card" style="margin-top:16px"><div class="toolbar"><div class="actions" id="catalog-tabs">${tabButtons()}</div><button class="btn" id="catalog-refresh">تحديث البيانات</button></div>
    <form id="catalog-search" class="actions" style="margin:12px 0"><input id="catalog-query" aria-label="بحث في بيانات المتجر" placeholder="ابحث في القسم الحالي…" style="max-width:360px"><button class="btn primary" type="submit">بحث</button><span class="small muted">البيانات تُقرأ مباشرة من جسر المتجر، ولا تُعدّل المنتجات أو الأسعار.</span></form>
    <div id="catalog-results" class="table-wrap"><div class="empty">جارٍ تحميل البيانات…</div></div></div>`;

  const rowsFor = (type, data) => {
    const candidates = type === 'products' ? ['products', 'items'] : type === 'categories' ? ['categories', 'items'] : type === 'brands' ? ['brands', 'items'] : type === 'vendors' ? ['vendors', 'items'] : ['offers', 'items'];
    for (const key of candidates) if (Array.isArray(data?.[key])) return data[key];
    return Array.isArray(data) ? data : [];
  };
  const titleOf = (item) => item.name || item.name_ar || item.title || item.label || item.product_name || `#${item.id ?? '—'}`;
  const detailOf = (item, type) => {
    if (type === 'products') return [item.unit_price_formatted || item.discounted_price_formatted || (item.unit_price != null ? `${money(item.unit_price)} ${item.currency || ''}` : ''), item.current_stock != null || item.stock != null ? `المخزون: ${item.current_stock ?? item.stock}` : '', item.category_name || ''].filter(Boolean).join(' · ');
    if (type === 'offers') return [item.discount || item.discount_percentage ? `خصم ${item.discount ?? item.discount_percentage}%` : '', item.price != null ? money(item.price) : '', item.starts_at || item.ends_at || ''].filter(Boolean).join(' · ');
    return [item.slug || '', item.products_count != null ? `المنتجات: ${item.products_count}` : '', item.description || ''].filter(Boolean).join(' · ');
  };
  const paintStats = () => {
    const definitions = [['categories', 'التصنيفات'], ['brands', 'العلامات التجارية'], ['vendors', 'البائعون'], ['offers', 'العروض']];
    $('#catalog-stats').innerHTML = definitions.map(([key, label]) => `<div class="card stat"><div><div class="num">${results[key] ? rowsFor(key, results[key]).length : '—'}</div><div class="lbl">${label}</div></div></div>`).join('');
  };
  const load = async (force = false) => {
    const target = $('#catalog-results');
    target.innerHTML = '<div class="empty">جارٍ جلب بيانات المتجر…</div>';
    const params = `?q=${encodeURIComponent(query)}&limit=100`;
    try {
      if (active === 'products') {
        if (!query.trim()) { target.innerHTML = '<div class="empty">اكتب اسم المنتج أو جزءًا منه ثم اضغط بحث.</div>'; return; }
        results.products = await api(`/api/store/products/search${params}`);
      } else if (force || !results[active]) {
        const endpoint = { categories: '/api/store/categories', brands: `/api/store/brands${params}`, vendors: `/api/store/vendors${params}`, offers: `/api/store/offers${params}` }[active];
        results[active] = await api(endpoint);
      }
      const rows = rowsFor(active, results[active]);
      target.innerHTML = rows.length ? `<table><thead><tr><th>${active === 'products' ? 'المنتج' : 'الاسم'}</th><th>المعرف</th><th>تفاصيل</th></tr></thead><tbody>${rows.map((item) => `<tr><td><strong>${esc(titleOf(item))}</strong></td><td>${esc(item.id ?? item.product_id ?? '—')}</td><td>${esc(detailOf(item, active) || '—')}</td></tr>`).join('')}</tbody></table>` : '<div class="empty">لا توجد نتائج في هذا القسم.</div>';
      paintStats();
    } catch (error) {
      target.innerHTML = `<div class="note danger">تعذر جلب بيانات هذا القسم: ${esc(error.message)}</div>`;
    }
  };
  $('#catalog-tabs').onclick = (event) => {
    const button = event.target.closest('[data-catalog-tab]');
    if (!button) return;
    active = button.dataset.catalogTab;
    $('#catalog-tabs').innerHTML = tabButtons();
    $('#catalog-query').value = '';
    query = '';
    load();
  };
  $('#catalog-search').onsubmit = (event) => { event.preventDefault(); query = $('#catalog-query').value.trim(); load(true); };
  $('#catalog-refresh').onclick = () => { delete results[active]; load(true); };
  await Promise.all(['categories', 'brands', 'vendors', 'offers'].map(async (key) => {
    try {
      const endpoint = { categories: '/api/store/categories', brands: '/api/store/brands?limit=100', vendors: '/api/store/vendors?limit=100', offers: '/api/store/offers?limit=100' }[key];
      results[key] = await api(endpoint);
    } catch { /* A section can still be used independently if another is unavailable. */ }
  }));
  paintStats();
  await load();
}

/* ----------------------------- dashboard ----------------------------- */

async function renderDashboard() {
  const [stats, conversations, storeData] = await Promise.all([
    api('/api/stats'),
    api('/api/conversations?limit=6'),
    loadStoreOverview()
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
    </div>
    ${storeOverviewHtml(storeData)}`;
}

// بيانات المتجر الحقيقية (Laravel) للوحة: مبيعات وطلبات وعملاء.
async function loadStoreOverview() {
  try {
    const [sales, customers] = await Promise.all([
      api('/api/store/sales/summary?days=30'),
      api('/api/store/customers/summary')
    ]);
    return { ok: true, sales, customers };
  } catch (error) {
    return { ok: false, error: error.message, code: error.code };
  }
}

function storeOverviewHtml(data) {
  const actions = `<div class="actions"><button class="btn sm" onclick="navigate('customers')">عملاء المتجر</button><button class="btn sm" onclick="navigate('orders')">طلبات المتجر</button><button class="btn sm" onclick="checkBridge()">فحص الجسر</button></div>`;
  if (!data || !data.ok) {
    return `<div class="card" style="margin-top:16px"><div class="toolbar"><h3>المتجر (Laravel)</h3></div>
      <div class="note danger">تعذر جلب بيانات المتجر الحقيقية: ${esc(data?.error || 'خطأ غير معروف')}
      <div class="small" style="margin-top:6px">${esc(storeErrorHint({ code: data?.code, message: data?.error }))}</div></div>
      ${actions}</div>`;
  }
  const totals = data.sales?.totals || {};
  const daily = Array.isArray(data.sales?.daily) ? data.sales.daily : [];
  const today = daily[daily.length - 1] || {};
  const customers = data.customers || {};
  const rows = [
    ['طلبات 30 يومًا', String(totals.orders ?? 0)],
    ['مبيعات 30 يومًا', money(totals.revenue ?? 0)],
    ['طلبات اليوم', String(today.orders ?? 0)],
    ['مبيعات اليوم', money(today.revenue ?? 0)],
    ['عملاء المتجر', String(customers.storeTotal ?? customers.customers ?? 0)],
    ['مسجّل / زائر', `${customers.registered ?? 0} / ${customers.guests ?? 0}`]
  ];
  return `<div class="card" style="margin-top:16px">
    <div class="toolbar"><h3>المتجر (بيانات Laravel الحقيقية)</h3><span class="small muted">العملة ${esc(data.sales?.currency || 'YER')} · تحديث ${fmt(customers.fetchedAt)}</span></div>
    <div class="kv">${rows.map(([key, value]) => `<dt>${key}</dt><dd>${esc(value)}</dd>`).join('')}</div>
    ${actions}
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

function setSimulatorBusy(busy) {
  S.simulatorBusy = busy;
  $$('#customer-chat-form button, #new-sim, #reset-sim').forEach((button) => {
    button.disabled = busy;
    if (button.type === 'submit' || button.getAttribute?.('type') === 'submit') button.textContent = busy ? 'جارٍ الإرسال…' : 'إرسال';
  });
}

async function renderConversations(mode = S.chatMode || 'customer') {
  const generation = ++S.customerRenderGeneration;
  S.chatMode = mode;
  const tabs = `<div class="chat-tabs">
    <button class="btn ${mode === 'customer' ? 'primary' : ''}" data-chat-mode="customer">محادثة العميل</button>
    <button class="btn ${mode === 'inbox' ? 'primary' : ''}" data-chat-mode="inbox">صندوق الموظف</button>
  </div>`;
  if (mode === 'inbox') {
    const data = await api('/api/conversations?limit=80');
    if (generation !== S.customerRenderGeneration || S.view !== 'conversations') return;
    S.conversations = data.items;
    $('#content').innerHTML = `${tabs}<div class="chat-layout">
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
    $$('[data-chat-mode]').forEach((button) => { button.onclick = () => renderConversations(button.dataset.chatMode); });
    $('#new-conv').onclick = newConversationModal;
    $$('.conv-item').forEach((item) => { item.onclick = () => openConversation(Number(item.dataset.id)); });
    if (S.activeConversation) openConversation(S.activeConversation).catch(() => {});
    return;
  }

  const sessions = await api('/api/customer-chat/sessions?limit=20').catch(() => ({ items: [] }));
  let conversation = null;
  if (S.simulatorId) {
    conversation = await api(`/api/customer-chat/sessions/${S.simulatorId}`).catch(() => null);
  }
  if (generation !== S.customerRenderGeneration || S.view !== 'conversations') return;
  if (!conversation) {
    conversation = await api('/api/customer-chat/sessions', { method: 'POST', body: { name: 'عميل محاكي' } });
    if (generation !== S.customerRenderGeneration || S.view !== 'conversations') return;
    S.simulatorId = conversation.id;
    localStorage.setItem('alalamia_sim_conversation', String(conversation.id));
  }
  const allSessions = [conversation, ...(sessions.items || []).filter((item) => item.id !== conversation.id)];
  const messageHtml = (m) => {
    const role = m.role === 'user' ? 'user' : m.role === 'assistant' ? 'assistant' : 'system';
    const products = Array.isArray(m.meta?.products) ? m.meta.products : [];
    const productHtml = products.length
      ? `<div class="chat-products">${products.slice(0, 5).map((p) => `<div class="chat-product"><strong>${esc(p.name || `#${p.id}`)}</strong><span>${esc(p.discounted_price_formatted || p.unit_price_formatted || p.price || 'السعر غير متاح')}</span></div>`).join('')}</div>`
      : '';
    return `<div class="msg ${role}">${esc(m.content ?? m.text)}${productHtml}<div class="meta">${role === 'assistant' ? 'مساعد المتجر' : role === 'user' ? 'العميل' : 'نظام'} · ${fmt(m.createdAt)}</div></div>`;
  };
  $('#content').innerHTML = `${tabs}<div class="chat-layout customer-layout">
    <div class="card conv-list">
      <div class="toolbar" style="padding:12px 12px 0"><strong>جلسات المحاكاة</strong><button class="btn sm primary" id="new-sim">جلسة جديدة</button></div>
      ${allSessions.map((item) => `<div class="conv-item ${item.id === conversation.id ? 'active' : ''}" data-sim-id="${item.id}">
        <div class="row"><span class="name">${esc(item.customer?.name || 'عميل محاكي')}</span><span class="badge ${item.status === 'open' ? 'open' : 'closed'}">${item.status === 'open' ? 'مفتوحة' : 'مغلقة'}</span></div>
        <div class="preview">${esc(item.messages?.slice(-1)[0]?.content || 'ابدأ المحادثة')}</div>
        <div class="row small muted"><span>${item.messages?.length || 0} رسالة</span><span>${fmt(item.lastMessageAt)}</span></div>
      </div>`).join('')}
    </div>
    <div class="card chat-panel">
      <div class="chat-head"><div><strong>محادثة العميل (محاكي)</strong><div class="small muted">اكتب كما يكتب العميل. المساعد يرد من بيانات المتجر الفعلية ويسأل عند نقص المعلومة.</div></div>
        <div class="actions">${isAdmin() ? `<label class="diagnostics-toggle"><input type="checkbox" id="customer-diagnostics-toggle" ${S.simulatorDiagnostics ? 'checked' : ''} aria-controls="customer-diagnostics"> التشخيص الإداري</label>` : ''}<button class="btn sm" id="reset-sim" ${S.simulatorBusy ? 'disabled' : ''}>مسح المحادثة</button></div></div>
      <div class="chat-body" id="customer-chat-body" role="log" aria-label="سجل محادثة العميل">${(conversation.messages || []).map(messageHtml).join('') || '<div class="empty">اكتب أول رسالة للعميل…</div>'}</div>
      <form class="chat-input" id="customer-chat-form"><input id="customer-chat-text" aria-label="رسالة العميل" value="${esc(S.simulatorDrafts[conversation.id] || '')}" placeholder="مثال: هل عندكم هواتف سامسونج؟" autocomplete="off"><button class="btn primary" type="submit" ${S.simulatorBusy ? 'disabled' : ''}>${S.simulatorBusy ? 'جارٍ الإرسال…' : 'إرسال'}</button></form>
      ${isAdmin() ? `<section id="customer-diagnostics" class="customer-diagnostics ${S.simulatorDiagnostics ? '' : 'hidden'}" aria-label="التشخيص الإداري للمحاكي"><h3>تشخيص إداري — لا يظهر للعميل</h3><div id="customer-diagnostics-items"></div></section>` : ''}
    </div>
  </div>`;
  $$('[data-chat-mode]').forEach((button) => { button.onclick = () => renderConversations(button.dataset.chatMode); });
  $$('[data-sim-id]').forEach((item) => {
    item.onclick = () => { S.simulatorId = Number(item.dataset.simId); localStorage.setItem('alalamia_sim_conversation', String(S.simulatorId)); renderConversations('customer'); };
  });
  $('#new-sim').disabled = S.simulatorBusy;
  $('#new-sim').onclick = guard(async () => {
    if (S.simulatorBusy) return;
    const token = S.token;
    setSimulatorBusy(true);
    try {
      const created = await api('/api/customer-chat/sessions', { method: 'POST', body: { name: 'عميل محاكي' } });
      if (S.token !== token) return;
      S.simulatorId = created.id;
      localStorage.setItem('alalamia_sim_conversation', String(created.id));
    } finally { setSimulatorBusy(false); }
    if (S.view === 'conversations') await renderConversations('customer');
  });
  $('#reset-sim').onclick = guard(async () => {
    if (S.simulatorBusy) return;
    if (!confirm('مسح رسائل هذه الجلسة والبدء من جديد؟')) return;
    setSimulatorBusy(true);
    try { await api(`/api/customer-chat/sessions/${conversation.id}/reset`, { method: 'POST' }); }
    finally { setSimulatorBusy(false); }
    if (S.view === 'conversations') await renderConversations('customer');
  });
  const diagnosticsToggle = $('#customer-diagnostics-toggle');
  if (diagnosticsToggle) diagnosticsToggle.onchange = () => {
    S.simulatorDiagnostics = diagnosticsToggle.checked;
    $('#customer-diagnostics').classList.toggle('hidden', !S.simulatorDiagnostics);
    if (S.simulatorDiagnostics) loadCustomerDiagnostics(conversation.id);
    else $('#customer-diagnostics-items').textContent = '';
  };
  if (isAdmin() && S.simulatorDiagnostics) loadCustomerDiagnostics(conversation.id);
  const body = $('#customer-chat-body');
  body.scrollTop = body.scrollHeight;
  $('#customer-chat-text').oninput = (event) => { S.simulatorDrafts[conversation.id] = event.target.value; };
  $('#customer-chat-form').onsubmit = async (event) => {
    event.preventDefault();
    if (S.simulatorBusy) return;
    const input = $('#customer-chat-text');
    const draft = input.value;
    const text = input.value.trim();
    if (!text) return;
    S.simulatorDrafts[conversation.id] = draft;
    const token = S.token;
    setSimulatorBusy(true);
    const sendButton = event.target.querySelector('button[type="submit"]');
    sendButton.disabled = true;
    sendButton.textContent = 'جارٍ الإرسال…';
    const pending = document.createElement('div');
    pending.className = 'msg user';
    pending.innerHTML = `${esc(text)}<div class="meta">العميل · جارٍ الإرسال</div>`;
    body.appendChild(pending);
    const typing = document.createElement('div');
    typing.className = 'msg assistant typing';
    typing.innerHTML = '<span></span><span></span><span></span><div class="meta">المساعد يكتب…</div>';
    body.appendChild(typing);
    body.scrollTop = body.scrollHeight;
    try {
      await api(`/api/customer-chat/sessions/${conversation.id}/messages`, { method: 'POST', body: { text } });
      if (S.token !== token) return;
      if (S.simulatorDrafts[conversation.id] === draft) {
        S.simulatorDrafts[conversation.id] = '';
        if (S.simulatorId === conversation.id && $('#customer-chat-text')) $('#customer-chat-text').value = '';
      }
      pending.innerHTML = `${esc(text)}<div class="meta">العميل · أُرسلت</div>`;
    } catch (error) {
      pending.remove();
      typing.remove();
      toast(error.message, 'error');
      return;
    } finally {
      setSimulatorBusy(false);
      sendButton.disabled = false;
      sendButton.textContent = 'إرسال';
    }
    if (S.view === 'conversations' && S.chatMode === 'customer') {
      try { await renderConversations('customer'); }
      catch (error) { typing.remove(); toast(`أُرسلت الرسالة؛ تعذر تحديث السجل: ${error.message}`, 'error'); }
    }
  };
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
  const source = S.customerSource || 'store';
  $('#content').innerHTML = `<div class="card">
    <div class="toolbar">
      <h3>العملاء</h3>
      <div class="chat-tabs">
        <button class="btn ${source === 'store' ? 'primary' : ''}" data-cust-src="store">عملاء المتجر (Laravel)</button>
        <button class="btn ${source === 'local' ? 'primary' : ''}" data-cust-src="local">العملاء المحليون</button>
      </div>
    </div>
    <div id="cust-panel"><div class="empty">جارٍ التحميل…</div></div>
  </div>`;
  $$('[data-cust-src]').forEach((btn) => { btn.onclick = () => { S.customerSource = btn.dataset.custSrc; renderCustomers(); }; });
  if (source === 'store') await renderStoreCustomers();
  else await renderLocalCustomers();
}

async function renderLocalCustomers() {
  const data = await api('/api/customers?limit=200');
  $('#cust-panel').innerHTML = `<p class="small muted">هؤلاء عملاء وردت محادثاتهم على هذا الجهاز فقط. للمبيعات الفعلية استخدم تبويب عملاء المتجر.</p>
    <div class="toolbar"><input id="cust-search" placeholder="بحث بالاسم أو الرقم" style="max-width:260px"></div>
    <div class="table-wrap"><table><thead><tr><th>الاسم</th><th>الرقم</th><th>القناة</th><th>محادثات</th><th>آخر نشاط</th><th></th></tr></thead><tbody id="cust-body">
    ${data.items.map(customerRow).join('') || '<tr><td colspan="6" class="empty">لا يوجد عملاء</td></tr>'}
    </tbody></table></div>`;
  $('#cust-search').oninput = debounce(async (event) => {
    const res = await api(`/api/customers?q=${encodeURIComponent(event.target.value)}`);
    $('#cust-body').innerHTML = res.items.map(customerRow).join('') || '<tr><td colspan="6" class="empty">لا نتائج</td></tr>';
    bindCustomerButtons();
  }, 300);
  bindCustomerButtons();
}

// 404 يعني أن الخادم المحلي لم يُحدَّث/لم يُعد تشغيله بعد، لا أن الجسر خطأ.
function storeErrorHint(error) {
  if (error?.code === 'NOT_FOUND' || /المسار غير موجود/.test(error?.message || '')) {
    return 'الخادم المحلي يعمل بنسخة قديمة لا تعرف هذا المسار. أغلق التطبيق بالكامل ثم أعد تشغيله بعد تحديث الكود (أو أعد بناء المثبّت).';
  }
  if (error?.code === 'BRIDGE_CONFIG') {
    return 'مفتاح الجسر غير مضبوط. افتح «الاتصال والجسر» وأدخل معرّف المفتاح والسر.';
  }
  return 'تأكد من ضبط مفتاح الجسر في «الاتصال والجسر»، ومن أن المتجر يسمح بـ crm.audience.query.';
}

async function renderStoreCustomers(page = 1, search = '') {
  const panel = $('#cust-panel');
  panel.innerHTML = '<div class="empty">جارٍ جلب عملاء المتجر من Laravel…</div>';
  let data;
  try {
    data = await api(`/api/store/customers?page=${page}&pageSize=50&q=${encodeURIComponent(search)}`);
  } catch (error) {
    panel.innerHTML = `<div class="note danger">تعذر جلب عملاء المتجر: ${esc(error.message)}
      <div class="small" style="margin-top:6px">${esc(storeErrorHint(error))}</div>
      <button class="btn sm" id="cust-retry" style="margin-top:8px">إعادة المحاولة</button></div>`;
    const retry = $('#cust-retry');
    if (retry) retry.onclick = () => renderStoreCustomers(page, search);
    return;
  }
  const summary = data.summary || {};
  const pages = Math.max(1, Math.ceil(data.total / (data.pageSize || 50)));
  panel.innerHTML = `
    <div class="grid cards" style="margin-bottom:12px">
      <div class="card stat"><div><div class="num">${esc(String(summary.storeTotal ?? data.total))}</div><div class="lbl">عملاء المتجر</div></div><div class="ico">👥</div></div>
      <div class="card stat"><div><div class="num">${esc(String(summary.registered ?? 0))}</div><div class="lbl">مسجّل</div></div><div class="ico">✅</div></div>
      <div class="card stat"><div><div class="num">${esc(String(summary.guests ?? 0))}</div><div class="lbl">زائر</div></div><div class="ico">🕶️</div></div>
      <div class="card stat"><div><div class="num">${esc(String(summary.orders ?? 0))}</div><div class="lbl">إجمالي الطلبات</div></div><div class="ico">🧾</div></div>
      <div class="card stat"><div><div class="num">${money(summary.revenue ?? 0)}</div><div class="lbl">إجمالي الشراء</div></div><div class="ico">💰</div></div>
    </div>
    <div class="toolbar">
      <input id="store-cust-search" placeholder="بحث بالاسم أو رقم الهاتف" value="${esc(search)}" style="max-width:280px">
      <span class="small muted">${data.total} نتيجة · صفحة ${data.page} من ${pages} · تحديث ${fmt(data.fetchedAt)}</span>
      <button class="btn sm" id="store-cust-refresh">تحديث من المتجر</button>
    </div>
    <div class="table-wrap"><table><thead><tr><th>الاسم</th><th>الهاتف</th><th>النوع</th><th>الطلبات</th><th>إجمالي الشراء</th><th>متوسط الطلب</th><th>آخر طلب</th><th>المنتجات</th></tr></thead><tbody>
    ${data.items.map(storeCustomerRow).join('') || '<tr><td colspan="8" class="empty">لا نتائج</td></tr>'}
    </tbody></table></div>
    <div class="actions" style="margin-top:12px">
      <button class="btn sm" id="store-cust-prev" ${data.page <= 1 ? 'disabled' : ''}>السابق</button>
      <button class="btn sm" id="store-cust-next" ${data.page >= pages ? 'disabled' : ''}>التالي</button>
    </div>`;
  const searchInput = $('#store-cust-search');
  if (searchInput) searchInput.oninput = debounce((event) => renderStoreCustomers(1, event.target.value), 400);
  if ($('#store-cust-prev')) $('#store-cust-prev').onclick = () => renderStoreCustomers(data.page - 1, search);
  if ($('#store-cust-next')) $('#store-cust-next').onclick = () => renderStoreCustomers(data.page + 1, search);
  if ($('#store-cust-refresh')) $('#store-cust-refresh').onclick = async () => {
    await api('/api/store/customers?refresh=true&pageSize=1').catch(() => null);
    renderStoreCustomers(page, search);
  };
}

function storeCustomerRow(c) {
  const badge = c.isGuest ? '<span class="badge">زائر</span>' : '<span class="badge ok">مسجّل</span>';
  return `<tr>
    <td>${esc(c.name || '—')}</td>
    <td dir="ltr">${esc(c.phone || '—')}</td>
    <td>${badge}</td>
    <td>${c.orders}</td>
    <td>${money(c.totalSpent)}</td>
    <td>${money(c.avgOrder)}</td>
    <td>${fmt(c.lastOrderAt)}</td>
    <td class="small muted">${esc((c.products || []).join('، ') || '—')}</td>
  </tr>`;
}

function customerRow(c) {
  return `<tr><td>${esc(c.name || '—')}</td><td>${esc(c.phone)}</td><td>${esc(c.channelName || 'محلي')}</td><td>${c.conversationsCount}</td><td>${fmt(c.lastActivity)}</td><td><button class="btn sm" data-customer-360="${c.id}">ملف العميل</button> <button class="btn sm" data-customer="${c.id}">تعديل</button></td></tr>`;
}
function customer360Html(d) {
  const c = d.customer || {};
  const m = d.memory || {};
  const convs = (d.conversations || []).map((cv) => `<div style="margin-bottom:10px"><strong>${esc(cv.subject || 'محادثة')} · ${esc(cv.status || '')}</strong> <span class="small muted">${fmt(cv.lastMessageAt || cv.createdAt)}</span>${(cv.messages || []).slice(-3).map((msg) => `<div class="small">${esc(msg.role === 'user' ? 'العميل' : msg.role === 'assistant' ? 'المساعد' : 'النظام')}: ${esc(String(msg.content || '').slice(0, 300))}</div>`).join('')}</div>`).join('') || '<div class="empty">لا محادثات</div>';
  const orders = (d.storeOrders || []).slice(0, 10).map((o) => `<tr><td>${esc(o.id)}</td><td>${esc(o.status || '—')}</td><td>${money(o.total ?? o.grand_total)}</td><td>${fmt(o.createdAt || o.created_at)}</td></tr>`).join('');
  const drafts = (d.orderDrafts || []).slice(0, 10).map((o) => `<tr><td>${esc(o.id)}</td><td>${esc(o.status || '—')}</td><td>${money(o.total)}</td><td>${esc(o.paymentMethod || '—')}</td><td>${fmt(o.updatedAt || o.createdAt)}</td></tr>`).join('');
  const si = d.storeInsights;
  return `<div class="form-grid">
    <div><strong>الاسم:</strong> ${esc(c.name || '—')}<br><strong>الهاتف:</strong> <span dir="ltr">${esc(c.phone || '—')}</span><br><strong>القناة:</strong> ${esc(c.channelName || c.channelId || 'محلي')}<br><strong>آخر تفاعل:</strong> ${fmt(d.lastInteractionAt)}${c.notes ? `<br><strong>ملاحظات:</strong> ${esc(c.notes)}` : ''}</div>
    <div><strong>الذاكرة:</strong><br>اللغة: ${esc(m.language || '—')} · طريقة الدفع المفضلة: ${esc(m.preferredPaymentMethod || '—')}<br>مشتريات سابقة: ${esc(m.purchaseHistory?.ordersCount ?? 0)} طلب · إجمالي ${money(m.purchaseHistory?.totalSpent)}<br>منتجات سأل عنها: ${esc((m.askedAboutProductIds || []).join('، ') || '—')}<br>سلال متروكة: ${esc(m.abandonedCartCount ?? 0)}${m.lastCartAt ? ` · آخرها ${fmt(m.lastCartAt)}` : ''}<br>استفسارات حديثة: ${esc((m.recentQueries || []).slice(0, 5).join('؛ ') || '—')}</div>
  </div>
  ${si ? `<p class="small"><strong>رؤى المتجر:</strong> ${esc(si.ordersCount ?? 0)} طلب · إجمالي الإنفاق ${money(si.totalSpent)} · متوسط الطلب ${money(si.avgOrderValue)} · سلال متروكة ${esc(si.abandonedCartCount ?? 0)}${si.lastOrderAt ? ` · آخر طلب ${fmt(si.lastOrderAt)}` : ''}</p>` : '<p class="small muted">لا رؤى متجر لهذا العميل بعد.</p>'}
  <h4 style="margin-top:12px">المحادثات</h4>${convs}
  <h4 style="margin-top:12px">طلبات المتجر</h4><div class="table-wrap"><table><thead><tr><th>المعرّف</th><th>الحالة</th><th>الإجمالي</th><th>التاريخ</th></tr></thead><tbody>${orders || '<tr><td colspan="4" class="empty">لا طلبات متجر</td></tr>'}</tbody></table></div>
  <h4 style="margin-top:12px">مسودات الطلبات</h4><div class="table-wrap"><table><thead><tr><th>المعرّف</th><th>الحالة</th><th>الإجمالي</th><th>الدفع</th><th>التحديث</th></tr></thead><tbody>${drafts || '<tr><td colspan="5" class="empty">لا مسودات</td></tr>'}</tbody></table></div>
  <p class="small muted" style="margin-top:10px">عرض للقراءة فقط — لا يُغيّر أي حالة.</p>`;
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
  $$('[data-customer-360]').forEach((btn) => {
    btn.onclick = guard(async () => {
      const d = await api(`/api/customers/${btn.dataset.customer360}/360`);
      modal(`ملف العميل — ${d.customer?.name || ''}`, customer360Html(d), async () => {}, { wide: true });
      const saveBtn = $('#modal-form .btn.primary');
      if (saveBtn) saveBtn.textContent = 'إغلاق';
    });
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

function devicePresenceLabel(device) {
  if (device.presence === 'online') return 'متصل';
  if (device.presence === 'offline') return 'غير متصل';
  if (device.presence === 'never_seen') return 'لم يتصل بعد';
  return 'حالة غير معروفة';
}

async function renderAndroidDevices() {
  const data = await api('/api/android/devices');
  $('#content').innerHTML = `<div class="card"><div class="toolbar"><div><h3>أجهزة Android</h3><p class="muted small">الأجهزة على الشبكة المحلية تُسجَّل وتُعتمد تلقائيًا بمفتاح جهاز خاص (Zero-Touch). الأجهزة القادمة من شبكة غير موثوقة تبقى بانتظار الاعتماد ويُعرض لها كود اقتران. الإبطال يمنع إعادة التسجيل.</p></div><button class="btn" id="refresh-android-devices">تحديث</button></div>
    <div class="table-wrap"><table><thead><tr><th>الجهاز</th><th>المعرّف</th><th>الإصدار</th><th>الحالة</th><th>Accessibility</th><th>بصمة المفتاح</th><th>نطاق المزامنة</th><th>آخر IP</th><th>آخر اتصال</th><th></th></tr></thead><tbody>
    ${data.items.map((device) => `<tr><td><strong dir="ltr">الجهاز #${esc(device.id)}</strong><br>${esc(device.deviceName)}</td><td dir="ltr" class="small">${esc(device.deviceUuid)}</td><td dir="ltr">${esc(device.appVersion || '—')}</td><td><span class="badge ${device.status === 'active' ? 'active' : 'inactive'}">${deviceStatusLabel(device)}</span><div class="small muted">${devicePresenceLabel(device)} • FCM: ${device.pushTokenRegistered ? 'مسجّل' : 'غير مسجّل'}</div></td><td><span class="badge ${device.whatsappAccessibilityEnabled ? 'active' : 'inactive'}">${device.whatsappAccessibilityEnabled ? 'مفعلة' : 'غير مفعلة'}</span><div class="small muted">${device.whatsappAccessibilityEnabled ? esc(device.whatsappAccessibilityPackage || 'com.whatsapp.w4b') : 'لم تُرسل حالة'}</div></td><td dir="ltr" class="small">${device.keyFingerprint ? `${esc(device.keyFingerprint.slice(0, 16))}…` : '—'}</td><td><span class="badge ${device.syncScope === 'all' ? 'pending' : 'inactive'}">${device.syncScope === 'all' ? 'كل البيانات' : 'جهات الهاتف'}</span></td><td dir="ltr" class="small">${esc(device.lastIp || '—')}</td><td>${fmt(device.lastSeenAt)}</td><td class="actions">
      ${device.approvalStatus === 'pending' ? `<button class="btn sm primary" data-approve-device="${device.id}">اعتماد</button>` : ''}
      ${device.approvalStatus === 'approved' && !device.paired && !device.keyFingerprint ? `<button class="btn sm primary" data-pair-device="${device.id}">كود اقتران</button>` : ''}
      ${device.status === 'active' ? `<button class="btn sm" data-disable-device="${device.id}">تعطيل</button>` : device.status === 'disabled' ? `<button class="btn sm" data-enable-device="${device.id}">تفعيل</button>` : ''}
      ${device.status !== 'revoked' ? `<button class="btn sm" data-sync-scope="${device.id}" data-current-scope="${device.syncScope || 'own'}">${device.syncScope === 'all' ? 'تقييد للمالك' : 'السماح بكل البيانات'}</button>` : ''}
      ${device.status !== 'revoked' ? `<button class="btn sm danger" data-revoke-device="${device.id}">إبطال</button>` : ''}
    </td></tr>`).join('') || '<tr><td colspan="10" class="empty">لا توجد أجهزة مسجلة</td></tr>'}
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
  <div class="toolbar"><input id="android-data-search" placeholder="بحث في البيانات" style="max-width:280px"><button class="btn sm" id="android-data-refresh">تحديث</button><button class="btn sm" id="android-data-dedupe">حذف المكرر</button></div><div id="android-data-dedupe-result"></div><div id="android-data-table" class="table-wrap"><div class="empty">جارٍ التحميل…</div></div></div>`;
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
  if ($('#android-data-dedupe')) $('#android-data-dedupe').onclick = guard(async () => {
    const preview = await api('/api/android/data/dedupe', { method: 'POST', body: { kind: 'all', scope: 'all', dryRun: true } });
    const box = $('#android-data-dedupe-result');
    const rows = Object.entries(preview.kinds).map(([name, info]) => `<li>${esc(name)}: ${info.removed} مكررًا من ${info.scanned}</li>`).join('');
    box.innerHTML = `<div class="note">سيُحذف ${preview.removedTotal} سجلًا مكررًا (مع إبقاء الأحدث):<ul class="small">${rows}</ul>
      <div class="actions"><button class="btn sm danger" id="android-data-dedupe-confirm">تأكيد الحذف</button><button class="btn sm" id="android-data-dedupe-cancel">إلغاء</button></div></div>`;
    $('#android-data-dedupe-cancel').onclick = () => { box.innerHTML = ''; };
    $('#android-data-dedupe-confirm').onclick = guard(async () => {
      const result = await api('/api/android/data/dedupe', { method: 'POST', body: { kind: 'all', scope: 'all' } });
      toast(`تم حذف ${result.removedTotal} سجلًا مكررًا`, 'ok');
      renderAndroidData(kind);
    });
  });
  await load();
}

/* ----------------------------- channels & whatsapp ----------------------------- */

async function renderChannels() {
  const data = await api('/api/channels');
  $('#content').innerHTML = `<div class="card"><div class="toolbar"><h3>القنوات</h3><button class="btn primary" id="add-channel">إضافة قناة</button></div>
    <div class="table-wrap"><table><thead><tr><th>الاسم</th><th>النوع</th><th>الحالة</th><th>الحسابات</th><th></th></tr></thead><tbody>
    ${data.items.map((c) => `<tr><td>${esc(c.name)}</td><td>${esc(c.typeLabel)}</td><td><span class="badge ${esc(c.status)}">${channelStatus(c.status)}</span>${(c.config?.metaWarnings || []).length ? `<span class="badge error" title="${esc(c.config.metaWarnings.join(' | '))}">بيانات Meta ناقصة</span>` : ''}</td><td>${c.accounts.length}</td>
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
  renderWhatsappTemplates(data.items.filter((c) => c.type === 'whatsapp_cloud'));
}

// قوالب واتساب المعتمدة من ميتا: قراءة من WABA وإرسال قالب فقط (لا نص حر).
function renderWhatsappTemplates(cloudChannels) {
  if (!cloudChannels.length) return;
  const holder = document.createElement('div');
  holder.className = 'card';
  holder.style.marginTop = '14px';
  holder.innerHTML = `<div class="toolbar"><h3>قوالب واتساب التسويقية</h3>
    <select id="tpl-channel">${cloudChannels.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select>
    <button class="btn" id="tpl-load">جلب القوالب من ميتا</button></div>
    <div class="note">تُنشأ القوالب وتُعتمد في Meta for Developers ← WhatsApp ← Message templates. التطبيق يقرأها ويرسلها فقط، ولا يرسل نصًا حرًا في الحملات.</div>
    <div id="tpl-list" class="table-wrap"></div>
    <div class="form-grid" style="margin-top:12px">
      <label class="field">قالب معتمد<select id="tpl-send-name"></select></label>
      <label class="field">رقم المستلم<input id="tpl-send-phone" dir="ltr" placeholder="9677xxxxxxxx"></label>
      <label class="field">المعاملات (سطر لكل متغيّر)<textarea id="tpl-send-vars" rows="3" placeholder="اسم العميل&#10;رقم الطلب"></textarea></label>
    </div>
    <button class="btn primary" id="tpl-send" style="margin-top:8px">إرسال تجريبي</button>`;
  $('#content').appendChild(holder);

  let loaded = [];
  const load = async () => {
    const channelId = $('#tpl-channel').value;
    $('#tpl-list').innerHTML = '<div class="note">جارٍ الجلب…</div>';
    try {
      const data = await api(`/api/channels/${channelId}/templates`);
      loaded = data.items || [];
      const approved = loaded.filter((item) => item.approved);
      $('#tpl-list').innerHTML = `<table><thead><tr><th>الاسم</th><th>الحالة</th><th>اللغة</th><th>التصنيف</th><th>الجودة</th></tr></thead><tbody>
        ${loaded.map((item) => `<tr><td dir="ltr">${esc(item.name)}</td><td><span class="badge ${item.approved ? 'active' : 'inactive'}">${esc(item.status)}</span></td><td dir="ltr">${esc(item.language)}</td><td>${esc(item.category || '—')}</td><td>${esc(item.quality || '—')}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">لا قوالب في هذا الحساب</td></tr>'}
        </tbody></table>`;
      $('#tpl-send-name').innerHTML = approved.map((item) => `<option value="${esc(item.name)}|${esc(item.language)}">${esc(item.name)} (${esc(item.language)})</option>`).join('') || '<option value="">لا قوالب معتمدة</option>';
      if (!approved.length) toast('لا يوجد قالب معتمد؛ اعتمد قالبًا في ميتا أولًا', 'error');
    } catch (error) {
      loaded = [];
      $('#tpl-list').innerHTML = `<div class="note">⚠ ${esc(error.message)}</div>`;
    }
  };

  $('#tpl-load').onclick = load;
  $('#tpl-channel').onchange = load;
  $('#tpl-send').onclick = async () => {
    const selected = $('#tpl-send-name').value;
    const phone = $('#tpl-send-phone').value.trim();
    if (!selected) return toast('اختر قالبًا معتمدًا', 'error');
    if (!phone) return toast('رقم المستلم مطلوب', 'error');
    const [name, language] = selected.split('|');
    const vars = $('#tpl-send-vars').value.split('\n').map((line) => line.trim()).filter(Boolean);
    const components = vars.length
      ? [{ type: 'body', parameters: vars.map((value) => ({ type: 'text', text: value })) }]
      : [];
    const btn = $('#tpl-send');
    btn.disabled = true;
    try {
      const result = await api(`/api/channels/${$('#tpl-channel').value}/templates/send`, { method: 'POST', body: { phone, name, language, components } });
      toast(result.messageId ? `تم الإرسال — ${result.messageId}` : 'تم الإرسال', 'ok');
    } catch (error) { toast(error.message, 'error'); }
    btn.disabled = false;
  };
  load();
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
        ${Object.entries({ manual: 'يدوي / اختبار', whatsapp_cloud: 'WhatsApp Business Platform', whatsapp_web: 'WhatsApp Web (يتطلب موافقة)', sms: 'SMS' }).map(([k, v]) => `<option value="${k}" ${channel?.type === k ? 'selected' : ''}>${v}</option>`).join('')}
      </select></label>
      <label class="field">الحالة<select name="status">${Object.entries({ active: 'نشط', inactive: 'متوقف', pending_approval: 'بانتظار الموافقة' }).map(([k, v]) => `<option value="${k}" ${channel?.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
    </div>
    <h4 style="margin-top:16px">بيانات الربط مع Meta (WhatsApp Business Platform)</h4>
    <div class="note">خذ WABA ID وPhone Number ID وAccess Token من Meta for Developers ← WhatsApp ← Configuration، واضبط Webhook على <b dir="ltr">https://نطاقك/webhooks/whatsapp</b> بنفس Verify Token. App Secret من App settings ← Basic. تُحفظ الأسرار مشفّرة ولا تُعرض بعد الحفظ.</div>
    ${(cfg.metaWarnings || []).map((w) => `<div class="note">⚠ ${esc(w)}</div>`).join('')}
    <div class="form-grid">
      <label class="field">WABA ID<input name="whatsappBusinessAccountId" dir="ltr" value="${esc(cfg.whatsappBusinessAccountId || '')}" placeholder="102290129340398"></label>
      <label class="field">Phone Number ID<input name="phoneNumberId" dir="ltr" value="${esc(cfg.phoneNumberId || '')}" placeholder="106540352242922"></label>
      <label class="field">الرقم المعروض (اختياري)<input name="displayPhoneNumber" dir="ltr" value="${esc(cfg.displayPhoneNumber || '')}" placeholder="+967 7xx xxx xxx"></label>
      <label class="field">Access Token<input name="accessToken" type="password" dir="ltr" autocomplete="new-password" value="" placeholder="${cfg.hasAccessToken ? 'محفوظ — اتركه فارغًا للإبقاء' : 'EAA...'}"></label>
      <label class="field">Verify Token<input name="verifyToken" type="password" dir="ltr" autocomplete="new-password" value="" placeholder="${cfg.hasVerifyToken ? 'محفوظ — اتركه فارغًا للإبقاء' : 'نص سري تختاره'}"></label>
      <label class="field">App Secret<input name="appSecret" type="password" dir="ltr" autocomplete="new-password" value="" placeholder="${cfg.hasAppSecret ? 'محفوظ — اتركه فارغًا للإبقاء' : 'من App settings ← Basic'}"></label>
      <label class="field">إصدار Graph API<select name="graphVersion">${['v20.0', 'v21.0', 'v22.0', 'v23.0'].map((v) => `<option value="${v}" ${(cfg.graphVersion || 'v20.0') === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label class="field"><span><input type="checkbox" name="allowFreeText" ${cfg.allowFreeText ? 'checked' : ''} style="width:auto"> السماح بالنص الحر في واتساب (لا يُنصح به للتسويق)</span></label>
    </div>
    <h4 style="margin-top:16px">SMS عبر هواتف Android (إن اختير)</h4>
    <div class="note">مزود SMS هو تطبيق الأندرويد المثبت على الهواتف المعتمدة. لا يحتاج endpoint أو API key. سيستخدم النظام الهواتف النشطة والمعتمدة تلقائيًا، أو الهاتف المحدد أدناه.</div>
    <div class="form-grid">
      <label class="field">رقم جهاز Android (اختياري)<input name="smsDeviceId" type="number" min="1" value="${esc(cfg.deviceId || '')}" placeholder="اتركه فارغًا للتوزيع التلقائي"></label>
      <label class="field">مهلة انتظار نتيجة الهاتف (ثانية)<input name="smsWaitSeconds" type="number" min="3" max="60" value="${esc(cfg.waitSeconds || 5)}"></label>
    </div>`, async (data) => {
    const config = data.type === 'sms' ? { deviceId: Number(data.smsDeviceId) || null, waitSeconds: Math.min(60, Math.max(3, Number(data.smsWaitSeconds) || 5)) } : {
      whatsappBusinessAccountId: String(data.whatsappBusinessAccountId || '').trim(),
      phoneNumberId: String(data.phoneNumberId || '').trim(),
      displayPhoneNumber: String(data.displayPhoneNumber || '').trim(),
      accessToken: data.accessToken || '',
      verifyToken: data.verifyToken || '',
      appSecret: data.appSecret || '',
      graphVersion: data.graphVersion || 'v20.0',
      allowFreeText: data.allowFreeText === 'on'
    };
    const payload = { name: data.name, type: data.type, status: data.status, config };
    if (channel) await api(`/api/channels/${channel.id}`, { method: 'PATCH', body: payload });
    else await api('/api/channels', { method: 'POST', body: payload });
    toast('تم الحفظ', 'ok'); renderChannels();
  }, { wide: true });
}

async function renderWhatsapp() {
  const data = await api('/api/channels');
  const whatsapp = data.items.filter((c) => c.type.startsWith('whatsapp'));
  $('#content').innerHTML = `<div class="note">الربط الرسمي يتم عبر WhatsApp Business Platform. يمكنك فتح WhatsApp Web يدويًا لمسح QR وإدارة الجلسة بنفسك؛ لا يستخرج التطبيق Cookies أو مفاتيح الجلسة ولا ينفذ أتمتة داخل الموقع.</div>
    <div class="card" style="margin-top:14px"><div class="toolbar"><h3>الأرقام والحسابات</h3><button class="btn primary" id="open-whatsapp-web">فتح WhatsApp Web يدويًا</button></div>
    <div class="table-wrap"><table><thead><tr><th>القناة</th><th>الرقم</th><th>التسمية</th><th>الحالة</th></tr></thead><tbody>
    ${whatsapp.flatMap((c) => c.accounts.map((a) => `<tr><td>${esc(c.name)}</td><td dir="ltr">${esc(a.phone)}</td><td>${esc(a.label || '—')}</td><td><span class="badge ${esc(a.status)}">${channelStatus(a.status)}</span></td></tr>`)).join('') || '<tr><td colspan="4" class="empty">لا حسابات مرتبطة</td></tr>'}
    </tbody></table></div></div>
    <div class="card" style="margin-top:14px"><div class="toolbar"><h3>أرقام WhatsApp Business — البوت الموحد</h3></div>
    <div class="note">بوت واحد لجميع الأرقام: الوضع العام يقدم كل الخدمات، والوضع المخصص يحدد خدمات وشخصية وترحيب وقائمة كل رقم. الرد دائمًا من نفس الرقم المستقبِل، وداخل نافذة خدمة العملاء المجانية فقط — لا حملات ولا قوالب مدفوعة في هذه المرحلة.</div>
    <div id="wa-numbers-box" class="note">جارٍ تحميل الأرقام…</div></div>
    <div class="card" style="margin-top:14px"><div class="toolbar"><h3>أرقام أقسام التوجيه — مساعد المبيعات الذكي</h3></div>
    <div class="note">مساعد المبيعات يعمل داخل البوت الحالي وببيانات المتجر الحقيقية فقط. القائمة الرقمية: 1 منتجات، 2 متابعة طلب، 3 شحن، 4 دفع، 5 استرجاع، 6 عروض، 7 ولاء، 8 مساعد مبيعات، 9 عن المتجر، 0 القائمة الرئيسية — والكتابة الحرة دائمًا مسموحة.</div>
    <div id="wa-departments-box" class="note">جارٍ تحميل أرقام الأقسام…</div></div>
    <div class="card" style="margin-top:14px"><div class="toolbar"><h3>جسر واتساب (Relay)</h3><button class="btn" id="relay-poll">سحب رسالة الآن</button>
      <button class="btn" id="relay-poller-toggle">تشغيل السحب التلقائي</button></div>
    <div id="relay-status" class="note">جارٍ فحص الإعداد…</div>
    <div id="relay-poller" class="note"></div></div>
    <div class="card" style="margin-top:14px"><div class="toolbar"><h3>WhatsApp Web عبر WAHA (رد فقط)</h3><button class="btn" id="waha-ensure">تشغيل/فحص WAHA</button></div>
    <div class="note">سياسة الرد فقط: يرد WAHA على الرسائل الواردة فقط، ولا يُستخدم للإرسال التسويقي (يبقى على WhatsApp Cloud الرسمي).</div>
    <div id="waha-status" class="note">جارٍ فحص حالة WAHA…</div>
    <div id="waha-qr" style="margin-top:10px"></div></div>`;
  $('#open-whatsapp-web').onclick = openWhatsappWebManually;
  loadWahaStatus();
  loadWaDepartments();
  loadWhatsappNumbers();
  $('#waha-ensure').onclick = async () => {
    try {
      // Electron IPC إن وُجد، وإلا مسار الخادم (Termux/Headless) — نفس السلوك.
      const result = window.alalamia?.waha?.ensure
        ? await window.alalamia.waha.ensure()
        : await api('/api/waha/ensure', { method: 'POST' });
      if (result?.up) toast('WAHA يعمل؛ ستتحدّث الحالة وQR تلقائيًا.', 'ok');
      else if (result?.reason === 'entrypoint-missing') toast('حزمة WAHA غير مثبّتة في هذا التثبيت بعد — ركّبها عبر scripts/install-waha.sh ثم أعد المحاولة.', 'error');
      else if (result?.reason === 'deps-missing') toast('حزمة WAHA موجودة لكن تبعياتها ناقصة — شغّل yarn install داخل مجلد waha ثم أعد المحاولة.', 'error');
      else toast(`طلب تشغيل WAHA: ${result?.reason || 'جارٍ البدء'} — ستتحدّث الحالة تلقائيًا.`, 'ok');
    } catch (error) { toast(error.message, 'error'); }
    loadWahaStatus();
  };
  loadRelayStatus();
  $('#relay-poll').onclick = async () => {
    const btn = $('#relay-poll');
    btn.disabled = true;
    try {
      const result = await api('/api/whatsapp/relay/poll', { method: 'POST' });
      toast(result.claimed ? `تم سحب حدث #${result.id} — ${result.delivered ? 'تمت المعالجة' : 'فشلت المعالجة وسيعاد المحاولة'}` : 'لا توجد رسائل جديدة', result.delivered === false ? 'error' : 'ok');
    } catch (error) { toast(error.message, 'error'); }
    btn.disabled = false;
    loadRelayStatus();
  };
  $('#relay-poller-toggle').onclick = async () => {
    const btn = $('#relay-poller-toggle');
    btn.disabled = true;
    try {
      const current = await api('/api/whatsapp/relay/poller');
      const result = current.running
        ? await api('/api/whatsapp/relay/poller/stop', { method: 'POST' })
        : await api('/api/whatsapp/relay/poller/start', { method: 'POST' });
      toast(result.running ? 'تم تشغيل السحب التلقائي' : 'تم إيقاف السحب التلقائي', 'ok');
    } catch (error) { toast(error.message, 'error'); }
    btn.disabled = false;
    loadRelayPoller();
  };
  loadRelayPoller();
}

const WA_SERVICE_LABELS = { products: 'المنتجات والأسعار', suggestions: 'اقتراح المنتجات', new_order: 'إنشاء طلب جديد', order_tracking: 'متابعة الطلبات والشحن', payment_help: 'الدفع والفواتير', returns: 'الاستبدال والاسترجاع', employee: 'التحدث مع موظف', shipping: 'الشحن والتوصيل', offers: 'العروض والخصومات', loyalty: 'نقاط الولاء', sales_assistant: 'مساعد المبيعات الذكي', about_store: 'عن المتجر' };
const WA_DEPT_LABELS = { sales: 'المبيعات', delivery: 'التوصيل', wholesale: 'الجملة', support: 'الدعم الفني' };

async function loadWaDepartments() {
  const box = $('#wa-departments-box');
  if (!box) return;
  try {
    const data = await api('/api/whatsapp/departments');
    const d = data.departments || {};
    box.innerHTML = `<div class="form-grid">${Object.entries(WA_DEPT_LABELS).map(([key, label]) => `<label class="field">${esc(label)}<input dir="ltr" data-wa-dept="${esc(key)}" value="${esc(d[key] || '')}" placeholder="+967..."></label>`).join('')}</div>
    <div class="note">أرقام توجيه فقط: تُستخدم لتوجيه المحادثات للأقسام وتسجيلها، ولا تُفترض جلسات واتساب مرتبطة ولا يُحوَّل أي بيانات عميل تلقائيًا.</div>
    <div style="margin-top:8px"><button type="button" class="btn sm primary" id="wa-dept-save">حفظ أرقام الأقسام</button></div><div class="note" id="wa-dept-result" hidden></div>`;
    box.querySelector('#wa-dept-save')?.addEventListener('click', async () => {
      try {
        const body = {};
        box.querySelectorAll('[data-wa-dept]').forEach((el) => { body[el.dataset.waDept] = el.value || ''; });
        await api('/api/whatsapp/departments', { method: 'PUT', body });
        toast('تم حفظ أرقام الأقسام', 'ok');
        loadWaDepartments();
      } catch (error) { toast(error.message, 'error'); }
    });
  } catch (error) { box.textContent = error.message; }
}

async function loadWhatsappNumbers() {
  const box = $('#wa-numbers-box');
  if (!box) return;
  try {
    const data = await api('/api/whatsapp/numbers');
    const items = data.items || [];
    if (!items.length) {
      box.innerHTML = 'لا أرقام WhatsApp Business مهيأة بعد. أضف قناة WhatsApp Cloud من القنوات وسيظهر رقمها هنا جاهزًا للربط لاحقًا.';
      return;
    }
    box.innerHTML = items.map((n) => waNumberCardHtml(n)).join('');
    items.forEach((n) => bindWaNumberCard(n));
  } catch (error) {
    box.textContent = error.message;
  }
}

function waNumberCardHtml(n) {
  const p = n.profile || {};
  const custom = p.mode === 'custom';
  const services = p.services || Object.keys(WA_SERVICE_LABELS);
  const menu = p.menu || [];
  return `<div class="approval-card" data-wa-number="${esc(n.channelId)}" style="margin-top:10px">
    <div class="approval-title">#${esc(n.channelId)} · ${esc(n.name)} · <span dir="ltr">${esc(n.displayPhoneNumber || n.phoneNumberId || 'بدون رقم ظاهر')}</span> · ${esc(n.status)}</div>
    <label class="field">الوضع<select data-wa-mode>
      <option value="general" ${!custom ? 'selected' : ''}>عام — كل خدمات البوت</option>
      <option value="custom" ${custom ? 'selected' : ''}>مخصص — خدمات وشخصية هذا الرقم فقط</option></select></label>
    <div data-wa-custom ${custom ? '' : 'hidden'}>
      <label class="field">رسالة الترحيب<textarea data-wa-welcome rows="2" placeholder="تُستخدم عند بدء محادثة جديدة على هذا الرقم">${esc(p.welcomeText || '')}</textarea></label>
      <div class="form-grid">
        <label class="field">اللهجة<input data-wa-dialect value="${esc(p.persona?.dialect || '')}" placeholder="مثال: يمنية"></label>
        <label class="field">الأسلوب<input data-wa-tone value="${esc(p.persona?.tone || '')}" placeholder="مثال: ودود ومختصر"></label>
        <label class="field">مستوى التفصيل<input data-wa-verbosity value="${esc(p.persona?.verbosity || '')}" placeholder="مثال: concise"></label>
      </div>
      <label class="field">قواعد إضافية لهذا الرقم<textarea data-wa-rules rows="2">${esc(p.persona?.customerRules || '')}</textarea></label>
      <div><strong>خدمات هذا الرقم:</strong> ${Object.entries(WA_SERVICE_LABELS).map(([key, label]) => `<label style="display:inline-block;margin:4px 8px"><input type="checkbox" data-wa-service="${esc(key)}" ${services.includes(key) ? 'checked' : ''}> ${esc(label)}</label>`).join('')}</div>
      <div><strong>قائمة الخدمات داخل واتساب:</strong>
        <label style="display:inline-block;margin:4px 8px"><input type="checkbox" data-wa-menu-enabled ${p.menuEnabled !== false ? 'checked' : ''}> إظهار القائمة</label>
        <label style="display:inline-block;margin:4px 8px"><input type="checkbox" data-wa-free-text ${p.allowFreeText !== false ? 'checked' : ''}> السماح بالكتابة الحرة دائمًا</label>
        ${menu.map((item, i) => `<div style="display:flex;gap:6px;align-items:center;margin:4px 0" data-wa-menu-row="${esc(item.key)}">
          <input type="checkbox" data-wa-menu-on ${item.enabled !== false ? 'checked' : ''}>
          <input data-wa-menu-title value="${esc(item.title)}" style="flex:1">
          <input data-wa-menu-desc value="${esc(item.description || '')}" placeholder="وصف قصير" style="flex:1">
          <button type="button" class="btn sm" data-wa-menu-up ${i === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" class="btn sm" data-wa-menu-down ${i === menu.length - 1 ? 'disabled' : ''}>↓</button></div>`).join('')}
      </div>
    </div>
    <div style="margin-top:8px"><button type="button" class="btn sm primary" data-wa-save>حفظ إعدادات الرقم</button>
    <button type="button" class="btn sm" data-wa-preview>معاينة القائمة والشخصية</button></div>
    <div class="note" data-wa-result hidden></div></div>`;
}

function readWaNumberCard(card) {
  const mode = card.querySelector('[data-wa-mode]')?.value || 'general';
  const services = [...card.querySelectorAll('[data-wa-service]:checked')].map((el) => el.dataset.waService);
  const menu = [...card.querySelectorAll('[data-wa-menu-row]')].map((row) => ({
    key: row.dataset.waMenuRow,
    title: row.querySelector('[data-wa-menu-title]')?.value || '',
    description: row.querySelector('[data-wa-menu-desc]')?.value || '',
    enabled: row.querySelector('[data-wa-menu-on]')?.checked !== false
  }));
  return {
    mode,
    welcomeText: card.querySelector('[data-wa-welcome]')?.value || '',
    persona: {
      dialect: card.querySelector('[data-wa-dialect]')?.value || '',
      tone: card.querySelector('[data-wa-tone]')?.value || '',
      verbosity: card.querySelector('[data-wa-verbosity]')?.value || '',
      customerRules: card.querySelector('[data-wa-rules]')?.value || ''
    },
    services,
    menu,
    menuEnabled: card.querySelector('[data-wa-menu-enabled]')?.checked !== false,
    allowFreeText: card.querySelector('[data-wa-free-text]')?.checked !== false
  };
}

function bindWaNumberCard(n) {
  const card = document.querySelector(`[data-wa-number="${CSS.escape(String(n.channelId))}"]`);
  if (!card) return;
  const modeSel = card.querySelector('[data-wa-mode]');
  const customBox = card.querySelector('[data-wa-custom]');
  modeSel?.addEventListener('change', () => { if (customBox) customBox.hidden = modeSel.value !== 'custom'; });
  card.querySelectorAll('[data-wa-menu-up],[data-wa-menu-down]').forEach((btn) => {
    btn.onclick = () => {
      const row = btn.closest('[data-wa-menu-row]');
      if (!row) return;
      if (btn.hasAttribute('data-wa-menu-up')) row.previousElementSibling?.before(row);
      else row.nextElementSibling?.after(row);
    };
  });
  const result = card.querySelector('[data-wa-result]');
  card.querySelector('[data-wa-save]')?.addEventListener('click', async () => {
    try {
      await api(`/api/whatsapp/numbers/${encodeURIComponent(n.channelId)}/profile`, { method: 'PUT', body: readWaNumberCard(card) });
      toast('تم حفظ إعدادات الرقم', 'ok');
      loadWhatsappNumbers();
    } catch (error) { toast(error.message, 'error'); }
  });
  card.querySelector('[data-wa-preview]')?.addEventListener('click', async () => {
    try {
      const preview = await api(`/api/whatsapp/numbers/${encodeURIComponent(n.channelId)}/menu-preview`, { method: 'POST', body: { profile: readWaNumberCard(card) } });
      if (result) {
        result.hidden = false;
        result.innerHTML = `<strong>القائمة الفعالة:</strong> ${esc((preview.menu || []).map((m) => m.title).join('، ') || 'لا عناصر')}<br><strong>خدمات الرقم:</strong> ${esc((preview.profile?.services || []).join('، '))}${preview.promptOverlay ? `<br><span class="small muted">${esc(preview.promptOverlay.slice(0, 600))}</span>` : ''}`;
      }
    } catch (error) { toast(error.message, 'error'); }
  });
}

async function loadRelayPoller() {
  const box = $('#relay-poller');
  const button = $('#relay-poller-toggle');
  if (!box || !button) return;
  try {
    const status = await api('/api/whatsapp/relay/poller');
    button.textContent = status.running ? 'إيقاف السحب التلقائي' : 'تشغيل السحب التلقائي';
    box.innerHTML = status.running
      ? `السحب التلقائي يعمل كل ${Math.round(status.intervalMs / 1000)} ثانية — دورات: ${status.runs}، رسائل: ${status.processed}${status.lastError ? ` — آخر خطأ: ${esc(status.lastError)}` : ''}`
      : 'السحب التلقائي متوقف.';
  } catch (error) {
    box.textContent = error.message;
  }
}

async function loadRelayStatus() {
  const box = $('#relay-status');
  if (!box) return;
  try {
    const status = await api('/api/whatsapp/relay/status');
    box.innerHTML = status.enabled && status.configured
      ? `مفعّل — <span dir="ltr">${esc(status.baseUrl || '')}</span>`
      : 'غير مفعّل. فعّل whatsappRelay في config/local.json (enabled/baseUrl/keyId/secret) بعد تهيئة relay على السيرفر.';
  } catch (error) {
    box.textContent = error.message;
  }
}

function openWhatsappWebManually() {
  const opened = typeof window.open === 'function'
    ? window.open('https://web.whatsapp.com', '_blank', 'noopener,noreferrer')
    : null;
  if (opened) toast('تم فتح WhatsApp Web. امسح QR وسجّل الدخول يدويًا؛ لا يتم التحكم في الجلسة من التطبيق.', 'ok');
  else toast('تعذر فتح نافذة WhatsApp Web؛ اسمح بالنوافذ المنبثقة ثم حاول مجددًا.', 'error');
  return Boolean(opened);
}

// Phase 7.2 — WAHA status/QR card. Prefers Electron IPC (window.alalamia.waha)
// and falls back to the backend HTTP routes. Polls every 3s while a QR scan
// is pending; navigate() clears S.wahaTimer.
async function loadWahaStatus() {
  const box = $('#waha-status');
  const qrBox = $('#waha-qr');
  if (!box) return;
  let status;
  try {
    status = window.alalamia?.waha?.status ? await window.alalamia.waha.status() : await api('/api/waha/status');
  } catch (error) {
    box.textContent = `تعذر قراءة حالة WAHA: ${error.message}`;
    return;
  }
  const labels = { WORKING: 'متصلة وتعمل (WORKING)', SCAN_QR_CODE: 'بانتظار مسح QR من الهاتف', STARTING: 'جارٍ بدء التشغيل…', STOPPED: 'متوقفة — عملية WAHA غير مشغّلة', FAILED: 'فشل تشغيل الجلسة (FAILED)', UNKNOWN: 'حالة غير معروفة' };
  let sessionsHtml = '';
  if (status.up) {
    try {
      const s = window.alalamia?.waha?.sessions ? await window.alalamia.waha.sessions() : await api('/api/waha/sessions');
      const items = s.items || s || [];
      if (Array.isArray(items) && items.length) {
        sessionsHtml = `<br>الجلسات المكتشفة: ${items.map((x) => `${esc(x.name)} (${esc(labels[x.status] || x.status)}${x.me?.pushName ? ` — ${esc(x.me.pushName)}` : ''})`).join(' · ')}`;
      }
    } catch { /* discovery is best-effort (WAHA-Go shape may differ) */ }
  }
  box.innerHTML = status.up
    ? `الحالة: <strong>${esc(labels[status.status] || status.status)}</strong>${status.me?.pushName ? ` — ${esc(status.me.pushName)}` : ''}${sessionsHtml}`
    : 'عملية WAHA غير مشغّلة بعد. اضغط «تشغيل/فحص WAHA» — إن لم تكن حزمة WAHA مثبّتة في هذا التثبيت ستبقى معطّلة دون تأثير على بقية النظام.';
  if (S.wahaTimer) { clearInterval(S.wahaTimer); S.wahaTimer = null; }
  if (status.needsQr) {
    try {
      const qr = window.alalamia?.waha?.qr ? await window.alalamia.waha.qr() : await api('/api/waha/qr');
      if (qrBox && qr?.data) qrBox.innerHTML = `<div class="note">امسح رمز QR بهاتف الرقم المرتبط بـ WAHA:</div><img alt="WAHA QR" src="data:${esc(qr.mimetype || 'image/png')};base64,${esc(qr.data)}" style="width:260px;height:260px;object-fit:contain;background:#fff;padding:8px;border-radius:8px">`;
    } catch (error) {
      if (qrBox) qrBox.innerHTML = `<div class="note danger">تعذر جلب QR: ${esc(error.message)}</div>`;
    }
    S.wahaTimer = setInterval(loadWahaStatus, 3000);
  } else if (qrBox) {
    qrBox.innerHTML = '';
  }
}

/* ----------------------------- campaigns ----------------------------- */

let campaignPreview = null;

// لوحة التحكم في إشعارات Firebase: تبديل الوضع دون إعادة تشغيل الخادم.
const FCM_MODE_OPTIONS = ['mock', 'dry_run', 'live'];

function fcmSettingsHtml(settings) {
  if (!settings) return '<h3>إشعارات Firebase (FCM)</h3><div class="note danger">تعذر تحميل إعدادات Firebase؛ تحتاج صلاحية الإدارة.</div>';
  const mode = settings.mode || 'mock';
  return `<h3>إشعارات Firebase (FCM)</h3>
    <p class="small muted">إشعارات <strong>عملاء المتجر</strong> عبر Firebase (Laravel Notification Center) — ليست إشعارات تطبيق الإدارة. الوضع الحالي: <strong>${esc(FCM_MODES[mode] || mode)}</strong>${settings.liveActive ? ' — مفعّل للإرسال الفعلي' : ' — لا يُرسل فعليًا'}.</p>
    <div class="form-grid">
      <label class="field">الوضع<select id="fcm-mode">${FCM_MODE_OPTIONS.map((value) => `<option value="${value}" ${value === mode ? 'selected' : ''}>${esc(FCM_MODES[value] || value)}</option>`).join('')}</select></label>
      <label class="check" style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="fcm-allow-live" ${settings.liveEnabled ? 'checked' : ''}> السماح بالإرسال الحقيقي (allowLive)</label>
    </div>
    <div class="toolbar" style="margin-top:10px"><button class="btn primary" id="fcm-save">حفظ إعدادات Firebase</button><button class="btn" id="fcm-probe">فحص توكنات عملاء المتجر</button></div>
    <div id="fcm-probe-result"></div>
    <p class="small ${settings.ready ? 'muted' : 'danger'}">جسر المتجر: ${settings.bridgeReady ? 'متاح' : 'غير مهيأ'} · ملف الإعدادات: <span dir="ltr">${esc(settings.configFile || '')}</span></p>
    ${mode === 'live' && !settings.liveEnabled ? '<div class="note danger">الوضع live بلا allowLive: يبقى الإرسال تجربة (dry_run) ولن يصل إشعار حقيقي.</div>' : ''}
    <div class="note">التوكنات تُسجَّل من متجر العملاء (الموقع/تطبيق العملاء) في Laravel. استخدم زر الفحص لمعرفة عدد العملاء الذين لديهم توكن مؤهل.</div>`;
}

function bindFcmSettings(settings) {
  const probeButton = $('#fcm-probe');
  if (probeButton) probeButton.onclick = guard(async () => {
    const result = await api('/api/notifications/fcm/probe', { method: 'POST', body: { limit: 25 } });
    const box = $('#fcm-probe-result');
    if (!box) return;
    const rows = (result.customers || []).filter((row) => row.tokenCount > 0).slice(0, 5);
    box.innerHTML = `<div class="note ${result.eligible ? '' : 'danger'}">فُحص ${esc(result.checked)} عميلًا مسجّلًا: لديهم توكن ${esc(result.withTokens)} · مؤهلون للاستلام ${esc(result.eligible)}.</div>
      ${rows.length ? `<p class="small muted">أمثلة: ${rows.map((row) => `${esc(row.name || row.customerId)} (${esc(row.tokenCount)})`).join(' · ')}</p>` : '<p class="small muted">لا يوجد عميل في العيّنة لديه توكن مسجّل.</p>'}`;
    toast(result.eligible ? `مؤهلون للاستلام: ${result.eligible}` : 'لا يوجد عميل مؤهل في العيّنة', result.eligible ? 'ok' : 'error');
  });
  const button = $('#fcm-save');
  if (!button) return;
  button.onclick = guard(async () => {
    const mode = $('#fcm-mode').value;
    const allowLive = $('#fcm-allow-live').checked;
    if (mode === 'live' && allowLive && !confirm('تشغيل الإرسال الحقيقي لإشعارات Firebase؟ ستُرسل الإشعارات فعليًا لأجهزة العملاء بعد اعتماد الخطة.')) return;
    const updated = await api('/api/notifications/fcm/settings', { method: 'PUT', body: { mode, allowLive } });
    const holder = $('#fcm-settings');
    if (holder) holder.innerHTML = fcmSettingsHtml(updated);
    bindFcmSettings(updated);
    toast(updated.liveActive ? 'إشعارات Firebase مفعّلة للإرسال الحقيقي' : `حُفظ الوضع: ${mode}`, 'ok');
  });
}

async function renderCampaigns() {
  campaignPreview = null;
  const fcmSettings = await (async () => { try { return await api('/api/notifications/fcm/settings'); } catch { return null; } })();
  let plans = [];
  let plansUnavailable = false;
  try {
    const data = await api('/api/notifications/fcm/plans');
    plans = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
  } catch { plansUnavailable = true; }
  $('#content').innerHTML = `<div class="card" id="fcm-settings">${fcmSettingsHtml(fcmSettings)}</div><div class="card"><h3>حملات إشعارات المتجر (FCM)</h3>
    <p class="small muted">الجمهور يُبنى من بيانات المتجر الحقيقية (الطلبات، السلال، والإنفاق) عبر Laravel. الإرسال ينفذه محرك Desktop المركزي، ويبقى Firebase وLaravel هما مسار التسليم الحالي.</p>
    <div class="form-grid" style="margin-top:14px">
      <label class="field">عنوان الإشعار<input id="campaign-title" maxlength="120" placeholder="مثال: خصم نهاية الأسبوع"></label>
      <label class="field">نص الإشعار<textarea id="campaign-body" maxlength="2000" rows="4" placeholder="اكتب محتوى الإشعار"></textarea></label>
      <label class="field">الشريحة<select id="campaign-segment">${[['vip', 'VIP'], ['repeat', 'متكررون'], ['inactive', 'غير نشطين'], ['one_time', 'اشتروا مرة واحدة'], ['product_buyers', 'مشترو منتج'], ['cart_abandoners', 'أصحاب سلال متروكة']].map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}</select></label>
      <label class="field">آخر أيام للنشاط<input id="campaign-days" type="number" min="1" max="365" value="60"></label>
      <label class="field">حد الإنفاق الأدنى<input id="campaign-min-total" type="number" min="0" value="0"></label>
      <label class="field">معرّف المنتج (لمشترو منتج)<input id="campaign-product-id" type="number" min="1" placeholder="اختياري"></label>
    </div>
    <div class="toolbar" style="margin-top:12px"><button class="btn" id="campaign-refresh">تحديث مؤشرات العملاء</button><button class="btn primary" id="campaign-preview">معاينة الجمهور</button></div>
    <div id="campaign-preview-result"></div></div>
    <section id="campaign-plans" style="margin-top:14px"><h3>خطط الحملات</h3><p class="small muted">الموافقة والتأكيد والجدولة إجراءات منفصلة. لا يوجد زر إرسال مباشر.</p>${plansUnavailable ? '<div class="note danger">تعذر تحميل خطط الحملات.</div>' : plans.map(fcmPlanHtml).join('') || '<div class="empty">لا توجد خطط بعد</div>'}</section>`;

  bindFcmSettings(fcmSettings);

  const values = () => ({
    title: $('#campaign-title').value.trim(), body: $('#campaign-body').value.trim(),
    segment: $('#campaign-segment').value, days: Number($('#campaign-days').value) || 60,
    minTotal: Number($('#campaign-min-total').value) || 0,
    productId: Number($('#campaign-product-id').value) || null
  });
  $('#campaign-refresh').onclick = guard(async () => {
    try { const result = await api('/api/crm/customer-segments/refresh', { method: 'POST', body: { limit: 5000 } }); toast(`تم تحديث ${result.count ?? 0} عميلًا من بيانات المتجر`, 'ok'); }
    catch (error) { toast(error.message, 'error'); }
  });
  $('#campaign-preview').onclick = guard(async () => {
    const input = values();
    if (!input.title || !input.body) return toast('العنوان والنص مطلوبان', 'error');
    try {
      campaignPreview = await api('/api/notifications/fcm/preview', { method: 'POST', body: input });
      const audience = campaignPreview.audience || {};
      $('#campaign-preview-result').innerHTML = `<div class="note" style="margin-top:12px"><strong>الجمهور:</strong> ${esc(audience.customerCount ?? 0)} عميلًا · <strong>مؤهلون:</strong> ${esc(audience.eligibleCustomerCount ?? 0)} · <strong>أجهزة:</strong> ${esc(audience.tokenCount ?? 0)} · <strong>حالة التوكن:</strong> ${esc(audience.tokenStatus || '—')}<br><span class="small muted">${esc(audience.source || '')}</span></div><button class="btn primary" id="campaign-plan" style="margin-top:10px">إنشاء خطة من هذه المعاينة</button>`;
      $('#campaign-plan').onclick = guard(async () => {
        try { await api('/api/notifications/fcm/plan', { method: 'POST', body: { preview: campaignPreview } }); toast('تم إنشاء الخطة؛ لم يُرسل إشعار', 'ok'); await renderCampaigns(); }
        catch (error) { toast(error.message, 'error'); }
      });
    } catch (error) { toast(error.message, 'error'); }
  });
  const bindCampaignAction = (attribute, action) => $$(`[data-fcm-${attribute}]`).forEach((button) => {
    button.onclick = guard(async () => {
      if (!isAdmin() || S.adminBusy || button.dataset.locked === 'true') return;
      await action(button.dataset[`fcm${attribute[0].toUpperCase()}${attribute.slice(1)}`]);
    });
  });
  bindCampaignAction('approve', (id) => fcmPlanRequest(id, 'approve'));
  bindCampaignAction('confirm', confirmFcmLive);
  bindCampaignAction('schedule', (id) => {
    const plan = plans.find((item) => item && String(item.id ?? item.planId) === String(id));
    if (plan) scheduleFcmPlan(plan);
  });
  bindCampaignAction('simulate', async (id) => {
    if (confirm('إدراج اختبار Dry Run فقط؟ لن يرسل إشعار لأجهزة العملاء.')) await fcmPlanRequest(id, 'queue-simulation');
  });
  bindCampaignAction('cancel', async (id) => {
    if (confirm(`إلغاء خطة FCM #${id}؟ لن تُرسل، وستُزال من منع التكرار، ويبقى سجلها محفوظًا.`)) await fcmPlanRequest(id, 'cancel');
  });
}

/* -------------------------- command center -------------------------- */

const FCM_MODES = { mock: 'Mock — محاكاة محلية بلا إرسال', dry_run: 'Dry Run — اختبار بلا إرسال لأجهزة العملاء', live: 'Live — إرسال حقيقي لأجهزة العملاء' };
const FCM_LIVE_WARNING = 'الإرسال الحقيقي عبر FCM يستهدف أجهزة العملاء وقد يصل إليها. قبول المزود ليس إثبات التسليم. تسجيل التأكيد لا يرسل ولا يضع إشعارًا في قائمة الانتظار ولا يجدوله.';
const FCM_VIEWS = new Set(['command-center', 'campaigns']);
function isFcmView() { return FCM_VIEWS.has(S.view); }


/* ----------------------------- unified marketing ----------------------------- */

let marketingTab = 'quick';
const marketingState = { audience: null, preflight: null, channels: [], groups: [], segments: [], tasks: [], reminders: [], eventSources: [], events: [], templates: [], reminderEvaluation: null, ai: { capabilities: null, plans: [], performance: null }, ops: { stats: null, movements: [], backInStock: [], demand: [], sources: [], events: [], unnotified: [], notifications: [], unavailable: false } };

const MARKETING_SERVICE_LABELS = { quick: 'إرسال سريع', campaign: 'حملة', occasion: 'مناسبة', reminder: 'تذكير' };
const MARKETING_AI_STATE_LABELS = { draft: 'مسودة', needs_clarification: 'يحتاج توضيحًا', ready_for_review: 'جاهز للمراجعة', awaiting_approval: 'بانتظار الاعتماد', approved: 'معتمد', executing: 'قيد التنفيذ', completed: 'مكتمل', failed: 'فشل', cancelled: 'ملغى' };
const MARKETING_STATUS_LABELS = {
  awaiting_approval: 'بانتظار الموافقة', approved: 'معتمدة', scheduled: 'مجدولة', queued: 'في قائمة الانتظار',
  running: 'قيد التنفيذ', completed: 'مكتملة', partially_succeeded: 'نجاح جزئي', failed: 'فاشلة',
  uncertain: 'غير مؤكدة', cancelled: 'ملغاة', dry_run: 'Dry Run'
};

const MARKETING_DATA_STATUS_PRIORITY = ['failed', 'unavailable', 'pending_confirmation', 'stale', 'unverified', 'estimated', 'verified'];
const MARKETING_CHANNEL_STATUS_LABELS = { ready: 'مهيأة للإرسال', preview_only: 'معاينة فقط — لا إرسال حي', not_configured: 'غير مهيأة' };

function marketingChannelLabel(channel) {
  if (!channel) return '—';
  if (typeof channel === 'string') return channel;
  return channel.label || channel.code || '—';
}

function marketingChannelStatusLabel(status) {
  const code = status && typeof status === 'object' ? status.status : status;
  return MARKETING_CHANNEL_STATUS_LABELS[code] || code || 'غير معروفة';
}

function marketingDataStatus(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    for (const status of MARKETING_DATA_STATUS_PRIORITY) if (Number(value[status] || 0) > 0) return status;
  }
  return 'unverified';
}

function marketingChannelOptions() {
  return marketingState.channels.map((channel) => `<option value="${esc(channel.code)}">${esc(channel.label)} — ${esc(marketingChannelStatusLabel(channel.status))}</option>`).join('');
}

function marketingChannelRequirementsHtml(channel) {
  const details = channel?.adapterStatus || (channel?.status && typeof channel.status === 'object' ? channel.status : null);
  const requirements = Array.isArray(channel?.requirements) ? channel.requirements : Array.isArray(details?.requirements) ? details.requirements : [];
  const detail = channel?.detail || details?.detail;
  if (!requirements.length && !detail) return '';
  return `${requirements.length ? `<ul class="small muted" style="margin:6px 0 0;padding-inline-start:18px">${requirements.map((requirement) => `<li>${requirement.ok ? '✓' : '✗'} ${esc(requirement.label || requirement.code)}</li>`).join('')}</ul>` : ''}${detail ? `<div class="small muted">${esc(detail)}</div>` : ''}`;
}

function marketingAccountOptions(channelCode) {
  const channel = marketingState.channels.find((item) => item.code === channelCode);
  const accounts = Array.isArray(channel?.accounts) ? channel.accounts : [];
  return `<option value="">الحساب الافتراضي</option>${accounts.map((account) => `<option value="${esc(account.id)}">${esc(account.name)}${account.configured ? '' : ' — غير مهيأ'}</option>`).join('')}`;
}

function marketingAudiencePayload({ page = null, pageSize = null } = {}) {
  const mode = $('#mkt-mode')?.value || 'all';
  const size = Number(pageSize) || Number(marketingState.audience?.pagination?.pageSize) || 1000;
  const payload = { mode, limit: size, pageSize: size };
  if (page) payload.page = page;
  const rulesText = $('#mkt-rules')?.value.trim();
  if (rulesText) {
    try { payload.rules = JSON.parse(rulesText); } catch { throw new Error('شروط AND/OR يجب أن تكون JSON صالحًا'); }
  }
  if (mode === 'segment') payload.segment = $('#mkt-segment')?.value || 'vip';
  if (mode === 'group') payload.groupId = Number($('#mkt-group')?.value) || null;
  if (mode === 'selected') {
    const selection = pickerSelection('mkt');
    if (selection.customerIds.length) payload.customerIds = selection.customerIds;
    if (selection.customerKeys.length) payload.customerKeys = selection.customerKeys;
  }
  payload.filters = {
    ordersMin: Number($('#mkt-orders-min')?.value) || undefined,
    ordersMax: $('#mkt-orders-max')?.value === '' ? undefined : Number($('#mkt-orders-max')?.value),
    spendMin: Number($('#mkt-spend-min')?.value) || undefined,
    spendMax: Number($('#mkt-spend-max')?.value) || undefined,
    cartsMin: Number($('#mkt-carts-min')?.value) || undefined,
    lastActivityDays: Number($('#mkt-last-days')?.value) || undefined,
    inactiveDays: Number($('#mkt-inactive-days')?.value) || undefined,
    productId: Number(marketingState.products.mktBuyers?.id) || undefined,
    categoryId: Number($('#mkt-category-id')?.value) || undefined,
    minSpend: Number($('#mkt-spend-min')?.value) || undefined,
    search: $('#mkt-search')?.value.trim() || undefined
  };
  return payload;
}

function marketingMessagePayload() {
  return {
    title: $('#mkt-title')?.value.trim() || '',
    body: $('#mkt-body')?.value.trim() || '',
    templateName: $('#mkt-template')?.value.trim() || '',
    languageCode: $('#mkt-language')?.value.trim() || 'ar'
  };
}

function marketingAudienceHtml(audience) {
  if (!audience) return '<div class="empty">لم يُبنَ جمهور بعد</div>';
  const summary = audience.summary || {};
  const matching = summary.matchingTotal ?? summary.total ?? 0;
  const pageCount = summary.pageCount ?? summary.total ?? 0;
  const pagination = audience.pagination || {};
  const page = Number(pagination.page || 1);
  const pages = Number(pagination.pages || 1);
  return `<div class="note"><strong>${esc(audience.label)}</strong> · الإجمالي المطابق: ${esc(matching)} · مسجلون: ${esc(summary.registered ?? 0)} · ضيوف: ${esc(summary.guests ?? 0)} · مكرر: ${esc(summary.duplicates ?? 0)}<br>
    <span class="small muted">${esc(audience.source || '')} · حالة البيانات: ${marketingDataStatusDetail(audience.summary?.dataStatus || audience.provenance?.data_status || 'unverified')} · في الصفحة: ${esc(pageCount)} · صفحة ${esc(page)} من ${esc(pages)}${pagination.supported === false ? ' · المصدر لا يدعم الترقيم' : ''}</span></div>
    ${pages > 1 ? `<div class="toolbar" style="margin-top:8px"><button class="btn sm" data-mkt-page="prev" ${page <= 1 ? 'disabled' : ''}>السابق</button><button class="btn sm" data-mkt-page="next" ${page >= pages ? 'disabled' : ''}>التالي</button></div>` : ''}
    <div class="table-wrap" style="margin-top:10px"><table><thead><tr><th>العميل</th><th>الهاتف</th><th>الطلبات</th><th>الإنفاق</th><th>آخر نشاط</th><th>القنوات</th></tr></thead><tbody>
    ${(audience.items || []).slice(0, 25).map((item) => `<tr><td>${esc(item.name || item.customerKey)}</td><td dir="ltr">${esc(item.phone || '—')}</td><td>${esc(item.metrics?.ordersCount ?? 0)}</td><td>${money(item.metrics?.totalSpent)}</td><td>${fmt(item.metrics?.lastActivityAt)}</td><td>${['firebase', 'whatsapp', 'sms'].filter((code) => item.channels?.[code]).map((code) => esc(code)).join('، ') || '—'} · ${esc(item.provenance?.data_status || '—')}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">لا عملاء مطابقون</td></tr>'}
    </tbody></table></div>`;
}

function bindAudiencePagination() {
  $$('[data-mkt-page]').forEach((button) => {
    button.onclick = guard(async () => {
      const current = marketingState.audience?.pagination || {};
      const nextPage = button.dataset.mktPage === 'next' ? Number(current.page || 1) + 1 : Number(current.page || 1) - 1;
      if (nextPage < 1) return;
      marketingState.audience = await api('/api/marketing/audience/preview', { method: 'POST', body: marketingAudiencePayload({ page: nextPage, pageSize: current.pageSize }) });
      marketingState.preflight = null;
      $('#mkt-audience-result').innerHTML = marketingAudienceHtml(marketingState.audience);
      bindAudiencePagination();
    });
  });
}

function marketingPreflightHtml(preflight) {
  if (!preflight) return '<div class="empty">لم يُشغّل ما قبل الإرسال بعد</div>';
  const blockers = preflight.readiness?.blockers || [];
  const channel = preflight.channel || {};
  const excludedSample = Array.isArray(preflight.excludedSample) ? preflight.excludedSample : [];
  return `<div class="note ${preflight.readiness?.ready ? '' : 'danger'}"><strong>${preflight.readiness?.ready ? 'جاهز للمراجعة' : 'غير جاهز'}</strong> · القناة: ${esc(marketingChannelLabel(channel))} · ${esc(marketingChannelStatusLabel(channel.status))} · مؤهلون: ${esc(preflight.eligibleCount ?? 0)} · مستبعدون: ${esc(preflight.excludedCount ?? 0)}
    ${blockers.length ? `<br><span class="small">الموانع: ${esc(blockers.map(marketingReasonLabel).join('، '))}</span>` : ''}
    ${marketingChannelRequirementsHtml(channel)}</div>
    <dl class="kv"><dt>الجمهور المطابق</dt><dd>${esc(preflight.audience?.matchingTotal ?? preflight.audience?.total ?? 0)} · في الصفحة ${esc(preflight.audience?.pageCount ?? preflight.audience?.total ?? 0)} (مسجلون ${esc(preflight.audience?.registered ?? 0)} · ضيوف ${esc(preflight.audience?.guests ?? 0)})</dd>
    <dt>حالة البيانات</dt><dd>${marketingDataStatusDetail(preflight.audience?.dataStatus || preflight.audience?.provenance?.data_status || 'unverified')}</dd>
    <dt>مصدر البيانات</dt><dd>${esc(preflight.audience?.source || '—')}${preflight.audience?.provenance?.source_reference ? ` · ${esc(preflight.audience.provenance.source_reference)}` : ''}</dd>
    <dt>الاستبعادات</dt><dd>${esc(Object.entries(preflight.excluded || {}).map(([key, value]) => `${marketingReasonLabel(key)}: ${value}`).join(' · ') || 'لا يوجد')}</dd>
    <dt>الموافقات</dt><dd>${esc(Object.entries(preflight.consent || {}).map(([key, value]) => `${key}: ${value}`).join(' · '))}</dd>
    <dt>متغيرات مفقودة</dt><dd>${esc((preflight.preview?.missingVariables || []).join('، ') || 'لا يوجد')}</dd></dl>
    <div class="table-wrap"><table><thead><tr><th>المعاينة</th><th>المستلم</th><th>الحالة</th></tr></thead><tbody>
    ${(preflight.preview?.items || []).slice(0, 20).map((item) => `<tr><td class="dialogue-copy">${esc(item.content)}</td><td>${esc(item.name || item.customerKey)}</td><td>${item.eligible ? 'مؤهل' : 'مستبعد'}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">لا معاينات</td></tr>'}
    </tbody></table></div>
    ${excludedSample.length ? `<h4>المستبعدون وأسبابهم</h4><div class="table-wrap"><table><thead><tr><th>المستلم</th><th>سبب الاستبعاد</th><th>تفاصيل</th></tr></thead><tbody>${excludedSample.slice(0, 50).map((item) => `<tr><td>${esc(item.customerKey)}</td><td>${esc(marketingReasonLabel(item.reason))}</td><td>${esc((item.detail || '').split(',').map((reason) => marketingReasonLabel(reason.trim())).join('، ') || '—')}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
}

function marketingTaskHtml(task) {
  const mode = task.mode === 'live' ? 'Live' : task.mode === 'mock' ? 'Mock' : 'Dry Run';
  const counts = (task.recipients || []).reduce((acc, recipient) => { acc[recipient.status] = (acc[recipient.status] || 0) + 1; return acc; }, {});
  return `<div class="approval-card"><div class="approval-title">مهمة تسويق #${esc(task.id)} · ${esc(MARKETING_SERVICE_LABELS[task.serviceType] || task.serviceType)}</div>
    <dl class="kv"><dt>القناة</dt><dd>${esc(task.channel)}</dd><dt>الوضع</dt><dd>${esc(mode)}</dd><dt>الحالة</dt><dd>${esc(MARKETING_STATUS_LABELS[task.status] || task.status)}</dd>
    <dt>الموافقة</dt><dd>${esc(task.approvalStatus)} ${task.approvedAt ? `· ${esc(fmt(task.approvedAt))}` : ''}</dd><dt>تأكيد Live</dt><dd>${task.liveConfirmedAt ? esc(fmt(task.liveConfirmedAt)) : 'لم يسجل'}</dd>
    <dt>المستلمون</dt><dd>${esc(Object.entries(counts).map(([key, value]) => `${key}: ${value}`).join(' · ') || '0')}</dd><dt>الجدولة</dt><dd>${task.scheduledAt ? esc(fmt(task.scheduledAt)) : '—'}</dd></dl>
    <div class="note danger">الموافقة لا ترسل. Live يتطلب تأكيدًا مستقلًا. قبول المزود ليس إثبات تسليم.</div>
    <div class="approval-actions">
      <button class="btn sm primary" data-mkt-approve="${esc(task.id)}" ${task.approvalStatus === 'approved' ? 'disabled' : ''}>موافقة</button>
      <button class="btn sm" data-mkt-confirm="${esc(task.id)}" ${task.mode !== 'live' || task.approvalStatus !== 'approved' ? 'disabled' : ''}>تأكيد Live</button>
      <button class="btn sm" data-mkt-queue="${esc(task.id)}" ${task.approvalStatus !== 'approved' ? 'disabled' : ''}>تنفيذ الآن</button>
      <button class="btn sm" data-mkt-schedule="${esc(task.id)}" ${task.approvalStatus !== 'approved' ? 'disabled' : ''}>جدولة</button>
      <button class="btn sm danger" data-mkt-cancel="${esc(task.id)}" ${['cancelled', 'completed'].includes(task.status) ? 'disabled' : ''}>إلغاء</button>
      ${task.status === 'failed' ? `<button class="btn sm" data-mkt-retry="${esc(task.id)}">إعادة المحاولة</button>` : ''}
    </div></div>`;
}


function marketingAiPlanHtml(plan) {
  if (!plan) return '<div class="empty">لا خطة محددة</div>';
  const product = plan.product?.product;
  const content = plan.content?.content || {};
  const audience = plan.audience || {};
  const channel = plan.channel || {};
  const missing = plan.missing || [];
  const warnings = plan.warnings || [];
  const state = plan.state || 'draft';
  const canApprove = state === 'awaiting_approval';
  const canConfirmLive = plan.mode === 'live' && state === 'approved' && !plan.liveConfirmedAt;
  const canExecute = state === 'approved' && (plan.mode !== 'live' || Boolean(plan.liveConfirmedAt));
  const canCancel = !['executing', 'completed', 'cancelled'].includes(state);
  return `<div class="approval-card">
    <div class="approval-title">خطة تسويق ذكية #${esc(plan.id)} · ${esc(MARKETING_AI_STATE_LABELS[state] || state)} · ${plan.mode === 'live' ? 'Live' : 'Dry Run'}</div>
    <dl class="kv">
      <dt>الهدف</dt><dd>${esc(plan.goal || plan.summary || '—')}</dd>
      <dt>القناة</dt><dd>${esc(marketingChannelLabel(channel))} · ${esc(marketingChannelStatusLabel(channel.status))}</dd>
      <dt>الجمهور</dt><dd>${esc(audience.label || '—')} · مؤهل ${esc(audience.eligibleCount ?? 0)}</dd>
      <dt>المنتج</dt><dd>${esc(product?.name || '—')} ${product ? `· ${esc(product.priceLabel || product.price || '')} · مخزون ${esc(product.stock ?? '—')}` : ''}</dd>
      <dt>المحتوى</dt><dd class="dialogue-copy">${esc(content.body || content.text || '—')}</dd>
      <dt>الاعتماد</dt><dd>${plan.approvedAt ? 'اعتماد الخطة ✓' : 'اعتماد الخطة —'} · ${plan.contentApprovedAt ? 'اعتماد المحتوى ✓' : 'اعتماد المحتوى —'}${plan.liveConfirmedAt ? ' · تأكيد Live ✓' : ''}</dd>
      <dt>البصمة</dt><dd dir="ltr" class="small">${esc(plan.approvalFingerprint || '—')}</dd>
    </dl>
    ${missing.length ? `<div class="note danger">ينقص: ${esc(missing.join('، '))}</div>` : ''}
    ${warnings.length ? `<div class="note">${esc(warnings.join(' · '))}</div>` : ''}
    ${plan.result?.taskId ? `<div class="note">مهمة الحملات: #${esc(plan.result.taskId)} · ${esc(plan.result.note || '')}</div>` : ''}
    <div class="approval-actions">
      <button class="btn sm" data-mai-action="submit" data-mai-id="${esc(plan.id)}" ${state !== 'ready_for_review' ? 'disabled' : ''}>إرسال للاعتماد</button>
      <button class="btn sm primary" data-mai-action="approve" data-mai-id="${esc(plan.id)}" ${!canApprove ? 'disabled' : ''}>اعتماد الخطة</button>
      <button class="btn sm primary" data-mai-action="approve-content" data-mai-id="${esc(plan.id)}" ${!canApprove ? 'disabled' : ''}>اعتماد المحتوى</button>
      <button class="btn sm" data-mai-action="confirm-live" data-mai-id="${esc(plan.id)}" ${!canConfirmLive ? 'disabled' : ''}>تأكيد Live</button>
      <button class="btn sm primary" data-mai-action="execute" data-mai-id="${esc(plan.id)}" ${!canExecute ? 'disabled' : ''}>تنفيذ</button>
      <button class="btn sm" data-mai-action="sync" data-mai-id="${esc(plan.id)}" ${!['executing', 'completed', 'failed'].includes(state) ? 'disabled' : ''}>مزامنة</button>
      <button class="btn sm" data-mai-action="clone" data-mai-id="${esc(plan.id)}">نسخ</button>
      <button class="btn sm danger" data-mai-action="cancel" data-mai-id="${esc(plan.id)}" ${!canCancel ? 'disabled' : ''}>إلغاء</button>
    </div>
    <div class="note small">الذكاء الاصطناعي لا يعتمد ولا يرسل. Live يحتاج اعتماد الخطة + اعتماد المحتوى + تأكيدًا مستقلًا. القبول لا يعني التسليم.</div>
  </div>`;
}

function marketingAiHtml() {
  const ai = marketingState.ai || {};
  const capabilities = ai.capabilities;
  const performance = ai.performance;
  const plans = Array.isArray(ai.plans) ? ai.plans : [];
  const perfHtml = performance?.available === false
    ? `<div class="note danger">أداء المبيعات غير متاح: ${esc(performance.reason || '')}</div>`
    : `<div class="grid cards">
        <div class="card stat"><div><div class="num">${esc(performance?.orders ?? '—')}</div><div class="lbl">طلبات آخر 7 أيام</div></div><div class="ico">🧾</div></div>
        <div class="card stat"><div><div class="num">${esc(performance?.revenue ?? '—')}</div><div class="lbl">إيراد ${esc(performance?.currency || '')}</div></div><div class="ico">💰</div></div>
        <div class="card stat"><div><div class="num">${esc(performance?.aov == null ? '—' : Math.round(performance.aov))}</div><div class="lbl">متوسط الطلب</div></div><div class="ico">📊</div></div>
      </div>`;
  return `<div class="card"><h3>محرك التسويق بالذكاء الاصطناعي</h3>
    <div class="note">${esc(capabilities?.engine || 'Marketing AI Engine')} · ${capabilities ? 'الحد الأقصى للمستلمين: ' + esc(capabilities.limits?.maxRecipients ?? '—') + ' · الوضع الافتراضي: ' + esc(capabilities.limits?.defaultMode ?? '—') : 'تعذر تحميل القدرات'}</div>
    <label class="field" style="margin-top:10px">اطلب حملة بالعربية<textarea id="mai-text" rows="3" placeholder="مثال: جهز حملة تسويق SMS للعملاء المسجلين لزيادة المبيعات على منتج عطر"></textarea></label>
    <div class="toolbar" style="margin-top:10px"><button class="btn primary" id="mai-create">إنشاء خطة</button></div>
    <div class="note small" style="margin-top:8px">المحرك يقرأ الجمهور والأسعار والمخزون من Laravel. لا يرسل ولا يعتمد. أي تغيّر في Laravel يُبطل الاعتماد.</div>
    ${perfHtml}
    <h4>الخطط</h4>
    <div>${plans.map(marketingAiPlanHtml).join('') || '<div class="empty">لا خطط بعد</div>'}</div>
  </div>`;
}

function marketingStatusBadge(status) {
  const labels = { verified: 'مؤكد', confirmed: 'مؤكد', estimated: 'تقديري', unverified: 'غير متحقق', unavailable: 'غير متاح', stale: 'قديم', failed: 'فشل', pending_confirmation: 'بانتظار التأكيد' };
  const normalized = marketingDataStatus(status);
  return `<span class="badge ${normalized === 'verified' || normalized === 'confirmed' ? 'ok' : normalized === 'failed' || normalized === 'unavailable' ? 'error' : ''}">${esc(labels[normalized] || normalized || '—')}</span>`;
}

function marketingDataStatusDetail(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return marketingStatusBadge(value || 'unverified');
  const parts = Object.entries(value)
    .filter(([, count]) => Number(count) > 0)
    .map(([status, count]) => `${marketingStatusBadge(status)} ${esc(count)}`);
  return parts.join(' · ') || marketingStatusBadge('unverified');
}

/* ---- shared customer/product pickers (quick send, campaigns, reminders) ---- */

marketingState.pickers = marketingState.pickers || {};
marketingState.products = marketingState.products || {};
marketingState.quick = marketingState.quick || { recipientMode: 'single', preview: null, result: null, log: [], acknowledgeDataStatus: false };

const QUICK_STATUS_LABELS = { sending: 'جارٍ الإرسال', awaiting_channel: 'بانتظار الهاتف', completed: 'مكتملة', partially_succeeded: 'نجاح جزئي', failed: 'فشل', uncertain: 'غير مؤكدة', cancelled: 'ملغاة', dry_run: 'Dry Run' };
const QUICK_RESULT_LABELS = { pending: 'لم تُرسل بعد', queued: 'في طابور الهاتف', accepted: 'قبله المزود — ليس وصولًا', sent: 'أرسله الهاتف', failed: 'فشل', uncertain: 'غير مؤكد', not_sent: 'لم يُرسل (مستبعد)', dry_run: 'Dry Run' };
const QUICK_REASON_LABELS = {
  phone_invalid: 'هاتف غير صالح أو مفقود', opted_out: 'انسحب العميل من الاستلام', channel_not_available: 'القناة غير متاحة لهذا العميل',
  channel_not_configured: 'القناة غير مهيأة', channel_preview_only: 'القناة في وضع المعاينة فقط؛ الإرسال الحي غير مفعّل',
  no_eligible_recipients: 'لا يوجد مستلم مؤهل', whatsapp_template_required: 'واتساب التسويقي يتطلب قالبًا معتمدًا', guest_not_fcm: 'الضيف غير مسجل في التطبيق',
  fcm_target_missing: 'لا يوجد جهاز مسجل للعميل', fcm_ineligible: 'العميل غير مؤهل لإشعارات التطبيق', product_inactive: 'المنتج غير نشط',
  phone_not_allowed: 'الرقم غير مسموح به من مزود القناة',
  audience_truncated: 'الجمهور أكبر من الحد المسموح؛ ضيّق الشروط',
  audience_data_unverified: 'بيانات الجمهور غير متحقق منها', audience_data_estimated: 'بيانات الجمهور تقديرية',
  audience_data_stale: 'بيانات الجمهور قديمة', audience_data_unavailable: 'بيانات الجمهور غير متاحة',
  audience_data_failed: 'فشل مصدر بيانات الجمهور', audience_data_pending_confirmation: 'بيانات الجمهور بانتظار التأكيد',
  whatsapp_template_mapping_required: 'اربط متغيرات قالب WhatsApp بقالب محفوظ مطابق قبل الإرسال',
  missing_variables: 'توجد متغيرات بلا قيم لبعض المستلمين',
  data_estimated: 'بيانات تقديرية', data_unverified: 'بيانات غير متحقق منها', data_stale: 'بيانات قديمة', data_unavailable: 'بيانات غير متاحة', data_pending_confirmation: 'بانتظار تأكيد البيانات'
};

function marketingReasonLabel(reason) {
  if (!reason) return '—';
  if (QUICK_REASON_LABELS[reason]) return QUICK_REASON_LABELS[reason];
  if (String(reason).startsWith('audience_data_')) return `حالة بيانات الجمهور: ${String(reason).slice('audience_data_'.length)}`;
  if (String(reason).startsWith('data_')) return `حالة البيانات: ${String(reason).slice(5)}`;
  return String(reason);
}

function pickerItems(id) { return Array.isArray(marketingState.pickers[id]) ? marketingState.pickers[id] : []; }

function pickerSelection(id) {
  const items = pickerItems(id);
  return {
    customerIds: [...new Set(items.map((item) => Number(item.customerId)).filter((value) => Number.isSafeInteger(value) && value > 0))],
    customerKeys: items.map((item) => item.key).filter(Boolean)
  };
}

function customerPickerSelectedHtml(id) {
  const items = pickerItems(id);
  return items.length
    ? `<div class="toolbar" style="flex-wrap:wrap;margin-top:8px">${items.map((item) => `<span class="badge ok">${esc(item.name || item.key)} · <span dir="ltr">${esc(item.phone || '—')}</span> <button class="btn sm" data-picker-remove="${esc(id)}" data-key="${esc(item.key)}">إزالة</button></span>`).join('')}</div>`
    : '<div class="small muted" style="margin-top:6px">لم يُختر عميل بعد.</div>';
}

function customerPickerHtml(id, { single = false, hint = '' } = {}) {
  return `<div class="picker" data-picker="${esc(id)}">
    <div class="small muted">${esc(single ? 'اختر عميلًا واحدًا من بيانات Laravel الحقيقية.' : 'اختر عميلًا أو أكثر من بيانات Laravel الحقيقية.')}${hint ? ` ${esc(hint)}` : ''}</div>
    <div class="toolbar" style="margin-top:6px"><input id="${esc(id)}-search" placeholder="اسم العميل أو رقم الهاتف" style="flex:1"><button class="btn sm" data-picker-search="${esc(id)}" data-single="${single ? '1' : '0'}">بحث في العملاء</button></div>
    <div id="${esc(id)}-results"></div><div id="${esc(id)}-selected">${customerPickerSelectedHtml(id)}</div></div>`;
}

function customerPickerResultsHtml(id, audience, single) {
  const items = Array.isArray(audience?.items) ? audience.items : [];
  if (!items.length) return '<div class="empty" style="margin-top:6px">لا عملاء مطابقون في Laravel</div>';
  return `<div class="table-wrap" style="margin-top:8px"><table><thead><tr><th>العميل</th><th>الهاتف</th><th>الطلبات</th><th>البيانات</th><th></th></tr></thead><tbody>${items.slice(0, 25).map((item) => `<tr><td>${esc(item.name || item.customerKey)}${item.isGuest ? ' (ضيف)' : ''}</td><td dir="ltr">${esc(item.phone || '—')}</td><td>${esc(item.metrics?.ordersCount ?? 0)}</td><td>${marketingStatusBadge(item.provenance?.data_status)}</td><td><button class="btn sm" data-picker-add="${esc(id)}" data-single="${single ? '1' : '0'}" data-key="${esc(item.customerKey)}" data-id="${esc(item.customerId ?? '')}" data-name="${esc(item.name || '')}" data-phone="${esc(item.phone || '')}">إضافة</button></td></tr>`).join('')}</tbody></table></div>`;
}

function bindCustomerPickers() {
  $$('[data-picker-search]').forEach((button) => {
    button.onclick = guard(async () => {
      const id = button.dataset.pickerSearch;
      const single = button.dataset.single === '1';
      const search = $(`#${id}-search`)?.value.trim() || '';
      const resultsNode = $(`#${id}-results`);
      try {
        const audience = await api('/api/marketing/audience/preview', { method: 'POST', body: { mode: 'all', limit: 25, pageSize: 25, filters: { search: search || undefined } } });
        if (resultsNode) resultsNode.innerHTML = customerPickerResultsHtml(id, audience, single);
      } catch (error) {
        // فشل البحث (مثلًا سر الجسر غير مضبوط) يجب أن يظهر في مكانه، لا يختفي بصمت.
        if (resultsNode) resultsNode.innerHTML = `<div class="note danger">تعذّر البحث عن العملاء: ${esc(error.message)}<br><span class="small">تأكد من تهيئة اتصال المتجر (الجسر) في الإعدادات، ثم أعد البحث.</span></div>`;
        throw error;
      }
      bindCustomerPickers();
    });
  });
  $$('[data-picker-add]').forEach((button) => {
    button.onclick = () => {
      const id = button.dataset.pickerAdd;
      const item = { key: button.dataset.key, customerId: Number(button.dataset.id) || null, name: button.dataset.name, phone: button.dataset.phone };
      if (!item.key) return;
      const kept = button.dataset.single === '1' ? [] : pickerItems(id).filter((entry) => entry.key !== item.key);
      marketingState.pickers[id] = [...kept, item];
      $(`#${id}-selected`).innerHTML = customerPickerSelectedHtml(id);
      bindCustomerPickers();
    };
  });
  $$('[data-picker-remove]').forEach((button) => {
    button.onclick = () => {
      const id = button.dataset.pickerRemove;
      marketingState.pickers[id] = pickerItems(id).filter((entry) => entry.key !== button.dataset.key);
      $(`#${id}-selected`).innerHTML = customerPickerSelectedHtml(id);
      bindCustomerPickers();
    };
  });
}

function productPickerSelectedHtml(id) {
  const product = marketingState.products[id];
  if (!product) return '<div class="small muted" style="margin-top:6px">لم يُختر منتج بعد.</div>';
  return `<div class="note" style="margin-top:8px"><strong>${esc(product.name)}</strong> · المعرّف ${esc(product.id)} · السعر ${esc(product.unit_price_formatted || money(product.unit_price))} · المخزون ${esc(product.current_stock ?? '—')} · ${esc(product.status || '—')}<br><span class="small muted">من المتجر الحقيقي: products.get:${esc(product.id)}</span> <button class="btn sm" data-product-clear="${esc(id)}">تغيير</button></div>`;
}

function productPickerHtml(id, { label = 'منتج من المتجر' } = {}) {
  return `<div class="picker" data-product-picker="${esc(id)}"><div class="small muted">${esc(label)} — يُبحث ويُختار من قائمة المنتجات الحقيقية؛ لا يُكتب المعرّف يدويًا.</div>
    <div class="toolbar" style="margin-top:6px"><input id="${esc(id)}-product-search" placeholder="اسم المنتج أو جزء منه" style="flex:1"><button class="btn sm" data-product-search="${esc(id)}">بحث في المنتجات</button></div>
    <div id="${esc(id)}-product-results"></div><div id="${esc(id)}-product-selected">${productPickerSelectedHtml(id)}</div></div>`;
}

function bindProductPickers() {
  $$('[data-product-search]').forEach((button) => {
    button.onclick = guard(async () => {
      const id = button.dataset.productSearch;
      const query = $(`#${id}-product-search`)?.value.trim();
      if (!query) throw new Error('اكتب اسم المنتج للبحث');
      const data = await api(`/api/store/products/search?q=${encodeURIComponent(query)}&limit=10`);
      const products = Array.isArray(data?.products) ? data.products : Array.isArray(data?.items) ? data.items : [];
      marketingState.products[`${id}Results`] = products;
      $(`#${id}-product-results`).innerHTML = products.length
        ? `<div class="table-wrap" style="margin-top:8px"><table><thead><tr><th>المنتج</th><th>السعر</th><th>المخزون</th><th>الحالة</th><th></th></tr></thead><tbody>${products.slice(0, 10).map((product) => `<tr><td>${esc(product.name)}<br><span class="small muted">#${esc(product.id)}</span></td><td>${esc(product.unit_price_formatted || product.unit_price)}</td><td>${esc(product.current_stock ?? '—')}</td><td>${esc(product.status || '—')}</td><td><button class="btn sm" data-product-pick="${esc(id)}" data-pid="${esc(product.id)}">اختيار</button></td></tr>`).join('')}</tbody></table></div>`
        : '<div class="empty" style="margin-top:6px">لا منتجات مطابقة في المتجر</div>';
      bindProductPickers();
    });
  });
  $$('[data-product-pick]').forEach((button) => {
    button.onclick = () => {
      const id = button.dataset.productPick;
      const product = (marketingState.products[`${id}Results`] || []).find((item) => String(item.id) === String(button.dataset.pid));
      if (!product) return;
      marketingState.products[id] = product;
      $(`#${id}-product-selected`).innerHTML = productPickerSelectedHtml(id);
      bindProductPickers();
    };
  });
  $$('[data-product-clear]').forEach((button) => {
    button.onclick = () => {
      const id = button.dataset.productClear;
      marketingState.products[id] = null;
      $(`#${id}-product-selected`).innerHTML = productPickerSelectedHtml(id);
      bindProductPickers();
    };
  });
}

/* ---- quick send: channel → recipients → message → preview → approval → direct send → results ---- */

const QUICK_RECIPIENT_MODES = [['single', 'عميل واحد'], ['selected', 'عدة عملاء مختارون يدويًا'], ['group', 'مجموعة محفوظة'], ['segment', 'شريحة ديناميكية بشروطها'], ['product_buyers', 'مشترو منتج محدد']];

function quickRecipientsHtml(mode) {
  if (mode === 'group') {
    return `<select id="qs-group"><option value="">اختر مجموعة محفوظة</option>${marketingState.groups.map((group) => `<option value="${esc(group.id)}">${esc(group.name)} (${group.kind === 'static' ? 'ثابتة' : 'ديناميكية'})</option>`).join('')}</select>
      ${marketingState.groups.length ? '' : '<div class="small muted" style="margin-top:6px">لا مجموعات محفوظة؛ أنشئها من تبويب «الجمهور والمجموعات».</div>'}`;
  }
  if (mode === 'segment') {
    return `<div class="form-grid"><label class="field">الشريحة<select id="qs-segment">${marketingState.segments.map((segment) => `<option value="${esc(segment.id)}">${esc(segment.name)}</option>`).join('')}</select></label>
      <label class="field">حد الطلبات الأدنى<input id="qs-orders-min" type="number" min="0"></label>
      <label class="field">حد الإنفاق الأدنى<input id="qs-spend-min" type="number" min="0"></label>
      <label class="field">نشط خلال أيام<input id="qs-last-days" type="number" min="1"></label></div>
      <label class="field" style="margin-top:8px">شروط إضافية (AND/OR JSON)<textarea id="qs-rules" rows="2" dir="ltr"></textarea></label>
      <div class="small muted" style="margin-top:6px">تُحل الشريحة إلى مستلمين فعليين من Laravel لحظة الإرسال؛ لا تُحفظ نسخة من الجمهور الناتج.</div>`;
  }
  if (mode === 'product_buyers') return productPickerHtml('qsBuyers', { label: 'المنتج الذي اشترى منه المستلمون' });
  return customerPickerHtml('qs', { single: mode === 'single' });
}

function quickSendHtml() {
  const state = marketingState.quick;
  const mode = state.recipientMode || 'single';
  return `<div class="card"><h3>إرسال سريع مباشر</h3>
    <p class="small muted">يُحل المستلمون من بيانات Laravel الحقيقية لحظة الإرسال. لا يُنشأ جمهور محفوظ ولا حملة ولا مهمة تسويق؛ يُحفظ سجل تشغيلي مستقل بالنتائج فقط. قبول المزود ليس دليل وصول، والفشل لا يُعاد تلقائيًا.</p>
    <h4>1. القناة</h4>
    <div class="form-grid">
      <label class="field">القناة<select id="qs-channel">${marketingChannelOptions()}</select></label>
      <label class="field">الحساب<select id="qs-account">${marketingAccountOptions(marketingState.channels[0]?.code)}</select></label>
      <label class="field">وضع التنفيذ<select id="qs-run-mode"><option value="live">Live — إرسال حقيقي الآن</option><option value="dry_run">Dry Run — سجل فقط بلا إرسال</option></select></label>
    </div>
    <h4 style="margin-top:14px">2. المستلمون</h4>
    <label class="field">طريقة التحديد<select id="qs-recipient-mode">${QUICK_RECIPIENT_MODES.map(([value, label]) => `<option value="${value}" ${value === mode ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
    <div id="qs-recipients" style="margin-top:8px">${quickRecipientsHtml(mode)}</div>
    <h4 style="margin-top:14px">3. الرسالة أو القالب</h4>
    <div class="form-grid">
      <label class="field">قالب محفوظ (اختياري)<select id="qs-template"><option value="">بدون قالب</option>${marketingState.templates.filter((template) => !template.status || template.status === 'active').map((template) => `<option value="${esc(template.templateKey)}">${esc(template.name)} (${esc(template.channel)})</option>`).join('')}</select></label>
      <label class="field">عنوان FCM<input id="qs-title" maxlength="120"></label>
      <label class="field">اسم قالب واتساب المعتمد<input id="qs-template-name" placeholder="مطلوب لواتساب التسويقي"></label>
      <label class="field">لغة القالب<input id="qs-language" value="ar"></label>
      <label class="field">ربط الرسالة بمنتج حقيقي<select id="qs-product-link"><option value="message">لا — رسالة عامة</option><option value="product">نعم — رسالة مرتبطة بمنتج</option></select></label>
    </div>
    <p class="small muted">إذا احتوى قالب WhatsApp على متغيرات، اختر قالبًا محفوظًا مطابقًا لنصه؛ ستُعرض وتُرسل قيم كل متغير لكل مستلم. اسم القالب واعتماده لدى Meta يحتاجان التحقق من إعدادات WhatsApp الخارجية.</p>
    <label class="field" style="margin-top:8px">نص الرسالة<textarea id="qs-body" rows="4" maxlength="4096" placeholder="مرحبًا {{name}}، {{product_name}}..."></textarea></label>
    <div id="qs-product" style="margin-top:10px;display:none">${productPickerHtml('qs', { label: 'المنتج المرتبط بالرسالة' })}</div>
    <div class="toolbar" style="margin-top:12px"><button class="btn primary" id="qs-preview-btn">إرسال فوري الآن</button><button class="btn" id="qs-only-preview-btn">معاينة فقط</button><span class="small muted">«معاينة فقط» تعرض جاهزية القناة والمستلمين دون إرسال أي شيء. «إرسال فوري الآن» يُحلّ المستلمون ويُرسَل مباشرة بلا موافقة منفصلة. النتائج تظهر أدناه وفي السجل.</span></div>
    <div id="qs-preview" style="margin-top:12px">${quickPreviewHtml(state.preview)}</div>
    <div id="qs-result" style="margin-top:12px">${quickResultHtml(state.result)}</div>
  </div>
  <div class="card" style="margin-top:16px"><h3>سجل عمليات الإرسال السريع</h3>
    <p class="small muted">سجل تدقيق ونتائج فقط: القناة ونوع الإرسال والوقت والمنفّذ ونص الرسالة والقالب والمستلمون ومراجع سجلاتهم ونتيجة كل مستلم. ليس جمهورًا محفوظًا ولا مجموعة.</p>
    <div id="qs-log">${quickLogHtml()}</div>
  </div>`;
}

function quickPreviewHtml(preview) {
  if (!preview) return '<div class="empty">لم تُشغَّل المعاينة بعد</div>';
  const blockers = preview.readiness?.blockers || [];
  const excludedEntries = Object.entries(preview.excluded || {});
  const channel = preview.channel || {};
  const dataStatus = preview.audience?.dataStatus || preview.audience?.provenance?.data_status || 'unverified';
  const dataSource = preview.selection?.source || preview.audience?.provenance?.source_system || 'Laravel';
  return `<div class="note ${preview.readiness?.ready ? '' : 'danger'}"><strong>${preview.readiness?.ready ? 'جاهزة للإرسال' : 'غير جاهزة'}</strong> · القناة: ${esc(marketingChannelLabel(channel))} · ${esc(marketingChannelStatusLabel(channel.status))} · نوع الإرسال: ${preview.sendType === 'product' ? 'مرتبط بمنتج' : 'رسالة عامة'}${preview.product ? ` · المنتج: ${esc(preview.product.name)} (#${esc(preview.product.id)})` : ''}
    ${preview.template ? ` · القالب: ${esc(preview.template.name)}` : ''}<br>
    المستلمون المقبولون: <strong>${esc(preview.eligibleCount)}</strong> · المستبعدون: <strong>${esc(preview.excludedCount)}</strong> · طريقة الاختيار: ${esc(preview.selection?.label || '')} · المصدر: ${esc(dataSource)} · حالة البيانات: ${marketingDataStatusDetail(dataStatus)}
    ${blockers.length ? `<br><span class="small">الموانع: ${esc(blockers.map(marketingReasonLabel).join('، '))}</span>` : ''}
    ${marketingChannelRequirementsHtml(channel)}
    ${preview.audience?.rulesAppliedLocally ? '<br><span class="small muted">شروط AND/OR طُبّقت محليًا على صفوف Laravel.</span>' : ''}
    ${preview.readiness?.requiresDataAcknowledgement ? `<div class="note danger" style="margin-top:8px">بيانات المصدر غير متحقق منها (${esc((preview.readiness.dataStatusBlockers || []).map(marketingReasonLabel).join('، '))})، لذلك استُبعد كل المستلمين. أقرّ أدناه لإعادة المعاينة مع اعتبارهم مؤهلين، ويُسجل الإقرار مع العملية.
      <label class="check" style="display:flex;gap:8px;align-items:center;margin-top:6px"><input type="checkbox" id="qs-data-ack"> أقرّ بالإرسال رغم أن بيانات المصدر غير متحقق منها، وأتحمل مسؤولية الإرسال إلى هذه المستلمين.</label></div>` : ''}
    ${preview.fcmVariablesRaw ? '<div class="note" style="margin-top:8px">إشعار FCM يُرسل دفعة واحدة؛ المتغيرات {{...}} تُرسل كما كُتبت دون استبدال لكل عميل.</div>' : ''}
    ${preview.readiness?.dataStatusAcknowledged ? '<div class="note" style="margin-top:8px">أُقِرّ باستخدام بيانات غير متحقق منها؛ سيُحفظ الإقرار في سجل العملية.</div>' : ''}
    <br><span class="small muted">المطابق من Laravel: ${esc(preview.audience?.total ?? 0)} · ${preview.mode === 'live' ? 'إرسال حقيقي' : 'Dry Run بلا إرسال'} · لم يُرسل شيء بعد</span></div>
    <dl class="kv"><dt>أسباب الاستبعاد</dt><dd>${esc(excludedEntries.map(([key, value]) => `${marketingReasonLabel(key)}: ${value}`).join(' · ') || 'لا يوجد')}</dd>
    <dt>متغيرات مفقودة</dt><dd>${esc((preview.preview?.missingVariables || []).join('، ') || 'لا يوجد')}</dd></dl>
    ${(preview.preview?.items || []).length ? `<h4>معاينة الرسالة بعد الاستبدال</h4><div class="table-wrap"><table><thead><tr><th>النص</th><th>معاملات القالب</th><th>المستلم</th></tr></thead><tbody>${preview.preview.items.slice(0, 10).map((item) => `<tr><td class="dialogue-copy">${esc(item.content)}</td><td class="small">${esc((item.templateComponents || []).flatMap((component) => (component.parameters || []).map((parameter) => parameter.text)).join(' · ') || '—')}</td><td>${esc(item.name || item.customerKey)}</td></tr>`).join('')}</tbody></table></div>` : ''}
    ${(preview.excludedItems || []).length ? `<h4>المستبعدون وأسبابهم</h4><div class="table-wrap"><table><thead><tr><th>المستلم</th><th>الهاتف</th><th>سبب الاستبعاد</th><th>تفاصيل</th></tr></thead><tbody>${preview.excludedItems.slice(0, 50).map((item) => `<tr><td>${esc(item.name || item.customerKey)}</td><td dir="ltr">${esc(item.phone || '—')}</td><td>${esc(marketingReasonLabel(item.reason))}</td><td>${esc((item.detail || '').split(',').map((reason) => marketingReasonLabel(reason.trim())).join('، ') || '—')}</td></tr>`).join('')}</tbody></table></div>` : ''}
    <div class="small muted" style="margin-top:10px">للإرسال: اضغط زر «إرسال فوري الآن» أعلاه — يُرسل مباشرة دون موافقة منفصلة.</div>`;
}

function quickResultHtml(send, deduplicated = false) {
  if (!send) return '';
  const counts = send.counts || {};
  const rows = Array.isArray(send.recipients) ? send.recipients : [];
  const refs = (row) => [row.providerMessageId, row.providerRefs?.commandId ? `أمر:${row.providerRefs.commandId}` : '', row.providerRefs?.deviceId ? `جهاز:${row.providerRefs.deviceId}` : ''].filter(Boolean).join(' · ') || '—';
  return `<div class="approval-card"><div class="approval-title">عملية الإرسال السريع #${esc(send.id)} · ${esc(QUICK_STATUS_LABELS[send.status] || send.statusLabel || send.status)}</div>
    ${deduplicated ? '<div class="note">طلب مكرر: أُعيد سجل العملية نفسها دون إرسال جديد (حماية idempotency).</div>' : ''}
    <dl class="kv"><dt>معرّف العملية</dt><dd dir="ltr">${esc(send.operationId)}</dd>
    <dt>القناة ونوع الإرسال</dt><dd>${esc(send.channel)} · ${send.sendType === 'product' ? `مرتبط بمنتج ${esc(send.product?.name || '')} (#${esc(send.productId)})` : 'رسالة عامة'} · ${send.mode === 'live' ? 'Live' : 'Dry Run'}</dd>
    <dt>الوقت والمنفّذ</dt><dd>${esc(fmt(send.createdAt))} · الموافقة ${esc(fmt(send.approvedAt))} · المنفّذ ${fcmEmployee(send.approvedBy ?? send.createdBy)}</dd>
    <dt>المستلمون</dt><dd>مقبولون ${esc(counts.eligible ?? 0)} · مستبعدون ${esc(counts.excluded ?? 0)} · أرسله الهاتف ${esc(counts.sent ?? 0)} · قبله المزود ${esc(counts.accepted ?? 0)} · في الطابور ${esc(counts.queued ?? 0)} · فشل ${esc(counts.failed ?? 0)} · غير مؤكد ${esc(counts.uncertain ?? 0)} · لم يُرسل ${esc(counts.notSent ?? counts.not_sent ?? 0)} · Dry Run ${esc(counts.dryRun ?? counts.dry_run ?? 0)}</dd>
    <dt>طريقة التحديد</dt><dd>${esc(send.selectionLabel || send.selection?.mode || '—')}</dd>
    <dt>القالب والمتغيرات</dt><dd>${esc(send.template?.key || 'بدون قالب')} · ${esc((send.template?.variables || []).join('، ') || '—')}</dd>
    <dt>نص الرسالة</dt><dd class="dialogue-copy">${esc(send.messageText || '')}</dd></dl>
    <div class="note small">${esc(send.result?.deliveryNote || 'قبول المزود لا يعني وصول الرسالة. لا إعادة إرسال تلقائية.')}${send.result?.dataStatusAcknowledged ? ' أُرسل بإقرار صريح بأن بيانات المصدر غير متحقق منها.' : ''}</div>
    ${send.error ? `<div class="note danger">${esc(send.error)}</div>` : ''}
    ${send.status === 'awaiting_channel' ? `<div class="toolbar" style="margin-top:8px"><button class="btn sm" data-qs-reconcile="${esc(send.id)}">تحديث حالة الهاتف</button><span class="small muted">قراءة حالة الأوامر فقط؛ لا يُعاد إرسال أي رسالة.</span></div>` : ''}
    <div class="table-wrap"><table><thead><tr><th>المستلم</th><th>الهاتف</th><th>النتيجة</th><th>سبب الاستبعاد/الفشل</th><th>معرّف القناة</th><th>مرجع السجل المصدر</th><th>البيانات</th></tr></thead><tbody>
    ${rows.map((row) => `<tr><td>${esc(row.name || row.customerKey)}</td><td dir="ltr">${esc(row.phone || '—')}</td><td>${esc(QUICK_RESULT_LABELS[row.status] || row.statusLabel || row.status)}${row.providerStatus ? ` <span class="small muted">(${esc(row.providerStatus)})</span>` : ''}</td><td>${esc(marketingReasonLabel(row.exclusionReason) !== '—' ? marketingReasonLabel(row.exclusionReason) : (row.failureReason || '—'))}</td><td class="small" dir="ltr">${esc(refs(row))}</td><td class="small" dir="ltr">${esc(row.source?.reference || row.source?.recordId || '—')}</td><td>${marketingStatusBadge(row.source?.dataStatus)}</td></tr>`).join('') || '<tr><td colspan="7" class="empty">لا مستلمين</td></tr>'}
    </tbody></table></div></div>`;
}

function quickLogHtml() {
  const log = Array.isArray(marketingState.quick.log) ? marketingState.quick.log : [];
  if (!log.length) return '<div class="empty">لا عمليات إرسال سريع بعد</div>';
  return `<div class="table-wrap"><table><thead><tr><th>#</th><th>الوقت</th><th>القناة</th><th>النوع</th><th>المستلمون</th><th>الحالة</th><th>الوضع</th><th></th></tr></thead><tbody>${log.map((item) => `<tr><td dir="ltr">${esc(item.id)}</td><td>${esc(fmt(item.createdAt))}</td><td>${esc(item.channel)}</td><td>${item.sendType === 'product' ? `منتج: ${esc(item.productName || item.productId)}` : 'رسالة'}</td><td>${esc(item.selectionLabel || item.selectionMode || '—')} · مقبول ${esc(item.counts?.eligible ?? 0)} / مستبعد ${esc(item.counts?.excluded ?? 0)}</td><td>${esc(QUICK_STATUS_LABELS[item.status] || item.statusLabel || item.status)}</td><td>${item.mode === 'live' ? 'Live' : 'Dry Run'}</td><td><button class="btn sm" data-qs-open="${esc(item.id)}">التفاصيل</button></td></tr>`).join('')}</tbody></table></div>`;
}

function quickSendPayload() {
  const recipientMode = $('#qs-recipient-mode').value;
  const audience = { mode: recipientMode };
  if (recipientMode === 'single' || recipientMode === 'selected') {
    const selection = pickerSelection('qs');
    if (!selection.customerIds.length && !selection.customerKeys.length) throw new Error(recipientMode === 'single' ? 'اختر عميلًا واحدًا' : 'اختر عميلًا واحدًا على الأقل');
    if (recipientMode === 'single' && pickerItems('qs').length !== 1) throw new Error('اختيار عميل واحد يتطلب عميلًا واحدًا فقط');
    audience.customerIds = selection.customerIds;
    audience.customerKeys = selection.customerKeys;
  } else if (recipientMode === 'group') {
    const groupId = Number($('#qs-group')?.value);
    if (!groupId) throw new Error('اختر مجموعة محفوظة');
    audience.groupId = groupId;
  } else if (recipientMode === 'segment') {
    audience.segment = $('#qs-segment')?.value;
    const rulesText = $('#qs-rules')?.value.trim();
    if (rulesText) {
      try { audience.rules = JSON.parse(rulesText); } catch { throw new Error('شروط AND/OR يجب أن تكون JSON صالحًا'); }
    }
    audience.filters = {
      ordersMin: Number($('#qs-orders-min')?.value) || undefined,
      spendMin: Number($('#qs-spend-min')?.value) || undefined,
      lastActivityDays: Number($('#qs-last-days')?.value) || undefined
    };
  } else if (recipientMode === 'product_buyers') {
    const product = marketingState.products.qsBuyers;
    if (!product) throw new Error('اختر منتجًا حقيقيًا من قائمة المتجر');
    audience.productId = Number(product.id);
  }
  const linkProduct = $('#qs-product-link').value === 'product';
  const product = marketingState.products.qs;
  if (linkProduct && !product) throw new Error('اختر منتجًا حقيقيًا من قائمة المتجر لربط الرسالة به');
  const templateKey = $('#qs-template').value || '';
  const message = {
    title: $('#qs-title').value.trim(),
    body: $('#qs-body').value.trim(),
    templateName: $('#qs-template-name').value.trim(),
    languageCode: $('#qs-language').value.trim() || 'ar'
  };
  if (!message.body && !templateKey && !message.templateName) throw new Error('اكتب نص الرسالة أو اختر قالبًا');
  return {
    channel: $('#qs-channel').value,
    accountId: Number($('#qs-account').value) || null,
    mode: $('#qs-run-mode').value,
    acknowledgeDataStatus: marketingState.quick.acknowledgeDataStatus === true,
    audience,
    message,
    ...(templateKey ? { templateKey } : {}),
    ...(linkProduct ? { productId: Number(product.id) } : {})
  };
}

async function refreshQuickLog() {
  try {
    const log = await api('/api/marketing/quick-sends');
    marketingState.quick.log = Array.isArray(log.items) ? log.items : [];
  } catch { marketingState.quick.log = []; }
  const node = $('#qs-log');
  if (node) node.innerHTML = quickLogHtml();
  bindQuickLog();
}

function bindQuickLog() {
  $$('[data-qs-open]').forEach((button) => {
    button.onclick = guard(async () => {
      const send = await api(`/api/marketing/quick-sends/${button.dataset.qsOpen}`);
      marketingState.quick.result = send;
      $('#qs-result').innerHTML = quickResultHtml(send);
      bindQuickLog();
    });
  });
  $$('[data-qs-reconcile]').forEach((button) => {
    button.onclick = guard(async () => {
      const result = await api(`/api/marketing/quick-sends/${button.dataset.qsReconcile}/reconcile`, { method: 'POST' });
      marketingState.quick.result = result.send || result;
      $('#qs-result').innerHTML = quickResultHtml(marketingState.quick.result);
      await refreshQuickLog();
    });
  });
}

async function quickSendNow() {
  const payload = quickSendPayload();
  // معاينة داخلية للتأكد من الجاهزية فقط (لا تُطلب موافقة ولا بصمة).
  let preview = marketingState.quick.preview;
  if (!preview || marketingState.quick.stalePayload !== JSON.stringify(payload)) {
    preview = await quickPreviewOnlyFetch(payload);
  }
  if (preview.mode === 'live' && preview.readiness?.requiresDataAcknowledgement) throw new Error('بيانات المصدر غير متحقق منها؛ أقرّ بذلك في المعاينة ثم أعد الإرسال');
  if (preview.mode === 'live' && !preview.readiness?.ready) throw new Error(`المعاينة غير جاهزة للإرسال: ${(preview.readiness?.blockers || []).map(marketingReasonLabel).join('، ')}`);
  if (!preview.eligibleCount) throw new Error('لا يوجد مستلم مؤهل لهذا الإرسال');
  const channelLabel = marketingState.channels.find((channel) => channel.code === payload.channel)?.label || payload.channel;
  const result = await api('/api/marketing/quick-send', { method: 'POST', body: { ...payload, confirm: true, approvalMode: 'direct' } });
  marketingState.quick.result = result.send;
  marketingState.quick.preview = null;
  marketingState.quick.stalePayload = null;
  marketingState.quick.acknowledgeDataStatus = false;
  $('#qs-preview').innerHTML = quickPreviewHtml(null);
  $('#qs-result').innerHTML = quickResultHtml(result.send, result.deduplicated);
  await refreshQuickLog();
  const status = result.send?.status;
  toast(result.deduplicated ? 'طلب مكرر: أُعيد سجل العملية نفسه دون إرسال جديد' : status === 'failed' || status === 'uncertain' ? 'انتهى التنفيذ دون تأكيد نجاح؛ راجع السجل ولا تعد الإرسال يدويًا' : `أُرسل عبر ${channelLabel}؛ راجع نتائج كل مستلم`, status === 'failed' || status === 'uncertain' ? 'error' : 'ok');
}

// جلب المعاينة وعرضها دائمًا — عند فشل الطلب تظهر رسالة الخطأ في صندوق المعاينة
// نفسه (لا تختفي في تنبيه عابر)، حتى يعرف المشغّل سبب عدم ظهور المعاينة.
async function quickPreviewOnlyFetch(payload) {
  const effectivePayload = payload || quickSendPayload();
  try {
    const preview = await api('/api/marketing/quick-send/preview', { method: 'POST', body: effectivePayload });
    marketingState.quick.preview = preview;
    marketingState.quick.stalePayload = JSON.stringify(effectivePayload);
    const node = $('#qs-preview');
    if (node) node.innerHTML = quickPreviewHtml(preview);
    bindQuickSendApproval();
    return preview;
  } catch (error) {
    const node = $('#qs-preview');
    if (node) node.innerHTML = `<div class="note danger"><strong>تعذّرت المعاينة:</strong> ${esc(error.message)}<br><span class="small">أكثر الأسباب شيوعًا: اتصال المتجر (الجسر) غير مهيأ، أو لم يُختر مستلم، أو القناة غير مهيأة. صحّح السبب ثم اضغط «معاينة فقط» مجددًا.</span></div>`;
    throw error;
  }
}

async function quickPreviewOnly() {
  await quickPreviewOnlyFetch();
  const preview = marketingState.quick.preview;
  if (preview) {
    toast(preview.readiness?.ready ? 'المعاينة جاهزة — لم يُرسل شيء' : `المعاينة غير جاهزة: ${(preview.readiness?.blockers || []).map(marketingReasonLabel).join('، ') || 'تحقق من التفاصيل أدناه'}`, preview.readiness?.ready ? 'ok' : 'error');
  }
}

function bindQuickSend() {
  $('#qs-channel').onchange = () => { $('#qs-account').innerHTML = marketingAccountOptions($('#qs-channel').value); };
  $('#qs-recipient-mode').onchange = () => {
    marketingState.quick.recipientMode = $('#qs-recipient-mode').value;
    $('#qs-recipients').innerHTML = quickRecipientsHtml(marketingState.quick.recipientMode);
    bindCustomerPickers();
    bindProductPickers();
  };
  $('#qs-product-link').onchange = () => { $('#qs-product').style.display = $('#qs-product-link').value === 'product' ? '' : 'none'; };
  $('#qs-template').onchange = () => {
    const template = marketingState.templates.find((item) => item.templateKey === $('#qs-template').value);
    if (!template) return;
    $('#qs-channel').value = template.channel;
    $('#qs-account').innerHTML = marketingAccountOptions(template.channel);
    $('#qs-body').value = template.body || '';
  };
  $('#qs-preview-btn').onclick = guard(() => quickSendNow());
  const previewOnlyBtn = $('#qs-only-preview-btn');
  if (previewOnlyBtn) previewOnlyBtn.onclick = guard(() => quickPreviewOnly());
  bindQuickSendApproval();
  bindCustomerPickers();
  bindProductPickers();
  bindQuickLog();
  refreshQuickLog();
}

function refreshQuickPreviewOnly() {
  guard(() => quickPreviewOnlyFetch())();
}

function bindQuickSendApproval() {
  // No second send button: the main action sends directly (single click).
  const ack = $('#qs-data-ack');
  if (ack) ack.onchange = () => {
    marketingState.quick.acknowledgeDataStatus = ack.checked;
    marketingState.quick.preview = null;
    refreshQuickPreviewOnly();
  };
}

function marketingReminderHtml() {
  const types = [['product_repurchase', 'إعادة شراء منتج'], ['abandoned_cart', 'سلة متروكة'], ['back_in_stock', 'عودة المخزون']];
  return `<div class="card"><h3>تذكيرات المنتجات والعملاء</h3>
    <p class="small muted">كل تذكير يُبنى من طلب أو سلة حقيقية. عودة المخزون تظهر «غير متاح» إذا لم يكن سجل حركة المخزون موجودًا؛ لا نخترع تاريخًا.</p>
    <div class="form-grid">
      <label class="field">اسم التذكير<input id="mkt-reminder-name" maxlength="160"></label>
      <label class="field">النوع<select id="mkt-reminder-type">${types.map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}</select></label>
      <label class="field">القناة<select id="mkt-reminder-channel">${marketingChannelOptions()}</select></label>
      <div class="field">${productPickerHtml('mktReminder', { label: 'منتج التذكير' })}</div>
      <label class="field">بعد كم يوم من الشراء<input id="mkt-reminder-days" type="number" min="0" value="30"></label>
      <label class="field">السلة المتروكة بعد كم ساعة<input id="mkt-reminder-hours" type="number" min="1" value="4"></label>
      <label class="field">نص الرسالة<textarea id="mkt-reminder-body" rows="3" maxlength="1000" placeholder="مرحبًا {{name}}، نلاحظ أن {{product_name}}..."></textarea></label>
    </div>
    <div class="toolbar" style="margin-top:10px"><button class="btn primary" id="mkt-reminder-save">حفظ تعريف التذكير</button></div>
    <div style="margin-top:16px">${marketingState.reminders.map((reminder) => `<div class="approval-card"><div class="approval-title">#${esc(reminder.id)} · ${esc(reminder.name)} · ${esc(reminder.typeLabel)}</div>
      <dl class="kv"><dt>القناة</dt><dd>${esc(reminder.channel)}</dd><dt>الحالة</dt><dd>${esc(reminder.status)}</dd><dt>آخر تقييم</dt><dd>${reminder.lastRunAt ? esc(fmt(reminder.lastRunAt)) : 'لم يُقيّم'}</dd><dt>الشرط</dt><dd>${esc(JSON.stringify(reminder.params))}</dd></dl>
      <div class="approval-actions"><button class="btn sm" data-reminder-evaluate="${esc(reminder.id)}">تقييم من المصدر</button><button class="btn sm primary" data-reminder-prepare="${esc(reminder.id)}">تجهيز مهمة (Dry Run)</button></div></div>`).join('') || '<div class="empty">لا تذكيرات محفوظة</div>'}</div>
    <div id="mkt-reminder-result" style="margin-top:12px">${marketingReminderEvaluationHtml(marketingState.reminderEvaluation)}</div></div>`;
}

function marketingReminderEvaluationHtml(evaluation) {
  if (!evaluation) return '<div class="empty">اختر تذكيرًا ثم قيّمه لعرض المرشحين الحقيقيين</div>';
  const summary = evaluation.summary || {};
  const rows = Array.isArray(evaluation.candidates) ? evaluation.candidates : [];
  return `<div class="note ${evaluation.dataStatus === 'verified' ? '' : 'danger'}"><strong>${esc(evaluation.type || '')}</strong> · حالة البيانات: ${marketingStatusBadge(evaluation.dataStatus)} · إجمالي: ${esc(summary.total ?? rows.length)} · مؤهل: ${esc(summary.eligible ?? 0)} · مستبعد: ${esc(summary.excluded ?? 0)}${evaluation.reason ? `<br><span class="small">السبب: ${esc(evaluation.reason)}</span>` : ''}</div>
    <div class="table-wrap"><table><thead><tr><th>العميل</th><th>الهاتف</th><th>مرجع السجل</th><th>الحالة</th><th>الاستبعاد</th><th>البيانات</th></tr></thead><tbody>
    ${rows.slice(0, 100).map((item) => `<tr><td>${esc(item.name || item.customerKey)}</td><td dir="ltr">${esc(item.phone || '—')}</td><td class="small">${esc(item.sourceReference || item.sourceRecordId || '—')}</td><td>${item.eligible ? 'مؤهل' : 'مستبعد'}</td><td>${esc(item.exclusionReason || '—')}</td><td>${marketingStatusBadge(item.dataStatus)}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">لا مرشحين من المصدر</td></tr>'}
    </tbody></table></div>`;
}

function marketingEventsHtml() {
  const types = [['religious', 'دينية'], ['national', 'وطنية'], ['commercial', 'تجارية'], ['custom', 'مخصصة']];
  const sourceRows = marketingState.eventSources.map((source) => `<tr><td>${esc(source.name)}</td><td>${esc(source.country || '—')}</td><td>${esc(source.verificationLevel)}${source.coverageYear ? ` · ${esc(source.coverageYear)}` : ''}</td><td class="small" dir="ltr">${esc(source.url)}</td><td>${source.lastCheckedAt ? esc(fmt(source.lastCheckedAt)) : 'لم يُجلب'}</td><td><button class="btn sm" data-source-import="${esc(source.id)}">استيراد</button></td></tr>`).join('');
  return `<div class="card"><h3>مصادر التقويم</h3>
    <p class="small muted">أضف رابط مصدر رسمي/موثق (ICS أو JSON). الاستيراد لا يجعل التاريخ مؤكدًا؛ التأكيد إجراء إداري منفصل بعد مراجعة المصدر.</p>
    <div class="form-grid">
      <label class="field">معرّف المصدر<input id="mkt-source-key" placeholder="saudi_official_calendar"></label>
      <label class="field">اسم الجهة<input id="mkt-source-name"></label>
      <label class="field">الرابط<input id="mkt-source-url" dir="ltr" placeholder="https://..."></label>
      <label class="field">النوع<select id="mkt-source-kind"><option value="ics">ICS</option><option value="json">JSON</option></select></label>
      <label class="field">الدولة<input id="mkt-source-country" placeholder="SA / YE / AE"></label>
      <label class="field">درجة التحقق<select id="mkt-source-level"><option value="official">رسمي</option><option value="trusted">موثوق</option><option value="unverified">غير متحقق</option></select></label>
      <label class="field">سنة التغطية<input id="mkt-source-year" type="number" min="1900" max="2200"></label>
      <label class="field">ترخيص/شروط الاستخدام<input id="mkt-source-license"></label>
      <label class="field">نوع المناسبة الافتراضي<select id="mkt-source-type">${types.map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}</select></label>
    </div>
    <div class="toolbar" style="margin-top:10px"><button class="btn primary" id="mkt-source-save">حفظ المصدر</button></div>
    <div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>المصدر</th><th>الدولة</th><th>التحقق</th><th>الرابط</th><th>آخر جلب</th><th></th></tr></thead><tbody>${sourceRows || '<tr><td colspan="6" class="empty">لا مصادر محفوظة</td></tr>'}</tbody></table></div>
  </div>
  <div class="card" style="margin-top:16px"><h3>إضافة مناسبة</h3>
    <div class="form-grid">
      <label class="field">الاسم<input id="mkt-event-name"></label>
      <label class="field">النوع<select id="mkt-event-type">${types.map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}</select></label>
      <label class="field">الدولة<input id="mkt-event-country" placeholder="SA / YE / AE"></label>
      <label class="field">البداية<input id="mkt-event-start" type="date"></label>
      <label class="field">النهاية<input id="mkt-event-end" type="date"></label>
      <label class="field">رابط المصدر<input id="mkt-event-source" dir="ltr" placeholder="https://..."></label>
    </div>
    <div class="toolbar" style="margin-top:10px"><button class="btn primary" id="mkt-event-save">حفظ كبانتظار التأكيد</button></div>
    <p class="small muted">لن يُقبل تاريخ «مؤكد» من هذه الشاشة. استخدم زر التأكيد بعد مراجعة المصدر.</p>
  </div>`;
}

function marketingCalendarHtml() {
  const events = marketingState.events || [];
  return `<div class="card"><h3>التقويم القادم</h3><p class="small muted">تُعرض فقط المناسبات المحفوظة من مصادر أو إدخال إداري، مع حالة كل تاريخ.</p>
    <div class="table-wrap"><table><thead><tr><th>التاريخ</th><th>المناسبة</th><th>النوع</th><th>الدولة</th><th>حالة التاريخ</th><th>المصدر</th><th></th></tr></thead><tbody>
    ${events.map((event) => {
      const sourceUrl = safeHttpUrl(event.sourceUrl);
      return `<tr><td>${esc(event.startDate)}${event.endDate && event.endDate !== event.startDate ? ` → ${esc(event.endDate)}` : ''}</td><td>${esc(event.name)}</td><td>${esc(event.type)}</td><td>${esc(event.country || '—')}</td><td>${marketingStatusBadge(event.dateStatus)}</td><td class="small" dir="ltr">${sourceUrl ? `<a href="${esc(sourceUrl)}" target="_blank" rel="noopener">${esc(sourceUrl)}</a>` : '—'}</td><td>${event.dateStatus !== 'confirmed' ? `<button class="btn sm" data-event-confirm="${esc(event.id)}">تأكيد</button>` : ''}</td></tr>`;
    }).join('') || '<tr><td colspan="7" class="empty">لا مناسبات محفوظة</td></tr>'}
    </tbody></table></div></div>`;
}

function marketingTemplatesHtml() {
  return `<div class="card"><h3>قوالب الرسائل</h3><p class="small muted">القوالب محتوى إداري فقط. المتغيرات تُستبدل من بيانات حقيقية، وأي متغير مفقود يمنع الإرسال.</p>
    <div class="form-grid">
      <label class="field">المعرّف<input id="mkt-template-key" placeholder="repurchase_sms"></label>
      <label class="field">الاسم<input id="mkt-template-name"></label>
      <label class="field">القناة<select id="mkt-template-channel"><option value="sms">SMS</option><option value="whatsapp">WhatsApp</option><option value="firebase">FCM</option></select></label>
      <label class="field">النص<textarea id="mkt-template-body" rows="3" placeholder="مرحبًا {{name}}، المنتج {{product_name}}..."></textarea></label>
    </div>
    <div class="toolbar" style="margin-top:10px"><button class="btn primary" id="mkt-template-save">حفظ القالب</button></div>
    <div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>الاسم</th><th>القناة</th><th>المتغيرات</th><th>النص</th></tr></thead><tbody>${marketingState.templates.map((template) => `<tr><td>${esc(template.name)}</td><td>${esc(template.channel)}</td><td>${esc((template.variables || []).join('، '))}</td><td class="dialogue-copy">${esc(template.body)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">لا قوالب محفوظة</td></tr>'}</tbody></table></div></div>`;
}

function marketingOpsHtml() {
  const ops = marketingState.ops || {};
  const stats = ops.stats || {};
  const movements = Array.isArray(ops.movements) ? ops.movements : [];
  const backInStock = Array.isArray(ops.backInStock) ? ops.backInStock : [];
  const demand = Array.isArray(ops.demand) ? ops.demand : [];
  const sources = Array.isArray(ops.sources) ? ops.sources : [];
  const events = Array.isArray(ops.events) ? ops.events : [];
  const unnotified = Array.isArray(ops.unnotified) ? ops.unnotified : [];
  const notifications = Array.isArray(ops.notifications) ? ops.notifications : [];
  const unavailable = ops.unavailable ? '<div class="note danger">جسر العمليات غير متاح. تأكد من نشر <code>ops-bridge.php</code> وتشغيل migrations الخاصة بـ <code>ops_*</code>.</div>' : '';
  const scheduleNote = '<div class="note">الجدولة التلقائية تعمل داخل مشروع Laravel على السيرفر: لقطة مخزون كل ساعة، ومزامنة التقويم يوميًا 03:00. تستمر حتى لو كانت نافذة Desktop مغلقة، ويمكن دائمًا تشغيل لقطة يدوية من الزر أدناه.</div>';
  const notifyChannels = [...marketingState.channels].sort((a, b) => (a.status === 'ready' ? 0 : 1) - (b.status === 'ready' ? 0 : 1));
  const defaultNotifyChannel = notifyChannels.find((channel) => channel.status === 'ready')?.code || notifyChannels[0]?.code || '';
  const notifyChannelOptions = notifyChannels.map((channel) => `<option value="${esc(channel.code)}" ${channel.code === defaultNotifyChannel ? 'selected' : ''}>${esc(channel.label)} — ${esc(marketingChannelStatusLabel(channel.status))}</option>`).join('');
  const notifyAccountOptions = marketingAccountOptions(defaultNotifyChannel);
  const movementRows = movements.slice(0, 100).map((row) => `<tr><td>${esc(row.product_id)}</td><td>${esc(row.variant || '—')}</td><td>${esc(row.quantity_before ?? '—')}</td><td>${esc(row.quantity_after ?? '—')}</td><td>${esc(row.quantity_delta ?? 0)}</td><td>${esc(row.movement_type)}</td><td>${esc(fmt(row.occurred_at))}</td></tr>`).join('');
  const backRows = backInStock.slice(0, 100).map((row) => `<tr><td>${esc(row.product_id)}</td><td>${esc(row.variant || '—')}</td><td>${esc(row.quantity_before ?? '—')}</td><td>${esc(row.quantity_after ?? '—')}</td><td>${esc(fmt(row.occurred_at))}</td></tr>`).join('');
  const demandRows = demand.slice(0, 100).map((row) => `<tr><td>${esc(row.product_name || row.product_id)}</td><td>${esc(row.variant || '—')}</td><td>${esc(row.customer_name || row.customer_id || '—')}</td><td dir="ltr">${esc(row.phone || '—')}</td><td>${esc(fmt(row.requested_at))}</td></tr>`).join('');
  const sourceRows = sources.map((source) => `<tr><td>${esc(source.name)}<br><span class="small muted">${esc(source.code)}</span></td><td>${esc(source.country || '—')}</td><td>${esc(source.verification_level)}</td><td>${esc(source.license || '—')}</td><td>${source.last_checked_at ? esc(fmt(source.last_checked_at)) : 'لم يُجلب'}</td><td><button class="btn sm" data-ops-source-sync="${esc(source.id)}">مزامنة</button></td></tr>`).join('');
  const eventRows = events.slice(0, 100).map((event) => {
    const sourceUrl = safeHttpUrl(event.source_url);
    return `<tr><td>${esc(event.start_date)}${event.end_date && event.end_date !== event.start_date ? ` → ${esc(event.end_date)}` : ''}</td><td>${esc(event.name)}</td><td>${esc(event.country || '—')}</td><td>${marketingStatusBadge(event.date_status)}</td><td class="small" dir="ltr">${sourceUrl ? `<a href="${esc(sourceUrl)}" target="_blank" rel="noopener">${esc(sourceUrl)}</a>` : '—'}</td><td>${event.date_status !== 'confirmed' ? `<button class="btn sm" data-ops-event-confirm="${esc(event.id)}">تأكيد</button>` : ''}</td></tr>`;
  }).join('');
  const unnotifiedRows = unnotified.slice(0, 100).map((item) => {
    const movement = item.movement || {};
    const request = item.request || {};
    return `<tr><td>${esc(request.product_name || request.product_id || movement.product_id)}</td><td>${esc(movement.variant || request.variant || '—')}</td><td>${esc(request.customer_name || request.customer_id || '—')}</td><td dir="ltr">${esc(request.phone || '—')}</td><td>${esc(fmt(movement.occurred_at))}</td><td><button class="btn sm primary" data-ops-notify="${esc(movement.id)}" data-ops-restock="${esc(request.restock_customer_id)}">إرسال</button></td></tr>`;
  }).join('');
  const notificationRows = notifications.slice(0, 100).map((row) => {
    const label = { sent: 'مرسل', queued: 'في الانتظار', uncertain: 'غير مؤكد', failed: 'فشل' }[row.status] || row.status || '—';
    return `<tr><td>${esc(row.product_name || row.product_id)}</td><td>${esc(row.variant || '—')}</td><td>${esc(row.customer_name || row.customer_id || '—')}</td><td dir="ltr">${esc(row.phone || '—')}</td><td>${esc(label)}</td><td>${esc(fmt(row.notified_at || row.created_at))}</td></tr>`;
  }).join('');

  return `<div class="card"><h3>سجل حركة المخزون</h3>
    <p class="small muted">اللقطات تقرأ <code>products.current_stock</code> فقط وتكتب في جداول <code>ops_*</code>. لا تعدل مخزون المتجر ولا الطلبات. عودة المخزون تُطابق مع طلبات الإشعار الحقيقية.</p>
    ${unavailable}
    ${scheduleNote}
    <div class="grid cards" style="margin-top:12px">
      <div class="card stat"><div><div class="num">${esc(stats.snapshots ?? 0)}</div><div class="lbl">لقطات محفوظة</div></div></div>
      <div class="card stat"><div><div class="num">${esc(stats.movements ?? 0)}</div><div class="lbl">حركات مسجلة</div></div></div>
      <div class="card stat"><div><div class="num">${esc(stats.back_in_stock ?? 0)}</div><div class="lbl">عودة للمخزون</div></div></div>
      <div class="card stat"><div><div class="num">${esc(stats.restock_demand ?? 0)}</div><div class="lbl">طلبات إشعار</div></div></div>
    </div>
    <div class="toolbar" style="margin-top:12px"><button class="btn primary" id="mkt-ops-snapshot">التقاط لقطة الآن</button></div>
    <h4>آخر الحركات</h4>
    <div class="table-wrap"><table><thead><tr><th>المنتج</th><th>المتغير</th><th>قبل</th><th>بعد</th><th>الفرق</th><th>النوع</th><th>الوقت</th></tr></thead><tbody>${movementRows || '<tr><td colspan="7" class="empty">لا حركات مسجلة بعد. التقط لقطتين بينهما تغيير مخزون.</td></tr>'}</tbody></table></div>
    <h4>عودة المخزون</h4>
    <div class="table-wrap"><table><thead><tr><th>المنتج</th><th>المتغير</th><th>قبل</th><th>بعد</th><th>الوقت</th></tr></thead><tbody>${backRows || '<tr><td colspan="5" class="empty">لا عودة مخزون مسجلة</td></tr>'}</tbody></table></div>
    <h4>طلبات إشعار عودة المخزون</h4>
    <div class="table-wrap"><table><thead><tr><th>المنتج</th><th>المتغير</th><th>العميل</th><th>الهاتف</th><th>وقت الطلب</th></tr></thead><tbody>${demandRows || '<tr><td colspan="5" class="empty">لا طلبات إشعار</td></tr>'}</tbody></table></div>
    <h4>إشعارات عودة المخزون غير المرسلة</h4>
    <p class="small muted">هذه طلبات حقيقية لعملاء طلبوا إشعارًا عند عودة المنتج. لا يُرسل شيء قبل تأكيدك الصريح، والفشل لا يُسجل كإشعار مرسل.</p>
    <div class="form-grid">
      <label class="field">قناة الإرسال<select id="mkt-ops-notify-channel">${notifyChannelOptions || '<option value="">لا قنوات</option>'}</select></label>
      <label class="field">الحساب<select id="mkt-ops-notify-account">${notifyAccountOptions}</select></label>
      <label class="field">قالب واتساب (اختياري)<input id="mkt-ops-notify-template" placeholder="restock_notice"></label>
      <label class="field">نص الرسالة<textarea id="mkt-ops-notify-message" rows="3" maxlength="1000" placeholder="مرحبًا، المنتج الذي طلبت إشعارًا به عاد إلى المخزون."></textarea></label>
    </div>
    <label class="check" style="display:flex;gap:8px;align-items:center;margin-top:10px"><input type="checkbox" id="mkt-ops-notify-confirm"> أؤكد أن هذا إرسال حقيقي لهذا العميل.</label>
    <div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>المنتج</th><th>المتغير</th><th>العميل</th><th>الهاتف</th><th>وقت العودة</th><th></th></tr></thead><tbody>${unnotifiedRows || '<tr><td colspan="6" class="empty">لا إشعارات معلقة</td></tr>'}</tbody></table></div>
    <h4>سجل الإشعارات</h4>
    <div class="table-wrap"><table><thead><tr><th>المنتج</th><th>المتغير</th><th>العميل</th><th>الهاتف</th><th>الحالة</th><th>الوقت</th></tr></thead><tbody>${notificationRows || '<tr><td colspan="6" class="empty">لا إشعارات مسجلة</td></tr>'}</tbody></table></div>
  </div>
  <div class="card" style="margin-top:16px"><h3>التقويم الرسمي</h3>
    <p class="small muted">المصدر الرسمي يحتاج ترخيصًا. كل تاريخ مستورد يبقى <strong>بانتظار التأكيد</strong> حتى تراجعه وتؤكده.</p>
    <div class="form-grid">
      <label class="field">المعرّف<input id="mkt-ops-source-code" placeholder="yemen_official"></label>
      <label class="field">الاسم<input id="mkt-ops-source-name"></label>
      <label class="field">الدولة<input id="mkt-ops-source-country" placeholder="YE"></label>
      <label class="field">الرابط<input id="mkt-ops-source-url" dir="ltr" placeholder="https://..."></label>
      <label class="field">النوع<select id="mkt-ops-source-type"><option value="ics">ICS</option><option value="json">JSON</option></select></label>
      <label class="field">درجة التحقق<select id="mkt-ops-source-level"><option value="official">رسمي</option><option value="verified">موثق</option><option value="manual">يدوي</option></select></label>
      <label class="field">الترخيص<input id="mkt-ops-source-license" placeholder="مطلوب للمصدر الرسمي"></label>
    </div>
    <div class="toolbar" style="margin-top:10px"><button class="btn primary" id="mkt-ops-source-save">حفظ المصدر</button></div>
    <div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>المصدر</th><th>الدولة</th><th>التحقق</th><th>الترخيص</th><th>آخر مزامنة</th><th></th></tr></thead><tbody>${sourceRows || '<tr><td colspan="6" class="empty">لا مصادر رسمية محفوظة</td></tr>'}</tbody></table></div>
    <h4>المناسبات المستوردة</h4>
    <div class="table-wrap"><table><thead><tr><th>التاريخ</th><th>المناسبة</th><th>الدولة</th><th>الحالة</th><th>المصدر</th><th></th></tr></thead><tbody>${eventRows || '<tr><td colspan="6" class="empty">لا مناسبات مستوردة</td></tr>'}</tbody></table></div>
  </div>`;
}

async function renderMarketing() {
  const safe = async (route) => { try { return await api(route); } catch { return { items: [] }; } };
  const safeData = async (route, fallback = null) => { try { return await api(route); } catch { return fallback; } };
  const [channels, groups, segments, tasks, reminders, eventSources, events, templates] = await Promise.all([
    safe('/api/marketing/channels'), safe('/api/marketing/audience/groups'),
    safe('/api/marketing/audience/segments'), safe('/api/marketing/tasks'),
    safe('/api/marketing/reminders'), safe('/api/marketing/event-sources'),
    safe('/api/marketing/events/upcoming?days=365'), safe('/api/marketing/templates')
  ]);
  marketingState.channels = Array.isArray(channels.items) ? channels.items : [];
  marketingState.groups = Array.isArray(groups.items) ? groups.items : [];
  marketingState.segments = Array.isArray(segments.items) ? segments.items : [];
  marketingState.tasks = Array.isArray(tasks.items) ? tasks.items : [];
  marketingState.reminders = Array.isArray(reminders.items) ? reminders.items : [];
  marketingState.eventSources = Array.isArray(eventSources.items) ? eventSources.items : [];
  marketingState.events = Array.isArray(events.items) ? events.items : [];
  marketingState.templates = Array.isArray(templates.items) ? templates.items : [];
  if (marketingTab === 'ai') {
    const [capabilities, plans, performance] = await Promise.all([
      safeData('/api/marketing-ai/engine/capabilities', null),
      safeData('/api/marketing-ai/engine/plans', { items: [] }),
      safeData('/api/marketing-ai/performance?days=7', null)
    ]);
    marketingState.ai = {
      capabilities,
      plans: Array.isArray(plans?.items) ? plans.items : [],
      performance
    };
  }
  if (marketingTab === 'ops') {
    const [stats, movements, backInStock, demand, sources, opsEvents, unnotified, notifications] = await Promise.all([
      safeData('/api/marketing/ops/inventory/stats'),
      safeData('/api/marketing/ops/inventory/movements?limit=100', { items: [] }),
      safeData('/api/marketing/ops/inventory/back-in-stock?limit=100', { items: [] }),
      safeData('/api/marketing/ops/inventory/restock-demand', { items: [] }),
      safeData('/api/marketing/ops/calendar/sources', { items: [] }),
      safeData('/api/marketing/ops/calendar/events?limit=100', { items: [] }),
      safeData('/api/marketing/ops/inventory/unnotified?limit=100', { items: [] }),
      safeData('/api/marketing/ops/inventory/notifications?limit=100', { items: [] })
    ]);
    const statsOk = stats && !Array.isArray(stats.items);
    marketingState.ops = {
      stats: statsOk ? stats : null,
      movements: Array.isArray(movements?.items) ? movements.items : [],
      backInStock: Array.isArray(backInStock?.items) ? backInStock.items : [],
      demand: Array.isArray(demand?.items) ? demand.items : [],
      sources: Array.isArray(sources?.items) ? sources.items : [],
      events: Array.isArray(opsEvents?.items) ? opsEvents.items : [],
      unnotified: Array.isArray(unnotified?.items) ? unnotified.items : [],
      notifications: Array.isArray(notifications?.items) ? notifications.items : [],
      unavailable: !statsOk
    };
  }
  const tabs = { quick: 'إرسال سريع', campaign: 'حملة', occasion: 'مناسبة', reminder: 'تذكير', audience: 'الجمهور والمجموعات', reminders: 'التذكيرات', events: 'المناسبات والمصادر', calendar: 'التقويم', templates: 'القوالب', ops: 'المخزون والتقويم الرسمي', ai: 'الذكاء التسويقي', automation: 'الأتمتة (مسودات)', tasks: 'سجل التنفيذ' };
  const channelCards = marketingState.channels.map((channel) => `<div class="card stat"><div><div class="num">${channel.status === 'ready' ? '✓' : '!'}</div><div class="lbl">${esc(channel.label)}<br><span class="small muted">${esc(marketingChannelStatusLabel(channel.status))}</span>${marketingChannelRequirementsHtml(channel)}</div></div><div class="ico">${channel.code === 'firebase' ? '🔔' : channel.code === 'whatsapp' ? '💬' : '📩'}</div></div>`).join('');
  const showBuilder = marketingTab === 'audience';
  const showTasks = marketingTab === 'tasks';
  const showReminders = marketingTab === 'reminders';
  const showEvents = marketingTab === 'events';
  const showCalendar = marketingTab === 'calendar';
  const showTemplates = marketingTab === 'templates';
  const showOps = marketingTab === 'ops';
  const showAi = marketingTab === 'ai';
  const showAutomation = marketingTab === 'automation';
  const showQuick = marketingTab === 'quick';
  const showMessageForm = marketingTab === 'campaign' || marketingTab === 'occasion';
  const serviceType = marketingTab === 'occasion' ? 'occasion' : 'campaign';
  $('#content').innerHTML = `<div class="grid cards">${channelCards}</div>
    <div class="tabs" style="display:flex;gap:8px;margin:16px 0">${Object.entries(tabs).map(([key, label]) => `<button class="btn sm ${marketingTab === key ? 'primary' : ''}" data-mkt-tab="${key}">${label}</button>`).join('')}</div>
    ${showQuick ? quickSendHtml() : ''}
    ${showAi ? marketingAiHtml() : ''}
    ${showAutomation ? `<div class="card"><h3>أتمتة التسويق — مسودات Dry Run فقط</h3><p class="small muted">إنشاء مسودة مهمة (جمهور + فحص ما قبل الإرسال + مهمة Dry Run) عبر مسار الموافقة الحالي. لا يُرسَل شيء من هنا؛ المراجعة والاعتماد تتم من «سجل التنفيذ».</p>
      <div class="form-grid">
        <label class="field">القناة<select id="mauto-channel"><option value="sms">SMS</option><option value="whatsapp">WhatsApp</option><option value="firebase">FCM</option></select></label>
        <label class="field">عنوان الرسالة (اختياري)<input id="mauto-title" maxlength="120"></label>
      </div>
      <label class="field" style="margin-top:10px">نص الرسالة<textarea id="mauto-body" rows="3" maxlength="4096" placeholder="نص تذكير السلة المتروكة / استرجاع العميل غير النشط"></textarea></label>
      <div class="toolbar" style="margin-top:12px"><button class="btn primary" id="mauto-abandoned">مسودة تذكير السلة المتروكة</button><button class="btn" id="mauto-winback">مسودة استرجاع غير النشطين</button></div>
      <div id="mauto-result" style="margin-top:12px"></div></div>` : ''}
    ${(showTasks || showReminders || showEvents || showCalendar || showTemplates || showOps || showAi || showAutomation || showQuick) ? '' : `<div class="card"><h3>${showBuilder ? 'بناء الجمهور والمجموعات' : 'الرسالة والقناة'}</h3>
      ${showBuilder ? `
      <div class="form-grid">
        <label class="field">طريقة الاختيار<select id="mkt-mode">${[['all', 'كل العملاء'], ['customers', 'المسجلون فقط'], ['guests', 'الضيوف فقط'], ['segment', 'شريحة ديناميكية'], ['group', 'مجموعة محفوظة'], ['selected', 'أرقام عملاء محددة'], ['product_buyers', 'مشترو منتج محدد'], ['inactive', 'غير نشطين'], ['repeat', 'متكررون'], ['cart_abandoners', 'أصحاب سلال متروكة'], ['high_value', 'حسب قيمة المشتريات']].map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}</select></label>
        <label class="field">الشريحة<select id="mkt-segment">${marketingState.segments.map((segment) => `<option value="${esc(segment.id)}">${esc(segment.name)}</option>`).join('')}</select></label>
        <label class="field">المجموعة<select id="mkt-group"><option value="">اختر مجموعة</option>${marketingState.groups.map((group) => `<option value="${esc(group.id)}">${esc(group.name)} (${esc(group.kind)})</option>`).join('')}</select></label>
              </div>
      <div class="field" style="margin-top:10px">${customerPickerHtml('mkt', { hint: 'تُستخدم مع طريقة الاختيار «أرقام عملاء محددة».' })}</div>
      <div class="form-grid" style="margin-top:10px">
        <label class="field">حد الطلبات الأدنى<input id="mkt-orders-min" type="number" min="0"></label>
        <label class="field">حد الطلبات الأقصى<input id="mkt-orders-max" type="number" min="0"></label>
        <label class="field">حد الإنفاق الأدنى<input id="mkt-spend-min" type="number" min="0"></label>
        <label class="field">حد الإنفاق الأقصى<input id="mkt-spend-max" type="number" min="0"></label>
        <label class="field">سلال متروكة (الأدنى)<input id="mkt-carts-min" type="number" min="0"></label>
        <label class="field">نشاط خلال أيام<input id="mkt-last-days" type="number" min="1"></label>
        <label class="field">غير نشط منذ أيام<input id="mkt-inactive-days" type="number" min="1"></label>
        <div class="field">${productPickerHtml('mktBuyers', { label: 'منتج المشترين (تصفية)' })}</div>
        <label class="field">معرّف التصنيف<input id="mkt-category-id" type="number" min="1"></label>
        <label class="field">بحث<input id="mkt-search" placeholder="اسم أو هاتف"></label>
      </div>
      <label class="field" style="margin-top:10px">شروط AND/OR متقدمة (JSON)<textarea id="mkt-rules" rows="3" dir="ltr" placeholder='{"operator":"AND","conditions":[{"field":"total_spent","operator":"gte","value":100000}]}'></textarea></label>
      <div class="toolbar" style="margin-top:12px"><button class="btn primary" id="mkt-audience-preview">معاينة الجمهور</button><button class="btn" id="mkt-group-save">حفظ كمجموعة</button></div>
      <div id="mkt-audience-result" style="margin-top:12px">${marketingAudienceHtml(marketingState.audience)}</div>` : `
      <div class="form-grid">
        <label class="field">نوع العملية<select id="mkt-service">${[['campaign', 'حملة'], ['occasion', 'مناسبة']].map(([key, label]) => `<option value="${key}" ${key === serviceType ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
        <label class="field">القناة<select id="mkt-channel">${marketingChannelOptions()}</select></label>
        <label class="field">الحساب<select id="mkt-account">${marketingAccountOptions(marketingState.channels[0]?.code)}</select></label>
        <label class="field">الوضع<select id="mkt-mode"><option value="dry_run">Dry Run — بلا إرسال</option><option value="live">Live — إرسال حقيقي</option></select></label>
        <label class="field">عنوان FCM<input id="mkt-title" maxlength="120"></label>
        <label class="field">اسم قالب واتساب<input id="mkt-template" placeholder="مطلوب لواتساب التسويقي"></label>
        <label class="field">لغة القالب<input id="mkt-language" value="ar"></label>
        <label class="field">نص الرسالة<textarea id="mkt-body" rows="4" maxlength="4096"></textarea></label>
      </div>
      <div class="field" style="margin-top:10px">${productPickerHtml('mktCampaignProduct', { label: 'ربط الرسالة بمنتج حقيقي (اختياري — يملأ متغيرات المنتج من Laravel)' })}</div>
      <div class="note small" style="margin-top:8px">الحملات والمناسبات تُحفظ كمهمة تسويق مركزية بانتظار الموافقة ثم تُنفَّذ عبر محرك التنفيذ. للإرسال الفوري المباشر استخدم تبويب «إرسال سريع».</div>
      <div class="toolbar" style="margin-top:12px"><button class="btn" id="mkt-use-audience">بناء الجمهور أولًا</button><button class="btn primary" id="mkt-preflight">اختبار ما قبل الإرسال</button><button class="btn" id="mkt-test-send">إرسال اختبار للمسؤول</button><button class="btn primary" id="mkt-create-task">إنشاء مهمة</button></div>
      <div class="note small" style="margin-top:10px">الجمهور الحالي: ${esc(marketingState.audience?.label || 'لم يُبنَ')} · المطابق ${esc(marketingState.audience?.summary?.matchingTotal ?? marketingState.audience?.summary?.total ?? 0)} · في الصفحة ${esc(marketingState.audience?.summary?.pageCount ?? 0)}</div>
      <div id="mkt-preflight-result" style="margin-top:12px">${marketingPreflightHtml(marketingState.preflight)}</div>`}
    </div>`}
    ${showReminders ? marketingReminderHtml() : ''}
    ${showEvents ? marketingEventsHtml() : ''}
    ${showCalendar ? marketingCalendarHtml() : ''}
    ${showTemplates ? marketingTemplatesHtml() : ''}
    ${showOps ? marketingOpsHtml() : ''}
    <section id="mkt-tasks" style="margin-top:16px"><h3>مهام التسويق المركزية</h3><p class="small muted">الحملات والتذكيرات تُحفظ كمهام وتمر عبر الموافقة ومحرك التنفيذ. الإرسال السريع له سجله التشغيلي المستقل ولا يُنشئ مهام.</p>${marketingState.tasks.map(marketingTaskHtml).join('') || '<div class="empty">لا مهام بعد</div>'}</section>`;

  $$('[data-mkt-tab]').forEach((button) => { button.onclick = () => { marketingTab = button.dataset.mktTab; renderMarketing(); }; });
  if (showBuilder) {
    bindCustomerPickers();
    bindProductPickers();
    bindAudiencePagination();
    $('#mkt-audience-preview').onclick = guard(async () => {
      marketingState.audience = await api('/api/marketing/audience/preview', { method: 'POST', body: marketingAudiencePayload() });
      marketingState.preflight = null;
      $('#mkt-audience-result').innerHTML = marketingAudienceHtml(marketingState.audience);
      bindAudiencePagination();
      toast(`الجمهور المطابق: ${marketingState.audience.summary.matchingTotal ?? marketingState.audience.summary.total}`, 'ok');
    });
    $('#mkt-group-save').onclick = guard(async () => {
      if (!marketingState.audience) return toast('ابنِ الجمهور أولًا', 'error');
      const name = prompt('اسم المجموعة');
      if (!name) return;
      const mode = $('#mkt-mode').value;
      const rules = marketingState.audience.rules;
      const body = mode === 'selected'
        ? { name, kind: 'static', members: marketingState.audience.items.map((item) => item.customerKey) }
        : { name, kind: 'dynamic', criteria: { mode, segment: $('#mkt-segment').value, filters: marketingState.audience.filters, ...(rules?.conditions?.length ? { rules } : {}) } };
      await api('/api/marketing/audience/groups', { method: 'POST', body });
      toast('تم حفظ المجموعة', 'ok');
      renderMarketing();
    });
  } else if (showMessageForm) {
    bindProductPickers();
    $('#mkt-channel').onchange = () => { $('#mkt-account').innerHTML = marketingAccountOptions($('#mkt-channel').value); };
    $('#mkt-use-audience').onclick = () => { marketingTab = 'audience'; renderMarketing(); };
    $('#mkt-preflight').onclick = guard(async () => {
      if (!marketingState.audience) throw new Error('ابنِ الجمهور أولًا');
      marketingState.preflight = await api('/api/marketing/preflight', { method: 'POST', body: { audience: marketingState.audience, channel: $('#mkt-channel').value, accountId: Number($('#mkt-account').value) || null, message: marketingMessagePayload(), ...(marketingState.products.mktCampaignProduct?.id ? { productId: Number(marketingState.products.mktCampaignProduct.id) } : {}) } });
      $('#mkt-preflight-result').innerHTML = marketingPreflightHtml(marketingState.preflight);
      toast(marketingState.preflight.readiness.ready ? 'ما قبل الإرسال جاهز؛ لم يُرسل شيء' : 'ما قبل الإرسال غير جاهز؛ راجع الموانع', marketingState.preflight.readiness.ready ? 'ok' : 'error');
    });
    $('#mkt-test-send').onclick = guard(async () => {
      if (!marketingState.preflight?.id) throw new Error('شغّل ما قبل الإرسال أولًا');
      if (!confirm('إرسال رسالة اختبار واحدة إلى رقم المسؤول فقط؟')) return;
      const result = await api(`/api/marketing/preflights/${marketingState.preflight.id}/test-send`, { method: 'POST', body: { confirmTest: true } });
      toast(result.result?.sent ? 'قبل المزود رسالة الاختبار' : 'لم تُرسل رسالة الاختبار', result.result?.sent ? 'ok' : 'error');
    });
    $('#mkt-create-task').onclick = guard(async () => {
      if (!marketingState.preflight?.id) throw new Error('شغّل ما قبل الإرسال أولًا');
      const task = await api('/api/marketing/tasks', { method: 'POST', body: { preflightId: marketingState.preflight.id, serviceType: $('#mkt-service').value, mode: $('#mkt-mode').value } });
      toast(`أُنشئت المهمة #${task.id}؛ لم يُرسل شيء`, 'ok');
      marketingTab = 'tasks'; renderMarketing();
    });
  }
  if (showAi) {
    $('#mai-create').onclick = guard(async () => {
      const text = $('#mai-text').value.trim();
      if (!text) throw new Error('اكتب طلب الحملة أولًا');
      const result = await api('/api/marketing-ai/engine/plans', { method: 'POST', body: { text, sessionId: 'dashboard' } });
      if (!result.plan) {
        toast(result.clarification || 'لم تُنشأ خطة؛ وضّح الهدف والجمهور والقناة', 'error');
        return;
      }
      toast(`أُنشئت خطة #${result.plan.id} · ${MARKETING_AI_STATE_LABELS[result.plan.state] || result.plan.state}`, result.plan.state === 'needs_clarification' ? 'error' : 'ok');
      renderMarketing();
    });
    $$('[data-mai-action]').forEach((button) => {
      button.onclick = guard(async () => {
        const plan = marketingState.ai.plans.find((item) => String(item.id) === String(button.dataset.maiId));
        const action = button.dataset.maiAction;
        if (!plan) throw new Error('الخطة غير موجودة');
        if (action === 'execute' && plan.mode === 'live' && !confirm('تنفيذ خطة Live عبر نظام الحملات الحالي؟')) return;
        const body = action === 'confirm-live' ? { confirmLive: true, approvalFingerprint: plan.approvalFingerprint } : {};
        await api(`/api/marketing-ai/engine/plans/${plan.id}/${action}`, { method: 'POST', body });
        toast('تم تحديث الخطة', 'ok');
        renderMarketing();
      });
    });
  }
  if (showAutomation) {
    const runAutomation = async (path, label) => {
      const body = $('#mauto-body').value.trim();
      if (!body) throw new Error('اكتب نص الرسالة أولًا');
      if (!confirm(`${label}؟ سيُنشأ جمهور وفحص ما قبل الإرسال ومهمة Dry Run فقط — لن يُرسَل شيء.`)) return;
      const result = await api(path, { method: 'POST', body: { channel: $('#mauto-channel').value, title: $('#mauto-title').value.trim(), body } });
      $('#mauto-result').innerHTML = `<div class="note">أُنشئت مسودة المهمة #${esc(result.taskId)} (الجمهور: ${esc(result.audienceTotal ?? 0)}) بحالة ${esc(result.taskStatus || '')} — لم يُرسَل شيء وبانتظار الموافقة من «سجل التنفيذ».</div>`;
      toast('أُنشئت مسودة Dry Run؛ لم يُرسل شيء', 'ok');
    };
    $('#mauto-abandoned').onclick = guard(() => runAutomation('/api/marketing/automation/abandoned-cart', 'إنشاء مسودة تذكير السلة المتروكة'));
    $('#mauto-winback').onclick = guard(() => runAutomation('/api/marketing/automation/win-back', 'إنشاء مسودة استرجاع غير النشطين'));
  }
  if (showQuick) bindQuickSend();
  if (showReminders) {
    bindProductPickers();
    $('#mkt-reminder-save').onclick = guard(async () => {
      const type = $('#mkt-reminder-type').value;
      if (type === 'product_repurchase' && !marketingState.products.mktReminder?.id) throw new Error('اختر منتج التذكير من قائمة المتجر الحقيقية');
      const body = {
        name: $('#mkt-reminder-name').value.trim(), type, channel: $('#mkt-reminder-channel').value,
        params: { productId: Number(marketingState.products.mktReminder?.id) || undefined, daysSincePurchase: Number($('#mkt-reminder-days').value) || 30, minHours: Number($('#mkt-reminder-hours').value) || 4 },
        message: { body: $('#mkt-reminder-body').value.trim() }
      };
      await api('/api/marketing/reminders', { method: 'POST', body });
      toast('حُفظ تعريف التذكير فقط؛ لم يُرسل شيء', 'ok'); renderMarketing();
    });
    $$('[data-reminder-evaluate]').forEach((button) => { button.onclick = guard(async () => {
      marketingState.reminderEvaluation = await api(`/api/marketing/reminders/${button.dataset.reminderEvaluate}/evaluate`, { method: 'POST', body: { limit: 500 } });
      $('#mkt-reminder-result').innerHTML = marketingReminderEvaluationHtml(marketingState.reminderEvaluation);
      toast(`المرشحون: ${marketingState.reminderEvaluation.summary?.total ?? 0}`, 'ok');
    }); });
    $$('[data-reminder-prepare]').forEach((button) => { button.onclick = guard(async () => {
      if (!confirm('تجهيز مهمة Dry Run من المرشحين المؤهلين؟ لن يُرسل شيء.')) return;
      const result = await api(`/api/marketing/reminders/${button.dataset.reminderPrepare}/prepare-task`, { method: 'POST', body: { mode: 'dry_run' } });
      toast(`أُنشئت مهمة #${result.task.id} بانتظار الموافقة`, 'ok'); marketingTab = 'tasks'; renderMarketing();
    }); });
  }
  if (showEvents) {
    $('#mkt-source-save').onclick = guard(async () => {
      await api('/api/marketing/event-sources', { method: 'POST', body: { sourceKey: $('#mkt-source-key').value.trim(), name: $('#mkt-source-name').value.trim(), url: $('#mkt-source-url').value.trim(), kind: $('#mkt-source-kind').value, country: $('#mkt-source-country').value.trim().toUpperCase() || null, verificationLevel: $('#mkt-source-level').value, coverageYear: Number($('#mkt-source-year').value) || null, license: $('#mkt-source-license').value.trim() || null, defaultType: $('#mkt-source-type').value } });
      toast('حُفظ المصدر؛ لم تُستورد تواريخ بعد', 'ok'); renderMarketing();
    });
    $$('[data-source-import]').forEach((button) => { button.onclick = guard(async () => {
      const result = await api(`/api/marketing/event-sources/${button.dataset.sourceImport}/import`, { method: 'POST' });
      toast(`استُورد ${result.imported} مناسبة وتم تحديث ${result.updated}؛ كل التواريخ بانتظار التأكيد`, 'ok'); renderMarketing();
    }); });
    $('#mkt-event-save').onclick = guard(async () => {
      await api('/api/marketing/events', { method: 'POST', body: { name: $('#mkt-event-name').value.trim(), type: $('#mkt-event-type').value, country: $('#mkt-event-country').value.trim().toUpperCase() || null, startDate: $('#mkt-event-start').value, endDate: $('#mkt-event-end').value || null, sourceUrl: $('#mkt-event-source').value.trim(), dateStatus: 'pending_confirmation' } });
      toast('حُفظت المناسبة بانتظار التأكيد', 'ok'); renderMarketing();
    });
  }
  if (showCalendar) {
    $$('[data-event-confirm]').forEach((button) => { button.onclick = guard(async () => {
      const event = marketingState.events.find((item) => String(item.id) === String(button.dataset.eventConfirm));
      if (!event) throw new Error('المناسبة غير موجودة');
      const sourceUrl = prompt('رابط المصدر الذي راجعت منه التاريخ', event.sourceUrl || '');
      if (!sourceUrl) return;
      if (!confirm('تأكيد أن هذا التاريخ منشور في المصدر؟ سيصبح «مؤكدًا».')) return;
      await api(`/api/marketing/events/${event.id}/confirm`, { method: 'POST', body: { sourceUrl } });
      toast('تم تأكيد التاريخ من المصدر', 'ok'); renderMarketing();
    }); });
  }
  if (showTemplates) {
    $('#mkt-template-save').onclick = guard(async () => {
      await api('/api/marketing/templates', { method: 'POST', body: { templateKey: $('#mkt-template-key').value.trim(), name: $('#mkt-template-name').value.trim(), channel: $('#mkt-template-channel').value, body: $('#mkt-template-body').value.trim() } });
      toast('حُفظ القالب', 'ok'); renderMarketing();
    });
  }
  if (showOps) {
    $('#mkt-ops-snapshot').onclick = guard(async () => {
      const result = await api('/api/marketing/ops/inventory/snapshot', { method: 'POST' });
      toast(`تمت اللقطة: ${result.movements ?? 0} حركة`, 'ok'); renderMarketing();
    });
    const notifyChannel = $('#mkt-ops-notify-channel');
    if (notifyChannel) notifyChannel.onchange = () => { $('#mkt-ops-notify-account').innerHTML = marketingAccountOptions(notifyChannel.value); };
    $$('[data-ops-notify]').forEach((button) => { button.onclick = guard(async () => {
      if (!$('#mkt-ops-notify-confirm').checked) throw new Error('أكد أن هذا إرسال حقيقي أولًا');
      const channel = $('#mkt-ops-notify-channel').value;
      const body = $('#mkt-ops-notify-message').value.trim();
      if (!body) throw new Error('نص الرسالة مطلوب');
      const templateName = $('#mkt-ops-notify-template').value.trim();
      const message = channel === 'firebase'
        ? { title: 'عودة المنتج للمخزون', body }
        : channel === 'whatsapp' && templateName
          ? { templateName, languageCode: 'ar', body }
          : { body };
      if (!confirm('إرسال رسالة حقيقية لهذا العميل الآن؟')) return;
      const result = await api('/api/marketing/ops/inventory/notify', { method: 'POST', body: {
        movementId: Number(button.dataset.opsNotify),
        restockCustomerId: Number(button.dataset.opsRestock),
        channel,
        accountId: $('#mkt-ops-notify-account').value || null,
        message,
        confirmSend: true
      } });
      toast(result.status === 'sent' ? 'تم الإرسال' : result.status === 'queued' ? 'أُرسل إلى الهاتف' : result.status === 'uncertain' ? 'النتيجة غير مؤكدة؛ لا تعد الإرسال' : 'فشل الإرسال', result.ok ? 'ok' : 'error');
      renderMarketing();
    }); });
    $('#mkt-ops-source-save').onclick = guard(async () => {
      await api('/api/marketing/ops/calendar/sources', { method: 'POST', body: {
        code: $('#mkt-ops-source-code').value.trim(), name: $('#mkt-ops-source-name').value.trim(),
        country: $('#mkt-ops-source-country').value.trim().toUpperCase() || null,
        source_url: $('#mkt-ops-source-url').value.trim(), source_type: $('#mkt-ops-source-type').value,
        verification_level: $('#mkt-ops-source-level').value, license: $('#mkt-ops-source-license').value.trim() || null
      } });
      toast('حُفظ المصدر الرسمي', 'ok'); renderMarketing();
    });
    $$('[data-ops-source-sync]').forEach((button) => { button.onclick = guard(async () => {
      const result = await api(`/api/marketing/ops/calendar/sources/${button.dataset.opsSourceSync}/sync`, { method: 'POST' });
      toast(`استُورد ${result.saved ?? 0} حدثًا؛ كلها بانتظار التأكيد`, 'ok'); renderMarketing();
    }); });
    $$('[data-ops-event-confirm]').forEach((button) => { button.onclick = guard(async () => {
      const event = marketingState.ops.events.find((item) => String(item.id) === String(button.dataset.opsEventConfirm));
      if (!event) throw new Error('المناسبة غير موجودة');
      const sourceUrl = prompt('رابط المصدر الرسمي الذي راجعت منه التاريخ', event.source_url || '');
      if (!sourceUrl) return;
      if (!confirm('تأكيد أن هذا التاريخ منشور في المصدر الرسمي؟')) return;
      await api(`/api/marketing/ops/calendar/events/${event.id}/confirm`, { method: 'POST', body: { sourceUrl } });
      toast('تم تأكيد التاريخ', 'ok'); renderMarketing();
    }); });
  }
  $$('[data-mkt-approve]').forEach((button) => { button.onclick = guard(async () => { await api(`/api/marketing/tasks/${button.dataset.mktApprove}/approve`, { method: 'POST' }); toast('تمت الموافقة فقط؛ لم يُرسل شيء', 'ok'); renderMarketing(); }); });
  $$('[data-mkt-confirm]').forEach((button) => { button.onclick = guard(async () => { const task = marketingState.tasks.find((item) => String(item.id) === String(button.dataset.mktConfirm)); if (!task) throw new Error('المهمة غير موجودة'); if (!confirm('تأكيد مستقل للإرسال الحقيقي؟ لن يرسل الآن.')) return; await api(`/api/marketing/tasks/${task.id}/confirm-live`, { method: 'POST', body: { confirmLive: true, approvalFingerprint: task.fingerprint } }); toast('تم تسجيل التأكيد فقط', 'ok'); renderMarketing(); }); });
  $$('[data-mkt-queue]').forEach((button) => { button.onclick = guard(async () => { if (!confirm('إدراج المهمة في محرك التنفيذ الآن؟')) return; await api(`/api/marketing/tasks/${button.dataset.mktQueue}/queue`, { method: 'POST' }); toast('أُدرجت المهمة؛ تابع حالتها', 'ok'); renderMarketing(); }); });
  $$('[data-mkt-schedule]').forEach((button) => { button.onclick = guard(async () => { const runAt = prompt('موعد التنفيذ ISO (مثال 2026-12-20T10:00:00Z)'); if (!runAt) return; await api(`/api/marketing/tasks/${button.dataset.mktSchedule}/schedule`, { method: 'POST', body: { runAt, timezone: 'UTC' } }); toast('تمت الجدولة', 'ok'); renderMarketing(); }); });
  $$('[data-mkt-cancel]').forEach((button) => { button.onclick = guard(async () => { if (!confirm('إلغاء المهمة؟')) return; await api(`/api/marketing/tasks/${button.dataset.mktCancel}/cancel`, { method: 'POST' }); toast('أُلغيت المهمة', 'ok'); renderMarketing(); }); });
  $$('[data-mkt-retry]').forEach((button) => { button.onclick = guard(async () => { await api(`/api/marketing/tasks/${button.dataset.mktRetry}/retry`, { method: 'POST' }); toast('أُعيدت المهمة للمعالجة', 'ok'); renderMarketing(); }); });
}

function fcmEmployee(value) {
  return value && typeof value === 'object' ? value.name || (value.id != null ? `موظف #${value.id}` : '—') : value == null ? '—' : `موظف #${value}`;
}

function isFcmCommand(command) {
  return /fcm/i.test([command.intent, command.capability, command.result?.capability, command.result?.data?.provider, command.result?.data?.channel].filter(Boolean).join(' '));
}

function fcmPlanHtml(plan) {
  // Deliberately allowlist visible fields: never render data, result JSON or device tokens.
  const id = plan.id ?? plan.planId;
  const approved = plan.approvalStatus === 'approved';
  const locked = id == null;
  const mode = plan.mode || plan.providerMode;
  const cancellable = !locked && ['awaiting_approval', 'approved', 'simulated'].includes(plan.status);
  return `<div class="approval-card"><div class="approval-title">خطة FCM #${esc(id)} · ${esc(plan.campaignName || plan.title)}</div>
    <dl class="kv"><dt>العنوان</dt><dd class="dialogue-copy">${esc(plan.title)}</dd><dt>المحتوى</dt><dd class="dialogue-copy">${esc(plan.body)}</dd>
    <dt>عدد العملاء</dt><dd>${esc(plan.customerCount ?? '—')}</dd><dt>عدد الأجهزة المستهدفة (tokens)</dt><dd>${esc(plan.tokenCount ?? '—')}</dd>
    <dt>الشريحة</dt><dd>${esc(plan.segment || plan.audience?.segment || '—')}</dd><dt>القناة</dt><dd>FCM</dd>
    <dt>الوضع</dt><dd>${esc(FCM_MODES[mode] || 'لم يحدد وضع التنفيذ')}</dd><dt>حالة الخطة</dt><dd>${esc(plan.status || '—')}</dd>
    <dt>الموافقة العادية</dt><dd>${approved ? 'معتمدة' : esc(plan.approvalStatus || 'بانتظار الموافقة')} · ${esc(fcmEmployee(plan.approvedBy))} · ${esc(fmt(plan.approvedAt))}</dd>
    <dt>التأكيد المستقل للإرسال الحقيقي</dt><dd>${plan.liveConfirmedAt ? `${esc(fcmEmployee(plan.liveConfirmedBy))} · ${esc(fmt(plan.liveConfirmedAt))}` : 'لم يسجل بعد'}</dd>
    <dt>قبول المزود</dt><dd>${plan.result?.acceptedByProvider === true ? 'قبله المزود — ليس إثبات التسليم' : 'غير مثبت'}</dd><dt>الوصول لأجهزة العملاء</dt><dd>غير مثبت (unknown) — لا توجد نتيجة تسليم مؤكدة هنا</dd>
    <dt>إعداد الإرسال الحقيقي</dt><dd>${plan.liveEnabled === true ? 'مفعّل' : plan.liveEnabled === false ? 'غير مفعّل' : 'يُتحقق منه في الخادم'}</dd></dl>
    <div class="note danger">${FCM_LIVE_WARNING}</div><div class="approval-actions">
    <button type="button" class="btn sm primary" data-fcm-approve="${esc(id)}" data-locked="${locked || approved || plan.status !== 'awaiting_approval'}" ${locked || approved || plan.status !== 'awaiting_approval' ? 'disabled' : ''}>موافقة الخطة فقط</button>
    <button type="button" class="btn sm" data-fcm-confirm="${esc(id)}" data-locked="${locked}" ${locked ? 'disabled' : ''}>مراجعة وتأكيد الإرسال الحقيقي فقط</button>
    <button type="button" class="btn sm" data-fcm-schedule="${esc(id)}" data-locked="${locked || !approved}" ${locked || !approved ? 'disabled' : ''}>جدولة منفصلة (افتراضيًا Dry Run)</button>
    <button type="button" class="btn sm" data-fcm-simulate="${esc(id)}" data-locked="${locked || !approved}" ${locked || !approved ? 'disabled' : ''}>إدراج اختبار Dry Run فقط</button>
    <button type="button" class="btn sm danger" data-fcm-cancel="${esc(id)}" data-locked="${!cancellable}" ${cancellable ? '' : 'disabled'}>إلغاء الخطة</button></div></div>`;
}

function fcmPlansHtml(plans, unavailable = false) {
  return `<section id="fcm-plans" aria-label="خطط إشعارات FCM المحلية"><h3>خطط إشعارات FCM المحلية</h3><p class="small muted">الموافقة العادية والتأكيد الحقيقي والجدولة إجراءات مستقلة؛ التأكيد وحده لا ينفذ إرسالًا.</p>
    ${unavailable ? '<div class="note danger">تعذر تحميل خطط FCM المحلية. استخدم تحديث للمحاولة مجددًا.</div>' : plans.filter(Boolean).map(fcmPlanHtml).join('') || '<div class="empty">لا توجد خطط FCM محلية</div>'}</section>`;
}

async function fcmPlanRequest(id, action, body, token = S.token) {
  if (!isAdmin() || S.adminBusy || S.token !== token || !isFcmView()) return false;
  setAdminChatBusy(true);
  try {
    await api(`/api/notifications/fcm/plans/${encodeURIComponent(id)}/${action}`, { method: 'POST', body });
    if (S.token !== token || !isAdmin()) return false;
    toast({ approve: 'تمت موافقة الخطة فقط؛ لم يرسل إشعار', 'confirm-live': 'تم تسجيل التأكيد فقط؛ لم يرسل أو يجدول إشعار', schedule: 'تم حفظ الجدولة المنفصلة؛ لا يعني ذلك تسليم إشعار', 'queue-simulation': 'تم إدراج اختبار Dry Run بلا إرسال لأجهزة العملاء', cancel: 'أُلغيت الخطة؛ لن تمنع إرسالًا لاحقًا ولن يُرسل أي إشعار' }[action], 'ok');
  } finally { setAdminChatBusy(false); }
  if (S.view === 'command-center' || S.view === 'campaigns') {
    try { await (S.view === 'campaigns' ? renderCampaigns() : renderCommandCenter()); }
    catch { toast('سجل الخادم الإجراء؛ تعذر تحديث العرض', 'error'); }
  }
  return true;
}

async function confirmFcmLive(id) {
  if (!isAdmin() || S.adminBusy || !isFcmView()) return;
  const token = S.token;
  const generation = S.adminRenderGeneration;
  let info;
  setAdminChatBusy(true);
  try { info = await api(`/api/notifications/fcm/plans/${encodeURIComponent(id)}/confirmation`); }
  finally { setAdminChatBusy(false); }
  if (!isAdmin() || S.token !== token || !isFcmView() || S.adminRenderGeneration !== generation) return;
  if (!info || String(info.planId) !== String(id) || info.channel !== 'FCM' || info.mode !== 'live' || typeof info.approvalFingerprint !== 'string' || !info.approvalFingerprint || !Array.isArray(info.customerIds) || !info.customerIds.every((customerId) => Number.isSafeInteger(customerId) && customerId > 0) || info.customerIds.length !== info.customerCount || !Number.isInteger(info.customerCount) || info.customerCount < 0 || typeof info.title !== 'string' || typeof info.body !== 'string') throw new Error('بيانات تأكيد FCM غير مكتملة؛ حدّث الخطة وحاول مجددًا');
  const details = [['الخطة', info.planId], ['الحملة', `${info.campaignName || '—'} (#${info.campaignId ?? '—'})`], ['عدد العملاء', info.customerCount], ['عدد الأجهزة المستهدفة (tokens)', info.tokenCount ?? '—'], ['الشريحة', info.segment || '—'], ['القناة', 'FCM'], ['الوضع', FCM_MODES.live], ['عنوان الإشعار', info.title], ['نص الإشعار', info.body], ['معرّفات العملاء كاملة', info.customerIds.join(', ') || 'لا يوجد عملاء'], ['الموافقة العادية بواسطة', fcmEmployee(info.approvedBy)], ['وقت الموافقة العادية', fmt(info.approvedAt)], ['تأكيد حقيقي سابق بواسطة', fcmEmployee(info.liveConfirmedBy)], ['وقت التأكيد السابق', fmt(info.liveConfirmedAt)], ['إعداد الإرسال الحقيقي', info.liveEnabled === true ? 'مفعّل' : 'غير مفعّل']];
  let submitted = false;
  modal('تأكيد مستقل للإرسال الحقيقي — مراجعة أحدث بيانات الخطة', `<div class="note danger">${FCM_LIVE_WARNING}</div>${info.warning ? `<div class="note danger">${esc(info.warning)}</div>` : ''}<dl class="kv">${details.map(([label, value]) => `<dt>${esc(label)}</dt><dd class="dialogue-copy">${esc(value)}</dd>`).join('')}</dl>
    <label class="field"><span><input type="checkbox" name="confirmLive" id="fcm-confirm-live-check" required style="width:auto"> راجعت الحملة والمحتوى وعدد العملاء ومعرّفاتهم أعلاه، وأؤكد السماح بالإرسال الحقيقي لأجهزة العملاء. هذا تسجيل تأكيد فقط.</span></label>`, async (data) => {
    if (data.confirmLive !== 'on') throw new Error('يجب تأكيد مراجعة بيانات الإرسال الحقيقي صراحةً');
    if (submitted) throw new Error('تم تقديم هذا التأكيد؛ انتظر تحديث العرض');
    submitted = true;
    try {
      if (!await fcmPlanRequest(info.planId, 'confirm-live', { confirmLive: true, approvalFingerprint: info.approvalFingerprint }, token)) throw new Error('لم يسجل التأكيد؛ أعد فتح المراجعة وحاول مجددًا');
    } catch (error) { submitted = false; throw error; }
  }, { wide: true });
  $('#modal-form button[type="submit"]').textContent = 'تسجيل التأكيد فقط — دون إرسال أو جدولة';
}

async function scheduleFcmPlan(plan) {
  if (!isAdmin() || S.adminBusy || !isFcmView()) return;
  const token = S.token;
  const generation = S.adminRenderGeneration;
  let info;
  setAdminChatBusy(true);
  try { info = await api(`/api/notifications/fcm/plans/${encodeURIComponent(plan.id)}/confirmation`); }
  finally { setAdminChatBusy(false); }
  if (!isAdmin() || S.token !== token || !isFcmView() || S.adminRenderGeneration !== generation) return;
  const liveReady = plan.approvalStatus === 'approved' && String(info?.planId) === String(plan.id) && !!info.liveConfirmedAt && info.liveEnabled === true;
  let submitted = false;
  modal('جدولة FCM منفصلة — لا ترسل الآن', `<div class="note danger">${FCM_LIVE_WARNING}</div><div class="form-grid">
    <label class="field">وضع التنفيذ<select name="mode">${Object.entries(FCM_MODES).map(([mode, label]) => `<option value="${mode}" ${mode === 'dry_run' ? 'selected' : ''} ${mode === 'live' && !liveReady ? 'disabled' : ''}>${label}</option>`).join('')}</select></label>
    <label class="field">وقت التنفيذ (بتوقيت جهازك)<input name="runAt" type="datetime-local" required></label>
    <label class="field">المنطقة الزمنية للمهمة (IANA)<input name="timezone" required value="${esc(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')}"></label></div>
    <p class="small muted">Mock محاكاة محلية؛ Dry Run اختبار بلا إرسال لأجهزة العملاء؛ Live إرسال حقيقي ويتطلب موافقة عادية وتأكيدًا مستقلًا وإعدادًا مفعّلًا. تُحول ساعة جهازك إلى وقت UTC للجدولة.</p>`, async (data) => {
    const mode = data.mode || 'dry_run';
    if (!Object.hasOwn(FCM_MODES, mode) || (mode === 'live' && !liveReady)) throw new Error('وضع التنفيذ غير متاح؛ حدّث الخطة');
    const date = new Date(data.runAt);
    if (!data.runAt || !Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) throw new Error('اختر موعدًا صحيحًا في المستقبل');
    const timezone = String(data.timezone || 'UTC').trim();
    try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch { throw new Error('المنطقة الزمنية غير صالحة'); }
    if (mode === 'live' && !confirm(`جدولة إرسال حقيقي للحملة #${plan.id} إلى ${plan.customerCount} عميل؟ ${FCM_LIVE_WARNING}`)) throw new Error('لم تؤكد الجدولة الحقيقية');
    if (submitted) throw new Error('تم تقديم هذه الجدولة؛ انتظر تحديث العرض');
    submitted = true;
    try {
      if (!await fcmPlanRequest(plan.id, 'schedule', { mode, runAt: date.toISOString(), timezone }, token)) throw new Error('لم تحفظ الجدولة؛ حاول مجددًا');
    } catch (error) { submitted = false; throw error; }
  });
  $('#modal-form button[type="submit"]').textContent = 'حفظ الجدولة المنفصلة';
}

const DIALOGUE_STATES = {
  planned: 'مخطط', draft: 'مسودة', pending: 'بانتظار المعلومات', awaiting_approval: 'بانتظار الموافقة',
  approved: 'معتمد', queued: 'في قائمة الانتظار', running: 'قيد التنفيذ', blocked: 'متوقف على مهمة سابقة',
  completed: 'مكتمل', completed_verified: 'منفذ ومتحقق', succeeded: 'نجح', failed: 'فشل',
  uncertain: 'غير مؤكد', rejected: 'مرفوض', cancelled: 'ملغى', expired: 'انتهى السياق'
};

function dialogueStateClass(state) {
  return ['completed_verified', 'succeeded'].includes(state) ? 'active'
    : ['failed', 'rejected', 'cancelled', 'expired'].includes(state) ? 'error'
      : ['pending', 'awaiting_approval', 'approved', 'queued', 'running', 'blocked'].includes(state) ? 'pending' : 'inactive';
}

function dialogueText(value) {
  return value == null ? '—' : typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function adminDialogueHistory(chat) {
  if (Array.isArray(chat.dialogue?.history)) return chat.dialogue.history.filter(Boolean);
  // Older servers expose command cards only: use their actual result text, never invent a reply.
  return (Array.isArray(chat.messages) ? chat.messages : []).filter(Boolean).flatMap((command) => {
    const reply = command.reply?.text || (typeof command.reply === 'string' ? command.reply : '') || command.result?.summary || command.result?.message;
    return [{ role: 'user', text: command.text, createdAt: command.createdAt },
      ...(reply ? [{ role: 'assistant', text: reply, createdAt: command.updatedAt || command.createdAt }] : [])];
  });
}

function adminDialogueMessage(message, history = [], index = -1) {
  const role = message.role === 'user' ? 'user' : message.role === 'assistant' ? 'assistant' : 'system';
  const text = esc(message.text ?? message.content);
  const when = fmt(message.at || message.createdAt);
  const retry = role === 'user'
    ? (message.text ?? message.content)
    : [...(Array.isArray(history) ? history.slice(0, index < 0 ? history.length : index) : [])].reverse().find((item) => item && item.role === 'user')?.text;
  const tools = role === 'assistant'
    ? `<div class="msg-tools"><button type="button" class="msg-tool" data-copy-reply>نسخ</button>${retry ? `<button type="button" class="msg-tool" data-retry-reply data-retry-text="${esc(retry)}">إعادة</button>` : ''}<button type="button" class="msg-tool" data-reply-details aria-expanded="false">عرض التفاصيل</button></div>
      <div class="msg-details" hidden><dl class="kv compact"><dt>الدور</dt><dd>المساعد الإداري</dd><dt>الوقت</dt><dd>${esc(when)}</dd><dt>جلسة الحوار</dt><dd dir="ltr">${esc(chatSessionCurrent())}</dd></dl></div>`
    : '';
  const body = role === 'user' ? `<div class="bubble">${text}</div>` : `<div class="reply">${text}</div>`;
  return `<div class="msg ${role}">${body}${tools}<div class="meta">${role === 'user' ? 'المدير' : role === 'assistant' ? 'المساعد الإداري' : 'نظام'} · ${when}</div></div>`;
}

function adminTerminalText(items) {
  return items.map((row) => `[${row.created_at}] ${row.level} ${row.source}: ${row.message}${row.meta ? '\n' + JSON.stringify(row.meta, null, 2) : ''}`).join('\n');
}
function receiveAdminLog(row) {
  if (!row?.id || (row.meta?.sessionId || CHAT_SESSION_DEFAULT) !== chatSessionCurrent()) return;
  S.adminLogs = [...(S.adminLogs || []).filter((item) => item.id !== row.id), row].sort((a, b) => a.id - b.id).slice(-100);
  const output = $('#admin-terminal-output');
  if (output && isAdmin()) { output.textContent = adminTerminalText(S.adminLogs); output.scrollTop = output.scrollHeight; }
}
function promptChatHtml(dialogue) {
  const review = dialogue?.promptReview;
  const comparison = dialogue?.promptComparison;
  return `${review ? `<section class="approval-card" id="chat-prompt-review"><h3>مراجعة تعليمات AI · الإصدار ${esc(review.version)}</h3><div class="small">الحالة: ${esc(DIALOGUE_STATES[review.status] || review.status)}</div><pre class="dialogue-copy">${esc(review.content)}</pre><details open><summary>مقارنة مع الإصدار النشط ${esc(review.baseActive || 'لا يوجد')}</summary><pre>${esc(JSON.stringify(review.diff, null, 2))}</pre></details>${review.status === 'awaiting_approval' ? `<div class="actions"><button type="button" class="btn sm primary" data-approve-prompt="${esc(review.id)}">موافقة وتفعيل</button><button type="button" class="btn sm danger" data-reject-prompt="${esc(review.id)}">رفض التفعيل</button></div>` : ''}</section>` : ''}${comparison ? `<details id="chat-prompt-comparison" open><summary>مقارنة التعليمات ${esc(comparison.from)} ← ${esc(comparison.to)}</summary><pre>${esc(JSON.stringify(comparison, null, 2))}</pre></details>` : ''}`;
}

function draftPlanHtml(dialogue) {
  const plan = dialogue?.plan;
  if (!plan || !Array.isArray(plan.tasks)) return '';
  const locked = !!dialogue.expired || plan.id == null;
  const cannotRun = locked || !plan.tasks.length || ['running', 'completed', 'completed_verified', 'succeeded', 'cancelled'].includes(plan.status);
  const editor = S.planEditor && String(S.planEditor.planId) === String(plan.id) ? S.planEditor : null;
  const taskRows = plan.tasks.filter(Boolean).map((task) => {
    const dependencies = (Array.isArray(task.dependsOn) ? task.dependsOn : []).map((id) => {
      const dependency = plan.tasks.find((item) => item && String(item.id) === String(id));
      return dependency ? `${id}: ${dependency.title || dependency.text || ''}` : id;
    });
    const taskLocked = locked || task.id == null;
    return `<div class="draft-plan-task"><div class="admin-command-head"><strong>${esc(task.title || task.text || 'مهمة')}</strong><span class="badge ${dialogueStateClass(task.status)}">${esc(DIALOGUE_STATES[task.status] || task.status || 'مخطط')}</span></div>
      ${task.title && task.text ? `<div class="small dialogue-copy">${esc(task.text)}</div>` : ''}
      <div class="small muted">القدرة: ${esc(task.capability || 'لم تحدد بعد')}</div>
      <div class="small">الاعتماديات: ${esc(dependencies.length ? dependencies.join(' · ') : 'لا توجد')}</div>
      <div class="small dialogue-copy">النتيجة المتوقعة: ${esc(dialogueText(task.expectedResult))}</div>
      ${task.result != null ? `<div class="small dialogue-copy">النتيجة الفعلية: ${esc(dialogueText(task.result))}</div>` : ''}
      ${task.error ? `<div class="small error-text">${esc(dialogueText(task.error))}</div>` : ''}
      ${task.commandId != null ? `<div class="small muted">الأمر المرتبط: #${esc(task.commandId)}</div>` : ''}
      <div class="actions"><button type="button" class="btn sm" data-plan-edit="${esc(task.id)}" data-locked="${taskLocked}" ${S.adminBusy || taskLocked ? 'disabled' : ''}>تعديل</button><button type="button" class="btn sm danger" data-plan-remove="${esc(task.id)}" data-locked="${taskLocked}" ${S.adminBusy || taskLocked ? 'disabled' : ''}>حذف</button></div></div>`;
  }).join('');
  return `<section class="draft-plan" id="draft-plan"><div class="toolbar"><div><h3>خطة الحوار</h3><div class="small muted">#${esc(plan.id)} · المراجعة ${esc(plan.revision ?? '—')} · ${esc(DIALOGUE_STATES[plan.status] || plan.status || 'مسودة')}</div></div></div>
    ${dialogue.goal || plan.goal ? `<div class="small dialogue-copy">الهدف: ${esc(dialogueText(dialogue.goal || plan.goal))}</div>` : ''}
    ${dialogue.expired ? '<div class="note">انتهى سياق الحوار. ابدأ محادثة جديدة قبل تنفيذ الخطة.</div>' : ''}
    <div class="list">${taskRows || '<div class="empty">لا توجد مهام في الخطة بعد</div>'}</div>
    <div class="actions"><button type="button" class="btn sm" id="plan-add-task" data-locked="${locked}" ${S.adminBusy || locked ? 'disabled' : ''}>إضافة مهمة</button><button type="button" class="btn sm primary" id="execute-chat-plan" data-locked="${cannotRun}" ${S.adminBusy || cannotRun ? 'disabled' : ''}>تشغيل الخطة</button></div>
    <form id="plan-task-form" class="plan-task-editor ${editor ? '' : 'hidden'}"><label class="field"><span id="plan-task-label">${editor?.taskId != null ? 'تعديل المهمة' : 'مهمة جديدة'}</span><textarea id="plan-task-text" rows="2" required aria-label="نص مهمة الخطة">${esc(editor?.text || '')}</textarea></label><div class="actions"><button type="submit" class="btn sm primary" ${S.adminBusy ? 'disabled' : ''}>حفظ المهمة</button><button type="button" class="btn sm" id="plan-task-cancel" ${S.adminBusy ? 'disabled' : ''}>إلغاء التعديل</button></div></form>
    <p class="small muted">التشغيل يتبع الصلاحيات والاعتماديات. العمليات الحساسة تبقى في بطاقات الموافقة.</p></section>`;
}

function customerDiagnosticsHtml(data) {
  const items = Array.isArray(data?.items) ? data.items : [];
  return items.filter(Boolean).map((item) => `<div class="diagnostic-item"><strong>${item.messageId != null ? `رسالة #${esc(item.messageId)}` : 'تحليل رسالة'}</strong><dl class="kv">
    ${[['النية', item.intent], ['البيانات المستخرجة', item.slots], ['القدرة', item.capability], ['المعاملات', item.params], ['الحالة', item.status], ['المصدر', item.source], ['نتيجة التنفيذ', item.result]].map(([label, value]) => `<dt>${esc(label)}</dt><dd class="dialogue-copy">${esc(dialogueText(value))}</dd>`).join('')}</dl></div>`).join('') || '<div class="empty">لا توجد بيانات تشخيص لهذه الجلسة بعد</div>';
}

async function loadCustomerDiagnostics(id) {
  if (!isAdmin() || !S.simulatorDiagnostics) return;
  const target = $('#customer-diagnostics-items');
  if (!target) return;
  target.textContent = 'جارٍ تحميل التشخيص…';
  try {
    const data = await api(`/api/customer-chat/sessions/${encodeURIComponent(id)}/diagnostics`);
    if (isAdmin() && S.simulatorDiagnostics && target === $('#customer-diagnostics-items') && String(id) === String(S.simulatorId)) target.innerHTML = customerDiagnosticsHtml(data);
  } catch (error) {
    if (isAdmin() && S.simulatorDiagnostics && target === $('#customer-diagnostics-items')) target.textContent = `تعذر تحميل التشخيص: ${error.message}`;
  }
}

function growComposer(input) {
  if (!input || !input.style) return;
  try {
    input.style.height = 'auto';
    const next = Math.min(input.scrollHeight || 0, 168);
    input.style.height = next > 0 ? `${next}px` : '';
  } catch { /* layout unavailable in tests */ }
}

function fitChatHeight() {
  const shell = $('.assistant-chat');
  if (!shell || !shell.style || typeof shell.getBoundingClientRect !== 'function' || !Number.isFinite(window.innerHeight)) return;
  try {
    const top = shell.getBoundingClientRect().top + (window.scrollY || 0);
    shell.style.height = `${Math.max(360, window.innerHeight - top - 14)}px`;
  } catch { /* layout unavailable */ }
}

function showAdminEcho(text) {
  const body = $('#admin-chat-body');
  if (!body || !text || typeof body.insertAdjacentHTML !== 'function') return;
  const thread = body.querySelector('.ac-thread') || body;
  const empty = thread.querySelector?.('.cc-empty');
  if (empty && typeof empty.remove === 'function') empty.remove();
  thread.insertAdjacentHTML('beforeend', adminDialogueMessage({ role: 'user', text, createdAt: new Date().toISOString() }));
  body.scrollTop = body.scrollHeight;
}

function showAdminThinking() {
  const body = $('#admin-chat-body');
  if (!body || typeof body.insertAdjacentHTML !== 'function') return;
  const thread = body.querySelector('.ac-thread') || body;
  if (thread.querySelector('#ac-thinking')) return;
  thread.insertAdjacentHTML('beforeend', '<div class="msg assistant thinking" id="ac-thinking"><span class="thinking-dots" aria-hidden="true"><i></i><i></i><i></i></span>المساعد يعمل على الطلب…</div>');
  body.scrollTop = body.scrollHeight;
}

function setAdminChatBusy(busy) {
  S.adminBusy = busy;
  $$('#admin-chat-form button, #draft-plan button, #fcm-plans button, #refresh-commands, #reset-admin-chat, [data-approve-command], [data-reject-command], [data-cancel-command], [data-cancel-device-command], [data-task-run], [data-task-pause], [data-task-resume], [data-task-cancel]').forEach((button) => { button.disabled = busy || button.dataset.locked === 'true'; });
  const send = $('#run-command');
  if (send) {
    if (typeof send.setAttribute === 'function') send.setAttribute('aria-busy', busy ? 'true' : 'false');
    if (send.classList && typeof send.classList.toggle === 'function') send.classList.toggle('busy', busy);
    const label = send.querySelector ? send.querySelector('.sr-only') : null;
    if (label) label.textContent = busy ? 'جارٍ الإرسال…' : 'إرسال';
    else send.textContent = busy ? 'جارٍ الإرسال…' : 'إرسال';
  }
}

function rememberAdminResponse(command) {
  if (!command) return;
  if (command.dialogue) S.adminDialogue = command.dialogue;
  if (command.id != null && (command.status || command.state || command.result)) {
    S.adminCommands = [...S.adminCommands.filter((item) => String(item.id) !== String(command.id)), command];
  }
  const reply = command.reply?.text || (typeof command.reply === 'string' ? command.reply : '');
  const statusLabel = DIALOGUE_STATES[command.status || command.state] || '';
  S.lastCommandStatus = [statusLabel, reply || command.result?.summary || command.result?.message].filter(Boolean).join(' — ') || 'تم تحديث الحوار';
}

function withChatSession(path, options) {
  const body = options?.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) || !String(path).startsWith('/api/ai/chat')) return options;
  return { ...options, body: { ...body, sessionId: chatSessionCurrent() } };
}

async function adminChatRequest(path, options, onSuccess) {
  if (!isAdmin() || S.adminBusy) return;
  const token = S.token;
  setAdminChatBusy(true);
  let accepted = false;
  try {
    const command = await api(path, withChatSession(path, options));
    if (S.token !== token || !isAdmin()) return;
    rememberAdminResponse(command);
    chatSessionTouch();
    if (onSuccess) onSuccess(command);
    accepted = true;
  } catch (error) {
    S.lastCommandStatus = error.message;
    const box = $('#command-result');
    if (box) { box.style.display = 'block'; box.textContent = error.message; }
    toast(error.message, 'error');
  } finally { setAdminChatBusy(false); }
  if (accepted && S.view === 'command-center') {
    try { await renderCommandCenter(); }
    catch (error) { toast(`استجاب الخادم؛ تعذر تحديث العرض: ${error.message}`, 'error'); }
  }
}

const ENV_LABELS = { auto: 'تلقائي', termux: 'Termux', android: 'هاتف Android', desktop: 'سطح المكتب', windows: 'Windows CMD', ssh: 'SSH', store: 'جسر المتجر', ai: 'مزود الذكاء' };

function environmentDot(environment) {
  if (!environment.available) return 'off';
  if (environment.connected === null || environment.connected === undefined) return 'warn';
  return environment.connected ? 'ok' : 'warn';
}

function environmentSummaryLine(environment) {
  if (!environment.available) return 'غير متاح';
  if (environment.connected === null || environment.connected === undefined) return 'مُهيّأ · لم يُفحص';
  if (!environment.connected) return 'مسجل · غير متصل';
  return 'متصل';
}

function environmentDetailsHtml(environment) {
  if (!environment || environment.id === 'auto') return '';
  const items = Array.isArray(environment.items) ? environment.items : [];
  const itemRows = items.map((item) => {
    const extra = [
      item.runtime ? `Node ${item.runtime}` : null,
      item.architecture || null,
      item.home ? `Home: ${item.home}` : null,
      item.tools?.npm ? `npm ${item.tools.npm}` : null,
      item.tools?.git ? `git ${item.tools.git}` : null,
      item.lastSeenAt ? `آخر نبضة: ${fmt(item.lastSeenAt)}` : null
    ].filter(Boolean).join(' · ');
    return `<div class="env-item"><strong>${esc(item.name || '—')}</strong><span class="badge ${item.connected ? 'active' : 'pending'}">${item.connected ? 'متصل' : 'غير متصل'}</span>${extra ? `<div class="small muted" dir="auto">${esc(extra)}</div>` : ''}${Array.isArray(item.homeDirectories) && item.homeDirectories.length ? `<div class="small muted">مجلدات Home: ${esc(item.homeDirectories.slice(0, 8).join('، '))}</div>` : ''}</div>`;
  }).join('');
  const manager = environment.id === 'ssh' ? sshManagerHtml(environment) : '';
  return `<div class="env-details"><div class="small muted">${esc(environment.description || '')}</div>${itemRows || `<div class="small muted">${environment.available ? 'لا توجد عناصر مسجلة' : 'لا يمكن عرض التفاصيل لأن البيئة غير متاحة'}</div>`}${manager}</div>`;
}

function sshStatusBadge(item) {
  if (!item.enabled) return '<span class="badge inactive">معطّل</span>';
  if (!item.fingerprintTrusted) return '<span class="badge pending">بصمة غير معتمدة</span>';
  if (item.connected) return '<span class="badge active">جاهز</span>';
  return '<span class="badge error">يحتاج اختبارًا</span>';
}

function sshManagerHtml() {
  const items = (S.commandEnvironments.find((item) => item.id === 'ssh')?.items || []);
  const form = S.sshForm || null;
  const cards = items.map((item) => `<div class="ssh-card">
    <div class="ssh-card-head"><strong>${esc(item.name)}</strong>${sshStatusBadge(item)}</div>
    <div class="small muted" dir="ltr">${esc(item.username)}@${esc(item.host)}:${esc(item.port)} · ${esc(item.authType === 'password' ? 'كلمة مرور' : 'مفتاح خاص')}${item.allowCustom ? ' · أوامر مخصصة مسموحة' : ''}</div>
    ${item.fingerprint ? `<div class="small muted mono" dir="ltr">${esc(item.fingerprint)}</div>` : '<div class="small muted">لم تُقرأ بصمة المضيف بعد؛ اختبر الاتصال.</div>'}
    ${item.lastError ? `<div class="note danger small">${esc(item.lastError)}</div>` : ''}
    <div class="actions">
      <button class="btn sm" type="button" data-ssh-test="${item.id}">اختبار</button>
      ${item.fingerprint && !item.fingerprintTrusted ? `<button class="btn sm" type="button" data-ssh-trust="${item.id}" data-fingerprint="${esc(item.fingerprint)}">اعتماد البصمة</button>` : ''}
      <button class="btn sm" type="button" data-ssh-diagnose="${item.id}" ${item.fingerprintTrusted && item.enabled ? '' : 'disabled'}>تشخيص</button>
      <button class="btn sm" type="button" data-ssh-edit="${item.id}">تعديل</button>
      <button class="btn sm danger" type="button" data-ssh-delete="${item.id}">حذف</button>
    </div>
  </div>`).join('');
  const formHtml = form ? `<form class="ssh-form" id="ssh-form">
    <div class="two-col-inner">
      <label>الاسم<input id="ssh-name" value="${esc(form.name || '')}" maxlength="80" required></label>
      <label>المضيف<input id="ssh-host" value="${esc(form.host || '')}" dir="ltr" placeholder="example.com أو 10.0.0.5" required></label>
      <label>المنفذ<input id="ssh-port" type="number" min="1" max="65535" value="${esc(form.port || 22)}" required></label>
      <label>المستخدم<input id="ssh-user" value="${esc(form.username || '')}" dir="ltr" required></label>
      <label>المصادقة<select id="ssh-auth"><option value="key" ${form.authType === 'password' ? '' : 'selected'}>مفتاح خاص</option><option value="password" ${form.authType === 'password' ? 'selected' : ''}>كلمة مرور</option></select></label>
      <label>${form.authType === 'password' ? 'كلمة المرور' : 'المفتاح الخاص'}${form.id ? ' (اتركه فارغًا للإبقاء على الحالي)' : ''}<textarea id="ssh-secret" rows="3" dir="ltr" autocomplete="off" spellcheck="false" ${form.id ? '' : 'required'}></textarea></label>
      <label>عبارة المرور للمفتاح (اختياري)<input id="ssh-passphrase" type="password" dir="ltr" autocomplete="off"></label>
      <label class="check"><input id="ssh-enabled" type="checkbox" ${form.enabled === false ? '' : 'checked'}> مفعّل</label>
      <label class="check"><input id="ssh-custom" type="checkbox" ${form.allowCustom ? 'checked' : ''}> السماح بأوامر مخصصة (تحتاج تأكيدًا وموافقة)</label>
    </div>
    <div class="actions"><button class="btn primary sm" type="submit">حفظ الاتصال</button><button class="btn sm" type="button" id="ssh-cancel">إلغاء</button><span class="small muted">تُخزن بيانات الاعتماد مشفرة ولا تُعرض مرة أخرى.</span></div>
  </form>` : '';
  return `<div class="ssh-manager">
    <div class="toolbar"><div><h4>إدارة اتصالات SSH</h4><div class="small muted">لا يُنفذ أي أمر قبل اعتماد بصمة مفتاح المضيف، والأوامر المخصصة تحتاج موافقة.</div></div><button class="btn sm" type="button" id="ssh-new">+ اتصال</button></div>
    ${S.sshNote ? `<div class="note small">${esc(S.sshNote)}</div>` : ''}
    ${cards || '<div class="small muted">لا توجد اتصالات محفوظة. أضف اتصالًا ثم اختبره واعتمد بصمته.</div>'}
    ${formHtml}
  </div>`;
}

const ENV_CHIP_ORDER = ['ssh', 'ai', 'termux', 'windows', 'desktop', 'android', 'store'];

function environmentChipRank(environment) {
  const index = ENV_CHIP_ORDER.indexOf(environment.id);
  return index === -1 ? ENV_CHIP_ORDER.length : index;
}

function environmentDetailsBlock(environment) {
  const html = environmentDetailsHtml(environment);
  if (!html) return '';
  // SSH keeps its manager expanded: «إدارة SSH» selects this chip instead of opening a fold.
  if (environment.id === 'ssh') return html;
  const label = environment.name || ENV_LABELS[environment.id] || 'البيئة';
  return `<details class="env-details-fold"><summary>تفاصيل ${esc(label)}</summary>${html}</details>`;
}

function adminEmptyStateHtml() {
  const examples = ['حلل مبيعات آخر سبعة أيام', 'افحص مشروع Desktop في Termux', 'اعرض حالة الأجهزة المتصلة'];
  return `<div class="empty cc-empty">
    <div class="ac-empty-title">كيف أساعدك؟</div>
    <div>اكتب طلبك بالعربية؛ سيفهمه المساعد، يحدد البيئة، ويطلب موافقتك قبل أي إجراء حساس.</div>
    <div class="cc-suggestions">${examples.map((text) => `<button type="button" class="btn sm" data-suggestion="${esc(text)}">${esc(text)}</button>`).join('')}</div>
    <div class="small muted">الأمثلة تملأ مربع الطلب فقط ولا تنفّذ شيئًا.</div>
  </div>`;
}

function environmentBarHtml(environments, selected, dialogue, options = {}) {
  const list = (Array.isArray(environments) ? environments : []).slice().sort((a, b) => environmentChipRank(a) - environmentChipRank(b));
  const chosen = list.find((item) => item.id === selected);
  const autoActive = !selected || selected === 'auto';
  const resolved = autoActive && dialogue?.autoEnvironment ? list.find((item) => item.id === dialogue.autoEnvironment) : null;
  const detailTarget = chosen || resolved;
  const chips = list.map((environment) => {
    const active = selected === environment.id;
    const unavailable = !environment.available;
    const title = unavailable ? (environment.reason || 'غير متاح') : (environment.connected ? 'متصل' : 'مسجل وغير متصل حاليًا');
    const status = unavailable ? 'unavailable' : environment.connected ? 'connected' : 'registered';
    return `<button type="button" class="env-chip ${active ? 'active' : ''} ${unavailable ? 'unavailable' : ''}" data-env="${esc(environment.id)}" data-status="${status}" title="${esc(title)}" ${unavailable && environment.id !== 'ssh' ? 'disabled' : ''} aria-pressed="${active}">
      <span class="dot ${environmentDot(environment)}"></span><strong>${esc(environment.name)}</strong><span class="small">${esc(environmentSummaryLine(environment))}</span>
    </button>`;
  }).join('');
  const blocked = list.filter((environment) => !environment.available);
  const head = options.head !== false;
  return `<section class="env-bar" aria-label="بيئة التنفيذ">
    ${head ? `<div class="toolbar"><div><h3>بيئة التنفيذ</h3><div class="small muted">«تلقائي» يحدد البيئة من نص الطلب. البيئات غير المتاحة لا تُرسل أوامر وهمية.</div></div>
      <div class="actions"><button type="button" class="btn sm" id="open-ssh-manager">إدارة SSH</button><button type="button" class="btn sm" id="resolve-environment">تحليل الطلب</button></div></div>`
      : `<div class="toolbar"><div class="small muted">«تلقائي» يحدد البيئة من نص الطلب. البيئات غير المتاحة لا تُرسل أوامر وهمية.</div>
      <div class="actions">
        <button type="button" class="btn sm" id="open-ssh-manager">إدارة SSH</button>
        <button type="button" class="btn sm" data-open-view="android-devices">أجهزة Android</button>
        <button type="button" class="btn sm" data-open-view="ai">إعدادات الذكاء</button>
        <button type="button" class="btn sm" data-open-view="connection">الاتصال والجسر</button>
      </div></div>`}
    <div class="env-chips">
      <button type="button" class="env-chip ${autoActive ? 'active' : ''}" data-env="auto" aria-pressed="${autoActive}"><span class="dot ok"></span><strong>تلقائي</strong><span class="small">حسب الطلب</span></button>
      ${chips}
    </div>
    <div class="env-legend small muted" aria-label="دلالة حالات البيئة">
      <span><i class="dot ok"></i>متصل</span>
      <span><i class="dot warn"></i>مسجل · غير متصل</span>
      <span><i class="dot off"></i>غير متاح</span>
    </div>
    ${blocked.length ? `<ul class="ac-env-missing small muted" aria-label="بيئات غير متاحة وأسبابها">${blocked.map((environment) => `<li><strong>${esc(environment.name)}</strong>: ${esc(environment.reason || 'غير متاح')}</li>`).join('')}</ul>` : ''}
    <div id="environment-result" class="small muted" style="margin-top:6px"></div>
    ${autoActive && dialogue?.environmentReason ? `<div class="note" style="margin-top:8px">${esc(dialogue.environmentReason)}</div>` : ''}
    ${autoActive && dialogue?.autoEnvironment ? `<div class="small muted" style="margin-top:6px">البيئة المقترحة للطلب الأخير: ${esc(ENV_LABELS[dialogue.autoEnvironment] || dialogue.autoEnvironment)}</div>` : ''}
    ${detailTarget ? environmentDetailsBlock(detailTarget) : ''}
    ${chosen && !chosen.available ? `<div class="note danger" style="margin-top:8px">${esc(chosen.reason || 'البيئة غير متاحة')}</div>` : ''}
  </section>`;
}

function executionPanelHtml(command) {
  if (!command) return '<div class="empty">لا يوجد تنفيذ بعد. أرسل طلبًا لبدء مهمة.</div>';
  const result = command.result || {};
  const state = command.state || command.status;
  const cancellable = ['planned', 'needs_clarification', 'awaiting_approval', 'queued', 'delivered'].includes(command.status);
  const verified = state === 'completed_verified';
  return `<div class="exec-panel">
    <div class="exec-head"><strong>${esc(dialogueText(result.summary || result.message || command.text).slice(0, 160))}</strong><span class="badge ${dialogueStateClass(state)}">${esc(DIALOGUE_STATES[state] || state)}</span></div>
    <dl class="kv compact">
      <dt>الأمر</dt><dd>#${esc(command.id)}</dd>
      <dt>البيئة</dt><dd>${esc(ENV_LABELS[result.environment] || result.environment || '—')}</dd>
      <dt>الجهاز/الخدمة</dt><dd>${esc(result.service || result.deviceName || '—')}</dd>
      <dt>بدأ</dt><dd>${fmt(command.createdAt)}</dd>
      <dt>آخر تحديث</dt><dd>${fmt(command.updatedAt)}</dd>
      <dt>التحقق</dt><dd>${verified ? 'تم التحقق من النتيجة' : state === 'failed' ? 'لم تتحقق النتيجة' : 'بانتظار نتيجة موثقة'}</dd>
    </dl>
    ${result.error ? `<div class="note danger">${esc(dialogueText(result.error))}</div>` : ''}
    <div class="actions">
      <button type="button" class="btn sm" data-command-detail="${esc(command.id)}">تفاصيل الأمر</button>
      ${cancellable ? `<button type="button" class="btn sm danger" data-cancel-command="${esc(command.id)}">إلغاء</button>` : ''}
      ${state === 'failed' ? `<button type="button" class="btn sm" data-retry-command="${esc(command.id)}">إعادة المحاولة</button>` : ''}
    </div>
  </div>`;
}

function taskFilterMatch(task, filter) {
  const status = task.status;
  if (filter === 'active') return status === 'active';
  if (filter === 'completed') return status === 'completed' || task.lastStatus === 'succeeded';
  if (filter === 'failed') return status === 'failed' || task.lastStatus === 'failed';
  if (filter === 'cancelled') return status === 'cancelled';
  return true;
}

async function renderCommandCenter() {
  if (!isAdmin()) return;
  const generation = ++S.adminRenderGeneration;
  const [chat, agents, monitoring, deviceCommands, fcmData, environmentData] = await Promise.all([
    api(`/api/ai/chat?limit=40&sessionId=${encodeURIComponent(chatSessionCurrent())}`),
    api('/api/ai/agents'),
    api('/api/ai/monitoring').catch(() => ({ providers: [], aiLogs: [] })),
    api('/api/android/commands?limit=20').catch(() => ({ items: [] })),
    api('/api/notifications/fcm/plans').catch(() => null),
    api('/api/ai/environments').catch(() => ({ items: [] }))
  ]);
  if (generation !== S.adminRenderGeneration || S.view !== 'command-center' || !isAdmin()) return;
  const environments = Array.isArray(chat.environments) ? chat.environments : (Array.isArray(environmentData?.items) ? environmentData.items : []);
  S.commandEnvironments = environments;
  const selectedEnvironment = S.commandEnv || 'auto';
  const fcmPlans = Array.isArray(fcmData) ? fcmData : Array.isArray(fcmData?.items) ? fcmData.items : [];
  if (chat.dialogue) S.adminDialogue = chat.dialogue;
  else if (S.adminDialogue) chat.dialogue = S.adminDialogue;
  const stateLabels = DIALOGUE_STATES;
  const stateClass = dialogueStateClass;
  const riskLabel = { low: 'منخفض', medium: 'متوسط', high: 'مرتفع' };
  const commands = new Map(S.adminCommands.map((item) => [String(item.id), item]));
  (Array.isArray(chat.messages) ? chat.messages : []).filter(Boolean).forEach((item) => commands.set(String(item.id), item));
  const messages = [...commands.values()].sort((a, b) => Number(a.id) - Number(b.id));
  S.adminCommands = messages;
  const history = adminDialogueHistory({ ...chat, messages });
  const lastCommand = messages[messages.length - 1] || null;
  const pendingApprovals = messages.filter((command) => (command.state || command.status) === 'awaiting_approval');
  const approvalCard = (command) => {
    if ((command.state || command.status) !== 'awaiting_approval') return '';
    const result = command.result || {};
    const params = result.params || {};
    const rows = [
      ['العملية', result.capability || command.intent],
      ['الوصف', result.summary || command.text],
      ['البيئة', ENV_LABELS[result.environment] || result.environment || '—'],
      ['الجهاز/الخدمة', result.service || result.deviceName || '—'],
      ['المستلم', result.recipient || '—'],
      ['نص الرسالة', result.messageText || '—'],
      ['مستوى الخطورة', riskLabel[result.risk] || result.risk || '—'],
      ['النتيجة المتوقعة', result.expected || '—'],
      ['التحقق', 'تُتحقق النتيجة بعد التنفيذ قبل عرضها كمنفذة'],
      ['البيانات', isFcmCommand(command) ? 'تُراجع تفاصيل FCM الآمنة في قسم الخطط المحلية؛ لا تُعرض بيانات الإشعار أو رموز الأجهزة' : Object.keys(params).length ? JSON.stringify(params) : '—']
    ];
    return `<div class="approval-card"><div class="approval-title">بطاقة موافقة قبل التنفيذ</div>
      ${rows.map(([label, value]) => `<div class="approval-row"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join('')}
      <div class="approval-actions"><button class="btn sm primary" data-approve-command="${esc(command.id)}">موافقة وتنفيذ</button><button class="btn sm danger" data-reject-command="${esc(command.id)}">رفض</button><button class="btn sm" data-command-detail="${esc(command.id)}">مراجعة التفاصيل</button><button class="btn sm" data-approval-edit="${esc(command.id)}">تعديل الطلب</button></div></div>`;
  };
  const resultCard = (command) => {
    const result = command.result || {};
    const lines = [];
    if (result.summary) lines.push(`<div class="command-summary">${esc(result.summary)}</div>`);
    else if (result.message) lines.push(`<div class="command-summary">${esc(result.message)}</div>`);
    if (result.environment) lines.push(`<div class="small muted">البيئة: ${esc(ENV_LABELS[result.environment] || result.environment)}${result.service ? ` · ${esc(result.service)}` : ''}</div>`);
    if (result.commandId) lines.push(`<div class="small muted">أمر الجهاز: <span dir="ltr">${esc(result.commandId)}</span> · ${esc(result.deviceName || '')}</div>`);
    if (result.data?.task) {
      const task = result.data.task;
      lines.push(`<div class="task-inline"><strong>${esc(task.name)}</strong><span class="badge ${task.status === 'active' ? 'active' : task.status === 'cancelled' ? 'error' : 'pending'}">${esc(task.status)}</span><div class="small muted">${esc(task.commandText)} · ${esc(task.scheduleKind)}${task.nextRunAt ? ` · ${fmt(task.nextRunAt)}` : ''}</div></div>`);
    }
    if (Array.isArray(result.data?.orders)) {
      lines.push(`<div class="command-products">${result.data.orders.slice(0, 5).map((order) => `<div class="chat-product"><strong>#${esc(order.id)}</strong><span>${esc(order.status || '')} · ${esc(order.amount ?? '')}</span></div>`).join('')}</div>`);
    }
    if (Array.isArray(result.data?.products || result.data?.items)) {
      const products = result.data.products || result.data.items;
      lines.push(`<div class="command-products">${products.slice(0, 5).map((product) => `<div class="chat-product"><strong>${esc(product.name || ('#' + product.id))}</strong><span>${esc(product.discounted_price_formatted || product.unit_price_formatted || (product.stock ?? ''))}</span></div>`).join('')}</div>`);
    }
    if (Array.isArray(result.data?.files)) {
      const files = result.data.files;
      lines.push(`<div class="command-products">${files.slice(0, 8).map((file) => `<div class="chat-product"><strong dir="ltr">${esc(file.path)}</strong><span>${esc(file.size ?? '')} B</span></div>`).join('')}</div>${files.length > 8 ? `<div class="small muted">و${files.length - 8} ملفًا آخر…</div>` : ''}`);
    }
    if (command.error || result.error) lines.push(`<div class="note danger">${esc(dialogueText(command.error || result.error))}</div>`);
    if (result.data != null && !isFcmCommand(command)) lines.push(`<details class="command-data"><summary>بيانات التنفيذ الفعلية</summary><pre>${esc(JSON.stringify(result.data, null, 2))}</pre></details>`);
    return lines.join('');
  };
  const messageHtml = (command) => {
    return `<div class="admin-command" data-state="${esc(command.state || command.status || 'unknown')}">
      <div class="admin-command-head"><span class="admin-agent">${esc(command.agent?.name || 'مساعد إداري')}</span><span class="badge ${stateClass(command.state || command.status)}">${esc(stateLabels[command.state || command.status] || command.state || command.status)}</span><span class="small muted">#${esc(command.id)} · ${fmt(command.createdAt)}</span></div>
      <div class="admin-command-text">${esc(command.text)}</div>
      ${!isFcmCommand(command) && Array.isArray(command.plan) && command.plan.length ? `<div class="command-plan">${command.plan.map((step, index) => `<span>${index + 1}. ${esc(dialogueText(step))}</span>`).join('')}</div>` : ''}
      ${resultCard(command)}
      ${approvalCard(command)}
      ${['planned', 'awaiting_approval'].includes(command.state || command.status) ? `<div class="actions" style="margin-top:8px"><button class="btn sm danger" data-cancel-command="${esc(command.id)}">إلغاء</button></div>` : ''}
    </div>`;
  };
  const taskFilter = S.commandTaskFilter || 'all';
  const tasks = (chat.tasks || []).filter(Boolean);
  const visibleTasks = tasks.filter((task) => taskFilterMatch(task, taskFilter));
  const taskRows = visibleTasks.map((task) => `<div class="list-row task-row">
    <div><strong>#${task.id} ${esc(task.name)}</strong><div class="small muted">${esc(task.commandText)} · ${esc(task.taskType)} · ${esc(task.scheduleKind)}${task.nextRunAt ? ` · ${fmt(task.nextRunAt)}` : ''}</div>${task.lastStatus ? `<div class="small muted">آخر تنفيذ: ${esc(task.lastStatus)} · ${fmt(task.lastRunAt)}</div>` : ''}</div>
    <div class="actions"><span class="badge ${task.status === 'active' ? 'active' : task.status === 'cancelled' ? 'error' : 'pending'}">${esc(task.status)}</span>
      <button class="btn sm" data-task-run="${task.id}">تشغيل</button>
      ${task.status === 'active' ? `<button class="btn sm" data-task-pause="${task.id}">إيقاف</button>` : task.status === 'paused' || task.status === 'awaiting_approval' ? `<button class="btn sm" data-task-resume="${task.id}">استئناف</button>` : ''}
      <button class="btn sm" data-task-detail="${task.id}">تفاصيل</button>
      <button class="btn sm" data-task-history="${task.id}">السجل</button>
      <button class="btn sm danger" data-task-cancel="${task.id}">إلغاء</button>
    </div></div>`).join('');
  const capabilityGroups = environments.map((environment) => {
    const items = (environment.capabilities || []).filter((item) => item.available !== false);
    if (!items.length) return '';
    return `<div class="capability-group"><div class="small muted">${esc(environment.name)}</div><div class="capability-chips">${items.map((item) => `<span class="badge inactive" title="${esc(item.description || '')}">${esc(item.name)}${item.approval ? ' · موافقة' : ''}</span>`).join('')}</div></div>`;
  }).join('');
  const capabilityChips = capabilityGroups || (chat.capabilities || []).filter((item) => item.available !== false).map((item) => `<span class="badge inactive" title="${esc(item.description)}">${esc(item.name)}</span>`).join(' ');
  const deviceRows = (deviceCommands.items || []).map((item) => `<div class="list-row"><div><strong>${esc(item.capability)}</strong><div class="small muted">${esc(item.deviceName)} · ${fmt(item.createdAt)}${item.error ? ` · ${esc(item.error)}` : ''}</div></div><div class="actions"><span class="badge ${item.status === 'succeeded' ? 'active' : ['failed','expired','cancelled','rejected'].includes(item.status) ? 'error' : 'pending'}">${esc(item.status)}</span>${['queued','delivered'].includes(item.status) ? `<button class="btn sm danger" data-cancel-device-command="${item.id}">إلغاء</button>` : ''}</div></div>`).join('');
  const aiProviders = (monitoring.providers || []).filter((provider) => provider.enabled);
  const primaryProvider = aiProviders[0] || null;
  const wideViewport = typeof window.matchMedia === 'function' ? window.matchMedia('(min-width: 1100px)').matches : true;
  if (!S.chatDrawerUserSet) S.chatDrawer = wideViewport ? (S.chatDrawer || 'conversations') : null;
  const drawerTab = S.chatDrawer || 'conversations';
  const drawerOpen = S.chatDrawer !== null;
  const sessionSearch = String(S.chatSearch || '').trim();
  const sessionRows = chatSessionsList()
    .filter((item) => !sessionSearch || String(item.title).includes(sessionSearch) || String(item.id).includes(sessionSearch))
    .map((item) => {
      const current = item.id === chatSessionCurrent();
      return `<div class="ac-session ${current ? 'active' : ''}" data-session-row="${esc(item.id)}">
        <button type="button" class="ac-session-open" data-open-session="${esc(item.id)}" aria-current="${current}">
          <strong>${esc(item.title)}</strong>
          <span class="small muted">${current ? 'المحادثة الحالية · ' : ''}${fmt(item.updatedAt || item.createdAt)}</span>
        </button>
        <div class="ac-session-tools">
          <button type="button" class="msg-tool" data-rename-session="${esc(item.id)}">إعادة تسمية</button>
          <button type="button" class="msg-tool" data-clear-session="${esc(item.id)}">مسح المحتوى</button>
          ${item.id === CHAT_SESSION_DEFAULT ? '' : `<button type="button" class="msg-tool danger" data-delete-session="${esc(item.id)}">حذف</button>`}
        </div>
      </div>`;
    }).join('');
  const conversationsPanel = `<div class="ac-drawer-panel" data-panel="conversations">
    <div class="ac-drawer-actions"><button type="button" class="btn sm primary" id="ac-new-chat">محادثة جديدة</button><button type="button" class="btn sm danger" id="ac-clear-all">مسح الكل</button></div>
    <label class="ac-search"><input type="search" id="ac-chat-search" value="${esc(sessionSearch)}" placeholder="بحث في المحادثات" aria-label="بحث في المحادثات"></label>
    <div class="ac-session-list">${sessionRows || '<div class="empty">لا توجد محادثة مطابقة</div>'}</div>
    <p class="small muted ac-drawer-note">كل محادثة تحتفظ بسياقها على الخادم. الأسماء تُحفظ في هذا المتصفح، ومسح المحادثة لا يحذف سجل التنفيذ أو التدقيق.</p>
  </div>`;
  const tasksPanel = `<div class="ac-drawer-panel" data-panel="tasks">
    <div class="toolbar"><div class="small muted">المهام والأوامر مع حالتها الفعلية.</div><button type="button" class="btn sm primary" id="new-automation">مهمة جديدة</button></div>
    <div class="tabs" id="task-filters">${[['all','الكل'],['active','نشطة'],['completed','مكتملة'],['failed','فاشلة'],['cancelled','ملغاة']].map(([key, label]) => `<button type="button" data-task-filter="${key}" class="${taskFilter === key ? 'active' : ''}">${label}</button>`).join('')}</div>
    <div class="list ac-task-list">${taskRows || '<div class="empty">لا توجد مهام في هذا التصنيف. اكتب في المحادثة: أنشئ مهمة لمراجعة الطلبات كل يوم.</div>'}</div>
    <div class="actions ac-drawer-actions"><button type="button" class="btn sm" id="ac-task-clear-log">مسح سجل العرض</button></div>
    <p class="small muted ac-drawer-note">«مسح سجل العرض» يخفي مخرجات الطرفية المعروضة فقط، ولا يمس سجل التدقيق الأمني على الخادم.</p>
  </div>`;
  const drawer = `<aside class="ac-drawer ${drawerOpen ? 'open' : ''}" id="ac-drawer" aria-label="المحادثات والمهام">
    <div class="ac-drawer-head">
      <div class="tabs ac-drawer-tabs" role="tablist" aria-label="أقسام اللوحة الجانبية">
        <button type="button" role="tab" data-chat-drawer="conversations" aria-selected="${drawerTab === 'conversations'}" class="${drawerTab === 'conversations' ? 'active' : ''}">المحادثات</button>
        <button type="button" role="tab" data-chat-drawer="tasks" aria-selected="${drawerTab === 'tasks'}" class="${drawerTab === 'tasks' ? 'active' : ''}">المهام <span class="badge ${pendingApprovals.length ? 'pending' : 'inactive'}">${tasks.length}</span></button>
      </div>
      <button type="button" class="btn sm" id="ac-drawer-close" aria-label="إغلاق اللوحة الجانبية">إغلاق</button>
    </div>
    ${conversationsPanel.replace('class="ac-drawer-panel"', `class="ac-drawer-panel"${drawerTab === 'tasks' ? ' hidden' : ''}`)}
    ${tasksPanel.replace('class="ac-drawer-panel"', `class="ac-drawer-panel"${drawerTab === 'tasks' ? '' : ' hidden'}`)}
  </aside>`;
  const chosenEnv = environments.find((environment) => environment.id === selectedEnvironment) || null;
  const connectedEnvs = environments.filter((environment) => environment.available && environment.connected).length;
  const header = `<header class="ac-head">
    <div class="ac-identity">
      <span class="ac-avatar" aria-hidden="true">AI</span>
      <div class="ac-identity-text">
        <strong>المساعد الإداري</strong>
        <div class="small muted ac-status"><span class="dot ${esc(S.wsState?.state || 'off')}"></span>${esc(S.wsState?.label || 'غير متصل')} · ${esc(chatSessionTitle())}</div>
      </div>
    </div>
    <div class="ac-head-actions">
      <button type="button" class="status-pill ${primaryProvider ? 'warn' : 'off'}" data-open-view="ai" title="المزود المهيأ للتحليل؛ افتح إعدادات الذكاء الاصطناعي لاختبار اتصاله وتبديل النموذج">${primaryProvider ? `AI: ${esc(primaryProvider.name)} (مهيّأ)` : 'AI: محلل محلي'} ‹</button>
      <button type="button" class="btn sm" id="ac-drawer-toggle" aria-expanded="${drawerOpen}" aria-controls="ac-drawer">المحادثات</button>
      <button type="button" class="btn sm primary" id="reset-admin-chat">محادثة جديدة</button>
      <button type="button" class="btn sm" id="ac-clear-chat">مسح الدردشة</button>
      <button type="button" class="btn sm" id="refresh-commands">تحديث</button>
    </div>
  </header>`;
  const envStrip = `<details class="ac-env" id="ac-env" ${S.chatEnvOpen ? 'open' : ''}>
    <summary>
      <span class="ac-env-label">بيئة التنفيذ</span>
      <span class="ac-env-current"><span class="dot ${chosenEnv ? environmentDot(chosenEnv) : 'warn'}"></span>${esc(ENV_LABELS[selectedEnvironment] || selectedEnvironment)}</span>
      <span class="small muted">${connectedEnvs}/${environments.length} متصلة</span>
    </summary>
    <div class="ac-env-body">${environmentBarHtml(environments, selectedEnvironment, chat.dialogue, { head: false })}</div>
  </details>`;
  const thread = `<div class="ac-scroll" id="admin-chat-body" role="log" aria-label="سجل الحوار الإداري" aria-live="polite">
    <div class="ac-thread">
      ${chat.dialogue?.expired && !chat.dialogue?.plan ? '<div class="note">انتهى سياق الحوار. ابدأ محادثة جديدة لاستعادة سياق واضح.</div>' : ''}
      ${history.length ? history.map((message, index) => adminDialogueMessage(message, history, index)).join('') : adminEmptyStateHtml()}
      ${draftPlanHtml(chat.dialogue)}${promptChatHtml(chat.dialogue)}
      ${messages.length ? `<div class="command-records">${messages.map(messageHtml).join('')}</div>` : ''}
      <details class="ac-exec" id="ac-exec" open>
        <summary><span>مراقبة التنفيذ</span><span class="badge ${lastCommand ? stateClass(lastCommand.state || lastCommand.status) : 'inactive'}">${esc(lastCommand ? (stateLabels[lastCommand.state || lastCommand.status] || '—') : 'لا يوجد')}</span></summary>
        ${executionPanelHtml(lastCommand)}
        <details class="exec-terminal" open>
          <summary>سجل التنفيذ الطرفي (Terminal Live Logs)</summary>
          <pre id="admin-terminal-output" role="log" aria-live="polite">${esc(adminTerminalText(S.adminLogs || []))}</pre>
        </details>
        <div class="actions" style="margin-top:8px"><button type="button" class="btn sm" id="undo-chat-change">تراجع محلي</button></div>
      </details>
    </div>
  </div>`;
  const composer = `<form class="ac-composer" id="admin-chat-form">
    <div class="ac-composer-quick">
      <button type="button" class="msg-tool" id="resolve-environment">تحليل الطلب</button>
      <button type="button" class="msg-tool" id="understand-command">اختبار الفهم</button>
      <button type="button" class="msg-tool" id="plan-command">عرض الخطة فقط</button>
      <span id="environment-result" class="small muted" aria-live="polite"></span>
    </div>
    <div class="ac-composer-box">
      <textarea id="command-text" rows="1" aria-label="رسالة المساعد الإداري" placeholder="اكتب طلبك بالعربية… مثال: حلل مبيعات آخر سبعة أيام">${esc(S.adminDraft)}</textarea>
      <button class="ac-send" type="submit" id="run-command" aria-label="إرسال"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false"><path d="M3.4 20.4 21 12 3.4 3.6l.2 6.5L15 12 3.6 13.9z" fill="currentColor"/></svg><span class="sr-only">إرسال</span></button>
    </div>
    <div class="ac-composer-foot small muted">Enter للإرسال · Shift+Enter لسطر جديد · الموافقة مطلوبة قبل أي إجراء حساس</div>
    <div id="command-result" class="note" style="margin-top:8px;${S.lastCommandStatus ? '' : 'display:none'}">${esc(S.lastCommandStatus)}</div>
  </form>`;
  const extras = `<section class="ac-extras">
    <details class="ac-extra" ${pendingApprovals.length ? 'open' : ''} id="pending-approvals-box">
      <summary>الموافقات المعلّقة (${pendingApprovals.length})<span class="small muted">كل الأوامر بانتظار موافقتك — وافق أو ارفض من هنا مباشرة</span></summary>
      <div class="ac-extra-body">
        ${pendingApprovals.length ? pendingApprovals.map((command) => `
          <div class="approval-card" style="margin-bottom:10px">
            <div class="approval-title">أمر #${esc(command.id)} · ${esc(fmt(command.createdAt))} · بانتظار الموافقة</div>
            <div class="approval-row"><span>العملية</span><strong>${esc(command.result?.capability || command.intent || '—')}</strong></div>
            <div class="approval-row"><span>الوصف</span><strong>${esc(command.result?.summary || command.text || '—')}</strong></div>
            <div class="approval-row"><span>البيئة</span><strong>${esc(ENV_LABELS[command.result?.environment] || command.result?.environment || '—')}</strong></div>
            <div class="approval-row"><span>الجهاز/الخدمة</span><strong>${esc(command.result?.service || command.result?.deviceName || '—')}</strong></div>
            <div class="approval-row"><span>المستلم</span><strong>${esc(command.result?.recipient || '—')}</strong></div>
            <div class="approval-row"><span>نص الرسالة</span><strong>${esc(command.result?.messageText || '—')}</strong></div>
            <div class="approval-row"><span>مستوى الخطورة</span><strong>${esc(riskLabel[command.result?.risk] || command.result?.risk || '—')}</strong></div>
            <div class="approval-actions">
              <button type="button" class="btn sm primary" data-approve-command="${esc(command.id)}">موافقة وتنفيذ</button>
              <button type="button" class="btn sm danger" data-reject-command="${esc(command.id)}">رفض</button>
              <button type="button" class="btn sm" data-cancel-command="${esc(command.id)}">إلغاء</button>
            </div>
          </div>`).join('') : '<div class="empty">لا توجد أوامر بانتظار الموافقة حاليًا</div>'}
      </div>
    </details>
    <details class="ac-extra" open>
      <summary>خطط الإشعارات المحلية (FCM)<span class="small muted">موافقة مستقلة وتأكيد قبل أي إرسال</span></summary>
      ${fcmPlansHtml(fcmPlans, fcmData == null)}
    </details>
    <details class="ac-extra">
      <summary>أدوات ووكلاء<span class="small muted">القدرات · الوكلاء · أوامر الأجهزة</span></summary>
      <div class="ac-extra-body">
        <div class="toolbar"><div class="small muted">القدرات المسجلة حسب البيئة</div></div>
        <div class="capability-groups">${capabilityChips || '<div class="empty">لا توجد قدرات مسجلة</div>'}</div>
        <div class="toolbar" style="margin-top:12px"><div><h3>الوكلاء</h3><div class="small muted">${(agents.items || []).length} وكيل</div></div><button type="button" class="btn sm" id="new-agent">إضافة وكيل</button></div>
        <div class="list">${(agents.items || []).map((agent) => `<div class="list-row"><div><strong>${esc(agent.name)}</strong><div class="small muted">${esc((agent.capabilities || []).join(' · '))}</div></div><span class="badge ${agent.enabled ? 'active' : 'inactive'}">${agent.enabled ? 'جاهز' : 'متوقف'}</span></div>`).join('') || '<div class="empty">لا يوجد وكلاء مسجلون</div>'}</div>
        <div class="toolbar" style="margin-top:12px"><div><h3>أوامر الأجهزة</h3><div class="small muted">${(deviceCommands.items || []).length} أمر</div></div></div>
        <div class="list">${deviceRows || '<div class="empty">لا توجد أوامر أجهزة</div>'}</div>
      </div>
    </details>
  </section>`;
  $('#content').innerHTML = `<div class="assistant-chat ${drawerOpen ? 'drawer-open' : ''}">
    ${header}
    ${envStrip}
    <div class="ac-body">${thread}${drawer}</div>
    <div class="ac-backdrop" id="ac-backdrop"></div>
    ${composer}
  </div>
  ${extras}`;
  fitChatHeight();
  const chatBody = $('#admin-chat-body');
  if (chatBody) {
    const anchor = chatBody.querySelector?.('.command-records .admin-command:last-child')
      || [...(chatBody.querySelectorAll?.('.msg') || [])].pop();
    if (anchor && typeof anchor.scrollIntoView === 'function') anchor.scrollIntoView({ block: 'nearest' });
    else chatBody.scrollTop = chatBody.scrollHeight;
  }
  api(`/api/ai/chat/logs?sessionId=${encodeURIComponent(chatSessionCurrent())}`).then((data) => {
    if (generation !== S.adminRenderGeneration || !isAdmin() || S.view !== 'command-center') return;
    for (const row of data.items || []) receiveAdminLog(row);
  }).catch(() => {});
  $('#undo-chat-change').onclick = () => adminChatRequest('/api/ai/chat', { method: 'POST', body: { text: 'تراجع', execute: true } });
  $$('[data-approve-prompt]').forEach((button) => { button.onclick = () => adminChatRequest('/api/ai/chat/prompts/review', { method: 'POST', body: { reviewId: button.dataset.approvePrompt, approve: true } }); });
  $$('[data-reject-prompt]').forEach((button) => { button.onclick = () => adminChatRequest('/api/ai/chat/prompts/review', { method: 'POST', body: { reviewId: button.dataset.rejectPrompt, approve: false } }); });
  const envPanel = $('#ac-env');
  if (envPanel && envPanel.addEventListener) {
    envPanel.addEventListener('toggle', () => { S.chatEnvOpen = envPanel.open; });
  }
  $$('[data-env]').forEach((button) => {
    button.onclick = () => {
      if (S.adminBusy || button.disabled) return;
      S.commandEnv = button.dataset.env || 'auto';
      S.chatEnvOpen = false;
      renderCommandCenter().catch((error) => toast(error.message, 'error'));
    };
  });
  const sshRefresh = (note) => { S.sshNote = note || ''; return renderCommandCenter().catch((error) => toast(error.message, 'error')); };
  const sshStepsNote = (result) => (Array.isArray(result?.steps) ? result.steps : []).map((step) => `${step.ok ? '✓' : '✕'} ${step.label}${step.detail ? `: ${step.detail}` : ''}`).join(' · ');
  $$('[data-suggestion]').forEach((button) => {
    button.onclick = () => { const input = $('#command-text'); if (!input) return; input.value = button.dataset.suggestion; input.focus(); };
  });
  $('#open-ssh-manager')?.addEventListener('click', () => {
    S.commandEnv = 'ssh';
    S.chatEnvOpen = true;
    renderCommandCenter().catch((error) => toast(error.message, 'error'));
  });
  $$('[data-open-view]').forEach((button) => {
    button.addEventListener('click', () => { navigate(button.dataset.openView).catch((error) => toast(error.message, 'error')); });
  });
  $('#ssh-new')?.addEventListener('click', () => { S.sshForm = { authType: 'key', port: 22, enabled: true }; renderCommandCenter().catch((error) => toast(error.message, 'error')); });
  $('#ssh-cancel')?.addEventListener('click', () => { S.sshForm = null; renderCommandCenter().catch((error) => toast(error.message, 'error')); });
  $('#ssh-auth')?.addEventListener('change', () => {
    if (!S.sshForm) return;
    S.sshForm = { ...S.sshForm, authType: $('#ssh-auth').value, name: $('#ssh-name').value, host: $('#ssh-host').value, port: $('#ssh-port').value, username: $('#ssh-user').value };
    renderCommandCenter().catch((error) => toast(error.message, 'error'));
  });
  $$('[data-ssh-edit]').forEach((button) => {
    button.onclick = () => {
      const item = (S.commandEnvironments.find((env) => env.id === 'ssh')?.items || []).find((row) => String(row.id) === button.dataset.sshEdit);
      if (!item) return;
      S.sshForm = { ...item, secret: '', passphrase: '' };
      renderCommandCenter().catch((error) => toast(error.message, 'error'));
    };
  });
  $('#ssh-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const payload = {
      name: $('#ssh-name').value.trim(),
      host: $('#ssh-host').value.trim(),
      port: Number($('#ssh-port').value) || 22,
      username: $('#ssh-user').value.trim(),
      authType: $('#ssh-auth').value,
      secret: $('#ssh-secret').value,
      passphrase: $('#ssh-passphrase').value,
      enabled: $('#ssh-enabled').checked,
      allowCustom: $('#ssh-custom').checked
    };
    try {
      if (S.sshForm?.id) await api(`/api/ssh/connections/${S.sshForm.id}`, { method: 'PATCH', body: payload });
      else await api('/api/ssh/connections', { method: 'POST', body: payload });
      S.sshForm = null;
      await sshRefresh('تم حفظ الاتصال. اختبره ثم اعتمد بصمة مفتاح المضيف قبل التشخيص.');
    } catch (error) { S.sshNote = error.message; await sshRefresh(error.message); }
  });
  $$('[data-ssh-test]').forEach((button) => {
    button.onclick = async () => {
      button.disabled = true;
      try {
        const result = await api(`/api/ssh/connections/${button.dataset.sshTest}/test`, { method: 'POST' });
        await sshRefresh(`${result.ok ? 'نجح الاختبار' : 'فشل الاختبار'} — ${sshStepsNote(result) || result.error || ''}`);
      } catch (error) { await sshRefresh(`تعذر الاختبار: ${error.message}`); }
    };
  });
  $$('[data-ssh-trust]').forEach((button) => {
    button.onclick = async () => {
      if (!confirm('اعتماد بصمة مفتاح المضيف هذه؟ لن يُقبل اتصال ببصمة مختلفة بعد الآن.')) return;
      try {
        await api(`/api/ssh/connections/${button.dataset.sshTrust}/trust`, { method: 'POST', body: { fingerprint: button.dataset.fingerprint } });
        await sshRefresh('تم اعتماد بصمة المضيف. يمكنك الآن تشغيل التشخيص.');
      } catch (error) { await sshRefresh(`تعذر اعتماد البصمة: ${error.message}`); }
    };
  });
  $$('[data-ssh-diagnose]').forEach((button) => {
    button.onclick = async () => {
      button.disabled = true;
      try {
        const result = await api('/api/ai/chat/route', { method: 'POST', body: { capability: 'ssh.diagnose', params: { connectionId: Number(button.dataset.sshDiagnose) }, execute: true } });
        const report = result?.result?.data?.report || result?.result?.message || result?.error;
        await sshRefresh(report ? `نتيجة التشخيص: ${report}` : 'أُرسل التشخيص؛ راجع المهام للتفاصيل.');
      } catch (error) { await sshRefresh(`فشل التشخيص: ${error.message}`); }
    };
  });
  $$('[data-ssh-delete]').forEach((button) => {
    button.onclick = async () => {
      if (!confirm('حذف اتصال SSH هذا وسجل تنفيذه؟ لا يمكن التراجع.')) return;
      try {
        await api(`/api/ssh/connections/${button.dataset.sshDelete}`, { method: 'DELETE' });
        await sshRefresh('تم حذف الاتصال.');
      } catch (error) { await sshRefresh(`تعذر الحذف: ${error.message}`); }
    };
  });
  $('#resolve-environment').onclick = async () => {
    const box = $('#environment-result');
    const text = ($('#command-text')?.value || '').trim() || [...history].reverse().find((item) => item.role === 'user')?.text || '';
    if (!text) { box.textContent = 'اكتب طلبًا أولًا ليحلله المساعد ويحدد البيئة.'; return; }
    box.textContent = 'جارٍ تحليل الطلب…';
    try {
      const result = await api('/api/ai/environments/resolve', { method: 'POST', body: { text } });
      if (result.environment) {
        box.innerHTML = `<strong>${esc(ENV_LABELS[result.environment] || result.environment)}</strong> — ${esc(result.reason || '')}${result.available ? ` <button type="button" class="btn sm" id="use-resolved-env" data-env="${esc(result.environment)}">استخدم هذه البيئة</button>` : ' <span class="badge error">غير متاحة</span>'}`;
        const use = $('#use-resolved-env');
        if (use) use.onclick = () => { S.commandEnv = use.dataset.env; renderCommandCenter().catch((error) => toast(error.message, 'error')); };
      } else {
        box.innerHTML = `${esc(result.reason || 'لم أحدد البيئة')}${Array.isArray(result.candidates) && result.candidates.length ? `<div class="small muted">الخيارات: ${esc(result.candidates.map((item) => item.name).join('، '))}</div>` : ''}`;
      }
    } catch (error) { box.textContent = error.message; }
  };
  async function submitCommand(execute) {
    if (S.adminBusy || !isAdmin()) return;
    const input = $('#command-text');
    const draft = input.value;
    const text = draft.trim();
    if (!text) return toast('اكتب الأمر أولًا', 'error');
    S.adminDraft = draft;
    const box = $('#command-result'); box.style.display = 'block'; box.textContent = 'جارٍ إرسال الرسالة…';
    showAdminEcho(text);
    showAdminThinking();
    await adminChatRequest('/api/ai/chat', { method: 'POST', body: { text, execute, environment: S.commandEnv || 'auto' } }, () => {
      if (S.adminDraft === draft) { S.adminDraft = ''; input.value = ''; }
      box.textContent = S.lastCommandStatus;
    });
  }
  $('#admin-chat-form').onsubmit = (event) => { event.preventDefault(); submitCommand(true); };
  $('#command-text').oninput = (event) => { S.adminDraft = event.target.value; growComposer(event.target); };
  growComposer($('#command-text'));
  const chatShell = $('.assistant-chat');
  if (chatShell) {
    chatShell.onkeydown = (event) => {
      if (event.key === 'Escape' && S.chatDrawer !== null) { S.chatDrawerUserSet = true; S.chatDrawer = null; rerender(); }
    };
  }
  $('#command-text').onkeydown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); submitCommand(true); }
  };
  $('#plan-command').onclick = () => submitCommand(false);
  $('#refresh-commands').onclick = guard(async () => { if (!S.adminBusy) await renderCommandCenter(); });
  const startNewChat = async () => {
    if (S.adminBusy || !isAdmin()) return;
    const id = chatSessionCreate();
    if (!chatSessionSwitch(id)) return;
    await adminChatRequest('/api/ai/chat/reset', { method: 'POST', body: { environment: S.commandEnv || 'auto' } }, (response) => {
      S.adminDialogue = response?.dialogue || null;
      S.planEditor = null;
    });
  };
  const resetSessionContent = async (id, note) => {
    await api('/api/ai/chat/reset', { method: 'POST', body: { sessionId: id, environment: S.commandEnv || 'auto' } });
    if (id === chatSessionCurrent()) {
      S.adminDialogue = null;
      S.adminCommands = [];
      S.planEditor = null;
      S.lastCommandStatus = '';
    }
    chatSessionTouch(id);
    if (note) toast(note, 'ok');
  };
  const rerender = () => renderCommandCenter().catch((error) => toast(error.message, 'error'));
  const on = (selector, handler) => { const node = $(selector); if (node) node.onclick = handler; };
  $('#reset-admin-chat').onclick = startNewChat;
  on('#ac-new-chat', startNewChat);
  on('#ac-clear-chat', async () => {
    if (S.adminBusy || !isAdmin() || !confirm('مسح محتوى هذه المحادثة؟ سيبدأ السياق من جديد، ولن يُحذف سجل التنفيذ أو التدقيق.')) return;
    try { await resetSessionContent(chatSessionCurrent(), 'تم مسح محتوى المحادثة'); await rerender(); }
    catch (error) { toast(error.message, 'error'); }
  });
  on('#ac-drawer-toggle', () => { S.chatDrawerUserSet = true; S.chatDrawer = S.chatDrawer === null ? 'conversations' : null; rerender(); });
  on('#ac-drawer-close', () => { S.chatDrawerUserSet = true; S.chatDrawer = null; rerender(); });
  on('#ac-backdrop', () => { S.chatDrawerUserSet = true; S.chatDrawer = null; rerender(); });
  $$('[data-chat-drawer]').forEach((button) => { button.onclick = () => { S.chatDrawerUserSet = true; S.chatDrawer = button.dataset.chatDrawer; rerender(); }; });
  $$('[data-open-session]').forEach((button) => {
    button.onclick = async () => {
      if (S.adminBusy || button.dataset.openSession === chatSessionCurrent()) return;
      if (!chatSessionSwitch(button.dataset.openSession)) return;
      await rerender();
    };
  });
  $$('[data-rename-session]').forEach((button) => {
    button.onclick = () => {
      const id = button.dataset.renameSession;
      const next = prompt('اسم المحادثة', chatSessionTitle(id));
      if (next == null) return;
      if (!chatSessionRename(id, next)) { toast('لم يتغير الاسم: اكتب اسمًا صالحًا', 'error'); return; }
      rerender();
    };
  });
  $$('[data-clear-session]').forEach((button) => {
    button.onclick = async () => {
      const id = button.dataset.clearSession;
      if (!isAdmin() || !confirm(`مسح محتوى «${chatSessionTitle(id)}»؟ لا يتأثر سجل التدقيق.`)) return;
      try { await resetSessionContent(id, 'تم مسح محتوى المحادثة'); await rerender(); }
      catch (error) { toast(error.message, 'error'); }
    };
  });
  $$('[data-delete-session]').forEach((button) => {
    button.onclick = async () => {
      const id = button.dataset.deleteSession;
      if (!isAdmin() || !confirm(`حذف «${chatSessionTitle(id)}» من القائمة ومسح سياقها على الخادم؟`)) return;
      try {
        await api('/api/ai/chat/reset', { method: 'POST', body: { sessionId: id } });
        chatSessionForget(id);
        toast('تم حذف المحادثة من القائمة', 'ok');
        await rerender();
      } catch (error) { toast(error.message, 'error'); }
    };
  });
  on('#ac-clear-all', async () => {
    if (!isAdmin() || !confirm('مسح محتوى كل المحادثات وإرجاع القائمة إلى محادثة واحدة؟ لن يُحذف سجل التدقيق أو التنفيذ.')) return;
    try {
      for (const item of chatSessionsList()) await api('/api/ai/chat/reset', { method: 'POST', body: { sessionId: item.id } });
      S.chatSessions = [{ id: CHAT_SESSION_DEFAULT, title: 'المحادثة الإدارية', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }];
      chatSessionsSave();
      chatSessionSwitch(CHAT_SESSION_DEFAULT);
      toast('تم مسح المحادثات', 'ok');
      await rerender();
    } catch (error) { toast(error.message, 'error'); }
  });
  $('#ac-chat-search')?.addEventListener('input', (event) => {
    S.chatSearch = event.target.value;
    const term = String(S.chatSearch).trim();
    $$('[data-session-row]').forEach((row) => row.classList.toggle('hidden', !!term && !row.textContent.includes(term)));
  });
  on('#ac-task-clear-log', () => {
    if (!confirm('مسح مخرجات الطرفية المعروضة فقط؟ سجل التدقيق على الخادم لا يتأثر.')) return;
    S.adminLogs = [];
    const output = $('#admin-terminal-output');
    if (output) output.textContent = '';
    toast('تم مسح سجل العرض فقط', 'ok');
  });
  $$('[data-copy-reply]').forEach((button) => {
    button.onclick = async () => {
      const text = button.closest('.msg')?.querySelector('.reply, .bubble')?.textContent || '';
      try { await navigator.clipboard.writeText(text); toast('تم نسخ الرد', 'ok'); }
      catch { toast('تعذر النسخ من المتصفح', 'error'); }
    };
  });
  $$('[data-retry-reply]').forEach((button) => {
    button.onclick = () => {
      const input = $('#command-text');
      if (!input) return;
      input.value = button.dataset.retryText || '';
      S.adminDraft = input.value;
      input.focus();
      toast('النص جاهز في المربع؛ أرسله عند التأكد', 'ok');
    };
  });
  $$('[data-reply-details]').forEach((button) => {
    button.onclick = () => {
      const details = button.closest('.msg')?.querySelector('.msg-details');
      if (!details) return;
      details.hidden = !details.hidden;
      button.setAttribute('aria-expanded', String(!details.hidden));
    };
  });
  const plan = chat.dialogue?.plan;
  if (plan && $('#draft-plan')) {
    const openEditor = (task = null) => {
      if (S.adminBusy) return;
      S.planEditor = { planId: plan.id, taskId: task?.id ?? null, text: task?.text || task?.title || '' };
      $('#plan-task-label').textContent = task ? 'تعديل المهمة' : 'مهمة جديدة';
      $('#plan-task-text').value = S.planEditor.text;
      $('#plan-task-form').classList.remove('hidden');
      $('#plan-task-text').focus();
    };
    $('#plan-add-task').onclick = () => openEditor();
    $$('[data-plan-edit]').forEach((button) => { button.onclick = () => openEditor(plan.tasks.find((task) => task && String(task.id) === button.dataset.planEdit)); });
    $$('[data-plan-remove]').forEach((button) => {
      button.onclick = async () => {
        if (S.adminBusy || !confirm('حذف هذه المهمة من الخطة؟')) return;
        const task = plan.tasks.find((item) => item && String(item.id) === button.dataset.planRemove);
        if (!task) return;
        await adminChatRequest('/api/ai/chat/plan', { method: 'PATCH', body: { planId: plan.id, action: 'remove', taskId: task.id } }, () => {
          if (S.planEditor?.taskId === task.id) S.planEditor = null;
        });
      };
    });
    $('#plan-task-text').oninput = (event) => { if (S.planEditor) S.planEditor.text = event.target.value; };
    $('#plan-task-cancel').onclick = () => { if (!S.adminBusy) { S.planEditor = null; $('#plan-task-form').classList.add('hidden'); } };
    $('#plan-task-form').onsubmit = async (event) => {
      event.preventDefault();
      if (S.adminBusy || !S.planEditor) return;
      const text = $('#plan-task-text').value.trim();
      if (!text) return;
      const editor = S.planEditor;
      const submittedText = $('#plan-task-text').value;
      editor.text = submittedText;
      await adminChatRequest('/api/ai/chat/plan', { method: 'PATCH', body: {
        planId: plan.id, action: editor.taskId == null ? 'add' : 'replace', taskId: editor.taskId ?? undefined, text
      } }, () => { if (S.planEditor === editor && editor.text === submittedText) S.planEditor = null; });
    };
    $('#execute-chat-plan').onclick = async () => {
      if (S.adminBusy || !confirm('تشغيل مهام الخطة الحالية حسب اعتمادياتها؟ العمليات الحساسة ستحتاج موافقة منفصلة.')) return;
      await adminChatRequest('/api/ai/chat/plan/execute', { method: 'POST', body: { planId: plan.id } });
    };
  }
  setAdminChatBusy(S.adminBusy);
  $('#new-agent').onclick = () => agentModal();
  $('#new-automation').onclick = () => automationModal();
  $('#understand-command').onclick = async () => {
    if (S.adminBusy) return;
    const text = $('#command-text').value.trim();
    if (!text) return toast('اكتب الأمر أولًا', 'error');
    const box = $('#command-result'); box.style.display = 'block'; box.textContent = 'جارٍ اختبار الفهم…';
    setAdminChatBusy(true);
    try {
      const result = await api('/api/ai/understand', { method: 'POST', body: { text } });
      box.innerHTML = `<strong>${esc(result.label)}</strong><br>الوكيل: ${esc(result.agent?.name || '—')}<br>المصدر: ${esc(result.understanding)}${result.model ? ` · النموذج: ${esc(result.model)}` : ''}<br>الثقة: ${result.confidence == null ? 'غير متاحة' : `${Math.round(result.confidence * 100)}%`}${result.clarification ? `<br>سؤال التوضيح: ${esc(result.clarification)}` : ''}${result.notice ? `<br><span class="muted">${esc(result.notice)}</span>` : ''}`;
    } catch (error) { box.textContent = error.message; }
    finally { setAdminChatBusy(false); }
  };
  $$('[data-task-filter]').forEach((button) => {
    button.onclick = () => { S.commandTaskFilter = button.dataset.taskFilter; renderCommandCenter().catch((error) => toast(error.message, 'error')); };
  });
  $$('[data-command-detail]').forEach((button) => {
    button.onclick = () => {
      const command = messages.find((item) => String(item.id) === String(button.dataset.commandDetail));
      if (!command) return;
      const result = command.result || {};
      modal(`تفاصيل الأمر #${command.id}`, `<dl class="kv">
        <dt>الطلب</dt><dd class="dialogue-copy">${esc(command.text)}</dd>
        <dt>الحالة</dt><dd>${esc(stateLabels[command.state || command.status] || command.status)}</dd>
        <dt>البيئة</dt><dd>${esc(ENV_LABELS[result.environment] || result.environment || '—')}</dd>
        <dt>الجهاز/الخدمة</dt><dd>${esc(result.service || result.deviceName || '—')}</dd>
        <dt>الخطورة</dt><dd>${esc(riskLabel[result.risk] || result.risk || '—')}</dd>
        <dt>التحقق</dt><dd>${command.state === 'completed_verified' ? 'تم التحقق من النتيجة' : 'لم يُتحقق بعد'}</dd>
        <dt>أُنشئ</dt><dd>${fmt(command.createdAt)}</dd>
        <dt>آخر تحديث</dt><dd>${fmt(command.updatedAt)}</dd>
      </dl>
      ${Array.isArray(command.plan) && command.plan.length ? `<h4>خطة التنفيذ</h4><ol>${command.plan.map((step) => `<li class="dialogue-copy">${esc(dialogueText(step))}</li>`).join('')}</ol>` : ''}
      ${result.summary || result.message ? `<div class="note">${esc(dialogueText(result.summary || result.message))}</div>` : ''}
      ${result.error || command.error ? `<div class="note danger">${esc(dialogueText(result.error || command.error))}</div>` : ''}
      ${result.data != null ? `<details open><summary>بيانات النتيجة</summary><pre class="dialogue-copy">${esc(JSON.stringify(result.data, null, 2))}</pre></details>` : ''}`,
      async () => closeModal(), { wide: true });
    };
  });
  $$('[data-task-detail]').forEach((button) => {
    button.onclick = async () => {
      const task = tasks.find((item) => String(item.id) === String(button.dataset.taskDetail));
      try {
        const runs = await api(`/api/ai/tasks/${encodeURIComponent(button.dataset.taskDetail)}/history`);
        modal(`تفاصيل المهمة #${button.dataset.taskDetail}`, `<dl class="kv">
          <dt>الاسم</dt><dd>${esc(task?.name || '—')}</dd>
          <dt>الأمر</dt><dd class="dialogue-copy">${esc(task?.commandText || '—')}</dd>
          <dt>النوع</dt><dd>${esc(task?.taskType || '—')} · ${esc(task?.scheduleKind || '—')}</dd>
          <dt>الحالة</dt><dd>${esc(task?.status || '—')}</dd>
          <dt>الموعد القادم</dt><dd>${fmt(task?.nextRunAt)}</dd>
        </dl>
        <h4>سجل التنفيذ</h4><div class="list">${(runs.items || []).map((run) => `<div class="list-row"><div><strong>${esc(run.status)}</strong><div class="small muted">${fmt(run.startedAt)}${run.error ? ` · ${esc(run.error)}` : ''}</div></div><span class="badge ${run.status === 'succeeded' ? 'active' : run.status === 'failed' ? 'error' : 'pending'}">${esc(run.status)}</span></div>`).join('') || '<div class="empty">لا يوجد سجل بعد</div>'}</div>`,
        async () => closeModal(), { wide: true });
      } catch (error) { toast(error.message, 'error'); }
    };
  });
  $$('[data-retry-command]').forEach((button) => {
    button.onclick = () => {
      const command = messages.find((item) => String(item.id) === String(button.dataset.retryCommand));
      if (!command || S.adminBusy) return;
      const input = $('#command-text');
      S.adminDraft = command.text;
      if (input) input.value = command.text;
      submitCommand(true);
    };
  });
  $$('[data-approval-edit]').forEach((button) => {
    button.onclick = () => {
      const input = $('#command-text');
      if (!input) return;
      S.adminDraft = 'عدّل الطلب: ';
      input.value = S.adminDraft;
      input.focus();
    };
  });
  $$('[data-cancel-device-command]').forEach((button) => { button.onclick = () => adminChatRequest(`/api/android/commands/${encodeURIComponent(button.dataset.cancelDeviceCommand)}/cancel`, { method: 'POST' }); });
  $$('[data-approve-command]').forEach((button) => { button.onclick = () => adminChatRequest(`/api/ai/commands/${encodeURIComponent(button.dataset.approveCommand)}/approve`, { method: 'POST' }); });
  $$('[data-reject-command]').forEach((button) => { button.onclick = () => adminChatRequest(`/api/ai/commands/${encodeURIComponent(button.dataset.rejectCommand)}/reject`, { method: 'POST', body: { reason: 'رفض من المحادثة الإدارية' } }); });
  $$('[data-cancel-command]').forEach((button) => { button.onclick = () => adminChatRequest(`/api/ai/commands/${encodeURIComponent(button.dataset.cancelCommand)}/cancel`, { method: 'POST' }); });
  $$('[data-task-run]').forEach((button) => { button.onclick = () => adminChatRequest(`/api/ai/tasks/${encodeURIComponent(button.dataset.taskRun)}/run`, { method: 'POST' }); });
  $$('[data-task-pause]').forEach((button) => { button.onclick = () => adminChatRequest(`/api/ai/tasks/${encodeURIComponent(button.dataset.taskPause)}/pause`, { method: 'POST' }); });
  $$('[data-task-resume]').forEach((button) => { button.onclick = () => adminChatRequest(`/api/ai/tasks/${encodeURIComponent(button.dataset.taskResume)}/resume`, { method: 'POST' }); });
  $$('[data-task-cancel]').forEach((button) => { button.onclick = async () => { if (!S.adminBusy && confirm('إلغاء هذه المهمة؟')) await adminChatRequest(`/api/ai/tasks/${encodeURIComponent(button.dataset.taskCancel)}/cancel`, { method: 'POST' }); }; });
  $$('[data-task-history]').forEach((button) => {
    button.onclick = async () => {
      try {
        const history = await api(`/api/ai/tasks/${button.dataset.taskHistory}/history`);
        modal('سجل تنفيذ المهمة', `<div class="list">${history.items.map((run) => `<div class="list-row"><div><strong>${esc(run.status)}</strong><div class="small muted">${fmt(run.startedAt)}${run.error ? ` · ${esc(run.error)}` : ''}</div></div><span class="badge ${run.status === 'succeeded' ? 'active' : run.status === 'failed' ? 'error' : 'pending'}">${esc(run.status)}</span></div>`).join('') || '<div class="empty">لا يوجد سجل بعد</div>'}</div>`, async () => closeModal());
      } catch (error) { toast(error.message, 'error'); }
    };
  });
  const bindFcmAction = (attribute, action) => $$(`[data-fcm-${attribute}]`).forEach((button) => {
    button.onclick = guard(async () => {
      if (!isAdmin() || S.adminBusy || button.dataset.locked === 'true') return;
      await action(button.dataset[`fcm${attribute[0].toUpperCase()}${attribute.slice(1)}`]);
    });
  });
  bindFcmAction('approve', (id) => fcmPlanRequest(id, 'approve'));
  bindFcmAction('confirm', confirmFcmLive);
  bindFcmAction('schedule', (id) => {
    const plan = fcmPlans.find((item) => item && String(item.id ?? item.planId) === String(id));
    if (plan) scheduleFcmPlan(plan);
  });
  bindFcmAction('simulate', async (id) => {
    if (confirm('إدراج اختبار Dry Run فقط؟ لن يرسل إشعار لأجهزة العملاء.')) await fcmPlanRequest(id, 'queue-simulation');
  });
  bindFcmAction('cancel', async (id) => {
    if (confirm(`إلغاء خطة FCM #${id}؟ لن تُرسل، وستُزال من منع التكرار، ويبقى سجلها محفوظًا.`)) await fcmPlanRequest(id, 'cancel');
  });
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
  const taskTypes = { instant: 'فورية', scheduled: 'مجدولة مرة واحدة', recurring: 'متكررة', event: 'مراقبة حدث', approval: 'تحتاج موافقة قبل التنفيذ' };
  const scheduleKinds = { interval: 'كل فترة', daily: 'يوميًا في وقت محدد', once: 'مرة واحدة' };
  const runAt = item?.runAt ? String(item.runAt).slice(0, 16) : '';
  modal(item ? `تعديل ${item.name}` : 'إضافة مهمة إدارية', `<div class="form-grid">
    <label class="field">الاسم<input name="name" required value="${esc(item?.name || '')}"></label>
    <label class="field">نوع المهمة<select name="taskType">${Object.entries(taskTypes).map(([key, label]) => `<option value="${key}" ${item?.taskType === key ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
    <label class="field">الجدولة<select name="scheduleKind">${Object.entries(scheduleKinds).map(([key, label]) => `<option value="${key}" ${item?.scheduleKind === key ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
    <label class="field">كل كم دقيقة<input name="intervalMinutes" type="number" min="5" max="43200" value="${item?.intervalMinutes || 60}"></label>
    <label class="field">وقت التنفيذ (مرة واحدة)<input name="runAt" type="datetime-local" value="${esc(runAt)}"></label>
    <label class="field">وقت اليوم (يوميًا)<input name="timeOfDay" type="time" value="${esc(item?.timeOfDay || '09:00')}"></label>
    <label class="field">الأولوية (1 أعلى)<input name="priority" type="number" min="1" max="10" value="${item?.priority || 5}"></label>
    <label class="field" style="grid-column:1/-1">الأمر الذي تنفذه المهمة<textarea name="commandText" rows="3" required>${esc(item?.commandText || '')}</textarea><span class="small muted">مثال: اعرض طلبات اليوم. الإجراءات الحساسة تُنشأ كنوع «تحتاج موافقة» وتتوقف عند بطاقة الموافقة.</span></label>
    <label class="field" style="grid-column:1/-1">وصف مختصر<textarea name="description" rows="2">${esc(item?.description || '')}</textarea></label>
    <label class="field"><span><input type="checkbox" name="enabled" ${item?.enabled !== false ? 'checked' : ''} style="width:auto"> مفعّلة</span></label>
  </div>`, async (data) => {
    const runAtValue = data.runAt ? new Date(data.runAt).toISOString() : undefined;
    const payload = {
      ...data,
      id: item?.id,
      intervalMinutes: Number(data.intervalMinutes),
      priority: Number(data.priority),
      runAt: runAtValue,
      enabled: data.enabled === 'on'
    };
    await api(item ? `/api/ai/tasks/${item.id}` : '/api/ai/tasks', { method: item ? 'PATCH' : 'POST', body: payload });
    toast('تم حفظ المهمة', 'ok'); renderCommandCenter();
  }, { wide: true });
}

/* ----------------------------- AI ----------------------------- */

const AI_TABS = [['providers', 'المزودون'], ['models', 'النماذج'], ['test', 'الاتصال والاختبار'], ['performance', 'الأداء'], ['persona', 'الشخصية والتعليمات'], ['context', 'السياق والذاكرة'], ['priority', 'الأولوية والاحتياط'], ['log', 'سجل الاختبارات']];

function aiTestBadge(entry) {
  if (!entry) return '<span class="badge inactive">لم يُختبر</span>';
  return `<span class="badge ${entry.ok ? 'active' : 'error'}">${entry.ok ? 'ناجح' : 'فاشل'}</span><div class="small muted">${fmt(entry.at)}${entry.latencyMs ? ` · ${entry.latencyMs}ms` : ''}</div>`;
}

function aiStepRow(step) {
  const cls = step.ok === true ? 'active' : step.ok === false ? 'error' : 'inactive';
  const label = step.ok === true ? 'ناجح' : step.ok === false ? 'فشل' : 'غير متحقق';
  return `<div class="list-row"><div><strong>${esc(step.label || step.key)}</strong><div class="small muted">${esc(step.detail || '')}</div></div><span class="badge ${cls}">${label}${step.latencyMs ? ` · ${step.latencyMs}ms` : ''}</span></div>`;
}

function aiProviderStatus(provider, statusById, lastTestById) {
  const live = statusById.get(provider.id);
  const test = lastTestById[String(provider.id)] || null;
  if (!provider.enabled) return '<span class="badge inactive">متوقف</span>';
  if (!live) return '<span class="badge pending">لم يُفحص الآن</span>';
  if (!live.ok) return `<span class="badge error">غير متاح</span><div class="small muted">${esc(live.error || '')}</div>`;
  if (live.hasModel === false) return `<span class="badge pending">النموذج غير موجود</span><div class="small muted">${esc(live.error || '')}</div>`;
  return `<span class="badge active">متصل والنموذج موجود</span>${test ? `<div class="small muted">آخر اختبار: ${test.ok ? 'ناجح' : 'فاشل'} · ${fmt(test.at)}</div>` : ''}`;
}

function aiProviderRows(providers, statusById, lastTestById) {
  return providers.map((provider) => `<tr>
    <td data-label="المزود"><strong>${esc(provider.name)}</strong><div class="small muted">${esc(provider.type === 'ollama' ? 'Ollama محلي' : 'متوافق مع OpenAI')}</div></td>
    <td data-label="Base URL" class="small" dir="ltr">${esc(provider.baseUrl || '—')}</td>
    <td data-label="النموذج" class="small" dir="ltr">${esc(provider.model || '—')}</td>
    <td data-label="الأولوية">${provider.priority}</td>
    <td data-label="التفعيل">${provider.enabled ? '<span class="badge active">مفعّل</span>' : '<span class="badge inactive">متوقف</span>'}</td>
    <td data-label="الاتصال">${aiProviderStatus(provider, statusById, lastTestById)}</td>
    <td data-label="إجراءات"><div class="actions"><button class="btn sm" data-test-ai="${provider.id}">اختبار</button><button class="btn sm" data-ai-models="${provider.id}">النماذج</button><button class="btn sm" data-edit-ai="${provider.id}">تعديل</button><button class="btn sm" data-toggle-ai="${provider.id}" data-enabled="${provider.enabled ? 'false' : 'true'}">${provider.enabled ? 'إيقاف' : 'تفعيل'}</button><button class="btn sm danger" data-del-ai="${provider.id}">حذف</button></div></td>
  </tr>`).join('');
}

function aiModelsHtml(providers) {
  if (!providers.length) return '<div class="empty">لا يوجد مزودون. أضف Ollama محليًا أولًا.</div>';
  return providers.map((provider) => {
    const result = S.aiModels[provider.id];
    const rows = result?.models?.length
      ? result.models.map((model) => `<div class="list-row"><div><strong dir="ltr">${esc(model.name)}</strong><div class="small muted">${esc([model.family, model.parameterSize, model.quantization, model.sizeBytes ? `${Math.round(model.sizeBytes / 1048576)}MB` : null].filter(Boolean).join(' · '))}</div></div><div class="actions"><span class="badge ${model.active ? 'active' : 'inactive'}">${model.active ? 'النموذج النشط' : 'مثبت'}</span>${model.active ? '' : `<button class="btn sm" data-ai-set-model="${esc(model.name)}" data-provider-id="${provider.id}">تعيين كافتراضي</button>`}</div></div>`).join('')
      : '';
    return `<div class="card inner ai-model-card"><div class="toolbar"><div><strong>${esc(provider.name)}</strong><div class="small muted">النموذج الحالي: <span dir="ltr">${esc(provider.model || 'غير محدد')}</span></div></div><button class="btn sm" data-ai-models="${provider.id}">اكتشاف النماذج المثبتة</button></div>
      ${result ? (result.ok ? (rows || '<div class="empty">لا توجد نماذج مثبتة على هذا المزود</div>') : `<div class="note danger">${esc(result.error || 'تعذر اكتشاف النماذج')}</div>`) : '<div class="small muted">لم يُجرَ الاكتشاف بعد. الاكتشاف يقرأ النماذج المثبتة فعليًا ولا ينزّل شيئًا.</div>'}
      ${result?.ok && provider.model && !result.models.some((model) => model.name === provider.model) ? `<div class="note danger">النموذج «${esc(provider.model)}» غير موجود على المزود. اختر نموذجًا مثبتًا أو نزّله يدويًا.</div>` : ''}
      <div class="small muted" style="margin-top:8px">تنزيل النماذج وحذفها لا يحدث تلقائيًا؛ استخدم أوامر Ollama بعد موافقتك.</div></div>`;
  }).join('');
}

function aiPerformanceHtml(settings, limits) {
  const field = (name, label, value, hint, attrs = '') => `<label class="field">${esc(label)}<input name="${name}" type="number" step="any" value="${esc(value)}" ${attrs}><span class="small muted">${esc(hint)}</span></label>`;
  return `<form id="ai-settings-form" class="grid">
    <div class="form-grid">
      <label class="field"><span><input type="checkbox" name="enabled" ${settings.enabled ? 'checked' : ''} style="width:auto"> تفعيل استخدام النموذج</span><span class="small muted">عند الإيقاف يُستخدم محلل الأوامر المحلي فقط ولا تُرسل أي بيانات لمزود.</span></label>
      ${field('maxIterations', 'الحد الأقصى للتكرارات', settings.maxIterations, `بين ${limits.maxIterations.min} و${limits.maxIterations.max}. يحدد عدد دورات الأدوات المسموحة للمساعد.`, `min="${limits.maxIterations.min}" max="${limits.maxIterations.max}"`)}
      ${field('maxContextMessages', 'حجم سياق المحادثة (رسالة)', settings.maxContextMessages, `بين ${limits.maxContextMessages.min} و${limits.maxContextMessages.max}. عدد الرسائل السابقة التي تُرسل مع الطلب.`, `min="${limits.maxContextMessages.min}" max="${limits.maxContextMessages.max}"`)}
      ${field('temperature', 'Temperature', settings.temperature, '0 = ردود حتمية، 2 = أعلى تنوعًا. القيمة الحالية 0.3 متوازنة.', 'min="0" max="2"')}
      ${field('timeoutMs', 'مهلة الطلب (ms)', settings.timeoutMs, 'أقصى انتظار لاستجابة المزود قبل اعتباره فاشلًا والانتقال للبديل.', `min="${limits.timeoutMs.min}" max="${limits.timeoutMs.max}" step="1000"`)}
      ${field('retries', 'إعادة المحاولة لكل مزود', settings.retries, `بين ${limits.retries.min} و${limits.retries.max}. تُطبّق على أخطاء الاتصال أو الاستجابة غير الصالحة.`, `min="${limits.retries.min}" max="${limits.retries.max}"`)}
      ${field('maxOutputTokens', 'حد المخرجات (Tokens)', settings.maxOutputTokens, '0 = بلا حد. يُرسل إلى المزود كـ num_predict أو max_tokens.', `min="${limits.maxOutputTokens.min}" max="${limits.maxOutputTokens.max}"`)}
    </div>
    <div class="actions"><button class="btn primary" type="submit">حفظ إعدادات الأداء</button><span class="small muted">تُحفظ القيم في قاعدة البيانات وتُطبّق فورًا على المحادثات الجديدة.</span></div>
  </form><div id="ai-settings-result" class="note" style="margin-top:10px;display:none"></div>`;
}

function aiPersonaHtml(persona, prompts, activePrompt) {
  const versions = Array.isArray(prompts.versions) ? prompts.versions : [];
  return `<div class="grid two-col-inner">
    <div class="card inner"><div class="toolbar"><h3>شخصية المساعد</h3><button class="btn primary" id="save-persona">حفظ الشخصية</button></div>
      <div class="form-grid"><label class="field">اللهجة<select id="persona-dialect"><option value="fusha" ${persona.dialect === 'fusha' ? 'selected' : ''}>فصحى</option><option value="gulf" ${persona.dialect === 'gulf' ? 'selected' : ''}>خليجية</option><option value="egyptian" ${persona.dialect === 'egyptian' ? 'selected' : ''}>مصرية</option><option value="levantine" ${persona.dialect === 'levantine' ? 'selected' : ''}>شامية</option></select></label>
      <label class="field">الأسلوب<select id="persona-tone"><option value="professional" ${persona.tone === 'professional' ? 'selected' : ''}>عملي</option><option value="friendly" ${persona.tone === 'friendly' ? 'selected' : ''}>ودود</option><option value="formal" ${persona.tone === 'formal' ? 'selected' : ''}>رسمي</option></select></label>
      <label class="field">التفصيل<select id="persona-verbosity"><option value="concise" ${persona.verbosity === 'concise' ? 'selected' : ''}>مختصر</option><option value="balanced" ${persona.verbosity === 'balanced' ? 'selected' : ''}>متوازن</option><option value="detailed" ${persona.verbosity === 'detailed' ? 'selected' : ''}>مفصل</option></select></label></div>
      <label class="field" style="margin-top:10px">قواعد التعامل مع العملاء<textarea id="persona-rules" rows="3">${esc(persona.customerRules || '')}</textarea></label>
    </div>
    <div class="card inner"><div class="toolbar"><h3>إصدارات تعليمات AI</h3><button class="btn primary" data-new-prompt>إصدار جديد</button></div>
      <p class="muted small">الإصدار النشط: <strong>${prompts.active ? `v${prompts.active}` : 'لا يوجد'}</strong>. الحفظ يُفعّل الإصدار ويعطّل السابق، ويُحتفظ بآخر 20 إصدارًا.</p>
      <div class="list">${versions.map((item) => `<div class="list-item"><div><strong>v${item.version}</strong><div class="small muted">${fmt(item.updatedAt)}</div><div class="small" style="white-space:pre-wrap;margin-top:5px">${esc(item.content.slice(0, 200))}${item.content.length > 200 ? '…' : ''}</div></div><div class="actions"><span class="badge ${item.version === prompts.active ? 'active' : 'inactive'}">${item.version === prompts.active ? 'نشط' : 'محفوظ'}</span><button class="btn sm" data-edit-prompt="${item.version}">تعديل</button>${item.version === prompts.active ? '' : `<button class="btn sm" data-activate-prompt="${item.version}">تفعيل</button>`}</div></div>`).join('') || '<div class="empty">لا توجد تعليمات محفوظة بعد</div>'}</div>
    </div>
    <div class="card inner"><div class="toolbar"><h3>التعليمات النشطة</h3><span class="badge ${activePrompt.content ? 'active' : 'inactive'}">${activePrompt.content ? `v${activePrompt.active}` : 'لا يوجد'}</span></div>
      <p class="muted small">تُدمج مع القواعد الإلزامية ولا يمكنها إلغاء منع اختلاق الأسعار أو المخزون.</p>
      <div class="note" style="white-space:pre-wrap;margin-top:10px">${esc(activePrompt.content || 'لا توجد تعليمات مخصصة نشطة؛ تُطبق القواعد الأساسية فقط.')}</div>
      <form id="prompt-test-form" style="margin-top:10px"><label class="field">رسالة اختبار للتعليمات<input id="prompt-test-text" placeholder="مثال: ماذا تستطيع أن تفعل؟"></label><div class="actions" style="margin-top:8px"><button class="btn sm primary" type="submit" ${activePrompt.content ? '' : 'disabled'}>اختبار التعليمات</button><span class="small muted">يولّد ردًا فقط، دون تنفيذ أي إجراء.</span></div></form>
      <div id="prompt-test-result" class="note" style="margin-top:10px;display:none"></div>
    </div>
    <div class="card inner"><h3>معاينة محادثة العميل</h3><p class="muted small">تجرب الرد الآلي عبر الأدوات الحقيقية دون إرسال رسالة فعلية.</p>
      <label class="field" style="margin-top:10px">رسالة العميل<textarea id="preview-text">كم سعر الشوكو؟</textarea></label>
      <button class="btn primary" id="preview-btn" style="margin-top:10px">توليد رد</button>
      <div id="preview-result" class="note" style="margin-top:12px;display:none"></div>
    </div>
  </div>`;
}

function aiContextHtml(settings, chat) {
  const history = Array.isArray(chat?.dialogue?.history) ? chat.dialogue.history : [];
  return `<div class="grid two-col-inner">
    <div class="card inner"><h3>سياق المحادثة الإدارية</h3><dl class="kv">
      <dt>عدد رسائل السياق</dt><dd>${esc(settings.maxContextMessages)}</dd>
      <dt>رسائل الجلسة الحالية</dt><dd>${history.length}</dd>
      <dt>البيئة المختارة</dt><dd>${esc(ENV_LABELS[chat?.dialogue?.environment] || chat?.dialogue?.environment || 'تلقائي')}</dd>
      <dt>جلسة الحوار</dt><dd dir="ltr">${esc(chat?.dialogue?.sessionId || 'default')}</dd>
    </dl>
    <div class="note" style="margin-top:10px">المحادثة الإدارية محفوظة لكل مدير ولكل جلسة حوار على حدة. لا تُقرأ محادثات العملاء ولا تُخلط بسياق أوامر الإدارة.</div></div>
    <div class="card inner"><h3>الذاكرة والعزل</h3><dl class="kv">
      <dt>سياق العملاء</dt><dd>محادثات المحاكي والعملاء منفصلة تمامًا عن هذا الحوار</dd>
      <dt>محادثة جديدة</dt><dd>تُنشئ سياقًا مستقلًا ولا تحذف الأوامر أو سجل المحادثات السابق</dd>
      <dt>حدود السياق</dt><dd>${esc(settings.maxContextMessages)} رسالة في الطلب الواحد</dd>
      <dt>الاحتفاظ</dt><dd>آخر 40 رسالة في الجلسة مع تقليم تلقائي</dd>
    </dl>
    <div class="small muted" style="margin-top:10px">لتغيير حجم السياق استخدم تبويب الأداء.</div></div>
  </div>`;
}

function aiPriorityHtml(settings, providers, testLog) {
  const ordered = [...providers].filter((provider) => provider.enabled).sort((a, b) => a.priority - b.priority);
  const failures = (testLog || []).filter((entry) => entry.ok === false).slice(0, 5);
  return `<div class="grid two-col-inner">
    <div class="card inner"><h3>ترتيب المزودات</h3>
      <div class="list">${ordered.map((provider, index) => `<div class="list-row"><div><strong>${esc(provider.name)}</strong><div class="small muted">${esc(provider.model || 'بدون نموذج')} · أولوية ${provider.priority}</div></div><div class="actions"><span class="badge ${index === 0 ? 'active' : 'inactive'}">${index === 0 ? 'أساسي' : `بديل ${index}`}</span><button class="btn sm" data-set-primary="${provider.id}">اجعله الأساسي</button></div></div>`).join('') || '<div class="empty">لا يوجد مزود مفعّل</div>'}</div>
      <div class="actions" style="margin-top:10px"><button class="btn sm" id="set-primary-auto">استخدام الترتيب التلقائي</button><span class="small muted">الأساسي الحالي: ${settings.provider === 'auto' ? 'تلقائي حسب الأولوية' : `#${esc(settings.provider)}`}</span></div>
      <div class="note" style="margin-top:10px">لا يُستخدم مزود متوقف كبديل. عند فشل الأساسي يُسجَّل السبب في سجل الاختبارات ويُجرَّب البديل المفعّل التالي.</div>
    </div>
    <div class="card inner"><h3>أسباب الانتقال للبديل</h3>
      <div class="list">${failures.map((entry) => `<div class="list-row"><div><strong>${esc(entry.provider || 'مزود')}</strong><div class="small muted">${fmt(entry.at)} · ${esc(entry.model || '')}</div><div class="small error-text">${esc(entry.error || 'فشل غير محدد')}</div></div><span class="badge error">فشل</span></div>`).join('') || '<div class="empty">لا يوجد فشل مسجل</div>'}</div>
    </div>
  </div>`;
}

function aiLogHtml(tests, monitoring) {
  const entries = Array.isArray(tests.items) ? tests.items : [];
  const logs = (monitoring.aiLogs || []).filter((row) => ['warn', 'error'].includes(row.level)).slice(0, 15);
  return `<div class="card inner"><h3>سجل اختبارات الاتصال</h3>
    <div class="table-wrap"><table><thead><tr><th>الوقت</th><th>المزود</th><th>النموذج</th><th>النتيجة</th><th>الخطوات</th><th>الخطأ</th></tr></thead><tbody>${entries.map((entry) => `<tr><td class="small">${fmt(entry.at)}</td><td>${esc(entry.provider || '—')}</td><td class="small" dir="ltr">${esc(entry.model || '—')}</td><td><span class="badge ${entry.ok ? 'active' : 'error'}">${entry.ok ? 'ناجح' : 'فاشل'}</span>${entry.latencyMs ? `<div class="small muted">${entry.latencyMs}ms</div>` : ''}</td><td class="small">${(entry.steps || []).map((step) => `${esc(step.label || step.key)}: ${step.ok === true ? '✓' : step.ok === false ? '✕' : '—'}`).join('<br>')}</td><td class="small error-text">${esc(entry.error || '')}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">لا توجد اختبارات مسجلة بعد</td></tr>'}</tbody></table></div>
    <h3 style="margin-top:16px">أحدث أخطاء وتحذيرات الذكاء</h3>
    <div class="list">${logs.map((row) => `<div class="list-row"><div><strong>${esc(row.source)}</strong><div class="small muted">${fmt(row.created_at)}</div><div class="small dialogue-copy">${esc(row.message)}</div></div><span class="badge ${row.level === 'error' ? 'error' : 'pending'}">${esc(row.level)}</span></div>`).join('') || '<div class="empty">لا توجد أخطاء مسجلة</div>'}</div>
  </div>`;
}


async function renderAI() {
  const [providers, prompts, persona, activePrompt, aiStatus, tests, aiSettings, chat, monitoring] = await Promise.all([
    api('/api/ai/providers'),
    api('/api/ai/prompts'),
    api('/api/ai/persona'),
    api('/api/ai/prompts/active').catch(() => ({})),
    api('/api/ai/status').catch(() => ({ providers: [] })),
    api('/api/ai/tests').catch(() => ({ items: [], providerStatus: {} })),
    api('/api/ai/settings').catch(() => ({})),
    api('/api/ai/chat?limit=1').catch(() => ({ dialogue: null })),
    api('/api/ai/monitoring').catch(() => ({ aiLogs: [] }))
  ]);
  const providerItems = Array.isArray(providers.items) ? providers.items : [];
  const promptVersions = Array.isArray(prompts.versions) ? prompts : { active: null, versions: [] };
  const ai = { enabled: true, provider: 'auto', maxIterations: 6, maxContextMessages: 24, temperature: 0.3, timeoutMs: 120000, retries: 1, maxOutputTokens: 0, ...(aiSettings.settings || {}) };
  const limits = aiSettings.limits || { maxIterations: { min: 1, max: 12 }, maxContextMessages: { min: 4, max: 100 }, temperature: { min: 0, max: 2 }, timeoutMs: { min: 5000, max: 600000 }, retries: { min: 0, max: 3 }, maxOutputTokens: { min: 0, max: 8192 } };
  const statusById = new Map((aiStatus.providers || []).map((item) => [item.id, item]));
  const lastTestById = tests.providerStatus || {};
  const ollama = aiStatus.ollama;
  const tab = S.aiTab || 'providers';
  const tabs = AI_TABS.map(([key, label]) => `<button type="button" role="tab" id="ai-tab-${key}" data-ai-tab="${key}" aria-selected="${tab === key}" aria-controls="ai-tab-panel" tabindex="${tab === key ? 0 : -1}" class="${tab === key ? 'active' : ''}">${label}</button>`).join('');
  const primaryProvider = providerItems.find((provider) => provider.enabled && String(provider.id) === String(ai.provider)) || null;
  let body = '';
  if (tab === 'providers') {
    body = `<div class="card inner"><div class="toolbar"><div><h3>المزودات المسجلة</h3><div class="small muted">الحالة الفعلية من فحص حي لعنوان المزود والنموذج المحدد.</div></div><button class="btn primary" id="add-provider">إضافة مزود</button></div>
      <div class="table-wrap"><table><thead><tr><th>المزود</th><th>Base URL</th><th>النموذج</th><th>الأولوية</th><th>التفعيل</th><th>الاتصال</th><th>إجراءات</th></tr></thead><tbody>${aiProviderRows(providerItems, statusById, lastTestById) || '<tr><td colspan="7" class="empty">لا مزودات. أضف Ollama محليًا على ‎http://127.0.0.1:11434‎.</td></tr>'}</tbody></table></div>
      <div class="note" style="margin-top:12px">لا يُستخدم أي API مدفوع تلقائيًا. Ollama يعمل محليًا بعد تثبيته وتنزيل نموذج مناسب.</div></div>`;
  } else if (tab === 'models') {
    body = aiModelsHtml(providerItems);
  } else if (tab === 'test') {
    body = `<div class="card inner"><div class="toolbar"><h3>اختبار الاتصال والنموذج</h3><span class="small muted">لا تُعرض «متصل» لمجرد أن العنوان يستجيب.</span></div>
      <div class="form-grid"><label class="field">المزود<select id="ai-test-provider">${providerItems.map((provider) => `<option value="${provider.id}" ${String(provider.id) === String(ai.provider) ? 'selected' : ''}>${esc(provider.name)} · ${esc(provider.model || 'بدون نموذج')}</option>`).join('')}</select></label>
      <label class="field"><span><input type="checkbox" id="ai-test-deep" style="width:auto"> اختبار متقدم لقدرة الأدوات</span><span class="small muted">يرسل طلبًا صغيرًا بأداة ويتحقق من استدعاء النموذج لها.</span></label></div>
      <div class="actions" style="margin-top:10px"><button class="btn primary" id="ai-test-run">تشغيل الاختبار</button><span class="small muted">يتحقق من: الوصول، وجود النموذج، توليد رد، وزمن الاستجابة.</span></div>
      <div id="ai-test-result" class="grid" style="margin-top:12px">${S.aiTest ? `<div class="list">${(S.aiTest.steps || []).map(aiStepRow).join('')}</div>${S.aiTest.reply ? `<div class="note">رد النموذج: ${esc(S.aiTest.reply)}</div>` : ''}${S.aiTest.error ? `<div class="note danger">${esc(S.aiTest.error)}</div>` : ''}` : '<div class="empty">لم يُشغَّل اختبار في هذه الصفحة بعد.</div>'}</div>
      <div class="small muted" style="margin-top:10px">آخر اختبار: ${aiTestBadge((tests.items || [])[0])}</div></div>`;
  } else if (tab === 'performance') {
    body = `<div class="card inner"><div class="toolbar"><div><h3>إعدادات الأداء</h3><div class="small muted">القيم الحالية محفوظة في قاعدة البيانات وتُطبّق على المحادثات الجديدة.</div></div></div>${aiPerformanceHtml(ai, limits)}</div>`;
  } else if (tab === 'persona') {
    body = aiPersonaHtml(persona, promptVersions, activePrompt);
  } else if (tab === 'context') {
    body = aiContextHtml(ai, chat);
  } else if (tab === 'priority') {
    body = aiPriorityHtml(ai, providerItems, tests.items || []);
  } else if (tab === 'log') {
    body = aiLogHtml(tests, monitoring);
  }
  const latestTest = (tests.items || [])[0] || null;
  const statusTiles = [
    { label: 'المزود الأساسي', value: primaryProvider ? primaryProvider.name : 'تلقائي حسب الأولوية', hint: primaryProvider ? (primaryProvider.type === 'ollama' ? 'Ollama محلي' : 'متوافق مع OpenAI') : 'لم يُحدد مزود أساسي بعد', state: primaryProvider ? 'ok' : 'warn' },
    { label: 'النموذج النشط', value: ollama?.model || primaryProvider?.model || 'غير محدد', hint: ollama ? (ollama.hasModel === false ? 'غير مثبت على المزود' : 'مثبت على المزود') : 'لا يوجد مزود Ollama مُعد', state: ollama ? (ollama.hasModel === false ? 'warn' : 'ok') : 'off', ltr: true },
    { label: 'حالة الاتصال', value: ollama?.ok ? 'متصل' : 'غير متاح', hint: ollama?.ok ? 'استجاب المزود للنموذج المحدد' : (ollama?.error || 'لم يُفحص الاتصال بعد'), state: ollama?.ok ? 'ok' : 'off' },
    { label: 'آخر اختبار', value: latestTest ? (latestTest.ok ? 'ناجح' : 'فاشل') : 'لم يُختبر', hint: latestTest ? `${fmt(latestTest.at)}${latestTest.latencyMs ? ` · ${latestTest.latencyMs}ms` : ''}` : 'شغّل الاختبار من تبويب الاتصال والاختبار', state: latestTest ? (latestTest.ok ? 'ok' : 'off') : 'warn' }
  ];
  const tiles = statusTiles.map((tile) => `<div class="ai-tile ${tile.state}"><span class="ai-tile-label">${esc(tile.label)}</span><span class="ai-tile-value" ${tile.ltr ? 'dir="ltr"' : ''}>${esc(tile.value)}</span><span class="small muted" ${tile.ltr ? 'dir="auto"' : ''}>${esc(tile.hint)}</span></div>`).join('');
  const disabledBanner = ai.enabled ? '' : '<div class="note danger ai-banner">تحليل الذكاء معطّل من إعدادات الأداء: يُستخدم محلل الأوامر المحلي ولا تُرسل بيانات إلى أي مزود.</div>';
  $('#content').innerHTML = `<div class="ai-shell">
    <div class="card ai-summary">
      <div class="ai-summary-head"><div><h3>حالة الذكاء الاصطناعي</h3><div class="small muted">النموذج المحلي هو الخيار المفضل. لا تُفعّل خدمات مدفوعة تلقائيًا.</div></div>
        <div class="actions"><span class="status-pill ${ai.enabled ? 'ok' : 'off'}">${ai.enabled ? 'مفعّل' : 'معطّل'}</span><span class="status-pill ${ollama?.ok && ollama?.hasModel ? 'ok' : 'warn'}">Ollama: ${ollama?.ok && ollama?.hasModel ? 'جاهز' : 'غير جاهز'}</span><button class="btn sm primary" id="new-prompt">إصدار تعليمات جديد</button></div></div>
      <div class="ai-tiles">${tiles}</div>
    </div>
    <div class="tabs ai-tabs" role="tablist" aria-label="أقسام إعدادات الذكاء">${tabs}</div>
    ${disabledBanner}
    <div class="ai-panel" id="ai-tab-panel" role="tabpanel" aria-labelledby="ai-tab-${tab}" tabindex="0">${body}</div>
  </div>`;
  const tabButtons = $$('[data-ai-tab]');
  tabButtons.forEach((button, index) => {
    const open = () => { S.aiTab = button.dataset.aiTab; renderAI().catch((error) => toast(error.message, 'error')); };
    button.onclick = open;
    button.onkeydown = (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const step = event.key === 'Home' ? 0 : event.key === 'End' ? tabButtons.length - 1 : null;
      const next = step === null ? (index + (event.key === 'ArrowLeft' ? 1 : -1) + tabButtons.length) % tabButtons.length : step;
      S.aiTab = tabButtons[next].dataset.aiTab;
      renderAI().catch((error) => toast(error.message, 'error')).then(() => $$('[data-ai-tab]')[next]?.focus());
    };
  });
  const addProvider = $('#add-provider');
  if (addProvider) addProvider.onclick = () => providerModal();
  $$('[data-edit-ai]').forEach((btn) => { btn.onclick = () => providerModal(providerItems.find((p) => p.id === Number(btn.dataset.editAi))); });
  $$('[data-del-ai]').forEach((btn) => {
    btn.onclick = async () => { if (!confirm('حذف المزود؟')) return; await api(`/api/ai/providers/${btn.dataset.delAi}`, { method: 'DELETE' }); renderAI(); };
  });
  $$('[data-toggle-ai]').forEach((btn) => {
    btn.onclick = async () => {
      const provider = providerItems.find((p) => p.id === Number(btn.dataset.toggleAi));
      if (!provider) return;
      try {
        await api('/api/ai/providers', { method: 'POST', body: { id: provider.id, name: provider.name, type: provider.type, baseUrl: provider.baseUrl, model: provider.model, priority: provider.priority, enabled: btn.dataset.enabled === 'true' } });
        toast(btn.dataset.enabled === 'true' ? 'تم تفعيل المزود' : 'تم إيقاف المزود', 'ok');
        renderAI();
      } catch (error) { toast(error.message, 'error'); }
    };
  });
  $$('[data-test-ai]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        const res = await api('/api/ai/test', { method: 'POST', body: { providerId: Number(btn.dataset.testAi) } });
        S.aiTest = res;
        toast(res.ok ? `المزود يعمل: ${res.reply || ''}` : `فشل: ${res.error}`, res.ok ? 'ok' : 'error');
        renderAI();
      } catch (error) { toast(error.message, 'error'); btn.disabled = false; }
    };
  });
  $$('[data-ai-models]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        const res = await api(`/api/ai/providers/${btn.dataset.aiModels}/models`);
        S.aiModels = { ...S.aiModels, [btn.dataset.aiModels]: res };
        if (!res.ok) toast(res.error || 'تعذر اكتشاف النماذج', 'error');
        renderAI();
      } catch (error) { toast(error.message, 'error'); btn.disabled = false; }
    };
  });
  $$('[data-ai-set-model]').forEach((btn) => {
    btn.onclick = async () => {
      const provider = providerItems.find((p) => p.id === Number(btn.dataset.providerId));
      if (!provider) return;
      try {
        await api('/api/ai/providers', { method: 'POST', body: { id: provider.id, name: provider.name, type: provider.type, baseUrl: provider.baseUrl, model: btn.dataset.aiSetModel, priority: provider.priority, enabled: provider.enabled } });
        toast(`تم تعيين ${btn.dataset.aiSetModel} كافتراضي`, 'ok');
        renderAI();
      } catch (error) { toast(error.message, 'error'); }
    };
  });
  $$('[data-set-primary]').forEach((btn) => {
    btn.onclick = async () => {
      try { await api('/api/ai/settings', { method: 'PUT', body: { provider: Number(btn.dataset.setPrimary) } }); toast('تم تعيين المزود الأساسي', 'ok'); renderAI(); }
      catch (error) { toast(error.message, 'error'); }
    };
  });
  const autoPrimary = $('#set-primary-auto');
  if (autoPrimary) autoPrimary.onclick = async () => {
    try { await api('/api/ai/settings', { method: 'PUT', body: { provider: 'auto' } }); toast('تم استخدام الترتيب التلقائي', 'ok'); renderAI(); }
    catch (error) { toast(error.message, 'error'); }
  };
  const testRun = $('#ai-test-run');
  if (testRun) testRun.onclick = async () => {
    const select = $('#ai-test-provider');
    if (!select?.value) return toast('أضف مزودًا أولًا', 'error');
    testRun.disabled = true;
    testRun.textContent = 'جارٍ الاختبار…';
    try {
      const res = await api('/api/ai/test', { method: 'POST', body: { providerId: Number(select.value), deep: $('#ai-test-deep')?.checked === true } });
      S.aiTest = res;
      toast(res.ok ? 'الاختبار ناجح' : `فشل: ${res.error}`, res.ok ? 'ok' : 'error');
      renderAI();
    } catch (error) { toast(error.message, 'error'); testRun.disabled = false; testRun.textContent = 'تشغيل الاختبار'; }
  };
  const settingsForm = $('#ai-settings-form');
  if (settingsForm) settingsForm.onsubmit = async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.target).entries());
    const box = $('#ai-settings-result');
    box.style.display = 'block';
    box.className = 'note';
    box.textContent = 'جارٍ الحفظ…';
    try {
      const payload = {
        enabled: data.enabled === 'on',
        maxIterations: Number(data.maxIterations),
        maxContextMessages: Number(data.maxContextMessages),
        temperature: Number(data.temperature),
        timeoutMs: Number(data.timeoutMs),
        retries: Number(data.retries),
        maxOutputTokens: Number(data.maxOutputTokens)
      };
      const res = await api('/api/ai/settings', { method: 'PUT', body: payload });
      const saved = res.settings || payload;
      box.className = 'note';
      box.textContent = `حُفظت الإعدادات: سياق ${saved.maxContextMessages} رسالة، تكرارات ${saved.maxIterations}، حرارة ${saved.temperature}.`;
      toast('تم حفظ إعدادات الأداء', 'ok');
      S.aiTab = 'performance';
      renderAI().catch(() => {});
    } catch (error) {
      box.className = 'note danger';
      box.textContent = error.message;
      toast(error.message, 'error');
    }
  };
  const promptTestForm = $('#prompt-test-form');
  if (promptTestForm) promptTestForm.onsubmit = async (event) => {
    event.preventDefault();
    const box = $('#prompt-test-result');
    box.style.display = 'block';
    box.className = 'note';
    box.textContent = 'جارٍ توليد رد اختباري…';
    try {
      const res = await api('/api/ai/prompts/test', { method: 'POST', body: { content: activePrompt.content, text: $('#prompt-test-text').value } });
      if (!res.ok) { box.className = 'note danger'; box.textContent = res.error; return; }
      box.innerHTML = `<strong>${esc(res.provider)} · ${esc(res.model)}</strong> · ${res.latencyMs}ms<div style="white-space:pre-wrap;margin-top:6px">${esc(res.reply)}</div>`;
    } catch (error) { box.className = 'note danger'; box.textContent = error.message; }
  };
  const previewBtn = $('#preview-btn');
  if (previewBtn) previewBtn.onclick = async () => {
    const box = $('#preview-result');
    box.style.display = 'block'; box.textContent = 'جارٍ التوليد…';
    try {
      const res = await api('/api/ai/preview', { method: 'POST', body: { text: $('#preview-text').value } });
      const products = (res.products || []).map((p) => `<li>${esc(p.name)}</li>`).join('');
      box.innerHTML = `<strong>المزود: ${esc(res.provider || '—')}</strong>${res.grounded ? ' · مؤرّض ببيانات المتجر' : ''}<br><span style="white-space:pre-wrap">${esc(res.text)}</span>${products ? `<hr><div class="small">منتجات من المتجر:</div><ul>${products}</ul>` : ''}`;
    } catch (error) { box.textContent = error.message; }
  };
  const savePersona = $('#save-persona');
  if (savePersona) savePersona.onclick = async () => {
    try {
      await api('/api/ai/persona', { method: 'PUT', body: { dialect: $('#persona-dialect').value, tone: $('#persona-tone').value, verbosity: $('#persona-verbosity').value, customerRules: $('#persona-rules').value } });
      toast('تم حفظ شخصية المساعد', 'ok');
    } catch (error) { toast(error.message, 'error'); }
  };
  const newPrompt = $('#new-prompt');
  if (newPrompt) newPrompt.onclick = () => promptModal();
  $$('[data-new-prompt]').forEach((button) => { button.onclick = () => promptModal(); });
  $$('[data-edit-prompt]').forEach((button) => {
    button.onclick = () => promptModal(promptVersions.versions.find((item) => item.version === Number(button.dataset.editPrompt)));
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

function mcpSchemaFields(schema) {
  const properties = schema?.properties || {};
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
  const names = Object.keys(properties);
  if (!names.length) return '<span class="small muted">لا توجد مدخلات مطلوبة</span>';
  return names.map((name) => {
    const rule = properties[name] || {};
    const type = rule.type || 'any';
    return `<span class="badge inactive" dir="ltr">${esc(name)}: ${esc(type)}${required.has(name) ? ' *' : ''}</span>`;
  }).join(' ');
}

async function renderMcp() {
  const data = await api('/api/mcp/status');
  const tools = Array.isArray(data.tools) ? data.tools : [];
  const calls = Array.isArray(data.calls) ? data.calls : [];
  const stats = data.stats || { total: 0, successful: 0, failed: 0, pending: 0, byStatus: {} };
  const statusClass = data.available ? 'ok' : 'off';
  const statusText = data.available ? 'MCP يعمل داخل الخادم' : 'MCP غير متاح';
  const statusLabel = { completed: 'ناجح', failed: 'فاشل', rejected: 'مرفوض', awaiting_approval: 'بانتظار الموافقة', planned: 'مخطط', approved: 'معتمد', cancelled: 'ملغى' };
  const callRows = (items) => items.map((item) => `<tr data-mcp-call-row="${esc(`${item.tool} ${item.capability} ${item.employeeName}`.toLowerCase())}"><td>#${esc(item.commandId)}</td><td><strong dir="ltr">${esc(item.tool)}</strong><div class="small muted" dir="ltr">${esc(item.capability)}</div></td><td>${esc(item.employeeName)}</td><td><span class="badge ${item.status === 'completed' ? 'active' : item.status === 'failed' || item.status === 'rejected' ? 'inactive' : 'pending'}">${esc(statusLabel[item.status] || item.status)}</span></td><td>${fmt(item.createdAt)}</td><td class="small">${esc(item.resultSummary || '—')}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">لا توجد استدعاءات MCP مسجلة خلال آخر 7 أيام</td></tr>';
  $('#content').innerHTML = `<div class="grid cards">
    <div class="card stat"><div><div class="num">${esc(data.toolCount || 0)}</div><div class="lbl">أداة مسجلة</div></div><div class="ico">🔧</div></div>
    <div class="card stat"><div><div class="num">${esc(stats.total || 0)}</div><div class="lbl">استدعاء خلال 7 أيام</div></div><div class="ico">📈</div></div>
    <div class="card stat"><div><div class="num">${esc(stats.successful || 0)}</div><div class="lbl">استدعاء ناجح</div></div><div class="ico">✓</div></div>
    <div class="card stat"><div><div class="num">${esc(stats.failed || 0)}</div><div class="lbl">فشل أو رفض</div></div><div class="ico">!</div></div>
    <div class="card stat"><div><div class="num"><span class="status-pill ${statusClass}">${statusText}</span></div><div class="lbl">حالة طبقة MCP</div></div><div class="ico">🔗</div></div>
  </div>
  <div class="card" style="margin-top:16px"><div class="toolbar"><div><h3>التشخيص</h3><p class="muted small">اتصال داخلي داخل نفس Backend، دون منفذ MCP إضافي.</p></div><button class="btn sm" id="refresh-mcp">تحديث الكل</button></div>
    ${data.error ? `<div class="note danger">${esc(data.error)}</div>` : `<div class="grid"><div class="note">العميل: ${esc(data.diagnostics?.client || '—')} · الخادم: ${esc(data.diagnostics?.server || '—')} · tools/list: ${esc(data.diagnostics?.listToolsMs ?? '—')} ms</div><div class="small muted">آخر فحص: ${fmt(data.diagnostics?.checkedAt)}</div></div>`}
  </div>
  <div class="card" style="margin-top:16px"><div class="toolbar"><div><h3>سجل استدعاءات MCP</h3><p class="muted small">مصدره الرسمي ai_commands، ويعرض الأوامر المطابقة لقدرات MCP فقط.</p></div><div class="actions"><select id="mcp-status-filter"><option value="">كل الحالات</option>${Object.entries(statusLabel).map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}</select><input id="mcp-call-filter" placeholder="بحث بالأداة أو الموظف" style="max-width:220px"></div></div>
    <div class="table-wrap"><table><thead><tr><th>الأمر</th><th>الأداة</th><th>المستخدم</th><th>الحالة</th><th>الوقت</th><th>النتيجة المختصرة</th></tr></thead><tbody id="mcp-calls-body">${callRows(calls)}</tbody></table></div>
  </div>
  <div class="card" style="margin-top:16px"><div class="toolbar"><div><h3>كتالوج الأدوات والسياسات</h3><p class="muted small">الأدوات المعروضة قراءة فقط، ولا يمكن تشغيلها من هذه الصفحة.</p></div><span class="muted small">${esc(tools.length)} أداة</span></div>
    <div class="table-wrap"><table><thead><tr><th>الأداة</th><th>القدرة</th><th>النطاق</th><th>المخاطر</th><th>المدخلات</th></tr></thead><tbody>${tools.map((tool) => `<tr><td><strong dir="ltr">${esc(tool.name)}</strong><div class="small muted">${esc(tool.title)}</div></td><td dir="ltr" class="small">${esc(tool.capability || '—')}</td><td>${esc(tool.scope || 'desktop')}</td><td><span class="badge ${tool.risk === 'low' ? 'active' : 'inactive'}">${esc(tool.risk || 'غير محدد')}</span></td><td>${mcpSchemaFields(tool.inputSchema)}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">لا توجد أدوات مسجلة حاليًا</td></tr>'}</tbody></table></div>
  </div>
  <div class="two-col" style="margin-top:16px"><div class="card"><h3>طريقة الاستخدام</h3><p class="muted">التنفيذ يتم من مركز الأوامر، ويظل خاضعًا للتدقيق والموافقات.</p></div><div class="card"><h3>حدود الأمان</h3><p class="muted">لا تعرض الصفحة محتوى الطلب الكامل أو بيانات النتائج الحساسة، ولا تتجاوز أي موافقة إدارية.</p></div></div>`;
  const filterCalls = () => {
    const status = $('#mcp-status-filter').value;
    const text = $('#mcp-call-filter').value.trim().toLowerCase();
    const filtered = calls.filter((item) => (!status || item.status === status) && (!text || `${item.tool} ${item.capability} ${item.employeeName}`.toLowerCase().includes(text)));
    $('#mcp-calls-body').innerHTML = callRows(filtered);
  };
  $('#mcp-status-filter').onchange = filterCalls;
  $('#mcp-call-filter').oninput = filterCalls;
  $('#refresh-mcp').onclick = () => renderMcp().catch((error) => toast(error.message, 'error'));
}

async function renderKnowledge() {
  const [status, documents, kbStats, kbList] = await Promise.all([
    api('/api/knowledge/status'), api('/api/knowledge/documents'),
    api('/api/kb/stats').catch(() => null), api('/api/kb/entries?limit=100').catch(() => ({ items: [] }))
  ]);
  const kbCategories = { product: 'منتج', usage: 'طريقة الاستخدام', contra: 'الموانع', ordering: 'الطلب', shipping: 'الشحن', payment: 'الدفع', policy: 'سياسات', faq: 'أسئلة شائعة', general: 'عام' };
  const kbStatusLabel = (s) => s === 'published' ? 'منشور' : s === 'draft' ? 'مسودة' : 'مؤرشف';
  $('#content').innerHTML = `<div class="grid cards">
    <div class="card stat"><div><div class="num">${status.counts.category || 0}</div><div class="lbl">تصنيفات</div></div></div>
    <div class="card stat"><div><div class="num">${status.counts.brand || 0}</div><div class="lbl">علامات تجارية</div></div></div>
    <div class="card stat"><div><div class="num">${status.counts.vendor || 0}</div><div class="lbl">بائعون</div></div></div>
    <div class="card stat"><div><div class="num">${status.total + (status.documents || 0)}</div><div class="lbl">إجمالي عناصر المعرفة</div></div></div>
    <div class="card stat"><div><div class="num">${kbStats?.total || 0}</div><div class="lbl">مدخلات قاعدة المعرفة (${kbStats?.published || 0} منشور)</div></div></div>
    <div class="card stat"><div><div class="num">${kbStats?.questions || 0}</div><div class="lbl">صيغ أسئلة</div></div></div>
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
  $('#content').insertAdjacentHTML('beforeend', `
  <div class="card" style="margin-top:16px">
    <div class="toolbar"><h3>قاعدة معرفة البوت (مدخلات مُدارة)</h3>
      <span class="muted">آخر تحديث: ${fmt(kbStats?.lastUpdatedAt)}</span>
      <button class="btn" id="kb-export" type="button">تصدير JSON</button>
      <label class="btn" style="cursor:pointer">استيراد JSON<input id="kb-import-file" type="file" accept=".json,application/json" hidden></label>
    </div>
    <p class="muted">معلومات لا يعرفها البوت (استخدام المنتجات، الموانع، الشحن، الدفع...). يستشيرها البوت عند الرد بأولوية عالية، ولا تلغي قواعد منع اختراع الأسعار أو المخزون.</p>
    <form id="kb-form" class="grid" style="margin-top:12px">
      <input type="hidden" name="id">
      <div class="form-grid">
        <label class="field">الفئة<select name="category" required>${Object.entries(kbCategories).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></label>
        <label class="field">الحالة<select name="status"><option value="published">منشور</option><option value="draft">مسودة</option></select></label>
      </div>
      <div class="form-grid">
        <label class="field">العنوان<input name="title" required maxlength="300" placeholder="شوكو — طريقة الاستخدام"></label>
        <label class="field">الفئة الفرعية / المنتج<input name="subcategory" maxlength="120" placeholder="شوكو"></label>
      </div>
      <div class="form-grid">
        <label class="field">صيغ السؤال (كل صيغة في سطر)<textarea name="questionVariants" rows="2" placeholder="كيف أستخدم شوكو؟"></textarea></label>
        <label class="field">الكلمات المفتاحية (بفواصل)<input name="keywords" placeholder="شوكو، استخدام"></label>
      </div>
      <label class="field">الإجابة<textarea name="answer" required rows="5" placeholder="اكتب الإجابة الموثوقة التي سيعتمد عليها البوت..."></textarea></label>
      <div class="form-grid">
        <label class="field">SKU المنتج (اختياري)<input name="productSku" maxlength="80"></label>
        <label class="field">الأولوية<input name="priority" type="number" value="0"></label>
        <label class="field">من تاريخ<input name="effectiveFrom" type="date"></label>
        <label class="field">إلى تاريخ<input name="effectiveTo" type="date"></label>
      </div>
      <div class="actions"><button class="btn primary" type="submit">حفظ المدخل</button><button class="btn" type="button" id="kb-reset">مدخل جديد</button></div>
    </form>
    <div class="toolbar" style="margin-top:16px">
      <label class="field">بحث<input id="kb-q" placeholder="ابحث في العنوان أو الإجابة"></label>
      <label class="field">الفئة<select id="kb-cat"><option value="">الكل</option>${Object.entries(kbCategories).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></label>
      <label class="field">الحالة<select id="kb-status"><option value="">الكل</option><option value="published">منشور</option><option value="draft">مسودة</option><option value="archived">مؤرشف</option></select></label>
    </div>
    <div id="kb-list" style="margin-top:12px"></div>
  </div>`);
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
  // --- قاعدة معرفة البوت (مدخلات مُدارة) ---
  const kbForm = $('#kb-form');
  const kbListEl = $('#kb-list');
  const kbSplitLines = (v) => String(v || '').split('\n').map((s) => s.trim()).filter(Boolean);
  const kbSplitCsv = (v) => String(v || '').split(/[,،]/).map((s) => s.trim()).filter(Boolean);
  function kbRowHtml(e) {
    return `<div class="list-row"><div><strong>${esc(e.title)}</strong>
      <div class="muted small">${esc(kbCategories[e.category] || e.category)} · ${esc(kbStatusLabel(e.status))} · إصدار ${esc(e.version)} · ${fmt(e.updatedAt)}</div>
      <div class="small" style="white-space:pre-wrap;margin-top:4px">${esc(String(e.answer || '').slice(0, 300))}</div></div>
      <div class="actions">
        <button class="btn sm" data-kb-edit="${e.id}" type="button">تعديل</button>
        ${e.status !== 'published' ? `<button class="btn sm primary" data-kb-publish="${e.id}" type="button">نشر</button>` : ''}
        <button class="btn sm danger" data-kb-archive="${e.id}" type="button">أرشفة</button>
      </div></div>`;
  }
  function renderKbList(items) {
    kbListEl.innerHTML = items.map(kbRowHtml).join('') || '<div class="empty">لا توجد مدخلات مطابقة</div>';
    kbListEl.querySelectorAll('[data-kb-edit]').forEach((b) => b.onclick = () => fillKbForm(b.dataset.kbEdit));
    kbListEl.querySelectorAll('[data-kb-publish]').forEach((b) => b.onclick = async () => {
      try { await api(`/api/kb/entries/${b.dataset.kbPublish}/publish`, { method: 'POST' }); toast('تم نشر المدخل', 'ok'); renderKnowledge(); }
      catch (error) { toast(error.message, 'error'); }
    });
    kbListEl.querySelectorAll('[data-kb-archive]').forEach((b) => b.onclick = async () => {
      try { await api(`/api/kb/entries/${b.dataset.kbArchive}`, { method: 'DELETE' }); toast('تمت أرشفة المدخل', 'ok'); renderKnowledge(); }
      catch (error) { toast(error.message, 'error'); }
    });
  }
  async function fillKbForm(id) {
    try {
      const e = await api(`/api/kb/entries/${id}`);
      const f = kbForm.elements;
      f.id.value = e.id; f.category.value = e.category; f.status.value = e.status === 'archived' ? 'draft' : e.status;
      f.title.value = e.title || ''; f.subcategory.value = e.subcategory || '';
      f.questionVariants.value = (e.questionVariants || []).join('\n');
      f.keywords.value = (e.keywords || []).join('، ');
      f.answer.value = e.answer || ''; f.productSku.value = e.product_sku || '';
      f.priority.value = e.priority ?? 0;
      f.effectiveFrom.value = e.effective_from ? String(e.effective_from).slice(0, 10) : '';
      f.effectiveTo.value = e.effective_to ? String(e.effective_to).slice(0, 10) : '';
      kbForm.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (error) { toast(error.message, 'error'); }
  }
  renderKbList(kbList.items || []);
  kbForm.onsubmit = async (event) => {
    event.preventDefault();
    const f = kbForm.elements;
    const payload = {
      category: f.category.value, status: f.status.value, title: f.title.value.trim(),
      subcategory: f.subcategory.value.trim(), questionVariants: kbSplitLines(f.questionVariants.value),
      keywords: kbSplitCsv(f.keywords.value), answer: f.answer.value.trim(),
      productSku: f.productSku.value.trim(), priority: Number(f.priority.value) || 0,
      effectiveFrom: f.effectiveFrom.value || null, effectiveTo: f.effectiveTo.value || null,
    };
    try {
      if (f.id.value) await api(`/api/kb/entries/${f.id.value}`, { method: 'PUT', body: payload });
      else await api('/api/kb/entries', { method: 'POST', body: payload });
      toast('تم حفظ مدخل قاعدة المعرفة', 'ok'); renderKnowledge();
    } catch (error) { toast(error.message, 'error'); }
  };
  $('#kb-reset').onclick = () => { kbForm.reset(); kbForm.elements.id.value = ''; };
  async function reloadKbList() {
    const q = new URLSearchParams();
    if ($('#kb-q').value.trim()) q.set('q', $('#kb-q').value.trim());
    if ($('#kb-cat').value) q.set('category', $('#kb-cat').value);
    if ($('#kb-status').value) q.set('status', $('#kb-status').value);
    q.set('limit', '100');
    try { const res = await api(`/api/kb/entries?${q}`); renderKbList(res.items || []); }
    catch (error) { toast(error.message, 'error'); }
  }
  ['kb-q', 'kb-cat', 'kb-status'].forEach((id) => { const el = document.getElementById(id); if (el) el.oninput = reloadKbList; });
  $('#kb-export').onclick = async () => {
    try {
      const res = await api('/api/kb/export');
      const blob = new Blob([JSON.stringify(res.items || [], null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = 'kb-entries.json'; a.click();
      URL.revokeObjectURL(a.href);
    } catch (error) { toast(error.message, 'error'); }
  };
  $('#kb-import-file').onchange = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const items = Array.isArray(parsed) ? parsed : parsed.items;
      const res = await api('/api/kb/import', { method: 'POST', body: { items } });
      toast(`تم الاستيراد: ${res.created} مدخل${res.failed ? `، فشل ${res.failed}` : ''}`, res.failed ? 'error' : 'ok');
      renderKnowledge();
    } catch (error) { toast(error.message, 'error'); }
    event.target.value = '';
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

/* ----------------------------- services (unified startup) ----------------------------- */

const SERVICE_STATUS_LABELS = {
  running: ['تعمل', 'active'],
  stopped: ['متوقفة', 'inactive'],
  error: ['بها خطأ', 'error'],
  unknown: ['غير معروفة', 'pending'],
  'not-configured': ['غير مهيأة', 'pending']
};

function serviceRows(items) {
  const canManage = hasPerm('settings.manage');
  return items.map((s) => {
    const [label, badge] = SERVICE_STATUS_LABELS[s.status] || SERVICE_STATUS_LABELS.unknown;
    const controls = s.controllable && canManage
      ? `<button class="btn sm" data-svc-start="${esc(s.id)}">تشغيل</button>
         <button class="btn sm" data-svc-stop="${esc(s.id)}">إيقاف</button>
         <button class="btn sm" data-svc-restart="${esc(s.id)}">إعادة تشغيل</button>`
      : '<span class="small muted">جزء من الـBackend</span>';
    return `<tr>
      <td><strong>${esc(s.label)}</strong><div class="small muted">${esc(s.note || '')}</div></td>
      <td><span class="badge ${badge}">${esc(label)}</span></td>
      <td class="small">${esc(s.detail || '—')}${s.lastError && s.status === 'error' ? `<div class="error-text">${esc(s.lastError)}</div>` : ''}</td>
      <td class="small">${esc(fmt(s.lastCheckedAt))}</td>
      <td>${controls}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="5" class="empty">لا خدمات</td></tr>';
}

async function renderServices() {
  const data = await api('/api/services');
  const items = data.items || [];
  const running = items.filter((s) => s.status === 'running').length;
  const errors = items.filter((s) => s.status === 'error').length;
  const canManage = hasPerm('settings.manage');
  $('#content').innerHTML = `
    <div class="stats-grid">
      <div class="card stat"><div><div class="num">${running}</div><div class="lbl">خدمات تعمل</div></div></div>
      <div class="card stat"><div><div class="num">${errors}</div><div class="lbl">بها خطأ</div></div></div>
      <div class="card stat"><div><div class="num">${items.length}</div><div class="lbl">إجمالي الخدمات</div></div></div>
    </div>
    <div class="card" style="margin-top:16px">
      <div class="toolbar"><h3>حالة الخدمات (فحص حقيقي عبر Health Check)</h3>
        <div>
          <button class="btn sm" id="svc-refresh">تحديث الحالة</button>
          ${canManage ? `<button class="btn sm primary" id="svc-start-all">تشغيل الكل</button>
          <button class="btn sm" id="svc-boot">إقلاع موحد</button>
          <button class="btn sm danger" id="svc-stop-all">إيقاف الكل</button>` : ''}
        </div>
      </div>
      <div class="table-wrap"><table><thead><tr><th>الخدمة</th><th>الحالة</th><th>التفاصيل</th><th>آخر فحص</th><th>التحكم</th></tr></thead>
      <tbody id="svc-body">${serviceRows(items)}</tbody></table></div>
      <div class="note" style="margin-top:8px">الإقلاع الموحد يفحص المنافذ أولًا فلا تتكرر العمليات؛ WAHA لا يُشغَّل إلا إن لم يستجب على منفذه، وجلسة واتساب وقاعدة البيانات لا تُمسّان أبدًا. لا تُشغَّل خدمات مدفوعة تلقائيًا. آخر فحص شامل: ${esc(fmt(data.checkedAt))}</div>
    </div>`;
  const refreshBody = async () => {
    try {
      const fresh = await api('/api/services');
      const body = $('#svc-body');
      if (body) body.innerHTML = serviceRows(fresh.items || []);
    } catch { /* يبقى المحتوى الحالي عند فشل تحديث صامت */ }
  };
  const act = async (path, okMsg) => {
    try {
      await api(path, { method: 'POST' });
      toast(okMsg, 'ok');
    } catch (error) { toast(error.message, 'error'); }
    await refreshBody();
  };
  $('#svc-refresh').onclick = () => refreshBody();
  $$('[data-svc-start]').forEach((b) => { b.onclick = () => act(`/api/services/${b.dataset.svcStart}/start`, 'تم التشغيل'); });
  $$('[data-svc-stop]').forEach((b) => { b.onclick = () => act(`/api/services/${b.dataset.svcStop}/stop`, 'تم الإيقاف'); });
  $$('[data-svc-restart]').forEach((b) => { b.onclick = () => act(`/api/services/${b.dataset.svcRestart}/restart`, 'تمت إعادة التشغيل'); });
  const startAll = $('#svc-start-all');
  if (startAll) startAll.onclick = () => act('/api/services/start-all', 'تم تشغيل الخدمات القابلة للتحكم');
  const boot = $('#svc-boot');
  if (boot) boot.onclick = () => act('/api/services/boot', 'تم الإقلاع الموحد');
  const stopAll = $('#svc-stop-all');
  if (stopAll) stopAll.onclick = () => act('/api/services/stop-all', 'تم إيقاف الخدمات القابلة للتحكم بأمان');
  if (S.servicesTimer) clearInterval(S.servicesTimer);
  S.servicesTimer = setInterval(() => { if (S.view === 'services') void refreshBody(); }, 10000);
}

function logRows(items) {
  return items.map((l) => `<tr><td class="small">${fmt(l.created_at)}</td><td><span class="badge ${l.level === 'error' ? 'error' : l.level === 'warn' ? 'pending' : 'inactive'}">${esc(l.level)}</span></td><td>${esc(l.source)}</td><td>${esc(l.message)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">لا سجلات</td></tr>';
}

/* ----------------------------- reports ----------------------------- */

async function renderReports() {
  const days = S.reportDays || 7;
  const data = await api(`/api/reports/summary?days=${days}`);
  // Phase 6: monthly local report + inventory/finance basics (read-only).
  // Each section degrades independently if its source is unavailable.
  const safeGet = async (path) => { try { return await api(path); } catch { return null; } };
  const [monthly, lowStock, costCoverage, profit] = await Promise.all([
    safeGet(`/api/reports/monthly?days=${Math.min(90, Math.max(1, days))}`),
    safeGet('/api/inventory/low-stock?threshold=5&limit=20'),
    safeGet('/api/inventory/cost-coverage'),
    safeGet(`/api/finance/profit-summary?days=${days}`)
  ]);
  const max = Math.max(1, ...data.daily.map((d) => d.messages));
  $('#content').innerHTML = `<div class="card"><div class="toolbar"><h3>آخر ${data.days} أيام</h3><div><select id="report-days"><option value="7">7 أيام</option><option value="14">14 يومًا</option><option value="30">30 يومًا</option></select> <button class="btn sm" id="download-report">تنزيل CSV</button></div></div>
    <div class="table-wrap"><table><thead><tr><th>اليوم</th><th>محادثات</th><th>رسائل</th><th>ردود آلية</th><th>عملاء جدد</th><th>الكثافة</th></tr></thead><tbody>
    ${data.daily.map((d) => `<tr><td>${esc(d.date)}</td><td>${d.conversations}</td><td>${d.messages}</td><td>${d.aiReplies}</td><td>${d.customers}</td><td style="min-width:120px"><div class="bar"><i style="width:${Math.round(d.messages / max * 100)}%"></i></div></td></tr>`).join('')}
    </tbody></table></div></div>
    <div class="two-col" style="margin-top:16px"><div class="card"><h3>حسب القناة</h3>${data.channels.map((c) => `<div class="list-item"><span>${esc(c.name)}</span><strong>${c.conversations}</strong></div>`).join('') || '<div class="empty">لا بيانات</div>'}</div>
    <div class="card"><h3>حسب الموظف</h3>${data.employees.map((e) => `<div class="list-item"><span>${esc(e.name)}</span><strong>${e.assigned}</strong></div>`).join('') || '<div class="empty">لا بيانات</div>'}</div></div>
    <div class="card" style="margin-top:16px"><h3>التقرير الشهري المحلي</h3>
    ${monthly ? `<div class="stats-grid">
      <div class="card stat"><div><div class="num">${esc(String(monthly.conversations ?? 0))}</div><div class="lbl">محادثات الفترة</div></div></div>
      <div class="card stat"><div><div class="num">${esc(String(monthly.cartConversion?.drafts ?? 0))}</div><div class="lbl">مسودات طلبات</div></div></div>
      <div class="card stat"><div><div class="num">${esc(String(monthly.cartConversion?.confirmed ?? 0))}</div><div class="lbl">مؤكدة/معتمدة</div></div></div>
      <div class="card stat"><div><div class="num">${esc(String(Math.round((monthly.cartConversion?.rate || 0) * 100)))}%</div><div class="lbl">تحويل للسلة</div></div></div>
    </div>
    <div class="small muted" style="margin-top:8px">ساعات الذروة: ${esc((monthly.peakHours || []).map((p) => `${String(p.hour).padStart(2, '0')}:00 (${p.count})`).join('، ') || '—')} · مبيعات المتجر: ${monthly.sales ? `${esc(String(monthly.sales.orders ?? '—'))} طلب · ${money(monthly.sales.revenue ?? 0)}` : 'غير متاح'}</div>
    <div class="note" style="margin-top:8px">تقرير محلي فقط — بلا ذكاء اصطناعي خارجي وبلا إرسال.</div>` : '<div class="empty">تعذر تحميل التقرير الشهري</div>'}
    </div>
    <div class="two-col" style="margin-top:16px">
      <div class="card"><h3>تنبيهات المخزون المنخفض</h3>
      ${lowStock ? `<div class="table-wrap"><table><thead><tr><th>المنتج</th><th>المخزون</th><th>التكلفة</th></tr></thead><tbody>
      ${(lowStock.items || []).map((item) => `<tr><td>${esc(item.name || '—')}</td><td>${item.stock == null ? '—' : esc(String(item.stock))}</td><td>${item.costPrice == null ? 'غير مسجلة' : money(item.costPrice)}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">لا نواقص عند الحد الحالي</td></tr>'}
      </tbody></table></div>
      <div class="small muted" style="margin-top:6px">الإجمالي: ${esc(String(lowStock.total ?? (lowStock.items || []).length))} · لا تُطبق أي تغييرات أسعار تلقائيًا</div>` : '<div class="empty">تعذر تحميل تنبيهات المخزون</div>'}
      </div>
      <div class="card"><h3>المالية والتكلفة</h3>
      ${profit ? `<div class="list-item"><span>طلبات الفترة</span><strong>${esc(String(profit.totals?.orders ?? profit.orders ?? '—'))}</strong></div>
      <div class="list-item"><span>إيراد الفترة (فعلي من المتجر)</span><strong>${money(profit.totals?.revenue ?? profit.revenue ?? 0)}</strong></div>
      <div class="list-item"><span>صافي الربح</span><strong>${profit.profit == null ? 'غير قابل للحساب' : money(profit.profit)}</strong></div>
      <div class="note" style="margin-top:8px">${esc(profit.limitation || '')}</div>` : '<div class="empty">تعذر تحميل ملخص المالية</div>'}
      ${costCoverage ? `<div class="small muted" style="margin-top:8px">تغطية التكلفة: ${esc(String(costCoverage.withCost ?? 0))} من ${esc(String(costCoverage.sampled ?? 0))} منتج بعينة الفحص. ${esc(costCoverage.limitation || '')}</div>` : ''}
      </div>
    </div>`;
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

/* ------------------- copilot / order drafts / bot insights ------------------- */

async function renderAiReplies() {
  const data = await api('/api/ai/replies?status=pending');
  const items = Array.isArray(data.items) ? data.items : [];
  $('#content').innerHTML = `<div class="card"><div class="toolbar"><h3>ردود المساعد المقترحة</h3><button class="btn" id="refresh-replies">تحديث</button></div>
    <div class="note">في وضع copilot لا يُرسل المساعد أي رد تلقائيًا. راجع النص ثم أرسله أو ارفضه.</div>
    <div class="table-wrap"><table><thead><tr><th>المحادثة</th><th>الرقم</th><th>الرد المقترح</th><th>المزود</th><th>الوقت</th><th></th></tr></thead><tbody>
    ${items.map((item) => `<tr>
      <td>#${esc(item.conversationId)}</td>
      <td dir="ltr">${esc(item.phone || '—')}</td>
      <td>${esc(item.text || '')}</td>
      <td>${esc(item.provider || '—')}</td>
      <td>${fmt(item.createdAt)}</td>
      <td class="actions"><button class="btn sm primary" data-send-reply="${esc(item.id)}">إرسال</button><button class="btn sm" data-reject-reply="${esc(item.id)}">رفض</button></td></tr>`).join('') || '<tr><td colspan="6" class="empty">لا ردود معلّقة</td></tr>'}
    </tbody></table></div></div>`;
  $('#refresh-replies').onclick = renderAiReplies;
  $$('[data-send-reply]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api(`/api/ai/replies/${encodeURIComponent(btn.dataset.sendReply)}/send`, { method: 'POST' });
        toast('تم إرسال الرد', 'ok');
        renderAiReplies();
      } catch (error) { toast(error.message, 'error'); btn.disabled = false; }
    };
  });
  $$('[data-reject-reply]').forEach((btn) => {
    btn.onclick = async () => {
      const reason = prompt('سبب رفض الرد المقترح (اختياري):') || '';
      btn.disabled = true;
      try {
        await api(`/api/ai/replies/${encodeURIComponent(btn.dataset.rejectReply)}/reject`, { method: 'POST', body: { reason } });
        toast('تم رفض الرد', 'ok');
        renderAiReplies();
      } catch (error) { toast(error.message, 'error'); btn.disabled = false; }
    };
  });
}

const DRAFT_STATUS_LABEL = { draft: 'مسودة', confirmed: 'بانتظار الاعتماد', approved: 'معتمدة', canceled: 'ملغاة' };

const PAYMENT_STATE_LABEL = {
  awaiting_payment: 'بانتظار الدفع (جيب)', paid: 'مدفوعة', failed: 'فشل الدفع', cod_pending: 'دفع عند الاستلام'
};

const JEEB_REVIEW_REASON_LABEL = {
  amount_not_extractable: 'تعذر استخراج المبلغ من الإشعار',
  no_matching_awaiting_payment: 'لا توجد مسودة بانتظار الدفع بهذا المبلغ',
  ambiguous_amount_match: 'أكثر من مسودة مطابقة للمبلغ'
};

async function renderOrderDrafts() {
  S.orderDraftStatus = S.orderDraftStatus || '';
  const query = `limit=100${S.orderDraftStatus ? `&status=${encodeURIComponent(S.orderDraftStatus)}` : ''}`;
  const data = await api(`/api/order-drafts?${query}`);
  const items = Array.isArray(data.items) ? data.items : [];
  // Phase 6: Jeeb payment review queue (read-only listing; resolution below
  // uses the existing guarded payment endpoints — no auto state change).
  let reviewItems = [];
  try {
    const review = await api('/api/order-drafts/payment-review?limit=100');
    reviewItems = Array.isArray(review.items) ? review.items : [];
  } catch { reviewItems = []; }
  const payBtn = (item) => {
    if (item.status === 'approved') return `<button class="btn sm" data-pay-awaiting="${item.id}">بانتظار دفع جيب</button>`;
    if (item.status === 'awaiting_payment') return `<button class="btn sm primary" data-pay-paid="${item.id}">تأكيد الدفع</button><button class="btn sm" data-pay-failed="${item.id}">فشل الدفع</button>`;
    if (item.status === 'failed') return `<button class="btn sm" data-pay-awaiting="${item.id}">إعادة المحاولة</button>`;
    return '';
  };
  $('#content').innerHTML = `<div class="card"><div class="toolbar"><h3>مسودات الطلبات من المحادثة</h3>
    <select id="draft-filter">${[['', 'كل الحالات'], ['draft', 'مسودة'], ['confirmed', 'بانتظار الاعتماد'], ['approved', 'معتمدة'], ['awaiting_payment', 'بانتظار دفع جيب'], ['paid', 'مدفوعة'], ['failed', 'فشل الدفع'], ['canceled', 'ملغاة']].map(([value, label]) => `<option value="${value}" ${S.orderDraftStatus === value ? 'selected' : ''}>${label}</option>`).join('')}</select></div>
    <div class="note">الإجماليات محسوبة برمجيًا من أسعار المتجر وقت الإنشاء. لا تُعتمد أي مسودة قبل تأكيد العميل ومراجعة الموظف. الدفع عند الاستلام افتراضيًا، أو عبر محفظة جيب بعد اعتماد الموظف — وتأكيد الدفع يدوي هنا أو تلقائيًا بمطابقة إشعار جيب الفريدة (dry-run افتراضيًا).</div>
    <div class="table-wrap"><table><thead><tr><th>#</th><th>العميل</th><th>الهاتف</th><th>المدينة</th><th>القطع</th><th>الإجمالي</th><th>الدفع</th><th>الحالة</th><th>التاريخ</th><th></th></tr></thead><tbody>
    ${items.map((item) => `<tr>
      <td>${item.id}</td>
      <td>${esc(item.customerName || '—')}</td>
      <td dir="ltr">${esc(item.phone || '—')}</td>
      <td>${esc(item.city || '—')}</td>
      <td title="${esc((item.items || []).map((line) => `${line.name} × ${line.quantity}`).join(' | '))}">${(item.items || []).length}</td>
      <td>${money(item.total)} ${esc(item.currency || '')}</td>
      <td>${item.paymentMethod === 'cod' ? 'عند الاستلام' : esc(item.paymentMethod || '—')}</td>
      <td><span class="badge">${esc(DRAFT_STATUS_LABEL[item.status] || PAYMENT_STATE_LABEL[item.status] || item.status)}</span>${item.checkoutLink ? ` <a href="${esc(safeHttpUrl(item.checkoutLink) || '#')}" target="_blank" rel="noopener noreferrer">سلة المتصفح</a>` : ''}</td>
      <td>${fmt(item.createdAt)}</td>
      <td class="actions">${payBtn(item)}${item.status === 'approved' || item.status === 'canceled' || item.status === 'paid' || item.status === 'awaiting_payment' ? '' : `<button class="btn sm primary" data-approve-draft="${item.id}">اعتماد</button>`}${item.status === 'paid' ? '' : `<button class="btn sm" data-cancel-draft="${item.id}">إلغاء</button>`}</td></tr>`).join('') || '<tr><td colspan="10" class="empty">لا مسودات مطابقة</td></tr>'}
    </tbody></table></div></div>
    <div class="card" style="margin-top:16px"><h3>مراجعة دفع جيب</h3>
    <div class="note">إشعارات جيب التي لم تُطابَق تلقائيًا (مبلغ غامض أو بلا مسودة مطابقة) تظهر هنا للمراجعة اليدوية. الحلّ يكون بتأكيد الدفع على المسودة المعنية من الجدول أعلاه — لا يتغير أي طلب تلقائيًا من هذه القائمة.</div>
    <div class="table-wrap"><table><thead><tr><th>الوقت</th><th>السبب</th><th>المبلغ</th><th>آخر الهاتف</th><th>المسودة المرشحة</th><th>حالة المرشحة</th></tr></thead><tbody>
    ${reviewItems.map((row) => `<tr>
      <td>${fmt(row.createdAt)}</td>
      <td>${esc(JEEB_REVIEW_REASON_LABEL[row.reason] || row.reason)}</td>
      <td>${row.amount == null ? '—' : money(row.amount)}</td>
      <td dir="ltr">${esc(row.phoneLast9 || '—')}</td>
      <td>${row.draft ? `#${esc(String(row.draft.id))} · ${esc(row.draft.customerName || '—')} · ${money(row.draft.total)}` : ((row.candidateDraftIds || []).length ? (row.candidateDraftIds || []).map((id) => `#${esc(String(id))}`).join('، ') : '—')}</td>
      <td>${row.draft ? esc(PAYMENT_STATE_LABEL[row.draft.status] || DRAFT_STATUS_LABEL[row.draft.status] || row.draft.status) : '—'}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="empty">لا عناصر تحتاج مراجعة</td></tr>'}
    </tbody></table></div></div>`;

  $('#draft-filter').onchange = (event) => { S.orderDraftStatus = event.target.value; renderOrderDrafts(); };
  const payAction = (selector, path, label) => $$(selector).forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm(`${label}؟ سيُسجَّل هذا الإجراء في سجل تدقيق المسودة.`)) return;
      btn.disabled = true;
      try {
        await api(`/api/order-drafts/${btn.dataset[path]}/${path === 'payAwaiting' ? 'payment/awaiting' : path === 'payPaid' ? 'payment/paid' : 'payment/failed'}`, { method: 'POST', body: { source: 'dashboard' } });
        toast('تم تحديث حالة الدفع', 'ok'); renderOrderDrafts();
      } catch (error) { toast(error.message, 'error'); btn.disabled = false; }
    };
  });
  payAction('[data-pay-awaiting]', 'payAwaiting', 'نقل المسودة إلى بانتظار دفع جيب');
  payAction('[data-pay-paid]', 'payPaid', 'تأكيد استلام الدفع');
  payAction('[data-pay-failed]', 'payFailed', 'تسجيل فشل الدفع');
  $$('[data-approve-draft]').forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm('اعتماد هذه المسودة؟ سيتم تحويلها إلى طلب في المتجر.')) return;
      btn.disabled = true;
      try { await api(`/api/order-drafts/${btn.dataset.approveDraft}/approve`, { method: 'POST' }); toast('تم اعتماد المسودة', 'ok'); renderOrderDrafts(); }
      catch (error) { toast(error.message, 'error'); btn.disabled = false; }
    };
  });
  $$('[data-cancel-draft]').forEach((btn) => {
    btn.onclick = async () => {
      const reason = prompt('سبب إلغاء المسودة (اختياري):') || '';
      btn.disabled = true;
      try { await api(`/api/order-drafts/${btn.dataset.cancelDraft}/cancel`, { method: 'POST', body: { reason } }); toast('تم إلغاء المسودة', 'ok'); renderOrderDrafts(); }
      catch (error) { toast(error.message, 'error'); btn.disabled = false; }
    };
  });
}

async function renderBotInsights() {
  const data = await api('/api/bot/insights?days=7');
  const counts = data.counts || {};
  const list = (title, rows, empty) => `<div class="card"><h3>${title}</h3>${(rows || []).map((row) => `<div class="list-item"><span>${esc(row.value)}</span><strong>${row.count}</strong></div>`).join('') || `<div class="empty">${empty}</div>`}</div>`;
  $('#content').innerHTML = `<div class="card"><h3>إحصاءات البوت — آخر ${esc(data.windowDays || 7)} يوم</h3>
    <div class="note">تُسجَّل الأسئلة مجهولة الهوية، ونفاد المخزون، والمنتجات غير الموجودة، والتحويل البشري، ودورة حياة مسودات الطلبات.</div>
    <div class="stats-grid" style="margin-top:12px">
      ${[['الأسئلة', counts.questions], ['غير موجود', counts.notFound], ['نفاد مخزون', counts.outOfStock], ['تحويل بشري', counts.handoff], ['مسودات منشأة', counts.draftsCreated], ['مؤكدة', counts.draftsConfirmed], ['معتمدة', counts.draftsApproved], ['ملغاة', counts.draftsCancelled]].map(([label, value]) => `<div class="card stat"><div><div class="num">${Number(value || 0)}</div><div class="lbl">${label}</div></div></div>`).join('')}
    </div></div>
    <div class="two-col" style="margin-top:14px">
      ${list('أكثر الأسئلة', data.topQuestions, 'لا أسئلة مسجّلة')}
      ${list('الأكثر طلبًا وغير موجود', data.topMissing, 'لا نواقص مسجّلة')}
      ${list('نفاد المخزون', data.topOutOfStock, 'لا نفاد مسجّل')}
    </div>
    <div class="card" style="margin-top:14px"><h3>أحدث الأحداث</h3><div class="table-wrap"><table><thead><tr><th>النوع</th><th>السؤال/المنتج</th><th>المحادثة</th><th>الوقت</th></tr></thead><tbody>
    ${(data.recent || []).map((event) => `<tr><td>${esc(event.type)}</td><td>${esc(event.query || event.meta?.productName || '—')}</td><td>${event.conversationId ? `#${esc(event.conversationId)}` : '—'}</td><td>${fmt(event.createdAt)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">لا أحداث بعد</td></tr>'}
    </tbody></table></div></div>`;
}

async function renderMarketingPlatform() {
  S.platformEntity = S.platformEntity || 'campaigns';
  const entities = ['campaigns', 'audiences', 'segments', 'templates', 'quick_sends', 'reminders', 'ai_plans', 'tasks'];
  const labels = {
    campaigns: 'الحملات', audiences: 'الجماهير', segments: 'الشرائح', templates: 'القوالب',
    quick_sends: 'الإرسال السريع', reminders: 'التذكيرات', ai_plans: 'خطط الذكاء', tasks: 'المهام'
  };
  let status = null;
  let list = null;
  let failure = null;
  try {
    [status, list] = await Promise.all([
      api('/api/marketing/platform/status'),
      api(`/api/marketing/platform/${encodeURIComponent(S.platformEntity)}?limit=50`)
    ]);
  } catch (error) { failure = error.message; }

  const tables = status?.tables || {};
  const items = Array.isArray(list?.items) ? list.items : [];
  const columns = items.length ? Object.keys(items[0]).slice(0, 8) : [];

  $('#content').innerHTML = `<div class="card"><div class="toolbar"><h3>قاعدة منصة التسويق (MySQL مستقلة)</h3>
    <select id="platform-entity">${entities.map((key) => `<option value="${key}" ${S.platformEntity === key ? 'selected' : ''}>${labels[key]}</option>`).join('')}</select>
    <button class="btn" id="platform-refresh">تحديث</button></div>
    <div class="note">قراءة فقط عبر الجسر: قاعدة بيانات المنصة منفصلة عن قاعدة المتجر، ولا تُكتب أي بيانات من التطبيق إليها في هذه المرحلة.</div>
    ${failure ? `<div class="note">⚠ تعذر الوصول: ${esc(failure)}</div>` : ''}
    <div class="stats-grid" style="margin-top:12px">
      <div class="card stat"><div><div class="num">${Number(status?.total_rows || 0)}</div><div class="lbl">إجمالي الصفوف</div></div></div>
      ${entities.map((key) => `<div class="card stat"><div><div class="num">${Number(tables[key]?.rows ?? 0)}</div><div class="lbl">${labels[key]}</div></div></div>`).join('')}
    </div></div>
    <div class="card" style="margin-top:14px"><h3>${labels[S.platformEntity]} — ${items.length} صف</h3>
    <div class="table-wrap"><table><thead><tr>${columns.map((key) => `<th>${esc(key)}</th>`).join('')}</tr></thead><tbody>
    ${items.map((row) => `<tr>${columns.map((key) => `<td>${esc(typeof row[key] === 'object' ? JSON.stringify(row[key]) : row[key])}</td>`).join('')}</tr>`).join('') || `<tr><td class="empty" colspan="${columns.length || 1}">لا صفوف في هذه الجدول بعد</td></tr>`}
    </tbody></table></div></div>`;

  $('#platform-entity').onchange = (event) => { S.platformEntity = event.target.value; renderMarketingPlatform(); };
  $('#platform-refresh').onclick = renderMarketingPlatform;
}

async function renderMetaCapi() {
  let settings = null;
  let events = [];
  let failure = null;
  try {
    const [settingsData, eventsData] = await Promise.all([
      api('/api/meta/capi/settings'),
      api('/api/meta/capi/events?limit=30')
    ]);
    settings = settingsData;
    events = Array.isArray(eventsData.items) ? eventsData.items : [];
  } catch (error) { failure = error.message; }

  const badge = settings?.enabled ? 'active' : 'inactive';
  $('#content').innerHTML = `<div class="card"><h3>Meta Conversions API</h3>
    <div class="note">تُرسل الأحداث من السيرفر المحلي مباشرة إلى ميتا مع تجزئة البريد والهاتف (SHA-256)، ولا يُرسل أي توكن إلى الواجهة. ${settings?.configured ? 'الإعداد مكتمل.' : 'الإعداد غير مكتمل.'}</div>
    ${failure ? `<div class="note">⚠ ${esc(failure)}</div>` : ''}
    <div class="form-grid" style="margin-top:12px">
      <label class="field"><span><input type="checkbox" id="capi-enabled" style="width:auto" ${settings?.enabled ? 'checked' : ''}> مفعّل</span></label>
      <label class="field">Pixel / Dataset ID<input id="capi-pixel" dir="ltr" value="${esc(settings?.pixelId || '')}" placeholder="1234567890"></label>
      <label class="field">Access Token<input id="capi-token" type="password" dir="ltr" autocomplete="new-password" value="" placeholder="${settings?.hasAccessToken ? 'محفوظ — اتركه فارغًا للإبقاء' : 'من Events Manager ← Settings'}"></label>
      <label class="field">Test Event Code<input id="capi-test" dir="ltr" value="${esc(settings?.testEventCode || '')}" placeholder="TEST12345 (اختياري)"></label>
      <label class="field">إصدار Graph API<select id="capi-version">${['v20.0', 'v21.0', 'v22.0', 'v23.0'].map((v) => `<option value="${v}" ${(settings?.graphVersion || 'v20.0') === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
    </div>
    <button class="btn primary" id="capi-save" style="margin-top:10px">حفظ الإعداد</button>
    <span class="badge ${badge}" style="margin-inline-start:8px">${settings?.enabled ? 'مفعّل' : 'غير مفعّل'}</span>
  </div>

  <div class="card" style="margin-top:14px"><h3>إرسال حدث تجريبي</h3>
    <div class="note">للاختبار استخدم Test Event Code حتى لا تختلط الأحداث الحقيقية. لا تُعد الإرسال عند نتيجة غير مؤكدة.</div>
    <div class="form-grid" style="margin-top:10px">
      <label class="field">الحدث<select id="capi-event">${['Purchase', 'AddToCart', 'ViewContent', 'InitiateCheckout', 'Lead', 'CompleteRegistration'].map((name) => `<option>${name}</option>`).join('')}</select></label>
      <label class="field">القيمة<input id="capi-value" dir="ltr" placeholder="15000"></label>
      <label class="field">العملة<input id="capi-currency" dir="ltr" value="YER"></label>
      <label class="field">البريد<input id="capi-email" dir="ltr" placeholder="customer@example.com"></label>
      <label class="field">الهاتف<input id="capi-phone" dir="ltr" placeholder="9677xxxxxxxx"></label>
      <label class="field">معرّف خارجي<input id="capi-external" dir="ltr" placeholder="order-1024"></label>
    </div>
    <button class="btn primary" id="capi-send" style="margin-top:10px">إرسال إلى ميتا</button>
  </div>

  <div class="card" style="margin-top:14px"><h3>سجل الأحداث</h3>
    <div class="table-wrap"><table><thead><tr><th>الحدث</th><th>الحالة</th><th>القيمة</th><th>الخطأ</th><th>الوقت</th></tr></thead><tbody>
    ${events.map((event) => `<tr><td dir="ltr">${esc(event.eventName)}</td><td><span class="badge ${event.status === 'sent' ? 'active' : event.status === 'failed' ? 'error' : 'inactive'}">${esc(event.status)}</span></td><td>${event.value ? `${money(event.value)} ${esc(event.currency || '')}` : '—'}</td><td>${esc(event.error || '—')}</td><td>${fmt(event.createdAt)}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">لا أحداث بعد</td></tr>'}
    </tbody></table></div></div>`;

  $('#capi-save').onclick = async () => {
    const btn = $('#capi-save');
    btn.disabled = true;
    try {
      await api('/api/meta/capi/settings', {
        method: 'POST',
        body: {
          enabled: $('#capi-enabled').checked,
          pixelId: $('#capi-pixel').value.trim(),
          accessToken: $('#capi-token').value.trim(),
          testEventCode: $('#capi-test').value.trim(),
          graphVersion: $('#capi-version').value
        }
      });
      toast('تم حفظ إعداد Conversions API', 'ok');
      renderMetaCapi();
    } catch (error) { toast(error.message, 'error'); btn.disabled = false; }
  };

  $('#capi-send').onclick = async () => {
    const btn = $('#capi-send');
    const value = Number($('#capi-value').value);
    const customData = {};
    if (Number.isFinite(value) && value > 0) {
      customData.value = value;
      customData.currency = $('#capi-currency').value.trim() || 'YER';
    }
    btn.disabled = true;
    try {
      const result = await api('/api/meta/capi/events', {
        method: 'POST',
        body: {
          eventName: $('#capi-event').value,
          userData: {
            email: $('#capi-email').value.trim(),
            phone: $('#capi-phone').value.trim(),
            externalId: $('#capi-external').value.trim()
          },
          customData
        }
      });
      toast(result.duplicate ? 'هذا الحدث أُرسل سابقًا ولم يُعد إرساله' : `تم الإرسال — استُقبل ${result.eventsReceived ?? 0} حدثًا`, 'ok');
      renderMetaCapi();
    } catch (error) { toast(error.message, 'error'); btn.disabled = false; }
  };
}

async function renderMetaAds() {
  let settings = null;
  let insights = null;
  let campaigns = [];
  let failure = null;
  const today = new Date();
  const iso = (date) => date.toISOString().slice(0, 10);
  const since = S.adsSince || iso(new Date(today.getTime() - 6 * 86400000));
  const until = S.adsUntil || iso(today);
  try {
    settings = await api('/api/meta/ads/settings');
    if (settings.configured && settings.enabled) {
      const [insightData, campaignData] = await Promise.all([
        api(`/api/meta/ads/insights?since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}&level=campaign`),
        api('/api/meta/ads/campaigns?limit=50')
      ]);
      insights = insightData;
      campaigns = Array.isArray(campaignData.items) ? campaignData.items : [];
    }
  } catch (error) { failure = error.message; }

  const totals = insights?.totals || {};
  $('#content').innerHTML = `<div class="card"><h3>Meta Ads — قراءة فقط</h3>
    <div class="note">تُقرأ الأرقام من Graph API مباشرة؛ لا يُنشئ التطبيق حملات ولا يعدّلها ولا يغيّر الميزانيات. التوكن يُحفظ مشفّرًا ولا يعود للواجهة.</div>
    ${failure ? `<div class="note">⚠ ${esc(failure)}</div>` : ''}
    <div class="form-grid" style="margin-top:12px">
      <label class="field"><span><input type="checkbox" id="ads-enabled" style="width:auto" ${settings?.enabled ? 'checked' : ''}> مفعّل</span></label>
      <label class="field">معرّف الحساب الإعلاني<input id="ads-account" dir="ltr" value="${esc(settings?.adAccountId || '')}" placeholder="act_1234567890"></label>
      <label class="field">Access Token<input id="ads-token" type="password" dir="ltr" autocomplete="new-password" value="" placeholder="${settings?.hasAccessToken ? 'محفوظ — اتركه فارغًا للإبقاء' : 'System User Token بصلاحية ads_read'}"></label>
      <label class="field">إصدار Graph API<select id="ads-version">${['v20.0', 'v21.0', 'v22.0', 'v23.0'].map((v) => `<option value="${v}" ${(settings?.graphVersion || 'v20.0') === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
    </div>
    <button class="btn" id="ads-save" style="margin-top:10px">حفظ الإعداد</button>
  </div>

  <div class="card" style="margin-top:14px"><div class="toolbar"><h3>ملخص الأداء</h3>
    <input type="date" id="ads-since" value="${esc(since)}"> <input type="date" id="ads-until" value="${esc(until)}">
    <button class="btn" id="ads-refresh">تحديث</button></div>
    <div class="stats-grid" style="margin-top:12px">
      ${[['الإنفاق', money(totals.spend || 0)], ['الظهور', money(totals.impressions || 0)], ['النقرات', money(totals.clicks || 0)], ['الشراء', money(totals.purchases || 0)]].map(([label, value]) => `<div class="card stat"><div><div class="num">${value}</div><div class="lbl">${label}</div></div></div>`).join('')}
    </div>
    <div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>الحملة</th><th>الإنفاق</th><th>الظهور</th><th>النقرات</th><th>CTR</th><th>CPC</th><th>الشراء</th></tr></thead><tbody>
    ${(insights?.items || []).map((row) => `<tr><td>${esc(row.campaignName || row.campaignId || '—')}</td><td>${money(row.spend)}</td><td>${money(row.impressions)}</td><td>${money(row.clicks)}</td><td>${row.ctr.toFixed(2)}%</td><td>${money(row.cpc)}</td><td>${money(row.purchases)}</td></tr>`).join('') || '<tr><td colspan="7" class="empty">لا بيانات أداء للفترة المحددة</td></tr>'}
    </tbody></table></div>
  </div>

  <div class="card" style="margin-top:14px"><h3>الحملات</h3>
    <div class="table-wrap"><table><thead><tr><th>الاسم</th><th>الحالة</th><th>الهدف</th><th>الميزانية اليومية</th><th>الإنشاء</th></tr></thead><tbody>
    ${campaigns.map((row) => `<tr><td>${esc(row.name)}</td><td><span class="badge ${row.status === 'ACTIVE' ? 'active' : 'inactive'}">${esc(row.status)}</span></td><td dir="ltr">${esc(row.objective || '—')}</td><td>${row.dailyBudget === null ? '—' : money(row.dailyBudget)}</td><td>${fmt(row.createdAt)}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">لا حملات مقروءة</td></tr>'}
    </tbody></table></div></div>`;

  $('#ads-save').onclick = async () => {
    const btn = $('#ads-save');
    btn.disabled = true;
    try {
      await api('/api/meta/ads/settings', {
        method: 'POST',
        body: {
          enabled: $('#ads-enabled').checked,
          adAccountId: $('#ads-account').value.trim(),
          accessToken: $('#ads-token').value.trim(),
          graphVersion: $('#ads-version').value
        }
      });
      toast('تم حفظ إعداد إعلانات ميتا', 'ok');
      renderMetaAds();
    } catch (error) { toast(error.message, 'error'); btn.disabled = false; }
  };
  $('#ads-refresh').onclick = () => {
    S.adsSince = $('#ads-since').value;
    S.adsUntil = $('#ads-until').value;
    renderMetaAds();
  };
}

async function renderMetaLeads() {
  S.leadsStatus = S.leadsStatus || '';
  let data = null;
  let failure = null;
  try {
    data = await api(`/api/meta/leads?limit=100${S.leadsStatus ? `&status=${encodeURIComponent(S.leadsStatus)}` : ''}`);
  } catch (error) { failure = error.message; }

  const items = data?.items || [];
  const counts = data?.counts || [];
  $('#content').innerHTML = `<div class="card"><div class="toolbar"><h3>عملاء ميتا المحتملون (Lead Ads)</h3>
    <select id="leads-status">${[['', 'كل الحالات'], ['ready', 'جاهز'], ['pending', 'بانتظار التفاصيل'], ['new', 'جديد']].map(([value, label]) => `<option value="${value}" ${S.leadsStatus === value ? 'selected' : ''}>${label}</option>`).join('')}</select>
    <button class="btn" id="leads-refresh">تحديث</button></div>
    <div class="note">يستقبل السيرفر إشعارات <b>leadgen</b> على <span dir="ltr">https://alalamia.shop/leadads-webhook.php</span> بعد التحقق من توقيع <span dir="ltr">X-Hub-Signature-256</span>، ثم يقرأ التطبيق السجل من قاعدة المنصة (قراءة فقط).</div>
    ${failure ? `<div class="note">⚠ ${esc(failure)}</div>` : ''}
    ${data && !data.tableReady ? '<div class="note">الجدول لم يُنشأ بعد: سيُنشأ تلقائيًا عند وصول أول عميل من ميتا.</div>' : ''}
    <div class="stats-grid" style="margin-top:12px">
      <div class="card stat"><div><div class="num">${data?.total ?? 0}</div><div class="lbl">المعروض</div></div></div>
      ${counts.map((row) => `<div class="card stat"><div><div class="num">${Number(row.n || 0)}</div><div class="lbl">${esc(row.status)}</div></div></div>`).join('')}
    </div>
    <div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>الاسم</th><th>الهاتف</th><th>البريد</th><th>النموذج</th><th>الحالة</th><th>ملاحظة</th><th>الوقت</th><th></th></tr></thead><tbody>
    ${items.map((lead) => `<tr><td>${esc(lead.fullName || '—')}</td><td dir="ltr">${esc(lead.phone || '—')}</td><td dir="ltr">${esc(lead.email || '—')}</td><td dir="ltr">${esc(lead.formId || '—')}</td><td><span class="badge ${['ready', 'contacted', 'converted'].includes(lead.status) ? 'active' : 'inactive'}">${esc(lead.status)}</span></td><td>${esc(lead.error || '—')}</td><td>${fmt(lead.createdAt)}</td>
      <td class="actions"><button class="btn sm" data-lead-mark="${lead.id}" data-lead-status="contacted">تواصلت</button><button class="btn sm" data-lead-mark="${lead.id}" data-lead-status="converted">تم التحويل</button><button class="btn sm" data-lead-mark="${lead.id}" data-lead-status="ignored">تجاهل</button></td></tr>`).join('') || '<tr><td colspan="8" class="empty">لا عملاء بعد</td></tr>'}
    </tbody></table></div>
    <div class="note" style="margin-top:12px">للتشغيل: املأ <span dir="ltr">~/domains/alalamia.shop/alalamia-leadads-config.php</span> (verify_token، app_secret، page_access_token بصلاحية leads_retrieval)، ثم اضبط في ميتا Webhooks على نفس الرابط مع حدث <b>leadgen</b> للصفحة.</div>
  </div>`;

  $('#leads-status').onchange = (event) => { S.leadsStatus = event.target.value; renderMetaLeads(); };
  $('#leads-refresh').onclick = renderMetaLeads;
  $$('[data-lead-mark]').forEach((button) => {
    button.onclick = async () => {
      button.disabled = true;
      try {
        const result = await api(`/api/meta/leads/${button.dataset.leadMark}/status`, { method: 'POST', body: { status: button.dataset.leadStatus } });
        toast(result.tableReady ? `تم تحديث الحالة إلى ${button.dataset.leadStatus}` : 'الجدول لم يُنشأ بعد؛ لا سجل لتحديثه', result.tableReady ? 'ok' : 'error');
        renderMetaLeads();
      } catch (error) { toast(error.message, 'error'); button.disabled = false; }
    };
  });
}

const RENDERERS = {
  dashboard: renderDashboard,
  conversations: renderConversations,
  customers: renderCustomers,
  orders: renderStoreOrders,
  catalog: renderStoreCatalog,
  'store-analytics': renderStoreAnalytics,
  employees: renderEmployees,
  roles: renderRoles,
  'android-devices': renderAndroidDevices,
  'android-data': renderAndroidData,
  channels: renderChannels,
  whatsapp: renderWhatsapp,
  'ai-replies': renderAiReplies,
  'order-drafts': renderOrderDrafts,
  'bot-insights': renderBotInsights,
  campaigns: renderCampaigns,
  marketing: renderMarketing,
  'marketing-platform': renderMarketingPlatform,
  'meta-capi': renderMetaCapi,
  'meta-ads': renderMetaAds,
  'meta-leads': renderMetaLeads,
  'command-center': renderCommandCenter,
  ai: renderAI,
  mcp: renderMcp,
  knowledge: renderKnowledge,
  connection: renderConnection,
  logs: renderLogs,
  reports: renderReports,
  backup: renderBackup,
  services: renderServices,
  settings: renderSettings
};

window.navigate = navigate;
window.checkBridge = checkBridge;
window.openWhatsappWebManually = openWhatsappWebManually;
boot();

window.addEventListener('resize', () => { if (S.view === 'command-center') fitChatHeight(); });
