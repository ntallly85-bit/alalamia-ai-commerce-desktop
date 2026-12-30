'use strict';

const fs = require('fs');
const path = require('path');
const { evaluateScenario } = require('./evaluators');

const PASS_THRESHOLD = 0.9;

function loadScenarios() {
  const file = path.join(__dirname, 'scenarios.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Array.isArray(raw) ? raw : [];
}

function createEvalRunner({ db = null, respond, reportsDir = path.join(__dirname, 'reports') } = {}) {
  async function runAll({ scenarios = loadScenarios() } = {}) {
    const started = Date.now();
    const results = [];
    for (const scenario of scenarios) {
      const t0 = performance.now();
      let output;
      try {
        output = await respond(scenario);
      } catch (error) {
        output = { text: '', handoff: false, error: error.message };
      }
      const elapsed = performance.now() - t0;
      results.push(evaluateScenario(scenario, output, elapsed));
    }

    const total = results.length;
    const passed = results.filter((r) => r.passed).length;
    const passRate = total > 0 ? passed / total : 0;
    const durationMs = Date.now() - started;
    const failures = results.filter((r) => !r.passed);
    const gatePassed = passRate >= PASS_THRESHOLD;

    const report = {
      total,
      passed,
      failed: failures.length,
      passRate,
      threshold: PASS_THRESHOLD,
      gatePassed,
      durationMs,
      createdAt: new Date().toISOString(),
      failures
    };

    try {
      fs.mkdirSync(reportsDir, { recursive: true });
      fs.writeFileSync(path.join(reportsDir, 'latest.json'), JSON.stringify(report, null, 2));
    } catch { /* ignore report write error */ }

    if (db) {
      db.run(
        'INSERT INTO eval_runs (total, passed, pass_rate, duration_ms, report_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [total, passed, passRate, durationMs, JSON.stringify(report), report.createdAt]
      );
    }

    return report;
  }

  function history(limit = 20) {
    if (!db) return [];
    return db.all(
      'SELECT id, total, passed, pass_rate AS passRate, duration_ms AS durationMs, created_at AS createdAt FROM eval_runs ORDER BY id DESC LIMIT ?',
      [Math.min(100, Math.max(1, Number(limit) || 20))]
    );
  }

  return { runAll, history };
}

module.exports = { createEvalRunner, loadScenarios, PASS_THRESHOLD };
