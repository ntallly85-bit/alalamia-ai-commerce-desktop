'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { createAgent, verifyReplyText } = require('../src/ai-engine/agent');
const { createToolExecutor } = require('../src/ai-engine/tools');
const { createChannelManager } = require('../src/channels/manager');
const { createChannelsService } = require('../src/backend/services/channels');
const { createOrderDraftsService, createMemoryRepository } = require('../src/backend/services/order-drafts');

const quietLogs = { info() {}, warn() {}, error() {} };

const PRODUCT = {
  id: 1,
  name: 'عسل سدر',
  unit_price: 12000,
  unit_price_formatted: '12,000 YER',
  current_stock: 5,
  currency: 'YER'
};

function installFetch(responses) {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null, headers: options.headers || {} });
    const next = responses.shift();
    if (!next) throw new Error('طلب شبكة غير متوقع في الاختبار');
    return { ok: true, status: 200, json: async () => next };
  };
  return { calls, restore: () => { global.fetch = original; } };
}

const ollamaReply = (content) => ({ message: { content } });
const ollamaTool = (name, args) => ({ message: { content: '', tool_calls: [{ function: { name, arguments: args } }] } });

function buildAgent({ orderDrafts } = {}) {
  const conversation = {
    id: 1,
    aiEnabled: true,
    status: 'open',
    channelId: null,
    customer: { name: 'أحمد' },
    messages: [
      { role: 'user', content: 'السلام عليكم' },
      { role: 'assistant', content: 'وعليكم السلام، كيف أساعدك؟' }
    ]
  };
  const store = {
    searchProducts: async () => ({ products: [PRODUCT], total: 1 }),
    getProduct: async (id) => {
      if (Number(id) === 999) throw new Error('المنتج غير متاح من المتجر');
      return { product: PRODUCT };
    },
    similarProducts: async () => ({ products: [PRODUCT] }),
    getCart: async () => ({ count: 0, items: [] }),
    checkoutLink: async () => ({ checkout_url: 'https://alalamia.shop/checkout/guest-1' }),
    searchLocalKnowledge: () => []
  };
  const messaging = {
    getConversation: () => ({ ...conversation, messages: [...conversation.messages] }),
    addMessage: (id, role, content, meta) => {
      const message = { id: conversation.messages.length + 1, role, content, meta };
      conversation.messages.push(message);
      return message;
    },
    handoff: (id, reason) => {
      conversation.status = 'pending';
      conversation.handoffReason = reason;
      return { ...conversation };
    },
    isSimulatorConversation: () => false
  };
  const admin = {
    listAiProviders: () => [{
      id: 1, name: 'Ollama', type: 'ollama', enabled: true, model: 'qwen2.5:7b',
      baseUrl: 'http://ollama.test', priority: 1, timeoutMs: 5000
    }],
    getActiveAiPrompt: () => '',
    getAiPersona: () => ({ dialect: 'yemeni', tone: 'friendly', verbosity: 'concise' })
  };
  const agent = createAgent({
    admin,
    messaging,
    store,
    logs: quietLogs,
    config: {
      ai: {
        enabled: true, provider: 'auto', maxIterations: 4, maxContextMessages: 10,
        temperature: 0, verifyPrices: true, messageDebounceMs: 0
      }
    },
    commandCenter: null,
    db: null,
    dialogueStore: {},
    orderDrafts
  });
  return { agent, conversation, messaging, store };
}

test('يمرّر السياق الكامل (شخصية + معرفة + حقائق المتجر + تاريخ المحادثة) إلى Ollama', async () => {
  const fetchMock = installFetch([ollamaReply('عسل سدر متوفر حاليًا بسعر 12,000 YER.')]);
  try {
    const { agent } = buildAgent();
    const result = await agent.generateReply(1, 'بكم عسل السدر؟');
    assert.strictEqual(result.provider, 'Ollama');
    assert.match(result.text, /عسل سدر/);

    const body = fetchMock.calls[0].body;
    const system = body.messages[0];
    assert.strictEqual(system.role, 'system');
    assert.match(system.content, /بيانات المتجر الموثوقة/);
    assert.match(system.content, /ملفات معرفة المتجر/);
    assert.match(system.content, /شخصية الموظف/);
    assert.match(system.content, /12,000 YER/);
    assert.ok(body.messages.some((message) => message.role === 'user' && message.content === 'السلام عليكم'));
    assert.ok(Array.isArray(body.tools) && body.tools.some((tool) => tool.function.name === 'start_or_update_order_draft'));
  } finally {
    fetchMock.restore();
  }
});

