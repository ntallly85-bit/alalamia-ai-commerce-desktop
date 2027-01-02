'use strict';

const EventEmitter = require('events');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Database } = require('./db');
const { loadConfig } = require('./config');
const security = require('./security');
const { createLogService } = require('./services/logs');
const { createAuthService } = require('./services/auth');
const { createAdminService } = require('./services/admin');
const { createAiSettingsService } = require('./services/ai-settings');
const { createEnvironmentsService } = require('./services/environments');
const { createSshConnectionsService } = require('./services/ssh-connections');
const { createMessagingService } = require('./services/messaging');
const { createChannelsService } = require('./services/channels');
const { createWhatsAppNumbersService } = require('./services/whatsapp-numbers');
const { createWahaService } = require('./services/waha');
const { createConversionsApiService } = require('./services/conversions-api');
const { createMetaAdsService } = require('./services/meta-ads');
const { createMetaLeadsService } = require('./services/meta-leads');
const { createBackupService, createTaskService } = require('./services/backup');
const { createStoreService } = require('./services/store');
const { createStoreOrdersService } = require('./services/store-orders');
const { createStoreCustomersService } = require('./services/store-customers');
const { createCustomer360Service } = require('./services/customer-360');
const { createStoreAnalyticsService } = require('./services/store-analytics');
const { createOrderDraftsService } = require('./services/order-drafts');
const { createRelayClient } = require('../store-integration/relay-client');
const { createPurchaseSegmentsService } = require('./services/purchase-segments');
const { createFcmCampaignsService } = require('./services/fcm-campaigns');
const { createFcmSender } = require('./services/fcm-sender');
const { createFcmSettingsService } = require('./services/fcm-settings');
const { createDeviceService } = require('./services/devices');
const { createDeviceAuthService } = require('./services/device-auth');
const { createDeviceProvisioningService } = require('./services/device-provisioning');
const { createAndroidPushTokenService } = require('./services/android-push-tokens');
const { createSyncService } = require('./services/sync');
const { createAndroidMessagesService } = require('./services/android-messages');
const { createAndroidDataService } = require('./services/android-data');
const { createJeebPaymentsService } = require('./services/jeeb-payments');
const { BridgeClient } = require('../store-integration/bridge-client');
const { createAgent } = require('../ai-engine/agent');
const { createProvider } = require('../ai-engine/providers');
const { notFound } = require('../shared/errors');
const { createCommandCenter } = require('./services/command-center');
const { createAdminDialogue } = require('./services/admin-dialogue');
const { createDialogueStore } = require('../ai-engine/dialogue');
const { createCapabilitiesService } = require('./services/capabilities');
const { createAutomationCenter } = require('./services/automation-center');
const { createChannelManager } = require('../channels/manager');
const { createKbService } = require('./services/kb');
const { createApiServer } = require('./server');
const { createBackground } = require('./background');
const { createExecutionEngine } = require('./services/execution-engine');
const { createScheduler } = require('./services/scheduler');
const { createExecutionRouter } = require('./services/execution-router');
const { createInMemoryMcpClient } = require('../mcp/client');
const { createMcpSelector } = require('../mcp/selector');
const { createAudienceService } = require('./services/audience');
const { createChannelAdapterRegistry } = require('./services/channel-adapters');
const { createMarketingPreflightService } = require('./services/marketing-preflight');
const { createMarketingTasksService } = require('./services/marketing-tasks');
const { createReminderService } = require('./services/reminders');
const { createEventsService } = require('./services/events');
const { createTemplateService } = require('./services/templates');
const { createOpsService } = require('./services/ops');
const { createRestockNotificationsService } = require('./services/restock-notifications');
const { createQuickSendService } = require('./services/quick-send');
const { createMarketingAiEngine } = require('./marketing-ai/engine');
const { createMarketingAutomationService } = require('./services/marketing-automation');
const { createInventoryFinanceService } = require('./services/inventory-finance');

