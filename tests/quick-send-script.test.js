'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { parseArgs } = require('../scripts/quick-send-test');

test('سكربت اختبار الإرسال السريع يتحقق من المدخلات', () => {
  assert.throws(() => parseArgs([]), /--device مطلوب/);
  assert.throws(() => parseArgs(['--device=8']), /--phone مطلوب/);
  assert.throws(() => parseArgs(['--device=8', '--phone=777255617', '--mode=bad']), /--mode/);
  assert.throws(() => parseArgs(['--nope=1']), /خيار غير معروف/);
  const options = parseArgs(['--device=8', '--phone=777255617', '--message=مرحبا', '--password=x']);
  assert.equal(options.device, 8);
  assert.equal(options.phone, '777255617');
  assert.equal(options.message, 'مرحبا');
  assert.equal(options.mode, 'live');
});
