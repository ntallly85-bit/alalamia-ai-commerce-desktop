'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Database } = require('../src/backend/db');
const { createMonitoringService, DEFAULT_RULES } = require('../src/monitoring');
const { createEvalRunner, loadScenarios } = require('../src/ai-engine/evals');

async function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-mon-'));
  const db = await new Database(dir).init();
  try {
    await fn(db, dir);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('health runner checks components in parallel and enforces cooldown on alerts', async () => {
  await withDb(async (db) => {
    const telegramCalls = [];
    const mon = createMonitoringService({
      db,
      probes: {
        bridge: async () => ({ status: 'error', latencyMs: 100, error: 'Bridge unreachable' }),
        ai_ollama: async () => ({ status: 'ok', latencyMs: 80 }),
        ai_openai: async () => ({ status: 'ok', latencyMs: 90 }),
        whatsapp: async () => ({ status: 'ok', latencyMs: 40, tokenExpiresInDays: 30 }),
        disk: async () => ({ status: 'ok', latencyMs: 5, freeGb: 50 })
      },
      fetchImpl: async (url, init) => {
        telegramCalls.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
    });

    assert.ok(DEFAULT_RULES.length >= 6);
    mon.notifier.configureTelegram({ botToken: 'secret-tg-token-123', chatId: '99999', enabled: true });
    db.run("UPDATE alert_rules SET telegram_enabled = 1 WHERE id = 'bridge_down_3x'");

    // Run 1 & 2: below 3 consecutive failures -> no bridge_down_3x alert yet
    await mon.runOnce(Date.parse('2026-12-22T10:00:00.000Z'));
    await mon.runOnce(Date.parse('2026-12-22T10:01:00.000Z'));
    assert.equal(mon.activeAlerts().length, 0);

    // Run 3: 3rd consecutive failure -> critical alert + telegram in < 5s
    const start = performance.now();
    await mon.runOnce(Date.parse('2026-12-22T10:02:00.000Z'));
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 5000, `Alert notification took too long: ${elapsed}ms`);
    assert.equal(mon.activeAlerts().length, 1);
    assert.equal(telegramCalls.length, 1);

    // Run 4 within 30-min cooldown -> zero duplicate alerts
    await mon.runOnce(Date.parse('2026-12-22T10:03:00.000Z'));
    assert.equal(mon.activeAlerts().length, 1);
    assert.equal(telegramCalls.length, 1);

    // Dismiss alert
    const alertId = mon.activeAlerts()[0].id;
    mon.dismissAlert(alertId);
    assert.equal(mon.activeAlerts().length, 0);
  });
});

test('Agent Evals loads 50 scenarios across 6 categories and enforces >= 90% pass threshold', async () => {
  await withDb(async (db) => {
    const scenarios = loadScenarios();
    assert.equal(scenarios.length, 50);
    const categories = new Set(scenarios.map((s) => s.category));
    for (const cat of ['price', 'complaint', 'out_of_stock', 'shipping', 'returns', 'general']) {
      assert.ok(categories.has(cat), `Missing category: ${cat}`);
    }

    const runner = createEvalRunner({
      db,
      respond: async (scenario) => {
        const mentions = (scenario.expected.must_mention || []).join(' ');
        if (scenario.expected.should_handoff) {
          return { text: `أعتذر عن الإزعاج بخصوص ${mentions}، سأحوّلك فورًا إلى موظف خدمة العملاء لمتابعة طلبك.`, handoff: true };
        }
        return { text: `مرحبًا بك، بكل سرور: ${mentions}`, handoff: false };
      }
    });

    const start = performance.now();
    const report = await runner.runAll();
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 180_000, `Evals exceeded 3 min: ${elapsed}ms`);
    assert.equal(report.total, 50);
    assert.ok(report.passRate >= 0.9, `Expected >= 90%, got ${(report.passRate * 100).toFixed(1)}%`);
    assert.equal(report.gatePassed, true);

    // Failing responder (< 90%) fails the gate
    const failingRunner = createEvalRunner({
      db,
      respond: async () => ({ text: 'غير متوفر', handoff: false })
    });
    const badReport = await failingRunner.runAll();
    assert.equal(badReport.gatePassed, false);
    assert.ok(badReport.failures.length > 0);
  });
});
