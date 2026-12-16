# Backend WhatsApp notification ingest

أضيف migration `17` باسم `android-whatsapp-notification-contract` إلى جدول `android_notifications` الحالي، دون إنشاء قاعدة بيانات موازية. يدعم المسار الموثق والمصادق عليه `/api/v1/android/data/batch` مفتاح `whatsappNotifications`، مع `source`, `sender`, `groupKey`, `isMessage`, `previewAvailable`, و`fingerprint`.

يقبل Backend الحزمتين `com.whatsapp` و`com.whatsapp.w4b` فقط لهذا النوع، ويعيد `whatsappNotifications` و`duplicates` ضمن acknowledgement. التكرار idempotent حسب `device_id + source_id`، ويُحفظ fingerprint ومصدر الإشعار وفترة الوصول.

هذا القبول لا يُعامل وحده كدليل على إنشاء رسالة محادثة. ربط محادثة العميل يحتاج رقم/معرف عميل موثوق؛ اسم الإشعار وحده لا يكفي، لذلك لا تُنشأ محادثة وهمية ولا تختلط البيانات مع SMS في هذه المرحلة.

الاختبار المنفذ: `node --test tests/services.test.js tests/core.test.js` — PASS، 31/31، ويغطي WhatsApp العادي وBusiness، preview مفقود، التكرار، ورفض تطبيق آخر.
