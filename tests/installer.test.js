'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const pkg = require('../package.json');
const script = fs.readFileSync(path.join(root, 'installer', 'installer.nsi'), 'utf8');

test('installer: upgrades the existing installation in place', () => {
  assert.match(script, new RegExp(`!define VERSION "${pkg.version.replace(/\./g, '\\.')}"`));
  assert.match(script, /!define APP_ID "AlalamiaAI"/);
  assert.match(script, /InstallDirRegKey HKLM "\$\{INSTALL_KEY\}" "InstallDir"/);
  assert.match(script, /Uninstall\\\$\{APP_ID\}/);
  assert.match(script, /SetOverwrite on/);
});

test('installer: closes the running old version before replacing files', () => {
  assert.match(script, /taskkill\.exe" \/IM "\$\{APP_EXE\}"/);
  assert.match(script, /taskkill\.exe" \/F \/IM "\$\{APP_EXE\}"/);
  assert.match(script, /IfFileExists "\$INSTDIR\\Uninstall\.exe" 0 no_previous/);
  assert.match(script, /ExecWait '"\$INSTDIR\\Uninstall\.exe" \/S _\?=\$INSTDIR'/);
});

test('installer: reuses the same shortcuts and uninstall identity', () => {
  for (const line of [
    'CreateShortCut "$SMPROGRAMS\\${APP_DIR}\\${APP_NAME}.lnk"',
    'CreateShortCut "$SMPROGRAMS\\${APP_DIR}\\Uninstall.lnk"',
    'CreateShortCut "$DESKTOP\\${APP_NAME}.lnk"',
    'WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"'
  ]) {
    assert.ok(script.includes(line), `missing ${line}`);
  }
});
