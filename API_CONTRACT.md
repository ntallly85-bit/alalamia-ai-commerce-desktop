# عقد API — الإصدار v1

## 1. جسر Laravel

- **Base URL:** `https://alalamia.shop/ai-agent-bridge.php`
- **النقل:** HTTPS فقط، `POST`، `Content-Type: application/json`.
- **الإصدار:** query `v=v1` (افتراضي v1).
- **الحد الأقصى للحجم:** 1 MiB.
- **الاستجابة:** JSON دائمًا.

### التوقيع

كل طلب موقّع بـ HMAC-SHA256. النص القانوني:

```
ALAMIA1
POST
{action}
v1
{timestamp}
{nonce}
{sha256(rawBody)}
```

الترويسات:

| Header | القيمة |
|---|---|
| `X-Alamia-Key-Id` | معرّف المفتاح، مثل `windows-1` |
| `X-Alamia-Timestamp` | Unix seconds (10 أرقام)، مسموح ±300 ثانية |
| `X-Alamia-Nonce` | 16–64 حرفًا hex، يُرفض تكراره |
| `X-Alamia-Signature` | hex HMAC-SHA256 |
| `X-Alamia-Content-SHA256` | sha256 للجسم الخام |
| `X-Alamia-Idempotency-Key` | اختياري، 8–128 حرفًا؛ إعادة الطلب تعيد نفس الاستجابة لمدة 10 دقائق |
| `X-Correlation-Id` | اختياري، يُعاد في الاستجابة |

### الاستجابة الناجحة

```json
{ "ok": true, "data": {}, "meta": { "api_version": "v1", "bridge_version": "1.0.0", "duration_ms": 12, "server_time": "..." }, "correlation_id": "brg_..." }
```

### الأخطاء

```json
{ "ok": false, "error": { "code": "UNAUTHORIZED", "message": "..." }, "correlation_id": "brg_..." }
```

| HTTP | code | المعنى |
|---|---|---|
| 400 | VALIDATION_ERROR | مدخلات غير صالحة |
| 401 | UNAUTHORIZED / TIMESTAMP_EXPIRED | توقيع أو وقت غير صالح |
| 403 | HTTPS_REQUIRED / FORBIDDEN | HTTPS أو webhook |
| 409 | REPLAY_DETECTED | nonce مكرر |
| 413 | PAYLOAD_TOO_LARGE | الجسم كبير |
| 422 | VALIDATION_ERROR | مدخلات العملية |
| 429 | RATE_LIMITED | أكثر من 120 طلبًا/دقيقة لكل مفتاح |
| 500 | INTERNAL_ERROR | خطأ داخلي |
| 501 | IDENTITY_REQUIRED | وظيفة تتطلب هوية |
| 503 | BRIDGE_NOT_CONFIGURED / UPSTREAM_UNAVAILABLE | سر غير مضبوط أو خدمة غير متاحة |

### الإجراءات

