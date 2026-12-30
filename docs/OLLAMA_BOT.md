# دليل البوت المحلي (Ollama)

هذا الدليل يشرح تشغيل مساعد خدمة العملاء محليًا على جهاز الكمبيوتر باستخدام `qwen2.5:7b`، وكيف تعدّل شخصية البوت وملفات معرفته، والفرق بين وضعي `auto` و`copilot`، وكيف تراجع مسودات الطلبات.

## 1. تعديل شخصية البوت وملفات المعرفة

البوت يقرأ ثلاثة ملفات نصية عادية، ويمكن تعديلها من أي محرر نصوص بدون إعادة تشغيل التطبيق:

| الملف | ماذا تضع فيه |
|---|---|
| `config/system-prompt.md` | شخصية الموظف، اللهجة، الأسلوب، الممنوعات (لا أسعار مخترعة، لا ادّعاء تنفيذ إجراء) |
| `config/knowledge/store-info.md` | اسم المتجر، العملات، الشحن، أوقات العمل، طرق الدفع، أرقام التواصل |
| `config/knowledge/policies.md` | الاسترجاع، الضمان، الدفع عند الاستلام، الخصوصية، متى يُحوّل العميل لموظف |

- اكتب بصيغة Markdown بسيطة (`#` عنوان، `-` بند).
- التعديل يُلتقط تلقائيًا في المحادثة التالية (الملف يُعاد قراءته عند تغيّر وقت التعديل).
- إذا حذفت ملفًا، يتجاهله البوت ويكمل بالبقية.
- لا تضع أسعارًا أو مخزونًا في هذه الملفات؛ الأسعار تُقرأ من المتجر فقط.

## 2. وضعا الرد: `auto` و`copilot`

يُضبط الوضع في `config/default.json` داخل قسم `ai`:

```json
"ai": {
  "replyMode": "auto",
  "messageDebounceMs": 4000,
  "messageDebounceMaxMs": 10000
}
```

- **`auto`**: البوت يرسل الرد للعميل مباشرة بعد التحقق من الأسعار ومنع الهلوسة.
- **`copilot`**: البوت لا يرسل شيئًا؛ يحفظ الرد كمقترح للموظف في لوحة التحكم. الموظف يرسله أو يرفضه.
- **تجميع الرسائل**: إذا أرسل العميل عدة رسائل متتالية، ينتظر البوت 4 ثوانٍ (بحد أقصى 10) ويجمعها في رد واحد. `0` يعطّل التجميع.

### مراجعة الردود المقترحة (copilot)

- `GET /api/ai/replies` — قائمة المقترحات (اختياري `?status=pending`).
- `POST /api/ai/replies/:id/send` — إرسال المقترح كما هو إلى العميل.
- `POST /api/ai/replies/:id/reject` — رفض المقترح (مع `reason` اختياري).

## 3. مسودات الطلبات من المحادثة

عندما يتعذر إتمام الطلب من التطبيق، ينشئ البوت مسودة طلب من المحادثة:

- الأسعار والإجمالي تُحسب من المتجر برمجيًا، ولا تُقبل من النموذج.
- لا تُنشأ مسودة بدون تأكيد العميل الصريح بعد عرض الملخص.
- الدفع عند الاستلام فقط، وممنوع الدفع الإلكتروني داخل المحادثة.
- تُمنع المسودات المكررة بـ`idempotency_key`، ويوجد حد أقصى للمسودات المفتوحة لكل رقم.

### مراجعة المسودات

- `GET /api/order-drafts` — المسودات (اختياري `?status=draft|pending_approval|approved|cancelled`).
- `POST /api/order-drafts/:id/approve` — اعتماد مسودة أكّدها العميل.
- `POST /api/order-drafts/:id/cancel` — إلغاء مسودة (مع `reason`).

### إحصاءات البوت

`GET /api/bot/insights?days=7` يعرض: الأسئلة بلا نتائج، المنتجات النافدة، التحويلات البشرية، وعدد المسودات المنشأة/المؤكدة/المعتمدة/الملغاة.

## 4. تشديد أمان قناة واتساب

- `POST /webhooks/whatsapp` يُرفض بـ403 إذا كانت القناة بلا `appSecret` أو إذا كان التوقيع `x-hub-signature-256` غير صحيح.
- حقول `accessToken` و`verifyToken` و`appSecret` لا تظهر في `GET /api/channels`؛ تُستبدل بـ`hasAccessToken` و`hasVerifyToken` و`hasAppSecret`.
- الأسرار تُشفّر عند الحفظ بـ`security.encryptSecret`، والبيانات القديمة غير المشفرة تُقرأ كما هي وتُشفّر عند أول تحديث.

