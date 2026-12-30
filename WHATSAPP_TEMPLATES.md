# قوالب Meta WhatsApp Business Cloud API (`WHATSAPP_TEMPLATES.md`)

> جميع القوالب باللغة العربية (`ar`) ومصنفة وفق سياسة Meta (`MARKETING` أو `UTILITY`).

---

## 1. استرجاع السلة المتروكة — `abandoned_cart_recovery`
- **Category:** `MARKETING`
- **Language:** `ar`
- **Variables:** `{{1}}` اسم العميل، `{{2}}` ملخص المنتجات، `{{3}}` إجمالي السلة
```json
{
  "name": "abandoned_cart_recovery",
  "language": "ar",
  "category": "MARKETING",
  "components": [
    { "type": "BODY", "text": "مرحباً {{1}}! سلتك في متجر العالمية ما زالت تنتظرك: {{2}} بإجمالي {{3}}. أكمل طلبك الآن قبل نفاد الكمية!" },
    { "type": "BUTTONS", "buttons": [{ "type": "QUICK_REPLY", "text": "إكمال الطلب" }] }
  ]
}
```

## 2. تأكيد طلب الدفع عند الاستلام — `cod_order_confirm`
- **Category:** `UTILITY`
- **Language:** `ar`
- **Variables:** `{{1}}` رقم الطلب، `{{2}}` المبلغ الإجمالي
```json
{
  "name": "cod_order_confirm",
  "language": "ar",
  "category": "UTILITY",
  "components": [
    { "type": "BODY", "text": "تم استلام طلبك رقم #{{1}} بنظام الدفع عند الاستلام بمبلغ {{2}}. يرجى تأكيد الطلب لتجهيزه للشحن." },
    { "type": "BUTTONS", "buttons": [
      { "type": "QUICK_REPLY", "text": "تأكيد الطلب" },
      { "type": "QUICK_REPLY", "text": "إلغاء الطلب" }
    ]}
  ]
}
```

## 3. تذكير تأكيد COD — `cod_order_reminder`
- **Category:** `UTILITY`
- **Language:** `ar`
- **Variables:** `{{1}}` رقم الطلب
```json
{
  "name": "cod_order_reminder",
  "language": "ar",
  "category": "UTILITY",
  "components": [
    { "type": "BODY", "text": "تذكير سريع: نرجو تأكيد طلبك رقم #{{1}} لنتمكن من شحنه لك في أسرع وقت." },
    { "type": "BUTTONS", "buttons": [
      { "type": "QUICK_REPLY", "text": "تأكيد الطلب" },
      { "type": "QUICK_REPLY", "text": "إلغاء الطلب" }
    ]}
  ]
}
```

## 4. العرض الخاطف — `flash_sale_alert`
- **Category:** `MARKETING`
- **Language:** `ar`
- **Variables:** `{{1}}` اسم العرض، `{{2}}` نسبة الخصم، `{{3}}` وقت الانتهاء
```json
{
  "name": "flash_sale_alert",
  "language": "ar",
  "category": "MARKETING",
  "components": [
    { "type": "BODY", "text": "⚡ عرض خاطف: {{1}} بخصم {{2}}% لفترة محدودة حتى {{3}}! اطلب الآن قبل نفاد الكمية." },
    { "type": "BUTTONS", "buttons": [{ "type": "QUICK_REPLY", "text": "تصفح العرض" }] }
  ]
}
```

## 5. إشعار نقاط الولاء — `loyalty_points_update`
- **Category:** `UTILITY`
- **Language:** `ar`
- **Variables:** `{{1}}` النقاط المضافة، `{{2}}` الرصيد الحالي
```json
{
  "name": "loyalty_points_update",
  "language": "ar",
  "category": "UTILITY",
  "components": [
    { "type": "BODY", "text": "مبروك! تمت إضافة {{1}} نقطة لرصيد ولائك في متجر العالمية. رصيدك الحالي: {{2}} نقطة قابلة للاستبدال بخصم في طلبك القادم." }
  ]
}
```

## 6. مكافأة الإحالة — `referral_reward`
- **Category:** `UTILITY`
- **Language:** `ar`
- **Variables:** `{{1}}` عدد النقاط المكافأة
```json
{
  "name": "referral_reward",
  "language": "ar",
  "category": "UTILITY",
  "components": [
    { "type": "BODY", "text": "شكراً لمشاركتك متجر العالمية! حصلت على مكافأة إحالة بقيمة {{1}} نقطة بعد إتمام أول طلب لصديقك." }
  ]
}
```

## 7. تعليمات الدفع المحلي (الكريمي/الأمقي/الجوال/بنكي) — `payment_kuraimi` / `payment_amqi` / `payment_jawali` / `payment_bank`
- **Category:** `UTILITY`
- **Language:** `ar`
- **Variables:** `{{1}}` رقم الطلب، `{{2}}` المبلغ، `{{3}}` رقم الحساب/المحفظة
```json
{
  "name": "payment_kuraimi",
  "language": "ar",
  "category": "UTILITY",
  "components": [
    { "type": "BODY", "text": "لإتمام طلبك #{{1}} عبر الكريمي بمبلغ {{2}}، يرجى التحويل إلى الحساب رقم {{3}} ثم الضغط على زر أرسلت الإيصال." },
    { "type": "BUTTONS", "buttons": [{ "type": "QUICK_REPLY", "text": "أرسلت الإيصال" }] }
  ]
}
```

## 8. تحقق عاجل للطلبات الكبيرة — `urgent_order_verify`
- **Category:** `UTILITY`
- **Language:** `ar`
- **Variables:** `{{1}}` رقم الطلب، `{{2}}` المبلغ
```json
{
  "name": "urgent_order_verify",
  "language": "ar",
  "category": "UTILITY",
  "components": [
    { "type": "BODY", "text": "لأمانك، يرجى تأكيد طلبك الكبير رقم #{{1}} بمبلغ {{2}}. سيتواصل معك فريق التحقق إذا لزم الأمر." },
    { "type": "BUTTONS", "buttons": [{ "type": "QUICK_REPLY", "text": "تأكيد الطلب" }] }
  ]
}
```

---

## قوالب التوطين

## 9. طلب اختيار طريقة الدفع — `payment_request`
- **Category:** `UTILITY`
- **Language:** `ar`
- **Variables:** `{{1}}` رقم الطلب، `{{2}}` المبلغ، `{{3}}` العملة
```json
{
  "name": "payment_request",
  "category": "UTILITY",
  "language": "ar",
  "components": [
    {"type": "BODY", "text": "طلبك #{{1}} بمبلغ {{2}} {{3}}.\n\nاختر طريقة الدفع:"},
    {"type": "BUTTONS", "buttons": [
      {"type": "QUICK_REPLY", "text": "الكريمي"},
      {"type": "QUICK_REPLY", "text": "الأمقي"},
      {"type": "QUICK_REPLY", "text": "جوالي"}
    ]}
  ]
}
```
