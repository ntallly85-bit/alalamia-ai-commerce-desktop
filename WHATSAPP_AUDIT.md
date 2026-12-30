# تقرير فحص قناة WhatsApp Business Platform (`WHATSAPP_AUDIT.md`)

> **تاريخ الفحص:** 2026-12-28
> **المشروع:** `alalamia-ai-commerce-desktop` (الإصدار `1.2.0`)
> **الحالة:** مرحلة 0 — فحص فقط دون أي تعديل على الكود

---

## 1. شجرة ملفات WhatsApp والمعالجات والجسر

```text
alalamia-ai-commerce-desktop/
├── src/
│   ├── channels/
│   │   └── manager.js                  # ChannelManager (handleInbound, sendFromEmployee)
│   ├── backend/
│   │   ├── index.js                    # Composition root (ربط الخدمات وبدء الخادم)
│   │   ├── server.js                   # HTTP + WebSocket API & /webhooks/whatsapp
│   │   ├── db.js                       # SQLite (better-sqlite3 مع fallback إلى sql.js) — 34 migration
│   │   ├── background.js               # مهام الخلفية
│   │   └── services/
│   │       ├── channels.js             # CRUD القنوات + إرسال نص WhatsApp Cloud + التحقق من التوقيع + parseWhatsAppWebhook
│   │       ├── channel-adapters.js     # WhatsAppAdapter / FirebaseAdapter / SmsAdapter (دعم template و free_text و Android Accessibility)
│   │       ├── messaging.js            # Customers / Conversations / Messages / Handoff / Simulator
│   │       ├── templates.js            # CRUD جدول message_templates
│   │       ├── store-orders.js         # Orders Inbox المحلي (store_orders)
│   │       ├── store.js                # عميل المتجر فوق BridgeClient
│   │       ├── purchase-segments.js    # شرائح الشراء (store_customer_insights)
│   │       ├── audience.js             # Audience Snapshots & Groups
│   │       ├── marketing-tasks.js      # تنفيذ المهام التسويقية
│   │       ├── quick-send.js           # الإرسال السريع
│   │       ├── scheduler.js            # المجدول الدائم (scheduler_tasks)
│   │       └── execution-engine.js     # محرك التنفيذ (execution_jobs)
│   ├── campaigns/
│   │   ├── index.js
│   │   ├── cart-recovery.js            # خدمة استرجاع السلات المتروكة (موجودة كـ backend فقط)
│   │   ├── consent-store.js            # الموافقة التسويقية (cart_marketing_consent)
│   │   └── rate-limiter.js             # حد الإرسال اليومي (cart_rate_limits)
│   ├── ai-engine/
│   │   ├── agent.js                    # وكيل AI مع grounding و verifyReplyText و faqCache و customerMemory
│   │   ├── providers.js                # OllamaProvider و OpenAICompatibleProvider (نص فقط حاليًا)
│   │   ├── tools.js                    # أدوات AI (search_products, cart, checkout, handoff...)
│   │   ├── grounding.js                # تأريض الحقائق ومنع الأرقام المخترعة
│   │   ├── offline.js                  # الرد الاحتياطي بدون مزود AI
│   │   ├── dialogue.js                 # مخزن سياق الحوار
│   │   ├── customer-dialogue.js        # محاكي العميل
│   │   ├── faq-cache/                  # ذاكرة الأسئلة الشائعة (exact/semantic + metrics)
│   │   ├── memory/                     # ذاكرة العميل (customer_facts, profile_summary, recommendation_events)
│   │   └── evals/                      # تقييمات الجودة
│   ├── dashboard/
│   │   ├── index.html                  # الواجهة العربية (تضم view: whatsapp, channels, orders, campaigns, marketing, ai...)
│   │   ├── app.js
│   │   └── styles.css
│   └── store-integration/
│       ├── bridge-client.js            # عميل HMAC لجسر Laravel
│       ├── http-transport.js
│       └── ops-bridge-client.js
└── bridge/
    ├── ai-agent-bridge.php             # جسر Laravel (HMAC-SHA256 ALAMIA1)
    └── ops-bridge.php                  # جسر العمليات (مخزون وتقويم)
```

---

## 2. نقاط الدخول وتدفق الرسائل

