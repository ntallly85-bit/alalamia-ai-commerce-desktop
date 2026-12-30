'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const EventEmitter = require('node:events');

const { Database } = require('../src/backend/db');
const { createMessagingService } = require('../src/backend/services/messaging');
const { createChannelsService, maskChannelSecrets, isEncryptedChannelSecret } = require('../src/backend/services/channels');
const { createOrderDraftsService } = require('../src/backend/services/order-drafts');
const { createKnowledgeLoader } = require('../src/ai-engine/knowledge-loader');
const { createToolExecutor } = require('../src/ai-engine/tools');
const { verifyReplyText } = require('../src/ai-engine/agent');
const { createMessageDebouncer } = require('../src/channels/message-debouncer');
const { createApiServer } = require('../src/backend/server');

async function makeFlowEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-bot-flow-'));
  const db = await new Database(dir, { forceSqlJs: true }).init();
  const key = Buffer.alloc(32, 9);
  const events = new EventEmitter();
  const logs = { info() {}, warn() {}, error() {} };
  const messaging = createMessagingService({ db, logs, events });
  const channels = createChannelsService({ db, key, logs, events });
  const catalog = {
    1: { id: 1, name: 'شاحن 65W', price: 8500, stock: 4, currency: 'YER' },
    2: { id: 2, name: 'كابل Type-C', price: 2500, stock: 0, currency: 'YER' }
  };
  const store = {
    async searchProducts({ query }) {
      const items = Object.values(catalog).filter((p) => p.name.includes(query));
      return { products: items };
    },
    async getProduct(id) {
      if (id === 999) throw new Error('upstream_timeout');
      return catalog[id] || null;
    },
    async getCheckoutLink() {
      return { checkout_url: 'https://alalamia.shop/cart/mock' };
    }
  };
  const orderDrafts = createOrderDraftsService({ db, store, logs });
  const knowledgeLoader = createKnowledgeLoader();
  return {
    dir, db, key, events, logs, messaging, channels, store, orderDrafts, knowledgeLoader,
    cleanup: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

test('full mock bot flow: knowledge layer, tool loop (3 rounds), tool failure, anti-hallucination', async () => {
  const env = await makeFlowEnv();
  try {
    // 1. تحميل ملفات الشخصية والمعرفة
    const layer = env.knowledgeLoader.buildPromptLayer();
    assert.match(layer, /أسلوب خدمة العملاء/);
    assert.match(layer, /store-info\.md|policies\.md/);

    // 2. حلقة أدوات من 3 جولات: بحث -> منتج -> مسودة طلب
    const exec = createToolExecutor({
      store: env.store,
      messaging: env.messaging,
      conversationId: 1,
      customerPhone: '967771234567',
      orderDrafts: env.orderDrafts
    });
    const round1 = await exec('search_products', { query: 'شاحن' });
    assert.equal(round1.products.length, 1);
    const round2 = await exec('get_product', { id: 1 });
    assert.equal(round2.price, 8500);
    const round3 = await exec('start_or_update_order_draft', {
      customer_name: 'محمد',
      customer_phone: '967771234567',
      city: 'صنعاء',
      items: [{ product_id: 1, quantity: 2 }]
    });
    assert.equal(round3.draft.total, 17000);

    // 3. فشل أداة لا يُنهي التطبيق بل يُعيد خطأً واضحًا
    await assert.rejects(() => exec('get_product', { id: 999 }), /upstream_timeout/);

    // 4. منع هلوسة الأسعار
    const badPrice = verifyReplyText({
      text: 'سعر الشاحن 4200 ريال فقط!',
      userText: 'كم سعر الشاحن؟',
      facts: 'شاحن 65W — السعر: 8500 YER',
      verifyPrices: true
    });
    assert.equal(badPrice.ok, false);
    assert.equal(badPrice.reason, 'invented_numbers');

    const goodPrice = verifyReplyText({
      text: 'شاحن 65W متوفر بسعر 8500 ريال.',
      userText: 'كم سعر الشاحن؟',
      facts: 'شاحن 65W — السعر: 8500 YER',
      verifyPrices: true
    });
    assert.equal(goodPrice.ok, true);
  } finally {
    env.cleanup();
  }
});

test('mock bot flow: order confirm/cancel, 3-line handoff summary, debouncer', async () => {
  const env = await makeFlowEnv();
  try {
    const customer = env.messaging.upsertCustomer({ name: 'فهد', phone: '967770005555', channelId: null });
    const conv = env.messaging.findOrCreateConversation({ customerId: customer.id, channelId: null });
    env.messaging.addMessage(conv.id, 'user', 'أريد شاحن سريع');
    env.messaging.addMessage(conv.id, 'assistant', 'متوفر شاحن 65W بسعر 8500', { products: [{ name: 'شاحن 65W', price: 8500 }] });

    const exec = createToolExecutor({
      store: env.store,
      messaging: env.messaging,
      conversationId: conv.id,
      customerPhone: '967770005555',
      orderDrafts: env.orderDrafts
    });

    // تأكيد طلب ثم إلغاء طلب ثانٍ
    const d1 = await exec('start_or_update_order_draft', {
      customer_phone: '967770005555', idempotency_key: 'f1', items: [{ product_id: 1, quantity: 1 }]
    });
    const c1 = await exec('confirm_order_draft', { draft_id: d1.draft.id, confirmed: true });
    assert.equal(c1.draft.status, 'confirmed');
    const cancelled = env.orderDrafts.cancel(d1.draft.id, 1, 'تغيير رأي العميل');
    assert.equal(cancelled.status, 'cancelled');

    // ملخص التحويل من 3 أسطر
    const handoff = await exec('handoff_to_employee', { reason: 'طلب تواصل بشري' });
    assert.equal(handoff.summary.split('\n').length, 3);
    assert.match(handoff.summary, /شاحن 65W/);

    // تجميع الرسائل المتتالية
    const debouncer = createMessageDebouncer({ delayMs: 40, maxWaitMs: 200 });
    const batch = [];
    const results = await Promise.all([
      debouncer.enqueue('k', 'أول', ({ combinedText }) => { batch.push(combinedText); return combinedText; }),
      debouncer.enqueue('k', 'ثاني', ({ combinedText }) => { batch.push(combinedText); return combinedText; })
    ]);
    assert.equal(batch.length, 1);
    assert.equal(results[0], 'أول\nثاني');
    debouncer.destroy();
  } finally {
    env.cleanup();
  }
});

test('security flow: rejects unsigned webhook (403) and masks channel secrets in API output', async () => {
  const env = await makeFlowEnv();
  const ch = env.channels.createChannel({
    name: 'WA Secure',
    type: 'whatsapp_cloud',
    status: 'active',
    config: { phoneNumberId: '777', accessToken: 'RAW_ACCESS', verifyToken: 'RAW_VERIFY', appSecret: 'RAW_SECRET' }
  });

  // التخزين في SQLite مشفّر
  const rawConfig = env.db.get('SELECT config FROM channels WHERE id = ?', [ch.id]).config;
  assert.equal(isEncryptedChannelSecret(JSON.parse(rawConfig).accessToken), true);
  assert.ok(!rawConfig.includes('RAW_ACCESS'));

  // الاستجابة المقنّعة تخفي الأسرار وتُبقي مؤشرات has*
  const masked = maskChannelSecrets(env.channels.getChannel(ch.id));
  assert.equal(masked.config.accessToken, '***');
  assert.equal(masked.config.verifyToken, '***');
  assert.equal(masked.config.appSecret, '***');
  assert.equal(masked.config.hasAccessToken, true);

  // تحديث قناة بالقيمة المقنّعة يحافظ على السر المشفّر الأصلي
  env.channels.updateChannel(ch.id, { config: { ...masked.config, phoneNumberId: '777' } });
  assert.equal(env.channels.getChannel(ch.id).config.accessToken, 'RAW_ACCESS');

  // رفض Webhook غير موقّع بـ 403
  const services = {
    db: env.db,
    logs: env.logs,
    events: env.events,
    messaging: env.messaging,
    channels: env.channels,
    whatsapp: null,
    auth: { authenticate: () => null, requirePermission: () => {} },
    admin: { getStoreSecret: () => null }
  };
  const api = createApiServer({ config: { server: { maxBodyBytes: 1048576 } }, db: env.db, services, logs: env.logs, events: env.events });
  const addr = await api.listen(0, '127.0.0.1');
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '777' }, messages: [] } }] }] })
    });
    assert.equal(res.status, 403);
  } finally {
    api.close();
    env.cleanup();
  }
});
