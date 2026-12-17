# عقد التكامل المشترك — Alalamia AI Commerce

**الإصدار:** 0.7
**الحالة:** الاتصال التلقائي (Zero-Touch) منفذ: اكتشاف UDP، تسجيل بمفتاح Keystore، اعتماد تلقائي على الشبكة الموثوقة، تجديد جلسة موقّع، وحظر الأجهزة، وتنفيذ أوامر هاتف موقعة (حالة/فتح تطبيق/SMS) بعد موافقة بشرية مع نطاق مزامنة افتراضي own. أُضيف محرك مهام إداري، محادثة إدارية مع بطاقات موافقة، محاكي محادثة عميل، وقدرات قراءة/تعديل المنتجات والطلبات عبر الجسر. اختبار جهاز Android فعلي على شبكة Windows ما زال مطلوبًا.

## 1. الملكية والمعمارية

- مستودع Windows: `ntallly85-bit/alalamia-ai-commerce-desktop`
- مستودع Android: `ntallly85-bit/alalamia-ai-commerce-android`
- Windows هو مركز النظام ومصدر البيانات الحالي.
- Android يتصل بـ Backend Windows فقط، ولا يتصل بقاعدة البيانات أو بجسر Laravel مباشرة.
- جسر المتجر خاص بـ Windows: `https://alalamia.shop/ai-agent-bridge.php`.
- لا يوضع Secret الجسر أو أي مفتاح إدارة داخل Android أو APK.

## 1.1 القدرات الإدارية الجديدة (v0.6)

### محادثة إدارية
- `GET /api/ai/chat` يعيد رسائل الأوامر مع `state` مشتق من الحالة الداخلية:
  `planned | awaiting_approval | approved | running | completed_verified | failed | uncertain | rejected | cancelled`.
- `POST /api/ai/chat` ينفذ أمرًا عربيًا. الأوامر الحساسة تعود `awaiting_approval` مع `result.params` و`result.risk` و`result.recipient` و`result.messageText` و`result.expected`.
- `POST /api/ai/commands/:id/approve` و`reject` و`cancel` تدير الموافقة. لا يُنفذ أمر حساس قبل الموافقة.

### المهام
- `GET/POST /api/ai/tasks`، و`PATCH/DELETE /api/ai/tasks/:id`.
- `POST /api/ai/tasks/:id/run|pause|resume|cancel`، و`GET /api/ai/tasks/:id/history`.
- الأنواع: `instant | scheduled | recurring | event | approval`، والجدولة: `once | interval | daily`.
- المهام التلقائية للقراءة فقط افتراضيًا؛ الإجراءات الحساسة تُنشأ بنوع `approval` وتتوقف عند بطاقة الموافقة.

### محاكي محادثة العميل
- `POST /api/customer-chat/sessions` ينشئ جلسة معزولة.
- `POST /api/customer-chat/sessions/:id/messages` يرسل رسالة عميل ويعيد رد المساعد الحقيقي.
- `POST /api/customer-chat/sessions/:id/reset` يمسح الجلسة ويعيد فتحها.
- لا يستطيع المحاكي الوصول إلى أوامر الإدارة أو الموافقات.

### قدرات المتجر المضافة
- قراءة: `store.orders.get` (يتطلب رقم الطلب + هاتف)، `store.orders.list`، `store.sales.summary`، `store.products.low_stock`، `crm.customers.get`.
- كتابة بعد موافقة: `store.products.update` (اسم/سعر/مخزون/حالة)، `store.products.archive`، `store.orders.update_status`، `crm.customers.update`.
- إجراءات الجسر الجديدة: `orders.list`, `sales.summary`, `products.low_stock`, `orders.status/get`, `products.update`, `products.archive`, `orders.update_status`.
- `orders.status` يتحقق من هوية العميل برقم الهاتف قبل إرجاع الحالة.

## 1.2 محرك التسويق بالذكاء الاصطناعي (v0.7)

