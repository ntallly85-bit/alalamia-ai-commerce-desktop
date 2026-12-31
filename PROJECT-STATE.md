# PROJECT-STATE — ALALAMIA AI COMMERCE (desktop/backend)

Single source of truth for project state. Last updated: 2026-12-31.

## Baseline

- Repo: `ntallly85-bit/alalamia-ai-commerce-desktop`, branch `develop` (v1.2.0).
- Backend: Node + SQLite (sql.js), HTTP/WS on `127.0.0.1:4711`, 30 migrations,
  562 tests passing (baseline before Phase 1).
- Bridge: `bridge/ai-agent-bridge.php` — HMAC-SHA256 signing, nonce replay
  protection, idempotency cache, rate limiting.

## Phase 1 — Task 1: Production reconciliation (2026-12-31)

- Branch `review/prod-changes-2026-12-31` from `develop@0ed1800`.
- Production was inspected **read-only** (bridge v1.0.9 live; v1.0.8 backup
  2026-12-30; `develop` = v1.0.4, identical to the 2026-12-19 production
  backup). Production is **closed/untouched** for this task — no further
  commands against it.
- Adopted into the review branch (owner-approved): bridge v1.0.9 minus
  `payment.receipt_status`, i.e. version bump, `alamia_limit` bound raises,
  `orders.cancel` / `orders.confirm_cod` / `products.related` /
  `cart.add_bundle`, marketing-DB read layer (`marketing.status`,
  `marketing.list`), `meta.leads.list` / `meta.leads.mark`, and matching
  test-mode fixtures. Generated patch:
  `patches/prod-changes-2026-12-31.patch`. Full triage:
  `docs/BRIDGE_TRIAGE.md`.
- Security review: HMAC constant-time compare, canonical string, nonce +
  300s clock-skew window, and idempotency keying verified OK. No hand-rolled
  AES-GCM in the bridge (Laravel Encrypter only). No secret literals in any
  bridge copy.

## Deferred

- **`payment.receipt_status` — defer (owner decision 2026-12-31).** Removed
  from the PR entirely. Revisit in **Phase 3** only with all of: (1)
  independent permission (dedicated `key_id`/scope), (2) full audit log
  (who/when/old→new/receipt ref), (3) human-approval path before any `paid`
  transition.
- Production Laravel tree drift (37 modified files on store `master@73ae8d3`
  + untracked modules): separate store-side reconciliation; never feeds into
  desktop `develop`.

## Accepted Risk (owner decision 2026-12-31) — security remediation CANCELLED

> مخاطرة مقبولة مؤقتًا: 6 نسخ احتياطية مكشوفة في public_html + السر لم يُدرّ.
> السبب: نسخة عمل محلية مرتبطة بالسر الحالي.
> إجراء التعويض: لا شيء الآن.
> تاريخ المراجعة الإلزامي: خلال 14 يومًا من اليوم (الموعد الأخير: 2027-01-14).

No production files moved/deleted, no `.htaccess` changes, no bridge-secret
rotation in this task. Any remediation requires a new explicit owner approval.

## Pending

- PR #9 from `review/prod-changes-2026-12-31` → `develop`: **merged**
  2026-12-31 by owner instruction (merge commit `5b02499`).

## Phase 2 — Feature branch `feat/phase2-crm-360` (2026-12-31)

Based on merged `develop@5b02499`. Rules in force: feature branch only, no
production deploy without explicit per-change owner approval, no live sends
to real customers, migrations need approval (none were added in Phase 2).
Detailed dated log: `PHASE2_EXECUTION.md`.

- **Task 1 — CRM Customer 360** (`18c8a4e`): read-only
  `customer-360` service + `GET /api/customers/:id/360` (conversations,
  store insights/orders by phone, derived memory). No migration, no writes.
- **Task 2 — Sales & orders state machine** (`94cfc29`): guarded payment
  transitions on existing draft `status` (`awaiting_payment → paid|failed`),
  `getFlow()` timeline, payment routes. Chat payment stays COD-only by
  design; electronic payment inside the conversation remains rejected.
