# WAHA Integration — Phase 1 Analysis

Date: 2027-01-01 · Scope: analysis only (no code). Status: **awaiting owner approval before Phase 2.**

Goal under study: run WAHA (WhatsApp HTTP API) as a local subprocess of our Electron app,
route inbound WhatsApp messages through the existing bot (AI) pipeline, send replies via
WAHA, and show QR pairing + live connection status in the dashboard.

## 1. How WAHA works as a standalone service

WAHA is a Node.js HTTP server (officially distributed as the Docker image
`devlikeapro/waha`) that wraps third-party WhatsApp engines behind one REST API +
webhook interface. Source: <https://github.com/devlikeapro/waha>, docs: <https://waha.devlike.pro>

- **REST API** (default port 3000, env `WHATSAPP_API_PORT`): sessions CRUD
  (`POST/GET /api/sessions`, start/stop/restart/logout per session), QR fetch
  (`GET /api/{session}/auth/qr`), health (`GET /ping`), sending
  (`POST /api/sendText`, `/api/sendSeen`, `/api/startTyping`, …), contacts/chats.
- **Authentication**: header `X-Api-Key: <WAHA_API_KEY>` on API calls. Docs note the key
  may be set empty for local dev — we must never do that in production builds.
- **Sessions**: named WhatsApp accounts (`default`, `main`, …). Lifecycle statuses:
  `STOPPED`, `STARTING`, `SCAN_QR_CODE`, `PASSKEY_REQUIRED`,
  `PASSKEY_CONFIRMATION_REQUIRED`, `WORKING`, `FAILED`.
  QR is fetched when status is `SCAN_QR_CODE` (binary PNG by default; base64 via
  `Accept: application/json`; raw string via `?format=raw`). Session data persists in a
  `.sessions` directory (volume-mounted in Docker) — this is what makes
  "restart app → no new QR" work.
- **Events**: per-session webhooks configured at session creation
  (`config.webhooks[]` with `url`, `events`, optional `hmac.key`, `retries`,
  `customHeaders`) or globally via env (`WHATSAPP_HOOK_URL`, `WHATSAPP_HOOK_EVENTS`,
  `WHATSAPP_HOOK_HMAC_KEY`, …). WebSocket streaming (`ws://localhost:3000/ws`) is an
  alternative to webhooks.
- **Webhook signing**: when `hmac.key` is set, WAHA sends `X-Webhook-Hmac`
  (HMAC-**SHA512**, hex) over the **raw body**, plus `X-Webhook-Hmac-Algorithm: sha512`,
  `X-Webhook-Request-Id`, `X-Webhook-Timestamp`. Retry policies: `constant`, `linear`,
  `exponential` (with jitter) — WAHA retries on non-2xx, so receivers should ACK 200 fast.
- **Deployment**: official docs present containerized options only (Docker/Compose,
  EasyPanel, Coolify). Running from bare Node (`npm`/git clone) is **غير مؤكد** from the
  official install page — the core repo has a `docker-compose.yaml` and the image is the
  supported path. This matters for Electron packaging (see §6).

## 2. Engines: WEBJS vs NOWEB vs GOWS

