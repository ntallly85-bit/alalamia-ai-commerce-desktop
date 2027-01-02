'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const { createChannelsService } = require('../src/backend/services/channels');
const {
  createWhatsAppNumbersService,
  normalizeProfile,
  promptOverlay,
  buildListMessage,
  menuIntentForText,
  isWithinCustomerServiceWindow,
  SERVICE_KEYS
} = require('../src/backend/services/whatsapp-numbers');

const quietLogs = { info() {}, warn() {}, error() {} };

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-numbers-'));
  const db = await new Database(dir).init();
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const channels = createChannelsService({ db, key: null, logs: quietLogs, events: { emit() {} } });
  const numbers = createWhatsAppNumbersService({ channels, logs: quietLogs, db });
  return { db, channels, numbers };
}

function cloudChannel(channels, phoneNumberId = '1234567890') {
  return channels.createChannel({
    name: 'رقم المبيعات',
    type: 'whatsapp_cloud',
    status: 'active',
    config: {
      whatsappBusinessAccountId: 'WABA1',
      phoneNumberId,
      displayPhoneNumber: '967777255617',
      accessToken: 'test-token',
      verifyToken: 'verify-1',
      appSecret: 'secret-1'
    }
  });
}

test('default profile is general with all services and full menu', async (t) => {
  const { numbers } = await fixture(t);
  const profile = normalizeProfile({});
  assert.equal(profile.mode, 'general');
  assert.deepEqual(profile.services, [...SERVICE_KEYS]);
  assert.equal(profile.menu.length, 10);
  assert.equal(promptOverlay(profile), '');
  assert.ok(buildListMessage(profile));
  assert.equal(numbers.serviceKeys.length, 12);
});

test('custom profile limits services, persona and menu; overlay enters bot prompt', async (t) => {
  const profile = normalizeProfile({
    mode: 'custom',
    welcomeText: 'أهلًا بك في فرع المبيعات',
    persona: { dialect: 'يمنية', tone: 'ودود', customerRules: 'ركز على العروض' },
    services: ['products', 'new_order', 'employee'],
    menu: [
      { key: 'employee', title: 'موظف بشري', enabled: true },
      { key: 'products', title: 'المنتجات', enabled: true },
      { key: 'returns', title: 'الاسترجاع', enabled: true }
    ]
  });
  assert.deepEqual(profile.services, ['products', 'new_order', 'employee']);
  const overlay = promptOverlay(profile);
  assert.match(overlay, /يمنية/);
  assert.match(overlay, /فرع المبيعات/);
  assert.match(overlay, /المنتجات والأسعار/);
  assert.match(overlay, /لا تقدم أي خدمة خارج قائمة خدمات هذا الرقم/);
  const list = buildListMessage(profile);
  const rows = list.interactive.action.sections[0].rows;
  // returns is in the menu but not in allowed services -> excluded
  assert.deepEqual(rows.map((r) => r.id), ['employee', 'products']);
  assert.equal(menuIntentForText('employee', profile), 'employee');
  assert.equal(menuIntentForText('المنتجات', profile), 'products');
  assert.equal(menuIntentForText('سؤال حر عن الشحن', profile), null);
});

test('switching general/custom per number persists without dropping Meta secrets', async (t) => {
  const { channels, numbers } = await fixture(t);
  const channel = cloudChannel(channels);
  assert.equal(numbers.getNumber(channel.id).profile.mode, 'general');
  const updated = numbers.updateNumberProfile(channel.id, {
    mode: 'custom',
    services: ['products', 'employee'],
    welcomeText: 'مرحبًا من الرقم المخصص',
    persona: { dialect: 'يمنية' }
  });
  assert.equal(updated.profile.mode, 'custom');
  assert.deepEqual(updated.profile.services, ['products', 'employee']);
  const withSecrets = channels.getChannel(channel.id, { includeSecrets: true });
  assert.equal(withSecrets.config.accessToken, 'test-token');
  assert.equal(withSecrets.config.phoneNumberId, '1234567890');
  const back = numbers.updateNumberProfile(channel.id, { mode: 'general' });
  assert.equal(back.profile.mode, 'general');
  assert.deepEqual(back.profile.services, [...SERVICE_KEYS]);
  assert.equal(channels.getChannel(channel.id, { includeSecrets: true }).config.accessToken, 'test-token');
});

