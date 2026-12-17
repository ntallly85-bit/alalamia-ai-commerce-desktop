'use strict';

// Runs on the user's Termux device. No DB, scheduler, SSH or arbitrary shell executor.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
function backendUrl(value) {
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const lan = host === 'localhost' || host === '::1' || /^127\.|^10\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\./.test(host);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && lan))) throw Error('Backend requires HTTPS outside a private LAN; URL credentials are forbidden');
  return url.href.replace(/\/$/, '');
}
function verifyCommand(command, deviceId, secret) {
  if (!command || command.deviceId !== deviceId || !Number.isFinite(Date.parse(command.expiresAt)) || Date.parse(command.expiresAt) <= Date.now()) throw Error('Command device/expiry mismatch');
  if (!ALLOWED_CAPABILITIES.has(command.capability)) throw Error('Capability is not allowlisted for Termux');
  const canonicalParams = command.paramsCanonical || JSON.stringify(command.params || {});
  if (digest(canonicalParams) !== command.paramsHash || JSON.stringify(JSON.parse(canonicalParams)) !== JSON.stringify(command.params || {})) throw Error('Command parameter hash mismatch');
  const canonical = ['ALAMIA-CMD1', command.id, String(command.deviceId), command.capability, command.paramsHash, command.expiresAt, command.nonce].join('\n');
  const expected = crypto.createHmac('sha256', secret).update(canonical).digest('hex');
  const actual = String(command.signature || '');
  if (!/^[a-f0-9]{64}$/.test(actual) || !crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'))) throw Error('Invalid command signature');
  if (!/^[A-Za-z0-9-]{1,100}$/.test(command.id) || !command.nonce) throw Error('Invalid command identity');
  return digest(canonical);
}
const ALLOWED_CAPABILITIES = new Set(['worker.termux.status', 'worker.termux.project.scan']);
const IGNORED_ENTRIES = new Set(['node_modules', '.git', '.cache', 'vendor', 'dist', 'build', 'coverage', '.next', '.expo', 'tmp']);
const versionCache = new Map();

function toolVersion(binary) {
  const cached = versionCache.get(binary);
  if (cached && Date.now() - cached.at < 60000) return cached.value;
  let value = null;
  try {
    value = execFileSync(binary, ['--version'], { timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().split('\n')[0].trim().slice(0, 80) || null;
  } catch { value = null; }
  versionCache.set(binary, { value, at: Date.now() });
  return value;
}

function homeDirectories(limit = 20) {
  try {
    return fs.readdirSync(os.homedir(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, limit);
  } catch { return []; }
}

function readStatus() {
  return {
    ok: true,
    data: {
      worker: 'termux',
      runtime: process.version,
      platform: process.platform,
      architecture: process.arch,
      home: os.homedir(),
      cwd: process.cwd(),
      tools: { node: toolVersion('node'), npm: toolVersion('npm'), git: toolVersion('git') },
      homeDirectories: homeDirectories(),
      uptimeSeconds: Math.floor(os.uptime()),
      memory: { freeBytes: os.freemem(), totalBytes: os.totalmem() }
    }
  };
}

function safeProjectRoot(input) {
  const home = fs.realpathSync(os.homedir());
  const requested = String(input || '.').trim().replace(/^~(?=$|\/)/, home);
  let real;
  try { real = fs.realpathSync(path.resolve(home, requested)); }
  catch { throw Error('Project path does not exist'); }
  if (real !== home && !real.startsWith(home + path.sep)) throw Error('Project path is outside the worker home');
  if (!fs.statSync(real).isDirectory()) throw Error('Project path is not a directory');
  return { home, root: real };
}

function scanProject(params = {}) {
  const { home, root } = safeProjectRoot(params.path);
  const maxFiles = Math.min(500, Math.max(1, Number(params.maxFiles) || 200));
  const files = [];
  let truncated = false;
  const walk = (dir, prefix) => {
    if (files.length >= maxFiles) { truncated = true; return; }
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= maxFiles) { truncated = true; return; }
      if (entry.name.startsWith('.') || IGNORED_ENTRIES.has(entry.name)) continue;
      const absolute = path.join(dir, entry.name);
      let stat;
      try { stat = fs.lstatSync(absolute); } catch { continue; }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) walk(absolute, `${prefix}${entry.name}/`);
      else if (stat.isFile()) files.push({ path: `${prefix}${entry.name}`, size: stat.size, modifiedAt: stat.mtime.toISOString() });
    }
  };
  walk(root, '');
  return {
    ok: true,
    data: {
      worker: 'termux',
      home,
      root,
      relativeRoot: root === home ? '.' : path.relative(home, root),
      files,
      total: files.length,
      truncated,
      ignored: [...IGNORED_ENTRIES],
      scannedAt: new Date().toISOString()
    }
  };
}

function runCapability(command = {}) {
  if (command.capability === 'worker.termux.project.scan') return scanProject(command.params || {});
  return readStatus();
}
function createTermuxWorker({ baseUrl, deviceUuid, credential, stateFile, fetchImpl = fetch, execute = runCapability } = {}) {
  baseUrl = backendUrl(baseUrl);
  if (!deviceUuid || !credential || !stateFile) throw Error('Device UUID, paired credential and private state path are required');
  let state = { deviceUuid, journal: {}, outbox: {} };
  if (fs.existsSync(stateFile)) {
    const stat = fs.lstatSync(stateFile);
    const privateMode = process.platform === 'win32' || (stat.mode & 0o077) === 0;
    if (!stat.isFile() || stat.isSymbolicLink() || !privateMode) throw Error('Worker state must be a private regular file (0600)');
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (state.deviceUuid !== deviceUuid) throw Error('Worker identity changed; refusing to mix command results');
  }
  let token;
  function persist() {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    const temp = `${stateFile}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, stateFile);
  }
  async function request(route, body, auth = true) {
    const response = await fetchImpl(baseUrl + route, { method: body === undefined ? 'GET' : 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000) });
    const envelope = await response.json();
    if (!response.ok || envelope.ok !== true) throw Error(`Worker API rejected request (${response.status})`);
    return envelope.data;
  }
  async function connect() {
    const session = await request('/api/v1/android/devices/authenticate', { deviceUuid, credential }, false);
    if (!/^termux-worker\//.test(session.device.appVersion || '')) throw Error('Paired device is not registered as a Termux worker');
    if (state.deviceId && state.deviceId !== session.device.id) throw Error('Worker device ID changed');
    state.deviceId = session.device.id;
    token = session.token;
    if (!state.commandSecret) {
      const key = await request('/api/v1/android/devices/command-key', {});
      state.commandSecret = key.commandSecret;
      persist();
    }
    return state.deviceId;
  }
  async function flush() {
    for (const [id, payload] of Object.entries(state.outbox)) {
      await request(`/api/v1/android/commands/${id}/result`, payload);
      delete state.outbox[id];
      persist();
    }
  }
  async function runOnce() {
    await connect();
    await flush();
    await request('/api/v1/android/devices/heartbeat', { appVersion: 'termux-worker/1.0', model: 'Termux Worker' });
    const batch = await request('/api/v1/android/commands');
    let processed = 0;
    for (const command of batch.items || []) {
      const fingerprint = verifyCommand(command, state.deviceId, state.commandSecret);
      const previous = state.journal[command.id];
      if (previous && previous.fingerprint !== fingerprint) throw Error('Command replay identity mismatch');
      if (Object.values(state.journal).some((entry) => entry.nonce === command.nonce && entry.fingerprint !== fingerprint)) throw Error('Command nonce replay');
      if (previous?.payload) { state.outbox[command.id] = previous.payload; persist(); await flush(); continue; }
      if (!previous && Object.keys(state.journal).length >= 10000) throw Error('Worker journal capacity reached; rotate identity explicitly, never evict replay protection');
      await request(`/api/v1/android/commands/${command.id}/ack`, {});
      // Persist before execution. A crash never causes automatic re-execution.
      state.journal[command.id] = { fingerprint, nonce: command.nonce, status: 'processing' };
      persist();
      let payload;
      if (previous) payload = { status: 'failed', error: 'Prior worker execution interrupted; result uncertain and not replayed' };
      else {
        try { payload = { status: 'succeeded', result: await execute(command) }; }
        catch { payload = { status: 'failed', error: 'Worker capability failed' }; }
      }
      state.journal[command.id] = { fingerprint, nonce: command.nonce, status: 'finished', payload };
      state.outbox[command.id] = payload;
      persist();
      processed += 1;
      await flush();
    }
    return { processed, pendingResults: Object.keys(state.outbox).length, deviceId: state.deviceId };
  }
  return { runOnce, connect, flush };
}
if (require.main === module) {
  const worker = createTermuxWorker({ baseUrl: process.env.ALALAMIA_BACKEND_URL, deviceUuid: process.env.ALALAMIA_DEVICE_UUID, credential: process.env.ALALAMIA_DEVICE_CREDENTIAL, stateFile: process.env.ALALAMIA_WORKER_STATE || path.join(os.homedir(), '.local', 'share', 'alalamia-termux', 'state.json') });
  const once = process.argv.includes('--once');
  (async () => {
    do {
      try { console.log(JSON.stringify(await worker.runOnce())); }
      catch (error) { console.error('Termux worker cycle failed:', error.message); if (once) process.exitCode = 1; }
      if (!once) await new Promise((resolve) => setTimeout(resolve, 5000));
    } while (!once);
  })();
}
module.exports = { createTermuxWorker, verifyCommand, backendUrl, readStatus, scanProject, runCapability, ALLOWED_CAPABILITIES };
