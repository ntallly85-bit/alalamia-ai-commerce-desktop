'use strict';

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { createMcpServer } = require('./server');

const CLIENT_INFO = Object.freeze({ name: 'alalamia-backend', version: '0.1.0' });

/**
 * Wires an MCP client to an in-process MCP server over a linked transport pair.
 * No port is opened and no second copy of the services is created: both sides use
 * the capability registry passed in by the backend.
 */
async function createInMemoryMcpClient({ capabilities, logs, config, timeoutMs, exposed, clientInfo, execute, rateLimit, gateway, clients, clientTokens } = {}) {
  const bundle = createMcpServer({ capabilities, logs, config, timeoutMs, exposed, execute, rateLimit, gateway, clients, clientTokens });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(clientInfo || CLIENT_INFO, { capabilities: {} });

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try { await client.close(); } catch { /* transport may already be closed */ }
    try { await bundle.close(); } catch { /* server may already be closed */ }
  }

  try {
    await bundle.server.connect(serverTransport);
    await client.connect(clientTransport);
  } catch (error) {
    await close();
    throw error;
  }

  return {
    client,
    server: bundle.server,
    tools: bundle.definitions,
    toolNames: bundle.toolNames,
    toolMetadata: [...bundle.registry.values()].map((entry) => ({
      name: entry.definition.name,
      capability: entry.capability.id,
      scope: entry.capability.scope,
      risk: entry.capability.risk,
      approval: entry.capability.approval === true
    })),
    async listTools() { return client.listTools(); },
    async callTool(name, args, meta) { return client.callTool({ name, arguments: args ?? {}, ...(meta ? { _meta: meta } : {}) }); },
    async listResources() { return client.listResources(); },
    async readResource(uri) { return client.readResource({ uri }); },
    async listPrompts() { return client.listPrompts(); },
    async getPrompt(name, args) { return client.getPrompt({ name, arguments: args ?? {} }); },
    close,
    isClosed: () => closed
  };
}

module.exports = { createInMemoryMcpClient, CLIENT_INFO };
