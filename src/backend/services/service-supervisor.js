'use strict';

/**
 * Unified service supervisor (owner requirement 2027-01-02): one-click
 * startup where backend, database, background workers/queues, WAHA
 * (session preserved), the WhatsApp relay poller and the bot all come up
 * in dependency order, pass a REAL health check (HTTP response, not just
 * "process spawned"), and can be monitored/started/stopped/restarted
 * from the Alalamia dashboard itself.
 *
 * Design constraints honored here:
 *  - No new processes for in-process services: backend/database/bot/
 *    background run inside this process; the supervisor only reads their
 *    real state and calls their existing start/stop.
 *  - WAHA is started through the EXISTING waha-manager (spawn + ping +
 *    ensureSession). If something already answers on the WAHA port
 *    (e.g. the owner's standalone waha-go on 3000), ping() succeeds and
 *    nothing is spawned — no duplicates, and the `default`/`main`
 *    session login is never touched (no session delete, ever).
 *  - Auto-restart is opt-in per service and bounded (maxRestarts in a
 *    window); failures are logged to the in-app log store so they show
 *    in the dashboard error log and the Services page.
 *  - Nothing here starts paid/API-credit-consuming work: health checks
 *    are local pings only (WAHA /ping, Ollama /api/tags).
 */

const SERVICE_DEFS = [
  {
    id: 'backend',
    label: 'Backend العالمية (HTTP 4711)',
    kind: 'core',
    autoStart: true,
    controllable: false,
    note: 'الخادم الرئيسي؛ تشغيله هو نقطة الدخول نفسها'
  },
  {
    id: 'database',
    label: 'قاعدة البيانات المحلية',
    kind: 'core',
    autoStart: true,
    controllable: false,
    note: 'SQLite محلية داخل العملية؛ لا تُحذف ولا تُعاد إنشاؤها أبدًا'
  },
  {
    id: 'background',
    label: 'محرك الخلفية والطوابير (Workers)',
    kind: 'in-process',
    autoStart: true,
    controllable: true,
    note: 'محرك التنفيذ والجدولة والمهام والأتمتة داخل الـBackend'
  },
  {
    id: 'waha',
    label: 'WAHA — واتساب (جلسة محفوظة)',
    kind: 'subprocess',
    autoStart: true,
    controllable: true,
    note: 'يُشغَّل عبر مدير WAHA الحالي فقط إن لم يكن يعمل أصلًا على منفذه؛ جلسة واتساب لا تُمسّ'
  },
  {
    id: 'relay-poller',
    label: 'مُسحاب ريلاي واتساب (Meta)',
    kind: 'in-process',
    autoStart: true,
    controllable: true,
    note: 'يُشغَّل تلقائيًا فقط عند اكتمال إعداد الريلاي؛ لا يرسل شيئًا، سحب وارد فقط'
  },
  {
    id: 'bot',
    label: 'البوت الذكي والرد التلقائي',
    kind: 'core',
    autoStart: true,
    controllable: false,
    note: 'وكيل الذكاء الحالي داخل الـBackend؛ جاهزيته من فحص مزودات الذكاء الفعلي'
  },
  {
    id: 'ollama',
    label: 'Ollama (ذكاء محلي اختياري)',
    kind: 'external',
    autoStart: false,
    controllable: false,
    note: 'خدمة خارجية اختيارية؛ تُعرض حالتها فقط ولا تُشغَّل تلقائيًا'
  }
];

