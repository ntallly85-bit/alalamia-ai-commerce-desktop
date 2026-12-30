#!/usr/bin/env node
'use strict';

// حذف بيانات Android المكررة من قاعدة الجهاز: معاينة افتراضيًا، و--apply للحذف مع نسخة احتياطية.
const fs = require('fs');
const path = require('path');
const { Database } = require('../src/backend/db');
const { createAndroidDataService } = require('../src/backend/services/android-data');

const KINDS = ['all', 'contacts', 'messages', 'calls', 'notifications'];
const SCOPES = ['all', 'device'];

function parseArgs(argv) {
  const options = { apply: false, kind: 'all', scope: 'all', json: false, dataDir: '' };
  for (const arg of argv) {
    if (arg === '--apply') options.apply = true;
    else if (arg === '--json') options.json = true;
    else if (arg.startsWith('--kind=')) options.kind = arg.slice(7);
    else if (arg.startsWith('--scope=')) options.scope = arg.slice(8);
    else if (arg.startsWith('--data-dir=')) options.dataDir = arg.slice(11);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`خيار غير معروف: ${arg}`);
  }
  if (!KINDS.includes(options.kind)) throw new Error(`نوع غير صالح: ${options.kind} (${KINDS.join('|')})`);
  if (!SCOPES.includes(options.scope)) throw new Error(`نطاق غير صالح: ${options.scope} (${SCOPES.join('|')})`);
  return options;
}

function usage() {
  console.log(`الاستخدام: node scripts/dedupe-android-data.js [خيارات]

  --apply                 حذف فعلي (بدونه عرض معاينة فقط)
  --kind=<type>           all | contacts | messages | calls | notifications
  --scope=<scope>         all (يحذف التكرار بين الأجهزة) | device (داخل كل جهاز)
  --data-dir=<path>       مجلد البيانات (افتراضي: data أو ALALAMIA_DATA_DIR)
  --json                  إخراج JSON للبرامج النصية
  -h, --help              هذه الرسالة`);
}

function describe(kind, info) {
  const names = { contacts: 'جهات الاتصال', messages: 'الرسائل', calls: 'المكالمات', notifications: 'الإشعارات' };
  return `${names[kind] || kind}: مكرر ${info.removed} من ${info.scanned}`;
}

async function run(argv, { log = console.log } = {}) {
  const options = parseArgs(argv);
  if (options.help) { usage(); return { help: true }; }
  const dataDir = options.dataDir || process.env.ALALAMIA_DATA_DIR || path.join(__dirname, '..', 'data');
  const db = new Database(dataDir);
  await db.init();
  try {
    const service = createAndroidDataService({ db, logs: { info() {} }, events: { emit() {} } });
    const before = service.summary().totals;
    const preview = service.dedupe({ kind: options.kind, scope: options.scope, dryRun: true });
    let applied = null;
    let backup = null;
    if (options.apply && preview.removedTotal > 0) {
      if (fs.existsSync(db.file)) {
        backup = `${db.file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
        fs.copyFileSync(db.file, backup);
      }
      applied = service.dedupe({ kind: options.kind, scope: options.scope, dryRun: false });
      db.flush();
    }
    const after = service.summary().totals;
    const result = { dataDir, apply: options.apply, kind: options.kind, scope: options.scope, before, preview, applied, after, backup };
    if (options.json) log(JSON.stringify(result, null, 2));
    else {
      log(`قاعدة البيانات: ${db.file}`);
      log(`قبل: ${Object.entries(before).map(([k, v]) => `${k}=${v}`).join(' ')}`);
      for (const [kind, info] of Object.entries(preview.kinds)) log(`  ${describe(kind, info)}`);
      log(`إجمالي المكرر: ${preview.removedTotal}`);
      if (applied) {
        log(`تم الحذف: ${applied.removedTotal}`);
        log(`بعد: ${Object.entries(after).map(([k, v]) => `${k}=${v}`).join(' ')}`);
        if (backup) log(`نسخة احتياطية: ${backup}`);
      } else if (options.apply) {
        log('لا يوجد مكرر للحذف.');
      } else {
        log('لتنفيذ الحذف أعد الأمر مع --apply');
      }
    }
    return result;
  } finally {
    db.close();
  }
}

if (require.main === module) {
  run(process.argv.slice(2)).then(() => process.exit(0)).catch((error) => {
    console.error(`فشل: ${error.message}`);
    process.exit(1);
  });
}

module.exports = { run, parseArgs };
