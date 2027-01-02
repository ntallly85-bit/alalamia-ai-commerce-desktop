'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createMessageDebouncer } = require('../src/channels/message-debouncer');
const { createChannelManager } = require('../src/channels/manager');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeTimers() {
  let current = 0;
  let seq = 0;
  const scheduled = new Map();
  return {
    now: () => current,
    timers: {
      setTimeout(fn, ms) {
        const id = ++seq;
        scheduled.set(id, { fn, at: current + ms });
        return id;
      },
      clearTimeout(id) {
        scheduled.delete(id);
      }
    },
    advanceTo(target) {
      current = target;
      for (const [id, item] of [...scheduled.entries()].sort((a, b) => a[1].at - b[1].at)) {
        if (item.at <= current) {
          scheduled.delete(id);
          item.fn();
        }
      }
    },
    size: () => scheduled.size
  };
}

test('يجمع الرسائل المتتالية في رد واحد بعد سكوت العميل', async () => {
  const flushed = [];
  const debouncer = createMessageDebouncer({ delayMs: 20, maxWaitMs: 100 });
  const onFlush = (text, meta) => flushed.push({ text, count: meta.count });

  const first = debouncer.push('c1', 'مرحبا', onFlush);
  const second = debouncer.push('c1', 'بدي عسل', onFlush);
  assert.strictEqual(first.buffered, true);
  assert.strictEqual(second.count, 2);
  assert.strictEqual(flushed.length, 0);

  await wait(60);
  assert.strictEqual(flushed.length, 1);
  assert.strictEqual(flushed[0].text, 'مرحبا\nبدي عسل');
  assert.strictEqual(flushed[0].count, 2);
  assert.strictEqual(debouncer.pendingCount(), 0);
});

test('لا يجمع رسائل محادثتين مختلفتين', async () => {
  const flushed = [];
  const debouncer = createMessageDebouncer({ delayMs: 15, maxWaitMs: 60 });
  debouncer.push('a', 'رسالة أ', (text) => flushed.push(['a', text]));
  debouncer.push('b', 'رسالة ب', (text) => flushed.push(['b', text]));
  await wait(50);
  assert.deepStrictEqual(flushed.sort(), [['a', 'رسالة أ'], ['b', 'رسالة ب']]);
});

test('يحترم الحد الأقصى للانتظار مهما توالت الرسائل', async () => {
  const fake = fakeTimers();
  const flushed = [];
  const debouncer = createMessageDebouncer({ delayMs: 100, maxWaitMs: 300, timers: fake.timers, now: fake.now });
  const onFlush = (text) => flushed.push(text);

  debouncer.push('c', 'أولى', onFlush);
  fake.advanceTo(50);
  debouncer.push('c', 'ثانية', onFlush);
  fake.advanceTo(130);
  debouncer.push('c', 'ثالثة', onFlush);
  fake.advanceTo(210);
  const fourth = debouncer.push('c', 'رابعة', onFlush);
  assert.strictEqual(fourth.waitMs, 90);
  fake.advanceTo(299);
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(flushed.length, 0);
  fake.advanceTo(300);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(flushed, ['أولى\nثانية\nثالثة\nرابعة']);
});

test('delayMs = 0 يعطّل التجميع نهائيًا', async () => {
  const flushed = [];
  const debouncer = createMessageDebouncer({ delayMs: 0 });
  const result = debouncer.push('c', 'رسالة', (text) => flushed.push(text));
  assert.deepStrictEqual(result, { buffered: false, count: 0, waitMs: 0 });
  assert.strictEqual(debouncer.isEnabled(), false);
  await wait(10);
  assert.deepStrictEqual(flushed, []);
});

test('flushNow يرسل الرد المجمّع فورًا', async () => {
  const flushed = [];
  const debouncer = createMessageDebouncer({ delayMs: 5000, maxWaitMs: 10000 });
  debouncer.push('c', 'استعجل', (text) => flushed.push(text));
  assert.strictEqual(debouncer.flushNow('c'), 'استعجل');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(flushed, ['استعجل']);
  assert.strictEqual(debouncer.pendingCount(), 0);
});

test('close ينظّف المؤقتات ولا ينفذ ردًا متأخرًا', async () => {
  const flushed = [];
  const debouncer = createMessageDebouncer({ delayMs: 20, maxWaitMs: 60 });
  debouncer.push('c', 'رسالة', (text) => flushed.push(text));
  assert.deepStrictEqual(debouncer.close(), { dropped: 1 });
  await wait(50);
  assert.deepStrictEqual(flushed, []);
  assert.strictEqual(debouncer.pendingCount(), 0);
});

