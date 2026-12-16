'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const dns = require('dns');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BridgeClient } = require('../src/store-integration/bridge-client');
const { createStoreService } = require('../src/backend/services/store');
const { createFcmSender } = require('../src/backend/services/fcm-sender');
const { createExecutionEngine } = require('../src/backend/services/execution-engine');
const { Database } = require('../src/backend/db');

const TYPE = 'notifications.fcm.send';
const past = () => new Date(Date.now() - 1000).toISOString();
const oldLease = () => new Date(Date.now() - 60000).toISOString();
const plan = {
  id: 41, approvalStatus: 'approved', title: 'Isolated test', body: 'No production calls',
  audience: { customerIds: [7, 8] }, correlationId: 'cor_isolated_41', idempotencyKey: 'isolated-plan-41',
  approvedBy: 3, approvedAt: '2026-12-17T00:00:00.000Z',
  liveConfirmedBy: 4, liveConfirmedAt: '2026-12-17T00:00:01.000Z'
};

function reply(res, statusCode, body) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function mockBridge(t, responder, { hostname = '127.0.0.1', timeoutMs = 200 } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      // Deliberately retain only non-secret audit fields, never auth headers.
      seen.push({ action: new URL(req.url, 'http://localhost').searchParams.get('action'),
        payload: JSON.parse(body), correlationId: req.headers['x-correlation-id'],
        idempotencyKey: req.headers['x-alamia-idempotency-key'] });
      responder(req, res, seen.length);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const client = new BridgeClient({
    getConfig: () => ({ baseUrl: `http://${hostname}:${server.address().port}/mock.php`,
      keyId: 'isolated-key', secret: 'isolated-placeholder', timeoutMs,
      connectTimeoutMs: timeoutMs, retry: { attempts: 9, baseDelayMs: 1 } })
  });
  const store = createStoreService({ bridge: client });
  const sender = createFcmSender({ mode: 'live', allowLive: true, store });
  return { client, store, sender, seen };
}

