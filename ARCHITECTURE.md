# المعمارية

## نظرة عامة

```
WhatsApp / Webhook / يدوي
        │
        ▼
Channel Manager ──► Conversation Manager ──► SQLite المحلي
        │                    │
        │                    ▼
        │              AI Agent Engine
        │              ├── Provider (Ollama / OpenAI-compatible)
        │              ├── Tool Executor
        │              └── Offline deterministic fallback
        │                    │
        ▼                    ▼
   WhatsApp Cloud API   Store Service ──► Bridge Client (HMAC) ──► Laravel Bridge
                                                                     │
                                                              Modules/AI services
                                                              (Products, Cart, MOQ)
```

## المكونات

| المكوّن | التنفيذ | ملاحظات |
|---|---|---|
| Windows Shell | Electron 33 (Node 20 مضمّن) + Node 22 للتطوير | نافذة Dashboard + Tray، Backend يعمل داخل العملية الرئيسية |
| Backend | Node `http` + `ws` | منفذ محلي 127.0.0.1:4711، جلسات Bearer، صلاحيات على كل مسار |
| Database | SQLite عبر `sql.js` (WASM) | ملف واحد `data/alalamia.db`، كتابة ذرية كل 1.5 ثانية |
| Dashboard | HTML/CSS/JS عربي RTL بلا build | 15 شاشة متصلة بواجهات حقيقية |
| AI Engine | طبقة مزودات + Agent Loop | أدوات JSON، حد 6 دورات، تحويل لموظف عند الفشل |
| Store Integration | `BridgeClient` | توقيع HMAC، إعادة محاولة، idempotency، مهلات |
| Laravel Bridge | ملف PHP مستقل | يعيد استخدام خدمات المتجر، لا يعدل Laravel |
| Channels | Manual + WhatsApp Cloud | WhatsApp Web مؤجل بموافقة صريحة |

## تدفق الرسالة الواردة

1. القناة تستقبل الرسالة (Webhook أو إدخال يدوي).
2. `ChannelManager` ينشئ/يحدّث العميل والمحادثة ويحفظ رسالة `user`.
3. إن كان الرد الآلي مفعّلًا والمحادثة غير مسندة/محوّلة، يستدعي `Agent`.
4. الوكيل يبني السياق (آخر 24 رسالة) ويستدعي النموذج مع الأدوات.
5. كل حقيقة عن المنتج تأتي من `BridgeClient`؛ لا أسعار مخترعة.
6. الرد يُحفظ كـ `assistant` ويُرسل عبر القناة إن كانت تدعم الإرسال.
7. الأحداث تُبث عبر WebSocket للوحة.

## تدفق السلة

- لكل محادثة جلسة ضيف Laravel (`cart_sessions.remote_session`) تُنشأ عبر `cart.create`.
- `cart.add` يضبط `CartSelectionContext` وجلسة `guest_id` ثم يستدعي `AddToCartTool` الحقيقي.
- `checkout.link` يستدعي `CheckoutTool` (يتحقق من السلة وMOQ) ثم يولّد رابط `cart.open` موقّعًا.
- `cart.open` يفتح جلسة المتجر ويعيّن كوكي الجلسة المشفر ثم يحوّل إلى `checkout-details`.

## الأمان

- واجهة Windows محلية فقط، لا تستمع على الشبكة إلا في وضع المعاينة الاختباري.
- أسرار المتجر مشفرة AES-256-GCM بمفتاح جهاز في `data/.machine.key`.
- لا تُسجل الترويسات ولا كلمات المرور ولا السر.
- الجسر يرفض التوقيع الخاطئ، الوقت القديم، nonce المكرر، والطلبات الزائدة.

## قابلية التوسع

- إضافة مزود نموذج جديد = class جديد في `src/ai-engine/providers.js`.
- إضافة قناة = adapter في `src/channels` وتسجيل في `ChannelManager`.
- تطبيق Android المستقبلي يتصل بـBackend عبر HTTPS فقط؛ البنية الحالية تفصل المتجر عن الواجهة.