- **Task 3 — Jeeb wallet confirmation** (`85730eb`, dry-run): new
  `jeeb-payments` service. Payment is **not** taken in WhatsApp; the bot
  instructs payment via Jeeb wallet at a configured point (`JEEB_POINT`,
  not yet set — owner value pending). Android Jeeb arrival notifications
  (ingested via `android-data`) are matched by exact amount (+ phone when
  present) against `awaiting_payment` drafts only; unique match → `paid`
  via the Task 2 state machine; ambiguous/no match → `payment_needs_review`
  event, no state change. WhatsApp + FCM confirmation notifications are
  gated by `allowLiveNotify` (default off → dry-run previews only).
- **Task 4 — Android registry & sync** (`1380a35`): device status page gains
  derived `presence` (online/offline/never_seen from heartbeat, 120s display
  window) and FCM `pushTokenRegistered` badge (token hashes never exposed).
  Delta sync (snapshot→changes cursor + ack), heartbeat, and push-token
  registry already existed. Offline outbox spec + physical-device test plan
  documented in `PHASE2_EXECUTION.md` (not yet executed on a real device).
  External HTTPS backend address: **deferred by owner** — LAN/Zero-Touch only
  for now (`externalBaseUrl` stays null). Production read-only check
  2026-12-31 found only store/bridge/relay URLs on `alalamia.shop`; no
  desktop-backend external URL exists yet. A future subdomain + reverse
  proxy needs explicit owner approval before any production change.
- **Task 5 — AI Engine offline-first** (`202b4c5`): verified chain Ollama
  local (default, priority 1) → OpenAI-compatible (optional) → deterministic
  Arabic offline engine; no raw SQL in `ai-engine` (service tools only);
  RAG via SQLite knowledge + grounded store facts. Added `complaint` intent:
  clear complaints go straight to human handoff with a summary (preview mode
  never transfers); simple questions stay with the local model.
- **Task 6 — Docs**: this section + `PHASE2_EXECUTION.md` dated entries.
  Test suite at Phase 2 close: **732 tests, 731 pass, 0 fail, 1 skipped**.

### Phase 2 pending owner inputs (do not invent)

- Jeeb payment point identifier (`JEEB_POINT`) and a sample Jeeb
  arrival-notification text/package from a real Android device.
- Meta test-number credentials (via encrypted channel config, never chat)
  and approved test recipients before any live WhatsApp/FCM send.
- External HTTPS backend address (subdomain decision) — LAN only until then.
- WhatsApp webhook `statuses`/`errors` parsing gap (`parseWhatsAppWebhook`
  handles text messages only) — needed for delivery-status confirmation.

## Phase 3 — MCP (`feat/phase3-mcp`, from merged `develop@97b8e89`)

Binding rollout: READ-ONLY → drafts → approved writes (design only).
- **Task 1** (`f1ee196`): read-only MCP server — `finance.profit_summary`
  (revenue only; net profit not computable without cost data), `inventory_check`
  alias, per-tool rate limit, 4 Resources, 5 Prompts, localhost Streamable HTTP.
- **Task 2**: `src/mcp/gateway.js` — per-client scopes (read/draft), token
  check, full audit of every decision. Default backend client is read-only.
- **Task 3**: `src/mcp/external-client.js` — discovery only, zero servers by
  default, instant disable; SQLite candidate rejected by design.
- **Task 4**: draft tier — `orders.create_draft` + `campaigns.create_draft`
  (dry-run) + `messaging_preview` alias; approval-gated, never sends/approves.
- **Task 5**: write tier is a design spec only (`docs/mcp/MCP-WRITE-TIER-DESIGN.md`).
- **Task 6**: `docs/mcp/` (Architecture, Tools Catalog, Security, Deployment,
  Testing) + `PHASE3_EXECUTION.md`.
- Docs/tests updated; `payment.receipt_status` remains deferred (independent
  permission + full audit + human approval). Accepted-risk review: 2027-01-14.

## Phase 4 — Ops & go-live prep (`feat/phase4-ops`, from merged `develop@2ef4173`)

Dry-run everywhere; no live action without explicit per-action owner approval.
- **Task 1 — Termux profile**: `config/termux-production.json` applied only
  under `ALALAMIA_PROFILE=termux` (headless, capped flushes, lazy loading,
  non-essential services off, FCM dry-run). Real ARM64 validation NOT done —
  no Termux device in the sandbox; documented honestly in
  `docs/TERMUX-PRODUCTION.md`.
