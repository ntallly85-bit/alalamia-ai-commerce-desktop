'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { start } = require('../../src/backend');

test('browser: marketing real-data tabs render without invented content or page errors', async (t) => {
  process.env.ALALAMIA_ADMIN_PASSWORD = 'BrowserWorkflow1!';
  process.env.ALALAMIA_HOST = '127.0.0.1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-marketing-ui-'));
  const app = await start({ dataDir: dir, port: 0, backgroundEnabled: false });
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
  t.after(async () => { await browser.close(); app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const page = await browser.newPage({ locale: 'ar', viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${app.address.port}`);
  await page.locator('#login-username').fill('admin');
  await page.locator('#login-password').fill('BrowserWorkflow1!');
  await page.locator('#login-form button[type=submit]').click();
  await page.locator('#app').waitFor({ state: 'visible' });
  await page.locator('[data-view="marketing"]').click();

  const tabs = [
    ['audience', '#mkt-audience-preview'],
    ['reminders', '#mkt-reminder-save'],
    ['events', '#mkt-source-save'],
    ['calendar', '#content h3'],
    ['templates', '#mkt-template-save'],
    ['ops', '#mkt-ops-notify-channel'],
    ['tasks', '#mkt-tasks']
  ];
  for (const [tab, selector] of tabs) {
    await page.locator(`[data-mkt-tab="${tab}"]`).click();
    await page.locator(selector).first().waitFor();
  }
  assert.deepEqual(errors, []);
  assert.equal(await page.locator('#content').getByText('لا توجد تواريخ مضمّنة').count(), 0);
});
