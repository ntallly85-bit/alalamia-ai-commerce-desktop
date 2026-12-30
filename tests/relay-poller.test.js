'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createRelayPoller } = require('../src/backend/services/relay-poller');

const quietLogs = { info() {}, warn() {}, error() {} };

function relay(configured = true) {
  return { status: () => ({ configured, enabled: configured }) };
}

test('الدورة تسحب حتى تفرغ القائمة بحد أقصى للدفعة', async () => {
  const results = [{ claimed: true, id: 1 }, { claimed: true, id: 2 }, { claimed: false }, { claimed: true, id: 3 }];
  const poller = createRelayPoller({
    relay: relay(),
    pollOnce: async () => results.shift() || { claimed: false },
    logs: quietLogs,
    intervalMs: 100000,
    maxBatch: 5
  });
  const result = await poller.tick();
  assert.strictEqual(result.ok, true);
  const status = poller.status();
  assert.strictEqual(status.processed, 2);
  assert.strictEqual(status.runs, 3);
  assert.ok(status.lastRunAt);
});

test('الدفعة تتوقف عند maxBatch حتى لو بقيت أحداث', async () => {
  let calls = 0;
  const poller = createRelayPoller({
    relay: relay(),
    pollOnce: async () => { calls += 1; return { claimed: true, id: calls }; },
    logs: quietLogs,
    intervalMs: 100000,
    maxBatch: 3
  });
  await poller.tick();
  assert.strictEqual(calls, 3);
  assert.strictEqual(poller.status().processed, 3);
});

test('فشل السحب يُسجَّل ولا يوقف الدورة التالية', async () => {
  let attempt = 0;
  const poller = createRelayPoller({
    relay: relay(),
    pollOnce: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('شبكة');
      return { claimed: false };
    },
    logs: quietLogs,
    intervalMs: 100000
  });
  const failed = await poller.tick();
  assert.strictEqual(failed.ok, false);
  assert.strictEqual(poller.status().lastError, 'شبكة');
  const ok = await poller.tick();
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(poller.status().lastError, null);
});

test('التشغيل يرفض جسرًا غير مهيأ ويقبل المهيأ ويُغلق بلا مؤقتات معلّقة', async () => {
  const unconfigured = createRelayPoller({ relay: relay(false), pollOnce: async () => ({ claimed: false }), logs: quietLogs, intervalMs: 100000 });
  assert.throws(() => unconfigured.start(), /غير مهيأ/);
  assert.strictEqual(unconfigured.status().running, false);

  const poller = createRelayPoller({ relay: relay(true), pollOnce: async () => ({ claimed: false }), logs: quietLogs, intervalMs: 100000 });
  poller.start();
  assert.strictEqual(poller.status().running, true);
  poller.stop();
  assert.strictEqual(poller.status().running, false);

  poller.start();
  poller.close();
  assert.strictEqual(poller.status().running, false);
  assert.throws(() => poller.start(), /مُغلق/);
  assert.deepStrictEqual(await poller.tick(), { skipped: true });
});