| Aspect | WEBJS | NOWEB | GOWS |
|---|---|---|---|
| Mechanism | Real Chromium via Puppeteer (whatsapp-web.js) | Direct WebSocket, Node/TS (Baileys fork) | Direct WebSocket, Go library |
| Default | **Yes** (default when `WHATSAPP_DEFAULT_ENGINE` unset) | No | No |
| Memory/CPU | Highest (a full browser per session) | Low (no browser) | Low |
| Stability reputation | "Stable, reliable, predictable" (docs) | Fast/flexible; known memory-leak issues reported upstream (issues #533, #821, #860 — incl. leak triggered by a blocked number) | Lightweight; a RAM-leak report exists too (#1639, many-session ARM case) |
| Store (chats/contacts history) | Browser-backed | Off by default; opt-in `config.noweb.store` (file SQLite or Mongo) | Engine-dependent — **غير مؤكد** per-endpoint |
| Extras | `message.ack` needs `tagsEventsOn` (perf warning) | `WAHA_NOWEB_WA_VERSION=auto-web` to track latest WA Web version | Only engine with passkey (WebAuthn) pairing support |
| Licensing | Same WAHA image/license for all engines (see §5) | Same | Same |

Key documented warning: **API responses and webhook payloads may differ significantly
between engines** — test before switching. Our bot needs only: inbound `message` events
and `sendText`, which are the common denominator.

## 3. The contract between our app and WAHA (proposed)

### 3.1 Outbound (our app → WAHA REST)

- `POST /api/sendText` — `{ session, chatId, text, reply_to? }`, header `X-Api-Key`.
  - `chatId` formats: `<phone>@c.us` (international, no `+`), `<id>@lid` (hidden user id —
    incoming DMs usually arrive as `@lid`; reply to the same `from`), `<id>@g.us` groups,
    `@newsletter` channels. Docs warn **not** to use `@s.whatsapp.net` as chatId.
  - Yemen numbers: `967xxxxxxxxx@c.us`.
- `GET /api/{session}/auth/qr` (`Accept: image/png` or `application/json` for base64).
- `GET /api/sessions/{session}` for status; `POST /api/sessions` to create with webhook
  config; start/restart/logout endpoints per docs.
- `POST /api/sendSeen` (+ `startTyping`/`stopTyping`) before replying — WAHA's official
  anti-ban guidance recommends this sequence.

### 3.2 Inbound (WAHA → our webhook)

Envelope: `{ event, session, engine, payload, ... }`. For `event === 'message'`,
`payload` is the WAHA message object (`from`, `body`, `hasMedia`, `_data`, … — shape
varies by engine). Verification: HMAC-SHA512 hex of the **raw body** against
`X-Webhook-Hmac` with a shared secret, compared with `crypto.timingSafeEqual`.
Respond `200` immediately, process async (WAHA retries non-2xx).

### 3.3 Mapping onto our existing bot (verified in current code)

Our current WhatsApp path (WhatsApp Cloud API) is already channel-shaped:

- Inbound: `POST /webhooks/whatsapp` (`src/backend/server.js:679`) verifies
  `X-Hub-Signature-256` (HMAC-SHA256 via `channels.verifyWebhookRequest`, secret =
  channel `appSecret`, timing-safe via `security.safeEqual`), parses with
  `parseWhatsAppWebhook`, then calls
  `channelManager.handleInbound({ channelId, phone, name, text, meta })`.
  A relay variant (`/api/whatsapp/relay/poll`) feeds the same handler.
- Outbound: `channels.sendText(channel, toPhone, text)` dispatches by `channel.type`;
  `whatsapp_cloud` → Graph API. **`whatsapp_web` type already exists** but currently
  throws `503` ("not enabled yet") in both `sendText` and `testChannel`
  (`src/backend/services/channels.js:240,260`) — WAHA would be the implementation
  behind this existing type, not a new parallel path.
- `handleInbound` (channel-manager) is the bot entry: it resolves/creates the
  conversation, runs the AI agent, and replies through `channels.sendText`. So WAHA
  inbound needs only a payload→`{phone,name,text,meta}` adapter + a new
  `whatsapp_web` branch in `sendText` calling `POST /api/sendText`.
- **Identity caveat**: Cloud API identifies users by phone number; WAHA inbound `from`
  may be a `@lid`. Replying to the same `from` works for sending, but conversation
  matching by phone may need LID→phone resolution (WAHA contacts API) or storing the
  chatId on the conversation. This is the main adapter design point for Phase 2.

### 3.4 Proposed runtime contract (Electron side)

- WAHA process env: `WHATSAPP_API_PORT` (configurable; prompt says `WAHA_PORT=3000` —
  **غير مؤكد** that this exact variable exists; docs name `WHATSAPP_API_PORT`/`PORT`),
  `WAHA_API_KEY` (random 32 bytes, stored in `userData`, never committed),
  `WHATSAPP_DEFAULT_ENGINE`, sessions dir under `userData`.
  Note: the prompt's `WHATSAPP_SESSIONS_DIR` is also **غير مؤكد** — Docker uses a mounted
  `.sessions` volume; the bare-process equivalent needs verification in Phase 2 spike.
- Webhook target: `http://127.0.0.1:4711/webhooks/waha` (our existing server port),
  HMAC key = separate random secret in `userData`.
- IPC: `waha:ensure`, `waha:status`, `waha:qr`, `waha:base-url` via preload bridge
  (our `electron/main.js` already has `contextIsolation: true`, `sandbox: true`, and
  `ipcMain.handle('app:info')` precedent). QR image crosses IPC as base64/data-URL.

## 4. Known risks

1. **Number ban risk (highest)**: unofficial WhatsApp Web automation violates WhatsApp's
   terms; WAHA's own guide stresses: reply-only (never initiate), send seen/typing,
   human-like pacing, no bulk marketing. **Critical conflict**: our marketing features
   (quick send, campaigns) sending through a personal number via WAHA would be exactly
   the bulk pattern that gets numbers banned (Reachout Timelock error 463, Message
   Capping error 475, then outright ban after a handful of spam reports). Recommendation:
   WAHA channel = inbound + replies only; marketing sends stay on WhatsApp Cloud API.
2. **NOWEB memory leak**: multiple upstream issues (leak on blocked sessions causing
   server down). Mitigations: single session, restart watchdog (memory cap → restart
   subprocess), or pick WEBJS/GOWS after a soak test. Must be measured, not assumed.
3. **Session loss**: sessions dir must survive app restarts/upgrades (keep under
   `userData`, never inside the install dir or temp). `FAILED` status recovery =
   restart, else logout+start (re-pair).
4. **Packaging**: WAHA is officially a Docker image. An Electron app cannot assume Docker
   on user machines. Options: (a) bundle WAHA as a Node subprocess (needs a supported
   non-Docker run mode — **غير مؤكد**), (b) ship a `waha.exe`/binary via `extraResources`
   (build it ourselves — significant work), (c) require Docker (bad UX, likely
   unacceptable). This is the Phase 2 go/no-go spike.
5. **Port conflicts**: WAHA port (3000) or our 4711 busy → must degrade gracefully
   (our backend already falls back to a random port on `EADDRINUSE`).
6. **Engine payload drift**: webhook payloads differ per engine; pin one engine and
   contract-test its payload shape.
7. **Security**: WAHA binds localhost by default in our spawn (set
   `WHATSAPP_API_HOSTNAME=localhost`); API key + HMAC secret generated per install,
   stored with restricted permissions; webhook receiver must verify HMAC before 200
   (fast reject) — note WAHA retries mean duplicate deliveries are possible → dedupe by
   message id in the adapter.

## 5. Licensing

- As of WAHA 2026.6, "Plus" features merged into the free **Core** image
  (unlimited sessions, media, all storages); tiers became a single optional paid tier.
  Exact license text (GPL or other) for the current image: **غير مؤكد** — must be read
  from the repo/image LICENSE before redistribution inside our installer. If GPL-family,
  bundling implications need owner/legal awareness before shipping.

## 6. Electron precedent

No official WAHA+Electron integration was found. WAHA's own docs show language examples
(Python/JS/PHP) for calling the API and handling webhooks, and a Node example
(`session-qr.js`, axios) — i.e., the intended integration is exactly "external process +
HTTP/webhook", which matches our architecture. Community Electron+WhatsApp projects
found (whatsapp-electron etc.) wrap WhatsApp Web pages, not WAHA — not applicable.
**غير مؤكد**: any maintained Electron↔WAHA subprocess example.

## 7. Fit with our current code (summary)

- ✅ Electron main exists (`electron/main.js`, JS not TS — Phase 2 files should be `.js`
  equivalents; the prompt's `.ts` paths don't match this repo).
- ✅ Backend already listens on 4711 and has a raw-body webhook receiver pattern with
  timing-safe HMAC verification (SHA256 for Meta; WAHA needs SHA512 — same pattern).
- ✅ `whatsapp_web` channel type placeholder exists and is refused with 503 today —
  WAHA fills it without touching Cloud API paths.
- ✅ Dashboard already has a WhatsApp page (`renderWhatsapp`) where QR/status can live.
- ⚠️ No `src/main/` TypeScript tree, no Express (custom `node:http` router in
  `server.js` — raw body is already available as `rawBody`, so no `express.raw` needed).
- ⚠️ Prompt constraint "don't touch `package.json` except extraResources" is noted;
  Phase 2 packaging decision may need owner exception (see §4.4).

## 8. Recommendation

**Integration is feasible, conditionally.** The bot-side contract is clean (one adapter
in, one branch out). The two gating unknowns are packaging (how WAHA runs without Docker
on end-user machines) and licensing (redistribution). Recommended Phase 2 order:

1. **Spike (go/no-go)**: run WAHA as a plain Node subprocess from a temp dir (clone core
   or npm), verify `/ping`, session create + QR, one inbound message → webhook → our
   `handleInbound`, reply via `/api/sendText`. Measure idle RSS for 1h (NOWEB vs WEBJS).
2. If spike passes: manager (spawn/health/session/QR/stop), webhook route
   `POST /webhooks/waha` (HMAC-SHA512, 200-fast, dedupe), `whatsapp_web` send branch,
   IPC + QR/status UI in the existing WhatsApp page, graceful port-in-use handling.
3. Policy guardrail: WAHA channel replies only; no marketing initiation via WAHA.

**Awaiting owner approval to proceed to Phase 2.**
