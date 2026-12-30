'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Database } = require('../src/backend/db');
const { createChannelsService } = require('../src/backend/services/channels');
const { createCapabilitiesService } = require('../src/backend/services/capabilities');
const { createInMemoryMcpClient } = require('../src/mcp/client');

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-meta-mcp-'));
  const db = await new Database(dir, { forceSqlJs: true }).init();
  const fetchCalls = [];
  let graphResponse = { status: 200, data: {} };
  const logs = { info() {}, warn() {}, error() {} };
  const events = { emit() {} };
  const channels = createChannelsService({
    db,
    key: Buffer.alloc(32, 9),
    logs,
    events,
    fetchImpl: async (url, options) => {
      fetchCalls.push({ url: new URL(url), options });
      return {
        ok: graphResponse.status >= 200 && graphResponse.status < 300,
        status: graphResponse.status,
        json: async () => graphResponse.data
      };
    }
  });
  const channel = channels.createChannel({
    name: 'Meta test',
    type: 'whatsapp_cloud',
    status: 'active',
    config: {
      phoneNumberId: '123456789',
      businessAccountId: '987654321',
      accessToken: 'test-secret-token',
      verifyToken: 'test-verify-token'
    }
  });
  const capabilities = createCapabilitiesService({
    db,
    key: Buffer.alloc(32, 9),
    logs,
    events,
    channels
  });
  const mcp = await createInMemoryMcpClient({ capabilities, logs });
  t.after(async () => {
    await mcp.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    db,
    channel,
    fetchCalls,
    setGraphData: (data) => { graphResponse = { ...graphResponse, data }; },
    setGraphStatus: (status) => { graphResponse = { ...graphResponse, status }; },
    mcp
  };
}

function parse(result) {
  return JSON.parse(result.content[0].text);
}

test('MCP reads Meta phone status and template metadata without exposing secrets or sending', async (t) => {
  const { channel, fetchCalls, setGraphData, mcp } = await setup(t);

  setGraphData({
    data: [{
      id: 'template-1',
      name: 'order_update',
      status: 'APPROVED',
      category: 'UTILITY',
      language: 'ar',
      components: [{ text: 'not returned by this tool' }]
    }],
    paging: { cursors: { after: 'cursor-next' }, next: 'https://graph.facebook.com/next' }
  });
  const templatesResult = await mcp.callTool('meta_whatsapp_templates_list', { channelId: channel.id, limit: 10, after: 'cursor-prev' });
  assert.notEqual(templatesResult.isError, true);
  const templates = parse(templatesResult);
  assert.equal(templates.ok, true);
  assert.deepEqual(templates.result.items, [{
    id: 'template-1',
    name: 'order_update',
    status: 'APPROVED',
    category: 'UTILITY',
    language: 'ar'
  }]);
  assert.deepEqual(templates.result.paging, { after: 'cursor-next', hasMore: true });
  assert.equal(fetchCalls[0].url.pathname, '/v20.0/987654321/message_templates');
  assert.equal(fetchCalls[0].url.searchParams.get('after'), 'cursor-prev');
  assert.equal(fetchCalls[0].url.searchParams.get('limit'), '10');
  assert.equal(fetchCalls[0].options.headers.Authorization, 'Bearer test-secret-token');
  assert.equal(fetchCalls[0].options.method || 'GET', 'GET');
  assert.equal(JSON.stringify(templates).includes('test-secret-token'), false);

  setGraphData({
    id: '123456789',
    verified_name: 'Alalamia',
    display_phone_number: '+966500000000',
    quality_rating: 'GREEN',
    platform_type: 'CLOUD_API',
    code_verification_status: 'VERIFIED'
  });
  const statusResult = await mcp.callTool('meta_whatsapp_phone_status', { channelId: channel.id });
  assert.notEqual(statusResult.isError, true);
  const status = parse(statusResult);
  assert.equal(status.result.connected, true);
  assert.equal(status.result.verifiedName, 'Alalamia');
  assert.equal(status.result.qualityRating, 'GREEN');
  assert.equal(JSON.stringify(status).includes('test-secret-token'), false);
  assert.equal(fetchCalls[1].url.pathname, '/v20.0/123456789');
  assert.equal(fetchCalls.every((call) => (call.options.method || 'GET') === 'GET'), true);

  const { tools } = await mcp.listTools();
  assert.equal(tools.some((tool) => /whatsapp.*send|send.*whatsapp/i.test(tool.name)), false);
});

test('MCP local WhatsApp event summary is aggregated and omits phone numbers and payloads', async (t) => {
  const { db, mcp } = await setup(t);
  const recent = new Date().toISOString();
  const old = new Date(Date.now() - 31 * 86400000).toISOString();
  db.run(
    `INSERT INTO whatsapp_message_events (phone, event_type, payload_json, created_at)
     VALUES (?,?,?,?), (?,?,?,?)`,
    ['+966500000001', 'delivered', '{"private":"payload"}', recent, '+966500000002', 'read', '{"private":"payload"}', old]
  );
  const result = await mcp.callTool('meta_whatsapp_local_event_summary', { days: 7 });
  assert.notEqual(result.isError, true);
  const summary = parse(result).result;
  assert.equal(summary.total, 1);
  assert.deepEqual(summary.events, [{ eventType: 'delivered', count: 1 }]);
  assert.equal(summary.deliveryConfirmed, false);
  assert.equal(JSON.stringify(summary).includes('+966500000001'), false);
  assert.equal(JSON.stringify(summary).includes('private'), false);
});

test('MCP refuses Meta template reads when the channel has no WABA ID', async (t) => {
  const { db, fetchCalls, mcp } = await setup(t);
  const row = db.get("SELECT config FROM channels WHERE name = 'Meta test'");
  const config = JSON.parse(row.config);
  config.businessAccountId = '';
  db.run("UPDATE channels SET config = ? WHERE name = 'Meta test'", [JSON.stringify(config)]);

  const result = await mcp.callTool('meta_whatsapp_templates_list', { channelId: 1 });
  assert.equal(result.isError, true);
  assert.equal(fetchCalls.length, 0);
});

test('MCP reports Meta API errors without returning provider text or credentials', async (t) => {
  const { channel, setGraphData, setGraphStatus, mcp } = await setup(t);
  setGraphData({ error: { message: 'Rejected test-secret-token', code: 190 } });
  setGraphStatus(401);

  const result = await mcp.callTool('meta_whatsapp_phone_status', { channelId: channel.id });
  assert.equal(result.isError, true);
  assert.equal(JSON.stringify(parse(result)).includes('test-secret-token'), false);
  assert.match(parse(result).message, /HTTP 401/);
});
