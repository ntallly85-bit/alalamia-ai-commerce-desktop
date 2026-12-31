'use strict';

const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');

const KINDS = Object.freeze({
  contacts: { table: 'android_contacts', id: 'contactId', columns: ['display_name', 'phone_number', 'normalized_phone', 'contact_updated_at'] },
  messages: { table: 'android_messages', id: 'messageId', columns: ['thread_id', 'address', 'person_name', 'body', 'message_type', 'message_timestamp', 'read_state'] },
  calls: { table: 'android_calls', id: 'callId', columns: ['phone_number', 'person_name', 'call_type', 'duration_seconds', 'call_timestamp'] },
  notifications: { table: 'android_notifications', id: 'notificationId', columns: ['package_name', 'app_name', 'title', 'text', 'notification_timestamp'] },
  whatsappNotifications: { table: 'android_notifications', id: 'notificationId', columns: ['package_name', 'source', 'sender', 'title', 'text', 'notification_timestamp', 'group_key', 'is_message', 'preview_available', 'fingerprint'], whatsappOnly: true }
});

function createAndroidDataService({ db, logs, events, jeebPayments }) {
  function device(deviceId) {
    const row = db.get('SELECT id, device_uuid, device_name, status, approval_status FROM android_devices WHERE id = ?', [Number(deviceId)]);
    if (!row) throw notFound('جهاز Android غير موجود');
    return row;
  }

  function clean(value, max = 20000) {
    if (value === null || value === undefined) return null;
    return String(value).slice(0, max);
  }

  function listInput(value, kind) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 500) throw badRequest(`دفعة ${kind} غير صالحة`);
    return value;
  }

  function ingest(deviceSession, payload = {}) {
    const current = device(deviceSession.deviceId);
    if (current.status !== 'active' || current.approval_status !== 'approved') throw badRequest('الجهاز غير معتمد للمزامنة');
    const result = { contacts: 0, messages: 0, calls: 0, notifications: 0, whatsappNotifications: 0, duplicates: 0 };
    const timestamp = now();
    const jeebOutcomes = [];

    for (const [kind, spec] of Object.entries(KINDS)) {
      for (const item of listInput(payload[kind], kind)) {
        const sourceId = clean(item?.[spec.id], 180)?.trim();
        if (!sourceId) throw badRequest(`معرّف مصدر مطلوب في ${kind}`);
        if (spec.whatsappOnly && !['com.whatsapp', 'com.whatsapp.w4b'].includes(String(item?.packageName || item?.package_name || ''))) {
          throw badRequest('إشعار WhatsApp يجب أن يأتي من حزمة WhatsApp المسموح بها');
        }
        const values = spec.columns.map((column) => {
          const value = item?.[camel(column)] ?? item?.[column];
          return ['is_message', 'preview_available'].includes(column) ? (value ? 1 : 0) : clean(value);
        });
        let exists = db.get(`SELECT id FROM ${spec.table} WHERE device_id = ? AND source_id = ?`, [current.id, sourceId]);
        if (!exists && kind === 'contacts') {
          const digits = String(values[2] || values[1] || '').replace(/\D+/g, '');
          if (digits.length >= 6) {
            exists = db.get('SELECT id FROM android_contacts WHERE device_id = ? AND (normalized_phone = ? OR REPLACE(REPLACE(REPLACE(phone_number, "+", ""), " ", ""), "-", "") = ?)', [current.id, digits, digits]);
          }
        }
        if (exists) {
          const assignments = spec.columns.map((column) => `${column} = ?`).join(', ');
          db.run(`UPDATE ${spec.table} SET ${assignments}, updated_at = ? WHERE id = ?`, [...values, timestamp, exists.id]);
          result.duplicates += 1;
        } else {
          const columns = ['device_id', 'source_id', ...spec.columns, 'created_at', 'updated_at'];
          const placeholders = columns.map(() => '?').join(',');
          db.run(`INSERT INTO ${spec.table} (${columns.join(',')}) VALUES (${placeholders})`, [current.id, sourceId, ...values, timestamp, timestamp]);
          result[kind] += 1;
          // Jeeb payment-arrival detection runs only for newly inserted
          // notifications, so re-syncs/duplicates never re-trigger a payment.
          if (jeebPayments && (kind === 'notifications' || kind === 'whatsappNotifications')) {
            try {
              const byColumn = Object.fromEntries(spec.columns.map((column, index) => [column, values[index]]));
              const outcome = jeebPayments.handleNotification({
                packageName: byColumn.package_name,
                appName: byColumn.app_name,
                title: byColumn.title,
                text: byColumn.text
              });
              Promise.resolve(outcome).then((resolved) => {
                if (resolved?.outcome && resolved.outcome !== 'ignored_not_jeeb') jeebOutcomes.push(resolved);
              }).catch((error) => logs?.warn?.('jeeb_payments', 'فشل معالجة إشعار جيب', { error: error.message }));
            } catch (error) {
              logs?.warn?.('jeeb_payments', 'فشل معالجة إشعار جيب', { error: error.message });
            }
          }
          // Jaib SMS: only newly inserted messages whose sender ID is Jaib.
          // Duplicates/re-syncs never re-trigger a payment confirmation.
          if (jeebPayments && kind === 'messages' && typeof jeebPayments.handleSms === 'function') {
            try {
              const byColumn = Object.fromEntries(spec.columns.map((column, index) => [column, values[index]]));
              const outcome = jeebPayments.handleSms({ sender: byColumn.address, address: byColumn.address, body: byColumn.body });
              Promise.resolve(outcome).then((resolved) => {
                if (resolved?.outcome && resolved.outcome !== 'ignored_not_jaib_sms') jeebOutcomes.push(resolved);
              }).catch((error) => logs?.warn?.('jeeb_payments', 'فشل معالجة SMS جيب', { error: error.message }));
            } catch (error) {
              logs?.warn?.('jeeb_payments', 'فشل معالجة SMS جيب', { error: error.message });
            }
          }
        }
      }
    }
    db.run('UPDATE android_devices SET last_sync_at = ?, updated_at = ? WHERE id = ?', [timestamp, timestamp, current.id]);
    logs?.info('android_data', 'استقبال دفعة بيانات Android', { deviceId: current.id, counts: result });
    events?.emit('android.data.synced', { deviceId: current.id, counts: result });
    return { accepted: true, ...result, syncedAt: timestamp, jeeb: jeebOutcomes };
  }

  // مفاتيح التكرار: الهاتف لجهات الاتصال، ومحتوى العنصر للبقية.
  const DEDUPE_KEYS = {
    contacts: (row) => {
      const digits = String(row.normalized_phone || row.phone_number || '').replace(/\D+/g, '');
      return digits.length >= 6 ? `phone:${digits}` : null;
    },
    messages: (row) => [row.thread_id, String(row.address || '').replace(/\D+/g, ''), row.message_timestamp, row.body].join('|'),
    calls: (row) => [String(row.phone_number || '').replace(/\D+/g, ''), row.call_timestamp, row.call_type].join('|'),
    notifications: (row) => [row.package_name, row.notification_timestamp, row.title, row.text].join('|')
  };

  function dedupe({ kind = 'all', scope = 'all', dryRun = false } = {}) {
    if (!['all', ...Object.keys(DEDUPE_KEYS)].includes(kind)) throw badRequest('نوع بيانات غير معروف');
    if (!['all', 'device'].includes(scope)) throw badRequest('نطاق غير معروف');
    const kinds = kind === 'all' ? Object.keys(DEDUPE_KEYS) : [kind];
    const report = { scope, dryRun, kinds: {}, removedTotal: 0 };
    for (const current of kinds) {
      const spec = KINDS[current];
      const keyOf = DEDUPE_KEYS[current];
      const rows = db.all(`SELECT id, device_id, created_at, updated_at, ${spec.columns.join(', ')} FROM ${spec.table} ORDER BY id ASC`);
      const groups = new Map();
      for (const row of rows) {
        const key = keyOf(row);
        if (!key) continue;
        const full = scope === 'device' ? `d${row.device_id}:${key}` : key;
        if (!groups.has(full)) groups.set(full, []);
        groups.get(full).push(row);
      }
      const removeIds = [];
      for (const group of groups.values()) {
        if (group.length < 2) continue;
        group.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')) || b.id - a.id);
        for (const extra of group.slice(1)) removeIds.push(extra.id);
      }
      if (!dryRun && removeIds.length) {
        for (let index = 0; index < removeIds.length; index += 400) {
          const chunk = removeIds.slice(index, index + 400);
          db.run(`DELETE FROM ${spec.table} WHERE id IN (${chunk.map(() => '?').join(',')})`, chunk);
        }
      }
      report.kinds[current] = { scanned: rows.length, groups: groups.size, removed: removeIds.length };
      report.removedTotal += removeIds.length;
    }
    if (!dryRun && report.removedTotal) {
      logs?.info('android_data', 'حذف بيانات Android مكررة', report);
      events?.emit('android.data.deduped', report);
    }
    return report;
  }

  function mapRow(row, kind) {
    const common = { id: row.id, deviceId: row.device_id, sourceId: row.source_id, createdAt: row.created_at, updatedAt: row.updated_at };
    if (kind === 'contacts') return { ...common, name: row.display_name, phone: row.phone_number, normalizedPhone: row.normalized_phone, contactUpdatedAt: row.contact_updated_at };
    if (kind === 'messages') return { ...common, threadId: row.thread_id, address: row.address, personName: row.person_name, body: row.body, type: row.message_type, timestamp: row.message_timestamp, read: row.read_state };
    if (kind === 'calls') return { ...common, phone: row.phone_number, personName: row.person_name, type: row.call_type, durationSeconds: row.duration_seconds, timestamp: row.call_timestamp };
    return { ...common, packageName: row.package_name, appName: row.app_name, source: row.source || null, sender: row.sender || null, title: row.title, text: row.text, timestamp: row.notification_timestamp, groupKey: row.group_key || null, isMessage: Boolean(row.is_message), previewAvailable: Boolean(row.preview_available), fingerprint: row.fingerprint || null };
  }

  function list(kind, options = {}) {
    const spec = KINDS[kind];
    if (!spec) throw badRequest('نوع بيانات غير معروف');
    const limit = Math.min(200, Math.max(1, Number(options.limit) || 100));
    const params = [];
    const where = [];
    if (options.deviceId) { where.push('d.id = ?'); params.push(Number(options.deviceId)); }
    if (options.query) {
      const q = `%${String(options.query).slice(0, 100)}%`;
      const fields = kind === 'contacts' ? ['display_name', 'phone_number'] : kind === 'messages' ? ['address', 'person_name', 'body'] : kind === 'calls' ? ['phone_number', 'person_name'] : ['package_name', 'app_name', 'title', 'text'];
      where.push(`(${fields.map((field) => `t.${field} LIKE ?`).join(' OR ')})`);
      fields.forEach(() => params.push(q));
    }
    const rows = db.all(`SELECT t.*, d.device_name FROM ${spec.table} t JOIN android_devices d ON d.id = t.device_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY t.${kind === 'contacts' ? 'display_name' : kind === 'messages' || kind === 'calls' || kind === 'notifications' ? 'id' : 'id'} DESC LIMIT ?`, [...params, limit]);
    return { items: rows.map((row) => ({ ...mapRow(row, kind), deviceName: row.device_name })), total: rows.length };
  }

  function summary() {
    const devices = db.all('SELECT id, device_name AS deviceName, status, approval_status AS approvalStatus, last_seen_at AS lastSeenAt, last_sync_at AS lastSyncAt FROM android_devices ORDER BY id DESC');
    return { devices: devices.map((item) => ({ ...item, contacts: count('android_contacts', item.id), messages: count('android_messages', item.id), calls: count('android_calls', item.id), notifications: count('android_notifications', item.id) })), totals: Object.fromEntries(Object.keys(KINDS).map((kind) => [kind, count(KINDS[kind].table)])) };
  }

  function count(table, deviceId = null) {
    return db.get(`SELECT COUNT(*) AS n FROM ${table}${deviceId ? ' WHERE device_id = ?' : ''}`, deviceId ? [Number(deviceId)] : [])?.n || 0;
  }

  return { ingest, list, summary, dedupe };
}

function camel(value) {
  return String(value).replace(/_([a-z])/g, (_, char) => char.toUpperCase());
}

module.exports = { createAndroidDataService };
