'use strict';

const path = require('path');
const fs = require('fs');
const { packager } = require('@electron/packager');

const root = path.join(__dirname, '..');
const out = path.join(root, 'release');
const pkg = require(path.join(root, 'package.json'));

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const appPaths = await packager({
    dir: root,
    name: 'AlalamiaAI',
    platform: 'win32',
    arch: 'x64',
    out,
    overwrite: true,
    asar: true,
    prune: true,
    appVersion: pkg.version,
    icon: path.join(root, 'installer', 'icon.ico'),
    ignore: [
      /^\/release($|\/)/, /^\/data($|\/)/, /^\/backups($|\/)/, /^\/\.git($|\/)/,
      /^\/tests($|\/)/, /^\/docs($|\/)/, /^\/bridge($|\/)/, /^\/research($|\/)/
    ],
    win32metadata: {
      CompanyName: 'Alalamia',
      FileDescription: 'Alalamia AI Commerce System',
      ProductName: 'Alalamia AI Commerce System',
      InternalName: 'AlalamiaAI',
      OriginalFilename: 'AlalamiaAI.exe',
      LegalCopyright: 'Alalamia'
    }
  });
  console.log('Packaged:', appPaths.map((p) => path.relative(root, p)).join(', '));
}

main().catch((error) => {
  console.error('Packaging failed:', error);
  process.exit(1);
});
