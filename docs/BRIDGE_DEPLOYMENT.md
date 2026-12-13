# نشر جسر Laravel

## الملف الوحيد المسموح تعديله

`~/domains/alalamia.shop/public_html/ai-agent-bridge.php`

- المصدر في المستودع: `bridge/ai-agent-bridge.php`.
- الحجم ~32 KB، بدون اعتماديات خارجية.
- يستدعي Laravel عبر `vendor/autoload.php` و`bootstrap/app.php` ثم يهيّئ ConsoleKernel.
- لا يضيف routes أو جداول أو ملفات config.

## النشر

```bash
scp -P 65002 -i ~/.ssh/alalamia_hostinger \
  bridge/ai-agent-bridge.php \
  u581192920@147.93.88.146:~/domains/alalamia.shop/public_html/ai-agent-bridge.php

ssh -p 65002 -i ~/.ssh/alalamia_hostinger u581192920@147.93.88.146 \
  'php -l ~/domains/alalamia.shop/public_html/ai-agent-bridge.php'
```

## السر (بانتظار موافقة المستخدم)

الملف الفعلي المستخدم خارج `public_html`:

`/home/u581192920/domains/alalamia.shop/alalamia-bridge-secret.php`

> مهم: PHP-FPM على الاستضافة لا يمرر متغير `HOME`، لذلك لا يجد الجسر الملف في `/home/u581192920/`، بل يستخدم `dirname(__DIR__)` أي جذر مشروع Laravel `~/domains/alalamia.shop/`. هذا المسار خارج `public_html` وغير قابل للوصول من الويب.

المحتوى:

```php
<?php
return [
    'key_id' => 'windows-1',
    'secret' => '<48+ حرفًا عشوائيًا>',
];
```

الصلاحيات: `chmod 600` والمالك المستخدم نفسه. مثال النشر:

```bash
scp -P 65002 -i ~/.ssh/alalamia_hostinger \
  /tmp/alalamia-bridge-secret.php \
  u581192920@147.93.88.146:~/domains/alalamia.shop/alalamia-bridge-secret.php

ssh -p 65002 -i ~/.ssh/alalamia_hostinger u581192920@147.93.88.146 \
  'chmod 600 ~/domains/alalamia.shop/alalamia-bridge-secret.php && php -l ~/domains/alalamia.shop/alalamia-bridge-secret.php'
```

بدائل مدعومة:

1. متغير بيئة `ALAMIA_BRIDGE_KEY_ID` و`ALAMIA_BRIDGE_SECRET` إن أمكن ضبطه في PHP-FPM.
2. ملف آخر عبر متغير `ALAMIA_BRIDGE_SECRET_FILE` (يتطلب تعديل `.htaccess` أو إعداد الخادم — موافقة منفصلة).

> لا تضع السر في `public_html` ولا في Git ولا في السجلات. إن ظهر في أي منها، أنشئ سرًا جديدًا فورًا وحدّث اللوحة.

## التحقق

بدون سر، الاستجابة المتوقعة:

```bash
curl -s -o /dev/null -w '%{http_code}\n' \
  -X POST 'https://alalamia.shop/ai-agent-bridge.php?action=health'
# 503
```

بعد إنشاء السر، استخدم زر **اختبار الاتصال** في التطبيق (يوقّع الطلب). لا يمكن اختبار السر عبر curl بدون توقيع HMAC.

الاستجابة الناجحة:

```json
{
  "ok": true,
  "data": {
    "app": "Alalamia",
    "laravel": "12.66.0",
    "php": "8.4.x",
    "locale": "ar",
    "guest_checkout": true
  }
}
```

## بعد الاختبار

1. اختبر `capabilities`.
2. اختبر `products.search` بكلمة عربية.
3. اختبر `catalog.categories`.
4. اختبر السلة بمنتج منخفض القيمة وتأكد من تطبيق MOQ.
5. وثّق النتائج في `docs/TEST_REPORT.md` وحدّث `PROJECT_STATUS.md`.
6. دمج develop → main.

## التدوير

1. أنشئ سرًا جديدًا في ملف الاستضافة (0600).
2. حدّث السر في **إعدادات Windows ← الاتصال والمتجر**.
3. اختبر health.
4. احتفظ بالسر القديم 5 دقائق فقط ثم احذفه.

## استكشاف الأخطاء

| الاستجابة | المعنى | الفحص |
|---|---|---|
| 503 `BRIDGE_NOT_CONFIGURED` | لا ملف سر/الملف غير صالح | وجود الملف وصلاحياته |
| 401 `UNAUTHORIZED` | توقيع غير مطابق | تطابق السر وkey ID |
| 401 `TIMESTAMP_EXPIRED` | فرق وقت > 300 ثانية | ساعة الخادم/الجهاز |
| 409 `REPLAY_DETECTED` | nonce مكرر | إعادة طلب غير طبيعية |
| 429 `RATE_LIMITED` | > 120 طلبًا/دقيقة | انتظر أو ارفع الحد بموافقة |
| 500 | خطأ Laravel | سجلات Laravel في `storage/logs` |

## ملاحظات الاستضافة

- الاتصال عبر SSH على المنفذ 65002 بمفتاح `~/.ssh/alalamia_hostinger`.
- لا تُحفظ كلمة مرور SSH في المشروع.
- أي تعديل آخر على الاستضافة (routes، config، قاعدة البيانات) يتطلب موافقة مسبقة.