function createServiceSupervisor(deps = {}) {
  const {
    getBackground,
    getWaha,
    getWahaManager,
    getRelayPoller,
    isRelayConfigured,
    dbHealth,
    botHealth,
    ollamaHealth,
    events,
    port = 4711,
    autoRestart = true,
    maxRestarts = 5,
    restartWindowMs = 10 * 60 * 1000,
    restartCooldownMs = 30000,
    now = () => Date.now()
  } = deps;
  // Logging must never crash the supervisor (e.g. boot timer firing after
  // a test DB closed): wrap every call defensively.
  const rawLogs = deps.logs || {};
  const logs = {
    info: (...args) => { try { rawLogs.info?.(...args); } catch { /* db not ready */ } },
    warn: (...args) => { try { rawLogs.warn?.(...args); } catch { /* db not ready */ } },
    error: (...args) => { try { rawLogs.error?.(...args); } catch { /* db not ready */ } }
  };

  const state = new Map();
  for (const def of SERVICE_DEFS) {
    state.set(def.id, {
      ...def,
      status: 'unknown', // running | stopped | error | unknown | not-configured
      detail: null,
      lastError: null,
      lastCheckedAt: null,
      lastStartedAt: null,
      restarts: [],
      autoRestartDisabled: false,
      busy: false
    });
  }
  let timer = null;
  let closed = false;

  function record(id, patch) {
    const entry = state.get(id);
    if (!entry) return null;
    Object.assign(entry, patch, { lastCheckedAt: new Date(now()).toISOString() });
    return snapshot(entry);
  }

  function snapshot(entry) {
    return {
      id: entry.id,
      label: entry.label,
      kind: entry.kind,
      autoStart: entry.autoStart,
      controllable: entry.controllable,
      note: entry.note,
      status: entry.status,
      detail: entry.detail,
      lastError: entry.lastError,
      lastCheckedAt: entry.lastCheckedAt,
      lastStartedAt: entry.lastStartedAt,
      restartsInWindow: entry.restarts.filter((t) => now() - t < restartWindowMs).length,
      autoRestartDisabled: entry.autoRestartDisabled
    };
  }

  async function healthOf(id) {
    try {
      if (id === 'backend') {
        // We are answering this API request => backend is genuinely up.
        return { status: 'running', detail: `يستجيب على المنفذ ${port}` };
      }
      if (id === 'database') {
        const ok = dbHealth ? await dbHealth() : true;
        return ok
          ? { status: 'running', detail: 'الاتصال بقاعدة البيانات يعمل' }
          : { status: 'error', detail: 'فحص قاعدة البيانات فشل' };
      }
      if (id === 'background') {
        const bg = getBackground?.();
        const running = bg?.isRunning?.() === true;
        return running
          ? { status: 'running', detail: 'الطوابير والجدولة تعمل' }
          : { status: 'stopped', detail: 'محرك الخلفية متوقف' };
      }
      if (id === 'waha') {
        const waha = getWaha?.();
        if (!waha) return { status: 'not-configured', detail: 'خدمة WAHA غير مهيأة' };
        const up = await waha.ping().catch(() => false);
        if (!up) return { status: 'stopped', detail: 'لا استجابة على منفذ WAHA' };
        const s = await waha.status().catch(() => null);
        const sessionStatus = s?.status || 'UNKNOWN';
        return {
          status: 'running',
          detail: `WAHA يستجيب · الجلسة: ${sessionStatus}`,
          sessionStatus
        };
      }
      if (id === 'relay-poller') {
        if (isRelayConfigured && !isRelayConfigured()) {
          return { status: 'not-configured', detail: 'ريلاي واتساب غير مهيأ بعد (config.whatsappRelay)' };
        }
        const poller = getRelayPoller?.();
        const st = poller?.status?.();
        if (st?.running) {
          return { status: 'running', detail: `يعمل · آخر سحب: ${st.lastRunAt || '—'} · عولج: ${st.processed ?? 0}` };
        }
        return { status: 'stopped', detail: st?.lastError ? `آخر خطأ: ${st.lastError}` : 'المُسحاب متوقف' };
      }
      if (id === 'bot') {
        const info = botHealth ? await botHealth().catch(() => null) : null;
        if (!info) return { status: 'error', detail: 'تعذر فحص البوت' };
        const providers = info.providers || [];
        const enabled = providers.filter((p) => p.enabled);
        if (enabled.length) {
          return { status: 'running', detail: `مزودات مفعّلة: ${enabled.length} (${enabled.map((p) => p.name || p.type).slice(0, 3).join('، ')})` };
        }
        return { status: 'error', detail: 'البوت جاهز لكن لا مزود ذكاء مفعّل' };
      }
      if (id === 'ollama') {
        const info = ollamaHealth ? await ollamaHealth().catch(() => null) : null;
        if (!info?.ok) return { status: 'stopped', detail: 'غير متصل (اختياري)' };
        return { status: 'running', detail: info.detail || 'متصل' };
      }
    } catch (error) {
      return { status: 'error', detail: error.message, error: error.message };
    }
    return { status: 'unknown', detail: null };
  }

  async function refresh(id) {
    const entry = state.get(id);
    if (!entry) return null;
    const health = await healthOf(id);
    const patched = record(id, {
      status: health.status,
      detail: health.detail || null,
      lastError: health.error || (health.status === 'error' ? health.detail : entry.lastError)
    });
    if (health.sessionStatus) patched.sessionStatus = health.sessionStatus;
    return patched;
  }

  async function refreshAll() {
    const items = [];
    for (const def of SERVICE_DEFS) items.push(await refresh(def.id));
    return { items, checkedAt: new Date(now()).toISOString() };
  }

  function pruneRestarts(entry) {
    entry.restarts = entry.restarts.filter((t) => now() - t < restartWindowMs);
  }

  async function maybeAutoRestart(entry) {
    if (!autoRestart || closed || entry.autoRestartDisabled) return null;
    if (!entry.controllable || !entry.autoStart) return null;
    pruneRestarts(entry);
    if (entry.restarts.length >= maxRestarts) {
      if (!entry.autoRestartDisabled) {
        entry.autoRestartDisabled = true;
        logs?.warn?.('services', `إيقاف إعادة التشغيل التلقائي للخدمة ${entry.id}: تجاوزت ${maxRestarts} محاولات خلال ${Math.round(restartWindowMs / 60000)} دقائق`, { service: entry.id });
      }
      return null;
    }
    entry.restarts.push(now());
    logs?.warn?.('services', `إعادة تشغيل تلقائية آمنة للخدمة ${entry.id}`, { service: entry.id, attempt: entry.restarts.length });
    return start(entry.id, { reason: 'auto-restart' });
  }

  async function start(id, { reason = 'manual' } = {}) {
    const entry = state.get(id);
    if (!entry) throw Object.assign(new Error(`خدمة غير معروفة: ${id}`), { code: 'VALIDATION_ERROR', status: 404 });
    if (!entry.controllable) throw Object.assign(new Error(`الخدمة ${entry.label} جزء من الـBackend ولا تُشغَّل مستقلة`), { code: 'VALIDATION_ERROR', status: 400 });
    if (entry.busy) return refresh(id);
    entry.busy = true;
    try {
      let result;
      if (id === 'background') {
        getBackground?.()?.start?.();
        result = { started: true };
      } else if (id === 'waha') {
        const manager = getWahaManager?.();
        if (!manager) throw new Error('مدير WAHA غير متاح في هذه البيئة');
        // ensure(): ping first — if WAHA (incl. standalone waha-go on 3000)
        // already answers, nothing is spawned and sessions stay untouched.
        result = await manager.ensure();
        if (!result.up) throw new Error(`تعذر تشغيل WAHA: ${result.reason || 'غير معروف'}`);
      } else if (id === 'relay-poller') {
        const poller = getRelayPoller?.();
        if (!poller) throw new Error('مُسحاب الريلاي غير متاح');
        result = poller.start();
      } else {
        throw new Error(`لا يمكن تشغيل ${id} من هنا`);
      }
      entry.lastStartedAt = new Date(now()).toISOString();
      logs?.info?.('services', `تم تشغيل الخدمة ${entry.id} (${reason})`, { service: entry.id, result });
      events?.emit?.('broadcast', 'services.changed');
      return await refresh(id);
    } catch (error) {
      record(id, { status: 'error', lastError: error.message, detail: error.message });
      logs?.warn?.('services', `فشل تشغيل الخدمة ${entry.id}`, { service: entry.id, error: error.message });
      throw error;
    } finally {
      entry.busy = false;
    }
  }

  async function stop(id, { reason = 'manual' } = {}) {
    const entry = state.get(id);
    if (!entry) throw Object.assign(new Error(`خدمة غير معروفة: ${id}`), { code: 'VALIDATION_ERROR', status: 404 });
    if (!entry.controllable) throw Object.assign(new Error(`الخدمة ${entry.label} جزء من الـBackend ولا تُوقَف مستقلة`), { code: 'VALIDATION_ERROR', status: 400 });
    if (entry.busy) return refresh(id);
    entry.busy = true;
    try {
      let result;
      if (id === 'background') {
        getBackground?.()?.stop?.();
        result = { stopped: true };
      } else if (id === 'waha') {
        // Only stops a child WE spawned; a WAHA we did not spawn (waha-go)
        // is reported honestly instead of killing someone else's process.
        const manager = getWahaManager?.();
        if (!manager) throw new Error('مدير WAHA غير متاح في هذه البيئة');
        result = manager.isRunning?.() ? await manager.stop() : { stopped: false, reason: 'external-process' };
      } else if (id === 'relay-poller') {
        result = getRelayPoller?.()?.stop?.() || { stopped: false };
      } else {
        throw new Error(`لا يمكن إيقاف ${id} من هنا`);
      }
      logs?.info?.('services', `تم إيقاف الخدمة ${entry.id} (${reason})`, { service: entry.id, result });
      events?.emit?.('broadcast', 'services.changed');
      return await refresh(id);
    } catch (error) {
      record(id, { status: 'error', lastError: error.message, detail: error.message });
      logs?.warn?.('services', `فشل إيقاف الخدمة ${entry.id}`, { service: entry.id, error: error.message });
      throw error;
    } finally {
      entry.busy = false;
    }
  }

  async function restart(id) {
    const entry = state.get(id);
    if (!entry) throw Object.assign(new Error(`خدمة غير معروفة: ${id}`), { code: 'VALIDATION_ERROR', status: 404 });
    if (!entry.controllable) throw Object.assign(new Error(`الخدمة ${entry.label} جزء من الـBackend ولا تُعاد مستقلة`), { code: 'VALIDATION_ERROR', status: 400 });
    await stop(id, { reason: 'restart' }).catch(() => {});
    return start(id, { reason: 'restart' });
  }

  async function startAll() {
    const results = [];
    // Dependency order: background (queues) -> WAHA -> relay poller.
    for (const id of ['background', 'waha', 'relay-poller']) {
      try {
        results.push({ id, ok: true, service: await start(id, { reason: 'start-all' }) });
      } catch (error) {
        results.push({ id, ok: false, error: error.message });
      }
    }
    return { results, ...(await refreshAll()) };
  }

  async function stopAll() {
    const results = [];
    // Reverse order: poller -> WAHA child -> background. WAHA session data
    // and the database file are never touched by stopping.
    for (const id of ['relay-poller', 'waha', 'background']) {
      try {
        results.push({ id, ok: true, service: await stop(id, { reason: 'stop-all' }) });
      } catch (error) {
        results.push({ id, ok: false, error: error.message });
      }
    }
    return { results, ...(await refreshAll()) };
  }

  /**
   * Ordered one-click boot used by the usual entry point (scripts/up.js,
   * Electron main): backend+db are already up when this runs; ensure the
   * controllable services in dependency order, waiting for each real
   * health check before moving on. Best-effort: one failing service
   * never blocks the others (its failure is logged + shown in dashboard).
   */
  async function bootAll() {
    const outcomes = {};
    for (const id of ['background', 'waha', 'relay-poller']) {
      const entry = state.get(id);
      const before = await refresh(id);
      if (before.status === 'running') { outcomes[id] = 'already-running'; continue; }
      if (before.status === 'not-configured') { outcomes[id] = 'not-configured'; continue; }
      try {
        await start(id, { reason: 'boot' });
        outcomes[id] = 'started';
      } catch (error) {
        outcomes[id] = `failed: ${error.message}`;
        logs?.warn?.('services', `فشل الإقلاع الموحد للخدمة ${id}`, { service: id, error: error.message });
      }
      void entry;
    }
    const all = await refreshAll();
    logs?.info?.('services', 'اكتمل الإقلاع الموحد', { outcomes });
    return { outcomes, ...all };
  }

  async function superviseTick() {
    if (closed) return;
    for (const def of SERVICE_DEFS) {
      const entry = state.get(def.id);
      const health = await refresh(def.id);
      if (health.status === 'stopped' && entry.autoStart) {
        await maybeAutoRestart(entry).catch(() => {});
      }
    }
  }

  function startSupervisor(intervalMs = 30000) {
    if (timer || closed) return;
    timer = setInterval(() => { void superviseTick(); }, intervalMs);
    timer.unref?.();
  }

  function close() {
    closed = true;
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    refresh, refreshAll, start, stop, restart, startAll, stopAll, bootAll,
    startSupervisor, superviseTick, close,
    list: () => SERVICE_DEFS.map((d) => snapshot(state.get(d.id)))
  };
}

module.exports = { createServiceSupervisor, SERVICE_DEFS };
