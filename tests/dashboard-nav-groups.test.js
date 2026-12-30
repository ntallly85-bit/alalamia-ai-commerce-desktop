'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '../src/dashboard/index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '../src/dashboard/styles.css'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '../src/dashboard/app.js'), 'utf8');

const navBlock = html.slice(html.indexOf('<nav id="nav">'), html.indexOf('</nav>'));
const groupChunks = navBlock.split(/<div class="nav-group"/).slice(1);

function viewsOf(chunk) {
  return [...chunk.matchAll(/data-view="([a-z0-9-]+)"/g)].map((match) => match[1]);
}

test('كل صفحة في اللوحة الجانبية داخل مجموعة فرعية واحدة فقط', () => {
  const all = groupChunks.flatMap(viewsOf);
  assert.ok(all.length >= 29, `عدد الصفحات ${all.length}`);
  assert.equal(new Set(all).size, all.length, 'لا تُكرَّر صفحة في أكثر من مجموعة');
  const loose = navBlock.split(/<div class="nav-group"/)[0];
  assert.equal(viewsOf(loose).length, 0, 'لا توجد صفحة خارج المجموعات');
});

test('كل مجموعة لها معرف فريد ورأس قابل للطي يربطها بمحتواها', () => {
  const ids = groupChunks.map((chunk) => chunk.match(/data-group="([a-z0-9-]+)"/)[1]);
  assert.equal(new Set(ids).size, ids.length, 'معرفات المجموعات فريدة');
  for (const [index, chunk] of groupChunks.entries()) {
    const id = ids[index];
    assert.match(chunk, new RegExp(`aria-controls="nav-group-${id}"`), `المجموعة ${id} تربط رأسها بمحتواها`);
    assert.match(chunk, new RegExp(`id="nav-group-${id}"`), `المجموعة ${id} لها حاوية`);
    assert.match(chunk, /class="nav-group-toggle" type="button" aria-expanded="(true|false)"/, `رأس ${id} زر وصول`);
  }
  assert.match(navBlock, /data-group="overview" data-open="true"/, 'تبدأ القائمة بمجموعة مفتوحة');
});

test('كل صفحة لها عنوان ومُصيّر في app.js', () => {
  const titles = app.slice(app.indexOf('const TITLES = {'), app.indexOf('function hasPerm'));
  const renderers = app.slice(app.indexOf('const RENDERERS = {'));
  for (const view of groupChunks.flatMap(viewsOf)) {
    assert.ok(titles.includes(`'${view}':`) || titles.includes(`${view}:`), `عنوان مفقود للصفحة ${view}`);
    assert.ok(renderers.includes(`'${view}':`) || renderers.includes(`${view}:`), `مُصيّر مفقود للصفحة ${view}`);
  }
});

test('الصلاحيات محفوظة لكل صفحة تحتاجها', () => {
  const perms = [...navBlock.matchAll(/data-view="([a-z0-9-]+)"[^>]*data-perm="([a-z_.]+)"/g)];
  assert.ok(perms.length >= 20, `صفحات بصلاحيات: ${perms.length}`);
  for (const [, view, perm] of perms) assert.match(perm, /^[a-z_]+\.[a-z_]+$/, `صلاحية ${view} بصيغة صحيحة`);
});

test('حالة الطي تُحفظ وتُستعاد وتبقى الصفحة النشطة ظاهرة', () => {
  assert.match(app, /const NAV_GROUPS_KEY = 'alalamia\.nav\.groups'/, 'مفتاح تخزين حالة المجموعات');
  assert.match(app, /function initNavGroups\(\)/, 'تهيئة المجموعات');
  assert.match(app, /function revealNavGroup\(view\)/, 'فتح مجموعة الصفحة النشطة');
  assert.match(app, /localStorage\.setItem\(NAV_GROUPS_KEY/, 'حفظ الحالة');
  const navigateBody = app.slice(app.indexOf('async function navigate(view)'), app.indexOf('function orderStatusLabel'));
  assert.match(navigateBody, /revealNavGroup\(view\)/, 'التنقل يفتح مجموعة الصفحة');
});

test('البحث يخفي غير المطابق ويُظهر المجموعات الفارغة', () => {
  assert.match(html, /id="nav-search"/, 'حقل البحث موجود');
  assert.match(app, /function syncNavVisibility\(\)/, 'دالة المزامنة');
  assert.match(app, /classList\.toggle\('nav-filtered'/, 'تصفية الصفحات');
  assert.match(app, /group\.classList\.toggle\('hidden'/, 'إخفاء المجموعات الفارغة');
  assert.match(css, /\.nav-filtered \{ display: none !important; \}/, 'قاعدة إخفاء الصفحات المصفّاة');
});

test('أنماط الطي والإظهار موجودة في CSS', () => {
  assert.match(css, /\.nav-group\[data-open="false"\] \.nav-group-items \{ display: none; \}/);
  assert.match(css, /\.nav-group\[data-open="true"\] \.nav-group-chevron/);
  assert.match(css, /\.nav-group-toggle:focus-visible/);
  assert.match(css, /\.nav-group-items \{ display: grid; gap: 2px; margin: 0 18px 4px 0;/);
  assert.match(css, /\.nav-group-items \.nav-item \{ padding-right: 10px;/);
});