test('أخطاء الرد المجمّع تمر إلى onError دون كسر المؤقت', async () => {
  const errors = [];
  const debouncer = createMessageDebouncer({ delayMs: 10, maxWaitMs: 30, onError: (error) => errors.push(error.message) });
  debouncer.push('c', 'رسالة', () => { throw new Error('فشل الرد'); });
  await wait(40);
  assert.deepStrictEqual(errors, ['فشل الرد']);
});

function buildManager({ replyMode = 'auto', debounceMs = 20, whatsappNumbers = null } = {}) {
  const conversation = {
    id: 7,
    channelId: 3,
    customerPhone: '967700000000',
    aiEnabled: true,
    status: 'open',
    customer: { name: 'عميل' },
    messages: []
  };
  const calls = { agent: [], sent: [], added: [] };
  const messaging = {
    inbound({ text }) {
      const message = { id: conversation.messages.length + 1, role: 'user', content: text };
      conversation.messages.push(message);
      return { conversation: { ...conversation }, message, customer: conversation.customer };
    },
    getConversation: () => ({ ...conversation, messages: [...conversation.messages] }),
    addMessage(id, role, content, meta) {
      const message = { id: conversation.messages.length + 1, role, content, meta };
      conversation.messages.push(message);
      calls.added.push(message);
      return message;
    },
    isSimulatorConversation: () => false,
    handoff: (id, reason) => {
      conversation.status = 'pending';
      conversation.handoffReason = reason;
      return { ...conversation };
    }
  };
  const channels = {
    getChannel: () => ({ id: 3, type: 'manual' }),
    sendText: async (channel, phone, text) => {
      calls.sent.push(text);
      return { sent: true, provider: 'mock' };
    }
  };
  const agent = {
    generateReply: async (id, text) => {
      calls.agent.push(text);
      return { text: `رد على: ${text}`, provider: 'mock', products: [] };
    }
  };
  const logs = { info() {}, warn() {}, error() {} };
  const events = { emit() {} };
  const manager = createChannelManager({
    db: { run() {} },
    channels,
    messaging,
    agent,
    logs,
    events,
    whatsappNumbers,
    config: { ai: { replyMode, messageDebounceMs: debounceMs, messageDebounceMaxMs: debounceMs * 3 } }
  });
  return { manager, conversation, calls };
}

function fakeWhatsAppNumbers() {
  const items = [
    { key: 'products', title: 'المنتجات والأسعار', description: 'تصفح منتجات المتجر' },
    { key: 'sales_assistant', title: 'مساعد المبيعات الذكي', description: 'يساعدك تختار المناسب' },
    { key: 'shipping', title: 'الشحن والتوصيل', description: 'رسوم الشحن ومدته' }
  ];
  return {
    profileForChannelId: () => ({ mode: 'general', menuEnabled: true }),
    activeMenuItems: () => items,
    getDepartments: () => ({ sales: '+967778881199', delivery: '+967781899911', wholesale: '+967771277221', support: '' }),
    departmentContactsText: (d) => `المبيعات: ${d.sales}\nالتوصيل: ${d.delivery}\nمبيعات الجملة: ${d.wholesale}`,
    menuIntentForText(text) {
      const value = String(text).trim();
      if (value === '0') return 'main_menu';
      if (value === '1') return 'products';
      if (value === '2') return 'sales_assistant';
      if (value === '3') return 'shipping';
      return null;
    }
  };
}

test('رسالة 0 على قناة غير تفاعلية ترد بالقائمة النصية المرقمة مباشرة دون استدعاء الوكيل', async () => {
  const { manager, calls } = buildManager({ debounceMs: 0, whatsappNumbers: fakeWhatsAppNumbers() });
  const result = await manager.handleInbound({ channelId: 3, phone: '967700000000', text: '0', debounce: false });
  assert.strictEqual(result.replied, true);
  assert.strictEqual(result.menu, true);
  assert.strictEqual(result.provider, 'menu');
  assert.strictEqual(calls.agent.length, 0, 'القائمة تُبنى مباشرة ولا تذهب لبحث منتجات');
  assert.match(result.reply.content, /القائمة الرئيسية/);
  assert.match(result.reply.content, /1\) المنتجات والأسعار/);
  assert.match(result.reply.content, /2\) مساعد المبيعات الذكي/);
  assert.match(result.reply.content, /3\) الشحن والتوصيل/);
  assert.match(result.reply.content, /0\) القائمة الرئيسية/);
  assert.match(result.reply.content, /أرقام التواصل مع أقسامنا/);
  assert.match(result.reply.content, /\+967778881199/);
  assert.match(result.reply.content, /\+967781899911/);
  assert.match(result.reply.content, /\+967771277221/);
  manager.close();
});

