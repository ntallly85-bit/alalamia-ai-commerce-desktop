'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('alalamia', {
  setAutoStart: (enabled) => ipcRenderer.send('settings:autoStart', !!enabled),
  setMinimizeToTray: (enabled) => ipcRenderer.send('settings:minimizeToTray', !!enabled),
  info: () => ipcRenderer.invoke('app:info'),
  quit: () => ipcRenderer.send('app:quit')
});
