'use strict';

const EventEmitter = require('events');
const path = require('path');
const { Database } = require('./db');
const { loadConfig } = require('./config');
const security = require('./security');
const { createLogService } = require('./services/logs');
const { createAuthService } = require('./services/auth');
const { createAdminService } = require('./services/admin');
const { createMessagingService } = require('./services/messaging');
const { createChannelsService } = require('./services/channels');
const { createBackupService, createTaskService } = require('./services/backup');
const { createStoreService } = require('./services/store');
const { createDeviceService } = require('./services/devices');
const { createDeviceAuthService } = require('./services/device-auth');
const { createDeviceProvisioningService } = require('./services/device-provisioning');
const { createAndroidPushTokenService } = require('./services/android-push-tokens');
const { createSyncService } = require('./services/sync');
const { createAndroidMessagesService } = require('./services/android-messages');
const { createAndroidDataService } = require('./services/android-data');
const { BridgeClient } = require('../store-integration/bridge-client');
const { createAgent } = require('../ai-engine/agent');
const { createCommandCenter } = require('./services/command-center');
const { createAutomationCenter } = require('./services/automation-center');
const { createChannelManager } = require('../channels/manager');
const { createApiServer } = require('./server');
const { createBackground } = require('./background');

async function start({ dataDir, port } = {}) {
  const root = path.join(__dirname, '..', '..');
  const resolvedDataDir = dataDir || path.join(root, 'data');
  const config = loadConfig({ dataDir: resolvedDataDir, defaultsPath: path.join(root, 'config', 'default.json') });
  if (process.env.ALALAMIA_ANDROID_BASE_URL) config.androidConnection.localBaseUrl = process.env.ALALAMIA_ANDROID_BASE_URL;
  if (process.env.ALALAMIA_ANDROID_EXTERNAL_URL) config.androidConnection.externalBaseUrl = process.env.ALALAMIA_ANDROID_EXTERNAL_URL;
  if (process.env.ALALAMIA_ANDROID_PROFILE) config.androidConnection.profile = process.env.ALALAMIA_ANDROID_PROFILE;
  const db = await new Database(resolvedDataDir).init();
  const key = security.loadMachineKey(resolvedDataDir);
  const logs = createLogService({ db, retentionDays: config.maintenance.logRetentionDays });

  const events = new EventEmitter();
  events.setMaxListeners(50);
  const rawEmit = events.emit.bind(events);
  events.emit = (name, payload) => {
    rawEmit(name, payload);
    if (name !== 'broadcast') rawEmit('broadcast', name, payload);
    return true;
  };

  const tasks = createTaskService({ db, logs });
  const auth = createAuthService({ db, config, logs, events, key });
  const admin = createAdminService({ db, config, key, logs, events });
  const sync = createSyncService({ db });
  const messaging = createMessagingService({ db, logs, events, sync });
  const channels = createChannelsService({ db, key, logs, events });
  const backup = createBackupService({ db, dataDir: resolvedDataDir, logs, keep: config.maintenance.backupKeep });
  const deviceAuth = createDeviceAuthService({ db, config, logs, events });
  const provisioning = createDeviceProvisioningService({ db, config, logs, events });
  const pushTokens = createAndroidPushTokenService({ db, logs, events });

  const bridge = new BridgeClient({
    getConfig: () => {
      const connection = admin.getConnectionSettings();
      return { ...connection, secret: admin.getStoreSecret() };
    },
    logs
  });
  const store = createStoreService({ bridge, admin, db, logs, config });
  const devices = createDeviceService({ db, logs, events, deviceAuth, pushTokens, autoApprove: process.env.ALALAMIA_ANDROID_AUTO_APPROVE === 'true' || !!config.androidConnection?.autoApproveNewDevices });
  const commandCenter = createCommandCenter({ db, logs, admin, messaging, store });
  const agent = createAgent({ admin, messaging, store, logs, config, commandCenter });
  const automation = createAutomationCenter({ db, logs, commandCenter });
  const channelManager = createChannelManager({ db, channels, messaging, agent, logs, events });
  const androidMessages = createAndroidMessagesService({ db, messaging, logs });
  const androidData = createAndroidDataService({ db, logs, events });

  const services = {
    db, config, logs, events, tasks, auth, deviceAuth, pushTokens, sync, androidMessages, androidData, admin, messaging, channels, backup, bridge, store, devices, agent, commandCenter, automation,
    provisioning,
    channelManager,
    bridgeStatus() {
      const connection = admin.getConnectionSettings();
      let last = null;
      try { last = JSON.parse(db.getSetting('bridge.last_health') || 'null'); } catch { last = null; }
      return {
        configured: connection.hasSecret,
        baseUrl: connection.baseUrl,
        keyId: connection.keyId,
        lastHealth: last,
        lastRequest: bridge.lastHealth
      };
    },
    diagnostics() {
      const bridge = this.bridgeStatus();
      const lastBackup = db.get('SELECT created_at, size FROM backups ORDER BY id DESC LIMIT 1');
      return {
        status: 'ok',
        time: new Date().toISOString(),
        database: { ready: !!db.db, file: db.file },
        bridge: { configured: bridge.configured, lastHealth: bridge.lastHealth?.status || null },
        ai: { configured: admin.listAiProviders().some((provider) => provider.enabled) },
        backup: { lastCreatedAt: lastBackup?.created_at || null, lastSize: lastBackup?.size || null },
        background: { running: background?.isRunning?.() ?? null }
      };
    }
  };

  const api = createApiServer({ config, db, services, logs, events });
  const background = createBackground({ config, services, logs });
  services.background = background;

  const listenPort = Number(port || process.env.ALALAMIA_PORT || config.server.port);
  const listenHost = process.env.ALALAMIA_HOST || config.server.host;
  const address = await api.listen(listenPort, listenHost);
  background.start();
  logs.info('server', 'تشغيل النظام', { port: address.port, version: config.app.version });

  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    background.stop();
    api.close();
    db.close();
  }

  process.on('SIGINT', () => { stop(); process.exit(0); });
  process.on('SIGTERM', () => { stop(); process.exit(0); });

  return { address, config, db, services, api, background, stop };
}

module.exports = { start };
