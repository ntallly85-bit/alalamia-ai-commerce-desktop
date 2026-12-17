'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const root = path.join(__dirname, '..');
const pkg = require('../package.json');
const lock = require('../package-lock.json');
const load = createRequire(path.join(root, 'package.json'));

function versionParts(version) {
  return version.split('.').map(Number);
}

function atLeast(version, minimum) {
  const actual = versionParts(version);
  const floor = versionParts(minimum);
  for (let i = 0; i < 3; i += 1) {
    if (actual[i] !== floor[i]) return actual[i] > floor[i];
  }
  return true;
}

function entriesFor(name) {
  return Object.entries(lock.packages).filter(([key]) => key.endsWith(`node_modules/${name}`));
}

function installedRequire(name) {
  const entries = entriesFor(name);
  assert.ok(entries.length, `${name} must be present in the lockfile`);
  return createRequire(path.join(root, entries[0][0], 'package.json'));
}

// Minimal stored ZIP writer: fixtures require no network, Python, or extra packages.
function storedZip(entries) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const body = Buffer.from(entry.body);
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(body.length, 18);
    header.writeUInt32LE(body.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, body);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE((3 << 8) | 20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt32LE(crc, 16);
    directory.writeUInt32LE(body.length, 20);
    directory.writeUInt32LE(body.length, 24);
    directory.writeUInt16LE(name.length, 28);
    directory.writeUInt32LE(((entry.mode || 0o100644) << 16) >>> 0, 38);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, name);
    offset += header.length + name.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

