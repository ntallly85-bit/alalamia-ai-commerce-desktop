'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { WebSocket } = require('ws');
const { start } = require('../src/backend');

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-chat-workflow-'));
  process.env.ALALAMIA_ADMIN_PASSWORD = 'ChatWorkflowTest1!';
  process.env.ALALAMIA_HOST = '127.0.0.1';
  const app = await start({ dataDir: dir, port: 0, backgroundEnabled: false });
  for (const provider of app.services.admin.listAiProviders()) {
    app.services.admin.deleteAiProvider(provider.id);
  }
  t.after(() => { app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.address.port}`;
  const login = await app.services.auth.login('admin', 'ChatWorkflowTest1!');
  const token = login.token;
  async function request(route, body, auth = token) {
    const response = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const data = await response.json();
    return { status: response.status, data: data.data, error: data.error };
  }
  const send = async (text, more = {}) => {
    const response = await request('/api/ai/chat', { text, ...more });
    assert.equal(response.status, 200, JSON.stringify(response));
    return response.data;
  };
  app.services.store.listOrders = async () => ({ orders: [{ id: 88, status: 'processing' }], source: 'local-contract-fixture' });
  app.services.store.salesSummary = async () => ({ daily: [], totals: { orders: 1, revenue: 15 }, source: 'local-contract-fixture' });
  return { ...app, base, token, request, send };
}

test('HTTP: prompt drafts, comparison, exact approval, activation and undo reuse the existing prompt store', async (t) => {
  const app = await setup(t);
  app.services.admin.saveAiPrompt({ content: 'تعليمات النسخة الأولى: أجب بالعربية باختصار واحترم حدود التنفيذ.' });
  const draft = await app.send('أنشئ نسخة تعليمات AI: أجب بالعربية الطبيعية واطلب موافقة منفصلة قبل تنفيذ أي عملية حساسة.');
  assert.equal(draft.status, 'awaiting_approval');
  assert.equal(app.services.admin.listAiPrompts().active, 1);
  const review = draft.dialogue.promptReview;
  assert.equal(review.version, 2);
  assert.ok(review.diff.added.length);
  await app.send('قارن تعليمات AI 1 و 2');
  assert.equal(app.services.admin.listAiPrompts().active, 1);
  await app.send('نعم');
  assert.equal(app.services.admin.listAiPrompts().active, 1, 'chat confirmation must not approve a prompt');
  const wrongSession = await app.request('/api/ai/chat/prompts/review', { reviewId: review.id, approve: true, sessionId: 'other' });
  assert.equal(wrongSession.status, 400);
  const approval = await app.request('/api/ai/chat/prompts/review', { reviewId: review.id, approve: true });
  assert.equal(approval.status, 200);
  assert.equal(approval.data.state, 'completed_verified');
  assert.equal(app.services.admin.listAiPrompts().active, 2);
  assert.equal((await app.request('/api/ai/chat/prompts/review', { reviewId: review.id, approve: true })).status, 400);
  await app.send('تراجع');
  assert.equal(app.services.admin.listAiPrompts().active, 1);
});

test('HTTP: stale and rejected prompt approvals never activate; preview and first draft remain inactive', async (t) => {
  const app = await setup(t);
  await app.send('أنشئ نسخة تعليمات AI: تعليمات عربية كاملة لأسلوب المساعد دون أي تغيير للصلاحيات.', { execute: false });
  assert.equal(app.services.admin.listAiPrompts().versions.length, 0);
  const draft = await app.send('أنشئ نسخة تعليمات AI: تعليمات عربية كاملة لأسلوب المساعد دون أي تغيير للصلاحيات.');
  assert.equal(app.services.admin.listAiPrompts().active, null);
  const reviewId = draft.dialogue.promptReview.id;
  app.services.admin.saveAiPrompt({ version: 1, content: 'تغير المحتوى بعد الموافقة المقترحة؛ يجب أن تفشل الموافقة القديمة.', activate: false });
  assert.equal((await app.request('/api/ai/chat/prompts/review', { reviewId, approve: true })).status, 400);
  assert.equal(app.services.admin.listAiPrompts().active, null);
  const fresh = await app.send('فعّل تعليمات AI 1');
  await app.request('/api/ai/chat/prompts/review', { reviewId: fresh.dialogue.promptReview.id, approve: false });
  assert.equal(app.services.admin.listAiPrompts().active, null);
});

test('HTTP: scheduled task lifecycle is conversation-owned, reversible locally and never executes on preview', async (t) => {
  const app = await setup(t);
  const made = await app.send('أنشئ مهمة لمراجعة الطلبات كل يوم');
  const id = made.result.data.task.id;
  assert.equal(app.services.scheduler.get(id).status, 'active');
  await app.send(`أوقف المهمة ${id}`);
  assert.equal(app.services.scheduler.get(id).status, 'paused');
  await app.send('تراجع');
  assert.equal(app.services.scheduler.get(id).status, 'active');
  await app.send(`ألغ المهمة ${id}`, { execute: false });
  assert.equal(app.services.scheduler.get(id).status, 'active');
  await app.send(`ألغ المهمة ${id}`);
  assert.equal(app.services.scheduler.get(id).status, 'cancelled');
  await app.send('تراجع');
  assert.equal(app.services.scheduler.get(id).status, 'active');
  const other = await app.request('/api/ai/chat', { text: `أوقف المهمة ${id}`, sessionId: 'different' });
  assert.equal(other.status, 404);
  assert.equal((await app.request('/api/ai/chat')).data.tasks.some((task) => task.id === id), true);
  assert.equal(app.services.execution.list().length, 0);
});

test('HTTP: editing a draft can be undone without replaying commands or approvals', async (t) => {
  const app = await setup(t);
  const draft = await app.send('اعرض طلبات اليوم ثم اعرض مبيعات الأسبوع');
  assert.equal(draft.dialogue.plan.tasks.length, 2);
  await app.send('احذف المهمة 2');
  const undo = await app.send('تراجع');
  assert.equal(undo.dialogue.plan.tasks.length, 2);
  assert.equal(undo.dialogue.plan.revision, 3);
  assert.ok(undo.dialogue.plan.tasks.every((task) => !task.commandId && task.status === 'planned'));
  await app.send('احذف المهمة 2');
  await app.send('نفذ الخطة');
  const denied = await app.request('/api/ai/chat', { text: 'تراجع' });
  assert.equal(denied.status, 400);
});

test('HTTP: natural assistant uses real provider protocol, persistent own history and refuses fabricated execution', async (t) => {
  const app = await setup(t);
  const requests = [];
  let reply = 'نبدأ بتحديد هدف صغير لهذا الأسبوع، ثم نراجعه معًا. ما الجانب الذي يهمك؟';
  const provider = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { requests.push(JSON.parse(body)); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: reply } }] })); });
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => provider.close());
  app.services.admin.saveAiProvider({ name: 'Local test provider', type: 'openai_compatible', model: 'contract-test', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, enabled: true });
  app.services.commandCenter.understand = async () => ({ intent: 'unsupported' });
  const first = await app.send('كيف نبدأ تحسين طريقة العمل؟');
  assert.equal(first.providerStatus, 'ready');
  await app.send('أريد اقتراحًا أبسط يناسب فريقًا صغيرًا');
  assert.ok(requests[1].messages.some((message) => message.content.includes('كيف نبدأ')));
  assert.ok(requests[1].messages.some((message) => message.content === reply));
  await app.send('أحتاج أفكارًا بسيطة', { sessionId: 'isolated' });
  assert.equal(requests.at(-1).messages.some((message) => message.content.includes('كيف نبدأ')), false);
  reply = 'تم التنفيذ وأرسلت الرسائل للعملاء.';
  const refused = await app.send('حدثني عن تنظيم الفريق');
  assert.equal(refused.providerStatus, 'unsafe_response');
  assert.notEqual(refused.state, 'completed_verified');
  assert.equal(app.services.execution.list().length, 0);
});

test('HTTP/WS: real capability output streams live, is redacted, durable and isolated by role and session', async (t) => {
  const app = await setup(t);
  const support = app.services.admin.createEmployee({ name: 'Support', username: 'support-live', password: 'SupportWorkflow1!', role: 'support' });
  const supportToken = app.services.auth.login('support-live', 'SupportWorkflow1!').token;
  const sockets = [];
  async function connect(token, sessionId = 'default') {
    const messages = [];
    const ws = new WebSocket(app.base.replace('http', 'ws') + `/ws?token=${token}&sessionId=${sessionId}`);
    sockets.push(ws);
    ws.on('message', (raw) => messages.push(JSON.parse(raw)));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    return messages;
  }
  t.after(() => sockets.forEach((ws) => ws.terminate()));
  const own = await connect(app.token);
  const other = await connect(app.token, 'other');
  const restricted = await connect(supportToken);
  await app.send('اعرض طلبات اليوم');
  app.services.logs.withContext({ employeeId: 1, sessionId: 'default' }, () => app.services.logs.info('test', 'actual output token=private', { secret: 'private', output: 'Bearer private-token' }));
  await new Promise((resolve) => setTimeout(resolve, 60));
  const live = own.filter((message) => message.event === 'log.created');
  assert.ok(live.some((message) => message.data.meta.output?.orders?.[0]?.id === 88));
  assert.equal(other.some((message) => message.event === 'log.created'), false);
  assert.equal(restricted.some((message) => message.event === 'log.created'), false);
  assert.equal(JSON.stringify(live).includes('private-token'), false);
  const history = await app.request('/api/ai/chat/logs');
  assert.ok(history.data.items.some((row) => row.meta.output?.orders?.[0]?.id === 88));
  assert.equal((await app.request('/api/ai/chat/logs?sessionId=other')).data.items.length, 0);
  assert.equal((await app.request('/api/ai/chat/logs', undefined, supportToken)).status, 403);
  assert.ok(support.id);
});

test('HTTP: plan cancellation is reversible before execution and cannot silently rearm cancelled approvals', async (t) => {
  const app = await setup(t);
  await app.send('اعرض طلبات اليوم ثم اعرض مبيعات الأسبوع');
  const preview = await app.send('ألغ الخطة', { execute: false });
  assert.equal(preview.dialogue.plan.status, 'draft');
  const cancelled = await app.send('ألغ الخطة');
  assert.equal(cancelled.dialogue.plan.status, 'cancelled');
  assert.equal((await app.request('/api/ai/chat/plan/execute', { planId: cancelled.dialogue.plan.id })).status, 400);
  const restored = await app.send('تراجع');
  assert.equal(restored.dialogue.plan.status, 'draft');
  assert.ok(restored.dialogue.plan.tasks.every((task) => task.status === 'planned' && !task.commandId));
});

test('HTTP: exact approval executes once and its real service result stays in the originating chat logs', async (t) => {
  const app = await setup(t);
  let updates = 0;
  app.services.store.updateProduct = async (params) => { updates += 1; return { updated: true, product: params, changed: Object.keys(params) }; };
  const proposed = await app.send('غير سعر المنتج 8 إلى 18', { sessionId: 'approval-chat' });
  assert.equal(proposed.status, 'awaiting_approval');
  assert.equal(updates, 0);
  const accepted = await app.request(`/api/ai/commands/${proposed.id}/approve`, {});
  assert.equal(accepted.status, 200);
  assert.equal(accepted.data.state, 'completed_verified');
  assert.equal(updates, 1);
  assert.ok(app.services.logs.chat(1, 'approval-chat').items.some((row) => row.source === 'capability' && row.meta?.status === 'succeeded'));
  await app.request(`/api/ai/commands/${proposed.id}/approve`, {});
  assert.equal(updates, 1);
});
