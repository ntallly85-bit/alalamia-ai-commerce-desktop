'use strict';

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { buildToolRegistry } = require('./tool-map');

const SERVER_INFO = Object.freeze({ name: 'alalamia-ops', version: '0.1.0' });
const DEFAULT_TIMEOUT_MS = 15000;

function errorResult(code, message, extra = {}) {
  return {
    content: [{ type: 'text', text: JSON.stringify({ ok: false, code, message, ...extra }) }],
    isError: true
  };
}

function withTimeout(promise, ms, onTimeout) {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Accepts either a capability dispatch outcome or a command-center record and
 * reduces both to one tool result shape. The command-center record is the backend
 * path, so MCP calls keep the existing approval and audit behaviour.
 */
function normalizeExecution(value) {
  if (!value) return { status: 'failed', error: 'لا توجد نتيجة من المنفذ' };
  if (value.status === 'succeeded' || value.status === 'failed') return value;
  if (value.state === 'completed_verified' || value.status === 'completed') {
    return {
      status: 'succeeded',
      result: value.result?.data ?? value.result ?? null,
      summary: value.result?.summary || value.result?.message || null,
      commandId: value.id ?? null
    };
  }
  if (value.state === 'awaiting_approval' || value.status === 'awaiting_approval') {
    return {
      status: 'approval_required',
      commandId: value.id ?? null,
      message: value.result?.message || 'تحتاج هذه العملية موافقة إدارية'
    };
  }
  return {
    status: 'failed',
    error: value.result?.message || value.result?.error || 'فشل تنفيذ الأداة',
    commandId: value.id ?? null
  };
}

/**
 * Creates the MCP server that exposes a curated, read-only slice of the existing
 * capability registry. The backend injects `execute` so every call goes through
 * commandCenter.submitCapability (audit + approvals); the standalone STDIO server
 * falls back to capabilities.dispatch for read-only use.
 */
function createMcpServer({ capabilities, logs, config = {}, exposed, timeoutMs, execute } = {}) {
  const registry = buildToolRegistry({ capabilities, exposed });
  const toolTimeout = Number(timeoutMs ?? config?.mcp?.timeoutMs ?? process.env.ALALAMIA_MCP_TOOL_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  const run = typeof execute === 'function'
    ? execute
    : ({ capability, params, employeeId }) => capabilities.dispatch({ capability, params, employeeId });

  const server = new Server(SERVER_INFO, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...registry.values()].map((entry) => entry.definition)
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request?.params?.name;
    const args = request?.params?.arguments;
    const entry = registry.get(name);
    if (!entry) {
      logs?.warn?.('mcp', 'رفض استدعاء أداة غير مسجلة', { tool: String(name || '') });
      return errorResult('UNKNOWN_TOOL', `الأداة غير مسجلة: ${String(name || '')}`);
    }
    // The registry already refuses approval-gated capabilities; re-check so a future
    // registry change can never turn an approval into an implicit execution.
    if (entry.capability.approval === true) {
      return errorResult('APPROVAL_REQUIRED', 'هذه العملية تتطلب موافقة إدارية ولا تُنفذ عبر MCP', { capability: entry.capability.id });
    }

    try {
      const employeeId = Number(request?.params?._meta?.employeeId) || null;
      const outcome = normalizeExecution(await withTimeout(
        run({ capability: entry.capability.id, params: args ?? {}, employeeId }),
        toolTimeout,
        () => Object.assign(new Error('انتهت مهلة تنفيذ أداة MCP'), { code: 'MCP_TOOL_TIMEOUT' })
      ));
      if (outcome.status === 'approval_required') {
        return errorResult('APPROVAL_REQUIRED', outcome.message, {
          capability: entry.capability.id,
          commandId: outcome.commandId ?? null
        });
      }
      if (outcome.status !== 'succeeded') {
        return errorResult('MCP_TOOL_FAILED', outcome.error || 'فشل تنفيذ الأداة', {
          capability: entry.capability.id,
          status: outcome.status || 'failed',
          commandId: outcome.commandId ?? null
        });
      }
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            capability: entry.capability.id,
            status: outcome.status,
            result: outcome.result ?? null,
            summary: outcome.summary ?? null,
            commandId: outcome.commandId ?? null
          })
        }]
      };
    } catch (error) {
      const code = error?.code || 'MCP_TOOL_FAILED';
      const message = String(error?.message || error).slice(0, 1000);
      logs?.warn?.('mcp', 'فشل استدعاء أداة MCP', { tool: name, capability: entry.capability.id, code });
      return errorResult(code, message, { capability: entry.capability.id });
    }
  });

  return {
    server,
    registry,
    toolNames: [...registry.keys()],
    definitions: [...registry.values()].map((entry) => entry.definition),
    async close() { await server.close(); }
  };
}

module.exports = { createMcpServer, normalizeExecution, SERVER_INFO, DEFAULT_TIMEOUT_MS };
