# MCP Architecture — ALALAMIA AI COMMERCE (Phase 3)

## Principle

MCP is an additive protocol layer over the existing capability registry
(`src/backend/services/capabilities.js`). It never replaces the signed bridge,
permissions, audit, or approval workflow, and it never gives any AI client
direct database or raw-SQL access. Every tool call executes an existing
service through the audited `commandCenter.submitCapability` path.

## Components

| Component | File | Role |
|---|---|---|
| Tool registry / exposure gate | `src/mcp/tool-map.js` | Only listed capability ids become tools; approval-gated/high-risk/scope violations are rejected at build time (draft tier is the single documented exception, still approval-gated at call time). |
| Server | `src/mcp/server.js` | MCP Server: tools, resources, prompts; per-tool rate limit; gateway authorization; approval re-check. |
| Gateway (Task 2) | `src/mcp/gateway.js` | Per-client identity + scopes (`read` / `draft`), token check (constant-time, hashed), full audit of every allow/deny decision. |
| In-process client | `src/mcp/client.js` | Backend wiring; no port opened. |
| Standalone server | `scripts/mcp-server.js` | STDIO by default; `--http` serves Streamable HTTP on 127.0.0.1 only. |
| HTTP transport | `src/mcp/http-transport.js` | Refuses any non-loopback host. |
| External client (Task 3) | `src/mcp/external-client.js` | Discovery/connect to owner-approved external servers only; empty by default; instant disable. |

## Rollout tiers (binding order)

1. **Read-only** — `risk: low`, `approval: false`. Default.
2. **Draft tier** (Task 4) — `orders.create_draft`, `campaigns.create_draft`
   (dry-run), `messaging_preview`. Approval-gated, draft/dry-run only, never
   sends, never approves. Requires a client with the `draft` scope AND the
   backend approving execute path.
3. **Write tier** (Task 5) — design only. See `MCP-WRITE-TIER-DESIGN.md`.
   Nothing in this tier is implemented.

## Data flow

Client → MCP server → gateway authorize+audit → rate limit →
approval re-check → `commandCenter.submitCapability` (existing audit +
approval records) → capability `execute` → existing service → result.

## Resources & Prompts

- Resources (read-only): `alalamia://system/health`,
  `alalamia://store/sales-summary`, `alalamia://inventory/low-stock`,
  `alalamia://operations/daily-report` — each backed by an existing read-only
  capability through the same audited path.
- Prompts (5 fixed templates): `sales_analysis`, `inventory_analysis`,
  `customer_analysis`, `management_report`, `campaign_draft_prep`.
  Templates only instruct a model; they execute nothing.
