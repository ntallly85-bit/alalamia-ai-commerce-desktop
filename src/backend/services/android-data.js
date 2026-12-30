'use strict';

const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');

const KINDS = Object.freeze({
  contacts: { table: 'android_contacts', id: 'contactId', columns: ['display_name', 'phone_number', 'normalized_phone', 'contact_updated_at'] },
  messages: { table: 'android_messages', id: 'messageId', columns: ['thread_id', 'address', 'person_name', 'body', 'message_type', 'message_timestamp', 'read_state'] },
  calls: { table: 'android_calls', id: 'callId', columns: ['phone_number', 'person_name', 'call_type', 'duration_seconds', 'call_timestamp'] },
  notifications: { table: 'android_notifications', id: 'notificationId', columns: ['package_name', 'app_name', 'title', 'text', 'notification_timestamp', 'group_key', 'fingerprint'] },
  whatsappNotifications: { table: 'android_notifications', id: 'notificationId', columns: ['package_name', 'source', 'sender', 'title', 'text', 'notification_timestamp', 'group_key', 'is_message', 'preview_available', 'fingerprint'], whatsappOnly: true }
});

function createAndroidDataService({ db, logs, events }) {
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

    for (const [kind, spec] of Object.entries(KINDS)) {
      const isNotification = spec.table === 'android_notifications';
      for (const item of listInput(payload[kind], kind)) {
        const sourceId = clean(item?.[spec.id], 180)?.trim();
        if (!sourceId) throw badRequest(`معرّف مصدر مطلوب في ${kind}`);
        if (spec.whatsappOnly && !['com.whatsapp', 'com.whatsapp.w4b'].includes(String(item?.packageName || item?.package_name || ''))) {
          throw badRequest('إشعار WhatsApp يجب أن يأتي من حزمة WhatsApp المسموح بها');
        }
        const record = {};
        for (const column of spec.columns) {
          let value = item?.[camel(column)] ?? item?.[column];
          if (column === 'notification_timestamp') value = value ?? item?.arrivalTime ?? item?.arrival_time ?? null;
          record[column] = ['is_message', 'preview_available'].includes(column) ? (value ? 1 : 0) : clean(value);
        }
        if (isNotification) {
          record.fingerprint = notificationFingerprint({
            packageName: record.package_name,
            source: record.source,
            sender: record.sender,
            title: record.title,
            text: record.text,
            groupKey: record.group_key,
            timestamp: record.notification_timestamp
          });
        }
        const values = spec.columns.map((column) => record[column]);
        const exists = isNotification
          ? db.get(`SELECT id FROM ${spec.table} WHERE device_id = ? AND (fingerprint = ? OR source_id = ?)`, [current.id, record.fingerprint, sourceId])
          : db.get(`SELECT id FROM ${spec.table} WHERE device_id = ? AND source_id = ?`, [current.id, sourceId]);
        if (exists) {
          const assignments = spec.columns.map((column) => `${column} = ?`).join(', ');
          db.run(`UPDATE ${spec.table} SET ${assignments}, updated_at = ? WHERE id = ?`, [...values, timestamp, exists.id]);
          result.duplicates += 1;
        } else {
          const columns = ['device_id', 'source_id', ...spec.columns, 'created_at', 'updated_at'];
          const placeholders = columns.map(() => '?').join(',');
          db.run(`INSERT INTO ${spec.table} (${columns.join(',')}) VALUES (${placeholders})`, [current.id, sourceId, ...values, timestamp, timestamp]);
          result[kind] += 1;
        }
      }
    }
    db.run('UPDATE android_devices SET last_sync_at = ?, updated_at = ? WHERE id = ?', [timestamp, timestamp, current.id]);
    logs?.info('android_data', 'استقبال دفعة بيانات Android', { deviceId: current.id, counts: result });
    events?.emit('android.data.synced', { deviceId: current.id, counts: result });
    return { accepted: true, ...result, syncedAt: timestamp };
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
    const items = rows.map((row) => ({ ...mapRow(row, kind), deviceName: row.device_name }));
    const unique = options.deviceId ? items : dedupeItems(kind, items);
    return { items: unique, total: unique.length };
  }

  function uniqueCount(kind) {
    if (kind === 'contacts') return db.get(`SELECT COUNT(DISTINCT lower(trim(COALESCE(display_name,''))) || '|' || COALESCE(NULLIF(trim(normalized_phone),''), NULLIF(trim(phone_number),''), '')) AS n FROM android_contacts`)?.n || 0;
    if (kind === 'messages') return db.get(`SELECT COUNT(DISTINCT lower(trim(COALESCE(address,''))) || '|' || lower(trim(COALESCE(body,''))) || '|' || COALESCE(message_timestamp,'') || '|' || COALESCE(message_type,'')) AS n FROM android_messages`)?.n || 0;
    if (kind === 'calls') return db.get(`SELECT COUNT(DISTINCT lower(trim(COALESCE(phone_number,''))) || '|' || COALESCE(call_timestamp,'') || '|' || COALESCE(call_type,'') || '|' || COALESCE(duration_seconds,'')) AS n FROM android_calls`)?.n || 0;
    return db.get(`SELECT COUNT(DISTINCT COALESCE(NULLIF(fingerprint,''), lower(trim(COALESCE(package_name,''))) || '|' || lower(trim(COALESCE(source,''))) || '|' || lower(trim(COALESCE(sender,''))) || '|' || lower(trim(COALESCE(title,''))) || '|' || lower(trim(COALESCE(text,''))) || '|' || lower(trim(COALESCE(group_key,''))))) AS n FROM android_notifications`)?.n || 0;
  }

  function summary() {
    const devices = db.all('SELECT id, device_name AS deviceName, status, approval_status AS approvalStatus, last_seen_at AS lastSeenAt, last_sync_at AS lastSyncAt FROM android_devices ORDER BY id DESC');
    return { devices: devices.map((item) => ({ ...item, contacts: count('android_contacts', item.id), messages: count('android_messages', item.id), calls: count('android_calls', item.id), notifications: count('android_notifications', item.id) })), totals: Object.fromEntries(Object.keys(KINDS).map((kind) => [kind, uniqueCount(kind)])) };
  }

  function count(table, deviceId = null) {
    return db.get(`SELECT COUNT(*) AS n FROM ${table}${deviceId ? ' WHERE device_id = ?' : ''}`, deviceId ? [Number(deviceId)] : [])?.n || 0;
  }

  return { ingest, list, summary };
}

