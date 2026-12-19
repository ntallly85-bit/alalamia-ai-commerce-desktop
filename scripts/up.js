'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PACKAGE = require(path.join(ROOT, 'package.json'));
const SERVICES = {
  server: { script: 'scripts/run-server.js', label: 'الخادم والواجهة', port: 4711, portEnv: 'ALALAMIA_PORT' },
  worker: { script: 'scripts/run-worker.js', label: 'المجدول والطوابير', port: 4712, portEnv: 'ALALAMIA_WORKER_PORT' }
};
const REQUIRED_MODULES = ['sql.js', 'ws', 'proper-lockfile', 'ssh2'];
const OLLAMA_URL = process.env.ALALAMIA_OLLAMA_URL || 'http://127.0.0.1:11434';

function parseArgs(argv) {
  const options = { service: 'server', check: false, json: false, help: false, port: null, dataDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') options.check = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--service') options.service = argv[++i];
    else if (arg.startsWith('--service=')) options.service = arg.split('=')[1];
    else if (arg === '--port') options.port = Number(argv[++i]);
    else if (arg.startsWith('--port=')) options.port = Number(arg.split('=')[1]);
    else if (arg === '--data-dir') options.dataDir = argv[++i];
    else if (arg.startsWith('--data-dir=')) options.dataDir = arg.split('=')[1];
    else throw new Error(`خيار غير معروف: ${arg}`);
  }
  if (!SERVICES[options.service]) throw new Error(`خدمة غير معروفة: ${options.service} (المتاح: ${Object.keys(SERVICES).join('، ')})`);
  if (options.port !== null && (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535)) throw new Error(`منفذ غير صالح: ${options.port}`);
  return options;
}

function usage() {
  return [
    'الاستخدام: node scripts/up.js [خيارات]',
    '',
    '  --service server|worker   الخدمة المطلوبة (الافتراضي: server)',
    '  --port <رقم>              منفذ التشغيل (الافتراضي: 4711 للخادم و4712 للمجدول)',
    '  --data-dir <مسار>         مجلد البيانات (الافتراضي: ./data)',
    '  --check                   فحص المتطلبات فقط دون تشغيل',
    '  --json                    إخراج الفحص بصيغة JSON',
    '  --help                    هذه الرسالة',
    '',
    'الأمر الموحد في Termux وSSH وCMD وPowerShell:',
    '  npm ci && npm run up',
    'والمسار المعزول بـDocker:',
    '  docker compose up -d --build'
  ].join('\n');
}

function atLeast(current, required) {
  const a = String(current).split('.').map(Number);
  const b = String(required).split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const left = a[i] || 0;
    const right = b[i] || 0;
    if (left !== right) return left > right;
  }
  return true;
}

function checkNode() {
  const required = String(PACKAGE.engines?.node || '').replace(/^[>=^~]+/, '');
  const ok = !required || atLeast(process.versions.node, required);
  return {
    key: 'node', label: 'إصدار Node.js', ok, blocking: true,
    detail: `${process.versions.node} (المطلوب ${PACKAGE.engines?.node || '—'})`,
    hint: ok ? null : 'Termux: pkg install nodejs — Windows: winget install OpenJS.NodeJS.LTS — أو نزّل من nodejs.org'
  };
}

function checkDependencies() {
  const missing = REQUIRED_MODULES.filter((name) => {
    try { require.resolve(name, { paths: [ROOT] }); return false; } catch { return true; }
  });
  return {
    key: 'dependencies', label: 'حزم الاعتماديات', ok: missing.length === 0, blocking: true,
    detail: missing.length ? `ناقص: ${missing.join(', ')}` : `${REQUIRED_MODULES.length} حزمة موجودة`,
    hint: missing.length ? 'شغّل: npm ci' : null
  };
}

