# Phase 7 — WAHA WhatsApp Web integration (reply-only)

## 7.1 Analysis (PR #17)

`docs/waha/ANALYSIS.md` from official WAHA docs + code audit. Owner adopted
the reply-only policy on 2027-01-01 («اوكي نلتزم بالرد قسد السياسة»): WAHA
answers inbound messages only; marketing initiation stays on WhatsApp Cloud.

## 7.2 Implementation (branch `feat/phase7-waha-integration`)

- `src/backend/services/waha.js`: HTTP client, HMAC-SHA512 webhook verify,
  envelope parser (`@lid`/`@c.us`, `fromMe` filtered).
- `electron/waha/waha-manager.js`: subprocess lifecycle, never throws.
- `channels.js` `whatsapp_web` branch delegates to WAHA (reply path only);
  `server.js` adds `POST /webhooks/waha` + status/QR routes; `index.js`
  injects the service (env-configured).
- Electron main: persisted secrets (`userData/waha-secrets.json`, 0600),
  non-blocking bootstrap, IPC `waha:*`; preload bridge; dashboard WAHA
  status/QR card with 3s polling while `SCAN_QR_CODE`.
- Docs: `docs/waha/INTEGRATION-NOTES.md`, `docs/waha/TEST-RESULTS.md`
  (honest pending items: real WAHA process + phone QR validation).

## Tests

- New `tests/waha.test.js`: 16 tests (docs HMAC vector, webhook parsing,
  sendText payload/error mapping, channels delegation, manager graceful
  degradation).
- Full suite: 770 tests / 769 pass / 0 fail / 1 skipped.
- E2E: intermittent pre-existing flake in `admin-workflow.e2e.test.js:45`,
  reproduced on clean `develop`; unrelated to WAHA.

## Pending owner inputs

- WAHA runtime choice for packaging (Docker vs bundled entry vs binary) +
  license confirmation.
- Test phone number for QR pairing validation on a real device.
