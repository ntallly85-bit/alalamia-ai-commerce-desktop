# خطة تحويل قناة WhatsApp Business Platform إلى محرك بيع وذكاء (`WHATSAPP_PLAN.md`)

> جميع المراحل مبنية كامتداد غير هدّام (Non-breaking) فوق `ChannelManager` و `src/channels/whatsapp/`.
> كل ميزة محمية بـ Feature Flag وإعدادات قابلة للتفعيل/التعطيل من لوحة التحكم.

---

## المرحلة 0 — الفحص (مكتملة ✅)
- إخراج `WHATSAPP_AUDIT.md` بالمخططات والجداول والفجوات.
- إخراج `WHATSAPP_PLAN.md`.

---

## المرحلة 1 — الأساس والأمان والامتثال
**الهدف:** بناء طبقة WhatsApp حديثة وآمنة تحترم سياسات Meta (توقيع، نافذة 24 ساعة، Opt-in/Opt-out، قوالب، وسائط، أزرار تفاعلية).

- **الملفات الجديدة / المعدّلة:**
  - `src/channels/whatsapp/index.js` — نقطة تجميع خدمات واتساب (WhatsApp Engine).
  - `src/channels/whatsapp/webhook.js` — محلل كامل لـ Webhook (`text`, `interactive`, `button`, `audio`, `image`, `statuses`).
  - `src/channels/whatsapp/sender.js` — مرسل Cloud API (text, template, interactive buttons/list, media image/audio, downloadMedia).
  - `src/channels/whatsapp/compliance.js` — التحقق من نافذة 24 ساعة، Opt-in/Opt-out، اعتراض كلمات «إيقاف/stop/إلغاء الاشتراك».
  - `src/channels/whatsapp/settings.js` — إعدادات موحدة لكل ميزات واتساب (Feature Flags + القيم) مخزنة في `settings` تحت `whatsapp.engine.*`.
  - تعديل `src/backend/server.js` — تشديد التحقق من `X-Hub-Signature-256` (إلزامي عند التفعيل أو ضبط `appSecret`) + ربط `webhook.js` + إضافة `/api/whatsapp/*`.
  - تعديل `src/channels/manager.js` — دعم تمرير الرسائل التفاعلية والوسائط والـ opt-out والـ sentiment والـ routing دون كسر المسار الحالي.
- **جداول SQLite (Migration 35):**
  - `whatsapp_opt_ins` (الهاتف، الحالة، المصدر، الوقت).
  - `whatsapp_message_events` (تتبع sent/delivered/read/failed والنقر على الأزرار).
  - `whatsapp_settings_audit` (اختياري عبر logs).
  - إضافة عمود `sentiment` إلى `messages` و `last_inbound_at` إلى `conversations`.
- **القوالب المطلوبة من Meta:** موثقة في `WHATSAPP_TEMPLATES.md`.

---

## المرحلة 2 — Sales Core (الأولوية 1)
- **الملفات:** `src/channels/whatsapp/sales-core.js` + توسيع `bridge/ai-agent-bridge.php`.
- **الميزات:**
  1. **استرجاع السلات المتروكة:** Scheduler دوري يفحص `abandoned_carts`، يرسل قالب `abandoned_cart_recovery` مع زر إكمال، يتتبع الفتح/النقر، يوقف تلقائيًا عند الشراء/opt-out.
  2. **Upsell / Cross-sell:** اقتراح مكمّلات داخل AI وإرسال Quick Reply Buttons (≤3)، إضافة تلقائية للسلة عند النقر.
  3. **Bundles:** إدارة الحزم في اللوحة، إرسال رسالة تفاعلية، إضافة كل منتجات الحزمة بضغطة.
  4. **Flash Sales:** إدارة عروض مؤقتة (منتجات، خصم، وقت، حد أقصى)، إيقاف تلقائي عند الانتهاء أو نفاد المخزون، قالب `flash_sale_alert`.
  5. **تأكيد COD لليمن:** عند طلب COD، قالب Utility بزرّي تأكيد/إلغاء، تذكير واحد، عند الإلغاء تحرير المخزون وإبلاغ الجسر (`orders.cancel` / `POST /orders/{id}/cancel`).
  6. **برنامج الولاء:** منح نقاط عند كل طلب، إشعار Utility بالرصيد، استبدال بخصم.
  7. **الإحالة (`ref_<hash>`):** توليد كود فريد، تتبع عبر Webhook، مكافأة عند أول طلب للمُحال.
- **جداول SQLite (Migration 36):**
  - `wa_bundles`, `wa_flash_sales`, `wa_cod_confirmations`, `loyalty_points`, `wa_referrals`, `wa_referral_codes`.
- **Endpoints الجديدة في الجسر (`bridge/ai-agent-bridge.php`):**
  - `orders.cancel`, `orders.confirm_cod`, `products.related`, `cart.add_bundle`, `payment.receipt_status`.
