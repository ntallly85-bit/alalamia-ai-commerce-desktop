# MCP Testing (Phase 3)

Run targeted tests:

```bash
node --test tests/mcp-*.test.js
```

Full suite:

```bash
npm test
```

## Coverage by task

| Task | File | What is verified |
|---|---|---|
| Task 1 | `tests/mcp-phase3-task1.test.js` | `finance.profit_summary` honesty (no invented profit), `inventory_check` alias, per-tool rate limit (+ alias budget sharing, window reset), resources list/read, 5 prompts, HTTP transport loopback-only + real client round-trip |
| Task 2 | `tests/mcp-phase3-tasks234.test.js` | Gateway scope separation, token auth, audit entries, default client read-only |
| Task 3 | same file | External client: zero servers by default, candidates approval-gated, instant disable |
| Task 4 | same file | Draft tier: forbidden without scope/approving path; with both, creates `draft` only (`sendAttempted:false`, `approved:false`); `messaging_preview` alias local-only |
| Pre-existing | `mcp-server`, `mcp-tool-map`, `mcp-tools`, `mcp-backend`, `mcp-bridge-integration`, `mcp-stdio`, `mcp-selector`, `mcp-admin-chat`, `mcp-admin-http` | Registry gate, tool schemas, STDIO spawn, backend wiring, selector/chat behavior |

## Notes

- The HTTP test binds an ephemeral localhost port and talks to it with the
  SDK's own Streamable HTTP client — no external network.
- Draft-tier tests use stub services; they assert refusal happens **before**
  execution (`executed` stays empty).
