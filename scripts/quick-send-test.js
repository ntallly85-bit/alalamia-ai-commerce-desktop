#!/usr/bin/env node
'use strict';

// اختبار الإرسال السريع: يرسل رسالة واحدة مباشرة (بلا موافقة) عبر جهاز Android محدد.
const DEFAULT_BASE = process.env.ALALAMIA_BASE_URL || 'http://127.0.0.1:4711';

function parseArgs(argv) {
  const options = {
    base: DEFAULT_BASE, channel: 'sms', device: null, phone: '', name: '', title: 'العالمية', whatsappTo: '', whatsappDevice: null, diagnose: false, followSeconds: 90, noFollow: false,
    message: 'رسالة اختبار من العالمية', mode: 'live', token: '', user: 'admin', password: '', timeoutSeconds: 90, json: false
  };
  for (const arg of argv) {
    const [flag, value] = arg.split('=');
    if (flag === '--help' || flag === '-h') options.help = true;
    else if (flag === '--json') options.json = true;
    else if (flag === '--base') options.base = value || options.base;
    else if (flag === '--channel') options.channel = value || options.channel;
    else if (flag === '--name') options.name = value || '';
    else if (flag === '--whatsapp-to') options.whatsappTo = String(value || '').replace(/\D/g, '');
    else if (flag === '--whatsapp-device') options.whatsappDevice = Number(value);
    else if (flag === '--diagnose') options.diagnose = true;
    else if (flag === '--follow-timeout') options.followSeconds = Number(value) || options.followSeconds;
    else if (flag === '--no-follow') options.noFollow = true;
    else if (flag === '--dry-run') options.mode = 'dry_run';
    else if (flag === '--title') options.title = value || options.title;
    else if (flag === '--device') options.device = Number(value);
    else if (flag === '--phone') options.phone = String(value || '').replace(/\D/g, '');
    else if (flag === '--message') options.message = value || options.message;
    else if (flag === '--mode') options.mode = value || options.mode;
    else if (flag === '--token') options.token = value || '';
    else if (flag === '--user') options.user = value || options.user;
    else if (flag === '--password') options.password = value || '';
    else if (flag === '--timeout') options.timeoutSeconds = Number(value) || options.timeoutSeconds;
    else throw new Error(`خيار غير معروف: ${arg}`);
  }
  if (options.help) return options;
  if (!['sms', 'whatsapp_device', 'firebase'].includes(options.channel)) throw new Error('--channel يجب أن يكون sms أو whatsapp_device أو firebase');
  if (!options.diagnose && !options.phone && !options.name) throw new Error('حدد المستلم بـ --phone أو --name');
  if (!options.diagnose && options.channel !== 'firebase' && (!Number.isSafeInteger(options.device) || options.device <= 0)) throw new Error('--device مطلوب لقنوات الهاتف (مثال: --device=8)');
  if (options.phone && !/^\d{7,15}$/.test(options.phone)) throw new Error('--phone بأرقام فقط (مثال: --phone=777255617)');
  if (options.whatsappTo && !/^\d{7,15}$/.test(options.whatsappTo)) throw new Error('--whatsapp-to بأرقام فقط');
  if (options.whatsappTo && (!Number.isSafeInteger(options.whatsappDevice) || options.whatsappDevice <= 0)) throw new Error('--whatsapp-device مطلوب مع --whatsapp-to');
  if (!['live', 'dry_run'].includes(options.mode)) throw new Error('--mode يجب أن يكون live أو dry_run');
  return options;
}

