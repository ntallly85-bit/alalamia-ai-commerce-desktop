'use strict';

const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const { start } = require('../src/backend');

let mainWindow = null;
let tray = null;
let backend = null;
let quitting = false;
let minimizeToTray = true;
let serverPort = null;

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

app.whenReady().then(async () => {
  try {
    await bootBackend();
    createWindow();
    createTray();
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
  if (backend) backend.stop();
});

app.on('window-all-closed', () => {
  if (!minimizeToTray) app.quit();
});