test('اختيار رقم خدمة من القائمة يتحول لنص عربي طبيعي يفهمه الوكيل والمحاكي', async () => {
  const { manager, calls } = buildManager({ debounceMs: 0, whatsappNumbers: fakeWhatsAppNumbers() });
  await manager.handleInbound({ channelId: 3, phone: '967700000000', text: '2', debounce: false });
  assert.strictEqual(calls.agent.length, 1);
  assert.match(calls.agent[0], /مساعد مبيعات/);
  assert.doesNotMatch(calls.agent[0], /sales_assistant/);
  await manager.handleInbound({ channelId: 3, phone: '967700000000', text: '3', debounce: false });
  assert.match(calls.agent[1], /الشحن والتوصيل/);
  manager.close();
});

test('المدير يجمع رسائل العميل المتتالية ويرد مرة واحدة', async () => {
  const { manager, calls } = buildManager({ debounceMs: 15 });
  const first = await manager.handleInbound({ channelId: 3, phone: '967700000000', text: 'السلام عليكم' });
  const second = await manager.handleInbound({ channelId: 3, phone: '967700000000', text: 'عندكم عسل؟' });
  assert.strictEqual(first.buffered, true);
  assert.strictEqual(second.pending, 2);
  assert.strictEqual(calls.agent.length, 0);

  await wait(60);
  assert.deepStrictEqual(calls.agent, ['السلام عليكم\nعندكم عسل؟']);
  assert.strictEqual(calls.added.filter((message) => message.role === 'assistant').length, 1);
  manager.close();
});

test('وضع copilot يحفظ الرد كمقترح ولا يرسله، والموظف يعتمده أو يرفضه', async () => {
  const { manager, calls } = buildManager({ replyMode: 'copilot', debounceMs: 0 });
  const first = await manager.handleInbound({ channelId: 3, phone: '967700000000', text: 'بدي عسل' });
  assert.strictEqual(first.replied, false);
  assert.strictEqual(first.suggestion.status, 'pending');
  assert.strictEqual(calls.sent.length, 0);
  assert.strictEqual(calls.added.length, 0);
  assert.strictEqual(manager.listSuggestions().pending, 1);

  const sent = await manager.sendSuggestion(first.suggestion.id, { id: 1, name: 'موظف' });
  assert.strictEqual(sent.status, 'sent');
  assert.strictEqual(sent.decidedBy, 1);
  assert.strictEqual(calls.added[0].role, 'employee');
  assert.strictEqual(calls.added[0].content, 'رد على: بدي عسل');

  const second = await manager.handleInbound({ channelId: 3, phone: '967700000000', text: 'وكم سعره؟' });
  const rejected = manager.rejectSuggestion(second.suggestion.id, { id: 1, name: 'موظف' }, 'سأرد يدويًا');
  assert.strictEqual(rejected.status, 'rejected');
  assert.strictEqual(rejected.reason, 'سأرد يدويًا');
  assert.throws(() => manager.rejectSuggestion(second.suggestion.id, { id: 1 }), /تمت معالجة/);
  assert.strictEqual(manager.listSuggestions({ status: 'rejected' }).items.length, 1);
  manager.close();
});

test('debounce: false يرد فورًا لكل رسالة', async () => {
  const { manager, calls } = buildManager({ debounceMs: 5000 });
  const result = await manager.handleInbound({ channelId: 3, phone: '967700000000', text: 'سؤال مباشر', debounce: false });
  assert.strictEqual(result.replied, true);
  assert.deepStrictEqual(calls.agent, ['سؤال مباشر']);
  manager.close();
});

test('إغلاق المدير يلغي الردود المجمّعة المعلقة', async () => {
  const { manager, calls } = buildManager({ debounceMs: 20 });
  await manager.handleInbound({ channelId: 3, phone: '967700000000', text: 'رسالة معلقة' });
  manager.close();
  await wait(60);
  assert.strictEqual(calls.agent.length, 0);
});
