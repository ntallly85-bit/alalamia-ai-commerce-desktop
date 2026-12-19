# Zero-Touch Connection — Alalamia AI Commerce

الاتصال التلقائي بين تطبيق Android ولوحة Windows: تثبيت ← فتح ← متصل.
لا عنوان، لا كلمة مرور، لا كود اقتران، لا موافقة يدوية على الشبكة الموثوقة.

## 1. التدفق

```
[الهاتف]                                   [Windows]
   │  UDP 4712: ALALAMIA_DISCOVER_V1            │
   ├──────────────────────────────────────────►│
   │◄──── baseUrls / provisionPath / ... ──────┤
   │                                           │
   │  GET /health                              │
   ├──────────────────────────────────────────►│
   │  POST /api/v1/android/provision           │
   │    installId + publicKey (EC P-256)       │
   ├──────────────────────────────────────────►│
   │                                           │ سياسة: شبكة خاصة؟ → اعتماد تلقائي
   │◄── accessToken + refreshToken + scopes ───┤
   │                                           │
   │  POST /api/v1/android/devices/heartbeat   │
   │  POST /api/v1/android/data/batch          │
   │  GET  /api/v1/android/sync                │
   └──────────────────────────────────────────►│
```

عند انتهاء accessToken: `challenge` ← توقيع بمفتاح Keystore ← `refresh`.
عند انقطاع الشبكة: إعادة محاولة تلقائية (20 ثانية في الواجهة، backoff في JobService).

## 2. المسارات

| المسار | المصادقة | الغرض |
|---|---|---|
| `POST /api/v1/android/provision` | عام + سياسة | تسجيل الجهاز وإصدار التوكنات |
| `POST /api/v1/android/devices/challenge` | عام | إصدار nonce للتوقيع |
| `POST /api/v1/android/devices/refresh` | توقيع الجهاز | تجديد التوكنات |
| `POST /api/v1/android/devices/heartbeat` | Bearer | تحديث آخر ظهور |
| `POST /api/v1/android/data/batch` | Bearer | رفع بيانات الهاتف |
| `GET /api/v1/android/sync` | Bearer | سحب التحديثات |
| `POST /api/v1/android/devices/pair` | عام | كود اقتران بديل (اعتماد يدوي) |

## 3. الإعدادات

`config/default.json` ← `androidConnection.zeroTouch`:

| المفتاح | الافتراضي | ملاحظة |
|---|---|---|
| `enabled` | `true` | إيقافه يفرض الاعتماد اليدوي |
| `mode` | `auto-lan` | `auto-lan` / `auto-any` / `manual` |
| `trustProxy` | `false` | فعّله فقط عند وجود بوابة HTTPS معروفة |
| `trustedProxies` | `["127.0.0.1","::1"]` | عنوان البوابة |
| `maxDevicesPerIp` | `5` | حد الأجهزة لكل IP خلال 24 ساعة |
| `registrationsPerHourPerIp` | `20` | حد المحاولات لكل ساعة |
| `accessTokenMinutes` | `60` | عمر توكن الوصول |
| `refreshTokenDays` | `90` | عمر جلسة التجديد |
| `challengeSeconds` | `60` | عمر الـ nonce |

متغيرات البيئة المدعومة: `ALALAMIA_ANDROID_BASE_URL`, `ALALAMIA_ANDROID_EXTERNAL_URL`, `ALALAMIA_ANDROID_AUTO_APPROVE`.

## 4. إعداد Windows

1. شغّل النظام: `npm start` (أو المثبّت).
2. اسمح بالمنافذ في جدار الحماية (شبكة خاصة فقط):
   ```
   netsh advfirewall firewall add rule name="Alalamia Backend" dir=in action=allow protocol=TCP localport=4711 profile=private
   netsh advfirewall firewall add rule name="Alalamia Discovery" dir=in action=allow protocol=UDP localport=4712 profile=private
   ```
3. تأكد أن الهاتف والكمبيوتر على نفس شبكة Wi-Fi.
4. افتح التطبيق على الهاتف؛ سيظهر في «أجهزة Android» بحالة **نشط (تلقائي)** مع بصمة المفتاح وآخر IP.

### خارج المنزل

