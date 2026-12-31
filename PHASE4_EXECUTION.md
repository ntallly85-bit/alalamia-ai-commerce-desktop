# Phase 4 Execution Log — Ops, Marketing, Go-Live (approval-gated)

Branch: `feat/phase4-ops` (من `develop@2ef4173` بعد دمج PR #11).
القواعد: Dry-run افتراضيًا، لا إجراء حي دون اعتماد صريح لكل إجراء،
لا ترحيلات دون اعتماد، لا كسر للبيئات الأخرى.

## Task 1 — Termux production profile
- `config/termux-production.json` + تطبيق مشروط بـ `ALALAMIA_PROFILE=termux`
  في `src/backend/config.js`: headless بلا Electron، استطلاع أبطأ، احتفاظ
  سجلات 7 أيام، نسخ احتياطي 3، حراس موارد (تفريغ محدود 1MiB، تحميل كسول،
  خدمات غير أساسية معطلة افتراضيًا، بلا نماذج كبيرة أو خدمات مدفوعة)،
  وFCM مثبّت على dry-run.
- التحقق على جهاز Termux ARM64 حقيقي: **غير متاح في هذه البيئة** — موثّق
  صراحة في `docs/TERMUX-PRODUCTION.md` دون ادعاء نجاح غير مختبر.
- اختبار: `tests/phase4-ops.test.js` (يؤكد أن الملف لا يُطبّق إلا عند الاختيار).

## Task 2 — Windows acceptance (تحضير فقط)
- `docs/WINDOWS-ACCEPTANCE.md`: قائمة قبول للتنفيذ على جهاز Windows الحقيقي
  (تثبيت، درج، لوحة، اختبار جسر، حالة SmartScreen) + خيارات شهادة التوقيع
  (ذاتية/OV/EV) والتغييرات المطلوبة على المثبّت — بانتظار قرار المالك للشراء.

## Task 3 — Marketing & automation
- `src/backend/services/marketing-automation.js` فوق خدمات التسويق القائمة:
  تذكير سلة متروكة (dry-run، بانتظار موافقة)، حملة استرداد للخاملين
  (مسودة افتراضيًا)، تقرير شهري محلي (محادثات، تحويل للسلة، ساعات ذروة)
  بلا ذكاء اصطناعي خارجي. مسارات قراءة: `GET /api/reports/monthly`.
- باني سير العمل البصري: **مؤجّل** — يحتاج اعتماد المالك ومواصفة دنيا أولًا.

## Task 4 — Inventory & finance basics (قراءة فقط)
- `src/backend/services/inventory-finance.js`: تنبيهات مخزون منخفض، تغطية
  حقول التكلفة (صفر حاليًا — الجسر بلا cost_price)، ملخص ربح يعيد استخدام
  دلالات `finance.profit_summary` (إيراد فعلي، ربح null صراحة). لا تغيير أسعار تلقائي.
- مسارات: `/api/inventory/low-stock`، `/api/inventory/cost-coverage`، `/api/finance/profit-summary`.

## Task 5 — Production go-live runbook (تحضير فقط)
- `docs/PRODUCTION-GO-LIVE-RUNBOOK.md`: نشر خطوة بخطوة، خطة تراجع بنسخ
  موثقة، فحوصات صحة وتنبيه، قائمة إقلاع تشمل تدوير السر ونظافة النسخ.
  التنفيذ فقط بموافقة صريحة. مراجعة المخاطرة المقبولة: 2027-01-14.

## Task 6 — Docs
- تحديث `PROJECT-STATE.md` + هذا السجل + وثائق: `docs/TERMUX-PRODUCTION.md`،
  `docs/WINDOWS-ACCEPTANCE.md`، `docs/PRODUCTION-GO-LIVE-RUNBOOK.md`.

## Merge record (2026-12-31)
- PR #12 merged into `develop` (merge `bd2094f`) after owner delegated expert
  discretion. CI: Node tests ✓, k6 ✓, Windows installer ✓, Dashboard E2E ✗
  (pre-existing since PR #10; untouched by Phase 4). No live/production action.