- المحرك مستقل منطقيًا داخل `src/backend/marketing-ai/`، لكنه لا يرسل ولا يعتمد؛ التنفيذ يمر عبر `marketingTasks` ونظام الحملات الحالي.
- المسارات الإدارية: `/api/marketing-ai/engine/plans*`، `/api/marketing-ai/intelligence`، `/api/marketing-ai/performance`، `/api/marketing-ai/optimizer/recommend`.
- القراءة تحتاج `customers.view` أو `ai.view`، والكتابة والاعتماد والتنفيذ تحتاج `ai.manage`.
- دورة الخطة: `draft → ready_for_review → awaiting_approval → approved → executing → completed/failed`، مع `needs_clarification` و`cancelled`.
- الموافقة مرتبطة ببصمة تشمل الجمهور والمحتوى والمنتج والسعر والمخزون والقناة والوضع. أي تغيّر في Laravel يُبطل الموافقة ويعيد الخطة إلى `draft`.
- الإرسال الحي يحتاج اعتماد الخطة + اعتماد المحتوى + تأكيد حي مستقل. المحرك لا يعتمد ولا يؤكد بنفسه.
- `accepted` لا يعني `delivered`، والمحسّن يعطي توصيات فقط ولا يطبقها تلقائيًا.
- Android لا يستدعي مسارات `/api/marketing-ai/*`؛ جلسة الجهاز لا تمنح صلاحيات الموظف، والمحرك إداري داخل Windows فقط.

## 2. عناوين الاتصال

| المسار | الحالة |
|---|---|
| بيئة Termux الحالية | `http://127.0.0.1:4711` |
| بيئة Windows المستقبلية | تضبط عبر `ALALAMIA_ANDROID_BASE_URL` أو إعداد بيئة مركزي |
| عنوان Backend الخارجي HTTPS | تضبط عبر `ALALAMIA_ANDROID_EXTERNAL_URL` ويُشترط HTTPS |
| Laravel Store Bridge | `https://alalamia.shop/ai-agent-bridge.php`، لا يستخدمه Android مباشرة |

يستخدم Android اكتشاف UDP على المنفذ 4712 للعثور على خادم Windows على الشبكة المحلية، ثم يعود إلى البوابة الخارجية HTTPS إن وُجدت، ثم إلى `BuildConfig.BACKEND_BASE_URL` كخيار أخير. لا يُدخل المستخدم أي عنوان يدويًا.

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

## 9. الاتصال التلقائي (Zero-Touch)

الهدف: تثبيت التطبيق ← فتحه ← اتصال تلقائي، دون إدخال عنوان أو كلمة مرور أو كود اقتران.

### 9.1 اكتشاف الخادم

- يستجيب Windows على UDP `4712` للرسالة `ALALAMIA_DISCOVER_V1` ويعيد: `service`, `version`, `baseUrl`, `baseUrls[]`, `healthPath`, `provisionPath`, `challengePath`, `refreshPath`, `externalBaseUrl`, `zeroTouch`.
- يبث Android الاستعلام إلى `255.255.255.255` وإلى عنوان البث لكل واجهة شبكة، ويجمع الردود.
- ترتيب المرشحات في التطبيق: آخر عنوان ناجح ← نتائج الاكتشاف ← البوابة الخارجية HTTPS ← `BuildConfig.BACKEND_BASE_URL`.
- كل مرشح يخضع لسياسة `ConnectionManager`: HTTP مسموح للعناوين الخاصة فقط، والخارجي يتطلب HTTPS.

### 9.2 تسجيل الجهاز (Provisioning)

- عند أول تشغيل ينشئ التطبيق زوج مفاتيح EC P-256 داخل Android Keystore؛ المفتاح الخاص لا يخرج من الجهاز.
- `POST /api/v1/android/provision` بالحقول: `installId` عشوائي، `deviceName`, `appVersion`, `osVersion`, `publicKey` (SPKI base64), `keyAlgorithm=ES256`.
- يحفظ الخادم المفتاح العام وبصمة SHA-256، ويعيد `accessToken` قصير العمر و`refreshToken` طويل العمر و`scopes` (جهاز فقط) و`requiresApproval`.
- إعادة التسجيل بنفس `installId` ونفس المفتاح لا تُنشئ جهازًا جديدًا.
- إعادة التسجيل بنفس `installId` بمفتاح مختلف تُرفض (409) لمنع انتحال الهوية.
- الجهاز المبطل أو المحظور لا يُعاد تسجيله.