function checkDataDir(dataDir) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const probe = path.join(dataDir, `.write-probe-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe, { force: true });
    return { key: 'dataDir', label: 'مجلد البيانات', ok: true, blocking: true, detail: dataDir, hint: null };
  } catch (error) {
    return { key: 'dataDir', label: 'مجلد البيانات', ok: false, blocking: true, detail: `${dataDir} — ${error.code || error.message}`, hint: 'اختر مجلدًا قابلًا للكتابة بـ--data-dir' };
  }
}

function checkWriterLock(dataDir) {
  const lockPath = path.join(dataDir, '.alalamia-writer.lock');
  if (!fs.existsSync(lockPath)) return { key: 'writerLock', label: 'قفل الكتابة', ok: true, blocking: true, detail: 'لا نسخة أخرى على نفس المجلد', hint: null };
  let held = true;
  try {
    const lockfile = require('proper-lockfile');
    held = lockfile.checkSync(dataDir, { lockfilePath: lockPath });
  } catch {
    held = false;
  }
  return {
    key: 'writerLock', label: 'قفل الكتابة', ok: !held, blocking: true,
    detail: held ? 'نسخة أخرى تعمل على نفس مجلد البيانات' : 'قفل قديم غير فعّال',
    hint: held ? 'أغلق النسخة الأخرى، أو استخدم --data-dir آخر' : null
  };
}

function checkPort(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', (error) => resolve({
      key: 'port', label: 'المنفذ', ok: false, blocking: true,
      detail: `${port} — ${error.code === 'EADDRINUSE' ? 'مستخدم بالفعل' : error.code || error.message}`,
      hint: `أوقف الخدمة التي تستخدم ${port} أو شغّل بمنفذ آخر: npm run up -- --port 4720`
    }));
    probe.once('listening', () => probe.close(() => resolve({ key: 'port', label: 'المنفذ', ok: true, blocking: true, detail: String(port), hint: null })));
    probe.listen(port, '127.0.0.1');
  });
}

async function checkOllama() {
  try {
    const response = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(1500) });
    const data = await response.json();
    const models = (data.models || []).map((item) => item.name);
    return {
      key: 'ollama', label: 'Ollama (اختياري)', ok: true, blocking: false,
      detail: models.length ? `متصل · ${models.length} نموذج: ${models.slice(0, 3).join(', ')}` : 'متصل بلا نماذج منزّلة',
      hint: models.length ? null : 'نزّل نموذجًا: ollama pull qwen2.5:1.5b'
    };
  } catch {
    return {
      key: 'ollama', label: 'Ollama (اختياري)', ok: false, blocking: false,
      detail: `غير متصل على ${OLLAMA_URL}`,
      hint: 'شغّله بـ«ollama serve» أو وجّه المزود من صفحة إعدادات الذكاء'
    };
  }
}

function checkDocker() {
  const version = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
  const ok = version.status === 0;
  return {
    key: 'docker', label: 'Docker Compose (اختياري)', ok, blocking: false,
    detail: ok ? version.stdout.trim().split('\n')[0] : 'غير مثبت',
    hint: ok ? 'للتشغيل المعزول: docker compose up -d --build' : null
  };
}

function checkRuntime() {
  const termux = Boolean(process.env.PREFIX && process.env.PREFIX.includes('com.termux'));
  const notes = [];
  if (termux) notes.push('Termux: شغّل «termux-wake-lock» قبل التشغيل الطويل');
  if (process.platform === 'win32') notes.push('Windows: اسمح للبرنامج في جدار الحماية للوصول من الهاتف');
  return {
    key: 'runtime', label: 'بيئة التشغيل', ok: true, blocking: false,
    detail: `${process.platform}/${os.arch()}${termux ? ' · Termux' : ''}`,
    hint: notes.length ? notes.join(' — ') : null
  };
}

async function preflight(options) {
  const checks = [checkNode(), checkDependencies(), checkDataDir(options.dataDir), checkWriterLock(options.dataDir), await checkPort(options.port), checkRuntime(), await checkOllama(), checkDocker()];
  return checks;
}

function render(options, checks) {
  const lines = [`تشغيل ${SERVICES[options.service].label} — فحص المتطلبات`, ''];
  for (const item of checks) {
    const mark = item.ok ? '✓' : item.blocking ? '✗' : '!';
    lines.push(`${mark} ${item.label}: ${item.detail}`);
    if (!item.ok && item.hint) lines.push(`    ← ${item.hint}`);
  }
  const blocking = checks.filter((item) => item.blocking && !item.ok);
  lines.push('');
  lines.push(blocking.length ? `غير جاهز للتشغيل: ${blocking.map((item) => item.label).join('، ')}` : 'كل المتطلبات الأساسية جاهزة.');
  return lines.join('\n');
}

function readyMessage(service, address, dataDir) {
  const lanUrls = Object.values(os.networkInterfaces()).flat()
    .filter((item) => item && item.family === 'IPv4' && !item.internal)
    .map((item) => `http://${item.address}:${address.port}`);
  const lines = [
    '',
    `${SERVICES[service].label} يعمل الآن.`,
    `  الواجهة: http://127.0.0.1:${address.port}/`,
    ...(lanUrls.length ? [`  عناوين LAN: ${lanUrls.join(', ')}`] : ['  عناوين LAN: لم يُعثر على بطاقة شبكة خارجية']),
    `  الفحص:   http://127.0.0.1:${address.port}/health`,
    `  البيانات: ${dataDir}`
  ];
  const passwordFile = path.join(dataDir, 'INITIAL_ADMIN_PASSWORD.txt');
  if (fs.existsSync(passwordFile)) {
    lines.push(`  أول تشغيل: كلمة مرور المدير المؤقتة في ${passwordFile} (المستخدم admin)`);
  }
  lines.push('  للإيقاف: Ctrl+C');
  return lines.join('\n');
}

async function run(options) {
  const { start } = require('../src/backend');
  const { address } = await start({ dataDir: options.dataDir, port: options.port, backgroundEnabled: true });
  console.log(readyMessage(options.service, address, options.dataDir));
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(usage());
    return 0;
  }
  options.dataDir = options.dataDir || process.env.ALALAMIA_DATA_DIR || path.join(ROOT, 'data');
  options.port = options.port || Number(process.env[SERVICES[options.service].portEnv] || SERVICES[options.service].port);
  const checks = await preflight(options);
  if (options.json) console.log(JSON.stringify({ service: options.service, port: options.port, dataDir: options.dataDir, checks }, null, 2));
  else console.log(render(options, checks));
  const blocking = checks.filter((item) => item.blocking && !item.ok);
  if (options.check) return blocking.length ? 1 : 0;
  if (blocking.length) return 1;
  await run(options);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { if (code) process.exitCode = code; }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { main, parseArgs, preflight, SERVICES };
