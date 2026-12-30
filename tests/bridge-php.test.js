'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { execSync, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const bridgeSource = fs.readFileSync(path.join(root, 'bridge', 'ai-agent-bridge.php'), 'utf8');
let phpBinary = null;
try { phpBinary = execSync('php -r "echo PHP_BINARY;"', { encoding: 'utf8' }).trim(); } catch { /* PHP is optional for local tests. */ }

test('order bridge extracts customer contacts from Laravel shipping snapshots and address rows', () => {
  assert.match(bridgeSource, /shipping_address_data/);
  assert.match(bridgeSource, /Schema::hasTable\('shipping_addresses'\)/);
  assert.match(bridgeSource, /DB::table\('shipping_addresses'\)/);
  assert.match(bridgeSource, /product_details/);
});

function sign(action, body, { timestamp, nonce, secret = 'test-secret-1234567890', keyId = 'windows-1' }) {
  const ts = timestamp || String(Math.floor(Date.now() / 1000));
  const n = nonce || crypto.randomBytes(16).toString('hex');
  const bodyHash = crypto.createHash('sha256').update(body).digest('hex');
  const canonical = ['ALAMIA1', 'POST', action, 'v1', ts, n, bodyHash].join('\n');
  const signature = crypto.createHmac('sha256', secret).update(canonical).digest('hex');
  return { ts, n, bodyHash, signature, keyId };
}

async function request(port, action, payload = {}, options = {}) {
  const body = JSON.stringify(payload);
  const signed = sign(action, body, options);
  const res = await fetch(`http://127.0.0.1:${port}/ai-agent-bridge.php?action=${action}&v=v1`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Alamia-Key-Id': signed.keyId,
      'X-Alamia-Timestamp': signed.ts,
      'X-Alamia-Nonce': signed.n,
      'X-Alamia-Signature': signed.signature,
      'X-Alamia-Content-SHA256': signed.bodyHash,
      'X-Alamia-Idempotency-Key': options.idempotencyKey || ''
    },
    body
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, headers: res.headers, text };
}

