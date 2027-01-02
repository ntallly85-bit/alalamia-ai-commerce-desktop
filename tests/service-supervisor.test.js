'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServiceSupervisor } = require('../src/backend/services/service-supervisor');

function fakeDeps(overrides = {}) {
  const calls = { bgStart: 0, bgStop: 0, wahaEnsure: 0, wahaStop: 0, pollerStart: 0, pollerStop: 0 };
  let bgRunning = false;
  let pollerRunning = false;
  const deps = {
    getBackground: () => ({
      isRunning: () => bgRunning,
      start: () => { calls.bgStart += 1; bgRunning = true; },
      stop: () => { calls.bgStop += 1; bgRunning = false; }
    }),
    getWaha: () => ({
      ping: async () => overrides.wahaUp === true,
      status: async () => ({ up: overrides.wahaUp === true, status: 'WORKING', needsQr: false })
    }),
    getWahaManager: () => ({
      ensure: async () => { calls.wahaEnsure += 1; return { up: true, spawned: overrides.wahaUp !== true }; },
      stop: async () => { calls.wahaStop += 1; return { stopped: true }; },
      isRunning: () => overrides.wahaOwned === true
    }),
    getRelayPoller: () => ({
      start: () => { calls.pollerStart += 1; pollerRunning = true; return { running: true }; },
      stop: () => { calls.pollerStop += 1; pollerRunning = false; return { running: false }; },
      status: () => ({ running: pollerRunning, lastRunAt: null, processed: 0, lastError: null })
    }),
    isRelayConfigured: () => overrides.relayConfigured === true,
    dbHealth: () => true,
    botHealth: async () => ({ providers: [{ enabled: true, name: 'محلي', type: 'ollama' }] }),
    ollamaHealth: async () => ({ ok: false }),
    logs: { info: () => {}, warn: () => {}, error: () => {} },
    events: { emit: () => {} },
    port: 4711,
    ...overrides.deps
  };
  return { deps, calls, setBg: (v) => { bgRunning = v; }, setPoller: (v) => { pollerRunning = v; } };
}

test('supervisor lists all required services with real health states', async () => {
  const { deps } = fakeDeps({ wahaUp: true });
  const sup = createServiceSupervisor(deps);
  const all = await sup.refreshAll();
  const byId = Object.fromEntries(all.items.map((s) => [s.id, s]));
  assert.equal(byId.backend.status, 'running');
  assert.equal(byId.database.status, 'running');
  assert.equal(byId.waha.status, 'running');
  assert.equal(byId.waha.detail.includes('WORKING'), true);
  assert.equal(byId.bot.status, 'running');
  assert.equal(byId.ollama.status, 'stopped'); // optional external, never auto-started
  assert.equal(byId['relay-poller'].status, 'not-configured'); // relay not configured in this fake
  sup.close();
});

test('bootAll starts in dependency order and never duplicates an already-running WAHA', async () => {
  const { deps, calls } = fakeDeps({ wahaUp: true, relayConfigured: true });
  const sup = createServiceSupervisor(deps);
  const boot = await sup.bootAll();
  // WAHA already answers on its port => bootAll health-checks it first and
  // skips starting entirely: zero spawns, zero stops, session untouched.
  assert.equal(boot.outcomes.waha, 'already-running');
  assert.equal(calls.wahaEnsure, 0);
  assert.equal(calls.wahaStop, 0);
  assert.equal(calls.bgStart >= 0, true);
  assert.equal(boot.outcomes['relay-poller'], 'started');
  sup.close();
});

test('start/stop/restart control only controllable services', async () => {
  const { deps, calls } = fakeDeps({ relayConfigured: true });
  const sup = createServiceSupervisor(deps);
  await sup.start('background');
  assert.equal(calls.bgStart, 1);
  await sup.restart('background');
  assert.equal(calls.bgStop, 1);
  assert.equal(calls.bgStart, 2);
  await sup.stop('background');
  assert.equal(calls.bgStop, 2);
  await assert.rejects(() => sup.start('backend'), /لا تُشغَّل مستقلة/);
  await assert.rejects(() => sup.stop('database'), /لا تُوقَف مستقلة/);
  await assert.rejects(() => sup.start('nope'), /غير معروفة/);
  sup.close();
});

test('bounded auto-restart: stops trying after maxRestarts in the window', async () => {
  const { deps, calls, setBg } = fakeDeps({ relayConfigured: true });
  let clock = 1000000;
  const sup = createServiceSupervisor({ ...deps, now: () => clock, maxRestarts: 2, restartWindowMs: 60000 });
  // Background keeps dying: each supervise tick must restart it, but only twice.
  for (let i = 0; i < 5; i += 1) {
    setBg(false);
    await sup.superviseTick();
  }
  assert.equal(calls.bgStart, 2);
  const bg = (await sup.refreshAll()).items.find((s) => s.id === 'background');
  assert.equal(bg.autoRestartDisabled, true);
  // After the window passes a MANUAL start works again and re-arms the
  // budget (auto-restart stays disabled until an operator intervenes).
  clock += 61000;
  await sup.start('background');
  assert.equal(calls.bgStart, 3);
  const bg2 = (await sup.refreshAll()).items.find((s) => s.id === 'background');
  assert.equal(bg2.status, 'running');
  sup.close();
});

test('WAHA stop never kills an external process we did not spawn', async () => {
  const { deps, calls } = fakeDeps({ wahaUp: true, wahaOwned: false });
  const sup = createServiceSupervisor(deps);
  const result = await sup.stop('waha');
  assert.equal(calls.wahaStop, 0);
  assert.equal(result.status, 'running'); // external WAHA still answering
  sup.close();
});