## 5. تجربة `qwen2.5:7b` على جهاز الكمبيوتر

```bash
# 1) تثبيت Ollama ثم تشغيله
ollama serve

# 2) تنزيل النموذج (نحو 4.7GB)
ollama pull qwen2.5:7b

# 3) التأكد من عمل النموذج
ollama run qwen2.5:7b "قل مرحبا بالعربية فقط"
curl http://127.0.0.1:11434/api/tags
```

ثم من التطبيق:

1. أضف مزودًا من نوع **Ollama** في إعدادات الذكاء الاصطناعي.
2. `Base URL`: `http://127.0.0.1:11434` — `Model`: `qwen2.5:7b`.
3. اضغط «اختبار الاتصال»، ثم فعّل المزود.
4. جرّب من محادثة العميل: «بكم عسل السدر؟» ثم «بدي أطلب» ثم «موظف».

### اختبارات سريعة للتحقق

```bash
node --test tests/ollama-bot-flow.test.js
node --test tests/order-drafts.test.js
node --test tests/message-debouncer.test.js
node --test tests/knowledge-loader.test.js
npm test
```

## 6. ربط واتساب: أين يوضع الربط؟

**الاستقبال يجب أن يكون على السيرفر، والإرسال من الديسكتوب.**

| الجزء | المكان الصحيح | السبب |
|---|---|---|
| استقبال رسائل واتساب (Webhook) | السيرفر: `whatsapp-webhook-relay.php` | Meta تحتاج رابط HTTPS عام + تحقق توقيع `X-Hub-Signature-256`؛ جهاز الموظف غير متاح دائمًا ولا يملك IP عام |
| تخزين الرسائل الواردة | السيرفر (طابور `wa_relay_events`) | لا تُفقد الرسائل إذا كان الديسكتوب مغلقًا |
| توليد الرد (Ollama) | الديسكتوب | النموذج محلي وسريع ولا يستهلك سيرفر الاستضافة |
| إرسال الرد للعميل | الديسكتوب عبر قناة `whatsapp_cloud` | يحتاج `phoneNumberId` و`accessToken` فقط |
| المنتجات والأسعار والطلبات | السيرفر عبر `ai-agent-bridge.php` | مصدر الحقيقة هو المتجر |

### تفعيل جسر الواتساب (على السيرفر)

`whatsapp-webhook-relay.php` منشور لكنه يعيد `503 RELAY_NOT_CONFIGURED` حتى تُنشأ ملفات الإعداد والجداول:

1. أنشئ `~/domains/alalamia.shop/whatsapp-relay-config.php` خارج جذر الويب بصلاحيات `600`، ويعيد مصفوفة تحتوي: `app_secret` (سر تطبيق Meta)، `relay_key_id`، `relay_secret` (32 حرفًا على الأقل)، و`database` بمفاتيح `dsn` و`username` و`password`.
2. أنشئ الجدولين `wa_relay_events` و`wa_relay_nonces` في قاعدة البيانات (الملف لا ينشئها).
3. اضبط Webhook في Meta على: `https://alalamia.shop/whatsapp-webhook-relay.php` مع نفس `app_secret`.

### تفعيل السحب في الديسكتوب

أضف في `config/local.json` (غير مرفوع للمستودع):

```json
"whatsappRelay": {
  "enabled": true,
  "baseUrl": "https://alalamia.shop/whatsapp-webhook-relay.php",
  "keyId": "relay-1",
  "secret": "نفس relay_secret"
}
```

ثم:

- `GET /api/whatsapp/relay/status` — هل الإعداد مكتمل.
- `POST /api/whatsapp/relay/poll` — يسحب حدثًا واحدًا، يمرّره إلى `channelManager.handleInbound`، ثم يؤكد `wa.events.ack` (فشل المعالجة = تأكيد بالفشل ليعيد السيرفر المحاولة).

### ملاحظة عن جسر المتجر

`ai-agent-bridge.php` أصبح الإصدار `1.0.5`: قائمة `capabilities.actions` تُعلن الآن كل الإجراءات المنفّذة فعليًا (`orders.cancel`, `orders.confirm_cod`, `cart.add_bundle`, `payment.receipt_status`, `products.related`). لا تعتمد على هذه القائمة لتقييد الاستدعاءات، فهي للاكتشاف فقط.

## 7. بيانات الربط مع Meta عند إضافة قناة واتساب