test('listNumbers shows every whatsapp_cloud number ready to link later', async (t) => {
  const { channels, numbers } = await fixture(t);
  cloudChannel(channels, '111');
  cloudChannel(channels, '222');
  channels.createChannel({ name: 'يدوي', type: 'manual', config: {} });
  const list = numbers.listNumbers();
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((n) => n.phoneNumberId), ['111', '222']);
});

test('customer-service window is 24h from the last inbound message', () => {
  const now = Date.parse('2027-01-01T12:00:00Z');
  assert.equal(isWithinCustomerServiceWindow('2027-01-01T11:00:00Z', now), true);
  assert.equal(isWithinCustomerServiceWindow('2026-12-31T11:59:00Z', now), false);
  assert.equal(isWithinCustomerServiceWindow(null, now), false);
  assert.equal(isWithinCustomerServiceWindow('not-a-date', now), false);
});

test('invalid custom menu/service input is rejected', async (t) => {
  const { channels, numbers } = await fixture(t);
  const channel = cloudChannel(channels);
  assert.throws(
    () => numbers.updateNumberProfile(channel.id, { mode: 'custom', menu: [{ key: 'unknown_service' }] }),
    /غير معروف/
  );
  assert.throws(() => normalizeProfile({ mode: 'custom', services: 'products' }), /مصفوفة/);
});

test('owner numeric menu 1-10 and 0 main menu map to visible rows', () => {
  const profile = normalizeProfile({});
  assert.equal(menuIntentForText('1', profile), 'products');
  assert.equal(menuIntentForText('2', profile), 'order_tracking');
  assert.equal(menuIntentForText('3', profile), 'shipping');
  assert.equal(menuIntentForText('9', profile), 'about_store');
  assert.equal(menuIntentForText('10', profile), 'employee');
  assert.equal(menuIntentForText('١٠', profile), 'employee');
  assert.equal(menuIntentForText('0', profile), 'main_menu');
  assert.equal(menuIntentForText('القائمة الرئيسية', profile), 'main_menu');
  // Arabic-Indic digits
  assert.equal(menuIntentForText('٣', profile), 'shipping');
  // free text is never forced into the menu
  assert.equal(menuIntentForText('سؤال حر عن الشحن', profile), null);
  assert.equal(menuIntentForText('أريد عسلًا', profile), null);
});

test('department contacts text shows owner numbers for sales/delivery/wholesale only', () => {
  const { departmentContactsText, DEFAULT_DEPARTMENTS } = require('../src/backend/services/whatsapp-numbers');
  const text = departmentContactsText();
  assert.match(text, /المبيعات: \+967778881199/);
  assert.match(text, /التوصيل: \+967781899911/);
  assert.match(text, /مبيعات الجملة: \+967771277221/);
  assert.doesNotMatch(text, /الدعم الفني/);
  assert.equal(departmentContactsText({}), '');
  assert.equal(DEFAULT_DEPARTMENTS.sales, '+967778881199');
});

test('departments default to owner numbers and persist via settings', async (t) => {
  const { numbers } = await fixture(t);
  const d0 = numbers.getDepartments();
  assert.equal(d0.sales, '+967778881199');
  assert.equal(d0.delivery, '+967781899911');
  assert.equal(d0.wholesale, '+967771277221');
  const d1 = numbers.updateDepartments({ support: '967700000000' });
  assert.equal(d1.support, '+967700000000');
  assert.equal(numbers.getDepartments().support, '+967700000000');
  assert.throws(() => numbers.updateDepartments({ sales: '123' }), /غير صالح/);
});

test('department classification routes wholesale/delivery/support/sales', () => {
  const { classifyDepartment } = require('../src/backend/services/whatsapp-numbers');
  assert.equal(classifyDepartment('أريد أسعار الجملة'), 'wholesale');
  assert.equal(classifyDepartment('أين وصل الطلب والتوصيل؟'), 'delivery');
  assert.equal(classifyDepartment('مشكلة تقنية في التطبيق'), 'support');
  assert.equal(classifyDepartment('أريد عسلًا'), 'sales');
});

test('new menu services validate and appear in list payload', () => {
  const profile = normalizeProfile({ mode: 'custom', services: ['shipping','offers','loyalty','sales_assistant','about_store'], menu: [{key:'shipping'},{key:'offers'},{key:'loyalty'},{key:'sales_assistant'},{key:'about_store'}] });
  const list = buildListMessage(profile);
  assert.deepEqual(list.interactive.action.sections[0].rows.map((r) => r.id), ['shipping','offers','loyalty','sales_assistant','about_store']);
});