```mermaid
flowchart TD
    Meta["Meta WhatsApp Cloud API"] -->|"GET/POST /webhooks/whatsapp"| Server["src/backend/server.js"]
    Server -->|"verifyWebhookSignature (إذا وُجد appSecret)"| ChSvc["src/backend/services/channels.js"]
    ChSvc -->|"parseWhatsAppWebhook (text فقط!)"| Server
    Server -->|"handleInbound()"| CM["src/channels/manager.js (ChannelManager)"]
    CM -->|"inbound() + dedupe"| Msg["src/backend/services/messaging.js"]
    CM -->|"generateReply()"| AI["src/ai-engine/agent.js"]
    AI -->|"faqCache + customerMemory + grounder"| Tools["src/ai-engine/tools.js"]
    Tools --> Bridge["src/store-integration/bridge-client.js"]
    Bridge -->|"HMAC POST ?action=..."| PHP["bridge/ai-agent-bridge.php"]
    CM -->|"sendText() (text فقط)"| ChSvc
    ChSvc -->|"POST graph.facebook.com/v20.0/{id}/messages"| Meta
    CM -->|"events.emit()"| WS["WebSocket Dashboard Clients"]
```

### ملاحظات جوهرية على نقاط الدخول:
- **Webhook Receiver (`src/backend/server.js`):**
  - `GET /webhooks/whatsapp`: يتحقق من `hub.mode === 'subscribe'` و `hub.verify_token`.
  - `POST /webhooks/whatsapp`: يبحث عن القناة بـ `phone_number_id`، لكن **التحقق من `X-Hub-Signature-256` مشروط بـ `if (channel.config?.appSecret)`**؛ أي إذا لم يُضبط `appSecret` يُقبل الطلب بدون توقيع (فجوة أمنية سنعالجها في المرحلة 1).
- **Parser (`src/backend/services/channels.js`):**
  - `parseWhatsAppWebhook` يتجاهل كل ما عدا `msg.type === 'text'`!
  - لا يعالج `interactive` (`button_reply`, `list_reply`)، ولا `button`، ولا `audio`، ولا `image`، ولا `statuses` (تحديثات sent/delivered/read/failed).
- **ChannelManager (`src/channels/manager.js`):**
  - يرسل `sendText` فقط؛ لا يدعم إرسال القوالب (Templates)، أو الرسائل التفاعلية (Buttons/List/CTA)، أو الصور/البطاقات، أو الصوت، ولا يطبق قاعدة نافذة الـ 24 ساعة أو اعتراض كلمة «إيقاف».
- **AI Dispatcher (`src/ai-engine/agent.js`):**
  - يدعم أدوات المتجر و `faqCache` و `customerMemory` و `verifyReplyText` لمنع الهلوسة.
  - لا يدعم تحليل المشاعر (Sentiment)، ولا الصوت (STT/TTS)، ولا الصور (Vision)، ولا التفاوض المحدود بخصم.

---

## 3. المنفّذ vs المؤجّل / الناقص

