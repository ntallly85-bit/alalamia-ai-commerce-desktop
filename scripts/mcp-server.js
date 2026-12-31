#!/usr/bin/env node
'use strict';

// Standalone MCP server over STDIO, for inspection (MCP Inspector) and external
// clients. It reuses the real BridgeClient, store service and capability registry.
// The permanent backend integration is in-process; see src/mcp/client.js.
//
// Required environment:
//   ALALAMIA_BRIDGE_URL      e.g. https://alalamia.shop/ai-agent-bridge.php
//   ALALAMIA_BRIDGE_KEY_ID   e.g. windows-1
//   ALALAMIA_BRIDGE_SECRET   the bridge secret
// Optional:
//   ALALAMIA_BRIDGE_API_VERSION, ALALAMIA_BRIDGE_TIMEOUT_MS, ALALAMIA_BRIDGE_RETRY_ATTEMPTS
//   ALALAMIA_MCP_RATE_MAX_CALLS, ALALAMIA_MCP_RATE_WINDOW_MS
//
// Transport (Phase 3 Task 1): STDIO is the default. `--http` serves the same
// read-only server over Streamable HTTP bound to 127.0.0.1 ONLY
// (ALALAMIA_MCP_HTTP_PORT, default 4712). Never expose it publicly.

const { BridgeClient } = require('../src/store-integration/bridge-client');
const { createStoreService } = require('../src/backend/services/store');
const { createCapabilitiesService } = require('../src/backend/services/capabilities');
const { createMcpServer } = require('../src/mcp/server');
const { createMcpHttpServer } = require('../src/mcp/http-transport');
const { STANDALONE_EXPOSED_CAPABILITIES } = require('../src/mcp/tool-map');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');

// stdout is the MCP channel; every log line must go to stderr.
function write(level, message, meta = {}) {
  try {
    process.stderr.write(`${JSON.stringify({ level, message, ...meta, at: new Date().toISOString() })}\n`);
  } catch { /* never break the protocol on a logging failure */ }
}

const logger = {
  info: (scope, message, meta) => write('info', message, { scope, ...meta }),
  warn: (scope, message, meta) => write('warn', message, { scope, ...meta }),
  error: (scope, message, meta) => write('error', message, { scope, ...meta }),
  withContext: (context, fn) => fn()
};

function fail(message) {
  write('error', message, { scope: 'mcp-stdio' });
  process.exit(1);
}

function readConnection() {
  const baseUrl = String(process.env.ALALAMIA_BRIDGE_URL || '').trim();
  const keyId = String(process.env.ALALAMIA_BRIDGE_KEY_ID || '').trim();
  const secret = String(process.env.ALALAMIA_BRIDGE_SECRET || '').trim();
  if (!baseUrl || !keyId || !secret) {
    fail('MCP STDIO يتطلب ALALAMIA_BRIDGE_URL وALALAMIA_BRIDGE_KEY_ID وALALAMIA_BRIDGE_SECRET');
  }
  let parsed;
  try { parsed = new URL(baseUrl); } catch { fail('ALALAMIA_BRIDGE_URL ليس رابطًا صالحًا'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) fail('ALALAMIA_BRIDGE_URL يجب أن يكون http أو https');
  return {
    baseUrl,
    apiVersion: process.env.ALALAMIA_BRIDGE_API_VERSION || 'v1',
    keyId,
    secret,
    timeoutMs: Math.max(1000, Number(process.env.ALALAMIA_BRIDGE_TIMEOUT_MS) || 15000),
    retry: { attempts: Math.max(1, Math.min(5, Number(process.env.ALALAMIA_BRIDGE_RETRY_ATTEMPTS) || 1)), baseDelayMs: 500 }
  };
}

async function main() {
  const connection = readConnection();

  const bridge = new BridgeClient({
    getConfig: () => connection,
    logs: logger,
    connectTimeoutMs: Math.min(connection.timeoutMs, 8000),
    timeoutMs: connection.timeoutMs,
    onStatus: () => {}
  });
  const admin = {
    getConnectionSettings: () => ({
      baseUrl: connection.baseUrl,
      apiVersion: connection.apiVersion,
      keyId: connection.keyId,
      timeoutMs: connection.timeoutMs,
      retry: connection.retry
    }),
    getStoreSecret: () => connection.secret
  };
  // Search is read-only and never touches the local database; a no-op handle keeps
  // this inspection process from opening the live data file while the backend runs.
  const db = { get: () => null, all: () => [], run: () => {}, lastId: () => 0 };
  const store = createStoreService({ bridge, admin, db, logs: logger, config: {} });
  const capabilities = createCapabilitiesService({
    db,
    key: Buffer.alloc(32),
    logs: logger,
    events: { emit: () => {} },
    store,
    messaging: {},
    channels: {}
  });

  const makeBundle = () => createMcpServer({ capabilities, logs: logger, exposed: STANDALONE_EXPOSED_CAPABILITIES });

  let bundle;
  let httpBundle = null;
  if (process.argv.includes('--http')) {
    httpBundle = await createMcpHttpServer({
      createBundle: makeBundle,
      host: '127.0.0.1',
      port: Math.max(0, Math.floor(Number(process.env.ALALAMIA_MCP_HTTP_PORT) || 4712)),
      logs: logger
    });
    bundle = httpBundle.bundle;
  } else {
    bundle = makeBundle();
    await bundle.server.connect(new StdioServerTransport());
    write('info', 'MCP STDIO server ready', { scope: 'mcp-stdio', tools: bundle.toolNames });
  }

  const shutdown = async (signal) => {
    write('info', 'إيقاف MCP STDIO', { scope: 'mcp-stdio', signal });
    try { if (httpBundle) await httpBundle.close(); else await bundle.close(); } catch { /* already closed */ }
    process.exit(0);
  };
  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
}

main().catch((error) => {
  write('error', String(error?.message || error), { scope: 'mcp-stdio' });
  process.exit(1);
});