function usage() {
  console.log(`الاستخدام: node scripts/quick-send-test.js --channel=firebase --name="salah ssq" --whatsapp-to=777255617 --whatsapp-device=8 [خيارات]

  --channel=<name>     sms | whatsapp_device | firebase (افتراضي sms)
  --device=<id>        معرّف جهاز Android (مطلوب لقنوات الهاتف)
  --phone=<digits>     رقم المستلم (مثال: 777255617)
  --name=<text>        اسم العميل في المتجر (مثال: salah ssq)
  --title=<text>       عنوان الإشعار (قناة firebase فقط)
  --whatsapp-to=<digits>   إرسال واتساب من الهاتف لنفس التشغيل (مثال: 777255617)
  --whatsapp-device=<id>   جهاز الأندرويد المستخدم لواتساب
  --diagnose           فحص جاهزية النسخة المشغّلة (لا يرسل شيئًا)
  --follow-timeout=<s> حد متابعة الحالة بالثواني (افتراضي 90)
  --no-follow          لا تتابع الحالة (تُطبع المعرّف وتخرج)
  --dry-run            معاينة وتنفيذ تجريبي بلا إرسال
  --message=<text>     نص الرسالة (افتراضي: رسالة اختبار من العالمية)
  --mode=live|dry_run  إرسال حقيقي أو تجربة بلا إرسال (افتراضي live)
  --base=<url>         عنوان الخادم المحلي (افتراضي http://127.0.0.1:4711)
  --token=<jwt>        رمز جاهز بدل تسجيل الدخول
  --user=<name>        اسم المستخدم (افتراضي admin)
  --password=<pass>    كلمة المرور (أو ALALAMIA_PASSWORD)
  --timeout=<seconds>  مدة متابعة حالة الإرسال (افتراضي 90)
  --json               إخراج JSON فقط
  -h, --help           هذه الرسالة`);
}

async function request(base, route, { method = 'GET', token = '', body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${base}${route}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok === false) {
    const error = new Error(payload?.error?.message || `فشل الطلب ${route} (${response.status})`);
    error.status = response.status;
    error.code = payload?.error?.code;
    throw error;
  }
  return payload.data ?? payload;
}

// حكم التشخيص: لا ندّعي التوافق إن تعذّر فحص الأجهزة أو كان الخادم قديمًا.
function diagnoseVerdict(report = {}) {
  const minVersion = report.outdatedDevices?.[0]?.whatsappSend?.minAppVersion || '1.3.0';
  if (report.outdatedDevices?.length) {
    return `تطبيق الهاتف أقدم من ${minVersion} على الأجهزة: ${report.outdatedDevices.map((device) => `#${device.id}`).join(', ')} — ثبّت APK ${minVersion} أو أحدث`;
  }
  if (report.devicesError) {
    return `تعذّر فحص الأجهزة (${report.devicesError}); تحقق من صلاحية اللوحة ومسار /api/android/devices`;
  }
  if (report.serverFeatures && !report.serverHasVersionGate) {
    return 'الخادم المشغّل قديم: لا يوجد فحص توافق إصدار التطبيق — أوقف كل نسخ الخادم ثم شغّلها من جديد بعد git pull';
  }
  if (!report.whatsappDeviceChannel || !report.fcmSettingsRoute) {
    return 'النسخة المشغّلة قديمة — أغلق التطبيق بالكامل وأعد تشغيله بعد git pull';
  }
  const unknown = (report.devices || []).filter((device) => device.whatsappSend && device.whatsappSend.supported === 'unknown');
  if (report.devices && !report.devices.length) return 'لا يوجد جهاز أندرويد مسجّل؛ اربط الهاتف أولًا';
  if (unknown.length) return `إصدار التطبيق غير مُبلَّغ على الأجهزة: ${unknown.map((device) => `#${device.id}`).join(', ')} — افتح التطبيق ليرسل إصداره`;
  return 'النسخة المشغّلة محدّثة والأجهزة متوافقة';
}

