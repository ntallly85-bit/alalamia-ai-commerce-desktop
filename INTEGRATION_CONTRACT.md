# عقد التكامل المشترك — Alalamia AI Commerce

**الإصدار:** 0.3
**الحالة:** التسجيل وإدارة الأجهزة ومصادقة الجهاز وHeartbeat والمزامنة ورفع دفعات بيانات الهاتف والموافقة اليدوية عبر كود اقتران متاحة؛ الاتصال الثابت واختبار مسارات Backend الفعلي ناجح، واختبار جهاز Android فعلي ما زال مطلوبًا

## 1. الملكية والمعمارية

- مستودع Windows: `ntallly85-bit/alalamia-ai-commerce-desktop`
- مستودع Android: `ntallly85-bit/alalamia-ai-commerce-android`
- Windows هو مركز النظام ومصدر البيانات الحالي.
- Android يتصل بـ Backend Windows فقط، ولا يتصل بقاعدة البيانات أو بجسر Laravel مباشرة.
- جسر المتجر خاص بـ Windows: `https://alalamia.shop/ai-agent-bridge.php`.
- لا يوضع Secret الجسر أو أي مفتاح إدارة داخل Android أو APK.

## 2. عناوين الاتصال

| المسار | الحالة |
|---|---|
| بيئة Termux الحالية | `http://127.0.0.1:4711` |
| بيئة Windows المستقبلية | تضبط عبر `ALALAMIA_ANDROID_BASE_URL` أو إعداد بيئة مركزي |
| عنوان Backend الخارجي HTTPS | تضبط عبر `ALALAMIA_ANDROID_EXTERNAL_URL` ويُشترط HTTPS |
| Laravel Store Bridge | `https://alalamia.shop/ai-agent-bridge.php`، لا يستخدمه Android مباشرة |

لا يستخدم Android اكتشاف UDP أو إدخال عنوان يدوي؛ عنوان APK الحالي هو Termux المحلي، ويُغيّر عند بناء APK لبيئة Windows أو HTTPS.

## 3. الإصدار وصيغة الرد

الإصدار الحالي لواجهة Windows هو v1 محليًا. الرد القياسي:

```json
{ "ok": true, "data": {} }
```

والخطأ:

```json
{ "ok": false, "error": { "code": "...", "message": "..." } }
```

يجب الحفاظ على التوافق الخلفي عند إضافة مسارات Android، ويفضل وضعها تحت `/api/v1/android` أو إصدار API صريح بعد اعتماد العنوان الخارجي.

## 4. المصادقة الحالية

واجهات Windows الحالية تستخدم:

```http
Authorization: Bearer <session-token>
```

والجلسات مرتبطة بموظفي Windows وTOTP الاختياري. هذه الآلية ليست تسجيل جهاز Android، ولا يجوز تضمين بيانات موظف أو Session ثابتة داخل APK.

## 5. الواجهات الحالية القابلة لإعادة الاستخدام

بعد توفير جلسة/اعتماد مناسب من Backend، يمكن لتطبيق Android استخدام الواجهات الحالية المصرح بها:

- `GET /api/stats`
- `GET /api/conversations`
- `GET /api/conversations/{id}`
- `POST /api/conversations/{id}/messages`
- `POST /api/conversations/{id}/status`
- `POST /api/conversations/{id}/handoff`
- `GET /api/customers`
- `GET /api/customers/{id}`
- `GET /api/store/products/search`
- `GET /api/store/products/{id}`
- `GET /api/store/categories`
- `GET /api/store/brands`
- `GET /api/knowledge/status`
- `GET /api/ai/prompts` وفق الصلاحية
- `GET /api/bridge/status` للإدارة فقط

الصلاحيات الحالية تُطبق في Backend، ولا يجوز تجاوزها من Android.

## 6. التحديثات الفورية

- WebSocket الحالي: `/ws?token=<session-token>`.
- الأحداث الحالية تُستخدم داخل Dashboard لتحديث المحادثات والقنوات.
- دعم Android يتطلب اعتماد جهاز مستقل وتوثيق أحداثه قبل اعتباره جاهزًا.
- لا يُعتبر WebSocket الخارجي متاحًا حتى يتم توفير عنوان WSS آمن واختباره.
- قناة الأجهزة المحلية: `/ws/android?token=<device-session-token>`، وتقبل جلسة الجهاز فقط.
- لا تُرسل القناة أحداثًا عامة؛ يمرر Backend أحداث Android التي تحمل `deviceId` المطابق فقط.
- إبطال أو تعطيل الجهاز يغلق القناة المتصلة.

