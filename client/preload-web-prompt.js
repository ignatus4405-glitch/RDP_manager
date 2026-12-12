'use strict';
const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('webPrompt',Object.freeze({options:()=>ipcRenderer.invoke('web-prompt-options'),submit:value=>ipcRenderer.invoke('web-prompt-result',value)}));