async function run(argv, { log = console.log, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const options = parseArgs(argv);
  if (options.help) { usage(); return { help: true }; }
  const base = options.base.replace(/\/$/, '');
  let token = options.token;
  if (!token) {
    const password = options.password || process.env.ALALAMIA_PASSWORD || '';
    if (!password) throw new Error('كلمة مرور الموظف مطلوبة: --password=... أو ALALAMIA_PASSWORD');
    const login = await request(base, '/api/auth/login', { method: 'POST', body: { username: options.user, password } });
    token = login.token;
  }

  async function findCustomer(term) {
    const customers = await request(base, `/api/store/customers?q=${encodeURIComponent(term)}&pageSize=25`, { token });
    const items = customers.items || [];
    const digits = String(term).replace(/\D/g, '');
    const match = digits
      ? items.find((item) => String(item.phone || '').replace(/\D/g, '').endsWith(digits))
      : items.find((item) => String(item.name || '').trim().toLowerCase().includes(String(term).trim().toLowerCase()));
    if (!match) throw new Error(`لم أجد العميل «${term}» بين عملاء المتجر؛ تحقق من الاسم أو الرقم`);
    return match;
  }

  async function follow(sendId) {
    // المسار يعيد العملية مباشرة؛ ندعم الشكلين لتفادي undefined.
    const readSend = async () => {
      const payload = await request(base, `/api/marketing/quick-sends/${sendId}`, { token });
      return payload?.send || payload;
    };
    let current = await readSend();
    const deadline = Date.now() + Math.max(10, options.followSeconds) * 1000;
    const terminal = new Set(['completed', 'partially_succeeded', 'failed', 'uncertain', 'cancelled']);
    const seen = new Set([`${current.status}`]);
    const printRecipients = () => {
      for (const item of current.recipients || []) {
        if (item.eligibility !== 'eligible') continue;
        log(`  · ${item.name || item.customerKey}: ${item.status}${item.providerStatus ? ` [${item.providerStatus}]` : ''}${item.failureReason ? ` — ${item.failureReason}` : ''}`);
      }
    };
    log(`  الحالة: ${current.status} (${current.statusLabel})`);
    printRecipients();
    while (!options.noFollow && !terminal.has(current.status) && Date.now() < deadline) {
      await sleep(2000);
      current = await readSend();
      const key = `${current.status}|${(current.recipients || []).map((item) => item.status).join(',')}`;
      if (!seen.has(key)) {
        seen.add(key);
        log(`  الحالة: ${current.status} (${current.statusLabel})`);
        printRecipients();
      }
    }
    if (!terminal.has(current.status)) {
      log('');
      log(`لم تكتمل العملية #${current.id} خلال ${options.followSeconds} ثانية.`);
      log(`آخر حالة: ${current.status} (${current.statusLabel}) · الموعد النهائي: ${current.deadlineAt || 'غير محدد'}`);
      const pending = (current.recipients || []).filter((item) => item.eligibility === 'eligible' && !['sent', 'accepted', 'failed', 'uncertain', 'timeout', 'not_sent', 'dry_run'].includes(item.status));
      if (pending.length) log(`بانتظار نتيجة: ${pending.map((item) => `${item.name || item.customerKey}=${item.status}`).join(' · ')}`);
      const events = current.events || [];
      if (events.length) log(`آخر الأحداث: ${events.slice(-3).map((event) => `${event.at} ${event.type}${event.statusAfter ? ` → ${event.statusAfter}` : ''}`).join(' | ')}`);
      log('المتابعة توقفت فقط؛ العملية لم تُلغَ. تابعها بـ --no-follow أو من اللوحة.');
    }
    return current;
  }

  async function sendVia({ channel, customerKey, accountId, title, body }) {
    const payload = {
      mode: options.mode,
      channel,
      ...(accountId ? { accountId } : {}),
      audience: { mode: 'single', customerKeys: [customerKey] },
      message: channel === 'firebase' ? { title, body } : { body }
    };
    const preview = await request(base, '/api/marketing/quick-send/preview', { method: 'POST', token, body: payload });
    log(`  المعاينة (${channel}): مقبول ${preview.eligibleCount} · مستبعد ${preview.excludedCount} · جاهز ${preview.readiness?.ready ? 'نعم' : 'لا'}`);
    if (!preview.readiness?.ready) throw new Error(`المعاينة غير جاهزة: ${(preview.readiness?.blockers || []).join('، ')}`);
    if (!preview.eligibleCount) throw new Error('لا يوجد مستلم مؤهل');
    const result = await request(base, '/api/marketing/quick-send', { method: 'POST', token, body: { ...payload, confirm: true, approvalMode: 'direct' } });
    log(`  أُنشئت العملية #${result.send.id} بحالة ${result.send.status}`);
    return { preview, send: await follow(result.send.id) };
  }

  if (options.diagnose) {
    // فحص النسخة المشغّلة والتوافق قبل أي إرسال حقيقي.
    const report = {};
    try {
      const health = await request(base, '/health', { token: null });
      report.serverVersion = health.version || null;
      report.serverFeatures = health.features || [];
      report.serverHasVersionGate = (health.features || []).includes('app-version-gate');
    } catch (error) { report.healthError = error.message; }
    try {
      const channels = await request(base, '/api/marketing/channels', { token });
      const codes = (channels.items || []).map((item) => item.code);
      report.channels = codes;
      report.whatsappDeviceChannel = codes.includes('whatsapp_device');
      report.firebaseChannel = codes.includes('firebase');
    } catch (error) { report.channelsError = error.message; }
    try {
      const settings = await request(base, '/api/notifications/fcm/settings', { token });
      report.fcmSettings = settings;
      report.fcmSettingsRoute = true;
    } catch (error) { report.fcmSettingsRoute = false; report.fcmSettingsError = error.message; }
    try {
      const devices = await request(base, '/api/android/devices', { token });
      report.devices = (devices.items || []).map((device) => ({
        id: device.id,
        name: device.deviceName,
        status: device.status,
        appVersion: device.appVersion,
        whatsappSend: device.capabilities?.whatsappSend || null
      }));
      report.outdatedDevices = report.devices.filter((device) => device.whatsappSend && device.whatsappSend.supported === false);
    } catch (error) { report.devicesError = error.message; }
    report.verdict = diagnoseVerdict(report);
    log(JSON.stringify(report, null, 2));
    return report;
  }

  const primary = await findCustomer(options.phone || options.name);
  log(`العميل: ${primary.name || 'بدون اسم'} · ${primary.phone || 'بلا هاتف'} · طلبات ${primary.orders}`);

  const failures = [];
  let result = null;
  let whatsapp = null;

  // فحص FCM استرشادي فقط: النسخة القديمة من الديسكتوب لا تعرف هذا المسار.
  if (options.channel === 'firebase') {
    try {
      const settings = await request(base, '/api/notifications/fcm/settings', { token });
      log(`وضع FCM: ${settings.mode}${settings.liveEnabled ? ' (allowLive)' : ' بلا allowLive'} — ${settings.liveActive ? 'إرسال حقيقي' : 'تجربة فقط'}`);
      if (options.mode === 'live' && !settings.liveActive) throw new Error('إشعارات Firebase غير مفعّلة للإرسال الحقيقي؛ فعّل live + allowLive من لوحة التحكم أولًا');
    } catch (error) {
      if (/المسار غير موجود/.test(String(error.message))) {
        log('تنبيه: النسخة المشغّلة من الديسكتوب قديمة (لا يوجد مسار إعدادات FCM). حدّثها وأعد تشغيلها، أو استخدم --channel=whatsapp_device.');
      } else {
        throw error;
      }
    }
  }

  log(`إرسال عبر ${options.channel}...`);
  try {
    result = await sendVia({
      channel: options.channel,
      customerKey: primary.key,
      accountId: options.channel === 'firebase' ? null : options.device,
      title: options.title,
      body: options.message
    });
  } catch (error) {
    failures.push(`${options.channel}: ${error.message}`);
    log(`فشل ${options.channel}: ${error.message}`);
  }

  if (options.whatsappTo) {
    try {
      const target = await findCustomer(options.whatsappTo);
      log(`واتساب إلى ${target.phone || options.whatsappTo} عبر الجهاز #${options.whatsappDevice}...`);
      whatsapp = await sendVia({ channel: 'whatsapp_device', customerKey: target.key, accountId: options.whatsappDevice, title: options.title, body: options.message });
    } catch (error) {
      failures.push(`whatsapp_device: ${error.message}`);
      log(`فشل whatsapp_device: ${error.message}`);
    }
  }

  if (options.json) log(JSON.stringify({ primary: result?.send || null, whatsapp: whatsapp?.send || null, failures }, null, 2));
  if (failures.length) {
    const error = new Error(failures.join(' | '));
    error.partial = { primary: result?.send || null, whatsapp: whatsapp?.send || null };
    throw error;
  }
  return { ...result, whatsapp };
}

if (require.main === module) {
  run(process.argv.slice(2)).then(() => process.exit(0)).catch((error) => {
    console.error(`فشل: ${error.message}`);
    process.exit(1);
  });
}

module.exports = { run, parseArgs, diagnoseVerdict };
