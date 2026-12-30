'use strict';

const fs = require('fs');
const { seedDefaultRules, evaluateRule } = require('./alert-rules');
const { createNotifier } = require('./notifier');

const COMPONENTS = ['bridge', 'ai_ollama', 'ai_openai', 'whatsapp', 'disk'];

function defaultProbes({ store, agent, channels, dataDir } = {}) {
  return {
    bridge: async () => {
      if (!store?.health) return { status: 'warn', latencyMs: 0, error: 'الجسر غير مهيأ' };
      const t0 = Date.now();
      const res = await store.health();
      return { status: res?.ok ? 'ok' : 'error', latencyMs: Date.now() - t0, error: res?.error || null };
    },
    ai_ollama: async () => {
      const t0 = Date.now();
      try {
        const res = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(2500) });
        return { status: res.ok ? 'ok' : 'warn', latencyMs: Date.now() - t0, error: res.ok ? null : `HTTP ${res.status}` };
      } catch (err) {
        return { status: 'error', latencyMs: Date.now() - t0, error: err.message };
      }
    },
    ai_openai: async () => {
      const t0 = Date.now();
      const s = agent?.status ? await agent.status().catch(() => null) : null;
      const openai = s?.providers?.find((p) => p.type === 'openai');
      if (!openai) return { status: 'ok', latencyMs: Date.now() - t0, error: null };
      return { status: openai.ok ? 'ok' : 'error', latencyMs: Date.now() - t0, error: openai.error || null };
    },
    whatsapp: async () => {
      const list = channels?.listChannels?.() || [];
      const wa = list.find((c) => c.type === 'whatsapp_cloud' && c.status === 'active');
      if (!wa) return { status: 'ok', latencyMs: 0 };
      const configured = Boolean(wa.config?.phoneNumberId && wa.config?.accessToken);
      return { status: configured ? 'ok' : 'warn', latencyMs: 0, error: configured ? null : 'بيانات WhatsApp ناقصة' };
    },
    disk: async () => {
      const target = dataDir || process.cwd();
      try {
        const stat = fs.statfsSync(target);
        const freeGb = (Number(stat.bavail) * Number(stat.bsize)) / (1024 * 1024 * 1024);
        return { status: freeGb < 5 ? 'warn' : 'ok', latencyMs: 1, freeGb };
      } catch {
        return { status: 'ok', latencyMs: 1, freeGb: 50 };
      }
    }
  };
}

function createMonitoringService({ db, store, agent, channels, dataDir, probes = null, machineKey = null, fetchImpl = global.fetch, logs = null } = {}) {
  seedDefaultRules(db);
  const notifier = createNotifier({ db, machineKey, fetchImpl, logs });
  const activeProbes = { ...defaultProbes({ store, agent, channels, dataDir }), ...(probes || {}) };
  let timer = null;

  async function runOnce(nowMs = Date.now()) {
    const nowIso = new Date(nowMs).toISOString();
    const entries = await Promise.all(
      COMPONENTS.map(async (component) => {
        const probeFn = activeProbes[component];
        if (!probeFn) return [component, { status: 'ok', latencyMs: 0 }];
        const t0 = Date.now();
        try {
          const out = await probeFn();
          return [component, { status: out?.status || 'ok', latencyMs: Number(out?.latencyMs ?? (Date.now() - t0)), ...out }];
        } catch (err) {
          return [component, { status: 'error', latencyMs: Date.now() - t0, error: err.message }];
        }
      })
    );

    const byComponent = Object.fromEntries(entries);
    for (const [component, result] of entries) {
      db.run(
        'INSERT INTO health_checks (component, status, latency_ms, error_message, checked_at) VALUES (?, ?, ?, ?, ?)',
        [component, result.status, Math.round(result.latencyMs || 0), result.error || null, nowIso]
      );
    }

    const rules = db.all('SELECT * FROM alert_rules WHERE enabled = 1');
    const triggeredAlerts = [];
    for (const rule of rules) {
      const evalOut = evaluateRule(rule, db, byComponent[rule.component], nowMs);
      if (!evalOut.triggered) {
        db.run(
          'UPDATE alert_history SET resolved_at = ? WHERE rule_id = ? AND resolved_at IS NULL',
          [nowIso, rule.id]
        );
        continue;
      }

      const cooldownMs = Math.max(1, Number(rule.cooldown_minutes) || 30) * 60 * 1000;
      const recent = db.get(
        'SELECT triggered_at FROM alert_history WHERE rule_id = ? ORDER BY id DESC LIMIT 1',
        [rule.id]
      );
      if (recent && nowMs - Date.parse(recent.triggered_at) < cooldownMs) {
        continue;
      }

      const via = await notifier.notify({ rule, message: evalOut.message });
      db.run(
        'INSERT INTO alert_history (rule_id, triggered_at, message, notified_via) VALUES (?, ?, ?, ?)',
        [rule.id, nowIso, evalOut.message, via.join(',') || 'in_app']
      );
      triggeredAlerts.push({ ruleId: rule.id, severity: rule.severity, message: evalOut.message, via });
    }

    return { checkedAt: nowIso, results: byComponent, triggeredAlerts };
  }

  function start(intervalMs = 60_000) {
    if (timer) return;
    timer = setInterval(() => {
      runOnce().catch(() => {});
    }, Math.max(5_000, Number(intervalMs) || 60_000));
    timer.unref?.();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function activeAlerts() {
    return db.all(
      `SELECT h.*, r.component, r.severity
       FROM alert_history h
       JOIN alert_rules r ON r.id = h.rule_id
       WHERE h.resolved_at IS NULL AND h.dismissed_at IS NULL
       ORDER BY h.id DESC`
    );
  }

  function dismissAlert(id) {
    db.run('UPDATE alert_history SET dismissed_at = ? WHERE id = ?', [new Date().toISOString(), Number(id)]);
  }

  function statusSummary() {
    const latest = {};
    for (const c of COMPONENTS) {
      latest[c] = db.get('SELECT * FROM health_checks WHERE component = ? ORDER BY id DESC LIMIT 1', [c]);
    }
    return { latest, activeAlerts: activeAlerts(), rules: db.all('SELECT * FROM alert_rules ORDER BY id ASC') };
  }

  return { runOnce, start, stop, activeAlerts, dismissAlert, statusSummary, notifier };
}

module.exports = { createMonitoringService, COMPONENTS };
