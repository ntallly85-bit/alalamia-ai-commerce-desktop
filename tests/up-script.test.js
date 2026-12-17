'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const lockfile = require('proper-lockfile');

const ROOT = path.join(__dirname, '..');
const UP = path.join(ROOT, 'scripts', 'up.js');

function freePort() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function run(args) {
  const result = spawnSync(process.execPath, [UP, ...args], { encoding: 'utf8', cwd: ROOT, timeout: 60000 });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('up: preflight reports a ready environment as JSON', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-up-'));
  const port = await freePort();
  const { code, stdout } = run(['--check', '--json', '--data-dir', dataDir, '--port', String(port)]);
  assert.equal(code, 0, stdout);
  const report = JSON.parse(stdout);
  assert.equal(report.service, 'server');
  assert.equal(report.port, port);
  const byKey = Object.fromEntries(report.checks.map((item) => [item.key, item]));
  for (const key of ['node', 'dependencies', 'dataDir', 'writerLock', 'port', 'runtime']) {
    assert.equal(byKey[key].ok, true, `${key}: ${byKey[key].detail}`);
  }
  assert.equal(byKey.ollama.blocking, false);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('up: a held writer lock blocks startup with an actionable reason', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-up-lock-'));
  const release = lockfile.lockSync(dataDir, { lockfilePath: path.join(dataDir, '.alalamia-writer.lock') });
  try {
    const port = await freePort();
    const { code, stdout } = run(['--check', '--json', '--data-dir', dataDir, '--port', String(port)]);
    assert.equal(code, 1, 'preflight must fail while another instance owns the data directory');
    const lock = JSON.parse(stdout).checks.find((item) => item.key === 'writerLock');
    assert.equal(lock.ok, false);
    assert.match(lock.detail, /نسخة أخرى/);
    assert.match(lock.hint, /data-dir/);
  } finally {
    release();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('up: an occupied port is reported instead of crashing later', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-up-port-'));
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const { port } = blocker.address();
  try {
    const { code, stdout } = run(['--check', '--json', '--data-dir', dataDir, '--port', String(port)]);
    assert.equal(code, 1);
    const check = JSON.parse(stdout).checks.find((item) => item.key === 'port');
    assert.equal(check.ok, false);
    assert.match(check.detail, /مستخدم بالفعل/);
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('up: invalid options are rejected with a clear message', () => {
  const badService = run(['--service', 'nope']);
  assert.equal(badService.code, 1);
  assert.match(badService.stderr, /خدمة غير معروفة/);
  const badPort = run(['--port', '70000']);
  assert.equal(badPort.code, 1);
  assert.match(badPort.stderr, /منفذ غير صالح/);
});

test('up: help lists the unified commands for every environment', () => {
  const { code, stdout } = run(['--help']);
  assert.equal(code, 0);
  assert.match(stdout, /npm ci && npm run up/);
  assert.match(stdout, /docker compose up -d --build/);
  assert.match(stdout, /--check/);
});

test('docs: every service has a copy-ready command in RUNNING_SERVICES.md', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'docs', 'RUNNING_SERVICES.md'), 'utf8');
  for (const command of [
    'npm ci && npm run up',
    'npm run up -- --port 4720 --data-dir ~/alalamia-data',
    'npm run up:worker',
    'npm run up:check',
    'node scripts/termux-worker.js',
    'docker compose up -d --build',
    'ollama serve',
    'npm start'
  ]) assert.ok(doc.includes(command), `missing command in docs: ${command}`);
  for (const shell of ['Termux / SSH', 'Windows CMD', 'Windows PowerShell 5.1', 'Docker']) {
    assert.ok(doc.includes(shell), `missing environment section: ${shell}`);
  }
});

test('docker: compose stack builds the app image with healthcheck and persistent data', () => {
  const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /^name: alalamia$/m);
  assert.match(compose, /dockerfile: docker\/Dockerfile/);
  assert.match(compose, /"4711:4711"/);
  assert.match(compose, /ALALAMIA_DATA_DIR: \/data/);
  assert.match(compose, /alalamia-data:\/data/);
  assert.match(compose, /\/health/);

  const dockerfile = fs.readFileSync(path.join(ROOT, 'docker', 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /^FROM node:22-bookworm-slim$/m);
  assert.match(dockerfile, /npm ci --omit=dev/);
  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerfile, /HEALTHCHECK[\s\S]*\/health/);
  assert.match(dockerfile, /CMD \["node", "scripts\/up.js"\]/);

  const ignore = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');
  for (const entry of ['node_modules', 'data', '.git']) assert.ok(ignore.split(/\r?\n/).includes(entry), `missing .dockerignore entry: ${entry}`);
});

test('package: unified scripts are wired to real entry points', () => {
  const pkg = require(path.join(ROOT, 'package.json'));
  assert.equal(pkg.scripts.up, 'node scripts/up.js');
  assert.equal(pkg.scripts['up:check'], 'node scripts/up.js --check');
  assert.equal(pkg.scripts['up:worker'], 'node scripts/up.js --service worker');
  assert.equal(pkg.scripts['up:docker'], 'docker compose up -d --build');
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts', 'run-server.js')));
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts', 'run-worker.js')));
});
