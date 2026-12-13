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

  const diagnostics = await page.evaluate(async () => {
    const response = await fetch('/api/diagnostics', { headers: { Authorization: `Bearer ${localStorage.getItem('alalamia_token')}` } });
    return { status: response.status, body: await response.json() };
  });
  assert.equal(diagnostics.status, 200);
  assert.equal(diagnostics.body.data.status, 'ok');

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
  await page.locator('[data-view="ai"]').click();
  await page.locator('#new-prompt').waitFor();
  assert.match(await page.locator('#view-title').textContent(), /الذكاء الاصطناعي/);
});
