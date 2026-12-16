'use strict';

function createCampaignPlan(preview, { scheduleKind = 'once', runAt = null, intervalMinutes = null } = {}) {
  if (!preview?.previewId) throw new Error('معاينة حملة صالحة مطلوبة');
  if (preview.sendAttempted) throw new Error('لا يمكن جدولة معاينة أُرسل منها شيء');
  if (!['once', 'interval'].includes(scheduleKind)) throw new Error('نوع الجدولة غير صالح');
  if (scheduleKind === 'once' && !runAt) throw new Error('موعد التنفيذ مطلوب');
  if (scheduleKind === 'interval' && (!Number.isFinite(Number(intervalMinutes)) || Number(intervalMinutes) < 5)) {
    throw new Error('الفاصل الزمني يجب ألا يقل عن 5 دقائق');
  }
  return {
    planId: preview.previewId,
    status: 'planned',
    scheduleKind,
    runAt: scheduleKind === 'once' ? runAt : null,
    intervalMinutes: scheduleKind === 'interval' ? Number(intervalMinutes) : null,
    previewId: preview.previewId,
    requiresApproval: true,
    approval: { status: 'pending', approvedBy: null, approvedAt: null },
    sendAttempted: false,
    localOnly: true
  };
}

function approveCampaignPlan(plan, { employeeId, approvedAt = new Date().toISOString() } = {}) {
  if (!plan?.planId || plan.previewId !== plan.planId) throw new Error('خطة حملة غير صالحة');
  if (!employeeId) throw new Error('معرّف الموافق مطلوب');
  if (plan.sendAttempted) throw new Error('لا يمكن اعتماد خطة نُفذت');
  return { ...plan, approval: { status: 'approved', approvedBy: Number(employeeId), approvedAt }, sendAttempted: false, localOnly: true };
}

function isPlanCurrent(plan, preview) {
  return Boolean(plan?.planId && preview?.previewId && plan.planId === preview.previewId);
}

module.exports = { createCampaignPlan, approveCampaignPlan, isPlanCurrent };
