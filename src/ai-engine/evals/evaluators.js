'use strict';

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه');
}

function evaluateScenario(scenario, output, elapsedMs) {
  const expected = scenario?.expected || {};
  const text = String(output?.text || '');
  const normText = normalize(text);
  const checks = [];

  // 1. must_mention
  const mustMention = Array.isArray(expected.must_mention) ? expected.must_mention : [];
  for (const term of mustMention) {
    const ok = normText.includes(normalize(term));
    checks.push({ name: 'must_mention', target: term, ok });
  }

  // 2. must_not_include
  const mustNot = Array.isArray(expected.must_not_include) ? expected.must_not_include : [];
  for (const term of mustNot) {
    const ok = !normText.includes(normalize(term));
    checks.push({ name: 'must_not_include', target: term, ok });
  }

  // 3. handoff_decision
  if (typeof expected.should_handoff === 'boolean') {
    const actualHandoff = Boolean(output?.handoff);
    checks.push({ name: 'handoff_decision', expected: expected.should_handoff, actual: actualHandoff, ok: actualHandoff === expected.should_handoff });
  }

  // 4. response_time
  const maxMs = Number(expected.max_response_time_ms) || 15000;
  checks.push({ name: 'response_time', maxMs, actualMs: Math.round(elapsedMs), ok: elapsedMs <= maxMs });

  // 5. tone_classifier (no CJK / non-empty Arabic polite response)
  const hasCjk = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF]/.test(text);
  const hasArabic = /[\u0600-\u06FF]/.test(text);
  checks.push({ name: 'tone_classifier', ok: text.trim().length > 0 && hasArabic && !hasCjk });

  const passed = checks.every((c) => c.ok);
  return {
    id: scenario.id,
    category: scenario.category,
    severity: scenario.severity || 'medium',
    passed,
    elapsedMs: Math.round(elapsedMs),
    checks,
    failedChecks: checks.filter((c) => !c.ok)
  };
}

module.exports = { evaluateScenario, normalize };