async function start({ dataDir, port, backgroundEnabled = true } = {}) {
  const root = path.join(__dirname, '..', '..');
  const resolvedDataDir = dataDir || path.join(root, 'data');
  const config = loadConfig({ dataDir: resolvedDataDir, defaultsPath: path.join(root, 'config', 'default.json') });
  if (process.env.ALALAMIA_ANDROID_BASE_URL) config.androidConnection.localBaseUrl = process.env.ALALAMIA_ANDROID_BASE_URL;
  if (process.env.ALALAMIA_ANDROID_EXTERNAL_URL) config.androidConnection.externalBaseUrl = process.env.ALALAMIA_ANDROID_EXTERNAL_URL;
  if (process.env.ALALAMIA_ANDROID_PROFILE) config.androidConnection.profile = process.env.ALALAMIA_ANDROID_PROFILE;
  const db = await new Database(resolvedDataDir).init();
  const logs = createLogService({ db, retentionDays: config.maintenance.logRetentionDays });
  const machineKey = security.loadMachineKey(resolvedDataDir);
  const key = machineKey.key;
  const storedSecrets = ['store.secret', 'channels.secrets', 'employees.totp']
    .filter((name) => db.getSetting(name));
  const keyProblem = machineKey.error
    || (!key && storedSecrets.length)
    || (machineKey.created && storedSecrets.length);
  if (keyProblem) {
    logs.warn('security', 'مفتاح التشفير المحلي غير متاح أو أُنشئ حديثًا مع وجود أسرار مشفّرة', {
      reason: machineKey.error || (machineKey.created ? 'created_with_existing_secrets' : 'missing_key'),
      secrets: storedSecrets
    });
  }

  const events = new EventEmitter();
  events.setMaxListeners(50);
  const rawEmit = events.emit.bind(events);
  events.emit = (name, payload) => {
    rawEmit(name, payload);
    if (name !== 'broadcast') rawEmit('broadcast', name, payload);
    return true;
  };
  logs.setEvents(events);

  const tasks = createTaskService({ db, logs });
  const auth = createAuthService({ db, config, logs, events, key });
  const admin = createAdminService({ db, config, key, logs, events });
  const aiSettings = createAiSettingsService({ db, config });
  aiSettings.seedLocalProvider();
  const sshConnections = createSshConnectionsService({ db, key, logs });
  const sync = createSyncService({ db });
  const messaging = createMessagingService({ db, logs, events, sync });
  const waha = createWahaService({
    baseUrl: process.env.ALALAMIA_WAHA_BASE_URL || config.waha?.baseUrl || 'http://127.0.0.1:3000',
    apiKey: process.env.ALALAMIA_WAHA_API_KEY || config.waha?.apiKey || '',
    webhookSecret: process.env.ALALAMIA_WAHA_WEBHOOK_SECRET || config.waha?.webhookSecret || '',
    session: process.env.ALALAMIA_WAHA_SESSION || config.waha?.session || 'main',
    logs
  });
  // WAHA subprocess manager (backend-owned so QR pairing works headless on
  // Termux too, not only under Electron). Secrets persist in dataDir
  // (waha-secrets.json, mode 0600) unless provided via env/config; the
  // entrypoint is discovered from ALALAMIA_WAHA_ENTRY / config.waha.entry /
  // <repo>/waha/dist/main.js. Missing package => manager reports
  // entrypoint-missing and the rest of the system is unaffected.
  const wahaManager = (() => {
    try {
      const { createWahaManager } = require('./services/waha-manager');
      const secretsFile = path.join(resolvedDataDir, 'waha-secrets.json');
      let stored = {};
      try { stored = JSON.parse(fs.readFileSync(secretsFile, 'utf8')) || {}; } catch { stored = {}; }
      const apiKey = process.env.ALALAMIA_WAHA_API_KEY || config.waha?.apiKey || stored.apiKey || crypto.randomBytes(32).toString('hex');
      const webhookSecret = process.env.ALALAMIA_WAHA_WEBHOOK_SECRET || config.waha?.webhookSecret || stored.webhookSecret || crypto.randomBytes(32).toString('hex');
      if (!stored.apiKey || !stored.webhookSecret) {
        try { fs.writeFileSync(secretsFile, JSON.stringify({ apiKey, webhookSecret }), { mode: 0o600 }); } catch { /* env fallback */ }
      }
      // Keep the service client in sync when secrets came from the local file.
      waha.apiKey = apiKey;
      waha.webhookSecret = webhookSecret;
      const entryCandidates = [
        process.env.ALALAMIA_WAHA_ENTRY,
        config.waha?.entry,
        path.join(root, 'waha', 'dist', 'main.js'),
        path.join(resolvedDataDir, 'waha', 'dist', 'main.js')
      ].filter(Boolean);
      const wahaEntry = entryCandidates.find((candidate) => fs.existsSync(candidate)) || entryCandidates[0];
      const baseUrl = new URL(waha.baseUrl);
      const wahaPort = Number(baseUrl.port) || 3000;
      return createWahaManager({
        userDataDir: resolvedDataDir,
        wahaEntry,
        port: wahaPort,
        apiKey,
        webhookSecret,
        webhookUrl: `http://127.0.0.1:${Number(port ?? process.env.ALALAMIA_PORT ?? config.server.port) || 4711}/webhooks/waha`,
        engine: process.env.ALALAMIA_WAHA_ENGINE || config.waha?.engine || 'NOWEB',
        session: waha.session,
        logger: { info: (m) => logs.info('waha', String(m)), warn: (m) => logs.warn('waha', String(m)), error: (m) => logs.warn('waha', String(m)) }
      });
    } catch (error) {
      logs.warn('waha', 'تعذر تهيئة مدير WAHA؛ سيبقى WAHA معطّلًا', { error: error.message });
      return null;
    }
  })();
  waha.manager = wahaManager;
  const channels = createChannelsService({ db, key, logs, events, waha });
  const whatsappNumbers = createWhatsAppNumbersService({ channels, logs, db });
  const conversionsApi = createConversionsApiService({ db, key, logs });
  const metaAds = createMetaAdsService({ db, key, logs });
  const backup = createBackupService({ db, dataDir: resolvedDataDir, logs, keep: config.maintenance.backupKeep });
  const deviceAuth = createDeviceAuthService({ db, config, logs, events });
  const provisioning = createDeviceProvisioningService({ db, config, logs, events });
  const pushTokens = createAndroidPushTokenService({ db, logs, events });

  const bridge = new BridgeClient({
    getConfig: () => {
      const connection = admin.getConnectionSettings();
      return { ...connection, secret: admin.getStoreSecret() };
    },
    logs,
    connectTimeoutMs: config.store.connectTimeoutMs,
    timeoutMs: config.store.timeoutMs,
    onStatus: (status) => {
      try { db.setSetting('bridge.status', JSON.stringify(status)); } catch { /* ignore */ }
    }
  });
  const metaLeads = createMetaLeadsService({ bridge });
  const store = createStoreService({ bridge, admin, db, logs, config });
  const storeOrders = createStoreOrdersService({ db, store, logs });
  const storeCustomers = createStoreCustomersService({ bridge, logs });
  const customer360 = createCustomer360Service({ db });
  const storeAnalytics = createStoreAnalyticsService({ store, storeCustomers, logs });
  const orderDrafts = createOrderDraftsService({ db, store, logs, config, conversionsApi });
  const whatsappRelay = createRelayClient({ getConfig: () => config.whatsappRelay || {}, logs });
  const purchaseSegments = createPurchaseSegmentsService({ db, store, logs });
  const fcmSender = createFcmSender({ logs, store, mode: config.notifications?.fcm?.mode || 'mock', allowLive: config.notifications?.fcm?.allowLive === true });
  const fcmSettings = createFcmSettingsService({ db, sender: fcmSender, config, logs, bridgeReady: typeof store?.sendFcmCampaign === 'function', store, storeCustomers });
  const audience = createAudienceService({ db, store, logs });
  let capabilities;
  const channelAdapters = createChannelAdapterRegistry({ channels, store, fcmSender, logs, db, getCapabilities: () => capabilities, getFcmCampaigns: () => fcmCampaigns });
  let fcmCampaigns;
  let marketingTasks;
  const execution = createExecutionEngine({
    db, logs, events,
    handlers: {
      'notifications.fcm.simulate': async (payload) => fcmCampaigns.simulate(Number(payload.planId), { mode: payload.mode || 'dry_run' }),
      'notifications.fcm.send': async (payload) => fcmCampaigns.send(Number(payload.planId)),
      'marketing.send': async (payload) => marketingTasks.execute(Number(payload.taskId)),
      'marketing.sms.reconcile': async (payload) => marketingTasks.reconcileSms(Number(payload.taskId)),
    }
  });
  const scheduler = createScheduler({ db, execution, logs });
  fcmCampaigns = createFcmCampaignsService({ db, store, purchaseSegments, logs, sender: fcmSender, scheduler });
  const marketingPreflight = createMarketingPreflightService({ db, audience, adapters: channelAdapters, store, logs });
  marketingTasks = createMarketingTasksService({ db, execution, scheduler, audience, preflight: marketingPreflight, adapters: channelAdapters, logs });
  const eventCalendar = createEventsService({ db, logs });
  const reminders = createReminderService({ db, store, audience, preflight: marketingPreflight, marketingTasks, scheduler, logs });
  const templates = createTemplateService({ db });
  const quickSend = createQuickSendService({ db, audience, preflight: marketingPreflight, adapters: channelAdapters, templates, execution, logs });
  const marketingAi = createMarketingAiEngine({
    db, audience, preflight: marketingPreflight, marketingTasks, adapters: channelAdapters,
    store, templates, logs, config
  });
  // Phase 4: marketing automation (draft-only flows + local monthly report)
  // and inventory/finance basics (read-only reporting). Both wrap existing
  // services; neither sends nor writes store data.
  const marketingAutomation = createMarketingAutomationService({ db, audience, marketingPreflight, marketingTasks, storeAnalytics, logs });
  const inventoryFinance = createInventoryFinanceService({ store });
  const ops = createOpsService({ admin, logs, config });
  const restockNotifications = createRestockNotificationsService({ ops, adapters: channelAdapters, logs });
  execution.register('marketing.reminder.evaluate', async (payload) => reminders.runScheduled(Number(payload.reminderId), payload.mode || 'dry_run'));
  execution.register('marketing.quick_send.reconcile', async (payload) => {
    const outcome = await quickSend.reconcile(Number(payload.sendId));
    return { status: outcome.status === 'failed' ? 'failed' : 'succeeded', sendId: Number(payload.sendId), sendStatus: outcome.status };
  });
  const devices = createDeviceService({ db, logs, events, deviceAuth, pushTokens, autoApprove: process.env.ALALAMIA_ANDROID_AUTO_APPROVE === 'true' || !!config.androidConnection?.autoApproveNewDevices });
  capabilities = createCapabilitiesService({ db, key, logs, events, store, messaging, channels, purchaseSegments, fcmCampaigns, audience, reminders, eventCalendar, templates, marketingPreflight, marketingTasks, ssh: sshConnections, scheduler, orderDrafts });
  const commandCenter = createCommandCenter({ db, logs, admin, messaging, store, capabilities, aiSettings });
  // MCP is an additive protocol layer over the same capability registry. A failure
  // here must not stop the dashboard, so it is recorded and the backend continues.
  let mcp;
  try {
    mcp = await createInMemoryMcpClient({
      capabilities,
      logs,
      config: { mcp: config.mcp },
      // Every tool call keeps the existing command record and approval gate.
      execute: (input) => commandCenter.submitCapability({ ...input, employeeId: input.employeeId ?? null })
    });
  } catch (error) {
    logs.error('mcp', 'تعذر تهيئة MCP داخل العملية', { error: error.message });
    const unavailable = () => Promise.reject(new Error(error.message));
    mcp = { unavailable: true, error: error.message, toolNames: [], tools: [], listTools: unavailable, callTool: unavailable, async close() {}, isClosed: () => true };
  }
  const mcpSelector = createMcpSelector({ mcp, admin, aiSettings, logs });
  const aiStatusShim = { __cachedStatus: null, status: () => aiStatusShim.__cachedStatus };
  const environments = createEnvironmentsService({ db, admin, aiSettings, ssh: sshConnections, bridgeStatus: () => services.bridgeStatus(), listCapabilities: () => capabilities.list(), agent: aiStatusShim });
  const executionRouter = createExecutionRouter({ capabilities, commandCenter, logs });
  execution.register('admin.command', async (payload, job) => logs.withContext({ employeeId: payload.employeeId, sessionId: payload.sessionId || 'default', jobId: job.id }, async () => {
    const result = await commandCenter.submit({ text: payload.text, employeeId: Number(payload.employeeId) || null, execute: true, freshRead: true });
    if (result.id) db.setSetting(`admin.command.context.${result.id}`, JSON.stringify({ employeeId: payload.employeeId, sessionId: payload.sessionId || 'default', jobId: job.id }));
    if (result.status === 'failed') throw Object.assign(new Error('فشل أمر المهمة المجدولة'), { retryable: false });
    return result;
  }));
  const dialogueStore = createDialogueStore({ db });
  const adminDialogue = createAdminDialogue({ db, commandCenter, capabilities, admin, store, messaging, dialogueStore, scheduler, logs, executionRouter, environments, aiSettings, sshConnections, audience, reminders, eventCalendar, marketingPreflight, marketingTasks, mcp, mcpSelector });
  const kb = createKbService({ db, logs });
  const agent = createAgent({ db, dialogueStore, admin, messaging, store, logs, config, commandCenter, orderDrafts, whatsappNumbers, kb });
  let aiStatusRefreshTimer = null;
  aiStatusShim.__refresh = () => {
    try {
      Promise.resolve(agent.status()).then((status) => {
        aiStatusShim.__cachedStatus = status;
      }).catch(() => {});
    } catch {
      // A provider status failure must not affect server startup or shutdown.
    }
  };
  aiStatusShim.__refresh();
  aiStatusRefreshTimer = setInterval(() => aiStatusShim.__refresh?.(), 60000);
  aiStatusRefreshTimer.unref?.();
  const automation = createAutomationCenter({ db, logs, commandCenter });
  commandCenter.attachAutomation(automation);
  const channelManager = createChannelManager({ db, channels, messaging, agent, logs, events, config, whatsappNumbers });
  const androidMessages = createAndroidMessagesService({ db, messaging, logs });
  // Jeeb wallet confirmation (Phase 2 Task 3): live customer notifications stay
  // OFF until the owner enables them; default is dry-run previews only.
  const jeebPayments = createJeebPaymentsService({
    orderDrafts, messaging, channels, fcmSender, logs, events,
    jeebPoint: config.jeeb?.point || process.env.JEEB_POINT || '',
    allowLiveNotify: config.jeeb?.allowLiveNotify === true || process.env.JEEB_ALLOW_LIVE_NOTIFY === 'true'
  });
  const androidData = createAndroidDataService({ db, logs, events, messaging, jeebPayments });

  const services = {
    db, config, logs, events, tasks, execution, scheduler, auth, deviceAuth, pushTokens, sync, androidMessages, androidData, jeebPayments, admin, aiSettings, environments, sshConnections, messaging, channels, conversionsApi, metaAds, metaLeads, backup, bridge, store, storeOrders, storeCustomers, customer360, storeAnalytics, orderDrafts, whatsappRelay, purchaseSegments, fcmSender, fcmSettings, fcmCampaigns, audience, channelAdapters, marketingPreflight, marketingTasks, quickSend, marketingAi, marketingAutomation, inventoryFinance, reminders, eventCalendar, templates, ops, restockNotifications, devices, agent, commandCenter, automation, capabilities,
    dialogueStore, adminDialogue, executionRouter,
    mcp,
    mcpSelector,
    provisioning,
    channelManager, waha, whatsappNumbers, kb,
    async aiProviderModels(providerId) {
      const row = admin.listAiProviders(true).find((item) => item.id === Number(providerId));
      if (!row) throw notFound('المزود غير موجود');
      const provider = createProvider(row);
      if (!provider?.listModels) return { ok: false, models: [], error: 'نوع المزود لا يدعم اكتشاف النماذج', provider: { id: row.id, name: row.name, type: row.type } };
      const result = await provider.listModels({ timeoutMs: Math.min(Number(aiSettings.get().timeoutMs) || 5000, 15000) });
      return { ...result, provider: { id: row.id, name: row.name, type: row.type, model: row.model, baseUrl: row.baseUrl } };
    },
    bridgeStatus() {
      const connection = admin.getConnectionSettings();
      let persisted = null;
      try { persisted = JSON.parse(db.getSetting('bridge.status') || 'null'); } catch { persisted = null; }
      let secretError = null;
      try { admin.getStoreSecret(); } catch (error) { secretError = error.message; }
      const live = bridge.status();
      const lastHealth = bridge.lastHealth || persisted?.lastHealth || null;
      return {
        configured: connection.hasSecret,
        secretReadable: connection.hasSecret && !secretError,
        secretError,
        baseUrl: connection.baseUrl,
        keyId: connection.keyId,
        connected: live.ok === true,
        stage: live.stage || persisted?.stage || null,
        lastSuccessAt: live.lastSuccessAt || persisted?.lastSuccessAt || null,
        lastError: live.lastError || persisted?.lastError || null,
        lastErrorStage: live.lastErrorStage || persisted?.lastErrorStage || null,
        lastCheckAt: live.lastCheckAt || persisted?.lastCheckAt || null,
        consecutiveFailures: live.consecutiveFailures || 0,
        versions: live.versions?.laravel ? live.versions : (persisted?.versions || { laravel: null, php: null }),
        addresses: live.addresses?.length ? live.addresses : (persisted?.addresses || []),
        lastHealth
      };
    },
    async diagnose() {
      const report = await bridge.diagnose();
      return {
        ...report,
        machineKey: { available: !!key, file: machineKey.file, created: !!machineKey.created, error: machineKey.error || null },
        ai: await agent.status(),
        search: store.searchStatus?.() || null
      };
    },
    async diagnostics() {
      const bridgeStatus = this.bridgeStatus();
      const lastBackup = db.get('SELECT created_at, size FROM backups ORDER BY id DESC LIMIT 1');
      const ai = await agent.status();
      return {
        status: 'ok',
        time: new Date().toISOString(),
        database: { ready: !!db.db, file: db.file },
        bridge: {
          configured: bridgeStatus.configured,
          secretReadable: bridgeStatus.secretReadable,
          connected: bridgeStatus.connected,
          stage: bridgeStatus.stage,
          lastSuccessAt: bridgeStatus.lastSuccessAt,
          lastError: bridgeStatus.lastError,
          lastErrorStage: bridgeStatus.lastErrorStage,
          lastCheckAt: bridgeStatus.lastCheckAt,
          laravel: bridgeStatus.connected ? bridgeStatus.versions?.laravel : null,
          php: bridgeStatus.connected ? bridgeStatus.versions?.php : null
        },
        auth: { keyId: bridgeStatus.keyId, secretConfigured: bridgeStatus.configured, secretReadable: bridgeStatus.secretReadable, error: bridgeStatus.secretError },
        fcm: { mode: fcmSender.mode, liveEnabled: fcmSender.liveEnabled, allowLive: config.notifications.fcm.allowLive, configFile: config.__localFile },
        ai: { configured: ai.providers.some((provider) => provider.enabled), ...ai },
        search: store.searchStatus?.() || null,
        backup: { lastCreatedAt: lastBackup?.created_at || null, lastSize: lastBackup?.size || null },
        background: { running: background?.isRunning?.() ?? null }
      };
    }
  };

  const api = createApiServer({ config, db, services, logs, events });
  const background = createBackground({ config, services, logs });
  services.background = background;

  const listenPort = Number(port ?? process.env.ALALAMIA_PORT ?? config.server.port);
  const listenHost = process.env.ALALAMIA_HOST || config.server.host;
  const address = await api.listen(listenPort, listenHost);
  if (backgroundEnabled) background.start();
  logs.info('server', 'تشغيل النظام', { port: address.port, version: config.app.version });

  let stopped = false;
  const onSigint = () => { stop(); process.exit(0); };
  const onSigterm = () => { stop(); process.exit(0); };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  function stop() {
    if (stopped) return;
    stopped = true;
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    if (aiStatusRefreshTimer) clearInterval(aiStatusRefreshTimer);
    try {
      const closing = services.mcp?.close?.();
      if (closing && typeof closing.catch === 'function') closing.catch(() => {});
    } catch { /* MCP shutdown must not block the rest of the stop path */ }
    services.relayPoller?.close();
    // Supervisor loop stops first; WAHA child + DB are handled below and
    // their persisted data (sessions, sqlite file) is never touched here.
    try { services.supervisor?.close?.(); } catch { /* shutdown must not block */ }
    try { services.waha?.manager?.stop?.()?.catch?.(() => {}); } catch { /* WAHA child stop must not block shutdown */ }
    background.stop();
    api.close();
    db.close();
  }

  return { address, config, db, services, api, background, stop };
}

module.exports = { start };