## 7. واجهات الأجهزة — المرحلتان الأولى والثانية

تم تنفيذ التسجيل الأولي العام بحالة انتظار الموافقة:

- `POST /api/v1/android/devices/register` — متاح، يعيد `pending` ولا يصدر اعتمادًا.

وتم تنفيذ مسارات الإدارة المحمية التالية:

- `GET /api/android/devices`
- `GET /api/android/devices/{id}`
- `POST /api/android/devices/{id}/approve`
- `POST /api/android/devices/{id}/disable`
- `POST /api/android/devices/{id}/enable`
- `POST /api/android/devices/{id}/revoke`

تم تنفيذ مسارات المرحلة الثانية التالية:

- `POST /api/v1/android/devices/authenticate` — مصادقة `device_uuid` مع credential وإصدار جلسة جهاز قصيرة العمر.
- `POST /api/v1/android/devices/{id}/renew` — تدوير credential وإصدار جلسة جديدة، مع إبطال الجلسات السابقة.
- `POST /api/v1/android/devices/{id}/logout` — إنهاء جلسة الجهاز الحالية.

**الموافقة اليدوية عبر كود اقتران:** عند اعتماد جهاز من اللوحة لم يعد Backend يعيد الاعتماد الدائم إلى اللوحة، بل يولّد **كود اقتران قصيرًا لمرة واحدة** صالحًا 10 دقائق. يعيد `POST /api/android/devices/{id}/approve` الحقلين `pairingCode` و`pairingExpiresAt` بدل `credential`. يستبدل الهاتف الكود باعتماد دائم عبر المسار العام `POST /api/v1/android/devices/pair` (بلا جلسة موظف) بالحقلين `deviceUuid` و`pairingCode`، فيُعاد `credential` مرة واحدة. الكود يُقبل بغض النظر عن حالة الأحرف والشرطات، ويُستهلك مرة واحدة، وينتهي بعد 10 دقائق. إعادة اعتماد الجهاز تُبطل الكود والاعتماد السابقين. مسار `autoApprove` يبقى كما هو ويعيد `credential` مباشرةً دون كود.

تُرسل جلسات الأجهزة في `Authorization: Bearer <device-session-token>`، وهي مخزنة كـ hash في جدول منفصل ولا تُقبل على أنها جلسة موظف.

تم تنفيذ `POST /api/v1/android/devices/heartbeat` بجلسة الجهاز. يحدّث `last_seen_at` وإصداري التطبيق وAndroid، ويعيد حالة `throttled` عند التكرار الأسرع من الحد المسموح دون إنشاء سجلات أو جلسات جديدة.

تم تنفيذ مسارات المرحلة السادسة للقراءة فقط:

- `GET /api/v1/android/sync?cursor=<cursor>&limit=<limit>` — snapshot أولي مقسم ثم تغييرات تدريجية.
- `POST /api/v1/android/sync/ack` — ACK idempotent للـ cursor.

تم تنفيذ رفع بيانات الهاتف بجلسة الجهاز المعتمدة:

- `POST /api/v1/android/data/batch` — دفعة من `contacts`, `messages`, `calls`, و`notifications` بحسب الأذونات والاختيارات المحلية.
- كل نوع محدود بـ 500 عنصر لكل طلب، وحجم الطلب الأقصى 1MB. يجب على الهاتف تقسيم البيانات الكاملة إلى دفعات متعددة؛ الاستقبال idempotent حسب معرّف المصدر فلا تُنشأ تكرارات.
- تحفظ السجلات بمعرّف مصدر فريد لكل جهاز، وتُحدّث السجلات السابقة بدل إنشاء تكرارات.
- توفر اللوحة `GET /api/android/data/summary` و`GET /api/android/data/{contacts|messages|calls|notifications}` مع بحث وتصفية حسب الجهاز.

تم تنفيذ نطاق محدود من المرحلة السابعة:

- `POST /api/v1/android/conversations/{id}/messages` — إرسال رسالة فقط بعد مصادقة الجهاز.
- يجب إرسال `clientMessageId` فريد لكل جهاز؛ تكرار نفس المفتاح يعيد النتيجة السابقة ولا ينشئ رسالة ثانية.
- لا تزال تعديلات العملاء والحملات وWhatsApp Web خارج نطاق Android.

