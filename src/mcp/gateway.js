'use strict';

const crypto = require('node:crypto');

/**
 * Phase 3 Task 2 — MCP Gateway.
 *
 * One gateway policy object sits in front of every MCP call (in-process,
 * STDIO, and localhost HTTP alike). It is intentionally small and pure:
 *
 *  - Per-client identity: every client carries an id + scopes
 *    (`read` / `draft`). A client without the `draft` scope can never reach a
 *    draft-tier tool, even if the tool is listed.
 *  - READ/WRITE separation: read-only tools need `read`; draft-tier tools
 *    need `draft` AND an independent human approval (enforced by the server
 *    approval path — the gateway never approves anything itself).
 *  - Full audit: every decision (allow or deny) is recorded through the
 *    injected `audit` sink with who / what / result. The backend wires this
 *    to the existing logs/commandCenter records; nothing is logged silently.
 *  - No secrets here: client tokens, when used, arrive as env/config values
 *    and are compared in constant time. Tokens are never logged.
 *
 * Default client (back-compat): the in-process backend client is trusted
 * with `read` only unless explicitly granted `draft` in config.
 */

const SCOPES = Object.freeze(['read', 'draft']);

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function normalizeClient(input = {}) {
  const scopes = Array.isArray(input.scopes) ? input.scopes.filter((s) => SCOPES.includes(s)) : [];
  return {
    id: String(input.id || 'anonymous'),
    scopes: [...new Set(scopes)],
    // Draft tier stays OFF unless a human explicitly grants it per client.
    draftEnabled: input.draftEnabled === true && scopes.includes('draft')
  };
}

function createMcpGateway({ clients = [], tokens = {}, audit, logs } = {}) {
  const byId = new Map();
  for (const client of clients) byId.set(String(client.id), normalizeClient(client));
  if (!byId.has('alalamia-backend')) {
    byId.set('alalamia-backend', normalizeClient({ id: 'alalamia-backend', scopes: ['read'] }));
  }
  const tokenHashes = new Map(
    Object.entries(tokens || {}).map(([clientId, token]) => [String(clientId), hashToken(token)])
  );

  function record(entry) {
    try { audit?.(entry); } catch { /* audit failure must not break the call */ }
    try { logs?.info?.('mcp-gateway', entry.result === 'allowed' ? 'سمح MCP' : 'منع MCP', entry); } catch { /* ignore */ }
  }

  function authenticate({ clientId, token } = {}) {
    const id = String(clientId || 'alalamia-backend');
    const client = byId.get(id) || normalizeClient({ id, scopes: [] });
    const expectedHash = tokenHashes.get(id);
    if (expectedHash) {
      if (!safeEqual(hashToken(token), expectedHash)) {
        record({ at: new Date().toISOString(), clientId: id, action: 'authenticate', result: 'denied', reason: 'BAD_TOKEN' });
        return { ok: false, code: 'UNAUTHORIZED', client };
      }
    }
    return { ok: true, client };
  }

  /**
   * Decide whether `client` may call a tool. `tier` is 'read' or 'draft'.
   * Returns { allowed, code, reason } — never throws.
   */
  function authorize({ client, tool, tier } = {}) {
    const entry = {
      at: new Date().toISOString(),
      clientId: client?.id || 'anonymous',
      tool: String(tool || ''),
      tier: tier === 'draft' ? 'draft' : 'read',
      result: 'denied'
    };
    if (!client || !Array.isArray(client.scopes) || client.scopes.length === 0) {
      entry.reason = 'NO_CLIENT_SCOPE';
      record(entry);
      return { allowed: false, code: 'FORBIDDEN', reason: entry.reason };
    }
    if (entry.tier === 'draft') {
      if (!client.scopes.includes('draft') || client.draftEnabled !== true) {
        entry.reason = 'DRAFT_SCOPE_REQUIRED';
        record(entry);
        return { allowed: false, code: 'FORBIDDEN', reason: entry.reason };
      }
    } else if (!client.scopes.includes('read')) {
      entry.reason = 'READ_SCOPE_REQUIRED';
      record(entry);
      return { allowed: false, code: 'FORBIDDEN', reason: entry.reason };
    }
    entry.result = 'allowed';
    record(entry);
    return { allowed: true, code: 'OK' };
  }

  return {
    authenticate,
    authorize,
    clients: () => [...byId.values()].map((c) => ({ ...c, scopes: [...c.scopes] })),
    hasClient: (id) => byId.has(String(id))
  };
}

module.exports = { createMcpGateway, normalizeClient, hashToken, SCOPES };
