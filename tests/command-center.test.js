'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const { createLogService } = require('../src/backend/services/logs');
const { createCommandCenter } = require('../src/backend/services/command-center');
const { createAutomationCenter } = require('../src/backend/services/automation-center');

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-command-center-'));
  const db = await new Database(dir).init();
  const logs = createLogService({ db });
  return { db, logs };
}

test('command center uses local model JSON understanding and executes a safe report', async () => {
  const { db, logs } = await setup();
  const admin = {
    reportSummary: (days) => ({ days, daily: [] }),
    listAiProviders: () => [{ type: 'ollama', model: 'qwen2.5:0.5b', enabled: true, priority: 1 }]
  };
  const providerFactory = () => ({
    name: 'Ollama',
    chat: async () => ({ content: '{"intent":"weekly_report","confidence":0.94,"needs_clarification":false}' })
  });
  const center = createCommandCenter({
    db, logs, admin, providerFactory,
    messaging: { stats: () => ({}) },
    store: { listOffers: async () => ({ items: [] }) }
  });
  const result = await center.submit({ text: 'أعطني ملخص أداء المتجر في الأيام الماضية', employeeId: 1 });
  assert.equal(result.intent, 'weekly_report');
  assert.equal(result.status, 'completed');
  assert.equal(result.agent.key, 'analytics');
  db.close();
});

test('command center falls back to deterministic understanding when no model is configured', async () => {
  const { db, logs } = await setup();
  const center = createCommandCenter({
    db, logs, admin: { reportSummary: () => ({ daily: [] }) },
    messaging: { stats: () => ({}) },
    store: { listOffers: async () => ({ items: [] }) }
  });
  const result = await center.submit({ text: 'حلل مبيعات اليوم', execute: false, employeeId: 1 });
  assert.equal(result.intent, 'sales_analysis');
  assert.equal(result.status, 'planned');
  db.close();
});

test('command center returns clarification instead of executing an ambiguous model request', async () => {
  const { db, logs } = await setup();
  const center = createCommandCenter({
    db, logs,
    admin: { listAiProviders: () => [{ type: 'ollama', model: 'qwen2.5:0.5b', enabled: true, priority: 1 }] },
    providerFactory: () => ({ name: 'Ollama', chat: async () => ({ content: '{"intent":"unsupported","confidence":0.9,"needs_clarification":true,"clarification_question":"ما الفترة الزمنية المطلوبة؟"}' }) }),
    messaging: { stats: () => ({}) },
    store: { listOffers: async () => ({ items: [] }) }
  });
  const result = await center.submit({ text: 'حلل الأداء', employeeId: 1 });
  assert.equal(result.status, 'needs_clarification');
  assert.match(result.result.message, /الفترة الزمنية/);
  db.close();
});

test('automation center stores safe read-only automations and rejects sensitive commands', async () => {
  const { db, logs } = await setup();
  const center = createCommandCenter({ db, logs, admin: { reportSummary: () => ({ daily: [] }) }, messaging: { stats: () => ({}) }, store: { listOffers: async () => ({ items: [] }) } });
  const automation = createAutomationCenter({ db, logs, commandCenter: center });
  const saved = automation.save({ name: 'تقرير يومي', commandText: 'حلل مبيعات اليوم', intervalMinutes: 10, enabled: true }, 1);
  assert.equal(saved.enabled, true);
  assert.equal(automation.list().length, 1);
  assert.throws(() => automation.save({ name: 'حملة', commandText: 'أرسل حملة للعملاء' }, 1), /الأتمتة التلقائية مسموحة للاستعلامات الآمنة/);
  db.close();
});

test('command center normalizes Arabic commands and reuses a duplicate plan', async () => {
  const { db, logs } = await setup();
  const center = createCommandCenter({ db, logs, admin: { reportSummary: (days) => ({ days, daily: [] }) }, messaging: { stats: () => ({}) }, store: { listOffers: async () => ({ items: [] }) } });
  const first = await center.submit({ text: 'أعطني ملخص أداء المتجر في الأيام الماضية', employeeId: 1 });
  const second = await center.submit({ text: 'اعطني ملخص اداء المتجر في الايام الماضية', employeeId: 1 });
  assert.equal(first.intent, 'weekly_report');
  assert.equal(first.status, 'completed');
  assert.equal(second.id, first.id);
  assert.equal(db.all('SELECT id FROM ai_commands WHERE employee_id = 1').length, 1);
  db.close();
});

test('command center records real service failures instead of reporting success', async () => {
  const { db, logs } = await setup();
  const center = createCommandCenter({ db, logs, admin: { reportSummary: () => { throw new Error('قاعدة البيانات غير متاحة'); } }, messaging: { stats: () => ({}) }, store: { listOffers: async () => ({ items: [] }) } });
  const result = await center.submit({ text: 'حلل مبيعات اليوم', employeeId: 2 });
  assert.equal(result.status, 'failed');
  assert.match(result.result.message, /قاعدة البيانات غير متاحة/);
  db.close();
});
