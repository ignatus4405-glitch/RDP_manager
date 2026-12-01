'use strict';
// Server Manager exposes only its own service, version and update controls.
const { contextBridge, ipcRenderer } = require('electron');
function bindChannel(channel, cb) {
  if (typeof cb !== 'function') throw new TypeError('Callback required');
  const listener = (_event, value) => cb(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}
contextBridge.exposeInMainWorld('rdpManager', {
  version: () => ipcRenderer.invoke('app-version'),
  updates: {
    check: () => ipcRenderer.invoke('update-check'),
    state: () => ipcRenderer.invoke('update-state'),
    install: () => ipcRenderer.invoke('update-install'),
    onState: (cb) => bindChannel('update-state', cb),
  },
  /** Управление локальной службой Windows — доступно только из отдельного окна Server Manager. */
  server: {
    status: () => ipcRenderer.invoke('server-manager-status'),
    action: (action) => ipcRenderer.invoke('server-manager-action', action),
    logs: () => ipcRenderer.invoke('server-manager-logs'),
    openLogFolder: () => ipcRenderer.invoke('server-manager-open-log-folder'),
    openPanel: () => ipcRenderer.invoke('server-manager-open-panel'),
    checkUpdates: () => ipcRenderer.invoke('server-manager-update-check'),
    openRelease: (url) => ipcRenderer.invoke('server-manager-open-release', url),
    onUpdateResult: (cb) => bindChannel('server-manager-update', cb),
    onToast: (cb) => bindChannel('server-manager-toast', cb),
  },
});