test('يدير جولات أدوات متتالية (3 جولات) قبل الرد النهائي', async () => {
  const fetchMock = installFetch([
    ollamaTool('search_products', { query: 'عسل' }),
    ollamaTool('get_product', { id: 1 }),
    ollamaTool('similar_products', { id: 1 }),
    ollamaReply('عسل سدر متوفر بسعر 12,000 YER، تحب أضيفه للسلة؟')
  ]);
  try {
    const { agent } = buildAgent();
    const result = await agent.generateReply(1, 'ابحث عن عسل');
    assert.strictEqual(fetchMock.calls.length, 4);
    assert.strictEqual(result.provider, 'Ollama');
    assert.match(result.text, /12,000 YER/);
    const toolMessages = fetchMock.calls[3].body.messages.filter((message) => message.role === 'tool');
    assert.strictEqual(toolMessages.length, 3);
    assert.ok(toolMessages.every((message) => typeof message.content === 'string' && message.content.length > 0));
  } finally {
    fetchMock.restore();
  }
});

test('فشل أداة لا يوقف الحوار ويعيد الرد المؤرض', async () => {
  const fetchMock = installFetch([
    ollamaTool('get_product', { id: 999 }),
    ollamaReply('ما قدرت أجيب تفاصيل هذا المنتج الآن، تحب أدور لك بديل؟')
  ]);
  try {
    const { agent } = buildAgent();
    const result = await agent.generateReply(1, 'أبغى تفاصيل منتج رقم 999');
    assert.strictEqual(result.provider, 'Ollama');
    assert.match(result.text, /بديل/);
    const toolMessage = fetchMock.calls[1].body.messages.find((message) => message.role === 'tool');
    assert.match(toolMessage.content, /المنتج غير متاح/);
  } finally {
    fetchMock.restore();
  }
});

test('يمنع هلوسة الأسعار ويعود لرد مؤرض من المتجر', async () => {
  const fetchMock = installFetch([ollamaReply('سعر عسل سدر 9,999 YER فقط.')]);
  try {
    const { agent } = buildAgent();
    const result = await agent.generateReply(1, 'بكم عسل السدر؟');
    assert.doesNotMatch(result.text, /9,999/);
    assert.strictEqual(result.provider, 'offline_fallback');
    assert.strictEqual(verifyReplyText({ text: 'السعر 9,999 YER', userText: 'بكم؟', facts: 'السعر: 12,000 YER' }).ok, false);
  } finally {
    fetchMock.restore();
  }
});

test('تدفق مسودة الطلب: إنشاء ثم تأكيد، ومسودة ثانية تُلغى', async () => {
  const orderDrafts = createOrderDraftsService({
    store: { getProduct: async () => ({ product: PRODUCT }), checkoutLink: async () => ({ checkout_url: 'https://alalamia.shop/checkout/g-1' }) },
    logs: quietLogs,
    config: { orders: { maxOpenDraftsPerPhone: 3 } },
    repository: createMemoryRepository()
  });
  const executor = createToolExecutor({
    store: {},
    messaging: { getConversation: () => ({ id: 1, messages: [] }), addMessage: () => ({}), handoff: () => ({ id: 1 }) },
    conversationId: 1,
    orderDrafts
  });

  const created = await executor('start_or_update_order_draft', {
    name: 'أحمد', phone: '0771234567', city: 'صنعاء',
    items: [{ product_id: 1, quantity: 2 }], payment_method: 'cod'
  });
  assert.strictEqual(created.draft.total, 24000);
  const confirmed = await executor('confirm_order_draft', { draft_id: created.draft.id, customer_confirmed: true });
  assert.strictEqual(confirmed.draft.status, 'pending_approval');

  const second = await executor('start_or_update_order_draft', {
    name: 'أحمد', phone: '0771234567', city: 'عدن',
    items: [{ product_id: 1, quantity: 1 }]
  });
  const cancelled = orderDrafts.cancel(second.draft.id, { employee: { id: 2 }, reason: 'طلب العميل الإلغاء' });
  assert.strictEqual(cancelled.status, 'cancelled');
  const insights = orderDrafts.insights({ days: 1 });
  assert.strictEqual(insights.counts.draftsCreated, 2);
  assert.strictEqual(insights.counts.draftsCancelled, 1);
});