### 9.3 تجديد الجلسة بإثبات المفتاح

1. `POST /api/v1/android/devices/challenge` ← `nonce` صالح 60 ثانية.
2. يوقّع التطبيق `ALALAMIA-REFRESH-V1|<installId>|<nonce>` بمفتاح Keystore (SHA256withECDSA).
3. `POST /api/v1/android/devices/refresh` مع `refreshToken` و`nonce` و`signature`.
4. يتحقق الخادم من التوقيع ومن عدم استخدام الـ nonce، ثم يصدر توكنات جديدة ويدوّر refresh token.

تسريب توكن وحده لا يكفي لتجديد الجلسة أو لانتحال جهاز آخر.

### 9.4 سياسة الاعتماد التلقائي

إعدادات `androidConnection.zeroTouch`:

| المفتاح | الافتراضي | المعنى |
|---|---|---|
| `enabled` | `true` | تمكين/تعطيل Zero-Touch |
| `mode` | `auto-lan` | `auto-lan` (شبكة خاصة فقط) أو `auto-any` (غير موصى به) أو `manual` |
| `trustProxy` | `false` | الثقة في `X-Forwarded-For` القادم من بوابة معروفة |
| `trustedProxies` | `["127.0.0.1","::1"]` | عناوين البوابة الموثوقة |
| `maxDevicesPerIp` | `5` | حد الأجهزة لكل عنوان خلال 24 ساعة |
| `registrationsPerHourPerIp` | `20` | حد محاولات التسجيل لكل ساعة |
| `accessTokenMinutes` | `60` | عمر توكن الوصول |
| `refreshTokenDays` | `90` | عمر جلسة التجديد |
| `challengeSeconds` | `60` | عمر الـ nonce |

- الطلبات من شبكة خاصة (RFC1918/loopback/link-local) أو عبر بوابة موثوقة تُعتمد تلقائيًا.
- الطلبات من شبكة عامة دون بوابة موثوقة تبقى `pending` وتحتاج اعتماد المدير، ويبقى كود الاقتران متاحًا كبديل.
- الجهاز المعتمد تلقائيًا لا يحصل على أي صلاحية إدارية؛ `scopes` هي `device.data.write`, `device.sync.read`, `device.commands.read` فقط.

### 9.5 الاتصال خارج المنزل

- لا تُعرض لوحة الإدارة ولا قاعدة البيانات للإنترنت مباشرة.
- الطريقة المعتمدة: VPN أو بوابة HTTPS (reverse proxy) تمرر فقط `/api/v1/android/*` و`/health` إلى Backend على الشبكة الخاصة.
- تضبط البوابة عبر `androidConnection.externalBaseUrl` أو `ALALAMIA_ANDROID_EXTERNAL_URL` أو `-PbackendExternalUrl` عند بناء APK.
- عند تفعيل `trustProxy` مع عنوان البوابة، تُعامل الطلبات القادمة منها كموثوقة.
- بدون بوابة، يبقى تسجيل الأجهزة القادمة من الإنترنت بانتظار اعتماد المدير.

### 9.6 حدود الأمان المعروفة

- لا يمكن إثبات أن الطلب صادر من APK الرسمي دون Play Integrity أو سر مشترك داخل APK (ممنوع). لذلك يعتمد النموذج على: شبكة موثوقة، مفتاح جهاز، أقل صلاحية، حظر فوري.
- أول تسجيل (TOFU) على الشبكة المحلية لا يحمل توقيعًا، لأن المفتاح لم يُسجل بعد؛ ما بعده محمي بالتوقيع.
- التوصية الإنتاجية: تفعيل Play Integrity أو تثبيت مفتاح الجهاز عبر المدير قبل السماح بالمزامنة.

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
- Zero-Touch: فتح التطبيق على شبكة Windows ← اعتماد تلقائي ← مزامنة دون أي إدخال.
- Zero-Touch: رفض الجهاز المحظور ومنع تجديد جلسته.
- Zero-Touch: رفض التجديد بتوقيع غير صالح أو nonce معاد استخدامه.

