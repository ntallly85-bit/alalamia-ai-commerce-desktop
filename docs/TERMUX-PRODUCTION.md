# Termux Production Profile (Phase 4 Task 1)

Termux is a **headless services host**: API/backend only, no Electron UI.
The Electron desktop app stays on Windows; Termux runs the same Node backend
with a lighter profile so it fits a resource-constrained ARM64 device.

## Enable

```bash
ALALAMIA_PROFILE=termux node src/backend/index.js   # via the app's start entry
```

`config/termux-production.json` is applied **only** when
`ALALAMIA_PROFILE=termux` (see `src/backend/config.js`). Windows/Linux/
production defaults are never modified by the profile.

## What the profile changes

- Polling slowed (task poll 15s, bridge health 300s with 1800s backoff cap)
- Log retention 7 days, backup keep 3
- Resource guards: capped flushes (1 MiB/cycle), lazy loading, non-essential
  services disabled by default (Meta Ads, Conversions API, external AI
  providers), no large models, no paid services required
- FCM forced to `dry_run` with `allowLive: false` regardless of local config

## Documented run commands

```bash
# On the Termux device:
pkg install nodejs git
git clone <repo> && cd alalamia-ai-commerce-desktop
npm ci --omit=dev
ALALAMIA_PROFILE=termux npm test        # validate before first live run
# Start the backend headless (entry used by the desktop app):
ALALAMIA_PROFILE=termux node -e "require('./src/backend').start({backgroundEnabled:true})"
# Health: curl http://127.0.0.1:4711/health
```

## Validation status — honest report

- **Verified here (Linux sandbox):** profile loads only when selected,
  guards present, FCM dry-run enforced, existing environments unaffected
  (`tests/phase4-ops.test.js`).
- **NOT verified:** a real Termux ARM64 session. No Termux device exists in
  this environment, so on-device behavior (ARM64 native modules for sql.js,
  battery/Doze restrictions, `termux-wake-lock`) remains **untested** and
  must be validated on the owner's device before production use. The
  separate `scripts/termux-worker.js` is a signed-command worker (no DB,
  allowlisted capabilities only) and is unaffected by this profile.
