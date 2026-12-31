# MCP Deployment (Phase 3)

## Modes

1. **In-process (default, backend)** — `src/mcp/client.js` wires the MCP
   server inside the desktop backend. No port is opened. This is the
   permanent integration; every call goes through
   `commandCenter.submitCapability`.
2. **Standalone STDIO** — `node scripts/mcp-server.js` for MCP Inspector /
   external clients. Requires env: `ALALAMIA_BRIDGE_URL`,
   `ALALAMIA_BRIDGE_KEY_ID`, `ALALAMIA_BRIDGE_SECRET`. Exposes the store
   subset only (see catalog).
3. **Standalone HTTP (localhost)** — `node scripts/mcp-server.js --http`
   binds **127.0.0.1 only** (`ALALAMIA_MCP_HTTP_PORT`, default 4712),
   endpoint `/mcp`, Streamable HTTP transport. Never bind publicly.

## Environment variables

| Variable | Purpose | Default |
|---|---|---|
| `ALALAMIA_BRIDGE_URL` / `_KEY_ID` / `_SECRET` | Standalone bridge connection | required (standalone) |
| `ALALAMIA_MCP_HTTP_PORT` | Localhost HTTP port | 4712 |
| `ALALAMIA_MCP_RATE_MAX_CALLS` | Per-tool calls per window | 60 |
| `ALALAMIA_MCP_RATE_WINDOW_MS` | Rate-limit window | 60000 |
| `ALALAMIA_MCP_TOOL_TIMEOUT_MS` | Tool execution timeout | 15000 |

Gateway clients/tokens can be supplied via `config.mcp.clients` /
`config.mcp.clientTokens` or the `createMcpServer` options. Draft scope is
off by default for every client.

## Rollout checklist

- [x] Read-only tier live in-process + STDIO + localhost HTTP
- [x] Draft tier implemented, approval-gated, off unless a client is granted `draft`
- [ ] Write tier — **design only** (`MCP-WRITE-TIER-DESIGN.md`), owner approval required before any implementation
- [ ] Public/VPN exposure — requires a separate approved exposure plan
