'use strict';
// Exercise actual application main.js, renderer and preload on a disposable
// Windows runner. This is a smoke test, not a substitute for RDP/SFTP GUI tests.
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const manager=process.env.RDP_S09_MANAGER==='1';
if(manager) process.argv.push('--server-manager');
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rdp-main-ipc-'));
const foreignFile=path.join(directory,'foreign.html');fs.writeFileSync(foreignFile,'<!doctype html><title>Foreign</title>');
let main, foreign;
const timeout=setTimeout(()=>{console.error('Main Electron IPC smoke timed out');app.exit(1);},45000);
function cleanup(code){clearTimeout(timeout);foreign?.destroy();main?.destroy();try{fs.rmSync(directory,{recursive:true,force:true});}catch{}app.exit(code);}
app.once('browser-window-created',(_event,window)=>{
  main=window;
  window.webContents.once('did-finish-load',async()=>{
    try {
      const result=await window.webContents.executeJavaScript(`(async()=>({
        version:await window.rdpManager.version(),state:await window.rdpManager.updates.state(),
        service:typeof window.rdpManager.server, ssh:typeof window.rdpManager.ssh,
        button:!!document.getElementById(${JSON.stringify(manager?'btnStart':'btnLogin')}),
        status:window.rdpManager.server ? await window.rdpManager.server.status() : null,
        clipboard:window.rdpManager.readClipboard ? typeof await window.rdpManager.readClipboard() : null,
        virtual:window.rdpManager.fileTransfer ? typeof await window.rdpManager.fileTransfer.virtualAvailable() : null
      }))()`);
      assert.equal(result.version,app.getVersion());assert.ok(result.state);assert.equal(result.button,true);
      if(manager){assert.equal(result.service,'object');assert.equal(result.ssh,'undefined');assert.equal(typeof result.status,'object');}
      else {assert.equal(result.service,'undefined');assert.equal(result.ssh,'object');assert.equal(result.clipboard,'string');assert.equal(result.virtual,'boolean');}
      foreign=new BrowserWindow({show:false,webPreferences:{preload:path.resolve(__dirname,'../../preload.js'),sandbox:true,contextIsolation:true,nodeIntegration:false}});
      await foreign.loadFile(foreignFile);
      const denied=await foreign.webContents.executeJavaScript(`(async()=>{try {await window.rdpManager.readClipboard();return false;}catch{return true;}})()`);
      assert.equal(denied,true,'foreign window reached the real clipboard handler');
      console.log(`Real main.js IPC smoke passed: ${manager?'server manager':'client'}`);cleanup(0);
    } catch(error){console.error('Real main.js IPC smoke failed:',error);cleanup(1);}
  });
});
require('../../main');
