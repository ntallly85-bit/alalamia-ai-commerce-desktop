#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [ ! -d release/AlalamiaAI-win32-x64 ]; then
  echo "Run npm run package:win first"
  exit 1
fi
makensis installer/installer.nsi
echo "Installer built in release/"