عند اختيار النوع `whatsapp_cloud` في «القنوات ← إضافة قناة» تُطلب هذه الحقول:

| الحقل | إلزامي | من أين في Meta for Developers | الغرض |
|---|---|---|---|
| WABA ID | مستحسن | WhatsApp ← API Setup ← WhatsApp Business Account ID | إدارة القوالب والحساب، ويُقرأ اسمه في «اختبار» القناة |
| Phone Number ID | **نعم** | WhatsApp ← API Setup ← Phone number ID | كل نداءات الإرسال |
| الرقم المعروض | لا | API Setup | للعرض فقط في الواجهة |
| Access Token | **نعم** | API Setup (توكن مؤقت) أو System User (دائم) | التصريح في `Authorization: Bearer` |
| Verify Token | مستحسن | نص سري تختاره أنت | التحقق من الويب هوك عند إضافته في Meta |
| App Secret | مستحسن | App settings ← Basic ← App secret | رفض أي ويب هوك غير موقّع (403) |
| إصدار Graph API | لا | — | افتراضي `v20.0`، ويُستخدم في الاختبار والإرسال |

- الحفظ بلا `Phone Number ID` أو `Access Token` يُرفض برسالة عربية تسمّي الحقل الناقص.
- الأسرار (`Access Token` و`Verify Token` و`App Secret`) تُشفّر قبل التخزين، ولا تعود في `GET /api/channels` (يظهر `hasAccessToken`/`hasVerifyToken`/`hasAppSecret` فقط).
- في التعديل: اترك حقل السر فارغًا للإبقاء على القيمة المحفوظة.
- عند نقص `Verify Token` أو `App Secret` أو `WABA ID` تظهر شارة «بيانات Meta ناقصة» في جدول القنوات مع قائمة التنبيهات.
- زر «اختبار» يقرأ `verified_name` و`display_phone_number` و`quality_rating` من Graph API، ويقرأ اسم WABA إن كان WABA ID مضبوطًا.

## 9. قوالب واتساب التسويقية (تكامل ميتا)

القوالب **تُنشأ وتُعتمد في Meta** (WhatsApp Manager ← Message templates)، والتطبيق يقرأها ويرسلها فقط.

- في «القنوات» تظهر بطاقة **قوالب واتساب التسويقية** لكل قناة `whatsapp_cloud`:
  «جلب القوالب من ميتا» يقرأ `{WABA_ID}/message_templates` (يتطلب WABA ID + Access Token)، ويعرض الاسم والحالة واللغة والتصنيف والجودة.
- «إرسال تجريبي» يرسل **قالبًا معتمدًا فقط** بنوع `template` مع معاملات `body` (سطر لكل متغيّر)، ويرفض أي نص حر أو قالب غير معتمد.
- المسارات: `GET /api/channels/:id/templates` و`POST /api/channels/:id/templates/send` بصلاحية `channels.manage`.
- الحدود: القوالب التسويقية تخضع لسياسة ميتا وموافقة العميل (opt‑in)، وجودة الرقم تحدد سرعة الإرسال؛ لا يرسل التطبيق حملة نصية حرة على واتساب.

## 10. Conversions API — أحداث المتجر إلى ميتا

- الصفحة: **تكامل ميتا CAPI** في لوحة التحكم (صلاحية `settings.view`).
- الإعداد: Pixel / Dataset ID + Access Token (يُشفّر بـAES-256-GCM ولا يعود للواجهة) + Test Event Code اختياري + إصدار Graph.
- الإرسال: `POST /api/meta/capi/events` بجسم `{ eventName, userData:{email,phone,externalId,clientIp}, customData:{value,currency}, eventId }`.
  - البريد والهاتف والمعرّف الخارجي تُجزّأ SHA-256 قبل الإرسال (شرط ميتا)، والرقم يُطبّع دوليًا بلا `+` أو `00`.
  - يلزم معرّف مستخدم واحد على الأقل؛ ويُرفض أي حدث بدون تفعيل أو باسم غير صالح.
  - `event_id` يمنع التكرار: نفس المعرّف المُرسل سابقًا لا يُرسل مرة أخرى.
- السجل: كل محاولة تُكتب في `meta_capi_events` (sent / failed / unknown) وتظهر في الصفحة، والنتيجة غير المؤكدة لا تُعاد تلقائيًا.
- للإنتاج: أنشئ System User Token دائمًا، وابدأ بـTest Event Code حتى تتحقق من وصول الأحداث في Events Manager ← Test Events.
- ترحيل قاعدة البيانات 32 يضيف `meta_capi_settings` و`meta_capi_events`.