- **القوالب:** `abandoned_cart_recovery`, `cod_order_confirm`, `cod_order_reminder`, `flash_sale_alert`, `loyalty_points_update`, `referral_reward`.

---

## المرحلة 3 — Experience & AI (الأولوية 2)
- **الملفات:** `src/channels/whatsapp/experience-ai.js`.
- **الميزات:**
  1. **رسائل صوتية عربية (STT/TTS):** تنزيل `type=audio` → Whisper (محلي أو OpenAI) → AI → رد نصي أو صوتي (`edge-tts`/OpenAI TTS).
  2. **Visual Search:** `type=image` → Vision (GPT-4V/LLaVA/CLIP adapter) → بحث كتالوج → إرسال 3-5 منتجات كبطاقات.
  3. **Sentiment & Escalation:** تحليل نبرة كل رسالة، حفظ `sentiment` في `messages`، تصعيد فوري لموظف وتنبيه `⚠️ عميل غاضب` عند السلبية المتكررة أو كلمات التصعيد.
  4. **Self-Learning FAQ:** رصد الأسئلة المتكررة (تشابه >0.85) → حفظ في `faq_candidates` → مراجعة وموافقة المالك → نقل إلى `knowledge_documents` و `faq_cache`.
  5. **Personalization:** بعد 3 طلبات بناء ملف `customer_preferences` تلقائيًا واستخدامه في Upsell والبحث والحملات.
  6. **التفاوض الذكي المحدود:** سقف خصم قابل للضبط (افتراضي 10%)، عدد محاولات، كلمات محفّزة، وتحويل لموظف عند تجاوز السقف.
- **جداول SQLite (Migration 37):**
  - `faq_candidates`, `customer_preferences`, `wa_negotiation_sessions`.

---

## المرحلة 4 — Operations & Localization (الأولوية 3 و 4)
- **الملفات:** `src/channels/whatsapp/operations.js`, `src/channels/whatsapp/localization.js`.
- **الميزات:**
  1. **Segmentation:** جدول `customer_segments` بتصنيف تلقائي (`VIP`, `inactive_30d`, `new`, `abandoned_cart`) + إطلاق حملة قالبية لكل شريحة.
  2. **Routing:** جدول `agents` + إسناد لأقل الموظفين انشغالًا + لوحة «محادثات بانتظار > 5 دقائق» بتمييز أحمر.
  3. **A/B Testing:** جدول `template_experiments` بتوزيع 50/50 وحساب التحويل تلقائيًا وإظهار الفائز.
  4. **Analytics Dashboard:** معدل التحويل، AOV، زمن الاستجابة، أفضل المنتجات والقوالب، رسوم بيانية بسيطة (CSS/SVG)، وتصدير CSV.
  5. **اللهجات العربية:** System Prompt + Lexicon محلي يفهم صنعاء / عدن / خليجي / مصري.
  6. **بوابات الدفع المحلية:** قوالب للكريمي، الأمقي، الجوال، تحويل بنكي + زر «أرسلت الإيصال» → رفع صورة → OCR adapter → تأكيد الطلب.
  7. **WhatsApp Business Calling:** للطلبات الكبيرة فوق حد مالي قابل للضبط، إطلاق تحقق/قالب مُلحّ مع سجل مكالمات.
- **جداول SQLite (Migration 38):**
  - `customer_segments`, `agents`, `template_experiments`, `template_experiment_events`, `wa_payment_receipts`, `wa_call_verifications`.
- **واجهة لوحة التحكم:**
  - إضافة تبويب متكامل **«محرك واتساب»** في `src/dashboard/` (الإعدادات/الميزات، COD، الحزم، العروض الخاطفة، الولاء والإحالة، FAQ المرشحة، الشرائح، A/B، الموظفين والـ SLA، الإيصالات، التحليلات وتصدير CSV).

---

## المرحلة 5 — الاختبارات والتوثيق
- **الوثائق النهائية:**
  - `WHATSAPP_FEATURES.md`
  - `WHATSAPP_TEMPLATES.md` (بصيغة JSON جاهزة للنشر على Meta Business Manager)
  - `WHATSAPP_IMPLEMENTATION.md`
- **الاختبارات الآلية (`node --test`):**
  - `tests/whatsapp-engine.test.js` (Mock Webhook Payloads، توقيع `X-Hub-Signature-256`، نافذة 24 ساعة، Opt-out، الأزرار التفاعلية، COD إلغاء/تأكيد، الولاء، الإحالة، Sentiment & Escalation، Self-Learning FAQ، التفاوض المحدود، Segmentation، Routing، A/B، اللهجات، إيصالات الدفع، CSV export).
- التحقق من عدم كسر أي اختبار حالي.
