# تشغيل الخدمات — أوامر جاهزة للنسخ

كل أمر هنا مأخوذ من سكربتات المشروع الفعلية. انسخ الأمر كما هو؛ لا يحتاج تعديلًا إلا المسار أو المنفذ.

## الخدمات

| الخدمة | الأمر | المنفذ | تعمل على |
|---|---|---|---|
| الخادم والواجهة (API + لوحة الإدارة + المجدول في الخلفية) | `npm run up` | 4711 | Termux، Windows، SSH، Docker |
| المجدول والطوابير (نقطة دخول بديلة للخلفية فقط) | `npm run up:worker` | 4712 | جهاز/خادم مستقل |
| عامل Termux (ينفّذ قدرات الهاتف المسجّلة) | `node scripts/termux-worker.js` | — | هاتف Android |
| جسر Laravel على الاستضافة | `scp` ثم `php -l` | — | استضافة المتجر |
| تطبيق سطح المكتب (Electron) | `npm start` | — | Windows |
| Ollama (مزوّد الذكاء المحلي) | `ollama serve` | 11434 | أي جهاز |

## الأمر الموحد

نفس الأمر يعمل في Termux وSSH وCMD وPowerShell 7 لأن npm موجود في كلها:

**Termux / SSH (bash أو zsh):**

```bash
cd ~/alalamia-ai-commerce-desktop && npm ci && npm run up
```

**Windows CMD:**

```bat
cd C:\alalamia-ai-commerce-desktop && npm ci && npm run up
```

**Windows PowerShell 5.1** (لا يدعم `&&`):

```powershell
cd C:\alalamia-ai-commerce-desktop; npm ci; npm run up
```

**Docker (أي نظام فيه Docker):**

```bash
docker compose up -d --build
```

بعد التشغيل: الواجهة المحلية على `http://127.0.0.1:4711/`، ويطبع الخادم عناوين LAN الفعلية مثل `http://192.168.1.50:4711`. الفحص على `/health`، وللوصول من هاتف آخر يجب أن يكون الخادم مستمعًا على `0.0.0.0` وأن يسمح جدار الحماية بالمنفذ 4711 داخل الشبكة الخاصة فقط. للإيقاف `Ctrl+C`، وفي Docker `docker compose down`.

يكتشف تطبيق Android الخادم عبر NSD/mDNS عند توفر إعلان `_alalamia._tcp`، ثم عبر بث UDP على المنفذ 4712. إذا تعذر الاكتشاف، أدخل عنوان LAN يدويًا داخل التطبيق، مثل `http://192.168.1.50:4711`؛ لا تستخدم `127.0.0.1` من هاتف آخر لأنه يشير إلى الهاتف نفسه.

## 1. الخادم والواجهة

يشغّل API ولوحة الإدارة والمجدول في الخلفية داخل عملية واحدة.

```bash
npm run up
```

تحقق:

```bash
curl -s http://127.0.0.1:4711/health
```

المتوقع: `{"ok":true,"data":{"status":"ok",...}}`

منفذ أو مجلد بيانات مختلف:

```bash
npm run up -- --port 4720 --data-dir ~/alalamia-data
```

فحص المتطلبات فقط دون تشغيل (Node، الحزم، صلاحية المجلد، قفل الكتابة، المنفذ، Ollama، Docker):

```bash
npm run up:check
```

على أول تشغيل يُنشأ حساب `admin` وتُكتب كلمة مرور مؤقتة في `data/INITIAL_ADMIN_PASSWORD.txt` (صلاحية 600). غيّرها فور الدخول ثم احذف الملف. لتحديد كلمة المرور مسبقًا: `ALALAMIA_ADMIN_PASSWORD='...' npm run up`.

## 2. المجدول والطوابير

نقطة دخول مستقلة تشغّل المهام المجدولة والطوابير فقط.

```bash
npm run up:worker
```

تحقق: `curl -s http://127.0.0.1:4712/health`

مهم: قاعدة البيانات تستخدم قفل كاتب واحد على مجلد البيانات (`.alalamia-writer.lock`). لا تشغّل المجدول والخادم على نفس المجلد — الثاني سيفشل برسالة واضحة. للتشغيل المفصول استخدم `--data-dir` مختلفًا.

## 3. عامل Termux (الهاتف)

يعمل على الهاتف داخل Termux ويسحب الأوامر من الخادم. يحتاج جهازًا معتمدًا في «أجهزة Android» ثم اعتماد بصمة الجهاز.

```bash
pkg install nodejs-lts git -y
termux-wake-lock
cd ~/alalamia-ai-commerce-desktop
ALALAMIA_BACKEND_URL='https://your-host:4711' \
ALALAMIA_DEVICE_UUID='<uuid من لوحة الإدارة>' \
ALALAMIA_DEVICE_CREDENTIAL='<الاعتماد من لوحة الإدارة>' \
node scripts/termux-worker.js
```

دورة واحدة للاختبار ثم خروج:

