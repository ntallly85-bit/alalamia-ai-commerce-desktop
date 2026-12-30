# مراجعة الأمان لمحرك WhatsApp (`WHATSAPP_SECURITY_REVIEW.md`)

> **تاريخ المراجعة:** 2026-12-28

---

## أ) القيمة الافتراضية لـ `requireWebhookSignature`
- **المصدر:** `src/channels/whatsapp/settings.js:3-9`
```js
const DEFAULT_WHATSAPP_SETTINGS = {
  security: {
    requireWebhookSignature: true,
    enforce24HourWindow: true,
    requireOptInForMarketing: true,
    stopKeywords: ['إيقاف', 'ايقاف', 'توقف', 'stop', 'unsubscribe', 'الغاء الاشتراك', 'إلغاء الاشتراك']
  },
```
- **الجواب:** نعم، القيمة الافتراضية هي `true` (fail-closed).

---

## ب) مصدر مفتاح التشفير
- **المصدر:** `src/backend/security.js:61-72` (`loadMachineKey(dataDir)`)
- يُخزَّن المفتاح (32 بايت عشوائي لـ AES-256-GCM) في ملف خارج قاعدة البيانات:
  `data/.machine.key` بصلاحيات `mode: 0o600` (لا يُخزَّن داخل SQLite).
- يستخدم `security.encryptSecret` / `security.decryptSecret` صيغة `v1:<iv>:<authTag>:<ciphertext>`، وتُلفّ الحقول الحساسة في `channels.config` ببادئة `enc:` لتصبح `enc:v1:...`.

---

## ج) تغطية فك التشفير (`FROM channels` / `SELECT config` / `channel.config`)

| الموقع | نوع العملية | يمر عبر `decryptChannelSecrets`؟ |
|---|---|---|
| `src/backend/services/channels.js:47` (`migrateChannelSecrets`) | `SELECT id, config FROM channels` | ✅ يشفّر الحقول غير المشفّرة (`enc:v1:...`) بشكل idempotent |
| `src/backend/services/channels.js:66` (`listChannels`) | `SELECT * FROM channels` | ✅ نعم (`decryptChannelSecrets(safeJson(row.config), key)`) |
| `src/backend/services/channels.js:107` (`updateChannel`) | `SELECT * FROM channels` + `UPDATE` | ✅ يعيد تشفير `patch.config` عبر `encryptChannelSecrets` ويحتفظ بالمشفر إذا لم يُمرّر `patch.config` |
| `src/backend/services/channels.js:121, 126, 131` | حذف / إضافة حساب | ✅ لا يقرأ ولا يعرض `config` |
| `src/backend/services/channels.js:158, 201` | `testChannel`, `sendWhatsAppCloud` | ✅ يستقبل كائن قناة من `getChannel()` المفكوك مسبقًا |
| `src/backend/server.js:790, 804-806` | `/webhooks/whatsapp` | ✅ يستدعي `findWhatsAppChannel()` → `listChannels()` (مفكوك) |
| `src/backend/services/channel-adapters.js:193-195, 353-377` | `WhatsAppAdapter` | ✅ يستدعي `this.channels.listChannels()` (مفكوك) |
| `src/backend/services/admin.js:228` | إحصائيات | ✅ يعد المحادثات فقط ولا يقرأ `config` |
| `src/backend/services/messaging.js:347` | إحصائيات | ✅ يعد القنوات النشطة فقط (`COUNT(*)`) |

---

## د) `GET /webhooks/whatsapp` (`hub.verify_token`)
- **المصدر:** `src/backend/server.js:787-796`
```js
route('GET', /^\/webhooks\/whatsapp$/, null, ({ query, res }) => {
  const channel = findWhatsAppChannel(query.get('phone_number_id'));
  const challenge = query.get('hub.challenge') || '';
  if (query.get('hub.mode') === 'subscribe' && channel && channel.config?.verifyToken === query.get('hub.verify_token')) {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(challenge);
    return undefined;
  }
  throw new AppError(ERROR_CODES.FORBIDDEN, 'فشل التحقق من Webhook', 403);
});
```
- **verify_token خاطئ:** يُرفض بـ `403`.
- **عدم تسريب التوكن في السجل:** `handleError` يمرّر `req.url` عبر `redactUrl()` قبل تسجيل `path` في `logs.warn` / `logs.error` (ويستبدل `hub.verify_token` و `access_token` و `token` و `secret` بـ `[REDACTED]`). تم التحقق آليًا في `tests/whatsapp-security.test.js`.

---

## هـ) حالة حافة `waEngine = null`
- **قبل الإصلاح:**
  `const requireSig = waEngine ? waEngine.settings.get().security.requireWebhookSignature !== false : Boolean(channel.config?.appSecret);`
  كانت تسمح بمرور الطلب إذا كان `waEngine === null` و `appSecret` غير مضبوط.
- **بعد الإصلاح (`src/backend/server.js:804`):**
  `const requireSig = waEngine ? waEngine.settings.get().security.requireWebhookSignature !== false : true;`
  **fail-closed** دائمًا حتى لو كان `waEngine === null`. تم إضافة اختبار آلي مخصص في `tests/whatsapp-security.test.js`.

---

## و) جرد جميع مسارات `/webhooks/*` في `src/backend/server.js`

| المسار | التحقق | الحالة |
|---|---|---|
| `POST /webhooks/cart-abandoned` | `verifyBridgeWebhook` (HMAC-SHA256 `ALAMIA1` + timestamp ±300s + nonce anti-replay) | ✅ fail-closed |
| `POST /webhooks/order-placed` | `verifyBridgeWebhook` (HMAC-SHA256 `ALAMIA1` + timestamp ±300s + nonce anti-replay) | ✅ fail-closed |
| `GET /webhooks/whatsapp` | مقارنة `hub.mode === 'subscribe'` و `hub.verify_token` مع `channel.config.verifyToken` + `redactUrl` | ✅ fail-closed |
| `POST /webhooks/whatsapp` | `X-Hub-Signature-256` عبر `verifyWebhookSignature` (`safeEqual`) و `requireSig = true` افتراضيًا | ✅ fail-closed |
