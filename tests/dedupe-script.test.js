'use strict';

// يشغّل سكربت الحذف فعليًا على قاعدة SQLite مؤقتة (بدون واجهة) لضمان أن --apply يحذف ويحفظ نسخة.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database, now } = require('../src/backend/db');
const { run, parseArgs } = require('../scripts/dedupe-android-data');

async function seed() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-dedupe-script-'));
  const db = new Database(dataDir);
  await db.init();
  const ts = now();
  db.run('INSERT INTO android_devices (device_uuid, device_name, status, approval_status, registered_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?)', ['uuid-a', 'هاتف', 'active', 'approved', ts, ts, ts]);
  const deviceId = db.get('SELECT id FROM android_devices WHERE device_uuid = ?', ['uuid-a']).id;
  for (const [sourceId, phone, normalized, updatedAt] of [
    ['c1', '+967711111111', '967711111111', '2026-12-01 10:00:00'],
    ['c2', '00967-711-111-111', '967711111111', '2026-12-09 10:00:00'],
    ['c3', '+967722222222', '967722222222', '2026-12-02 10:00:00']
  ]) {
    db.run('INSERT INTO android_contacts (device_id, source_id, display_name, phone_number, normalized_phone, contact_updated_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
      [deviceId, sourceId, `اسم ${sourceId}`, phone, normalized, updatedAt, updatedAt, updatedAt]);
  }
  db.flush();
  db.close();
  return dataDir;
}

function totals(dataDir) {
  const db = new Database(dataDir);
  return db.init().then(() => {
    const result = db.all('SELECT COUNT(*) AS n FROM android_contacts')[0].n;
    db.close();
    return result;
  });
}

test('رفض الخيارات غير الصالحة', () => {
  assert.throws(() => parseArgs(['--kind=bad']), /نوع غير صالح/);
  assert.throws(() => parseArgs(['--scope=everyone']), /نطاق غير صالح/);
  assert.throws(() => parseArgs(['--nope']), /خيار غير معروف/);
  assert.equal(parseArgs(['--apply', '--scope=device']).apply, true);
});

test('المعاينة لا تحذف شيئًا', async () => {
  const dataDir = await seed();
  const lines = [];
  const result = await run([`--data-dir=${dataDir}`], { log: (line) => lines.push(line) });
  assert.equal(result.preview.removedTotal, 1);
  assert.equal(result.applied, null);
  assert.equal(await totals(dataDir), 3, 'لم يُحذف شيء في المعاينة');
  assert.ok(lines.some((line) => line.includes('--apply')));
});

test('--apply يحذف المكرر ويترك نسخة احتياطية', async () => {
  const dataDir = await seed();
  const result = await run([`--data-dir=${dataDir}`, '--apply'], { log: () => {} });
  assert.equal(result.applied.removedTotal, 1);
  assert.equal(result.after.contacts, 2);
  assert.ok(result.backup && fs.existsSync(result.backup), 'نسخة احتياطية موجودة');
  assert.equal(await totals(dataDir), 2);
  const db = new Database(dataDir);
  await db.init();
  const kept = db.all('SELECT source_id FROM android_contacts ORDER BY source_id').map((row) => row.source_id);
  db.close();
  assert.deepEqual(kept, ['c2', 'c3'], 'بقي الأحدث');
});