- لا تفتح 4711/4712 على الإنترنت.
- الموصى به: ثبّت Tailscale على Windows والهاتف، ضمّهما إلى tailnet نفسه، واسمح للهاتف بالوصول إلى الكمبيوتر وفق سياسة tailnet. فعّل HTTPS certificates في Tailscale ثم على Windows شغّل `tailscale serve --bg 4711`. هذا يمرر HTTPS داخل tailnet فقط إلى Backend المحلي، ولا تستخدم Funnel.
- خذ عنوان `https://<اسم-كمبيوتر-windows>.<tailnet>.ts.net` من `tailscale serve status`، ثم عيّنه في Android build كـ`backend_external_url` (HTTPS إلزامي) وفي Desktop كـ`ALALAMIA_ANDROID_EXTERNAL_URL`، وبعدها أعد تشغيل Desktop ليعلن العنوان على LAN.
- على Windows يمكن حفظ متغير Desktop عبر `setx ALALAMIA_ANDROID_EXTERNAL_URL "https://<اسم-كمبيوتر-windows>.<tailnet>.ts.net"` ثم إغلاق Desktop وفتحه من جديد. لا تشارك عنوان الخدمة مع أجهزة خارج tailnet.
- الإعداد الافتراضي لا يثق بترويسة وكيل عكسي. مع Tailscale Serve قد يرى Backend المصدر على أنه loopback؛ لذلك يظل التسجيل البعيد بانتظار اعتماد المدير، بينما تسجيل LAN المباشر يبقى تلقائيًا. لا تفعّل `trustProxy` إلا إذا تحققت أن الوكيل محدد وموثوق ومحصور بسياسة وصول مناسبة.
- لا تفتح 4711/4712 على الإنترنت. للاتصال المحلي اسمح بهما على ملف جدار الحماية الخاص فقط؛ منفذ 4712 مطلوب للاكتشاف داخل الشبكة.

## 5. إعداد Android

بناء APK عبر GitHub Actions:

- `backend_base_url` = عنوان Windows المحلي (`http://192.168.1.x:4711`).
- `backend_external_url` = عنوان Tailscale Serve أو بوابة HTTPS موثوقة (اختياري؛ مطلوب إذا كان الهاتف سيبدأ الاتصال وهو خارج LAN).

التطبيق يجرّب بالترتيب: العنوان اليدوي المحفوظ (إن وُجد) ← آخر عنوان ناجح ← عناوين LAN المكتشفة ← بوابة HTTPS ← العنوان المضمّن في البناء. لا يُحفظ «آخر عنوان ناجح» إلا بعد نجاح التسجيل أو الاقتران.
الاكتشاف يعني أن تغيّر IP الكمبيوتر لا يتطلب إعادة بناء، ما دام الهاتف على نفس الشبكة. للبدء من خارج LAN، يجب تضمين `backend_external_url` في APK؛ تغيير إعداد Desktop وحده لا يغيّر APK مثبتًا مسبقًا.
إذا كان APK الحالي لا يحتوي عنوانًا خارجيًا، فإعداد Desktop وحده لا يكفي لأول اتصال من خارج LAN؛ أعد بناء APK بعنوان `backend_external_url` أو استخدم إصدارًا محدثًا مهيأ له.

## 6. نموذج الأمان

- مفتاح خاص لكل جهاز داخل Android Keystore، لا يخرج منه.
- الخادم يحفظ المفتاح العام وبصمة SHA-256 فقط.
- التجديد يتطلب توقيع nonce صادر من الخادم (منع replay).
- إعادة التسجيل بمفتاح مختلف لنفس `installId` مرفوضة (منع انتحال).
- الجهاز لا يحصل على صلاحيات إدارية أبدًا؛ scopes جهاز فقط.
- الإبطال يمسح التوكنات والجلسات ويمنع إعادة التسجيل.
- لا أسرار ولا مفاتيح إدارة داخل APK.

### حدود معروفة

- لا يمكن إثبات أن الطلب من APK الرسمي دون Play Integrity أو سر مشترك (ممنوع).
- أول تسجيل على الشبكة المحلية TOFU (بدون توقيع) لأن المفتاح لم يُسجل بعد.
- التوصية: Play Integrity للإنتاج، أو تثبيت مفتاح الجهاز من اللوحة قبل السماح بالمزامنة.

## 7. الاختبارات

```
cd alalamia-ai-commerce-desktop
npm test
```

| الملف | التغطية |
|---|---|
| `tests/zero-touch.test.js` | 16 اختبارًا: اعتماد تلقائي، عدم التكرار، رفض المفتاح المختلف، الشبكة العامة، البوابة الموثوقة، التجديد، replay، الإبطال، التعطيل، الحدود، الوضع اليدوي، مفاتيح غير EC، heartbeat، اكتشاف العناوين، XFF |
| `tests/zero-touch-http.test.js` | 4 اختبارات HTTP: provision ← heartbeat ← sync، challenge/refresh، الإبطال، عزل صلاحيات الجهاز |

## 8. استكشاف الأخطاء

| العرض | السبب المحتمل | الحل |
|---|---|---|
| «لم يُعثر على خادم» | جدار حماية أو شبكة مختلفة | اسمح UDP 4712 وTCP 4711، تأكد من نفس الشبكة |
| يظهر «بانتظار اعتماد المدير» | الطلب من شبكة عامة دون بوابة | اعتمد من اللوحة أو استخدم VPN |
| 409 عند التسجيل | الجهاز محظور أو مفتاح مختلف | أزل التطبيق وأعد تثبيته، أو استخدم جهازًا آخر |
| 401 عند التجديد | انتهت الجلسة أو الجهاز معطل | أعد التفعيل من اللوحة، ثم «إعادة الاتصال» |
