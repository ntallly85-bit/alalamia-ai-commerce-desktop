'use strict';

function createBackground({ config, services, logs }) {
  const timers = [];
  let running = false;
  let healthTimer = null;
  let checking = false;
  let failures = 0;

  async function checkBridge() {
    if (!running || checking) return;
    checking = true;
    try {
      const health = await services.store.health();
      services.db.setSetting('bridge.last_health', JSON.stringify(health));
      if (health.ok) {
        if (failures) logs.info('background', 'عاد الجسر للعمل', { afterFailures: failures });
        failures = 0;
      } else {
        failures += 1;
        logs.warn('background', 'فحص الجسر لم ينجح', { stage: health.stage, code: health.code, error: health.error, failures });
      }
    } catch (error) {
      failures += 1;
      logs.warn('background', 'فشل فحص الجسر', { error: error.message, failures });
    } finally {
      checking = false;
      scheduleHealth();
    }
  }

  /** Polls slowly while healthy and backs off exponentially while the server is down. */
  function scheduleHealth() {
    if (!running) return;
    const base = Math.max(30, config.store.healthIntervalSec || 120) * 1000;
    const max = Math.max(base, (config.store.healthMaxBackoffSec || 600) * 1000);
    const delay = failures ? Math.min(max, base * 2 ** Math.min(failures, 4)) : base;
    clearTimeout(healthTimer);
    healthTimer = setTimeout(checkBridge, delay);
    if (healthTimer.unref) healthTimer.unref();
  }

  async function processTasks() {
    if (!running) return;
    const tasks = services.tasks.due(5);
    for (const task of tasks) {
      try {
        if (task.type === 'bridge.health') await checkBridge();
        else if (task.type === 'backup.create') services.backup.createBackup('scheduled');
        else if (task.type === 'knowledge.sync') await services.store.syncKnowledge();
        else logs.warn('tasks', 'نوع مهمة غير معروف', { type: task.type });
        services.tasks.markDone(task.id);
      } catch (error) {
        services.tasks.markFailed(task.id, error.message, task.attempts);
      }
    }
  }

  async function processAutomations() {
    if (!running || !services.automation) return;
    try { await services.automation.runDue(null); }
    catch (error) { logs.warn('background', 'فشل فحص أتمتة AI', { error: error.message }); }
  }

  async function processExecution() {
    if (!running || !services.execution) return;
    try { await services.execution.process(10); }
    catch (error) { logs.warn('execution', 'فشل دورة محرك التنفيذ المركزي', { error: error.message }); }
  }

  // كنس دوري: أوامر الهاتف المنتهية + عمليات الإرسال السريع العالقة (رسائل لا تبقى queued للأبد).
  function sweepStuck() {
    if (!running) return;
    try {
      services.capabilities?.expireStale?.();
      services.quickSend?.recoverStaleSends?.();
      const closed = services.quickSend?.finalizeExpired?.();
      if (closed) logs.warn('quick_send', 'أُغلقت عمليات إرسال بعد تجاوز المهلة', { count: closed });
    } catch (error) {
      logs.warn('background', 'فشل كنس العمليات العالقة', { error: error.message });
    }
  }

  function processScheduler() {
    if (!running || !services.scheduler) return;
    try { services.scheduler.tick(20); }
    catch (error) { logs.warn('scheduler', 'فشل دورة Scheduler', { error: error.message }); }
  }

  async function maintenance() {
    if (!running) return;
    services.auth.cleanupSessions();
    services.deviceAuth?.cleanupSessions();
    services.store.cleanupCartSessions();
    logs.prune();
    const last = services.db.getSetting('maintenance.last_backup_at');
    const hours = config.maintenance.backupIntervalHours || 24;
    if (!last || Date.now() - new Date(last).getTime() > hours * 3600000) {
      try {
        services.backup.createBackup('scheduled');
        services.db.setSetting('maintenance.last_backup_at', new Date().toISOString());
      } catch (error) {
        logs.warn('background', 'فشل النسخ الاحتياطي المجدول', { error: error.message });
      }
    }
  }

  function start() {
    if (running) return;
    running = true;
    services.execution?.start();
    services.scheduler?.start();
    timers.push(setInterval(processTasks, config.maintenance.taskPollMs || 5000));
    timers.push(setInterval(processExecution, Math.max(1000, config.maintenance.taskPollMs || 5000)));
    timers.push(setInterval(processScheduler, Math.max(1000, config.maintenance.taskPollMs || 5000)));
    timers.push(setInterval(processAutomations, Math.max(30000, config.maintenance.taskPollMs || 5000)));
    timers.push(setInterval(sweepStuck, Math.max(15000, (config.maintenance.taskPollMs || 5000) * 3)));
    timers.push(setInterval(maintenance, 3600000));
    timers.push(setTimeout(maintenance, 8000));
    // First check runs shortly after boot, then backs off while the host is down.
    timers.push(setTimeout(checkBridge, 3000));
  }

  function stop() {
    running = false;
    services.execution?.stop();
    services.scheduler?.stop();
    timers.forEach((timer) => clearInterval(timer));
    timers.length = 0;
    clearTimeout(healthTimer);
  }

  return { start, stop, checkBridge, processTasks, processExecution, processScheduler, processAutomations, sweepStuck, maintenance, isRunning: () => running };
}

module.exports = { createBackground };
