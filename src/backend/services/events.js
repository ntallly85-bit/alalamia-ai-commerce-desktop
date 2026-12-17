'use strict';

const crypto = require('crypto');
const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');
const { dataStatus, provenance } = require('./provenance');

const EVENT_TYPES = new Set(['religious', 'national', 'commercial', 'custom']);
const DATE_STATUSES = new Set(['confirmed', 'estimated', 'pending_confirmation', 'unverified']);
const VERIFICATION_LEVELS = new Set(['official', 'trusted', 'unverified']);

function parseJson(value, fallback = {}) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function isoDate(value) {
  const text = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  if (/^\d{8}$/.test(text)) return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  if (/^\d{8}T/.test(text)) return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : null;
}

function httpUrl(value) {
  const text = String(value || '').trim();
  return /^https?:\/\//i.test(text) ? text : null;
}

function unfold(text) {
  return String(text || '').replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '');
}

function parseIcs(text) {
  const events = [];
  const blocks = unfold(text).split('BEGIN:VEVENT').slice(1);
  for (const block of blocks) {
    const body = block.split('END:VEVENT')[0];
    const props = {};
    for (const line of body.split('\n')) {
      const index = line.indexOf(':');
      if (index <= 0) continue;
      const key = line.slice(0, index).split(';')[0].toUpperCase();
      const value = line.slice(index + 1).trim();
      if (!props[key]) props[key] = value.replace(/\\n/g, '\n').replace(/\\,/g, ',');
    }
    const start = isoDate(props.DTSTART);
    if (!start || !props.SUMMARY) continue;
    const end = isoDate(props.DTEND) || start;
    events.push({
      external_id: props.UID || crypto.createHash('sha256').update(`${props.SUMMARY}|${start}|${end}`).digest('hex').slice(0, 32),
      name: props.SUMMARY,
      type: /(?:holiday|national|independence|foundation|يوم|عيد وطني|استقلال|تأسيس)/i.test(props.CATEGORIES || '') ? 'national' : null,
      start_date: start,
      end_date: end,
      calendar: props.CALSCALE || 'gregorian',
      source_reference: props.URL || props.UID || null,
      source_url: httpUrl(props.URL),
      date_status: 'pending_confirmation',
      metadata: { description: props.DESCRIPTION || null, categories: props.CATEGORIES || null }
    });
  }
  return events;
}

function parseJsonEvents(text) {
  const parsed = JSON.parse(text);
  const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed.events) ? parsed.events : [];
  return items.map((item) => {
    const start = isoDate(item.start_date || item.startDate || item.date);
    if (!start || !item.name) return null;
    return {
      external_id: String(item.external_id || item.id || crypto.createHash('sha256').update(`${item.name}|${start}`).digest('hex').slice(0, 32)),
      name: String(item.name),
      type: EVENT_TYPES.has(item.type) ? item.type : null,
      start_date: start,
      end_date: isoDate(item.end_date || item.endDate) || start,
      calendar: item.calendar || 'gregorian',
      source_reference: item.source_reference || item.reference || null,
      source_url: httpUrl(item.source_url || item.url),
      date_status: DATE_STATUSES.has(item.date_status) ? item.date_status : 'pending_confirmation',
      metadata: item.metadata && typeof item.metadata === 'object' ? item.metadata : {}
    };
  }).filter(Boolean);
}

function privateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
}

