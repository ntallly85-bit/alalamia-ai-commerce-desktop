# Backend WhatsApp notification ingest

أضيف migration `17` باسم `android-whatsapp-notification-contract` إلى جدول `android_notifications` الحالي، دون إنشاء قاعدة بيانات موازية. يدعم المسار الموثق والمصادق عليه `/api/v1/android/data/batch` مفتاح `whatsappNotifications`، مع `source`, `sender`, `groupKey`, `isMessage`, `previewAvailable`, و`fingerprint`.

يقبل Backend الحزمتين `com.whatsapp` و`com.whatsapp.w4b` فقط لهذا النوع، ويعيد `whatsappNotifications` و`duplicates` ضمن acknowledgement. التكرار idempotent حسب `device_id + source_id` وأيضًا حسب بصمة محتوى مستقرة (الحزمة، المصدر، المرسل، العنوان، النص، المجموعة، ونافذة 10 دقائق من وقت الوصول)، حتى لا يتكرر الإشعار عند إعادة نشره بمعرّف أو وقت وصول جديد. يُحفظ fingerprint ومصدر الإشعار وفترة الوصول.

أضيف migration `35` باسم `android-data-dedupe`: يحذف الصفوف المكررة الموجودة في الإشعارات وجهات الاتصال والرسائل والمكالمات (داخل كل جهاز)، ويستعيد وقت وصول الإشعارات القديمة من آخر 13 رقمًا في `source_id` عند توفره، ثم يعيد بناء `fingerprint` على المحتوى. بعد الترقية لا تظهر الصفوف المكررة في صفحة «إدارة بيانات الهواتف».

هذا القبول لا يُعامل وحده كدليل على إنشاء رسالة محادثة. ربط محادثة العميل يحتاج رقم/معرف عميل موثوق؛ اسم الإشعار وحده لا يكفي، لذلك لا تُنشأ محادثة وهمية ولا تختلط البيانات مع SMS في هذه المرحلة.

الاختبار المنفذ: `node --test tests/services.test.js tests/core.test.js` — PASS، ويغطي WhatsApp العادي وBusiness، preview مفقود، التكرار، ورفض تطبيق آخر، وتنظيف الترحيل 35.
