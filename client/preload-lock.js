'use strict';
const { contextBridge, ipcRenderer } = require('electron');
// This preload is only used by the local, sandboxed lock document. The main
// process must validate the sender frame for both channels.
contextBridge.exposeInMainWorld('lockWindow', {
  verify: password => ipcRenderer.invoke('idle-lock-window-verify', password),
  cancelExit: () => ipcRenderer.invoke('idle-lock-window-cancel-exit'),
  exit: force => ipcRenderer.invoke('idle-lock-window-exit', force === true),
});
