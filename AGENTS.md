# AGENTS.md

## Commands

- `npm test` — Node unit/integration tests (`tests/*.test.js`).
- `npm run test:e2e` — Playwright dashboard test; uses system Chromium if present, otherwise Playwright's bundled browser.
- `npm run test:bridge` — PHP bridge tests (skips when PHP is unavailable).
- `npm run server` — backend only on `127.0.0.1:4711`.
- `npm run package:win` / `npm run build:installer` — Windows artifacts in `release/`.
- `npm run release:checksums` — writes `release/SHA256SUMS.txt`.

## Invariants

- The backend binds `127.0.0.1` by default. Network exposure requires explicit `ALALAMIA_HOST`.
- `config/default.json` is lower precedence than `data/config.json`, which is lower than environment variables. Legacy `0.0.0.0` local configs are rewritten to `127.0.0.1` on load.
- Channel secrets (WhatsApp tokens/secrets, AI keys) are encrypted with the machine key in `data/.machine.key`; never log or return them.
- Backups are ZIP files containing `manifest.json` and `database.json` with SHA-256. Restore verifies the hash before changing data, runs in one transaction, and clears auth sessions.
- Backup excludes `sessions`, `android_device_sessions`, `backups`, and `schema_migrations`.
- TOTP setup requires the current password; all TOTP mutations are rate-limited.
- Dashboard responses carry CSP and security headers; keep them in `src/backend/server.js`.

## Tests

- Use Node's built-in `node:test` and `node:assert`; no test framework dependency.
- E2E test must not rely on a downloaded browser in the sandbox; keep the system-Chromium fallback in `tests/e2e/dashboard.e2e.test.js`.
- `npm audit --omit=dev` must stay clean. Electron 33 has dev/runtime advisories pending a tested upgrade; track it in `KNOWN_ISSUES.md`.