## 11. إعلانات ميتا (قراءة فقط)

- الصفحة: **إعلانات ميتا** (صلاحية `settings.view`).
- الإعداد: معرّف الحساب الإعلاني (يُطبّع إلى `act_…`) + Access Token بصلاحية `ads_read` (يُشفّر ولا يعود للواجهة) + إصدار Graph.
- المسارات: `GET/POST /api/meta/ads/settings`، `GET /api/meta/ads/insights?since&until&level=campaign`، `GET /api/meta/ads/campaigns`.
- ما يُعرض: الإنفاق، الظهور، النقرات، CTR، CPC، CPM، الوصول، وعدد الشراء لكل حملة، مع إجماليات للفترة، وقائمة الحملات مع حالتها وميزانيتها اليومية (محوّلة من السنتات).
- **لا كتابة:** لا إنشاء حملات ولا تعديل ميزانيات ولا تغيير حالات — القراءة فقط حتى تُراجع الأرقام وتقرر التوسّع.
- ترحيل قاعدة البيانات 33 يضيف `meta_ads_settings`.

## 12. عملاء Meta Lead Ads

- **الاستقبال على السيرفر:** `https://alalamia.shop/leadads-webhook.php`
  - `GET` يتحقق من `hub.verify_token` ويعيد `hub.challenge`.
  - `POST` يرفض 403 عند غياب أو خطأ `X-Hub-Signature-256` (HMAC‑SHA256 بـApp Secret)، ويقبل فقط حقول `leadgen`.
  - يجلب تفاصيل العميل من Graph `/{leadgen_id}` بـPage Access Token، ويخزّنها في جدول `meta_lead_events` بقاعدة المنصة `u581192920_Ai` (منع تكرار بـ`leadgen_id`).
- **الإعداد:** املأ `~/domains/alalamia.shop/alalamia-leadads-config.php` (صلاحيات 600، خارج `public_html`):
  `verify_token` (نص تختاره وتضعه في ميتا)، `app_secret`، `page_access_token` بصلاحية `leads_retrieval`، و`graph_version`.
  حتى تُملأ تعيد الصفحة `503` برمز واضح (`LEADADS_VERIFY_TOKEN_MISSING` / `LEADADS_APP_SECRET_MISSING`).
- **في ميتا:** App ← Webhooks ← Page ← اشترك في `leadgen`، وضع نفس Verify Token.
- **في التطبيق:** صفحة **عملاء ميتا المحتملون** تقرأ `GET /api/meta/leads` (عبر الجسر v1.0.9 `meta.leads.list`)، تعرض الاسم والهاتف والبريد والنموذج والحالة، وتنبّه إذا لم يُنشأ الجدول بعد.
- **الحالة:** `ready` = جُلب التفاصيل، `pending` = وصل الإشعار لكن Graph لم يُرجع التفاصيل (راجع Page Token وصلاحية `leads_retrieval`).
- **المتابعة:** أزرار «تواصلت / تم التحويل / تجاهل» تحدّث الحالة في قاعدة المنصة عبر `POST /api/meta/leads/:id/status` (جسر 1.0.9، إجراء `meta.leads.mark`، الحالات المسموحة `new|contacted|converted|ignored`).

## 13. السحب التلقائي لرسائل واتساب (Relay Poller)

- خدمة `relay-poller` تسحب من الجسر دوريًا كل **20 ثانية** (دفعة حتى 5 أحداث) وتتوقف عند أول دورة فارغة.
- المسارات: `GET /api/whatsapp/relay/poller` (الحالة)، `POST /api/whatsapp/relay/poller/start`، `POST /api/whatsapp/relay/poller/stop` بصلاحية `channels.manage`.
- أزرار التشغيل/الإيقاف في صفحة واتساب تُظهر عدد الدورات والرسائل المعالَجة وآخر خطأ.
- يُغلق تلقائيًا عند إيقاف التطبيق (`services.relayPoller.close()`)، ويُرفض التشغيل إن كان الجسر غير مهيأ (baseUrl/keyId/secret).

## 8. ملاحظات

- لا يحتاج البوت اتصالًا بالإنترنت إلا للمتجر وواتساب؛ النموذج يعمل محليًا.
- إذا كان الجهاز ضعيفًا، جرّب `qwen2.5:3b` أو قلّل `maxContextMessages` في الإعدادات.
- راجع `SECURITY.md` قبل ربط قناة واتساب حقيقية.