async function executionFixture(t, handlers = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-fcm-safety-'));
  const db = await new Database(dir).init();
  const engine = createExecutionEngine({ db, handlers, lockSeconds: 30 });
  t.after(() => { engine.stop(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, db, engine };
}

async function crashSnapshot(t, db, handlers = {}) {
  // Copy the actual on-disk export without calling close/flush. This models
  // abrupt process loss rather than letting a graceful shutdown hide a gap.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-fcm-restart-'));
  fs.copyFileSync(db.file, path.join(dir, 'alalamia.db'));
  const restored = await new Database(dir).init();
  const engine = createExecutionEngine({ db: restored, handlers, lockSeconds: 30 });
  t.after(() => { engine.stop(); restored.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { db: restored, engine };
}

test('FCM sender/store preserves correlation, plan, approval and durable idempotency fields', async (t) => {
  const f = await mockBridge(t, (_req, res) => reply(res, 200, {
    ok: true, data: { provider: 'isolated-provider', successes: 2, failures: 0 }, correlation_id: plan.correlationId
  }));
  const result = await f.sender.send(plan, { dryRun: false });
  assert.equal(f.seen.length, 1);
  const request = f.seen[0];
  assert.equal(request.action, TYPE);
  assert.equal(request.payload.plan_id, plan.id);
  assert.equal(request.payload.campaign_id, plan.id);
  assert.equal(request.payload.correlation_id, plan.correlationId);
  assert.equal(request.correlationId, plan.correlationId);
  assert.equal(request.idempotencyKey, plan.idempotencyKey);
  assert.equal(request.payload.approved_by, plan.approvedBy);
  assert.equal(request.payload.approved_at, plan.approvedAt);
  assert.equal(request.payload.live_confirmed_by, plan.liveConfirmedBy);
  assert.equal(request.payload.live_confirmed_at, plan.liveConfirmedAt);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.acceptedByProvider, true);
  assert.equal(result.delivered, false);
});

test('FCM production nested deliveries preserve safe receipt ids without claiming delivery', async () => {
  const store = createStoreService({ bridge: { request: async () => ({ data: {
    provider: 'fcm_v1_http', successes: 1, failures: 0,
    deliveries: [{ customer_id: 7, message_id: 123, delivery_id: 456,
      attempt_status: 'sent', delivery_status: 'sent', delivered_at_present: false, read_at_present: false }]
  }, correlationId: 'cor_production_shape' }) } });
  const result = await store.sendFcmCampaign({ customerIds: [7], title: 'Test', body: 'Test' });
  assert.equal(result.message_id, 123);
  assert.equal(result.delivery_id, 456);
  assert.equal(result.attempt_status, 'sent');
  assert.equal(result.provider_attempt_status, 'sent');
  assert.equal(result.provider_delivery_status, 'sent');
  assert.equal(result.delivery_status, 'unknown');
  assert.equal(result.delivered, false);
  assert.equal(result.delivered_at_present, false);
  assert.equal(result.read_at_present, false);
  assert.equal(result.delivery_count, 1);
});

test('FCM HTTP auth failure is definite, terminal, and dead-lettered without retries', async (t) => {
  const f = await mockBridge(t, (_req, res) => reply(res, 401, {
    ok: false, error: { code: 'UPSTREAM_AUTH_ERROR', message: 'isolated auth rejection' }
  }));
  const e = await executionFixture(t, { [TYPE]: () => f.sender.send(plan, { dryRun: false }) });
  const job = e.engine.enqueue(TYPE, { planId: plan.id }, { runAt: past(), maxAttempts: 5 });
  e.engine.start();
  assert.equal((await e.engine.process()).results[0].status, 'failed');
  assert.equal(f.seen.length, 1);
  assert.equal(e.engine.get(job.id).attempts, 1);
  assert.equal(e.engine.deadLetters().length, 1);
  assert.equal((await e.engine.process()).processed, 0);
});

test('FCM timeout after POST is uncertain, durable and never requeued', async (t) => {
  const f = await mockBridge(t, () => {}, { timeoutMs: 30 });
  const e = await executionFixture(t, { [TYPE]: () => f.sender.send(plan, { dryRun: false }) });
  const job = e.engine.enqueue(TYPE, { planId: plan.id }, { runAt: past(), maxAttempts: 5 });
  e.engine.start();
  assert.equal((await e.engine.process()).results[0].status, 'uncertain');
  assert.equal(f.seen.length, 1);
  assert.equal(e.engine.get(job.id).next_run_at, null);
  assert.equal(e.engine.deadLetters().length, 0);
  assert.equal((await e.engine.process()).processed, 0);
  assert.throws(() => e.engine.retry(job.id), /المصالحة/);
  const restarted = await crashSnapshot(t, e.db, { [TYPE]: () => { throw new Error('must not resend'); } });
  restarted.engine.start();
  assert.equal(restarted.engine.get(job.id).status, 'uncertain');
  assert.equal((await restarted.engine.process()).processed, 0);
});

test('FCM connection reset never retries another resolved address or bridge attempt', async (t) => {
  t.mock.method(dns.promises, 'lookup', async () => [
    { address: '127.0.0.1', family: 4 }, { address: '127.0.0.1', family: 4 }
  ]);
  const f = await mockBridge(t, (req) => req.socket.destroy(), { hostname: 'isolated-fcm.invalid' });
  await assert.rejects(f.client.request(TYPE, {}, { retries: 12 }), (error) => {
    assert.equal(error.code, 'UNCERTAIN_EXTERNAL_RESULT');
    assert.equal(error.uncertain, true);
    assert.equal(error.retryable, false);
    assert.equal(error.details.attempts.length, 1);
    return true;
  });
  assert.equal(f.seen.length, 1);
});

test('FCM HTTP 5xx and malformed responses are uncertain and never retried', async (t) => {
  for (const variant of ['server-error', 'malformed']) {
    await t.test(variant, async (subtest) => {
      const f = await mockBridge(subtest, (_req, res) => {
        if (variant === 'server-error') reply(res, 503, { ok: false, error: { code: 'UPSTREAM_UNAVAILABLE', message: 'isolated failure' } });
        else { res.writeHead(200); res.end('not-json'); }
      });
      await assert.rejects(f.client.request(TYPE, {}, { retries: 7 }), (error) => {
        assert.equal(error.uncertain, true);
        assert.equal(error.code, 'UNCERTAIN_EXTERNAL_RESULT');
        assert.equal(error.retryable, false);
        return true;
      });
      assert.equal(f.seen.length, 1);
    });
  }
});

test('FCM permanent provider rejection is definite and creates one dead letter', async (t) => {
  const f = await mockBridge(t, (_req, res) => reply(res, 200, {
    ok: true, data: { provider: 'isolated-provider', successes: 0, failures: 2, status: 'failed' }
  }));
  const e = await executionFixture(t, { [TYPE]: () => f.sender.send(plan, { dryRun: false }) });
  e.engine.enqueue(TYPE, { planId: plan.id }, { runAt: past(), maxAttempts: 9 });
  e.engine.start();
  assert.equal((await e.engine.process()).results[0].status, 'failed');
  assert.equal(e.engine.deadLetters().length, 1);
  assert.equal(e.engine.deadLetters()[0].attempts, 1);
  assert.equal((await e.engine.process()).processed, 0);
  assert.equal(f.seen.length, 1);
});

test('FCM structured provider rejection and unsupported action are not uncertain', async (t) => {
  for (const statusCode of [200, 404]) {
    await t.test(`HTTP ${statusCode}`, async (subtest) => {
      const f = await mockBridge(subtest, (_req, res) => reply(res, statusCode, {
        ok: false, error: { code: statusCode === 404 ? 'NOT_FOUND' : 'FCM_PROVIDER_REJECTED', message: 'isolated rejection' }
      }));
      await assert.rejects(f.sender.send(plan, { dryRun: false }), (error) => {
        assert.equal(error.uncertain, false);
        assert.equal(error.retryable, false);
        return true;
      });
      assert.equal(f.seen.length, 1);
    });
  }
});

test('FCM unknown provider acknowledgement cannot become success', async (t) => {
  const f = await mockBridge(t, (_req, res) => reply(res, 200, { ok: true, data: { provider: 'isolated-provider' } }));
  await assert.rejects(f.sender.send(plan, { dryRun: false }), (error) => {
    assert.equal(error.uncertain, true);
    assert.equal(error.retryable, false);
    return true;
  });
  assert.equal(f.seen.length, 1);
});

test('FCM partial acceptance is terminal success, not proof of device delivery', async (t) => {
  const f = await mockBridge(t, (_req, res) => reply(res, 200, {
    ok: true, data: { provider: 'isolated-provider', successes: 1, failures: 1 }
  }));
  const e = await executionFixture(t, { [TYPE]: () => f.sender.send(plan, { dryRun: false }) });
  const job = e.engine.enqueue(TYPE, { planId: plan.id }, { runAt: past() });
  e.engine.start();
  assert.equal((await e.engine.process()).results[0].status, 'partially_succeeded');
  assert.equal((await e.engine.process()).processed, 0);
  assert.equal(e.engine.get(job.id).attempts, 1);
  assert.equal(f.seen.length, 1);
});

test('FCM config and validation failures are definite before transport', async () => {
  const client = new BridgeClient({ getConfig: () => ({}) });
  const store = createStoreService({ bridge: client });
  await assert.rejects(store.sendFcmCampaign({ customerIds: [1], title: 'Test', body: 'Test' }), (error) => {
    assert.equal(error.uncertain, false);
    assert.equal(error.sendAttempted, false);
    assert.equal(error.retryable, false);
    return true;
  });
  await assert.rejects(store.sendFcmCampaign({ customerIds: [], title: 'Test', body: 'Test' }), (error) => error.uncertain === false);
});

test('FCM expired in-flight lease remains uncertain even if old worker later succeeds', async (t) => {
  let finish;
  let calls = 0;
  const e = await executionFixture(t, { [TYPE]: () => { calls += 1; return new Promise((resolve) => { finish = resolve; }); } });
  const job = e.engine.enqueue(TYPE, { planId: plan.id }, { runAt: past() });
  const inFlight = e.engine.runOne(job);
  e.db.run('UPDATE execution_jobs SET locked_at=? WHERE id=?', [oldLease(), job.id]);
  const secondWorker = createExecutionEngine({ db: e.db, lockSeconds: 30, handlers: { [TYPE]: () => { calls += 1; } } });
  assert.equal(secondWorker.recoverStale(), 1);
  assert.equal(secondWorker.get(job.id).status, 'uncertain');
  assert.equal(secondWorker.due().length, 0);
  finish({ status: 'succeeded', successes: 2 });
  assert.equal((await inFlight).status, 'uncertain');
  assert.equal(calls, 1);
  assert.equal(e.db.get('SELECT status FROM execution_job_attempts WHERE job_id=?', [job.id]).status, 'uncertain');
  assert.equal(e.engine.deadLetters().length, 0);
});

test('FCM claim is on disk before the handler can submit and survives abrupt restart', async (t) => {
  let finish;
  const e = await executionFixture(t, { [TYPE]: () => new Promise((resolve) => { finish = resolve; }) });
  const job = e.engine.enqueue(TYPE, { planId: plan.id }, { runAt: past(), idempotencyKey: 'durable-claim' });
  const inFlight = e.engine.runOne(job);
  let calls = 0;
  const restarted = await crashSnapshot(t, e.db, { [TYPE]: () => { calls += 1; } });
  assert.equal(restarted.engine.get(job.id).status, 'processing');
  restarted.db.run('UPDATE execution_jobs SET locked_at=? WHERE id=?', [oldLease(), job.id]);
  restarted.engine.start();
  assert.equal(restarted.engine.get(job.id).status, 'uncertain');
  assert.equal((await restarted.engine.process()).processed, 0);
  assert.equal(calls, 0);
  finish({ status: 'succeeded' });
  await inFlight;
});

test('FCM successful job is flushed and never sent again after abrupt restart', async (t) => {
  let calls = 0;
  const handlers = { [TYPE]: async () => { calls += 1; return { status: 'succeeded', successes: 2, failures: 0 }; } };
  const e = await executionFixture(t, handlers);
  const job = e.engine.enqueue(TYPE, { planId: plan.id }, { runAt: past(), idempotencyKey: 'durable-success' });
  e.engine.start();
  assert.equal((await e.engine.process()).results[0].status, 'succeeded');
  const restarted = await crashSnapshot(t, e.db, handlers);
  restarted.engine.start();
  assert.equal(restarted.engine.get(job.id).status, 'succeeded');
  assert.equal(restarted.engine.enqueue(TYPE, { planId: plan.id }, { idempotencyKey: 'durable-success' }).id, job.id);
  assert.equal((await restarted.engine.process()).processed, 0);
  assert.equal((await restarted.engine.runOne(job)).skipped, true);
  assert.equal(calls, 1);
});

test('FCM unknown thrown error and returned uncertain result are never auto-retried', async (t) => {
  for (const variant of ['throws', 'returns']) {
    await t.test(variant, async (subtest) => {
      let calls = 0;
      const e = await executionFixture(subtest, { [TYPE]: async () => {
        calls += 1;
        if (variant === 'throws') throw new Error('isolated external result unknown');
        return { status: 'uncertain', uncertain: true };
      } });
      e.engine.enqueue(TYPE, { planId: plan.id }, { runAt: past() });
      e.engine.start();
      assert.equal((await e.engine.process()).results[0].status, 'uncertain');
      assert.equal((await e.engine.process()).processed, 0);
      assert.equal(e.engine.deadLetters().length, 0);
      assert.equal(calls, 1);
    });
  }
});

test('FCM rejected/uncertain errors retain only safe provider receipt fields', async () => {
  for (const status of ['failed', 'uncertain']) {
    const store = createStoreService({ bridge: { request: async () => ({ data: {
      provider: 'isolated-provider', status, successes: 0, failures: 2,
      message_id: 'isolated-message-41', delivery_id: 'isolated-delivery-41',
      token: 'sensitive-fixture-value', credentials: { secret: 'sensitive-fixture-value' },
      responses: [{ token: 'sensitive-fixture-value' }]
    } }) } });
    await assert.rejects(store.sendFcmCampaign({ customerIds: [7], title: 'Test', body: 'Test' }), (error) => {
      assert.equal(error.uncertain, status === 'uncertain');
      assert.equal(error.retryable, false);
      assert.deepEqual(Object.keys(error.fcmResult).sort(), [
        'acceptedByProvider', 'delivery_id', 'failures', 'message_id', 'provider', 'sendAttempted', 'successes'
      ].sort());
      assert.equal(error.fcmResult.failures, 2);
      assert.equal(error.fcmResult.message_id, 'isolated-message-41');
      assert.equal(error.fcmResult.delivery_id, 'isolated-delivery-41');
      assert.equal(error.fcmResult.acceptedByProvider, false);
      assert.equal(JSON.stringify(error.fcmResult).includes('sensitive-fixture-value'), false);
      return true;
    });
  }
});

test('FCM application timeout or unknown error remains uncertain even with HTTP 200', async (t) => {
  for (const code of ['UPSTREAM_TIMEOUT', 'INTERNAL_ERROR']) {
    await t.test(code, async (subtest) => {
      const f = await mockBridge(subtest, (_req, res) => reply(res, 200, {
        ok: false, error: { code, message: 'isolated unknown outcome' }
      }));
      await assert.rejects(f.sender.send(plan, { dryRun: false }), (error) => error.uncertain === true && error.retryable === false);
      assert.equal(f.seen.length, 1);
    });
  }
});

test('FCM does not claim delivery even if provider response supplies delivered=true', async () => {
  const store = createStoreService({ bridge: { request: async () => ({ data: {
    provider: 'isolated-provider', successes: 1, failures: 0, delivered: true
  } }) } });
  const result = await store.sendFcmCampaign({ customerIds: [7], title: 'Test', body: 'Test' });
  assert.equal(result.acceptedByProvider, true);
  assert.equal(result.delivered, false);
});

test('FCM engine recognizes parent campaign partial envelope and does not retry it', async (t) => {
  const e = await executionFixture(t, { [TYPE]: async () => ({
    id: plan.id, status: 'partial', result: { attempt_status: 'partial', successes: 1, failures: 1 }
  }) });
  e.engine.enqueue(TYPE, { planId: plan.id }, { runAt: past() });
  e.engine.start();
  assert.equal((await e.engine.process()).results[0].status, 'partially_succeeded');
  assert.equal((await e.engine.process()).processed, 0);
});
