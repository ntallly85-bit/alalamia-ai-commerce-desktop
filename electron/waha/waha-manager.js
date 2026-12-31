'use strict';

/**
 * Phase 7.2 — WAHA subprocess lifecycle for Electron main.
 *
 * Spawns the WAHA server as a child process (officially a Docker image;
 * locally this expects a Node entrypoint — see docs/waha/INTEGRATION-NOTES.md
 * for the packaging spike result). Failures here must never crash the app:
 * every method resolves with a structured result instead of throwing.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function createWahaManager({ userDataDir, wahaEntry, port = 3000, apiKey, webhookSecret, webhookUrl, engine = 'NOWEB', session = 'main', logger = console, fetchImpl } = {}) {
  const doFetch = fetchImpl || ((...args) => fetch(...args));
  const baseUrl = `http://127.0.0.1:${port}`;
  let child = null;
  let stopped = false;

  const sessionsDir = path.join(userDataDir, 'waha-sessions');

  function env() {
    return {
      ...process.env,
      WHATSAPP_API_PORT: String(port),
      WHATSAPP_API_HOSTNAME: '127.0.0.1',
      WAHA_API_KEY: apiKey || '',
      WHATSAPP_DEFAULT_ENGINE: engine,
      WAHA_NOWEB_WA_VERSION: 'auto-web',
      WAHA_PRINT_QR: 'False',
      WHATSAPP_HOOK_URL: webhookUrl || '',
      WHATSAPP_HOOK_EVENTS: 'message,session.status',
      WHATSAPP_HOOK_HMAC_KEY: webhookSecret || ''
    };
  }

  async function ping() {
    try {
      const res = await doFetch(`${baseUrl}/ping`, { signal: AbortSignal.timeout(3000) });
      return res.ok;
    } catch { return false; }
  }

  async function waitForReady(timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (stopped) return false;
      if (await ping()) return true;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return false;
  }

  function start() {
    if (child) return { started: false, reason: 'already-running' };
    if (!wahaEntry || !fs.existsSync(wahaEntry)) {
      logger.warn('[WAHA] entrypoint not found; WAHA disabled', { wahaEntry });
      return { started: false, reason: 'entrypoint-missing' };
    }
    fs.mkdirSync(sessionsDir, { recursive: true });
    stopped = false;
    child = spawn(process.execPath, [wahaEntry], {
      cwd: path.dirname(wahaEntry),
      env: env(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout.on('data', (chunk) => logger.info(`[WAHA] ${String(chunk).trimEnd()}`));
    child.stderr.on('data', (chunk) => logger.warn(`[WAHA] ${String(chunk).trimEnd()}`));
    child.on('exit', (code, signal) => {
      logger.warn('[WAHA] process exited', { code, signal });
      child = null;
    });
    child.on('error', (error) => logger.error('[WAHA] spawn failed', { error: error.message }));
    logger.info('[WAHA] spawned', { port, engine, session });
    return { started: true };
  }

  async function ensureSession() {
    const headers = { 'Content-Type': 'application/json', ...(apiKey ? { 'X-Api-Key': apiKey } : {}) };
    const list = await doFetch(`${baseUrl}/api/sessions`, { headers, signal: AbortSignal.timeout(10000) }).catch(() => null);
    const sessions = list?.ok ? await list.json().catch(() => []) : [];
    const existing = Array.isArray(sessions) ? sessions.find((s) => s.name === session) : null;
    if (!existing) {
      const created = await doFetch(`${baseUrl}/api/sessions`, {
        method: 'POST', headers, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ name: session })
      }).catch(() => null);
      if (!created?.ok) return { ensured: false, reason: 'create-failed' };
    }
    const current = existing || { name: session, status: 'STOPPED' };
    if (current.status === 'STOPPED' || current.status === 'FAILED') {
      const action = current.status === 'FAILED' ? 'restart' : 'start';
      await doFetch(`${baseUrl}/api/sessions/${encodeURIComponent(session)}/${action}`, {
        method: 'POST', headers, signal: AbortSignal.timeout(10000)
      }).catch(() => null);
    }
    return { ensured: true };
  }

  async function ensure() {
    if (await ping()) {
      await ensureSession().catch(() => {});
      return { up: true, spawned: false };
    }
    const started = start();
    if (!started.started) return { up: false, spawned: false, reason: started.reason };
    const ready = await waitForReady();
    if (!ready) return { up: false, spawned: true, reason: 'timeout' };
    await ensureSession().catch(() => {});
    return { up: true, spawned: true };
  }

  async function stop() {
    stopped = true;
    if (!child) return { stopped: false };
    const proc = child;
    child = null;
    try { proc.kill('SIGTERM'); } catch { /* already gone */ }
    const exited = await Promise.race([
      new Promise((resolve) => proc.once('exit', () => resolve(true))),
      new Promise((resolve) => setTimeout(() => resolve(false), 5000))
    ]);
    if (!exited) {
      try { proc.kill('SIGKILL'); } catch { /* already gone */ }
    }
    logger.info('[WAHA] stopped', { forced: !exited });
    return { stopped: true, forced: !exited };
  }

  return { ensure, start, stop, ping, waitForReady, ensureSession, baseUrl, sessionsDir, isRunning: () => Boolean(child) };
}

module.exports = { createWahaManager };