test('ملخص التحويل من ثلاثة أسطر يُسجَّل قبل التحويل', async () => {
  const orderDrafts = createOrderDraftsService({ store: {}, logs: quietLogs, repository: createMemoryRepository() });
  const conversation = {
    id: 1,
    messages: [
      { role: 'user', content: 'أبغى عسل سدر' },
      {
        role: 'assistant',
        content: 'عسل سدر بسعر 12,000 YER',
        meta: JSON.stringify({ products: [{ name: 'عسل سدر', unit_price_formatted: '12,000 YER' }] })
      }
    ]
  };
  const added = [];
  const executor = createToolExecutor({
    store: {},
    messaging: {
      getConversation: () => ({ ...conversation, messages: [...conversation.messages] }),
      addMessage: (id, role, content) => { added.push({ role, content }); return {}; },
      handoff: () => ({ ...conversation, status: 'pending' })
    },
    conversationId: 1,
    orderDrafts
  });
  const result = await executor('handoff_to_employee', { reason: 'العميل يطلب موظفًا' });
  assert.strictEqual(result.status, 'handed_off');
  const summary = added[0].content.split('\n');
  assert.strictEqual(summary[0], 'ملخص التحويل:');
  assert.match(summary[1], /طلب العميل: أبغى عسل سدر/);
  assert.match(summary[2], /المنتجات\/الأسعار المعروضة: عسل سدر — 12,000 YER/);
  assert.match(summary[3], /سبب التحويل: العميل يطلب موظفًا/);
  assert.strictEqual(orderDrafts.insights({ days: 1 }).counts.handoff, 1);
});

test('تجميع رسائل العميل المتتالية في رد واحد داخل المدير', async () => {
  const conversation = { id: 5, channelId: null, customerPhone: '967700000000', aiEnabled: true, status: 'open', messages: [] };
  const replies = [];
  const manager = createChannelManager({
    db: { run() {} },
    channels: { getChannel: () => null, sendText: async () => ({ sent: true }) },
    messaging: {
      inbound: ({ text }) => {
        conversation.messages.push({ role: 'user', content: text });
        return { conversation: { ...conversation }, message: { id: conversation.messages.length }, customer: null };
      },
      getConversation: () => ({ ...conversation, messages: [...conversation.messages] }),
      addMessage: (id, role, content) => { replies.push(content); return { id: 1 }; },
      isSimulatorConversation: () => false
    },
    agent: { generateReply: async (id, text) => ({ text: `رد على: ${text}`, provider: 'mock', products: [] }) },
    logs: quietLogs,
    events: { emit() {} },
    config: { ai: { replyMode: 'auto', messageDebounceMs: 15, messageDebounceMaxMs: 45 } }
  });
  await manager.handleInbound({ channelId: null, phone: '967700000000', text: 'السلام عليكم' });
  await manager.handleInbound({ channelId: null, phone: '967700000000', text: 'عندكم عسل؟' });
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.deepStrictEqual(replies, ['رد على: السلام عليكم\nعندكم عسل؟']);
  manager.close();
});

function buildChannelsDb() {
  const channels = [];
  const accounts = [];
  let seq = 0;
  return {
    channels,
    accounts,
    all(sql) {
      if (/FROM channels/.test(sql)) return channels.map((row) => ({ ...row }));
      if (/FROM whatsapp_accounts/.test(sql)) return accounts.map((row) => ({ ...row }));
      return [];
    },
    get(sql, params) {
      if (/FROM channels WHERE id = \?/.test(sql)) return channels.find((row) => row.id === Number(params[0])) || null;
      if (/COUNT\(\*\) AS n FROM conversations/.test(sql)) return { n: 0 };
      return null;
    },
    run(sql, params) {
      if (/^INSERT INTO channels/.test(sql)) {
        channels.push({ id: ++seq, name: params[0], type: params[1], status: params[2], config: params[3], created_at: params[4] });
      } else if (/^UPDATE channels/.test(sql)) {
        const row = channels.find((item) => item.id === Number(params[3]));
        if (row) Object.assign(row, { name: params[0], status: params[1], config: params[2] });
      } else if (/^INSERT INTO whatsapp_accounts/.test(sql)) {
        accounts.push({ id: accounts.length + 1, channel_id: params[0], phone: params[1], session_data: params[4] });
      }
      return this;
    },
    lastId() {
      return channels.at(-1)?.id || null;
    }
  };
}

