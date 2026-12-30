'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Database } = require('../src/backend/db');

function temp(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-writer-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }

test('independent process cannot become a second SQL.js writer', async (t) => {
  const dir = temp(t);
  const db = await new Database(dir).init();
  try {
    db.setSetting('owner-value', 'preserve');
    db.flush();
    const before = fs.readFileSync(db.file);
    const script = `const {Database}=require(${JSON.stringify(require.resolve('../src/backend/db'))}); new Database(process.argv[1]).init().then(db=>{db.setSetting('owner-value','overwritten');db.close();process.exit(10)}).catch(e=>{console.log(e.code);process.exit(e.code==='ELOCKED'?0:11)});`;
    const child = spawnSync(process.execPath, ['-e', script, dir], { encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /ELOCKED/);
    assert.deepEqual(fs.readFileSync(db.file), before);
  } finally {
    db.close();
  }
});

test('writer lock is released on graceful close and restart retains persisted data', async (t) => {
  const dir = temp(t);
  const db = await new Database(dir).init();
  db.setSetting('after-restart', 'retained');
  await assert.rejects(new Database(dir).init(), (error) => error.code === 'ELOCKED');
  db.close();
  const next = await new Database(dir).init();
  assert.equal(next.getSetting('after-restart'), 'retained');
  next.close();
});

test('stale abandoned writer lock can be recovered without rearming completed work', async (t) => {
  const dir = temp(t);
  const db = await new Database(dir).init();
  db.setSetting('completed-fixture', 'succeeded');
  db.close();
  const lock = path.join(dir, '.alalamia-writer.lock');
  fs.mkdirSync(lock);
  const stale = new Date(Date.now() - 180000);
  fs.utimesSync(lock, stale, stale);
  const next = await new Database(dir).init();
  assert.equal(next.getSetting('completed-fixture'), 'succeeded');
  next.close();
});

test('failed database opening releases its own lock', async (t) => {
  const dir = temp(t);
  fs.writeFileSync(path.join(dir, 'alalamia.db'), 'invalid-fixture');
  await assert.rejects(new Database(dir).init());
  assert.equal(fs.existsSync(path.join(dir, '.alalamia-writer.lock')), false);
});
