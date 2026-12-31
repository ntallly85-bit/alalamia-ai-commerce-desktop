'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('alalamia', {
  setAutoStart: (enabled) => ipcRenderer.send('settings:autoStart', !!enabled),
  setMinimizeToTray: (enabled) => ipcRenderer.send('settings:minimizeToTray', !!enabled),
  info: () => ipcRenderer.invoke('app:info'),
  quit: () => ipcRenderer.send('app:quit'),
  waha: {
    ensure: () => ipcRenderer.invoke('waha:ensure'),
    status: () => ipcRenderer.invoke('waha:status'),
    qr: () => ipcRenderer.invoke('waha:qr'),
    baseUrl: () => ipcRenderer.invoke('waha:base-url')
  }
});