- **Task 2 — Windows acceptance**: checklist + code-signing options prepared
  in `docs/WINDOWS-ACCEPTANCE.md` (execution needs the owner's Windows device;
  signing purchase needs owner approval).
- **Task 3 — Marketing automation**: `marketing-automation.js` — abandoned-cart
  reminder + win-back (dry-run drafts via existing services), local monthly
  report (`GET /api/reports/monthly`). Visual workflow builder deferred.
- **Task 4 — Inventory/finance**: `inventory-finance.js` — low-stock alerts,
  cost coverage (zero today: bridge has no `cost_price`), profit summary
  reusing `finance.profit_summary` semantics. Read-only, no price changes.
- **Task 5 — Go-live runbook**: `docs/PRODUCTION-GO-LIVE-RUNBOOK.md`
  (prepare only; deploy only via approved-change flow with owner approval).
- **Task 6 — Docs**: this section + `PHASE4_EXECUTION.md` + ops docs.
- Still pending owner inputs: `JEEB_POINT`, Jeeb sample notification, Meta
  test credentials (encrypted config), external HTTPS decision, signing
  budget decision. Accepted-risk review: 2027-01-14.
- **Merged**: PR #12 into `develop` on 2026-12-31 (merge `bd2094f`), after
  expert review under owner delegation. CI: Node tests pass, k6 pass, Windows
  installer pass; Dashboard E2E fail is pre-existing (also failed at PR #10/#11
  merges; Phase 4 touched no dashboard files). Local suite: 749 tests,
  748 pass, 0 fail, 1 skipped.

## Phase 5 — Go-live prep (`fix/phase5-e2e-nav-groups`, 2026-12-31)

Dry-run only; no production access, no live sends, no purchases.
- **Dashboard E2E fix**: collapsible nav groups (closed by default) made
  `[data-view]` buttons invisible to Playwright clicks — pre-existing CI
  failure since PR #10. Fixed test-side only via new
  `tests/e2e/helpers/nav.js` (`openView` opens the group toggle like a user);
  no product code changed. Local `npm run test:e2e`: 7 pass, 0 fail.
- **Accepted-risk review pack**: `docs/PHASE5_GO-LIVE_PREP.md` prepares the
  mandatory review (deadline 2027-01-14): options for the 6 web-readable
  bridge backups, secret-rotation prerequisites, and read-only verification
  steps. Nothing executes without fresh explicit owner approval.
- **Pending owner inputs** inventoried in the same doc: `JEEB_POINT`, Jeeb
  sample notification, Meta test credentials (encrypted config only),
  external HTTPS decision, code-signing budget, real-device validation slots.

---

## Phase 6 — Dashboard UI completion (2027-01-01, branch `feat/phase6-dashboard-ui`)

Made merged backend capabilities visible in the dashboard (no new nav views, no live actions):
Jeeb payment review queue (`GET /api/order-drafts/payment-review` + orders-page card and
payment-state buttons), Customer 360 modal on local customers (`GET /api/customers/:id/360`),
reports page sections (monthly report, low-stock, cost coverage, profit summary — profit stays
honestly non-computable), and a marketing "الأتمتة (مسودات)" tab creating dry-run drafts only
(`POST /api/marketing/automation/abandoned-cart|win-back`, `AI_MANAGE`).
Tests: full suite 754 tests / 753 pass / 0 fail / 1 skipped; E2E 7/7. Details: `PHASE6_EXECUTION.md`.

---

## Phase 7 — WAHA WhatsApp Web integration, reply-only (2027-01-01)

Phase 7.1 analysis in `docs/waha/ANALYSIS.md` (PR #17); owner adopted the
reply-only policy: WAHA answers inbound messages only, marketing initiation
stays on WhatsApp Cloud. Phase 7.2 (`feat/phase7-waha-integration`): WAHA
client service + webhook receiver (HMAC-SHA512), Electron subprocess manager
with persisted secrets and IPC, dashboard WAHA status/QR card. No real
messages sent; real WAHA process + phone QR validation pending owner device
choice. Tests: full suite 770 / 769 pass / 0 fail / 1 skipped (E2E has a
pre-existing intermittent flake on `develop`, unrelated). Details:
`PHASE7_EXECUTION.md`, `docs/waha/TEST-RESULTS.md`.
