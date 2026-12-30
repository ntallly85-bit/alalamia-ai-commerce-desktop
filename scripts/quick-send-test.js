#!/usr/bin/env node
'use strict';

// اختبار الإرسال السريع: يرسل رسالة واحدة مباشرة (بلا موافقة) عبر جهاز Android محدد.
const DEFAULT_BASE = process.env.ALALAMIA_BASE_URL || 'http://127.0.0.1:4711';

function parseArgs(argv) {
  const options = { base: DEFAULT_BASE, device: null, phone: '', message: 'رسالة اختبار من العالمية', mode: 'live', token: '', user: 'admin', password: '', timeoutSeconds: 90, json: false };
  for (const arg of argv) {
    const [flag, value] = arg.split('=');
    if (flag === '--help' || flag === '-h') options.help = true;
    else if (flag === '--json') options.json = true;
    else if (flag === '--base') options.base = value || options.base;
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
  if (!Number.isSafeInteger(options.device) || options.device <= 0) throw new Error('--device مطلوب (مثال: --device=8)');
  if (!/^\d{7,15}$/.test(options.phone)) throw new Error('--phone مطلوب بأرقام فقط (مثال: --phone=777255617)');
  if (!['live', 'dry_run'].includes(options.mode)) throw new Error('--mode يجب أن يكون live أو dry_run');
  return options;
}

function usage() {
  console.log(`الاستخدام: node scripts/quick-send-test.js --device=8 --phone=777255617 [خيارات]

  --device=<id>        معرّف جهاز Android (من صفحة الأجهزة)
  --phone=<digits>     رقم المستلم (مثال: 777255617)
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

  const customers = await request(base, `/api/store/customers?q=${options.phone}&pageSize=5`, { token });
  const match = (customers.items || []).find((item) => String(item.phone || '').replace(/\D/g, '').endsWith(options.phone));
  if (!match) throw new Error(`الرقم ${options.phone} غير موجود بين عملاء المتجر؛ أرسل إلى رقم مسجّل أو أضف العميل أولًا`);
  log(`العميل: ${match.name || 'بدون اسم'} · ${match.phone} · طلبات ${match.orders}`);

  const payload = {
    mode: options.mode,
    channel: 'sms',
    accountId: options.device,
    audience: { mode: 'single', customerKeys: [match.key] },
    message: { body: options.message }
  };
  const preview = await request(base, '/api/marketing/quick-send/preview', { method: 'POST', token, body: payload });
  log(`المعاينة: مقبول ${preview.eligibleCount} · مستبعد ${preview.excludedCount} · جاهز ${preview.readiness?.ready ? 'نعم' : 'لا'}`);
  if (!preview.readiness?.ready) throw new Error(`المعاينة غير جاهزة: ${(preview.readiness?.blockers || []).join('، ')}`);
  if (!preview.eligibleCount) throw new Error('لا يوجد مستلم مؤهل');

  const result = await request(base, '/api/marketing/quick-send', { method: 'POST', token, body: { ...payload, confirm: true, approvalMode: 'direct' } });
  log(`أُنشئت العملية #${result.send.id} بحالة ${result.send.status}`);
  const deadline = Date.now() + options.timeoutSeconds * 1000;
  let current = result.send;
  while (Date.now() < deadline && ['queued', 'sending'].includes(current.status)) {
    await sleep(3000);
    current = (await request(base, `/api/marketing/quick-sends/${result.send.id}`, { token })).send || current;
    log(`الحالة: ${current.status}`);
  }
  const recipients = current.recipients || current.results || [];
  for (const item of recipients) log(`  ${item.customerKey || item.phone || ''}: ${item.status}${item.error ? ` (${item.error})` : ''}${item.deviceName ? ` على ${item.deviceName}` : ''}`);
  if (options.json) log(JSON.stringify({ send: current, preview: { eligible: preview.eligibleCount, excluded: preview.excludedCount } }, null, 2));
  return { send: current, preview };
}

if (require.main === module) {
  run(process.argv.slice(2)).then(() => process.exit(0)).catch((error) => {
    console.error(`فشل: ${error.message}`);
    process.exit(1);
  });
}

module.exports = { run, parseArgs };