| المكوّن / الميزة | الحالة الحالية | التفاصيل |
|---|---|---|
| استقبال نص WhatsApp Cloud Webhook | **منفّذ مبدئيًا** | `text` فقط، بدون `interactive` أو `audio` أو `image` أو `statuses` |
| التحقق من `X-Hub-Signature-256` | **جزئي** | موجود في `verifyWebhookSignature` لكنه يُتجاوز إذا كان `appSecret` فارغًا |
| نافذة 24 ساعة + Opt-in/Opt-out عام | **جزئي** | `cart_marketing_consent` موجود للسلات فقط، لا يوجد حاجز مركزي على إرسال واتساب أو التقاط «إيقاف» |
| استرجاع السلات المتروكة | **جزئي (Backend فقط)** | `src/campaigns/cart-recovery.js` + جداول DB جاهزة + `/webhooks/cart-abandoned`، لكن غير مربوط بـ Scheduler تلقائي ولا قالب WhatsApp فعلي ولا تتبع فتح/نقر ولا إعدادات UI |
| Upsell / Cross-sell | **جزئي** | `customer_memory` + `recommendation_events` موجودة، لكن بدون Quick Reply Buttons أو سقف خصم أو إعدادات |
| Bundles (الحزم) | **غير منفّذ** | لا جدول، لا UI، لا رسالة تفاعلية لإضافة الحزمة بضغطة |
| Flash Sales | **غير منفّذ** | لا جدول، لا إيقاف تلقائي عند نفاد المخزون/الوقت، لا قالب بعدّاد |
| تأكيد COD لليمن | **غير منفّذ** | يوجد `orders.update_status` في الجسر، لكن لا مسار تأكيد/إلغاء بزرّين أو تحرير مخزون |
| برنامج الولاء | **غير منفّذ** | لا جدول `loyalty_points` ولا إشعار Utility |
| الإحالة (`ref_<hash>`) | **غير منفّذ** | لا تتبع كود إحالة عبر Webhook |
| الرسائل الصوتية (STT/TTS) | **غير منفّذ** | لا معالجة `type=audio` |
| البحث البصري (Visual Search) | **غير منفّذ** | لا معالجة `type=image` ولا Vision |
| Sentiment & Escalation | **غير منفّذ** | لا عمود `sentiment` في `messages` ولا تنبيه `⚠️ عميل غاضب` |
| Self-Learning FAQ | **جزئي** | `faq_cache` و `faq_cache_metrics` موجودة، لكن لا يوجد جدول `faq_candidates` بمسار مراجعة وموافقة المالك |
| Personalization | **جزئي** | `customer_profile_summary` و `customer_facts` موجودة، لكن لا يوجد جدول `customer_preferences` تلقائي بعد 3 طلبات |
| التفاوض الذكي المحدود | **غير منفّذ** | لا سياسة سقف خصم ومحاولة تصعيد تلقائي |
| Segmentation | **جزئي** | `store_customer_insights` و `store_customer_segments` موجودة، لكن ليست مربوطة بـ `customer_segments` وحملات واتساب قالبية لكل شريحة |
| Routing (إسناد + SLA > 5د) | **جزئي** | `employees` و `assign()` موجودان، لا يوجد جدول `agents` ولا إسناد تلقائي ولا لوحة تنبيه أحمر > 5 دقائق |
| A/B Testing للقوالب | **غير منفّذ** | لا جدول `template_experiments` ولا توزيع 50/50 |
| Analytics Dashboard | **جزئي** | توجد تقارير عامة و `faq-cache` و `cart-recovery` و `customer-memory`، لا لوحة تحليلات واتساب موحدة (Conversion/AOV/Response Time/CSV) |
| اللهجات العربية (صنعاء/عدن/خليجي/مصري) | **جزئي** | `persona.dialect` موجود في `buildSystemPrompt`، لا يوجد Lexicon محلي ولا لهجتي صنعاء/عدن |
| بوابات الدفع المحلية (الكريمي/الأمقي/الجوال/تحويل بنكي) | **غير منفّذ** | لا قوالب ولا زر «أرسلت الإيصال» ولا OCR |
| WhatsApp Business Calling | **غير منفّذ** | غير موجود |

---

## 4. Routes و Events الجاهزة لأحداث واتساب

### HTTP Routes
- `GET /webhooks/whatsapp` — تحقق Meta challenge
- `POST /webhooks/whatsapp` — استقبال رسائل واتساب الواردة
- `POST /webhooks/cart-abandoned` — Webhook من الجسر (محمي بـ HMAC `ALAMIA1`)
- `POST /webhooks/order-placed` — Webhook من الجسر (محمي بـ HMAC `ALAMIA1`)
- `GET/POST/PATCH/DELETE /api/channels` و `/api/channels/:id/test` و `/api/channels/:id/accounts`
- `GET/POST/PATCH/DELETE /api/marketing/templates`
- `GET /api/analytics/faq-cache` ، `GET /api/analytics/cart-recovery` ، `GET /api/analytics/customer-memory`
- `GET /api/store/orders` ، `POST /api/store/orders/sync` ، `PUT /api/store/orders/:id/status`

### EventEmitter Events
- `channels.changed`
- `customer.created`
- `conversation.created` ، `conversation.inbound` ، `conversation.updated` ، `conversation.assigned` ، `conversation.status` ، `conversation.handoff`
- `message.created`

---

## 5. حالة الجسر مع Laravel (`bridge/ai-agent-bridge.php`)

```mermaid
flowchart LR
    Desktop["Alalamia Desktop"] -->|"HMAC-SHA256 ALAMIA1"| Bridge["bridge/ai-agent-bridge.php"]
    Bridge --> Existing["موجود: health, capabilities, products.*, catalog.*, cart.*, checkout.link, orders.list/get/status/update_status, sales.summary, crm.*, notifications.fcm.send"]
    Bridge -.->|"مطلوب إضافته"| Missing["ناقص: orders.cancel (مع تحرير مخزون), orders.confirm_cod, products.related, bundles.add_to_cart, loyalty.sync, payment.verify_receipt"]
```

