# تقرير قبول قنوات التواصل

**الحالة:** Blocked للاختبار الخارجي؛ Passed للوظائف المحلية وتهيئة Cloud API.  
**تاريخ المراجعة:** 2026-12-13

## المتحقق محليًا

- القناة اليدوية تعمل وتعيد message ID محليًا.
- WhatsApp Cloud مفصول عن WhatsApp Web.
- تخزين إعدادات Cloud/الحسابات الحساسة مشفر محليًا.
- Webhook GET يتحقق من `verifyToken`.
- Webhook POST يتحقق من `X-Hub-Signature-256` عند وجود App Secret.
- تحليل رسائل النص وربط `phone_number_id` و`providerMessageId` بالمحادثة.
- منع تكرار الحدث عند إعادة استخدام `providerMessageId` نفسه قبل إنشاء رسالة أو تشغيل رد AI.
- إرسال Cloud يحد النص إلى 4096 حرفًا ويعيد provider message ID.
- تصنيف العملاء محليًا للقراءة فقط عبر `GET /api/customers?segment=active|inactive|new|unreplied|all`، اعتمادًا على قاعدة بيانات المحادثات والرسائل مع فترة ومعيار ومصدر واضحين.
- WhatsApp Web والحملات الجماعية محجوبان بموافقة صريحة.

## غير منفذ

اختبار Meta الحقيقي والاستقبال/الإرسال الفعليان يحتاجان حساب Meta وPhone Number ID وToken وWebhook عام. لا يتم طلب أو تخمين هذه البيانات، ولا يُرسل أي شيء حاليًا.
