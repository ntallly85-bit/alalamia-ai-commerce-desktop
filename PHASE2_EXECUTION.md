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

## Task 4 — Android device registry & sync (2026-12-31, no live sends)

Owner decision: proceed without setting the external HTTPS address yet
(`externalBaseUrl` stays null; it will be set from
`ALALAMIA_ANDROID_EXTERNAL_URL` / config once the owner provides it — never
invented).

Already existed (verified, not rebuilt):
- Device registry + dashboard page (`أجهزة Android`): register, approve/pair,
  disable/enable, revoke, sync scope.
- Delta sync: `POST /api/v1/android/sync` (snapshot → changes with cursor)
  + `POST /api/v1/android/sync/ack` (idempotent), scope-filtered per device.
- Heartbeat presence (`last_seen_at`) and FCM push-token registry
  (hashed tokens only, never exposed).

Added in Task 4:
- `devices.publicDevice` now derives `presence` (`online`/`offline`/
  `never_seen` from `last_seen_at`, 120s display window) and
  `pushTokenRegistered` (boolean only). Dashboard device table shows presence
  + FCM registration badge. Read-only; presence never gates sync/commands.
- Tests: `tests/android-device-status.test.js` (2 tests). Existing sync/
  heartbeat coverage in `tests/services.test.js` unchanged and still passing.

Offline message queue spec (implementation lives in the Android app, outside
this repo — server contract already supports it):
1. Outbox on device: every outgoing message/notification batch is persisted
   locally first with a stable client `sourceId`/`clientMessageId`.
2. Upload via `POST /api/v1/android/data/batch` (and message send with
   `clientMessageId`); server dedupes by `(device_id, source_id)` and by
   client message id, so retries are safe.
3. Delete from outbox only after server acceptance/ack; exponential backoff
   with jitter on failure; pull delta via `/sync` cursor + `/sync/ack`.
4. On reconnect, flush outbox oldest-first, then pull changes.

Physical-device test plan (NOT yet executed — listed, not claimed):
1. Register + approve a real phone; confirm presence flips to `online`.
2. Trigger a Jeeb payment notification; confirm order → `paid` + dry-run
   notification preview in ingest response (live notify still off).
3. Toggle airplane mode with queued items; reconnect and verify no duplicates
   in `android_notifications`/messages and outbox drains.
4. Revoke the device; confirm sync/ingest are rejected afterwards.
5. Register FCM token from the app; confirm `pushTokenRegistered=true` in the
   dashboard without any token value being exposed.

Status: implemented locally, **not committed** — awaiting owner approval.

## Task 5 — AI Engine activation (offline-first) (2026-12-31, no cloud calls)

Verified already in place (no rebuild):
- Local Ollama seeded by default (`qwen2.5:1.5b`, `127.0.0.1:11434`, priority 1);
  OpenAI-compatible provider optional. Disabled providers are never used.
- Reply chain in `agent.js`: store grounding → providers in priority order →
  deterministic Arabic offline engine. Replies are Arabic-verified; invented
  numbers are rejected and corrected once, then grounded text is used.
- No raw SQL anywhere in `ai-engine`: the model only calls service tools
  (`search_products`, cart, checkout link, order draft, handoff...).
- RAG: SQLite knowledge (`knowledge-loader`) + grounded product facts.

Added in Task 5 (the one gap found):
- `complaint` intent in `grounding.detectIntent` (Arabic/English patterns:
  شكوى/تأخر الطلب/لم يصل/مكسور...). Clear complaints now take the same
  immediate human-handoff path as explicit handoff requests — in `gather`,
  in the agent direct-reply list, and in the deterministic offline engine —
  with the complaint text passed as the handoff reason (summary). Preview
  mode (`readOnly`) never performs a real transfer. Simple questions
  (price/stock/search) are unaffected.
- Tests: 3 new cases in `tests/offline.test.js` (complaint → handoff with
  summary, complaint preview → no transfer, price question → no handoff).

Status: implemented locally, **not committed** — awaiting owner approval.

## Task 6 — Phase 2 documentation close-out (2026-12-31)

- `PROJECT-STATE.md`: Phase 2 section added (Tasks 1–6 with commit hashes),
  PR #9 marked merged (`5b02499`), pending owner inputs listed (Jeeb point,
  sample Jeeb notification, Meta test credentials via encrypted config,
  external HTTPS address decision, webhook statuses/errors gap).
- This log (`PHASE2_EXECUTION.md`) holds the dated per-task entries.
- Final test suite: **732 tests, 731 pass, 0 fail, 1 skipped**.
- One PR from `feat/phase2-crm-360` → `develop` opened at phase end, held
  for owner review/merge (not auto-merged). Production untouched in Phase 2
  (one read-only URL inspection on 2026-12-31, owner-directed).
