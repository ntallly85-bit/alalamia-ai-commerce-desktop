# تقرير تشخيص وإصلاح اختبارات محرك WhatsApp (`WHATSAPP_TEST_REPORT.md`)

> **تاريخ التقرير:** 2026-12-28
> **النتيجة النهائية:** `exit code 0` — **36 ناجح / 0 فاشل / 0 متخطى**

---

## 1. جدول النتائج قبل الإصلاح وبعده

| الاختبار | الملف والسطر | قبل | بعد | الملفات المعدّلة | السبب الجذري |
|---|---|---|---|---|---|
| `database applies numbered migrations once` | `tests/core.test.js:65, 98` | ❌ فشل (`38 == 30`) | ✅ نجح | `tests/core.test.js` | توقع قديم مثبت على `30` هجرة (migration)، بينما المشروع يحتوي فعليًا على `38` هجرة (`31–34` مسبقة + `35–38` خاصة بمحرك WhatsApp). تم التحديث إلى `38` مع إضافة assertions صريحة للتحقق من الهجرات `35–38` وجداولها. |
| `database copies the file before applying pending migrations` | `tests/core.test.js:109` | ❌ فشل (`pre-migration-v23-` غير مطابق) | ✅ نجح | `tests/core.test.js` | `Database.createSnapshot('pre-migration-v23')` ينشئ الملف بالصيغة `snapshot-pre-migration-v23-<ts>-<rand>.db`، بينما الاختبار كان يتحقق من البادئة `^pre-migration-v23-` فقط. تم تصحيح التعبير النمطي إلى `/^snapshot-pre-migration-v23-/`. |
| `migration from schema 21 preserves legacy plan/task states...` | `tests/fcm-campaigns.test.js:251` | ❌ توقع قديم (`30`) | ✅ نجح | `tests/fcm-campaigns.test.js` | توقع قديم مثبت على `30` هجرة في اختبار FCM، تم تحديثه إلى `38` لمنع فشل الانحدار. |
| جميع اختبارات `tests/whatsapp-engine.test.js` (6 اختبارات) | `tests/whatsapp-engine.test.js` | ✅ نجح (6/6) | ✅ نجح (6/6) | لا يوجد تعديل في هذه الجولة | — |
| جميع اختبارات `tests/cart-recovery.test.js` (5 اختبارات) | `tests/cart-recovery.test.js` | ✅ نجح (5/5) | ✅ نجح (5/5) | لا يوجد تعديل في هذه الجولة | — |

---

## 2. مراجعة الملفات الأساسية (`server.js` / `index.js` / `db.js` / `ai-agent-bridge.php`)
- **لم يتم تعديل أي ملف من الملفات الأربعة الأساسية في جولة الإصلاح هذه.**
- التعديلات الوحيدة كانت في ملفات الاختبار القديمة (`tests/core.test.js` و `tests/fcm-campaigns.test.js`) لتواكب عدد الهجرات الفعلي (`38`) وتسمية لقطات النسخ الاحتياطي (`snapshot-pre-migration-v23-...`).

---

## 3. الأمر النهائي ومخرجات التحقق

```powershell
node --test tests/whatsapp-engine.test.js tests/cart-recovery.test.js tests/core.test.js tests/fcm-campaigns.test.js
```

- **Exit code:** `0`
- **tests:** `36`
- **pass:** `36`
- **fail:** `0`
- **cancelled:** `0`
- **skipped:** `0`
- **todo:** `0`
