'use strict';

function createOptimizer() {
  function recommend({ performance, plan = null } = {}) {
    if (!performance?.available) {
      return { recommendations: [], experiments: [], blocked: [{ reason: 'performance_data_unavailable', detail: performance?.reason || null }], requiresApproval: true, sendAttempted: false };
    }
    const recommendations = [];
    if (performance.taskId) {
      if (performance.uncertain > 0) recommendations.push({ type: 'reconcile_before_retry', action: 'راجع النتائج غير المؤكدة قبل أي إعادة إرسال', evidence: { uncertain: performance.uncertain, taskId: performance.taskId }, requiresApproval: true });
      if (performance.failed > 0) recommendations.push({ type: 'review_failures', action: 'راجع أسباب فشل المستلمين قبل المحاولة التالية', evidence: { failed: performance.failed, taskId: performance.taskId }, requiresApproval: true });
      if (performance.accepted > 0 && performance.delivered === 0) recommendations.push({ type: 'delivery_not_proven', action: 'لا تعرض القبول كتسليم؛ انتظر إثبات delivered_at', evidence: { accepted: performance.accepted, delivered: 0 }, requiresApproval: false });
    } else {
      if (performance.orders != null && performance.revenue != null) {
        recommendations.push({ type: 'baseline_review', action: 'قارن نتائج الحملة بفترة مماثلة قبل اعتماد التوصية', evidence: { orders: performance.orders, revenue: performance.revenue, aov: performance.aov, source: performance.source }, requiresApproval: true });
      }
      if (performance.aov != null) recommendations.push({ type: 'aov_experiment', action: 'اقترح تجربة رفع متوسط قيمة السلة دون تغيير الأسعار', evidence: { aov: performance.aov, currency: performance.currency }, requiresApproval: true });
    }
    const experiments = [
      { name: 'اختبار صياغة الرسالة', hypothesis: 'صياغة أوضح قد ترفع الاستجابة', metric: 'response_rate', status: 'proposed', requiresApproval: true, applyAutomatically: false },
      { name: 'اختبار توقيت الإرسال', hypothesis: 'توقيت مختلف قد يرفع التفاعل', metric: 'engagement_rate', status: 'proposed', requiresApproval: true, applyAutomatically: false }
    ];
    return {
      recommendations,
      experiments,
      planId: plan?.id || null,
      evidenceSource: performance.source || null,
      requiresApproval: true,
      sendAttempted: false,
      note: 'التوصيات والتجارب مقترحات فقط؛ لا تُطبّق ولا تُرسل تلقائيًا.'
    };
  }

  return { recommend };
}

module.exports = { createOptimizer };
