# Phase 2 Execution Log — ALALAMIA AI COMMERCE

Branch: `feat/phase2-crm-360` (based on merged `develop@5b02499`, PR #9).
Rule: no production deploy without explicit per-change owner approval; no live
sends to real customers (Meta test number + owner-approved recipients only).

## Task 1 — CRM Customer 360 (done)
- Read-only `customer-360` service + `GET /api/customers/:id/360`, 4 tests.
- Commit `18c8a4e`, pushed after owner approval.

## Task 2 — Sales & orders state machine (done)
- Guarded payment transitions on `order-drafts` (`awaiting_payment → paid|failed`),
  `getFlow()` timeline, payment routes, 7 tests.
- Commit `94cfc29`, pushed after owner approval.
- Note: chat payment method stays COD-only by design (`normalizePaymentMethod`
  rejects electronic payment inside the conversation).

## Task 3 — Jeeb wallet payment confirmation (2026-12-31, dry-run only)

Owner flow clarification: payment is **not** taken inside WhatsApp. The bot
instructs the customer to pay via Jeeb wallet at a specific point. After
payment, the Android app reads the Jeeb payment-arrival notification; the
system then changes the order state and sends a Firebase (FCM) notification
plus a WhatsApp message in the conversation.

Implemented (no live sends, no migration):
- New `src/backend/services/jeeb-payments.js`:
  - `isJeebNotification` (package/app-name detection), `extractAmount`,
    `extractPhone` from notification title+text.
  - `handleNotification`: matches **only** drafts in `awaiting_payment` by
    exact amount (and phone last-9 when present). Unique match → guarded
    `markPaid` (`paid`) + timeline event. Zero/ambiguous/no-amount →
    `payment_needs_review` insight event, **no state change**.
  - Notifications: WhatsApp via `channels.sendText` in the conversation and
    FCM via `fcmSender` — gated by `allowLiveNotify` (default **false** →
    dry-run previews only, nothing is sent).
  - `paymentInstructionText` template (Jeeb point is configurable via
    `config.jeeb.point` / `JEEB_POINT`; not yet set — awaiting owner value).
- Wired into Android ingestion: `android-data.ingest` calls the detector only
  for newly inserted notifications (duplicates/re-syncs never re-trigger).
- Wired in `src/backend/index.js` as `services.jeebPayments`;
  `allowLiveNotify` from `config.jeeb.allowLiveNotify` /
  `JEEB_ALLOW_LIVE_NOTIFY=true` (both unset → off).
- Tests: `tests/jeeb-payments.test.js` (8 tests). Full suite: **727 tests,
  726 pass, 0 fail, 1 skipped**.

Pending owner inputs (not blocking dry-run):
- The specific Jeeb payment point identifier to show customers.
- A sample Jeeb arrival-notification text/package from the Android device to
  lock the amount/phone extraction.
- Meta test-number credentials (via encrypted channel config, not chat) and
  approved test recipients before any live WhatsApp/FCM send.
- Public HTTPS callback URL (also Task 4) — webhook `statuses`/`errors`
  parsing gap in `parseWhatsAppWebhook` noted for delivery-status checks.

Status: implemented locally, **not committed** — awaiting owner approval of
this summary before commit + push.
