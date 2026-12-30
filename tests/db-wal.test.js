'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { Database } = require('../src/backend/db');

function tempDir(prefix = 'alalamia-wal-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors on Windows
  }
}

test('WAL mode and required PRAGMAs are enabled with better-sqlite3', async () => {
  const dir = tempDir();
  const db = new Database(dir);
  try {
    await db.init();
    assert.equal(db.driver, 'better-sqlite3');
    const journalMode = db.get('PRAGMA journal_mode');
    assert.equal(String(journalMode.journal_mode || Object.values(journalMode)[0]).toLowerCase(), 'wal');

    const sync = db.get('PRAGMA synchronous');
    // NORMAL = 1
    assert.equal(Number(sync.synchronous ?? Object.values(sync)[0]), 1);

    const busy = db.get('PRAGMA busy_timeout');
    assert.equal(Number(busy.timeout ?? busy.busy_timeout ?? Object.values(busy)[0]), 5000);

    const fk = db.get('PRAGMA foreign_keys');
    assert.equal(Number(fk.foreign_keys ?? Object.values(fk)[0]), 1);

    const walAuto = db.get('PRAGMA wal_autocheckpoint');
    assert.equal(Number(walAuto.wal_autocheckpoint ?? Object.values(walAuto)[0]), 1000);

    const cacheSize = db.get('PRAGMA cache_size');
    assert.equal(Number(cacheSize.cache_size ?? Object.values(cacheSize)[0]), -64000);
  } finally {
    db.close();
    cleanup(dir);
  }
});

test('1000 sequential inserts complete in under 200ms', async () => {
  const dir = tempDir();
  const db = new Database(dir);
  try {
    await db.init();
    const start = performance.now();
    db.transaction(() => {
      for (let i = 0; i < 1000; i += 1) {
        db.run(
          'INSERT INTO logs (level, source, message, meta, created_at) VALUES (?,?,?,?,?)',
          ['info', 'wal-bench', `entry-${i}`, null, new Date().toISOString()]
        );
      }
    });
    const elapsedMs = performance.now() - start;
    const count = db.get('SELECT COUNT(*) AS n FROM logs WHERE source = ?', ['wal-bench']);
    assert.equal(Number(count.n), 1000);
    assert.ok(elapsedMs < 200, `Expected <200ms for 1000 inserts, got ${elapsedMs.toFixed(1)}ms`);
  } finally {
    db.close();
    cleanup(dir);
  }
});

test('WAL file size stays under 10MB after normal writes and checkpoint', async () => {
  const dir = tempDir();
  const db = new Database(dir);
  try {
    await db.init();
    db.transaction(() => {
      for (let i = 0; i < 2000; i += 1) {
        db.run(
          'INSERT INTO logs (level, source, message, meta, created_at) VALUES (?,?,?,?,?)',
          ['info', 'wal-size', `msg-${i}-${'x'.repeat(64)}`, null, new Date().toISOString()]
        );
      }
    });
    const walFile = `${db.file}-wal`;
    if (fs.existsSync(walFile)) {
      const size = fs.statSync(walFile).size;
      assert.ok(size <= 10 * 1024 * 1024, `WAL file exceeded 10MB: ${size}`);
    }
  } finally {
    db.close();
    cleanup(dir);
  }
});

test('SIGKILL during writes recovers cleanly with zero lost committed rows', async () => {
  const dir = tempDir();
  const workerScript = path.join(dir, 'writer.js');
  const progressFile = path.join(dir, 'committed.txt');
  const dbModulePath = require.resolve('../src/backend/db');

  fs.writeFileSync(workerScript, `
    'use strict';
    const fs = require('fs');
    const { Database } = require(${JSON.stringify(dbModulePath)});
    (async () => {
      const db = new Database(${JSON.stringify(dir)});
      await db.init();
      let committed = 0;
      for (let i = 0; i < 10000; i += 1) {
        db.run(
          'INSERT INTO logs (level, source, message, meta, created_at) VALUES (?,?,?,?,?)',
          ['info', 'crash-test', 'row-' + i, null, new Date().toISOString()]
        );
        committed += 1;
        if (committed % 50 === 0) {
          fs.writeFileSync(${JSON.stringify(progressFile)}, String(committed));
          if (committed === 200) {
            process.stdout.write('READY\\n');
          }
        }
      }
    })();
  `);

  const child = spawn(process.execPath, [workerScript], { stdio: ['ignore', 'pipe', 'pipe'] });
  let ready = false;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Writer child did not reach READY')), 10000);
    child.stdout.on('data', (chunk) => {
      if (!ready && String(chunk).includes('READY')) {
        ready = true;
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('exit', (code) => {
      if (!ready) { clearTimeout(timer); reject(new Error(`Writer exited early: ${code}`)); }
    });
  });

  const committedBeforeKill = Number(fs.readFileSync(progressFile, 'utf8'));
  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));

  // Clear stale lock if any and reopen
  const lockPath = path.join(fs.realpathSync(dir), '.alalamia-writer.lock');
  if (fs.existsSync(lockPath)) fs.rmSync(lockPath, { recursive: true, force: true });

  const db = new Database(dir);
  try {
    await db.init();
    const row = db.get('SELECT COUNT(*) AS n FROM logs WHERE source = ?', ['crash-test']);
    assert.ok(Number(row.n) >= committedBeforeKill, `Lost committed rows! expected >= ${committedBeforeKill}, got ${row.n}`);
  } finally {
    db.close();
    cleanup(dir);
  }
});

test('sql.js fallback works when native better-sqlite3 loading is disabled', async () => {
  const dir = tempDir();
  const db = new Database(dir, { forceSqlJs: true });
  try {
    await db.init();
    assert.equal(db.driver, 'sql.js');
    db.run('INSERT INTO logs (level, source, message, meta, created_at) VALUES (?,?,?,?,?)',
      ['info', 'fallback', 'hello', null, new Date().toISOString()]);
    const row = db.get('SELECT message FROM logs WHERE source = ?', ['fallback']);
    assert.equal(row.message, 'hello');
  } finally {
    db.close();
    cleanup(dir);
  }
});

test('preventive snapshots keep only the last 7 snapshots on disk', async () => {
  const dir = tempDir();
  const db = new Database(dir);
  try {
    await db.init();
    const backupDir = path.join(dir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    for (let i = 0; i < 10; i += 1) {
      db.createSnapshot(`test-snap-${i}`);
      // Ensure distinct timestamps/ordering
      const files = fs.readdirSync(backupDir).filter((f) => f.startsWith('pre-') || f.startsWith('snapshot-'));
      if (files.length > 0) {
        const latest = files.sort().at(-1);
        const t = new Date(Date.now() + i * 1000);
        fs.utimesSync(path.join(backupDir, latest), t, t);
      }
    }
    const remaining = fs.readdirSync(backupDir).filter((f) => f.endsWith('.db'));
    assert.equal(remaining.length, 7, `Expected 7 retained snapshots, got ${remaining.length}`);
  } finally {
    db.close();
    cleanup(dir);
  }
});
