'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const releaseDir = path.join(__dirname, '..', 'release');
if (!fs.existsSync(releaseDir)) {
  console.error('release/ غير موجود. شغّل npm run package:win أو build:installer أولًا.');
  process.exit(1);
}

const files = fs.readdirSync(releaseDir)
  .filter((name) => /\.(exe|msi|zip)$/i.test(name) && fs.statSync(path.join(releaseDir, name)).isFile())
  .sort();

if (!files.length) {
  console.error('لا توجد ملفات إصدار (.exe/.msi/.zip) في release/.');
  process.exit(1);
}

const lines = files.map((name) => {
  const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(releaseDir, name))).digest('hex');
  return `${hash}  ${name}`;
});
const out = path.join(releaseDir, 'SHA256SUMS.txt');
fs.writeFileSync(out, `${lines.join('\n')}\n`);
console.log(`تم إنشاء ${path.relative(process.cwd(), out)} لـ ${files.length} ملفًا.`);
