'use strict';
// Launched only with an inherited IPC channel. No application window, tokens,
// credentials or remote session handles are passed to this disposable process.
const {app, dialog, BrowserWindow, ipcMain} = require('electron');
const path = require('node:path');
const {requireWindowFrame,protectLocalWindow}=require('./ipc-access');
if (!process.send || !process.connected || !process.env.RDP_MANAGER_DIALOG_PROFILE) process.exit(1);
// Avoid sharing Chromium caches with the parent or another helper. The parent
// removes this disposable profile only after this process has exited.
app.setPath('userData', process.env.RDP_MANAGER_DIALOG_PROFILE);
app.setPath('sessionData', process.env.RDP_MANAGER_DIALOG_PROFILE);
let started = false;
async function showPrompt(options) {
  if (typeof options.title !== 'string' || options.title.length > 256 || typeof options.message !== 'string' || options.message.length > 4096 || typeof options.defaultValue !== 'string' || options.defaultValue.length > 4096) throw new Error('Invalid prompt');
  const page=path.join(__dirname,'renderer','web-prompt.html');
  const win=new BrowserWindow({width:500,height:280,minWidth:400,minHeight:240,show:false,resizable:false,autoHideMenuBar:true,title:options.title,webPreferences:{preload:path.join(__dirname,'preload-web-prompt.js'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
  protectLocalWindow(win,page);
  return new Promise((resolve,reject)=>{
    let done=false;
    function finish(value) { if(done)return;done=true;ipcMain.removeHandler('web-prompt-options');ipcMain.removeHandler('web-prompt-result');resolve(value); }
    ipcMain.handle('web-prompt-options',event=>{requireWindowFrame(event,win,page);return {message:options.message,defaultValue:options.defaultValue};});
    ipcMain.handle('web-prompt-result',(event,value)=>{
      requireWindowFrame(event,win,page);
      if (value !== null && (typeof value !== 'string' || value.length>4096)) throw new TypeError('Invalid prompt result');
      finish(value === null ? {canceled:true} : {canceled:false,value});
    });
    win.once('closed',()=>finish({canceled:true}));
    win.once('ready-to-show',()=>{if(!win.isDestroyed())win.show();});
    win.webContents.once('render-process-gone',()=>{finish({canceled:true});if(!win.isDestroyed())win.destroy();});
    Promise.resolve(win.loadFile(page)).catch(error=>{if(!done){done=true;ipcMain.removeHandler('web-prompt-options');ipcMain.removeHandler('web-prompt-result');reject(error);}});
  });
}
process.on('disconnect', () => app.exit(1));
process.on('message', async message => {
  if (started || !message || message.type !== 'dialog' || !['showMessageBox','showOpenDialog','showSaveDialog','showPrompt'].includes(message.method) || !message.options || typeof message.options !== 'object' || Array.isArray(message.options)) return;
  started = true;
  try {
    await app.whenReady();
    if (!process.connected) return app.exit(1);
    const value = message.method === 'showPrompt' ? await showPrompt(message.options) : await dialog[message.method](message.options);
    if (!process.connected) return app.exit(1);
    process.send({type:'result', value}, () => app.exit(0));
  } catch { app.exit(1); }
});
