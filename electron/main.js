'use strict';

const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { start } = require('../src/backend');
const { createWahaManager } = require('./waha/waha-manager');

let mainWindow = null;
let tray = null;
let backend = null;
let quitting = false;
let minimizeToTray = true;
let serverPort = null;
let wahaManager = null;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
}

function iconPath(name = 'icon.png') {
  return path.join(__dirname, '..', 'installer', name);
}

async function bootBackend() {
  const dataDir = path.join(app.getPath('userData'), 'data');
  try {
    backend = await start({ dataDir, port: 4711 });
  } catch (error) {
    if (error.code === 'EADDRINUSE') {
      backend = await start({ dataDir, port: 0 });
    } else {
      throw error;
    }
  }
  serverPort = backend.address.port;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    backgroundColor: '#f4f6fa',
    title: 'نظام العالمية للتجارة الذكي',
    icon: iconPath('icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.loadURL(`http://127.0.0.1:${serverPort}/`);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('close', (event) => {
    if (!quitting && minimizeToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

function showWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  let image = nativeImage.createFromPath(iconPath('tray.png'));
  if (image.isEmpty()) image = nativeImage.createFromPath(iconPath('icon.png')).resize({ width: 24, height: 24 });
  tray = new Tray(image);
  tray.setToolTip('نظام العالمية للتجارة الذكي');
  const menu = Menu.buildFromTemplate([
    { label: 'فتح لوحة التحكم', click: showWindow },
    { type: 'separator' },
    { label: 'حالة الخادم', enabled: false },
    { label: serverPort ? `يعمل على المنفذ ${serverPort}` : 'غير معروف', enabled: false },
    { type: 'separator' },
    { label: 'خروج', click: () => { quitting = true; app.quit(); } }
  ]);
  tray.setContextMenu(menu);
  tray.on('double-click', showWindow);
}

ipcMain.on('settings:autoStart', (event, enabled) => {
  app.setLoginItemSettings({ openAtLogin: !!enabled, path: process.execPath, args: [] });
});
ipcMain.on('settings:minimizeToTray', (event, enabled) => {
  minimizeToTray = !!enabled;
});
ipcMain.handle('app:info', () => ({ version: app.getVersion(), platform: process.platform }));
ipcMain.on('app:quit', () => { quitting = true; app.quit(); });

// Phase 7.2 — WAHA lifecycle. Secrets are generated once and persisted in
// userData (never logged, never committed). The backend's waha service reads
// them via env vars set before bootBackend() in normal app runs.
function loadOrCreateWahaSecrets() {
  const file = path.join(app.getPath('userData'), 'waha-secrets.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed.apiKey && parsed.webhookSecret) return parsed;
  } catch { /* create below */ }
  const secrets = {
    apiKey: crypto.randomBytes(32).toString('hex'),
    webhookSecret: crypto.randomBytes(32).toString('hex')
  };
  try {
    fs.writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
  } catch { /* env fallback still applies */ }
  return secrets;
}

function wahaEntrypoint() {
  if (process.env.ALALAMIA_WAHA_ENTRY) return process.env.ALALAMIA_WAHA_ENTRY;
  const candidates = [
    path.join(process.resourcesPath || '', 'waha', 'dist', 'main.js'),
    path.join(process.resourcesPath || '', 'waha', 'main.js'),
    path.join(__dirname, '..', 'waha', 'dist', 'main.js')
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
}

async function bootstrapWaha(secrets) {
  wahaManager = createWahaManager({
    userDataDir: app.getPath('userData'),
    wahaEntry: wahaEntrypoint(),
    port: 3000,
    apiKey: secrets.apiKey,
    webhookSecret: secrets.webhookSecret,
    webhookUrl: `http://127.0.0.1:${serverPort}/webhooks/waha`,
    engine: process.env.ALALAMIA_WAHA_ENGINE || 'NOWEB',
    session: 'main',
    logger: console
  });
  // Non-blocking: WAHA absence must never delay or break the app.
  wahaManager.ensure().catch((error) => console.warn('[WAHA] ensure failed', error.message));
}

ipcMain.handle('waha:ensure', async () => {
  if (!wahaManager) return { up: false, reason: 'not-initialized' };
  return wahaManager.ensure();
});
ipcMain.handle('waha:status', async () => {
  if (!backend?.services?.waha) return { up: false, status: 'STOPPED', needsQr: false };
  return backend.services.waha.status();
});
ipcMain.handle('waha:qr', async () => {
  if (!backend?.services?.waha) throw new Error('WAHA service unavailable');
  return backend.services.waha.getQrBase64();
});
ipcMain.handle('waha:base-url', () => (wahaManager ? wahaManager.baseUrl : 'http://127.0.0.1:3000'));

app.whenReady().then(async () => {
  try {
    const wahaSecrets = loadOrCreateWahaSecrets();
    if (!process.env.ALALAMIA_WAHA_API_KEY) process.env.ALALAMIA_WAHA_API_KEY = wahaSecrets.apiKey;
    if (!process.env.ALALAMIA_WAHA_WEBHOOK_SECRET) process.env.ALALAMIA_WAHA_WEBHOOK_SECRET = wahaSecrets.webhookSecret;
    await bootBackend();
    createWindow();
    createTray();
    bootstrapWaha(wahaSecrets).catch((error) => console.warn('[WAHA] bootstrap failed', error.message));
  } catch (error) {
    dialog.showErrorBox('تعذر تشغيل النظام', `فشل تشغيل الخادم المحلي:\n${error.message}`);
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && serverPort) createWindow();
  else showWindow();
});

app.on('before-quit', () => {
  quitting = true;
  if (wahaManager) wahaManager.stop().catch(() => {});
  if (backend) backend.stop();
});

app.on('window-all-closed', () => {
  if (!minimizeToTray) app.quit();
});
