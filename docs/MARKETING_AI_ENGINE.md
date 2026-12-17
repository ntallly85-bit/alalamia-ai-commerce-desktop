# Marketing AI Engine — تشغيل إنتاجي

## النطاق

محرك تخطيط تسويقي عربي داخل Windows. لا يرسل ولا يعتمد ولا يستبدل نظام الحملات؛ يبني خطة من بيانات Laravel الحقيقية ثم يمرر التنفيذ إلى `marketingTasks`.

## الإعداد

في `config/default.json`:

```json
"marketingAi": {
  "approvalTtlMinutes": 60,
  "defaultMode": "dry_run",
  "maxRecipients": 5000
}
```

- `defaultMode`: `dry_run` افتراضيًا. لا تغيّره إلى `live` إلا بعد اعتماد تشغيلي صريح.
- `approvalTtlMinutes`: صلاحية اعتماد الخطة. بعدها يلزم اعتماد جديد.
- `maxRecipients`: حد أقصى للمستلمين المؤهلين؛ تجاوزه يمنع الاعتماد والتنفيذ.

## الصلاحيات

| العملية | الصلاحية |
|---|---|
| قراءة الخطط والتحليلات | `customers.view` أو `ai.view` |
| إنشاء/تعديل/اعتماد/تنفيذ/إلغاء/نسخ | `ai.manage` |

جلسة جهاز Android لا تمنح أيًا من هذه الصلاحيات.

## دورة الحياة

```
draft
  ├─ needs_clarification
  └─ ready_for_review
        └─ awaiting_approval
              └─ approved
                    └─ executing
                          ├─ completed
                          └─ failed
cancelled
```

- `needs_clarification` تعني أن الجمهور أو القناة أو الهدف أو بيانات المنتج ناقصة.
- `submit` ينقل الخطة إلى `awaiting_approval`.
- `approve` و`approve-content` اعتمادان مستقلان.
- `confirm-live` مطلوب فقط لخطط `live`.
- `execute` ينشئ مهمة في نظام الحملات الحالي؛ النتيجة `sendAttempted: false` لأن الإرسال ينفذه العامل.
- `sync` يحدّث الحالة من مهمة الحملات.

## الأمان والبيانات

- الأسعار والمخزون من Laravel فقط. أي رقم تجاري غير مؤكد يرفض المحتوى.
- `opted_out` مستبعد دائمًا.
- `preflight` هو المرجع النهائي للأهلية.
- بصمة الاعتماد تشمل الجمهور والمحتوى والمنتج والسعر والمخزون والقناة والوضع.
- عند التنفيذ تُعاد قراءة Laravel؛ أي تغيّر يبطل الاعتماد ويعيد الخطة إلى `draft`.
- provenance محفوظ: `source_system`, `source_record_id`, `source_reference`, `fetched_at`, `verified_at`, `data_status`.
- `accepted` لا يعني `delivered`.
- `optimizer` قراءة فقط ولا يطبّق توصياته.

## التحقق التشغيلي

```bash
npm test
npm run test:e2e
```

المتوقع: نجاح كل الاختبارات عدا اختبار PHP bridge الاختياري إن لم يكن مضبوطًا.

## مسارات API

```
POST /api/marketing-ai/engine/understand
POST /api/marketing-ai/engine/plans
GET  /api/marketing-ai/engine/plans
GET  /api/marketing-ai/engine/plans/:id
PATCH /api/marketing-ai/engine/plans/:id
POST /api/marketing-ai/engine/plans/:id/clarify
POST /api/marketing-ai/engine/plans/:id/submit
POST /api/marketing-ai/engine/plans/:id/approve
POST /api/marketing-ai/engine/plans/:id/approve-content
GET  /api/marketing-ai/engine/plans/:id/confirmation
POST /api/marketing-ai/engine/plans/:id/confirm-live
POST /api/marketing-ai/engine/plans/:id/execute
POST /api/marketing-ai/engine/plans/:id/sync
POST /api/marketing-ai/engine/plans/:id/cancel
POST /api/marketing-ai/engine/plans/:id/clone
GET  /api/marketing-ai/engine/plans/:id/decisions
GET  /api/marketing-ai/engine/context/:sessionId
GET  /api/marketing-ai/engine/capabilities
GET  /api/marketing-ai/intelligence
GET  /api/marketing-ai/performance
POST /api/marketing-ai/optimizer/recommend
```