| action | المعاملات | يعيد |
|---|---|---|
| `health` | — | app, laravel, php, locale, guest_checkout |
| `capabilities` | — | services, actions |
| `products.search` | `query` (مطلوب), `category`, `brand`, `store`, `attributes`, `limit` 1–20, `max_price`, `currency_code`, `has_variation`, `sort` | `{total, products}` |
| `products.get` | `id` | `{product}` |
| `products.similar` | `id`, `limit` | `{total, products}` |
| `catalog.categories` | — | `{categories}` |
| `catalog.vendors` | `query`, `limit` | `{vendors}` |
| `catalog.brands` | `query`, `limit` | `{brands}` |
| `catalog.offers` | `type`: offers/flash/featured, `query`, `max_price`, `limit` | `{type,total,products}` |
| `cart.create` | — | `{guest_id}` |
| `cart.get` | `guest_id` | `{items,count,subtotal,minimum_order_blocked}` |
| `cart.add` | `guest_id`, `product_id`, `quantity`, `color`, `options`, `variations`, `buy_now` | `{result,cart,minimum_order_blocked}` |
| `cart.update` | `guest_id`, `item_id`, `quantity` | `{result,cart}` |
| `cart.remove` | `guest_id`, `item_id` | `{removed,cart}` |
| `checkout.link` | `guest_id` | `{result,checkout_url,expires_at}` |
| `orders.status` / `orders.get` | `order_id`, `phone` | `{order_id,status,identity_verified,order}` — يرفض 403 إن لم تطابق الهوية |
| `orders.list` | `days` 1–90, `limit` 1–50, `status` | `{orders,total,days}` |
| `sales.summary` | `days` 1–90؛ اختياريًا `from` و`to` بصيغة `YYYY-MM-DD` | `{days,from,to,daily,totals,currency,source}`؛ تُرفض الفترة المعكوسة |
| `crm.customers.insights` | اختياريًا `from`, `to` بصيغة `YYYY-MM-DD` و`limit` حتى 5000 | `{customers,total,from,to,currency,source}`؛ قراءة فقط لمؤشرات العملاء والطلبات والمنتجات والسلال |
| `crm.customers.notification_targets` | `customer_ids` حتى 5000 | `{targets,customer_count,eligible_customer_count,token_count,token_status}`؛ قراءة عدد الرموز المسجلة دون إعادة الرموز أو إرسال |
| `products.low_stock` | `threshold` 0–1000, `limit` 1–50 | `{items,total,threshold}` |
| `products.update` | `id`, `fields` (`name`, `unit_price`, `current_stock`, `status`) | `{updated,product,changed}` |
| `products.archive` | `id` | `{archived,product}` |
| `orders.update_status` | `order_id`, `status` (pending/processing/completed/canceled/returned/failed) | `{updated,order_id,status}` |

`cart.open` استثناء: طلب **GET** بتوكن موقّع قصير العمر، يعيّن جلسة الضيف ثم يحوّل إلى `checkout-details`. لا يحتاج HMAC لأنه رابط يفتح في متصفح العميل.

## 2. واجهة Windows المحلية

