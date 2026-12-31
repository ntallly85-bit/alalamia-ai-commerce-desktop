#!/usr/bin/env bash
# Install WAHA (WhatsApp HTTP API, NOWEB engine) next to this repo so the
# dashboard QR pairing works headless (Termux) and under Electron alike.
#
# What it does:
#   1. Clones devlikeapro/waha (pinned shallow) into <repo>/waha if absent.
#   2. Installs deps with Corepack Yarn 4 (project packageManager) and builds.
#   3. Verifies dist/main.js exists. Nothing is started here; the app's
#      backend WAHA manager spawns it on demand (POST /api/waha/ensure).
#
# Requirements: git, Node >= 20 (verified on Node 22), network access.
# NOWEB needs no Chromium — suitable for Termux/ARM64.
# License: WAHA is MIT (see waha/LICENSE after clone); review before
# redistributing packaged builds.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WAHA_DIR="${ALALAMIA_WAHA_DIR:-$ROOT/waha}"
WAHA_REPO="${ALALAMIA_WAHA_REPO:-https://github.com/devlikeapro/waha.git}"

command -v git >/dev/null || { echo "git is required" >&2; exit 1; }
command -v node >/dev/null || { echo "node is required" >&2; exit 1; }
command -v corepack >/dev/null || { echo "corepack is required (bundled with Node >= 16.9)" >&2; exit 1; }

if [ ! -f "$WAHA_DIR/dist/main.js" ]; then
  if [ ! -d "$WAHA_DIR/.git" ]; then
    echo "==> Cloning WAHA into $WAHA_DIR"
    git clone --depth 1 "$WAHA_REPO" "$WAHA_DIR"
  fi
  echo "==> Installing WAHA dependencies (Corepack Yarn 4)"
  (cd "$WAHA_DIR" && corepack yarn install)
  echo "==> Building WAHA (nest build)"
  (cd "$WAHA_DIR" && corepack yarn build)
fi

[ -f "$WAHA_DIR/dist/main.js" ] || { echo "Build failed: $WAHA_DIR/dist/main.js missing" >&2; exit 1; }
[ -d "$WAHA_DIR/node_modules" ] || { echo "Dependencies missing: $WAHA_DIR/node_modules" >&2; exit 1; }

echo "==> WAHA ready at $WAHA_DIR (engine NOWEB, session state under $WAHA_DIR/.sessions)"
echo "    Start pairing from the dashboard: WhatsApp tab -> WAHA card -> تشغيل/فحص WAHA,"
echo "    then scan the QR with the phone number you want linked (reply-only)."
