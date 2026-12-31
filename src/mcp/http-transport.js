'use strict';

const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');

/**
 * Phase 3 Task 1: Streamable HTTP transport for the standalone MCP server.
 *
 * Hard rule from the Phase 3 prompt: the MCP server binds to localhost only
 * and is never exposed publicly without an owner-approved exposure plan.
 * Any non-loopback host is therefore refused here, not just defaulted away.
 * Stateful sessions: one transport + one server bundle serve all sessions,
 * so the per-tool rate limiter and audit path stay shared.
 */
async function createMcpHttpServer({ createBundle, host = '127.0.0.1', port = 0, logs } = {}) {
  if (typeof createBundle !== 'function') {
    throw new Error('createMcpHttpServer يتطلب createBundle()');
  }
  const bindHost = String(host || '127.0.0.1').trim();
  if (!['127.0.0.1', 'localhost', '::1'].includes(bindHost)) {
    throw new Error(`MCP HTTP مقيّد بالمحلي فقط (127.0.0.1) — رُفض العنوان: ${bindHost}`);
  }
  const bundle = await createBundle();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID()
  });
  await bundle.server.connect(transport);

  const httpServer = http.createServer((req, res) => {
    if (new URL(req.url || '/', 'http://127.0.0.1').pathname !== '/mcp') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND', message: 'مسار MCP هو /mcp فقط' }));
      return;
    }
    transport.handleRequest(req, res).catch((error) => {
      logs?.warn?.('mcp-http', 'فشل طلب MCP HTTP', { error: String(error?.message || error) });
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
      }
      res.end(JSON.stringify({ ok: false, code: 'MCP_HTTP_ERROR', message: 'فشل طلب MCP' }));
    });
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, bindHost, resolve);
  });
  const address = httpServer.address();
  logs?.info?.('mcp-http', 'MCP HTTP server ready (localhost only)', {
    host: bindHost,
    port: address?.port,
    tools: bundle.toolNames
  });

  return {
    httpServer,
    bundle,
    transport,
    host: bindHost,
    port: address?.port,
    url: `http://${bindHost}:${address?.port}/mcp`,
    async close() {
      try { await bundle.close(); } catch { /* already closed */ }
      await new Promise((resolve) => httpServer.close(resolve));
    }
  };
}

module.exports = { createMcpHttpServer };
