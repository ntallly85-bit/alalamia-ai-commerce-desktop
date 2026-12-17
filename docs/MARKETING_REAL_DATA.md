# التسويق والتذكيرات والمناسبات — بيانات حقيقية

## القاعدة

لا تُنشأ في الواجهة أو الاختبارات أو قاعدة البيانات أي بيانات عملاء أو طلبات أو أسعار أو مخزون أو تواريخ مناسبات. كل صف له مصدر ومرجع وحالة بيانات:

`source_system`, `source_record_id`, `source_reference`, `fetched_at`, `verified_at`, `data_status`.

الحالات: `verified`, `estimated`, `unverified`, `unavailable`, `stale`, `failed`, `pending_confirmation`.

## مصادر البيانات

| البيانات | المصدر | ملاحظات |
|---|---|---|
| العملاء والضيوف والطلبات والمنتجات والسلال | Laravel عبر `crm.audience.query` | قراءة فقط، مع Pagination و`data_status=verified` للصفوف المقروءة. |
| مرشحو التذكيرات | Laravel عبر `crm.reminders.query` | `product_repurchase` من `orders/order_details`، و`abandoned_cart` من `carts`، مع مرجع السجل. |
| عودة المخزون | سجل حركة المخزون إن وُجد | إذا لم يوجد السجل تُرجع الخدمة `unavailable` ولا تخترع تاريخًا. |
| المناسبات الدينية/الوطنية/التجارية | مصادر ICS/JSON يضيفها المسؤول | لا توجد قائمة تواريخ مضمّنة في الكود. الاستيراد يضع `pending_confirmation`، والتأكيد إجراء منفصل. |
| نتائج الإرسال | Android SMS/FCM/WhatsApp | `sent` لا يُعرض إلا بعد نتيجة فعلية؛ التأخير `uncertain` ولا يُعاد تلقائيًا. |

## مسار الحملة

```text
Laravel (قراءة حقيقية)
  → audience snapshot (تعريف + أعضاء + provenance)
  → preflight (استبعادات + قنوات + متغيرات)
  → marketing_task (مستقلة + موافقة + تأكيد Live)
  → execution_job
  → channel adapter
  → نتيجة كل مستلم (sent/failed/uncertain)
```

## الإرسال السريع

```text
Laravel (قراءة حقيقية وقت الإرسال)
  → حل المجموعة/الشريحة إلى مستلمين فعليين (دون حفظ نسخة)
  → preflight في الذاكرة (persist=false: لا snapshot ولا تقرير دائم)
  → معاينة + استبعادات + موافقة صريحة (approvalFingerprint)
  → quick_sends (سجل تشغيلي + مفتاح idempotency)
  → channel adapter مباشرة (بلا marketing_task وبلا محرك التنفيذ للـ WhatsApp/FCM)
  → نتيجة كل مستلم في quick_send_recipients
```

- لا جمهور محفوظ ولا حملة ولا مهمة تسويق عند الإرسال السريع.
- الهاتف SMS: تُجدول قراءة حالة الأمر فقط (`marketing.quick_send.reconcile`) ولا يُعاد الإرسال أبدًا.
- التفاصيل: [QUICK_SEND.md](QUICK_SEND.md).

## التذكيرات

- `product_repurchase`: آخر شراء فعلي للمنتج، ويُستبعد من اشترى المنتج مرة أخرى بعد الفترة.
- `abandoned_cart`: سلة حقيقية، ويُستبعد من أنشأ طلبًا بعد آخر تحديث للسلة.
- `back_in_stock`: لا يُفعّل بدون سجل حركة مخزون.
- الأنواع التشغيلية (مخزون منخفض، نفاد، تأخر طلب، فشل مزامنة) معرّفة كتنبيهات مسؤول ولا تُحوّل إلى رسائل عملاء تلقائيًا.

## المناسبات

- `POST /api/marketing/event-sources` يحفظ الجهة والرابط والدولة وسنة التغطية والترخيص ودرجة التحقق.
- `POST /api/marketing/event-sources/:id/import` يجلب ICS/JSON ويحفظ كل حدث مع رابطه.
- كل حدث مستورد يبدأ `pending_confirmation`.
- `POST /api/marketing/events/:id/confirm` يتطلب رابط مصدر، ويسجل `verified_at` و`verified_by`.
- `assertCampaignAllowed` يمنع ربط حملة بمناسبة غير مؤكدة.

## الواجهة

شاشة التسويق الحالية تحتوي: الجماهير والمجموعات، الإرسال السريع، الحملات، التذكيرات، المناسبات والمصادر، التقويم، القوالب، وسجل التنفيذ. لا توجد شاشة تسويق ثالثة.

## الاختبارات

- `npm test`: 461 اختبارًا، منها اختبارات الخدمات الجديدة.
- `npm run test:e2e`: 7 اختبارات متصفح.
- Laravel: `test-harness/vendor/bin/phpunit -c phpunit.fcm-patch.xml` — 94 اختبارًا و338 تأكيدًا (اختبار واحد متجاوز).

الاختبارات المحلية لا ترسل SMS/FCM/WhatsApp ولا تعدل بيانات المتجر. اختبارات `product_repurchase` و`abandoned_cart` في Laravel هي Integration على SQLite وليست اتصالًا بقاعدة الإنتاج.

## ما لم يُنفّذ بعد

- جلب تقويم رسمي تلقائيًا لدولة محددة: يحتاج رابط مصدر رسمي وترخيصًا واضحًا؛ لم يُفترض أي رابط.
- عودة المخزون: تحتاج جدول حركة مخزون فعليًا في المتجر.
- إرسال حقيقي على هاتف Android: يحتاج APK مثبتًا وهاتفًا معتمدًا؛ لم يُرسل شيء في هذه الجلسة.
- WhatsApp: يحتاج قالب Meta معتمدًا.