### الإجراءات الموجودة حاليًا:
- **النظام:** `health`, `capabilities`
- **الكتالوج والمنتجات:** `products.search`, `products.get`, `products.similar`, `catalog.categories`, `catalog.vendors`, `catalog.brands`, `catalog.offers`, `products.sales`, `products.low_stock`, `products.update`, `products.archive`
- **السلة والشراء:** `cart.create`, `cart.get`, `cart.add`, `cart.update`, `cart.remove`, `checkout.link`
- **الطلبات:** `orders.status`, `orders.get`, `orders.list`, `orders.update_status`
- **التحليلات وCRM:** `sales.summary`, `crm.customers.insights`, `crm.customers.notification_targets`, `crm.audience.query`, `crm.reminders.query`, `notifications.fcm.send`

### الإجراءات الناقصة (تُضاف بأمان مع توثيق):
- `orders.cancel` — إلغاء طلب COD مع تحرير المخزون وإرجاع الحالة.
- `orders.confirm_cod` — تسجيل تأكيد طلب الدفع عند الاستلام.
- `products.related` — جلب منتجات مكمّلة للـ Upsell/Cross-sell (مع fallback ذكي إلى `products.similar`).
- `cart.add_bundle` — إضافة حزمة منتجات دفعة واحدة للسلة.
- `payment.receipt_status` — إرفاق/تحديث حالة إيصال دفع محلي (الكريمي/الأمقي/الجوال/تحويل بنكي).

---

## 6. مخطط SQLite الحالي (الجداول الأساسية ذات الصلة)

```mermaid
erDiagram
    customers ||--o{ conversations : has
    channels ||--o{ conversations : routes
    employees ||--o{ conversations : assigned
    conversations ||--o{ messages : contains
    store_orders {
      int id PK
      text status
      text payment_status
      real amount
      text created_at
      text payload_json
      int is_read
    }
    abandoned_carts ||--o{ cart_followups : tracks
    cart_marketing_consent {
      text customer_phone PK
      int opted_in
      int ignore_count
      text cooldown_until
    }
    message_templates {
      int id PK
      text template_key UK
      text name
      text channel
      text body
      text variables_json
    }
    store_knowledge {
      int id PK
      text type
      text ref_id
      text data
    }
    faq_cache {
      int id PK
      text question_hash UK
      text question_normalized
      text answer_text
      int hit_count
    }
    customer_facts {
      int id PK
      text phone
      text fact_type
      text fact_key
      text fact_value
    }
```

> **ملاحظة:** لا يوجد جدول محلي باسم `products` — المنتجات تُجلب من الجسر وتُخزَّن ملخصات الكتالوج في `store_knowledge`. كما لا يوجد عمود `sentiment` في `messages` بعد.

---

## 7. واجهة محرك AI

| القدرة | Ollama (`OllamaProvider`) | OpenAI Compatible (`OpenAICompatibleProvider`) |
|---|---|---|
| محادثة نصية (`chat`) | ✅ `/api/chat` | ✅ `/chat/completions` |
| استدعاء أدوات (`tools`) | ✅ | ✅ |
| JSON Mode (`format`) | ✅ | ✅ |
| **Vision (تحليل صور)** | ❌ غير منفّذ (يمكن تمرير `images` لنماذج مثل `llava`) | ❌ غير منفّذ (يمكن تمرير `image_url` لنماذج GPT-4o/Vision) |
| **Audio STT (تحويل صوت لنص)** | ❌ غير منفّذ | ❌ غير منفّذ (يمكن دعم `/audio/transcriptions` Whisper محلي أو OpenAI) |
| **Audio TTS (تحويل نص لصوت)** | ❌ غير منفّذ | ❌ غير منفّذ (يمكن دعم OpenAI `/audio/speech` أو `edge-tts` محلي) |

---

## 8. القوالب المعتمدة حاليًا

- جدول `message_templates` موجود (Migration 26) ويُدار عبر `src/backend/services/templates.js` و `/api/marketing/templates`.
- **لا توجد قوالب Meta WhatsApp Cloud معرّفة افتراضيًا** أو موثّقة للنشر على Meta Business Manager (مثل `abandoned_cart_recovery`, `cod_order_confirm`, `flash_sale_alert`, `loyalty_points_update`, `local_payment_instructions`, `referral_reward`, `urgent_order_verify`).
- `WhatsAppAdapter.sendOne` يدعم إرسال قالب Meta عبر `type: 'template'` (`language.code: 'ar'`, `components`)، بينما `channels.sendText` لا يدعم ذلك.
