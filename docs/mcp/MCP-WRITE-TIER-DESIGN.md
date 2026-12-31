# MCP Write Tier — Design Spec ONLY (Phase 3 Task 5)

> Status: **design document. Nothing in this tier is implemented.**
> Implementation requires a separate, explicit owner approval per operation
> group. This document exists so the approval decision is informed.

## Candidate write operations (existing capabilities, NOT exposed over MCP)

| Capability | Risk | Why it stays off MCP today |
|---|---|---|
| `store.products.update` | high | Price/stock changes are revenue-critical |
| `store.products.archive` | high | Destructive to catalog visibility |
| `store.orders.update_status` | high | Order lifecycle integrity |
| `crm.customers.update` | high | Customer data integrity |
| `messaging.send_whatsapp` | high | Real customer sends — never without per-message human approval |
| `marketing.campaign.prepare` (live send path) | high | Real sends/scheduling |
| `payment.receipt_status` (bridge, deferred since Phase 1) | high | Needs independent permission + full audit + human approval before any `paid` transition |

## Proposed design if approved later

1. **Dedicated gateway scope `write`** — separate from `read`/`draft`,
   granted per client by the owner, off by default, never bundled.
2. **Two-step approval, always**: MCP call creates a *pending approval
   record* (existing commandCenter flow). Execution happens only after a
   human approves that exact record. No auto-approval, no batch approval.
3. **Idempotency + payload fingerprint**: every write carries an idempotency
   key and a hash of the exact payload; replays with different payloads are
   refused.
4. **Full audit**: who requested, who approved, old → new values, timestamps,
   result — reusing the existing command/audit records.
5. **Blast-radius limits**: per-tool rate limit tighter than read tier,
   max affected records per call, dry-run preview mandatory before execute.
6. **Kill switch**: one config/env flag disables the whole write tier
   instantly without affecting read/draft tiers or store operations.
7. **Payments (`payment.receipt_status`)**: additionally requires the
   Phase 1 prerequisites — independent permission (dedicated key/scope),
   full audit log (who/when/old→new/receipt reference), and a human-approval
   path before any `paid` transition. Jeeb live notifications stay off until
   the owner enables them.

## Explicit non-goals

- No direct DB/raw-SQL access for any AI client, ever.
- No public MCP exposure without a separate approved exposure plan.
- No write tier for device/Termux execution (`device.*`, `worker.termux.*`)
  in this phase.
