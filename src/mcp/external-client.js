'use strict';

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

/**
 * Phase 3 Task 3 — MCP client for EXTERNAL servers (discovery only by default).
 *
 * Hard rules from the Phase 3 prompt:
 *  - NO external server is added by default. This module only connects to
 *    servers the owner explicitly configured (env/config), and ships with an
 *    empty candidate registry.
 *  - Any external server can be disabled instantly (enabled:false) without
 *    affecting store operations: connections are isolated, failures are
 *    contained, and nothing here writes to store data.
 *  - Secrets come from env vars only and are never logged.
 *
 * Candidate servers are listed for owner approval in docs/mcp/ — none are
 * enabled here.
 */

const EXTERNAL_CANDIDATES = Object.freeze([
  Object.freeze({ id: 'filesystem', name: 'Filesystem (قراءة ملفات محلية)', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'], requiresOwnerApproval: true, note: 'مرشح فقط — لا يُفعَّل دون اعتماد المالك وضبط مسارات مقيدة' }),
  Object.freeze({ id: 'fetch', name: 'Fetch (جلب صفحات)', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-fetch'], requiresOwnerApproval: true, note: 'مرشح فقط — لا يُفعَّل دون اعتماد المالك' }),
  Object.freeze({ id: 'sqlite-readonly', name: 'SQLite (قراءة فقط)', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-sqlite'], requiresOwnerApproval: true, note: 'مرشح مرفوض افتراضيًا: ممنوع وصول الذكاء الاصطناعي المباشر لقاعدة البيانات في هذا المشروع' })
]);

function normalizeExternalServer(input = {}) {
  return {
    id: String(input.id || ''),
    name: String(input.name || input.id || ''),
    enabled: input.enabled === true,
    transport: input.transport === 'http' ? 'http' : 'stdio',
    command: input.command || null,
    args: Array.isArray(input.args) ? input.args.map(String) : [],
    url: input.url || null,
    env: input.env && typeof input.env === 'object' ? { ...input.env } : {}
  };
}

function createExternalMcpClient({ servers = [], logs } = {}) {
  const registry = new Map();
  for (const server of servers) {
    const normalized = normalizeExternalServer(server);
    if (normalized.id) registry.set(normalized.id, normalized);
  }
  const connections = new Map();

  async function connect(id) {
    const server = registry.get(String(id));
    if (!server) throw new Error(`خادم MCP خارجي غير معروف: ${id}`);
    if (!server.enabled) throw new Error(`خادم MCP الخارجي معطّل: ${id}`);
    if (connections.has(server.id)) return connections.get(server.id);

    const client = new Client({ name: 'alalamia-external', version: '0.1.0' }, { capabilities: {} });
    let transport;
    if (server.transport === 'http') {
      if (!server.url) throw new Error(`رابط الخادم الخارجي مطلوب: ${id}`);
      const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
      transport = new StreamableHTTPClientTransport(new URL(server.url));
    } else {
      if (!server.command) throw new Error(`أمر تشغيل الخادم الخارجي مطلوب: ${id}`);
      transport = new StdioClientTransport({
        command: server.command,
        args: server.args,
        env: { ...process.env, ...server.env },
        stderr: 'pipe'
      });
    }
    await client.connect(transport);
    const record = { id: server.id, client, server };
    connections.set(server.id, record);
    logs?.info?.('mcp-external', 'اتصال بخادم MCP خارجي', { server: server.id });
    return record;
  }

  async function discover(id) {
    const record = await connect(id);
    const [{ tools }, prompts, resources] = await Promise.all([
      record.client.listTools(),
      record.client.listPrompts().catch(() => ({ prompts: [] })),
      record.client.listResources().catch(() => ({ resources: [] }))
    ]);
    return { server: id, tools: tools.map((t) => t.name), prompts: prompts.prompts.map((p) => p.name), resources: resources.resources.map((r) => r.uri) };
  }

  async function disable(id) {
    const record = connections.get(String(id));
    connections.delete(String(id));
    if (record) await record.client.close().catch(() => {});
    const server = registry.get(String(id));
    if (server) server.enabled = false;
    logs?.info?.('mcp-external', 'تعطيل خادم MCP خارجي', { server: String(id) });
  }

  return {
    candidates: () => EXTERNAL_CANDIDATES.map((c) => ({ ...c })),
    configured: () => [...registry.values()].map((s) => ({ ...s, env: undefined })),
    isEnabled: (id) => registry.get(String(id))?.enabled === true,
    connect,
    discover,
    disable,
    async closeAll() {
      for (const id of [...connections.keys()]) await disable(id);
    }
  };
}

module.exports = { createExternalMcpClient, EXTERNAL_CANDIDATES, normalizeExternalServer };