- **Base URL:** `http://127.0.0.1:{port}` افتراضيًا 4711.
- **المصادقة:** `Authorization: Bearer <session token>`؛ كلمة المرور scrypt، الجلسات مخزنة كـ SHA-256 في SQLite.
- **الردود:** `{ok:true,data}` أو `{ok:false,error:{code,message}}`.
- **WebSocket:** `/ws?token=...` للأحداث `message.created`, `conversation.updated`, إلخ.
- **المسارات:** `/api/auth/*`, `/api/stats`, `/api/diagnostics`, `/api/conversations*`, `/api/customers*`, `/api/employees*`, `/api/roles`, `/api/channels*`, `/api/ai/*`, `/api/store/*`, `/api/knowledge/*`, `/api/settings/*`, `/api/bridge/*`, `/api/logs`, `/api/reports/summary`, `/api/backups*`, `/api/tasks`, `/health`.
- **محرك التسويق بالذكاء الاصطناعي:** `POST /api/marketing-ai/engine/understand` و`/api/marketing-ai/engine/plans*` لإدارة الخطة والموافقات؛ القراءة تحتاج `customers.view` أو `ai.view`، والكتابة/الاعتماد/التنفيذ تحتاج `ai.manage`. `GET /api/marketing-ai/intelligence` و`/performance` للتحليل، و`POST /api/marketing-ai/optimizer/recommend` للتوصيات فقط. لا يرسل المحرك مباشرة، ويستخدم `marketingTasks`؛ `accepted` لا يعني `delivered`.
- **معاينة الحملات المحلية:** `POST /api/campaigns/preview` يتطلب `customers.view`، ويعيد snapshot للجمهور والنص والمتغيرات والقناة والموعد وبصمة `previewId`؛ لا يحفظ أو يرسل أي رسالة، ولا يمثل اتصالًا بـMeta/WhatsApp.
- **خطة الحملة المحلية:** `POST /api/campaigns/plan` و`POST /api/campaigns/approve` يتطلبان `customers.view`، ويرتبطان بـ`previewId` ويعيدان حالة `planned/pending/approved` فقط؛ لا ينفذان إرسالًا ولا يمثلان موافقة Meta أو جدولة مزود خارجي.
- **Purchase Intelligence:** `POST /api/crm/customer-segments/refresh` و`POST /api/crm/customer-segments/preview` يتطلبان `customers.view`؛ يحدّثان/يقرآن نسخة SQLite المحلية، ويدعمان شرائح VIP والمتكررين وغير النشطين ومشتري المنتج وأصحاب السلال المتروكة وشروط AND/OR. المعاينة تعيد `safePreview: true` وهواتف مموهة، ولا ترسل SMS أو WhatsApp أو FCM.
- **FCM للمتجر – المرحلة الثانية:** `POST /api/notifications/fcm/preview` يحسب الجمهور وعدد العملاء والرموز المسجلة دون كشف الرموز أو الاتصال بـ Firebase. `POST /api/notifications/fcm/plan` يحفظ خطة محلية بحالة `awaiting_approval`، و`POST /api/notifications/fcm/plans/{id}/approve` يعتمد الخطة محليًا، بينما `POST /api/notifications/fcm/plans/{id}/simulate` ينفذ Mock فقط ويعيد `sendAttempted: false`. لا توجد في هذه المرحلة أي عملية إرسال حقيقية أو جدولة إنتاجية.
- **معرفة محلية:** `GET /api/knowledge/documents`, `POST /api/knowledge/documents` (title/kind/content، حد 200KB)، `DELETE /api/knowledge/documents/{id}`؛ الإدارة تتطلب `knowledge.manage`.
- **Webhook WhatsApp:** `GET/POST /webhooks/whatsapp` مع التحقق من `verifyToken` وتوقيع `X-Hub-Signature-256`.
- **التشخيص:** `GET /api/diagnostics` يتطلب `settings.view`، ويعيد حالة قاعدة البيانات والجسر وAI وآخر نسخة احتياطية دون أسرار.
- **التقارير:** `GET /api/reports/summary.csv?days=1..90` يتطلب `reports.view` ويعيد CSV بترميز UTF-8 مع BOM مناسب للعربية.
- **منع التكرار:** الرسالة الواردة التي تحتوي `meta.providerMessageId` سبق حفظه تُعاد كمكررة ولا تُحفظ أو تُرسل لها استجابة AI ثانية.
- **النسخ الاحتياطية:** يحتفظ النظام افتراضيًا بآخر 14 نسخة، ويمكن ضبط العدد في `maintenance.backupKeep`.
- **جلسات سلال الضيوف:** تنظف الصيانة كل ساعة السجلات غير المحدثة بعد مدة `maintenance.cartRetentionDays` (الافتراضي 30 يومًا)، وتحتفظ بالسجلات الحديثة.
- **قاعدة البيانات:** تُسجل الترحيلات المطبقة في `schema_migrations` وتُنفذ مرة واحدة فقط عند بدء التشغيل.
- **TOTP:** `GET /api/auth/totp`, `POST /api/auth/totp/setup`, `POST /api/auth/totp/enable` و`POST /api/auth/totp/disable` تتطلب جلسة مصادقًا عليها. عند تفعيلها يتطلب login حقل `totpCode` من ستة أرقام، ويُخزن السر مشفرًا بمفتاح الجهاز.
- **الجلسات:** `POST /api/auth/sessions/revoke-all` يبطل جميع جلسات الموظف الحالي، بما فيها الجلسة الحالية، ويتطلب تسجيل الدخول من جديد.
- **المرفقات:** `POST /api/attachments/validate` يتطلب `conversations.reply` ويتحقق من الاسم والنوع والامتداد والحجم، بحد أقصى 10MB، قبل أي مسار رفع مستقبلي.
- **إصدارات تعليمات AI:** `GET/POST /api/ai/prompts` و`POST /api/ai/prompts/{version}/activate` تتطلب صلاحيات AI المناسبة، وتحتفظ بآخر 20 إصدارًا مع إمكانية الرجوع.
- **إعدادات AI وبيئات التنفيذ:** `GET/POST /api/ai/providers` و`PATCH/DELETE /api/ai/providers/{id}` لإدارة المزودات، و`GET /api/ai/providers/{id}/models` لاكتشاف النماذج المثبتة فعليًا، و`POST /api/ai/test` لاختبار المزود (`deep` يضيف اختبار استدعاء الأدوات)، و`POST /api/ai/prompts/test` لاختبار التعليمات. `GET /api/ai/environments` يعيد حالة Termux/Android/Windows/SSH/الجسر مع سبب عدم التوفر، و`POST /api/ai/chat` يقبل `environment` (`auto` أو معرّف بيئة). قدرة `worker.termux.project.scan` تنفذ فحص مشروع على عامل Termux معتمد فقط ولا تُنفذ تلقائيًا قبل الموافقة.