test('يخفي أسرار القنوات ويشفّرها مع دعم البيانات القديمة', () => {
  const db = buildChannelsDb();
  const key = crypto.randomBytes(32);
  const channels = createChannelsService({ db, key, logs: quietLogs, events: { emit() {} } });
  const created = channels.createChannel({
    name: 'WhatsApp', type: 'whatsapp_cloud', status: 'active',
    config: { phoneNumberId: 'pn-1', accessToken: 'secret-token', verifyToken: 'verify-secret', appSecret: 'app-secret' }
  });
  assert.strictEqual(created.config.accessToken, undefined);
  assert.strictEqual(created.config.hasAccessToken, true);
  assert.strictEqual(created.config.hasAppSecret, true);
  assert.strictEqual(created.config.phoneNumberId, 'pn-1');

  const stored = db.channels[0].config;
  assert.match(stored, /v1:/);
  assert.doesNotMatch(stored, /secret-token|verify-secret|app-secret/);

  const internal = channels.getChannel(created.id, { includeSecrets: true });
  assert.strictEqual(internal.config.accessToken, 'secret-token');
  assert.strictEqual(internal.config.appSecret, 'app-secret');

  db.channels.push({
    id: 99, name: 'قديمة', type: 'whatsapp_cloud', status: 'active',
    config: JSON.stringify({ phoneNumberId: 'pn-2', accessToken: 'legacy-token' }), created_at: 'x'
  });
  assert.strictEqual(channels.getChannel(99, { includeSecrets: true }).config.accessToken, 'legacy-token');

  channels.updateChannel(created.id, {
    name: 'WhatsApp', status: 'active',
    config: { phoneNumberId: 'pn-1', accessToken: '', verifyToken: '', appSecret: '' }
  });
  assert.strictEqual(channels.getChannel(created.id, { includeSecrets: true }).config.accessToken, 'secret-token');
});

test('يرفض webhook واتساب بلا appSecret أو بتوقيع غير صحيح', () => {
  const db = buildChannelsDb();
  const key = crypto.randomBytes(32);
  const channels = createChannelsService({ db, key, logs: quietLogs, events: { emit() {} } });
  const channel = channels.createChannel({
    name: 'WA', type: 'whatsapp_cloud', status: 'active',
    config: { phoneNumberId: 'pn-1', accessToken: 't', verifyToken: 'v' }
  });
  const full = channels.getChannel(channel.id, { includeSecrets: true });
  const body = JSON.stringify({ entry: [] });
  assert.throws(
    () => channels.verifyWebhookRequest({ rawBody: body, signature: 'sha256=bad', channel: full }),
    (error) => error.status === 403 && /appSecret/.test(error.message)
  );
  assert.throws(
    () => channels.verifyWebhookRequest({ rawBody: body, signature: undefined, channel: full }),
    (error) => error.status === 403
  );

  channels.updateChannel(channel.id, {
    name: 'WA', status: 'active',
    config: { phoneNumberId: 'pn-1', accessToken: 't', verifyToken: 'v', appSecret: 'app-secret' }
  });
  const withSecret = channels.getChannel(channel.id, { includeSecrets: true });
  const signature = `sha256=${crypto.createHmac('sha256', 'app-secret').update(body).digest('hex')}`;
  assert.strictEqual(channels.verifyWebhookRequest({ rawBody: body, signature, channel: withSecret }), true);
  assert.throws(
    () => channels.verifyWebhookRequest({ rawBody: body, signature: 'sha256=wrong', channel: withSecret }),
    (error) => error.status === 403
  );
});
