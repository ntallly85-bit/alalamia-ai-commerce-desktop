'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { start } = require('../../src/backend');

let app;
let browser;
let page;

// Uses the system Chromium binary; no browser download is required in the sandbox.
test.before(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-e2e-'));
  process.env.ALALAMIA_ADMIN_PASSWORD = 'E2EAdminPass1!';
  app = await start({ dataDir, port: 0 });
  browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
  page = await browser.newPage({ locale: 'ar-EG' });
  await page.goto(`http://127.0.0.1:${app.address.port}/`, { waitUntil: 'domcontentloaded' });
});

test.after(async () => {
  await browser?.close();
  app?.stop();
});

test('dashboard login, protected diagnostics, reports download, knowledge, and AI prompts navigation', async () => {
  await page.locator('#login-username').fill('admin');
  await page.locator('#login-password').fill('E2EAdminPass1!');
  await page.locator('#login-form button[type="submit"]').click();
  await page.locator('#app').waitFor({ state: 'visible' });
  assert.match(await page.locator('#user-name').textContent(), /مدير/);
  await page.locator('#ws-status').filter({ hasText: 'متصل' }).waitFor({ timeout: 5000 });
  for (const client of app.api.wss.clients) client.close();
  await page.locator('#ws-status').filter({ hasText: 'غير متصل' }).waitFor({ timeout: 5000 });
  await page.locator('#ws-status').filter({ hasText: 'متصل' }).waitFor({ timeout: 10000 });

  const diagnostics = await page.evaluate(async () => {
    const response = await fetch('/api/diagnostics', { headers: { Authorization: `Bearer ${localStorage.getItem('alalamia_token')}` } });
    return { status: response.status, body: await response.json() };
  });
  assert.equal(diagnostics.status, 200);
  assert.equal(diagnostics.body.data.status, 'ok');

  const device = await page.evaluate(async () => {
    const registration = await fetch('/api/v1/android/devices/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceUuid: `e2e-${Date.now()}`, deviceName: 'جهاز E2E', appVersion: '0.1.0', osVersion: '14' })
    });
    const registered = await registration.json();
    const listing = await fetch('/api/android/devices', { headers: { Authorization: `Bearer ${localStorage.getItem('alalamia_token')}` } });
    return { registrationStatus: registration.status, registered, listingStatus: listing.status, listing: await listing.json() };
  });
  assert.equal(device.registrationStatus, 200);
  assert.equal(device.registered.data.device.approvalStatus, 'pending');
  assert.equal(device.listingStatus, 200);
  assert.ok(device.listing.data.items.some((item) => item.id === device.registered.data.device.id));
  await page.locator('[data-view="android-devices"]').click();
  await page.locator('#refresh-android-devices').waitFor();
  assert.equal(await page.locator('#view-title').textContent(), 'أجهزة Android');
  assert.match(await page.locator('tbody').textContent(), new RegExp(`الجهاز #${device.registered.data.device.id}`));
  assert.match(await page.locator('tbody').textContent(), /جهاز E2E/);

  await page.locator('[data-view="reports"]').click();
  await page.locator('#report-days').waitFor();
  const downloadPromise = page.waitForEvent('download');
  await page.locator('#download-report').click();
  const download = await downloadPromise;
  assert.match(download.suggestedFilename(), /alalamia-report-7d\.csv/);

  await page.locator('[data-view="knowledge"]').click();
  await page.locator('#view-title').waitFor();
  assert.equal(await page.locator('#view-title').textContent(), 'معرفة المتجر');

  const prompts = await page.evaluate(async () => {
    const response = await fetch('/api/ai/prompts', { headers: { Authorization: `Bearer ${localStorage.getItem('alalamia_token')}` } });
    return { status: response.status, body: await response.json() };
  });
  assert.equal(prompts.status, 200);
  assert.ok(Array.isArray(prompts.body.data.versions));
  await page.locator('[data-view="command-center"]').click();
  await page.locator('#command-text').fill('حلل مبيعات اليوم');
  await page.locator('#run-command').click();
  await page.locator('#command-result').filter({ hasText: 'مكتمل' }).waitFor({ timeout: 5000 });

  await page.locator('[data-view="conversations"]').click();
  await page.locator('#customer-chat-form').waitFor();
  await page.locator('#customer-chat-text').fill('مرحبًا، هل عندكم منتجات؟');
  await page.locator('#customer-chat-form button[type="submit"]').click();
  await page.locator('.msg.assistant').filter({ hasText: 'مساعد المتجر' }).first().waitFor({ timeout: 10000 });
  await page.locator('[data-chat-mode="inbox"]').click();
  await page.locator('#conv-list').waitFor();

  await page.locator('[data-view="ai"]').click();
  await page.locator('#new-prompt').waitFor();
  assert.match(await page.locator('#view-title').textContent(), /الذكاء الاصطناعي/);
});
