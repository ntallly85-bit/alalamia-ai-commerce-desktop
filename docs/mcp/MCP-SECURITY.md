# MCP Security (Phase 3)

## Non-negotiables

- **No direct DB / raw SQL for AI.** MCP tools call existing services only.
- **No auto-approval.** Sensitive operations (real sends, price changes,
  payments, deletions) always require an independent human approval through
  the existing commandCenter path. The MCP server never approves anything.
- **Secrets from environment variables only.** Bridge secret, gateway client
  tokens, and HTTP settings come from env/config; tokens are compared as
  SHA-256 hashes in constant time and are never logged.
- **Localhost only.** The HTTP transport refuses any non-loopback bind host
  (127.0.0.1 / localhost / ::1). Public exposure requires an owner-approved
  exposure plan that does not exist yet.

## Gateway (Task 2)

- Per-client identity with scopes: `read` (read-only tier) and `draft`
  (draft tier, additionally requires `draftEnabled: true` per client).
- Default backend client `alalamia-backend` is read-only.
- Every authorize decision (allow and deny) is audited with
  timestamp / client / tool / tier / result / reason.
- Unknown clients get no scopes → denied.

## Rate limiting

Per-tool fixed window (default 60 calls / 60s per capability; env
`ALALAMIA_MCP_RATE_MAX_CALLS`, `ALALAMIA_MCP_RATE_WINDOW_MS`). Aliases share
the canonical tool budget. Exceeding returns `RATE_LIMITED`.

## External servers (Task 3)

- None enabled by default. Candidates require explicit owner approval.
- Any server can be disabled instantly (`disable(id)`) with zero effect on
  store operations; connections are isolated and failures contained.
- The SQLite candidate is rejected by design (no direct DB access for AI).

## Deferred / accepted items (unchanged)

- Production bridge backups risk: accepted, review by **2027-01-14**
  (see `docs/BRIDGE_TRIAGE.md`).
- `payment.receipt_status`: still deferred — needs independent permission +
  full audit + human-approval path before any `paid` transition.