## 11.1 FCM اختياري وآمن — المرحلة العاشرة

- `POST /api/v1/android/devices/push-token` و`DELETE /api/v1/android/devices/push-token` متاحان لجلسة جهاز Android المعتمدة فقط.
- يسجل Windows hash لـ FCM Token فقط، ويستبدل Token السابق للجهاز ويحذفه عند إبطال الجهاز.
- لا توجد مفاتيح Firebase أو `google-services.json`، ولا يوجد إرسال إشعارات أو استدعاء FCM Admin API.
- اختبارات القبول المركزة للمرحلة 11 موجودة في `tests/stage-11-acceptance.test.js`.

**آخر تحديث:** 2026-12-14 (v0.4 — Zero-Touch)

## تنفيذ الأوامر على الهاتف (Command Execution)

المسار الكامل: لوحة التحكم → `ai_commands` → `android_commands` → الهاتف → نتيجة موقعة → تحديث الحالة.

- `GET /api/capabilities` — سجل القدرات المتاحة (هاتف ومتجر وCRM) مع المخاطر والموافقات.
- `POST /api/android/devices/{id}/commands` — إرسال قدرة إلى جهاز محدد `{capability, params}`.
- `GET /api/android/commands` و`GET /api/android/commands/{id}` — متابعة حالة التسليم والنتيجة.
- `POST /api/android/commands/{id}/cancel` — إلغاء أمر لم يبدأ.
- `POST /api/v1/android/devices/command-key` — يصدر مفتاح توقيع لمرة واحدة ويخزنه الهاتف مشفرًا.
- `GET /api/v1/android/commands` — يسحب الهاتف الأوامر الموجعة له فقط.
- `POST /api/v1/android/commands/{id}/ack` — تأكيد الاستلام.
- `POST /api/v1/android/commands/{id}/result` — إرسال النتيجة الفعلية `{status, result, error}`.

الأمان:

- كل أمر يحمل `id`, `deviceId`, `capability`, `paramsHash`, `expiresAt`, `nonce`, و`signature` (HMAC-SHA256 بمفتاح الجهاز).
- الهاتف يتحقق من الجهاز، الانتهاء، تطابق `paramsCanonical` مع `paramsHash`، ثم التوقيع قبل التنفيذ.
- الأوامر عالية الخطورة مثل `device.send_sms` تتطلب موافقة من لوحة التحكم قبل إنشاء أمر الهاتف.
- النجاح لا يُسجل إلا بعد التحقق من شكل النتيجة. النتيجة المكررة idempotent، والأمر المنتهي لا يُسلّم.
- الهاتف لا يعيد تنفيذ أمر بدأ ثم انقطع؛ يسجل `UNCERTAIN_EXECUTION` بدل التكرار.

المزامنة:

- `android_devices.sync_scope` افتراضيًا `own`: يرى الجهاز فقط العملاء الذين تطابق أرقامهم جهات اتصال رفعها هو، ومحادثاتهم ورسائلهم.
- `all` لا يُستخدم إلا بتفعيل صريح من الإدارة عبر «أجهزة Android» ← «السماح بكل البيانات» (`POST /api/android/devices/{id}/sync-scope`). لا تُرسل قاعدة العملاء كاملة لهاتف افتراضيًا.

متطلبات الهاتف:

- `SEND_SMS` صلاحية خطرة يمنحها المستخدم من شاشة التطبيق؛ لا تُطلب تلقائيًا.
- فتح التطبيقات من الخلفية قد يمنعه Android 10+؛ يُسجل `BACKGROUND_START_BLOCKED` بدل الادعاء بالنجاح.
- مهلة فحص الأوامر 30 ثانية عبر `AndroidSyncJobService`، ويمكن تسريعها بزر «فحص أوامر الهاتف الآن».
