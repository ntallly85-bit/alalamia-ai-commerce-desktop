'use strict';

const DEFAULT_RULES = Object.freeze([
  { id: 'bridge_down_3x', component: 'bridge', condition: 'consecutive_failures >= 3', severity: 'critical', cooldown_minutes: 30, telegram_enabled: 0, in_app_enabled: 1, enabled: 1 },
  { id: 'bridge_slow', component: 'bridge', condition: 'p95_latency_ms > 5000', severity: 'warn', cooldown_minutes: 30, telegram_enabled: 0, in_app_enabled: 1, enabled: 1 },
  { id: 'ai_provider_down', component: 'ai_ollama', condition: 'consecutive_failures >= 5', severity: 'critical', cooldown_minutes: 30, telegram_enabled: 0, in_app_enabled: 1, enabled: 1 },
  { id: 'ai_provider_slow', component: 'ai_ollama', condition: 'avg_latency_ms > 10000', severity: 'warn', cooldown_minutes: 30, telegram_enabled: 0, in_app_enabled: 1, enabled: 1 },
  { id: 'whatsapp_token_expiring', component: 'whatsapp', condition: 'token_expires_days < 7', severity: 'warn', cooldown_minutes: 30, telegram_enabled: 0, in_app_enabled: 1, enabled: 1 },
  { id: 'disk_low', component: 'disk', condition: 'free_gb < 5', severity: 'warn', cooldown_minutes: 30, telegram_enabled: 0, in_app_enabled: 1, enabled: 1 }
]);

function seedDefaultRules(db) {
  if (!db) return;
  for (const rule of DEFAULT_RULES) {
    db.run(
      `INSERT INTO alert_rules (id, component, condition, severity, cooldown_minutes, telegram_enabled, in_app_enabled, enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
      [rule.id, rule.component, rule.condition, rule.severity, rule.cooldown_minutes, rule.telegram_enabled, rule.in_app_enabled, rule.enabled]
    );
  }
}

function evaluateRule(rule, db, latestResult, nowMs = Date.now()) {
  if (!rule || !rule.enabled) return { triggered: false };

  if (rule.id === 'bridge_down_3x' || rule.id === 'ai_provider_down') {
    const needed = rule.id === 'bridge_down_3x' ? 3 : 5;
    const recent = db.all(
      'SELECT status, error_message FROM health_checks WHERE component = ? ORDER BY id DESC LIMIT ?',
      [rule.component, needed]
    );
    if (recent.length >= needed && recent.every((r) => r.status === 'error')) {
      return {
        triggered: true,
        message: `${rule.component}: فشل ${needed} مرات متتالية (${recent[0]?.error_message || 'غير متصل'})`
      };
    }
    return { triggered: false };
  }

  if (rule.id === 'bridge_slow') {
    const cutoff = new Date(nowMs - 5 * 60 * 1000).toISOString();
    const rows = db.all(
      'SELECT latency_ms FROM health_checks WHERE component = ? AND checked_at >= ? ORDER BY latency_ms ASC',
      ['bridge', cutoff]
    );
    if (rows.length >= 3) {
      const p95 = rows[Math.min(rows.length - 1, Math.floor(rows.length * 0.95))].latency_ms;
      if (p95 > 5000) return { triggered: true, message: `بطء في جسر المتجر: p95=${p95}ms` };
    }
    return { triggered: false };
  }

  if (rule.id === 'ai_provider_slow') {
    const rows = db.all(
      'SELECT latency_ms FROM health_checks WHERE component = ? ORDER BY id DESC LIMIT 5',
      [rule.component]
    );
    if (rows.length >= 3) {
      const avg = rows.reduce((s, r) => s + (Number(r.latency_ms) || 0), 0) / rows.length;
      if (avg > 10000) return { triggered: true, message: `بطء في مزود الذكاء: متوسط ${Math.round(avg)}ms` };
    }
    return { triggered: false };
  }

  if (rule.id === 'whatsapp_token_expiring') {
    const days = latestResult?.tokenExpiresInDays;
    if (typeof days === 'number' && days < 7) {
      return { triggered: true, message: `توكن WhatsApp ينتهي خلال ${days} أيام` };
    }
    return { triggered: false };
  }

  if (rule.id === 'disk_low') {
    const freeGb = latestResult?.freeGb;
    if (typeof freeGb === 'number' && freeGb < 5) {
      return { triggered: true, message: `مساحة القرص منخفضة: ${freeGb.toFixed(1)} GB متاحة` };
    }
    return { triggered: false };
  }

  return { triggered: false };
}

module.exports = { DEFAULT_RULES, seedDefaultRules, evaluateRule };