```bash
ALALAMIA_BACKEND_URL='https://your-host:4711' ALALAMIA_DEVICE_UUID='...' ALALAMIA_DEVICE_CREDENTIAL='...' node scripts/termux-worker.js --once
```

لا يظهر كمتصل في مركز الأوامر إلا بعد نبضة خلال آخر 5 دقائق من جهاز معتمد. الملفات المسموحة للعامل: `worker.termux.status` و`worker.termux.project.scan` فقط.

## 4. جسر Laravel

ملف PHP واحد يُنشر بالنسخ، وليس خدمة محلية:

```bash
scp -P 65002 -i ~/.ssh/alalamia_hostinger bridge/ai-agent-bridge.php u581192920@147.93.88.146:~/domains/alalamia.shop/public_html/ai-agent-bridge.php
ssh -p 65002 -i ~/.ssh/alalamia_hostinger u581192920@147.93.88.146 'php -l ~/domains/alalamia.shop/public_html/ai-agent-bridge.php'
```

التحقق من داخل التطبيق: صفحة «الاتصال والجسر» ← «إعادة الاتصال والفحص». التفاصيل الكاملة في `docs/BRIDGE_DEPLOYMENT.md`.

## 5. تطبيق سطح المكتب (Electron)

```bash
npm start
```

يتطلب واجهة رسومية (Windows). على Termux لا يعمل؛ استخدم `npm run up` وافتح الواجهة من المتصفح.

## 6. Ollama

```bash
ollama serve
ollama pull qwen2.5:1.5b
```

تحقق: `curl -s http://127.0.0.1:11434/api/tags`

ثم في «إعدادات الذكاء»: النوع `ollama`، العنوان `http://127.0.0.1:11434`، النموذج `qwen2.5:1.5b`. إن كان الخادم في Docker فالعنوان من داخل الحاوية ليس `127.0.0.1`؛ استخدم `http://host.docker.internal:11434`.

## Docker

```bash
docker compose up -d --build      # بناء وتشغيل
docker compose ps                 # الحالة (healthy تعني أن /health يرد)
docker compose logs -f app        # السجلات
docker compose down               # إيقاف (البيانات تبقى في volume)
```

- البيانات في volume باسم `alalamia-data` مربوط بـ`/data` داخل الحاوية.
- كلمة مرور المدير الأولى: إما `ALALAMIA_ADMIN_PASSWORD=... docker compose up -d` أو اقرأ `/data/INITIAL_ADMIN_PASSWORD.txt`:

```bash
docker compose exec app cat /data/INITIAL_ADMIN_PASSWORD.txt
```

- نسخة احتياطية من البيانات:

```bash
docker compose cp app:/data ./data-backup
```

- الصورة تعمل بمستخدم `node` غير جذري، وفيها healthcheck على `/health`.

## متغيرات البيئة

| المتغير | الافتراضي | الاستخدام |
|---|---|---|
| `ALALAMIA_PORT` | 4711 | منفذ الخادم |
| `ALALAMIA_HOST` | 0.0.0.0 | واجهة الاستماع |
| `ALALAMIA_DATA_DIR` | `./data` | مجلد قاعدة البيانات والملفات |
| `ALALAMIA_WORKER_PORT` | 4712 | منفذ المجدول |
| `ALALAMIA_ADMIN_PASSWORD` | عشوائي | كلمة مرور `admin` عند أول تشغيل |
| `ALALAMIA_OLLAMA_URL` | `http://127.0.0.1:11434` | عنوان Ollama في فحص `npm run up:check` |
| `ALALAMIA_BACKEND_URL` | — | عنوان الخادم لعامل Termux (HTTPS خارج الشبكة المحلية) |
| `ALALAMIA_DEVICE_UUID` | — | معرّف الجهاز لعامل Termux |
| `ALALAMIA_DEVICE_CREDENTIAL` | — | اعتماد الجهاز لعامل Termux |
| `ALALAMIA_WORKER_STATE` | `~/.local/share/alalamia-termux/state.json` | ملف حالة عامل Termux |

## استكشاف الأخطاء

| العَرَض | السبب | الحل |
|---|---|---|
| `EADDRINUSE` | المنفذ مستخدم | `npm run up -- --port 4720` |
| «نسخة أخرى تعمل على نفس مجلد البيانات» | قفل الكاتب محجوز | أغلق النسخة الأخرى أو `--data-dir` آخر |
| `ناقص: sql.js` | لم تُثبّت الحزم | `npm ci` |
| فشل التثبيت على Termux | Node قديم | `pkg install nodejs-lts` (المطلوب ≥ 22.12) |
| لا أستطيع الدخول أول مرة | كلمة المرور في ملف | `cat data/INITIAL_ADMIN_PASSWORD.txt` |
| الهاتف لا يصل للخادم | جدار حماية/عنوان | اسمح للمنفذ 4711، واستخدم عنوان الشبكة المحلية |
| Termux يتوقف في الخلفية | تحسين البطارية | `termux-wake-lock` وأوقف تحسين البطارية للتطبيق |
| Ollama «غير متصل» في الإعدادات | لم يبدأ | `ollama serve` ثم أعد الاختبار |