تُخزن الأجهزة في Migration رقم 3 بجدول `android_devices`، وجلساتها في Migration رقم 4 بجدول `android_device_sessions`، وسجل التغييرات وACK في Migration رقم 5. يتم إبطال جلسات الجهاز عند تعطيله أو إبطاله أو تدوير اعتماده. ما زال يلزم تنفيذ التحقق من Play Integrity ومزامنة المنتجات من مصدر رسمي.

إعدادات الاتصال في `config/default.json` تستخدم عنوان Termux المحلي افتراضيًا، وتدعم `ALALAMIA_ANDROID_BASE_URL` و`ALALAMIA_ANDROID_EXTERNAL_URL` للبيئات الأخرى؛ العنوان الخارجي يشترط HTTPS، وفحص الصحة يستخدم `/health`.

## 8. تطبيق Android والأذونات

- يطلب التطبيق `READ_CONTACTS`, `READ_SMS`, و`READ_CALL_LOG` عند اختيار النوع، ولا يقرأ أي نوع غير ممنوح.
- الإشعارات تستخدم `NotificationListenerService` بإذن المستخدم من إعدادات Android، وتخزن مؤقتًا مشفرة عبر Android Keystore.
- المزامنة تعمل عبر `JobScheduler` عند توفر الشبكة، وتعيد المحاولة عند الفشل، وتزيل الإشعارات المؤقتة بعد قبول الدفعة.
- لا يحتوي APK على أسرار أو مفاتيح Firebase، ولا يصل إلى قواعد بيانات WhatsApp أو التطبيقات الخاصة.

## 9. الاتصال التلقائي

يبدأ التطبيق الآن بالاتصال مباشرة بعنوان BuildConfig الثابت، ثم يفحص `/health` قبل أي تسجيل. ولا يوجد عنوان خادم أو رمز اقتران في واجهة Android.

تتطلب المصادقة التلقائية تفعيل سياسة المدير `androidConnection.autoApproveNewDevices` أو متغير البيئة `ALALAMIA_ANDROID_AUTO_APPROVE=true`. عند تعطيلها يظهر الجهاز في لوحة Windows بحالة انتظار الموافقة، من دون كشف اعتماد داخل الهاتف.

قبل التشغيل الإنتاجي يجب اعتماد:

1. عنوان Windows المحلي القابل للوصول من الهاتف أو آلية اكتشاف موثوقة.
2. عنوان خارجي HTTPS/WSS عند الحاجة.
3. سياسة تسجيل الجهاز والموافقة أو القبول التلقائي.
4. API إصدار واعتماد الجهاز.
5. آلية إعادة الاتصال ومنع تكرار الرسائل.

المسار المستهدف بعد التنفيذ: محلي → فحص الصحة → خارجي آمن عند الحاجة → تسجيل/تجديد الاعتماد → مزامنة.

## 10. الحملات والإشعارات

- قسم الحملات موجود في Dashboard، لكن API الحملات والجدولة والتنفيذ ليست مكتملة حاليًا.
- تنفيذ الحملات يجب أن يبقى في Backend Windows ليستمر عند إغلاق Android.
- FCM غير مهيأ حاليًا، ولا تُعد الإشعارات جزءًا مكتملًا من هذا الإصدار من العقد.

## 11. بوابات القبول

لا يُعلن تكامل Android مكتملًا قبل نجاح اختبار الطرفين في:

- التسجيل الأول وإظهار الجهاز في Dashboard.
- إصدار الاعتماد وتجديده وإبطاله.
- المحادثات والرسائل ومنع التكرار.
- المزامنة وإعادة الاتصال.
- WebSocket/WSS.
- التحويل المحلي/الخارجي.
- تعطيل الجهاز ومنع وصوله.
- عدم وجود أسرار في المستودعين أو APK.

## 11.1 FCM اختياري وآمن — المرحلة العاشرة

- `POST /api/v1/android/devices/push-token` و`DELETE /api/v1/android/devices/push-token` متاحان لجلسة جهاز Android المعتمدة فقط.
- يسجل Windows hash لـ FCM Token فقط، ويستبدل Token السابق للجهاز ويحذفه عند إبطال الجهاز.
- لا توجد مفاتيح Firebase أو `google-services.json`، ولا يوجد إرسال إشعارات أو استدعاء FCM Admin API.
- اختبارات القبول المركزة للمرحلة 11 موجودة في `tests/stage-11-acceptance.test.js`.

**آخر تحديث:** 2026-12-14
