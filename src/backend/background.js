'use strict';

function createBackground({ config, services, logs }) {
  const timers = [];
  let running = false;

  async function checkBridge() {
    if (!running) return;
    try {
      const health = await services.store.health();
      services.db.setSetting('bridge.last_health', JSON.stringify(health));
    } catch (error) {
      logs.warn('background', 'فشل فحص الجسر', { error: error.message });
    }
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
    const healthMs = Math.max(30, config.store.healthIntervalSec || 120) * 1000;
    timers.push(setInterval(checkBridge, healthMs));
    timers.push(setInterval(processTasks, config.maintenance.taskPollMs || 5000));
    timers.push(setInterval(processAutomations, Math.max(30000, config.maintenance.taskPollMs || 5000)));
    timers.push(setInterval(maintenance, 3600000));
    timers.push(setTimeout(checkBridge, 3000));
    timers.push(setTimeout(maintenance, 8000));
  }

  function stop() {
    running = false;
    timers.forEach((t) => clearInterval(t));
    timers.length = 0;
  }

  return { start, stop, checkBridge, processTasks, processAutomations, maintenance, isRunning: () => running };
}

module.exports = { createBackground };
