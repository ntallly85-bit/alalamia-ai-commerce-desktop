# WAHA Integration Notes — Phase 7.2 (reply-only)

Date: 2027-01-01. Analysis: `docs/waha/ANALYSIS.md` (Phase 7.1, PR #17).
Owner policy (verbatim, 2027-01-01): «اوكي نلتزم بالرد قسد السياسة» — the WAHA
number is **reply-only**: WAHA answers inbound messages; marketing initiation
(quick send, campaigns) never routes through WAHA and stays on the official
WhatsApp Cloud API.

## Adaptation from the Phase 7 prompt

The prompt assumed TypeScript/Express (`waha-webhook.ts`, `waha-sender.ts`,
Express routes). This repo is CommonJS JavaScript with its own router in
`src/backend/server.js` (raw body already available). Accepted adaptation:
`.js` equivalents wired into the existing router and service factory — no new
framework, no migrations, no `package.json` dependency changes.

## What was implemented

| File | Role |
| --- | --- |
| `src/backend/services/waha.js` | HTTP client (`ping`, session status, QR base64, `sendSeen`, `sendText`), HMAC-SHA512 webhook verification (timing-safe), webhook envelope → `handleInbound` adapter with `@lid` handling |
| `electron/waha/waha-manager.js` | Subprocess lifecycle: spawn WAHA entrypoint if present, wait for `/ping`, ensure session `main` exists/started, graceful stop (SIGTERM → 5s → SIGKILL). Never throws to the app |
| `src/backend/services/channels.js` | `whatsapp_web` branch: `testChannel` reports WAHA status; `sendText` delegates to the injected WAHA service (reply path only) |
| `src/backend/server.js` | `POST /webhooks/waha` (verify → ACK 200 fast → async process, auto-provision channel on first inbound, `sendSeen` then `handleInbound`); `GET /api/waha/status`, `GET /api/waha/qr` (`CHANNELS_VIEW`) |
| `src/backend/index.js` | Creates the WAHA service before channels and injects it; config from env (`ALALAMIA_WAHA_BASE_URL`, `ALALAMIA_WAHA_API_KEY`, `ALALAMIA_WAHA_WEBHOOK_SECRET`, `ALALAMIA_WAHA_SESSION`) or `config.waha` |
| `electron/main.js` | Generates/persists WAHA secrets once in `userData/waha-secrets.json` (mode 0600, never logged), sets env before backend boot, spawns WAHA non-blocking after window creation, stops it on `before-quit`, IPC: `waha:ensure/status/qr/base-url` |
| `electron/preload.js` | `window.alalamia.waha.{ensure,status,qr,baseUrl}` |
| `src/dashboard/app.js` | WAHA card in the WhatsApp view: status line, QR image while `SCAN_QR_CODE` (poll every 3s, cleared on navigate), «تشغيل/فحص WAHA» button. Uses IPC when present, HTTP fallback otherwise |

## Reply-only enforcement points

1. `channels.sendText` `whatsapp_web` branch is reached only from
   `channelManager` replies to inbound messages and employee replies in an
   existing conversation. There is no initiation API on the WAHA service.
2. Quick-send and campaigns resolve channels through their own paths and keep
   using WhatsApp Cloud / SMS; they never select `whatsapp_web`.
3. The dashboard card states the policy explicitly; the WAHA channel is
   auto-provisioned only on inbound traffic.

## Packaging spike status (honest)

- WAHA's officially documented distribution is the Docker image
  `devlikeapro/waha`. A non-Docker Node entrypoint run is **UNVERIFIED**
  against upstream docs as of 2027-01-01.
- The manager therefore expects an entrypoint at
  `$ALALAMIA_WAHA_ENTRY`, or `resources/waha/dist/main.js` /
  `resources/waha/main.js` in packaged builds, or `waha/dist/main.js` in dev.
  When missing, WAHA stays disabled gracefully and the app is unaffected —
  this is the current state everywhere until the owner chooses a runtime
  (Docker on the device vs bundled entry vs binary) and confirms the license
  text for redistribution (**UNVERIFIED**).
- Default engine for the spawned process is `NOWEB` (lightest; documented
  memory-leak issues upstream — a future watchdog/restart cap is listed in
  `TEST-RESULTS.md` follow-ups). Override with `ALALAMIA_WAHA_ENGINE`.

## Known gaps / follow-ups

- `@lid` inbound: phone stays empty (conversation keyed by chatId) until
  LID→phone resolution via the WAHA contacts API is wired.
- No typing indicator sequence yet (`sendSeen` only); anti-ban sequence
  `sendSeen → startTyping → sendText` is a follow-up.
- Session persistence depends on the chosen runtime keeping
  `userData/waha-sessions` across restarts.
- Env var names follow WAHA's documented config (`WHATSAPP_API_PORT`,
  `WHATSAPP_DEFAULT_ENGINE`, `WAHA_API_KEY`, `WHATSAPP_HOOK_*`); the prompt's
  `WAHA_PORT` is **UNVERIFIED** upstream.
