'use strict';

function createAudienceIntelligence({ audience, preflight, logs } = {}) {
  async function build(input = {}) {
    try {
      const data = await audience.build(input);
      const optOut = { opted_in: 0, opted_out: 0, unknown: 0 };
      for (const item of data.items || []) {
        const status = item.optOut?.status || 'unknown';
        if (optOut[status] == null) optOut.unknown += 1;
        else optOut[status] += 1;
      }
      return { available: true, audience: data, consent: optOut, source: data.source || 'Laravel' };
    } catch (error) {
      logs?.warn?.('marketing_ai', 'تعذر بناء الجمهور من Laravel', { error: error.message });
      return { available: false, audience: null, reason: error.message, source: null };
    }
  }

  async function analyze({ audience: audienceData, channel, accountId = null, message = {}, employeeId = null } = {}) {
    try {
      const report = await preflight.build({ audience: audienceData, channel, accountId, message, employeeId });
      return {
        available: true,
        preflight: report,
        snapshotId: report.snapshotId,
        eligible: report.eligible || [],
        eligibleCount: report.eligibleCount,
        excludedCount: report.excludedCount,
        excluded: report.excluded || {},
        consent: report.consent || null,
        readiness: report.readiness,
        source: 'Laravel + preflight'
      };
    } catch (error) {
      logs?.warn?.('marketing_ai', 'تعذر تحليل أهلية الجمهور', { error: error.message });
      return { available: false, preflight: null, eligible: [], eligibleCount: 0, readiness: { ready: false, blockers: [error.message] }, reason: error.message };
    }
  }

  return { build, analyze };
}

module.exports = { createAudienceIntelligence };
