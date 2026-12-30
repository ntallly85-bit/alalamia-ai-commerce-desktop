# دليل ميزات محرك WhatsApp (`WHATSAPP_FEATURES.md`)

جميع الميزات قابلة للتفعيل والتعطيل عبر `GET/PUT /api/whatsapp/settings` وتُحفظ في جدول `settings` تحت المفتاح `whatsapp.engine.settings`.

| الميزة | الوحدة | الجداول | Endpoints |
|---|---|---|---|
| الأمان والامتثال (HMAC + 24h + Opt-in/Stop) | `compliance.js` + `webhook.js` | `whatsapp_opt_ins`, `whatsapp_message_events` | `GET/POST /webhooks/whatsapp` |
| استرجاع السلات المتروكة | `sales-core.js` | `abandoned_carts`, `cart_followups` | `/webhooks/cart-abandoned`, `/webhooks/order-placed` |
| Upsell / Cross-sell | `sales-core.js` | `recommendation_events` | زر `upsell_add:{id}` + جسر `products.related` |
| الحزم (Bundles) | `sales-core.js` | `wa_bundles` | `GET/POST /api/whatsapp/bundles`, `DELETE /api/whatsapp/bundles/:id`, جسر `cart.add_bundle` |
| العروض الخاطفة (Flash Sales) | `sales-core.js` | `wa_flash_sales` | `GET/POST /api/whatsapp/flash-sales`, `POST /api/whatsapp/flash-sales/sweep` |
| تأكيد COD لليمن | `sales-core.js` | `wa_cod_confirmations`, `store_orders` | `GET/POST /api/whatsapp/cod`, `POST /api/whatsapp/cod/:id/(confirm\|cancel)`, جسر `orders.cancel` & `orders.confirm_cod` |
| برنامج الولاء | `sales-core.js` | `loyalty_points` | `GET /api/whatsapp/loyalty/:phone`, `POST /api/whatsapp/loyalty/(award\|redeem)` |
| نظام الإحالة (`ref_<hash>`) | `sales-core.js` | `wa_referral_codes`, `wa_referrals` | `GET /api/whatsapp/referrals`, `POST /api/whatsapp/referrals/code` |
| الصوت العربي (STT/TTS) | `experience-ai.js` | — | مدمج في `preProcessInbound` (`type=audio/voice`) |
| البحث البصري (Visual Search) | `experience-ai.js` | — | `visualSearch()` |
| Sentiment & Escalation (`⚠️ عميل غاضب`) | `experience-ai.js` | `messages.sentiment` | مدمج في `preProcessInbound` مع handoff تلقائي |
| Self-Learning FAQ | `experience-ai.js` | `faq_candidates`, `knowledge_documents` | `GET /api/whatsapp/faq-candidates`, `POST .../approve\|reject` |
| التخصيص (Personalization) | `experience-ai.js` | `customer_preferences` | `GET /api/whatsapp/preferences/:phone`, `POST .../rebuild` |
| التفاوض الذكي المحدود | `experience-ai.js` | `wa_negotiation_sessions` | مدمج في `preProcessInbound` (سقف خصم + محاولات + handoff) |
| تقسيم الشرائح (Segmentation) | `operations.js` | `customer_segments` | `GET /api/whatsapp/segments`, `POST .../recompute`, `GET /api/whatsapp/segments/:key` |
| الإسناد و SLA (> 5 دقائق) | `operations.js` | `agents`, `conversations.waiting_since` | `GET /api/whatsapp/agents`, `POST .../sync`, `GET /api/whatsapp/waiting-alerts` |
| اختبارات A/B للقوالب | `operations.js` | `template_experiments`, `template_experiment_events` | `GET/POST /api/whatsapp/experiments` |
| التحليلات وتصدير CSV | `operations.js` | تجميعي | `GET /api/whatsapp/analytics`, `GET /api/whatsapp/analytics.csv` |
| اللهجات العربية (صنعاء/عدن/خليجي/مصري) | `localization.js` | — | `buildDialectInstruction()` |
| بوابات الدفع المحلية + إيصالات | `localization.js` | `wa_payment_receipts` | `GET /api/whatsapp/receipts`, `POST .../:id/review`, جسر `payment.receipt_status` |
| WhatsApp Business Calling | `localization.js` | `wa_call_verifications` | `GET /api/whatsapp/calls` |
