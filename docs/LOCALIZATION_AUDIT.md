# تقرير فحص التوطين (`docs/LOCALIZATION_AUDIT.md`)

> **تاريخ الفحص:** 2026-12-28
> **المشروع:** `alalamia-ai-commerce-desktop`
> **الحالة:** مرحلة 0 — فحص فقط قبل أي كود (التزامًا بالشرط الإلزامي)

---

## 1. كيف يُبنى System Prompt في محرك AI حاليًا؟
- **الملف والدالة:** `src/ai-engine/agent.js:98` — `buildSystemPrompt({ conversation, ground, userText })`
- **كيف تُحقن التعليمات:** يجمّع النص بالترتيب التالي:
  1. `SYSTEM_PROMPT` الثابت.
  2. التعليمات الإضافية النشطة من الإدارة (`admin.getActiveAiPrompt?.()`).
  3. سطر الشخصية (`admin.getAiPersona?.()`):
     ```js
     `إعدادات الشخصية: اللغة العربية، اللهجة ${persona.dialect || 'fusha'}، الأسلوب ${persona.tone || 'professional'}، مستوى التفصيل ${persona.verbosity || 'concise'}.`
     ```
  4. تعليمات وكيل خدمة العملاء (`commandCenter.agents()`).
  5. نتائج قاعدة المعرفة المحلية (`store.searchLocalKnowledge`).
  6. اسم العميل وذاكرة العميل (`customerMemory.buildPromptContext`).
  7. قواعد `recommend_products` + `ground.facts` + `FINAL_RULES`.
- **الفجوة:** `buildSystemPrompt` **لا يستدعي** `localization.buildDialectInstruction()` ولا `customer_preferences.preferred_dialect`، كما أن قائمة اللهجات المسموحة في `src/backend/services/admin.js:299` هي فقط `['fusha', 'gulf', 'egyptian', 'levantine']` (لا تشمل `sanaani` أو `adeni` بعد!).

---

## 2. هل هناك دعم `lexicon` أو قوائم لهجات جاهزة؟
- **نعم، كـ constants داخل الكود فقط (غير مخزّنة في قاعدة البيانات):**
  - `DIALECT_PROMPTS` في `src/channels/whatsapp/localization.js:6` (`sanaani`, `adeni`, `gulf`, `egyptian`, `fusha`).
  - `LOCAL_LEXICON` في `src/channels/whatsapp/localization.js:14` (20 مفردة محلية مثل `اشتي`, `شتي`, `بشكم`, `ذلحين`, `ماشي`, `راعي`, `الكريمي`, `الأمقي`, `جوالي`).
- **الفجوة:** لا يوجد جدول `arabic_dialects` في SQLite، ولا API/UI لإدارة اللهجات والمعاجم ديناميكيًا، ولا اكتشاف تلقائي للهجة العميل من رسائله وحفظها في `customer_preferences.preferred_dialect`.

---

## 3. كيف تُخزَّن/تُدار بوابات الدفع حاليًا؟
- **لا يوجد جدول باسم `payment_methods` في SQLite.**
- تُخزَّن إعدادات البوابات المحلية داخل `settings` تحت مفتاح `whatsapp.engine.settings` → `payments.gateways` (`src/channels/whatsapp/settings.js`):
  - `kuraimi` (الكريمي / حاسب)
  - `amqi` (الأمقي)
  - `jawali` (جوالي / الجوال)
  - `bank` (تحويل بنكي)
- تُخزَّن إيصالات الدفع المرفوعة في جدول `wa_payment_receipts` (Migration 38).
- **الفجوة:** لا توجد واجهة CRUD مستقلة لبوابات الدفع أو جدول مخصص لها إن كان مطلوبًا.

---

## 4. حالة `src/channels/whatsapp/experience-ai.js` وربط اللهجات
- `experience-ai.js:206` يعيد `preferredDialect: row.preferred_dialect` من جدول `customer_preferences`، لكنه **لا يكتشف اللهجة ولا يحدّث `preferred_dialect` تلقائيًا**.
- الدوال التي يجب ربط اللهجات بها:
  - `normalizeArabic(text)` — لتوحيد النص قبل مطابقة مفردات اللهجة.
  - `rebuildCustomerPreferences(phone)` — لحفظ `preferred_dialect` الأكثر استخدامًا للعميل.
  - دالة جديدة (مثل `detectDialect(text)`) لاكتشاف اللهجة من رسائل العميل وربطها بـ `buildSystemPrompt`.

---

## 5. حالة `src/channels/whatsapp/localization.js` الحالي
| المكوّن | المنفّذ حاليًا | الناقص |
|---|---|---|
| `DIALECT_PROMPTS` + `LOCAL_LEXICON` | موجود كثوابت داخل الملف | نقله/مزامنته مع جدول `arabic_dialects` + API/UI + حقنه في `agent.js:buildSystemPrompt` |
| `normalizeDialectTerms(text)` | يستخرج تلميحات فقط (`hints`) | لا يعيد نصًا مطبّعًا فعليًا (معجم → فصحى) ولا يكتشف اسم اللهجة |
| `getPaymentInstructions(gatewayKey)` | يبني رسالة التعليمات وزر `أرسلت الإيصال` | غير مربوط بإرسال قالب Meta الفعلي أو لوحة إدارة حسابات البوابات |
| `submitPaymentReceipt` | يستخرج المبلغ والمرجع بـ regex ويحفظ في `wa_payment_receipts` | لا ينزّل الصورة من Meta ولا يشغّل محرك OCR فعلي |
| `reviewPaymentReceipt` | يعتمد/يرفض الإيصال وينادي `payment.receipt_status` | الجسر `alamia_payment_receipt_status` placeholder لا يحدّث جدول Laravel فعليًا |
| `requestOrderVerificationCall` | يحفظ في `wa_call_verifications` ويرسل قالب `urgent_order_verify` | لا يدعم ربط Calling API الفعلي بعد |

---

## 6. Endpoints في `bridge/ai-agent-bridge.php` للدفع أو الطلبات الكبيرة
- `payment.receipt_status` (سطر `765`، الدالة `alamia_payment_receipt_status` سطر `817`): **موجود كـ stub** ويعيد `ok: true` مع البيانات المرسلة، لكنه لا يغيّر `payment_status` في قاعدة بيانات Laravel بعد.
- `orders.list` / `orders.get` تُرجع حقلي `payment_status` و `payment_method` (أسطر `1412`, `1419`, `1520`, `1522`, `1554`).
- **لا يوجد** Endpoint في الجسر مخصص للطلبات الكبيرة (`high_value` / `orders.verify_call`).

---

## 7. هل يستقبل Webhook الرسائل من نوع `image`؟ وأين يُعالج؟
- **نعم:**
  - `src/channels/whatsapp/webhook.js` يحلل `msg.type === 'image'` ويستخرج `mediaId` و `mimeType` و `caption`.
  - `src/channels/whatsapp/index.js` (`preProcessInbound`) يعترض الصورة إذا احتوى الـ `caption` على كلمات (`ايصال|إيصال|تحويل|حوالة|كريمي|امقي|أمقي|جوالي`)، ويستدعي `localization.submitPaymentReceipt`.
- **الفجوة:**
  1. إذا أرسل العميل صورة الإيصال **بدون `caption`** (بعد ضغط زر `أرسلت الإيصال`)، لا يوجد تتبع لحالة انتظار إيصال (`awaiting_receipt`) في المحادثة لالتقاط الصورة تلقائيًا.
  2. لا يتم تنزيل الصورة عبر `sender.downloadMedia(channel, mediaId)` ولا تمريرها لمحرك OCR قبل الحفظ.
