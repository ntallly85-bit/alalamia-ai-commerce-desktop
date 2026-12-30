'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const EventEmitter = require('node:events');

const { createMessageDebouncer } = require('../src/channels/message-debouncer');
const { createChannelManager } = require('../src/channels/manager');
const { Database } = require('../src/backend/db');
const { createMessagingService } = require('../src/backend/services/messaging');
const { createToolExecutor } = require('../src/ai-engine/tools');

test('debouncer merges rapid consecutive messages into a single reply', async () => {
  const debouncer = createMessageDebouncer({ delayMs: 60, maxWaitMs: 300 });
  const calls = [];
  const handler = async ({ combinedText, count }) => {
    calls.push({ combinedText, count });
    return combinedText;
  };
  const p1 = debouncer.enqueue('c1', 'مرحبا', handler);
  const p2 = debouncer.enqueue('c1', 'اشتي شاحن', handler);
  const p3 = debouncer.enqueue('c1', 'ايفون 15', handler);
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].count, 3);
  assert.equal(r1, 'مرحبا\nاشتي شاحن\nايفون 15');
  assert.equal(r2, r1);
  assert.equal(r3, r1);
  debouncer.destroy();
});

test('debouncer delayMs=0 runs immediately without waiting', async () => {
  const debouncer = createMessageDebouncer({ delayMs: 0 });
  let seen = null;
  await debouncer.enqueue('c2', 'فوري', ({ combinedText }) => { seen = combinedText; });
  assert.equal(seen, 'فوري');
});

test('debouncer destroy clears pending timers cleanly', async () => {
  const debouncer = createMessageDebouncer({ delayMs: 5000, maxWaitMs: 10000 });
  let called = false;
  const p = debouncer.enqueue('c3', 'سؤال', () => { called = true; });
  assert.equal(debouncer.pendingCount(), 1);
  debouncer.destroy();
  const res = await p;
  assert.equal(debouncer.pendingCount(), 0);
  assert.equal(called, false);
  assert.equal(res.cancelled, true);
});

test('copilot mode saves suggestion instead of auto-sending and supports approve/reject', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-copilot-'));
  const db = await new Database(dir, { forceSqlJs: true }).init();
  const events = new EventEmitter();
  const logs = { info() {}, warn() {}, error() {} };
  const messaging = createMessagingService({ db, logs, events });
  const sentToChannel = [];
  const channels = {
    getChannel: () => ({ id: 1, type: 'whatsapp_cloud', status: 'active' }),
    sendText: async (_ch, to, text) => { sentToChannel.push({ to, text }); return { sent: true }; }
  };
  const agent = {
    generateReply: async () => ({ text: 'متوفر لدينا بسعر 5000', provider: 'mock', products: [{ name: 'شاحن', price: 5000 }] })
  };
  const manager = createChannelManager({ db, channels, messaging, agent, logs, events, config: { ai: { replyMode: 'copilot' } }, debounceMs: 0 });

  try {
    db.run("INSERT INTO channels (id, name, type, status, created_at) VALUES (1, 'WA', 'whatsapp_cloud', 'active', ?)", [new Date().toISOString()]);
    const res = await manager.handleInbound({ channelId: 1, phone: '967770001111', name: 'أحمد', text: 'كم السعر؟' });
    assert.equal(res.replyMode, 'copilot');
    assert.equal(res.replied, false);
    assert.equal(sentToChannel.length, 0);

    // اعتماد وإرسال المقترح
    const approved = await manager.sendSuggestion(res.conversation.id, res.suggestion.id, { id: 1 });
    assert.equal(sentToChannel.length, 1);
    assert.equal(approved.delivery.sent, true);

    // مقترح ثانٍ يُرفض
    const res2 = await manager.handleInbound({ channelId: 1, phone: '967770001111', name: 'أحمد', text: 'فيه خصم؟' });
    const rejected = manager.rejectSuggestion(res2.conversation.id, res2.suggestion.id, { id: 1 }, 'غير دقيق');
    assert.equal(rejected.rejected, true);
    assert.equal(sentToChannel.length, 1);
  } finally {
    manager.destroy();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handoff_to_employee produces a 3-line summary', async () => {
  let capturedReason = '';
  const messaging = {
    getConversation: () => ({
      id: 9,
      messages: [
        { role: 'user', content: 'أشتي سماعة بلوتوث مع التوصيل' },
        { role: 'assistant', content: 'إليك الخيارات', meta: { products: [{ name: 'سماعة برو', price: 12000 }] } }
      ]
    }),
    handoff: (id, reason) => { capturedReason = reason; return { id }; }
  };
  const exec = createToolExecutor({ store: {}, messaging, conversationId: 9 });
  const result = await exec('handoff_to_employee', { reason: 'العميل يطلب خصمًا خاصًا' });
  const lines = result.summary.split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /طلب العميل/);
  assert.match(lines[1], /سماعة برو/);
  assert.match(lines[2], /سبب التحويل/);
  assert.equal(capturedReason, result.summary);
});
