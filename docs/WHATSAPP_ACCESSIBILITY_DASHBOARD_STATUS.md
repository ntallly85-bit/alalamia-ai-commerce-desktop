# حالة Accessibility في Desktop Dashboard

تستقبل واجهة Desktop حالة محدودة من Android عبر heartbeat المصادق عليه. الحقول المعروضة هي: هل الخدمة مفعلة، الحزمة المسموح بها، ووقت آخر حالة. لا يستقبل المسار رسائل WhatsApp أو نصوص النوافذ أو Cookies أو بيانات جلسات.

يقبل Backend الحالة المفعلة فقط للحزمة `com.whatsapp.w4b`. فتح WhatsApp العادي أو أي تطبيق آخر لا يغير حالة WhatsApp Business في Backend.

## الاختبارات

شُغّل الاختبار المتأثر:

```text
node --test tests/services.test.js
```

النتيجة: 23 اختبارًا ناجحًا، 0 فشل. شمل الاختبار حفظ حالة `com.whatsapp.w4b`، حفظ وقت الحالة، وعدم استبدالها عند إرسال اسم حزمة غير مسموح أثناء نافذة throttling.

اختبار Android المحلي محجوب في Sandbox بسبب غياب Android SDK و`ANDROID_HOME`. ويظل الاختبار الفعلي لتفعيل Accessibility وفتح WhatsApp Business/العادي والتطبيقات الأخرى `BLOCKED` حتى توفر جهاز أو محاكي.
