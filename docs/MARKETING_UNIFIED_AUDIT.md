# تقرير فحص وربط نظام التسويق الموحد

## 1. ما هو موجود فعليًا

| المكوّن | الموجود | الملاحظة |
|---|---|---|
| بناء الجمهور | `purchase-segments.js` + `store_customer_insights` | يعتمد على `crm.customers.insights` ويعيد المسجلين فقط، ولا يشمل ضيوف الطلبات ولا فلترة التصنيفات. |
| معاينة الحملة | `campaign-preview.js` و`campaign-workflow.js` | معاينة وموافقة محلية فقط، ولا تنفذ إرسالًا. |
| حملات FCM | `fcm-campaigns.js` و`fcm-sender.js` و`FcmChannel` | مسار FCM ناضج: معاينة، موافقة، تأكيد Live مستقل، Preflight، محاولات، منع تكرار، وربط Laravel. |
| محرك التنفيذ | `execution-engine.js` | Jobs مركزية، قفل، محاولات، Backoff، Dead Letters، وحماية خاصة لـ FCM. |
| الجدولة | `scheduler.js` | مهام Once/Interval/Daily/Weekly/Monthly، Lease، سجل تشغيل. |
| القنوات | `channels.js` + `channels/manager.js` | WhatsApp Cloud وManual وWhatsApp Web. لا يوجد موصل SMS. |
| Firebase | `fcmSender` + Laravel Bridge `notifications.fcm.send` | يعمل عبر Laravel/Firebase الموجود. |
| WhatsApp | `channels.sendText` | نص حر فقط؛ لا يوجد قالب تسويقي معتمد ولا منع افتراضي للنص الحر. |
| SMS | لا يوجد في Desktop | Laravel لديه `SmsChannel` و`SMSModule`، لكن Desktop لا يملك سجل قناة أو موصلًا. |
| المهام والموافقات | `notification_campaign_plans` + `ai_approvals` + Scheduler | خاصة بـ FCM أو بأوامر AI، ولا توجد مهمة تسويق موحدة متعددة القنوات. |
| Laravel Bridge | `ai-agent-bridge.php` | يدعم `crm.customers.insights` و`crm.customers.notification_targets` و`notifications.fcm.send`. لا يوجد إجراء جمهور يشمل الضيوف والتصنيفات. |
| بيانات Laravel | `users`, `orders`, `order_details`, `carts`, `products`, `categories`, `ncp_contacts` | الضيف يُستخرج من `orders.shipping_address_data.phone` وليس من عمود هاتف مباشر. |

## 2. الفجوات التي عولجت في هذه المرحلة

1. **جمهور موحد حقيقي**: إجراء Bridge جديد `crm.audience.query` يقرأ المستخدمين والطلبات والتفاصيل والمنتجات والتصنيفات والسلال، ويستخرج ضيوف الطلبات من `shipping_address_data`، ويعيد حالة القناة لكل مستلم دون أي Tokens أو أسرار.
2. **خدمة جمهور Desktop**: `audience.js` تدعم: الكل، المسجلون، الضيوف، شريحة، مجموعة محفوظة، وأرقام محددة، مع فلاتر الطلبات والإنفاق والسلال والمنتج والتصنيف والنشاط والبحث.
3. **مجموعات محفوظة**: جدول `audience_groups` (Static/Dynamic) بدل الاعتماد على شرائح ديناميكية فقط.
4. **Snapshot للجمهور**: `audience_snapshots` و`audience_snapshot_members` لربط كل Preflight والمهمة بنسخة جمهور ثابتة قابلة للتدقيق.
5. **Preflight موحد**: `marketing-preflight.js` يحسب المؤهلين والمستبعدين والأسباب والموافقات والمتغيرات المفقودة، ولا يرسل شيئًا. رسالة الاختبار منفصلة وتذهب إلى رقم المسؤول فقط (أو عميل اختبار صريح لـ FCM).
6. **موصلات القنوات**: `channel-adapters.js`:
   - Firebase: يستخدم `fcmSender`/Laravel الحالي، ويظهر `liveEnabled` ولا يفترض الجاهزية.
   - WhatsApp: يستخدم سجل قناة `whatsapp_cloud`، ويمنع النص الحر التسويقي افتراضيًا، ويطلب قالبًا معتمدًا.
   - SMS: يستخدم تطبيق الأندرويد المثبت على الهواتف المعتمدة كمزود إرسال. يرسل أمر `device.send_sms` موقّعًا إلى الهاتف، ويدعم الرسائل متعددة الأجزاء، ثم ينتظر نتيجة الهاتف ويعيد مطابقة النتائج المتأخرة عبر `marketing.sms.reconcile`.
7. **مهمة تسويق مركزية**: `marketing_tasks` + `marketing_recipients` + `marketing_audit`، وكل تنفيذ يمر عبر `execution_jobs` و`marketing.send`، والجدولة عبر `scheduler_tasks`.
8. **حماية الإرسال**: الموافقة لا ترسل. Live يحتاج تأكيدًا مستقلًا وبصمة حالية. Preflight يجب أن يكون جاهزًا. التكرار idempotent، والنتيجة غير المؤكدة لا تعاد تلقائيًا.
9. **واجهة**: شاشة «التسويق الموحد» بتبويبات: إرسال سريع، حملة، مناسبة، تذكير، الجمهور والمجموعات، المهام. تبويب الحملات/المناسبات لا يحتوي زر إرسال مباشر (يمر عبر الموافقة ومحرك التنفيذ). **تحديث 2026-12-17**: تبويب «إرسال سريع» أصبح يرسل مباشرة بعد موافقة صريحة على المعاينة النهائية، دون إنشاء جمهور محفوظ أو حملة أو مهمة، مع سجل تشغيلي مستقل `quick_sends`. التفاصيل في [QUICK_SEND.md](QUICK_SEND.md).

