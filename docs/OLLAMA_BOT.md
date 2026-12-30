# دليل مساعد متجر «العالمية» المحلي (`Ollama Bot`)

دليل عملي مختصر لتعديل شخصية المساعد ومعرفته، إدارة وضع `copilot`، مراجعة مسودات الطلبات، وتجربة نموذج `qwen2.5:7b` محليًا.

---

## 1. تعديل ملفات الشخصية والمعرفة (بدون إعادة تشغيل)
يعيد `src/ai-engine/knowledge-loader.js` تحميل الملفات تلقائيًا عند حفظ أي تعديل:
- `config/system-prompt.md` — أسلوب موظف خدمة العملاء وفهم اللهجات وقواعد الثقة.
- `config/knowledge/store-info.md` — الشحن والتوصيل، العملات، وأوقات العمل.
- `config/knowledge/policies.md` — الاسترجاع، الضمان، والدفع عند الاستلام.

> قواعد منع الهلوسة (`verifyReplyText`) و`FINAL_RULES` داخل `src/ai-engine/agent.js` تبقى مفعّلة دائمًا فوق هذه الملفات.

---

## 2. الفرق بين وضعي `auto` و`copilot`
يُضبط عبر `ai.replyMode` في الإعدادات:
- **`auto` (تلقائي):** يولّد المساعد الرد ويرسله مباشرة للعميل على القناة (مع تجميع الرسائل المتتالية عبر `message-debouncer.js`).
- **`copilot` (مساعد الموظف):** يحفظ الرد كمقترح بحالة `pending_review` دون إرساله للعميل، حتى يعتمده الموظف أو يرفضه:
  - إرسال المقترح: `POST /api/conversations/:id/suggestions/:messageId/send`
  - رفض المقترح: `POST /api/conversations/:id/suggestions/:messageId/reject`

---

## 3. مراجعة مسودات الطلبات وإحصاءات البوت
لا يُنشئ المساعد أي طلب نهائي إلا بعد التحقق الحي من السعر والمخزون، وعرض الملخص، وتأكيد العميل الصريح (مع منع التكرار عبر `idempotency_key`):
- عرض المسودات: `GET /api/order-drafts` (يدعم `?status=confirmed|approved|cancelled`)
- اعتماد مسودة: `POST /api/order-drafts/:id/approve`
- إلغاء مسودة: `POST /api/order-drafts/:id/cancel` (مع `{ "reason": "..." }`)
- إحصاءات البوت: `GET /api/bot/insights?days=30`

---

## 4. تجربة نموذج `qwen2.5:7b` محليًا عبر Ollama
1. تحميل النموذج على جهاز الكمبيوتر:
   ```powershell
   ollama pull qwen2.5:7b
   ```
2. التحقق من توفر النموذج:
   ```powershell
   ollama list
   ```
3. تجربة سريعة من الطرفية:
   ```powershell
   ollama run qwen2.5:7b "مرحباً، أشتي شاحن سريع لايفون 15"
   ```
4. تفعيل النموذج في لوحة تحكم «العالمية»: افتح **🤖 إعدادات الذكاء** ← اختر مزود **Ollama** ← اضبط `model` على `qwen2.5:7b` ← احفظ واختبر الاتصال.

---

## 5. الأمان
- أسرار قنوات واتساب (`accessToken`, `verifyToken`, `appSecret`) تُخزَّن مشفّرة (`enc:v1:...`) في SQLite وتُقنَّع (`***`) في استجابات API.
- `POST /webhooks/whatsapp` يرفض أي طلب غير موقّع أو بدون `appSecret` برمز `403` (fail-closed).
