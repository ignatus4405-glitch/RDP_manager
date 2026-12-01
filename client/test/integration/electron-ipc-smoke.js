'use strict';
// Run with Electron on an isolated GUI-capable CI runner; checks actual
// sandboxed preload behavior, not just a Node mock. No external network.
const {app, BrowserWindow, ipcMain}=require('electron');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path'), assert=require('node:assert/strict');
const {requireWindowFrame, protectLocalWindow}=require('../../ipc-access');
const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'rdp-ipc-electron-'));
const file=path.join(temporary,'smoke.html'); fs.writeFileSync(file,'<!doctype html><title>IPC test</title>');
let active, activeFile = file;
const fullPages = process.env.RDP_S09_FULL_PAGES === '1';
// Keep the harness alive between the two independent windows.
app.on('window-all-closed', () => {});
ipcMain.handle('app-version',event=>{
  try {requireWindowFrame(event,active,activeFile);} catch (error) {
    console.error('IPC frame diagnostics', JSON.stringify({sameSender:event.sender===active.webContents,sameFrame:event.senderFrame===active.webContents.mainFrame,frameURL:event.senderFrame?.url,mainURL:active.webContents.mainFrame?.url,expected:require('node:url').pathToFileURL(activeFile).href}));
    throw error;
  }
  return 'test-version';
});
ipcMain.handle('update-state',event=>{requireWindowFrame(event,active,activeFile);return {phase:'idle'};});
ipcMain.handle('server-manager-status',event=>{requireWindowFrame(event,active,activeFile);return {supported:true,installed:true,state:'running'};});
ipcMain.handle('server-manager-logs',event=>{requireWindowFrame(event,active,activeFile);return {logFile:'test.log',exists:false,text:''};});
ipcMain.handle('server-manager-update-check',event=>{requireWindowFrame(event,active,activeFile);return {current:'1.0.0',latest:'1.0.0',available:false,releaseUrl:'https://github.com/'};});
ipcMain.handle('update-check',event=>{requireWindowFrame(event,active,activeFile);return {phase:'idle',supported:false};});
const timer=setTimeout(()=>{console.error('Electron IPC test timed out');app.exit(1);},30000);
app.whenReady().then(async()=>{
  for (const mode of ['client','manager']) {
    const preload=path.resolve(__dirname,mode==='client'?'../../preload.js':'../../preload-server-manager.js');
    activeFile = fullPages ? path.resolve(__dirname, mode === 'client' ? '../../renderer/index.html' : '../../renderer/server-manager.html') : file;
    active=new BrowserWindow({show:false,webPreferences:{preload,sandbox:true,contextIsolation:true,nodeIntegration:false}});
    protectLocalWindow(active,activeFile);
    for (const type of ['will-navigate','will-redirect']) active.webContents.on(type, (_event,target)=>console.log('Navigation diagnostic',mode,type,String(target)));
    active.webContents.on('did-fail-load',(_event,code,description,url,main)=>console.log('Load diagnostic',mode,code,description,url,main));
    console.log('Loading Electron test',mode);
    await active.loadFile(activeFile);
    const result=await active.webContents.executeJavaScript(`(async()=>({
      bridge:typeof window.rdpManager, process:typeof window.process, require:typeof window.require,
      service:typeof window.rdpManager?.server, ssh:typeof window.rdpManager?.ssh,
      platform:window.rdpManager?.platform, version:await window.rdpManager.version(),
      update:(await window.rdpManager.updates.state()).phase,
      status:window.rdpManager.server ? (await window.rdpManager.server.status()).state : null
    }))()`);
    assert.equal(result.bridge,'object');assert.equal(result.process,'undefined');assert.equal(result.require,'undefined');
    assert.equal(result.version,'test-version');assert.equal(result.update,'idle');
    if(mode==='client'){assert.equal(result.service,'undefined');assert.equal(result.ssh,'object');assert.equal(result.platform,process.platform);}
    else {assert.equal(result.service,'object');assert.equal(result.ssh,'undefined');assert.equal(result.status,'running');}
    if (fullPages) {
      const initialized = await active.webContents.executeJavaScript(mode === 'client'
        ? `typeof window.connectionAudit === 'object' && !!document.getElementById('btnLogin')`
        : `!!document.getElementById('btnStart') && !!document.getElementById('btnCheckUpdates')`);
      assert.equal(initialized,true, `${mode} renderer did not initialize`);
    }
    const open=await active.webContents.executeJavaScript("window.open('https://example.invalid/') === null");
    assert.equal(open,true);
    active.destroy();active=null;
  }
  console.log('Sandboxed Electron IPC preload smoke passed');clearTimeout(timer);fs.rmSync(temporary,{recursive:true,force:true});app.exit(0);
}).catch(error=>{console.error('Electron IPC smoke failed:',error);clearTimeout(timer);if(active)active.destroy();fs.rmSync(temporary,{recursive:true,force:true});app.exit(1);});