function createEventsService({ db, fetchImpl = global.fetch, logs, allowPrivateSources = false } = {}) {
  function assertFetchableSource(url) {
    if (allowPrivateSources) return;
    let parsed;
    try { parsed = new URL(url); } catch { throw badRequest('رابط المصدر غير صالح'); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw badRequest('رابط المصدر يجب أن يكون http(s)');
    if (privateHost(parsed.hostname)) throw badRequest('مصادر الشبكة الداخلية غير مسموحة');
  }

  async function fetchWithSafeRedirects(url, options) {
    let current = url;
    for (let redirects = 0; redirects <= 3; redirects++) {
      assertFetchableSource(current);
      const response = await fetchImpl(current, { ...options, redirect: 'manual' });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers?.get?.('location');
      if (!location) return response;
      current = new URL(location, current).toString();
    }
    throw Object.assign(new Error('عدد تحويلات المصدر كبير'), { dataStatus: 'failed' });
  }

  function listSources() {
    return db.all('SELECT * FROM event_sources ORDER BY id DESC').map(normalizeSource);
  }

  function getSource(id) {
    const row = db.get('SELECT * FROM event_sources WHERE id=?', [Number(id)]);
    if (!row) throw notFound('مصدر المناسبات غير موجود');
    return normalizeSource(row);
  }

  function saveSource(input = {}, employeeId = null) {
    const key = String(input.sourceKey || input.source_key || '').trim().toLowerCase();
    const name = String(input.name || '').trim();
    const url = String(input.url || '').trim();
    const kind = String(input.kind || 'ics').toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{2,80}$/.test(key)) throw badRequest('معرّف المصدر غير صالح');
    if (!name) throw badRequest('اسم المصدر مطلوب');
    if (!/^https?:\/\//i.test(url)) throw badRequest('رابط المصدر يجب أن يكون http(s)');
    assertFetchableSource(url);
    if (!['ics', 'json'].includes(kind)) throw badRequest('نوع المصدر يجب أن يكون ics أو json');
    const level = VERIFICATION_LEVELS.has(input.verificationLevel) ? input.verificationLevel : 'unverified';
    const defaultType = EVENT_TYPES.has(input.defaultType) ? input.defaultType : 'custom';
    const at = now();
    const existing = db.get('SELECT * FROM event_sources WHERE source_key=?', [key]);
    const values = [key, name, kind, input.country || null, url, Number(input.coverageYear) || null, input.license || null, level, defaultType, input.defaultCalendar || 'gregorian', input.status || 'active', input.notes || null, employeeId || null, at, at];
    if (existing) {
      db.run(`UPDATE event_sources SET source_key=?, name=?, kind=?, country=?, url=?, coverage_year=?, license=?, verification_level=?, default_type=?, default_calendar=?, status=?, notes=?, created_by=COALESCE(created_by, ?), updated_at=? WHERE id=?`,
        [...values.slice(0, 13), at, existing.id]);
      return getSource(existing.id);
    }
    db.run(`INSERT INTO event_sources (source_key, name, kind, country, url, coverage_year, license, verification_level, default_type, default_calendar, status, notes, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, values);
    return getSource(db.lastId());
  }

  async function importSource(id, { employeeId = null } = {}) {
    const source = getSource(id);
    if (source.status !== 'active') throw badRequest('المصدر غير نشط');
    assertFetchableSource(source.url);
    if (typeof fetchImpl !== 'function') throw badRequest('جلب المصادر غير متاح');
    let response;
    try {
      response = await fetchWithSafeRedirects(source.url, { headers: { Accept: source.kind === 'ics' ? 'text/calendar' : 'application/json' }, signal: AbortSignal.timeout(20000) });
    } catch (error) {
      db.run('UPDATE event_sources SET last_checked_at=?, updated_at=? WHERE id=?', [now(), now(), source.id]);
      throw Object.assign(new Error(`تعذر جلب المصدر: ${String(error.message || error).slice(0, 200)}`), { dataStatus: 'failed' });
    }
    if (!response.ok) {
      db.run('UPDATE event_sources SET last_checked_at=?, updated_at=? WHERE id=?', [now(), now(), source.id]);
      throw Object.assign(new Error(`المصدر أعاد HTTP ${response.status}`), { dataStatus: 'failed', status: response.status });
    }
    const text = await response.text();
    const parsed = source.kind === 'ics' ? parseIcs(text) : parseJsonEvents(text);
    const at = now();
    let imported = 0;
    let updated = 0;
    for (const item of parsed) {
      const type = item.type && EVENT_TYPES.has(item.type) ? item.type : source.defaultType;
      const externalId = item.external_id || crypto.createHash('sha256').update(`${item.name}|${item.start_date}`).digest('hex').slice(0, 32);
      const existing = db.get('SELECT id FROM marketing_events WHERE source_id=? AND external_id=?', [source.id, externalId]);
      const dateStatus = 'pending_confirmation';
      const sourceUrl = httpUrl(item.source_url) || source.url;
      if (existing) {
        db.run(`UPDATE marketing_events SET name=?, type=?, country=?, start_date=?, end_date=?, calendar=?, source_reference=?, source_url=?, date_status=?, verification_status=?, fetched_at=?, metadata_json=?, updated_at=? WHERE id=?`, [
          item.name, type, source.country, item.start_date, item.end_date, item.calendar || source.defaultCalendar, item.source_reference || externalId,
          sourceUrl, dateStatus, source.verificationLevel === 'official' ? 'source_official' : 'source_unverified', at,
          JSON.stringify(item.metadata || {}), at, existing.id
        ]);
        updated += 1;
      } else {
        db.run(`INSERT INTO marketing_events (source_id, external_id, name, type, country, start_date, end_date, calendar, source_reference, source_url, date_status, verification_status, fetched_at, active, metadata_json, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
          source.id, externalId, item.name, type, source.country, item.start_date, item.end_date, item.calendar || source.defaultCalendar,
          item.source_reference || externalId, sourceUrl, dateStatus, source.verificationLevel === 'official' ? 'source_official' : 'source_unverified', at, 1,
          JSON.stringify(item.metadata || {}), at, at
        ]);
        imported += 1;
      }
    }
    db.run('UPDATE event_sources SET last_checked_at=?, updated_at=? WHERE id=?', [at, at, source.id]);
    logs?.info('events', 'استيراد مناسبات من مصدر حقيقي', { sourceId: source.id, imported, updated, dataStatus: 'verified' });
    return { source: getSource(source.id), imported, updated, total: parsed.length, dataStatus: 'verified', fetchedAt: at };
  }

  function saveEvent(input = {}, employeeId = null) {
    const name = String(input.name || '').trim();
    const type = String(input.type || 'custom');
    const startDate = isoDate(input.startDate || input.start_date);
    if (!name) throw badRequest('اسم المناسبة مطلوب');
    if (!EVENT_TYPES.has(type)) throw badRequest('نوع المناسبة غير مدعوم');
    if (!startDate) throw badRequest('تاريخ بداية المناسبة مطلوب بصيغة ISO');
    const endDate = isoDate(input.endDate || input.end_date) || startDate;
    const sourceUrl = String(input.sourceUrl || input.source_url || '').trim();
    if (!/^https?:\/\//i.test(sourceUrl)) throw badRequest('رابط مصدر المناسبة مطلوب');
    const dateStatus = DATE_STATUSES.has(input.dateStatus) ? input.dateStatus : 'pending_confirmation';
    if (dateStatus === 'confirmed') throw badRequest('التأكيد يتم عبر إجراء تأكيد منفصل بعد التحقق من المصدر');
    const at = now();
    db.run(`INSERT INTO marketing_events (source_id, external_id, name, type, country, start_date, end_date, calendar, source_reference, source_url, date_status, verification_status, fetched_at, active, metadata_json, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
      input.sourceId ? Number(input.sourceId) : null, input.externalId || crypto.randomUUID(), name, type, input.country || null,
      startDate, endDate, input.calendar || 'gregorian', input.sourceReference || null, sourceUrl, dateStatus,
      dateStatus === 'estimated' ? 'estimated' : 'unverified', at, input.active === false ? 0 : 1,
      JSON.stringify(input.metadata || {}), at, at
    ]);
    return getEvent(db.lastId());
  }

  function confirmEvent(id, { sourceUrl, verifiedAt = null, employeeId = null } = {}) {
    const event = getEvent(id);
    const url = String(sourceUrl || event.sourceUrl || '').trim();
    if (!/^https?:\/\//i.test(url)) throw badRequest('تأكيد المناسبة يتطلب رابط مصدر رسمي');
    const at = now();
    db.run("UPDATE marketing_events SET date_status='confirmed', verification_status='verified', source_url=?, verified_at=?, verified_by=?, updated_at=? WHERE id=?", [url, verifiedAt || at, employeeId || null, at, event.id]);
    logs?.info('events', 'تأكيد تاريخ مناسبة من مصدر', { eventId: event.id, sourceUrl: url });
    return getEvent(event.id);
  }

  function list({ country = null, type = null, from = null, to = null, confirmedOnly = false, limit = 200 } = {}) {
    const clauses = ['active=1'];
    const params = [];
    if (country) { clauses.push('country=?'); params.push(country); }
    if (type) { clauses.push('type=?'); params.push(type); }
    if (from) { clauses.push('end_date>=?'); params.push(isoDate(from) || from); }
    if (to) { clauses.push('start_date<=?'); params.push(isoDate(to) || to); }
    if (confirmedOnly === true || confirmedOnly === 'true' || confirmedOnly === '1') clauses.push("date_status='confirmed'");
    params.push(Math.min(500, Math.max(1, Number(limit) || 200)));
    return db.all(`SELECT * FROM marketing_events WHERE ${clauses.join(' AND ')} ORDER BY start_date ASC, id ASC LIMIT ?`, params).map(normalizeEvent);
  }

  function upcoming({ days = 120, country = null, type = null, confirmedOnly = false } = {}) {
    const today = new Date().toISOString().slice(0, 10);
    const end = new Date(Date.now() + Math.min(730, Math.max(1, Number(days) || 120)) * 86400000).toISOString().slice(0, 10);
    return list({ country, type, from: today, to: end, confirmedOnly: confirmedOnly === true || confirmedOnly === 'true' || confirmedOnly === '1', limit: 500 });
  }

  function getEvent(id) {
    const row = db.get('SELECT * FROM marketing_events WHERE id=?', [Number(id)]);
    if (!row) throw notFound('المناسبة غير موجودة');
    return normalizeEvent(row);
  }

  function assertCampaignAllowed(eventId) {
    const event = getEvent(eventId);
    if (event.dateStatus !== 'confirmed') throw badRequest('لا يمكن تشغيل حملة مرتبطة بمناسبة غير مؤكدة رسميًا');
    return event;
  }

  function normalizeSource(row) {
    return {
      id: Number(row.id),
      sourceKey: row.source_key,
      name: row.name,
      kind: row.kind,
      country: row.country,
      url: row.url,
      coverageYear: row.coverage_year,
      license: row.license,
      verificationLevel: row.verification_level,
      defaultType: row.default_type,
      defaultCalendar: row.default_calendar,
      status: row.status,
      notes: row.notes,
      lastCheckedAt: row.last_checked_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  function normalizeEvent(row) {
    return {
      id: Number(row.id),
      sourceId: row.source_id == null ? null : Number(row.source_id),
      externalId: row.external_id,
      name: row.name,
      type: row.type,
      country: row.country,
      startDate: row.start_date,
      endDate: row.end_date,
      calendar: row.calendar,
      sourceReference: row.source_reference,
      sourceUrl: row.source_url,
      dateStatus: row.date_status,
      verificationStatus: row.verification_status,
      verifiedAt: row.verified_at,
      verifiedBy: row.verified_by,
      fetchedAt: row.fetched_at,
      active: row.active === 1,
      metadata: parseJson(row.metadata_json),
      provenance: provenance({
        sourceSystem: row.source_url ? 'event_source' : 'manual',
        sourceRecordId: row.external_id,
        sourceReference: row.source_reference,
        fetchedAt: row.fetched_at,
        verifiedAt: row.verified_at,
        status: dataStatus(row.date_status === 'confirmed' ? 'verified' : row.date_status),
        note: row.source_url
      }),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  return { listSources, getSource, saveSource, importSource, saveEvent, confirmEvent, list, upcoming, getEvent, assertCampaignAllowed, parseIcs, parseJsonEvents, EVENT_TYPES };
}

module.exports = { createEventsService, parseIcs, parseJsonEvents, EVENT_TYPES };
