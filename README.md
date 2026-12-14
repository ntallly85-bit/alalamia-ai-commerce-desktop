# Alalamia AI Commerce System — Windows

[![CI](https://github.com/ntallly85-bit/alalamia-ai-commerce-desktop/actions/workflows/ci.yml/badge.svg?branch=develop)](https://github.com/ntallly85-bit/alalamia-ai-commerce-desktop/actions/workflows/ci.yml)

نظام سطح مكتب متكامل لإدارة متجر **alalamia.shop** ومحادثات العملاء بالذكاء الاصطناعي، مع لوحة تحكم عربية RTL وقاعدة بيانات محلية وجسر آمن إلى Laravel.

> **الحالة:** الإصدار 1.1.0 قيد الاعتماد — يتضمن قاعدة معرفة محلية قابلة للتحديث، مع الحفاظ على الإصدار المستقر 1.0.0. التكامل الحي مع متجر alalamia.shop ناجح ضمن نطاق المنتجات والسلة ورابط الدفع دون شراء. راجع [PROJECT_STATUS.md](PROJECT_STATUS.md).

## المكوّنات

- تطبيق Windows (Electron 33 مع Node 20 مضمّن؛ Node 22 للتطوير) مع أيقونة Tray وتشغيل في الخلفية.
- لوحة تحكم عربية RTL: إحصائيات، محادثات، عملاء، موظفون وصلاحيات، قنوات، واتساب، حملات، إعدادات AI، قاعدة معرفة، اتصال المتجر، سجلات، تقارير، نسخ احتياطي.
- Backend محلي على `127.0.0.1:4711` افتراضيًا مع جلسات مشفرة وصلاحيات لكل مسار.
- قاعدة SQLite محلية عبر `sql.js` (لا تحتاج بناء Native).
- محرك AI يدعم Ollama، أي مزود متوافق مع OpenAI، ووضعًا حتميًا بدون إنترنت.
- جسر Laravel مستقل: `bridge/ai-agent-bridge.php` — يعيد استخدام خدمات `Modules/AI` الحقيقية ولا يعدّل المشروع.
- قنوات: إدخال يدوي + WhatsApp Cloud API. WhatsApp Web مؤجل بانتظار موافقة صريحة.

## البدء السريع (تطوير)

```bash
npm install
npm start          # Electron
npm run server     # Backend فقط على 4711
npm test           # اختبارات Node
```

## البناء لـ Windows

```bash
npm run package:win
bash scripts/build-installer.sh
npm run release:checksums
```

النواتج:

- `release/AlalamiaAI-win32-x64/AlalamiaAI.exe`
- `release/AlalamiaAI-Setup-1.1.0.exe`
- `release/SHA256SUMS.txt`

تحقق من سلامة الملفات قبل التوزيع:

```bash
cd release && sha256sum -c SHA256SUMS.txt
```

أحدث مثبّت متاح أيضًا من [GitHub Releases — v1.1.0](https://github.com/ntallly85-bit/alalamia-ai-commerce-desktop/releases/tag/v1.1.0).

## أول تشغيل

1. شغّل التطبيق. يُنشأ حساب `admin` تلقائيًا وتُحفظ كلمة المرور المؤقتة في `INITIAL_ADMIN_PASSWORD.txt` داخل مجلد البيانات، ويُحذف الملف بعد أول تسجيل دخول ناجح أو تغيير كلمة المرور.
2. من **الإعدادات ← الاتصال والمتجر** أدخل عنوان الجسر `https://alalamia.shop/ai-agent-bridge.php`، معرّف المفتاح `windows-1`، والسر الذي يطابق ملف السر على الاستضافة.
3. اضغط **اختبار الاتصال** ثم **مزامنة القدرات**.
4. اضبط مزود AI (Ollama محلي أو مزود متوافق) وفعّل الرد الآلي من شاشة AI.

دليل مفصّل: [docs/SETUP.md](docs/SETUP.md).

## البنية

```
electron/          تطبيق Windows، Tray، IPC، إدارة النافذة
src/backend/       HTTP/WS، قاعدة البيانات، الخدمات، الصلاحيات
src/ai-engine/     المزودات، حلقة الوكيل، الأدوات، الوضع الحتمي
src/channels/      إدارة القنوات والرسائل الواردة
src/store-integration/  عميل الجسر الموقّع
src/dashboard/     لوحة التحكم العربية RTL
bridge/            جسر Laravel PHP
installer/         NSIS
docs/              الوثائق
```

## الاختبارات وCI

```bash
npm test           # اختبارات Node
npm run test:e2e   # Playwright + Chromium
```

يشغّل GitHub Actions على Node 22: `npm ci`، الاختبارات، E2E، `npm audit --omit=dev`، وفحص صياغة JavaScript. يفتح Dependabot تحديثات أسبوعية للتبعيات وGitHub Actions.

## الأمان

- الجسر يتحقق من HMAC-SHA256، صلاحية الوقت (±300 ثانية)، nonce فريد، حد معدل، وidempotency.
- أسرار المتجر مشفرة محليًا AES-256-GCM بمفتاح جهاز.
- لا تُسجل الأسرار أو كلمات المرور أو ترويسات التوقيع.
- التفاصيل: [SECURITY.md](SECURITY.md).

## التوثيق

| الملف | المحتوى |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | المعمارية والتدفقات |
| [API_CONTRACT.md](API_CONTRACT.md) | عقد الجسر والـAPI المحلي |
| [SECURITY.md](SECURITY.md) | نموذج التهديد والضوابط |
| [DECISIONS.md](DECISIONS.md) | قرارات التصميم والمقايضات |
| [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) | المراحل والحالة |
| [V1.2.0_PLAN.md](V1.2.0_PLAN.md) | خطة الإصدار القادم وأولويات التنفيذ |
| [PROJECT_STATUS.md](PROJECT_STATUS.md) | حالة كل وظيفة |
| [KNOWN_ISSUES.md](KNOWN_ISSUES.md) | القيود المعروفة |
| [docs/SETUP.md](docs/SETUP.md) | التثبيت والإعداد |
| [docs/BACKUP_RESTORE.md](docs/BACKUP_RESTORE.md) | النسخ والاستعادة |
| [docs/BRIDGE_DEPLOYMENT.md](docs/BRIDGE_DEPLOYMENT.md) | نشر الجسر والسر |
| [docs/LARAVEL_DISCOVERY.md](docs/LARAVEL_DISCOVERY.md) | ما اكتُشف فعليًا في Laravel |
| [docs/TEST_REPORT.md](docs/TEST_REPORT.md) | نتائج الاختبارات |
| [docs/STORE_ACCEPTANCE_REPORT.md](docs/STORE_ACCEPTANCE_REPORT.md) | قبول تكامل المتجر |
| [docs/AI_ENGINE_ACCEPTANCE_REPORT.md](docs/AI_ENGINE_ACCEPTANCE_REPORT.md) | قبول محرك AI |
| [docs/KNOWLEDGE_ACCEPTANCE_REPORT.md](docs/KNOWLEDGE_ACCEPTANCE_REPORT.md) | قبول قاعدة المعرفة |
| [docs/CUSTOMER_SERVICE_ACCEPTANCE_REPORT.md](docs/CUSTOMER_SERVICE_ACCEPTANCE_REPORT.md) | قبول خدمة العملاء |
| [docs/CUSTOMER_SERVICE_REPORT.md](docs/CUSTOMER_SERVICE_REPORT.md) | تقرير خدمة العملاء التفصيلي |
| [docs/CHANNELS_ACCEPTANCE_REPORT.md](docs/CHANNELS_ACCEPTANCE_REPORT.md) | قبول القنوات |
| [docs/STABILITY_REPORT.md](docs/STABILITY_REPORT.md) | قبول الاستقرار |
| [docs/SECURITY_ACCEPTANCE_REPORT.md](docs/SECURITY_ACCEPTANCE_REPORT.md) | قبول الأمن |
| [docs/SECURITY_AUDIT_REPORT.md](docs/SECURITY_AUDIT_REPORT.md) | المراجعة الأمنية التفصيلية |
| [docs/FINAL_ACCEPTANCE_REPORT.md](docs/FINAL_ACCEPTANCE_REPORT.md) | الاعتماد النهائي وحواجزه |

## الترخيص

مستودع خاص. جميع الحقوق محفوظة.
