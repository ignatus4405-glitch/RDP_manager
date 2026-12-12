'use strict';
// Windows CI smoke with real Electron windows, preload and IPC. OS events and
// auth responses are simulated; the WebSocket is a generic connection, not RDP.
const {app,BrowserWindow,ipcMain}=require('electron');
const {EventEmitter}=require('node:events');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const assert=require('node:assert/strict'),http=require('node:http');
const {WebSocket,WebSocketServer}=require('ws');
const {createLockCoordinator}=require('../../lock-coordinator');
const {createLockRecoveryGuard}=require('../../lock-recovery-guard');
const {createWebAppView}=require('../../web-app-view');
const {registerLockIpc}=require('../../lock-ipc');
const sid='a'.repeat(43),user={id:1,username:'fixture',disabled:false,must_change_password:false};
const timeout=setTimeout(()=>{console.error('Electron idle lock smoke timed out');app.exit(1);},60000);
let main,webApp,server,wss,ws,guard,controller;
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rdpm-lock-smoke-'));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitFor(predicate,description){const until=Date.now()+10000;while(Date.now()<until){if(predicate())return;await delay(50);}throw new Error('Timed out: '+description);}
async function run(){
  assert.equal(process.platform,'win32');await app.whenReady();
  server=http.createServer();wss=new WebSocketServer({server});wss.on('connection',socket=>socket.on('message',data=>socket.send(data)));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  ws=new WebSocket(`ws://127.0.0.1:${server.address().port}`);await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
  async function echo(text){const response=new Promise(resolve=>ws.once('message',data=>resolve(data.toString())));ws.send(text);assert.equal(await response,text);}
  main=new BrowserWindow({width:640,height:480,show:true,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
  await main.loadURL('data:text/html,<html><body>fixture</body></html>');
  webApp=createWebAppView(()=>main);
  webApp.open({url:'https://127.0.0.1:1/',username:'',password:'',bounds:{x:0,y:0,width:300,height:200}});
  const view=main.contentView.children.find(child=>child.webContents);
  assert.ok(view,'real WebContentsView not attached');assert.equal(view.getVisible(),true);
  guard=createLockRecoveryGuard({directory:dir,mayRelease:()=>true});assert.equal(guard.arm().armed,true);
  const monitor=new EventEmitter();monitor.getSystemIdleTime=()=>0;
  let delayed=false,releaseVerification=null,installed=0;const errors=[];
  const ok=data=>({ok:true,status:200,json:async()=>data});
  const fetch=async(url,options={})=>{
    if(url.endsWith('/api/me'))return ok({user,session_id:sid});
    if(url.endsWith('/lock-settings'))return ok({idle_minutes:15});
    if(url.endsWith('/reauth')){
      if(JSON.parse(options.body).password!=='correct')return {ok:false,status:401};
      if(delayed)await new Promise(resolve=>{releaseVerification=resolve;});
      return ok({user,session_id:sid,token:'renewed-fixture-token'});
    }
    throw Error('Unexpected test route');
  };
  controller=createLockCoordinator({fetch,powerMonitor:monitor,BrowserWindow,getMainWindow:()=>main,webAppView:webApp,recoveryGuard:guard,installToken:async token=>{assert.equal(token,'renewed-fixture-token');installed++;return true;},exitSession:async()=>false,onError:error=>errors.push(error.message)});
  registerLockIpc({ipcMain,getCoordinator:()=>controller,requireClientWindow:()=>{throw Error('not used');}});
  assert.equal(await controller.start('https://fixture.invalid','fixture-token'),true);
  await echo('before'); monitor.emit('lock-screen');
  assert.equal(controller.isLocked(),true);assert.equal(main.isVisible(),false);assert.equal(view.getVisible(),false);
  const lock=BrowserWindow.getAllWindows().find(window=>window!==main);assert.ok(lock,'lock window not created');
  await waitFor(()=>!lock.isDestroyed() && !lock.webContents.isLoadingMainFrame() && lock.webContents.getURL().startsWith('file:'),'lock document');
  await waitFor(()=>lock.isVisible(),'visible lock window');await echo('locked');
  const invalid=await lock.webContents.executeJavaScript("window.lockWindow.verify('wrong')");
  assert.deepEqual(invalid,{ok:false,code:'invalid'});assert.equal(main.isVisible(),false);
  delayed=true;const stale=lock.webContents.executeJavaScript("window.lockWindow.verify('correct')");
  await waitFor(()=>!!releaseVerification,'pending verification');monitor.emit('suspend');releaseVerification();
  assert.deepEqual(await stale,{ok:false,code:'stale'});assert.equal(main.isVisible(),false);assert.equal(installed,0);
  delayed=false;webApp.setLocked(true,'reauth');
  // The window closes as the successful IPC is returned; a destroyed renderer
  // may reject executeJavaScript even though the unlock itself succeeded.
  void lock.webContents.executeJavaScript("window.lockWindow.verify('correct')").catch(()=>{});
  await waitFor(()=>!controller.isLocked() && main.isVisible(),'successful reveal');
  assert.equal(installed,1);assert.equal(view.getVisible(),false,'reauth owner must still hide the view');
  webApp.setLocked(false,'reauth');assert.equal(view.getVisible(),true);await echo('unlocked');
  assert.equal(controller.stop(),true);assert.deepEqual(errors,[]);assert.equal(guard.release(),true);
  console.log('Electron idle lock smoke passed: real windows/IPC, simulated auth and OS events, generic WebSocket');
}
async function finish(code){
  clearTimeout(timeout);try{webApp?.close();}catch{}try{ws?.terminate();}catch{}try{for(const c of wss?.clients||[])c.terminate();wss?.close();server?.close();}catch{}
  for(const win of BrowserWindow.getAllWindows())try{win.destroy();}catch{}
  try{fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});}catch{}
  app.exit(code);
}
run().then(()=>finish(0),error=>{console.error(error);void finish(1);});