## 3. خطة المراحل

| المرحلة | النطاق | الحالة |
|---|---|---|
| 1 | تدقيق المكوّنات الحالية وتوثيق الفجوات | مكتملة |
| 2 | Laravel `crm.audience.query` + خدمة الجمهور + اختبارات PHP | مكتملة |
| 3 | خدمة الجمهور وSnapshot والمجموعات في Desktop + اختبارات | مكتملة |
| 4 | Preflight الموحد + موصلات Firebase/WhatsApp/SMS + اختبارات | مكتملة |
| 5 | مهام التسويق المركزية والموافقات والجدولة والتكرار + اختبارات | مكتملة |
| 6 | واجهة التسويق الموحد + اختبار واجهة | مكتملة |
| 7 | نشر Laravel على الإنتاج والتحقق الحي | مكتمل لإجراء الجمهور؛ الإرسال الحي بانتظار اعتماد القنوات |
| 8 | بناء مثبت Desktop الجديد وAPK الأندرويد | مكتمل |

## 4. ما يحتاج قرارًا أو بيانات من المسؤول

- **SMS**: لا يحتاج مزود HTTP. يجب اعتماد هاتف أندرويد واحد على الأقل، ومنح تطبيق الأندرويد صلاحية `SEND_SMS`، وإبقاء الهاتف متصلًا بالشبكة. يمكن تحديد جهاز افتراضي من إعداد قناة SMS، وإلا يوزع النظام الأوامر على الأجهزة النشطة.
- **WhatsApp**: رفع قالب تسويقي معتمد في Meta وإدخال اسمه ولغته. النص الحر يبقى ممنوعًا افتراضيًا.
- **Firebase Live**: تفعيل `notifications.fcm.allowLive` و`mode=live` صراحةً، مع تأكيد أن الجهاز/المستخدم المؤهل موجود.
- **جهة اختبار FCM**: تحديد `testCustomerId` صريح إذا لزم اختبار FCM.

## 5. ملاحظات أمان

- لا تُعاد رسائل SMS/WhatsApp غير المؤكدة تلقائيًا.
- لا يُعتبر قبول المزود دليل تسليم أو قراءة.
- لا تُخزَّن Tokens أو مفاتيح القنوات في سجلات التدقيق أو استجابة الجمهور.
- بيانات اعتماد قنوات Desktop الحالية تُخزَّن داخل إعداد القناة؛ يُنصح بترحيلها إلى تخزين مشفّر في مرحلة لاحقة.

## 6. التحقق المنفذ

- **Laravel Patch**: `84` اختبارًا ناجحًا (اختبار واحد متجاوز)، منها اختبارا خدمة الجمهور الجديدة.
- **Desktop**: `396` اختبارًا ناجحًا على Linux، منها اختبار الجمهور الموحد، وموصل SMS عبر Android، وأمر موقّع حقيقي، وإعادة مطابقة نتائج الهاتف، وواجهة التسويق، والنسخ الاحتياطي قبل الترحيل.
- **الإنتاج**: تم نسخ `ai-agent-bridge.php` و`PhoneFilter.php` احتياطيًا في `~/backups/unified-marketing-20261217-024955/` قبل النشر.
- **الإنتاج**: نُشرت خدمة `StoreAudienceQueryService` وإجراء `crm.audience.query`، وطلب موقّع حقيقي أعاد `HTTP 200` مع `ok=true` و`3` مستلمين (مسجلان وضيف) وملخص قنوات صحيح.
- **Desktop GitHub**: دُفعت التغييرات إلى فرع `develop` في `ntallly85-bit/alalamia-ai-commerce-desktop`.
- **Android**: نجح بناء APK واختبارات Gradle في GitHub Actions (run `49966400727`)، ويشمل إرسال SMS متعدد الأجزاء.
- **مثبت Desktop**: بُني `release/AlalamiaAI-Setup-1.1.0.exe` بنجاح، ويحتاج تثبيتًا على جهاز Windows للاختبار النهائي.

## 7. مسار SMS عبر Android

```text
Marketing task (Live + approval + independent confirmation)
  → SmsAdapter
  → capabilities.dispatch(device.send_sms)
  → android_commands (signed envelope)
  → Android CommandRunner
  → SmsManager (single or multipart)
  → command result
  → marketing_recipients (sent / failed / uncertain)
  → marketing.sms.reconcile if the phone has not answered yet
```

- لا يُستخدم endpoint أو API key أو مزود SMS خارجي.
- الأمر موقّع بمفتاح الجهاز، ولا ينفذ إلا على الهاتف الموجّه إليه.
- إذا لم يصل تأكيد من نظام الهاتف تُسجّل النتيجة `uncertain` ولا يعاد الإرسال تلقائيًا.
- يمكن توزيع الأوامر على أكثر من هاتف معتمد، أو تثبيت هاتف واحد من إعداد القناة.

## 8. ما تبقى قبل الإرسال الحقيقي

1. اعتماد قالب WhatsApp تسويقي واسمه ولغته.
2. تفعيل FCM Live صراحةً عند الحاجة.
3. تثبيت `release/AlalamiaAI-Setup-1.1.0.exe` على جهاز المسؤول، وتثبيت APK الأندرويد على هاتف معتمد ومنحه صلاحية SMS.
4. اختبار Dry Run على جمهور حقيقي، ثم اختبار قناة واحدة إلى رقم المسؤول، ثم Live بعد الموافقة.