test('PHP bridge enforces HMAC, replay protection and idempotency', { skip: !phpBinary }, async (t) => {
  const port = 8127;
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-bridge-cache-'));
  const phpArgs = ['-S', `127.0.0.1:${port}`, '-t', path.join(root, 'bridge')];
  const options = {
    env: {
      ...process.env,
      ALAMIA_BRIDGE_TEST: '1',
      ALAMIA_BRIDGE_SECRET: 'test-secret-1234567890',
      ALAMIA_BRIDGE_KEY_ID: 'windows-1',
      ALAMIA_BRIDGE_ALLOW_HTTP: '1',
      ALAMIA_BRIDGE_CACHE_DIR: cacheDir
    },
    stdio: 'ignore'
  };
  const child = spawn(phpBinary, phpArgs, options);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        child.once('exit', resolve);
        child.once('error', resolve);
        child.kill();
      });
    }
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });
  await new Promise((resolve) => setTimeout(resolve, 700));

  const health = await request(port, 'health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.data.mode, 'test');

  const lowStock = await request(port, 'products.low_stock', { threshold: 5 });
  assert.equal(lowStock.status, 200);
  assert.equal(lowStock.json.data.items[0].stock, 2);

  const orders = await request(port, 'orders.list', { days: 1 });
  assert.equal(orders.status, 200);
  assert.equal(orders.json.data.orders[0].id, 10);
  assert.equal(orders.json.data.orders[0].customer.name, 'عميل اختبار');
  assert.equal(orders.json.data.orders[0].customer.phone, '0501234567');
  const orderDetails = await request(port, 'orders.get', { order_id: 10 });
  assert.equal(orderDetails.status, 200);
  assert.equal(orderDetails.json.data.order.customer.name, 'عميل اختبار');
  assert.equal(orderDetails.json.data.order.customer.phone, '0501234567');
  assert.equal(orderDetails.json.data.order.items[0].name, 'منتج اختبار');

  const sales = await request(port, 'sales.summary', { days: 7 });
  assert.equal(sales.status, 200);
  assert.equal(sales.json.data.totals.orders, 1);

  const insights = await request(port, 'crm.customers.insights', { limit: 10 });
  assert.equal(insights.status, 200);
  assert.equal(insights.json.data.source, 'fixture:test-mode');
  assert.equal(insights.json.data.customers.length, 2);
  assert.deepEqual(insights.json.data.customers[0].product_ids, [101, 102]);

  const targets = await request(port, 'crm.customers.notification_targets', { customer_ids: [1, 2] });
  assert.equal(targets.status, 200);
  assert.equal(targets.json.data.source, 'fixture:test-mode');
  assert.equal(targets.json.data.eligible_customer_count, 1);
  assert.equal(targets.json.data.token_count, 2);

  const audience = await request(port, 'crm.audience.query', { mode: 'all', filters: { spend_min: 100 } });
  assert.equal(audience.status, 200);
  assert.equal(audience.json.data.source, 'fixture:test-mode');
  assert.equal(audience.json.data.recipients.length, 2);
  assert.equal(audience.json.data.summary.guests, 1);
  assert.equal(audience.json.data.recipients[0].channels.whatsapp, true);
  assert.equal(audience.json.data.pagination.total, 2);
  assert.equal(audience.json.data.pagination.page, 1);
  assert.equal(audience.json.data.recipients[0].provenance.data_status, 'verified');
  assert.equal(audience.json.data.recipients[0].provenance.source_reference, 'users/1');
  assert.equal(audience.json.data.recipients[1].provenance.source_reference, 'orders.guest_shipping_address');
  assert.deepEqual(audience.json.data.summary.dataStatus, { verified: 2 });

  const audiencePage = await request(port, 'crm.audience.query', { mode: 'all', page: 2, page_size: 1 });
  assert.equal(audiencePage.status, 200);
  assert.equal(audiencePage.json.data.recipients.length, 1);
  assert.equal(audiencePage.json.data.recipients[0].customer_key, 'guest:+967777000111');
  assert.equal(audiencePage.json.data.pagination.total, 2);
  assert.equal(audiencePage.json.data.pagination.pages, 2);

  const audienceRules = await request(port, 'crm.audience.query', {
    mode: 'all',
    filters: { rules: { operator: 'AND', conditions: [{ field: 'total_spent', operator: 'gte', value: 100 }] } }
  });
  assert.equal(audienceRules.status, 200);
  assert.equal(audienceRules.json.data.recipients.length, 1);
  assert.equal(audienceRules.json.data.recipients[0].customer_key, 'user:1');
  assert.equal(audienceRules.json.data.summary.total_matching, 1);
  assert.equal(audienceRules.json.data.recipients[0].provenance.data_status, 'verified');

  const orderStatus = await request(port, 'orders.status', { order_id: 10, phone: '0501234567' });
  assert.equal(orderStatus.status, 200);
  assert.equal(orderStatus.json.data.identity_verified, true);

  const productUpdate = await request(port, 'products.update', { id: 1, fields: { unit_price: 25, current_stock: 7 } });
  assert.equal(productUpdate.status, 200);
  assert.equal(productUpdate.json.data.updated, true);

  const productArchive = await request(port, 'products.archive', { id: 1 });
  assert.equal(productArchive.status, 200);
  assert.equal(productArchive.json.data.archived, true);

  const orderUpdate = await request(port, 'orders.update_status', { order_id: 10, status: 'completed' });
  assert.equal(orderUpdate.status, 200);
  assert.equal(orderUpdate.json.data.status, 'completed');

  const bad = await request(port, 'health', {}, { secret: 'wrong-secret-000000000' });
  assert.equal(bad.status, 401);
  assert.equal(bad.json.error.code, 'UNAUTHORIZED');

  const nonce = crypto.randomBytes(16).toString('hex');
  const first = await request(port, 'products.search', { query: 'هاتف' }, { nonce });
  assert.equal(first.status, 200);
  const replay = await request(port, 'products.search', { query: 'هاتف' }, { nonce });
  assert.equal(replay.status, 409);
  assert.equal(replay.json.error.code, 'REPLAY_DETECTED');

  const expired = await request(port, 'health', {}, { timestamp: String(Math.floor(Date.now() / 1000) - 1000) });
  assert.equal(expired.status, 401);
  assert.equal(expired.json.error.code, 'TIMESTAMP_EXPIRED');

  const idem = `idem_test_${Date.now()}`;
  const one = await request(port, 'health', {}, { idempotencyKey: idem });
  assert.equal(one.status, 200);
  const two = await request(port, 'health', {}, { idempotencyKey: idem });
  assert.equal(two.status, 200);
  assert.equal(two.headers.get('x-alamia-idempotent-replay'), '1');
});