- **اتصالات SSH:** `GET/POST /api/ssh/connections` و`PATCH/DELETE /api/ssh/connections/{id}` لإدارة الاتصالات (الاسم، المضيف، المنفذ، المستخدم، نوع المصادقة، التفعيل، السماح بأوامر مخصصة). السر (كلمة المرور أو المفتاح الخاص) يُشفّر قبل التخزين ولا يُعاد في أي استجابة؛ الحقول المعادة هي `hasSecret` و`fingerprint` و`fingerprintTrusted` و`status` فقط. `POST /api/ssh/connections/{id}/test` يختبر TCP ثم المصافحة ثم بصمة المضيف ثم تنفيذ `whoami`، و`POST /api/ssh/connections/{id}/trust` يعتمد البصمة بعد مطابقتها، و`POST /api/ssh/connections/{id}/exec` ينفذ أمرًا من قائمة تشخيص مسموحة (أو أي أمر عند تفعيل `allowCustom` مع `confirm: true`)، و`GET /api/ssh/connections/{id}/runs` يعيد سجل التنفيذ. كل الطرق محمية بـ`ai.view` للقراءة و`ai.manage` للتعديل.
- **قدرات SSH:** `ssh.diagnose` (قراءة فقط، بلا موافقة: `uname -a` و`uptime` و`df -h` و`free -m`) و`ssh.exec` (موافقة إلزامية، بيئة `ssh`). لا يُنفذ أي أمر قبل اعتماد بصمة مفتاح المضيف، وتغيّر البصمة يوقف التنفيذ ويظهر السبب للمسؤول.
- **تسجيل Android الأولي:** `POST /api/v1/android/devices/register` مسار عام للتسجيل الأولي، ويُنشئ الجهاز بحالة `pending` دون إصدار اعتماد تشغيل.
- **رفع بيانات Android:** `POST /api/v1/android/data/batch` بجلسة جهاز معتمدة؛ يقبل `contacts`, `messages`, `calls`, `notifications`، ويستخدم معرّف المصدر معرّفًا فريدًا لكل جهاز لمنع التكرار.
- **إدارة أجهزة Android:** `GET /api/android/devices` و`GET /api/android/devices/{id}` تتطلب `android_devices.view`. ومسارات `approve`, `disable`, `enable`, `revoke` تتطلب `android_devices.manage`.
- **عرض بيانات Android:** `GET /api/android/data/summary` و`GET /api/android/data/{contacts|messages|calls|notifications}` تتطلب `android_data.view` وتدعم `deviceId`, `q`, و`limit`.
- **اعتماد Android:** الموافقة تنشئ اعتمادًا عشوائيًا مستقلًا ويُعرض مرة واحدة في Dashboard. آلية توصيل الاعتماد إلى الجهاز والتحقق من Play Integrity والمزامنة لم تُستكمل بعد.

### رموز أخطاء Windows

`VALIDATION_ERROR`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `RATE_LIMITED`, `UPSTREAM_UNAVAILABLE`, `UPSTREAM_AUTH_ERROR`, `UPSTREAM_TIMEOUT`, `BRIDGE_DISABLED`, `BRIDGE_REPLAY_DETECTED`, `BRIDGE_NOT_CONFIGURED`, `INTERNAL_ERROR`.

## 3. سياسة إعادة المحاولة

- محاولات افتراضية 3، تأخير أسّي 500ms مع jitter.
- يعاد فقط على 408/429/5xx وأخطاء الشبكة.
- `Idempotency-Key` ثابت عبر المحاولات لمنع تكرار عمليات السلة.
- مهلة افتراضية 20 ثانية.
