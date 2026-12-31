# Production Go-Live Runbook (Phase 4 Task 5) — PREPARE ONLY

> Execute ONLY with explicit owner approval, step by step.
> Production deploy happens exclusively via this approved-change flow.
> No live sends, payments, or deletions are part of go-live.

## Preconditions

- [ ] PR into `develop` merged; CI green (Node tests pass; note Dashboard E2E
      pre-existing failure — confirm it is unchanged, not new)
- [ ] Backup hygiene verified: latest production backup exists outside
      `public_html` exposure (see accepted-risk item below)
- [ ] Accepted-risk review done (deadline **2027-01-14**): exposed bridge
      backups removed/moved and bridge secret rotation confirmed — or a new
      explicit owner decision recorded
- [ ] `JEEB_POINT` and Meta test credentials set via encrypted config
      (never chat) if live flows are in scope; otherwise dry-run stays default

## Deploy steps (develop → production)

1. Record current production bridge version + backup file hash.
2. Create a fresh production backup (bridge file + Laravel `.env` presence
   check only — never print secrets).
3. Deploy the approved bridge file version; bump is already in the file.
4. `php -l` lint on the deployed bridge file.
5. Bridge health check (`system.health` capability / `/health` endpoint).
6. Desktop backend: pull `develop`, run full test suite, restart service.
7. Verify: dashboard login, store analytics, MCP status
   (`GET /api/mcp/status`), Android device presence.
8. Smoke-test dry-run flows only (campaign draft, order draft, FCM preview).

## Rollback plan

- Restore the pre-deploy bridge backup file (step 2) — single file swap.
- Desktop: `git checkout` the previous `develop` merge commit and restart;
  local DB is append-compatible (no migrations in Phase 4).
- Re-run step 5 health check; confirm store operations unaffected.
- Rollback decision point: any health check failure in steps 5–7.

## Health checks & alerting (existing surfaces)

| Signal | Where |
|---|---|
| Bridge status | `system.health` capability, bridge status setting |
| Last sync | store analytics `generatedAt`, order sync status |
| DB size | data dir file size (watch growth on Termux) |
| Polling liveness | background bridge health backoff logs |
| MCP gateway denials | `mcp-audit` log entries |

## Go-live checklist (final sign-off)

- [ ] Secret rotation confirmed or formally re-deferred by owner
- [ ] Backup hygiene: no secrets/backups under `public_html`
- [ ] Dry-run defaults verified (FCM mode, Jeeb live notify OFF unless approved)
- [ ] Owner approval recorded for this exact deploy

## Explicitly out of scope for go-live

- `payment.receipt_status` (still deferred: independent permission + audit +
  human approval required)
- Write-tier MCP execution (design only)
- Public MCP exposure (localhost only)
- External HTTPS backend address (owner subdomain decision pending)