test('dependency security: exact direct pins match the reproducible lockfile and Node engine', () => {
  assert.equal(pkg.engines.node, '>=22.12.0');
  for (const [name, version] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name} must use an exact stable pin`);
    assert.equal(lock.packages[`node_modules/${name}`].version, version);
  }
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
  assert.deepEqual(lock.packages[''].devDependencies, pkg.devDependencies);
  assert.deepEqual(lock.packages[''].engines, pkg.engines);
  assert.ok(atLeast(pkg.devDependencies.electron, '43.10.0'));
  assert.ok(atLeast(pkg.devDependencies['@electron/packager'], '20.0.1'));
  assert.ok(atLeast(pkg.devDependencies.playwright, '1.55.1'));
});

test('dependency security: every locked affected package is on a patched branch', () => {
  for (const [name, minimum] of Object.entries({
    electron: '43.10.0',
    '@electron/packager': '20.0.1',
    '@electron/asar': '4.3.2',
    '@electron/universal': '3.0.4',
    glob: '14.0.6',
    playwright: '1.55.1'
  })) {
    const entries = entriesFor(name);
    assert.ok(entries.length, `${name} is expected in the dependency graph`);
    for (const [key, entry] of entries) {
      assert.match(entry.version, /^\d+\.\d+\.\d+$/);
      assert.ok(atLeast(entry.version, minimum), `${key}@${entry.version} is below ${minimum}`);
      assert.ok(entry.integrity, `${key} must have registry integrity recorded`);
    }
  }
  assert.equal(entriesFor('extract-zip').length, 0, 'unmaintained extract-zip has no patched version');
  assert.ok(entriesFor('@electron-internal/extract-zip').length);
  for (const [key, entry] of entriesFor('minimatch')) {
    const major = versionParts(entry.version)[0];
    if (major >= 7) assert.ok(atLeast(entry.version, '11.0.8'), `${key} includes the affected escape() range`);
  }
});

test('dependency security: modern build dependencies expose the APIs used by packaging', () => {
  const modern = load('@electron/packager');
  assert.equal(typeof modern.packager, 'function');
  assert.notEqual(typeof modern, 'function', 'Packager uses a named export');
  const asar = installedRequire('@electron/asar')('@electron/asar');
  for (const method of ['createPackageWithOptions', 'listPackage', 'extractFile', 'getRawHeader']) {
    assert.equal(typeof asar[method], 'function', `asar.${method}`);
  }
  assert.equal(typeof installedRequire('@electron/universal')('@electron/universal').makeUniversalApp, 'function');
  const extractor = installedRequire('@electron-internal/extract-zip')('@electron-internal/extract-zip');
  assert.equal(typeof extractor.extract, 'function');
  assert.equal(typeof extractor.default, 'function');
  const playwright = load('playwright');
  assert.equal(typeof playwright.chromium.launch, 'function');
  assert.equal(typeof playwright._electron.launch, 'function');
});

test('dependency security: direct package:win preserves all packaging options', async () => {
  assert.equal(pkg.scripts['package:win'], 'node scripts/package-win.js');
  let options;
  let resolve;
  const pending = new Promise((done) => { resolve = done; });
  const packager = async (input) => { options = input; resolve(); return [path.join(root, 'release', 'AlalamiaAI-win32-x64')]; };
  const script = fs.readFileSync(path.join(root, 'scripts/package-win.js'), 'utf8');
  const sandbox = { console: { log() {}, error(error) { throw error; } }, process: { exit(code) { throw new Error(`exit ${code}`); } } };
  const run = vm.runInNewContext(`(function(require, __dirname) { ${script}\n})`, sandbox, { filename: 'scripts/package-win.js' });
  run((dep) => {
    if (dep === '@electron/packager') return { packager };
    if (dep === 'fs') return { mkdirSync() {} };
    if (dep === 'path') return path;
    if (dep === path.join(root, 'package.json')) return pkg;
    throw new Error(`Unexpected packaging dependency: ${dep}`);
  }, path.join(root, 'scripts'));
  await pending;
  assert.equal(options.dir, root);
  assert.equal(options.platform, 'win32');
  assert.equal(options.arch, 'x64');
  assert.equal(options.name, 'AlalamiaAI');
  assert.equal(options.appVersion, pkg.version);
  assert.equal(options.asar, true);
  assert.equal(options.prune, true);
  assert.equal(options.overwrite, true);
  assert.equal(options.icon, path.join(root, 'installer', 'icon.ico'));
  assert.equal(options.win32metadata.OriginalFilename, 'AlalamiaAI.exe');
  for (const dir of ['release', 'data', 'backups', '.git', 'tests', 'docs', 'bridge', 'research']) {
    assert.ok(options.ignore.some((pattern) => pattern.test(`/${dir}/fixture`)), `${dir} must remain excluded`);
  }
});

test('dependency security: absolute ignore patterns exclude synthetic secrets under a brace-containing root', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-dependency-glob-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const fixture = path.join(temp, 'root{7,8}');
  fs.mkdirSync(fixture);
  fs.writeFileSync(path.join(fixture, 'keep.txt'), 'synthetic public file');
  fs.writeFileSync(path.join(fixture, 'skip.log'), 'synthetic secret');
  const { glob } = installedRequire('glob')('glob');
  const files = await glob('*', { cwd: fixture, root: fixture, ignore: ['/skip.log'] });
  assert.deepEqual(files.sort(), ['keep.txt']);
});

test('dependency security: minimatch escapes literal glob metacharacters without widening a match', () => {
  const { minimatch, escape } = installedRequire('minimatch')('minimatch');
  for (const value of ['{a,b}', '[ab]', 'a?b', 'a*b', 'a\\b']) {
    const escaped = escape(value, { magicalBraces: true });
    assert.equal(minimatch(value, escaped, { platform: 'posix' }), true, `literal ${JSON.stringify(value)}`);
    assert.equal(minimatch('unrelated-synthetic-input', escaped, { platform: 'posix' }), false);
  }
  assert.equal(minimatch('a', escape('{a,b}', { magicalBraces: true }), { platform: 'posix' }), false);
  assert.equal(minimatch('b', escape('{a,b}', { magicalBraces: true }), { platform: 'posix' }), false);
});

test('dependency security: ASAR packaging and extraction preserve a local synthetic application', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-dependency-asar-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const fixture = path.join(temp, 'app');
  fs.mkdirSync(fixture);
  const content = 'module.exports = "synthetic dependency compatibility fixture";\n';
  fs.writeFileSync(path.join(fixture, 'index.js'), content);
  fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({ name: 'dependency-fixture', version: '1.0.0', main: 'index.js' }));
  const asar = installedRequire('@electron/asar')('@electron/asar');
  const archive = path.join(temp, 'app.asar');
  await asar.createPackageWithOptions(fixture, archive, {});
  assert.equal(asar.extractFile(archive, 'index.js').toString(), content);
  assert.ok(asar.listPackage(archive).some((entry) => entry.replace(/\\/g, '/') === '/package.json'));
  assert.equal(typeof asar.getRawHeader(archive).headerString, 'string');
});

test('dependency security: maintained ZIP extractor reads an ordinary synthetic archive', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-dependency-zip-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const archive = path.join(temp, 'fixture.zip');
  const destination = path.join(temp, 'extracted');
  fs.mkdirSync(destination);
  fs.writeFileSync(archive, storedZip([{ name: 'fixture.txt', body: 'synthetic ZIP content' }]));
  const { extract } = installedRequire('@electron-internal/extract-zip')('@electron-internal/extract-zip');
  await extract(archive, { dir: destination });
  assert.equal(fs.readFileSync(path.join(destination, 'fixture.txt'), 'utf8'), 'synthetic ZIP content');
});

test('dependency security: ZIP symlink followed by duplicate file cannot overwrite an outside sentinel', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-dependency-zip-safety-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const archive = path.join(temp, 'fixture.zip');
  const destination = path.join(temp, 'extracted');
  const sentinel = path.join(temp, 'outside.txt');
  fs.mkdirSync(destination);
  fs.writeFileSync(sentinel, 'synthetic sentinel unchanged');
  fs.writeFileSync(archive, storedZip([
    { name: 'link', body: '../outside.txt', mode: 0o120777 },
    { name: 'link', body: 'synthetic overwrite attempt' }
  ]));
  const { extract } = installedRequire('@electron-internal/extract-zip')('@electron-internal/extract-zip');
  await extract(archive, { dir: destination });
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'synthetic sentinel unchanged');
  assert.equal(fs.lstatSync(path.join(destination, 'link')).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(destination, 'link'), 'utf8'), 'synthetic overwrite attempt');
});
