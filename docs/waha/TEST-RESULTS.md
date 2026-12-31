# WAHA Test Results — Phase 7.2

Date: 2027-01-01. Branch: `feat/phase7-waha-integration`.

## Unit tests (run, passing)

New file `tests/waha.test.js` — 16 tests, all passing:

- HMAC-SHA512 verification against the official WAHA docs test vector
  (body `{"event":"message","session":"default","engine":"WEBJS"}`,
  secret `my-secret-key`), plus rejection of bad signature / wrong secret /
  missing values, and 403 mapping in `verifyWebhook`.
- `parseWebhook`: `@lid` inbound → conversation params with empty phone and
  exact chatId; `@c.us` inbound → digits phone; `fromMe`, non-message events,
  and empty/media-only bodies skipped.
- `sendText` via fake fetch: URL, method, `X-Api-Key` header, body shape,
  bare-digits → `@c.us` normalization, full chatId passthrough, 4096-char
  truncation, upstream error → 502.
- `status()` helper: down → `STOPPED`; `SCAN_QR_CODE` → `needsQr: true`.
- `channels` `whatsapp_web` branch: delegation to injected WAHA service
  (`wahaChatId` precedence), `pending_approval` default, graceful failure
  without a WAHA service (testChannel soft-fail, sendText 503), 400 without
  chatId.
- `waha-manager` with a missing entrypoint: `ensure()` resolves
  `{ up: false, reason: 'entrypoint-missing' }` without throwing.

Full suite after Phase 7.2: **770 tests / 769 pass / 0 fail / 1 skipped**
(baseline 754 / 753 / 0 / 1; +16 new WAHA tests).

## Dashboard E2E (run, pre-existing flake documented)

`npm run test:e2e` on this branch: mixed results (6/7 or 7/7 across runs).
The intermittent failure is
`tests/e2e/admin-workflow.e2e.test.js:45` (admin chat draft-plan count) and
reproduces on **clean `develop`** without any Phase 7.2 changes (verified:
2 of 3 runs failed on develop). It is unrelated to WAHA; tracked here for
honesty, not fixed in this PR.

## NOT run — pending owner device validation

No real WAHA process has been executed anywhere yet. The following acceptance
items require a device with a WAHA runtime installed and a phone to scan:

| Item | Status |
| --- | --- |
| WAHA process starts via manager and `/ping` succeeds | ⏳ pending (entrypoint choice) |
| Session `main` reaches `SCAN_QR_CODE`, QR renders in dashboard | ⏳ pending phone |
| QR scan → session `WORKING` | ⏳ pending phone |
| Inbound WhatsApp message → webhook → bot/employee reply via WAHA | ⏳ pending |
| `sendSeen` before reply | ⏳ pending (code path unit-covered only) |
| App restart keeps WAHA session paired | ⏳ pending (depends on runtime persistence) |
| No real messages sent during automated tests | ✅ held (all tests use fakes) |

## Follow-ups (suggested, not in this PR)

1. Choose and document the WAHA runtime for packaging (Docker vs bundled
   entry vs binary) + license confirmation — owner decision.
2. LID→phone resolution via WAHA contacts API.
3. NOWEB memory watchdog in the manager (restart on RSS cap).
4. Typing-indicator sequence before replies.
