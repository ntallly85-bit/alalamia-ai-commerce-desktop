'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { start } = require('../../src/backend');

let app;
let browser;
let page;
let base;
const forbidden = { store: 0, channel: 0 };
const errors = [];

test.before(async () => {
  process.env.ALALAMIA_HOST = '127.0.0.1';
  process.env.ALALAMIA_ADMIN_PASSWORD = 'DialogueE2ETest1!';
  app = await start({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-dialogue-e2e-')), port: 0, backgroundEnabled: false });
  base = `http://127.0.0.1:${app.address.port}`;
  const product = { id: 41, name: 'هاتف سامسونج', unit_price_formatted: 'YER3,500.00', unit_price: 3500, current_stock: 8, colors: [], choice_options: [] };
  app.services.store.searchProducts = async () => ({ products: [product], total: 1, source: 'e2e-fixture' });
  app.services.store.getProduct = async (id) => ({ product: { ...product, id: Number(id) }, source: 'e2e-fixture' });
  app.services.store.listOrders = async () => ({ orders: [{ id: 10, status: 'processing', amount: 3500 }], source: 'e2e-fixture' });
  app.services.store.salesSummary = async () => ({ daily: [{ date: '2026-12-16', orders: 1, revenue: 3500 }], totals: { orders: 1, revenue: 3500 }, source: 'e2e-fixture' });
  for (const name of ['addToCart', 'checkoutLink', 'updateCartQuantity', 'removeCartItem', 'updateProduct', 'updateOrderStatus']) {
    app.services.store[name] = async () => { forbidden.store += 1; throw new Error('External store writes forbidden'); };
  }
  app.services.channels.sendText = async () => { forbidden.channel += 1; throw new Error('External channel sends forbidden'); };
  app.services.admin.createEmployee({ name: 'موظف تجربة', username: 'e2e-support', password: 'DialogueSupport1!', role: 'support' });
  browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
  page = await browser.newPage({ locale: 'ar', viewport: { width: 1440, height: 1000 } });
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (['127.0.0.1', 'localhost'].includes(url.hostname)) return route.continue();
    return route.abort();
  });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('dialog', (dialog) => dialog.accept());
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.locator('#login-username').fill('admin');
  await page.locator('#login-password').fill('DialogueE2ETest1!');
  await page.locator('#login-form button[type=submit]').click();
  await page.locator('#app').waitFor({ state: 'visible' });
});
test.after(async () => { await browser?.close(); app?.stop(); });

async function sendAdmin(text) {
  await page.locator('#command-text').fill(text);
  const response = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/ai/chat' && res.request().method() === 'POST');
  await page.locator('#run-command').click();
  const result = await response;
  assert.equal(result.status(), 200);
  await page.waitForFunction(() => !S.adminBusy && S.adminDraft === '');
  await page.locator('#command-text').waitFor({ state: 'visible' });
  return (await result.json()).data;
}
async function sendCustomer(text) {
  await page.locator('#customer-chat-text').fill(text);
  const response = page.waitForResponse((res) => /\/api\/customer-chat\/sessions\/\d+\/messages$/.test(new URL(res.url()).pathname) && res.request().method() === 'POST');
  await page.locator('#customer-chat-form button[type=submit]').click();
  const result = await response;
  assert.equal(result.status(), 200);
  await page.waitForFunction(() => !S.simulatorBusy);
  await page.locator('#customer-chat-text').waitFor({ state: 'visible' });
  const data = (await result.json()).data;
  await page.waitForFunction((messageCount) => document.querySelectorAll('#customer-chat-body .msg').length >= messageCount, data.messages.length);
  return data;
}

test('browser: admin conversational history, editable dependent plan and verified execution', async () => {
  await page.locator('[data-view="command-center"]').click();
  await page.locator('#command-text').waitFor();
  assert.equal(await page.locator('#run-command').textContent(), 'إرسال');
  const result = await sendAdmin('اعرض طلبات اليوم ثم اعرض مبيعات الأسبوع');
  assert.equal(result.dialogue.plan.tasks.length, 2);
  await page.locator('#draft-plan').waitFor();
  assert.equal(await page.locator('[data-plan-remove]').count(), 2);
  assert.match(await page.locator('#draft-plan').textContent(), /الاعتماديات/);
  const removed = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/ai/chat/plan' && res.request().method() === 'PATCH');
  await page.locator('[data-plan-remove]').last().click();
  assert.equal((await removed).status(), 200);
  await page.waitForFunction(() => !S.adminBusy && S.adminDialogue.plan.tasks.length === 1);
  const executed = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/ai/chat/plan/execute');
  await page.locator('#execute-chat-plan').click();
  const run = (await (await executed).json()).data;
  assert.equal(run.dialogue.plan.tasks[0].status, 'completed_verified');
  await page.waitForFunction(() => !S.adminBusy);
  assert.match(await page.locator('#admin-chat-body').textContent(), /طلبات اليوم/);
  assert.equal(forbidden.store, 0);
});

test('browser: customer journey creates only a local test order with private opt-in diagnostics', async () => {
  await page.locator('[data-view="conversations"]').click();
  await page.locator('#customer-chat-text').waitFor();
  assert.equal(await page.locator('#customer-diagnostics-toggle').isChecked(), false);
  await sendCustomer('أبغى هاتف سامسونج');
  await sendCustomer('الكمية 2');
  await sendCustomer('اضفه للسلة');
  await sendCustomer('اتمام الشراء');
  await sendCustomer('اسمي محروس');
  await sendCustomer('عنواني صنعاء شارع الاختبار');
  const order = await sendCustomer('نعم');
  assert.match(order.messages.at(-1).content, /الطلب التجريبي SIM-/);
  assert.equal(JSON.stringify(order.messages).includes('diagnostics'), false);
  await page.locator('#customer-diagnostics-toggle').check();
  await page.locator('#customer-diagnostics-items').filter({ hasText: 'simulator_create_order' }).waitFor();
  assert.match(await page.locator('#customer-diagnostics-items').textContent(), /النية/);
  assert.equal(forbidden.store, 0);
  assert.equal(forbidden.channel, 0);
  assert.deepEqual(errors, []);
});

test('browser: support user has simulator but no administrative chat or diagnostics controls', async () => {
  const context = await browser.newContext();
  const support = await context.newPage();
  await support.goto(base, { waitUntil: 'domcontentloaded' });
  await support.locator('#login-username').fill('e2e-support');
  await support.locator('#login-password').fill('DialogueSupport1!');
  await support.locator('#login-form button[type=submit]').click();
  await support.locator('#app').waitFor({ state: 'visible' });
  assert.equal(await support.locator('[data-view="command-center"]').isVisible(), false);
  await support.locator('[data-view="conversations"]').click();
  await support.locator('#customer-chat-text').waitFor();
  assert.equal(await support.locator('#customer-diagnostics-toggle').count(), 0);
  assert.equal(await support.locator('#customer-diagnostics').count(), 0);
  await context.close();
});