function camel(value) {
  return String(value).replace(/_([a-z])/g, (_, char) => char.toUpperCase());
}

function contentKey(kind, item) {
  const norm = (value) => String(value ?? '').trim().toLowerCase();
  if (kind === 'contacts') return `${norm(item.name)}|${norm(item.normalizedPhone || item.phone)}`;
  if (kind === 'messages') return `${norm(item.address)}|${norm(item.body)}|${norm(item.timestamp)}|${norm(item.type)}`;
  if (kind === 'calls') return `${norm(item.phone)}|${norm(item.timestamp)}|${norm(item.type)}|${norm(item.durationSeconds)}`;
  return item.fingerprint || `${norm(item.packageName)}|${norm(item.source)}|${norm(item.sender)}|${norm(item.title)}|${norm(item.text)}|${norm(item.groupKey)}`;
}

function dedupeItems(kind, items) {
  const seen = new Set();
  const unique = [];
  for (const item of items) {
    const key = contentKey(kind, item);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  return unique;
}

function epochMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

// Android re-posts the same notification with a new arrival time, so arrival is
// excluded from identity. A 10-minute bucket keeps genuinely repeated messages.
function notificationFingerprint({ packageName, source, sender, title, text, groupKey, timestamp }) {
  const content = [packageName, source, sender, title, text, groupKey]
    .map((value) => String(value ?? '').trim().toLowerCase())
    .join('|');
  const ms = epochMs(timestamp);
  return `${content}|${ms === null ? 'na' : Math.floor(ms / 600000)}`;
}

module.exports = { createAndroidDataService };
