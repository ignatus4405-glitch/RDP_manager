'use strict';
// Disposable Windows CI: real Electron windows, lock preload/IPC, coordinator
// and native helper. The clock and authentication server are fixtures; this is
// not physical input, production startup or installed-client verification.
const {app,BrowserWindow,ipcMain,powerMonitor}=require('electron');
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process');
const {createLockCoordinator}=require('../../lock-coordinator');
const {createLockRecoveryGuard}=require('../../lock-recovery-guard');
const {createApplicationIdleController}=require('../../application-idle-controller');
const {createWindowsActivitySource}=require('../../windows-activity-source');
const {registerLockIpc}=require('../../lock-ipc');
const sid='a'.repeat(43),user={id:1,username:'fixture',disabled:false,must_change_password:false};
const timeout=setTimeout(()=>{console.error('Activity lock integration timed out');app.exit(1);},45000);
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitFor(fn,label){const until=Date.now()+10000;while(Date.now()<until){if(fn())return;await delay(50);}throw Error('Timed out: '+label);}
let main,child,controller,guard,dir;
async function run(){
 assert.equal(process.platform,'win32');assert.ok(process.env.CI && process.env.RUNNER_TEMP && fs.existsSync(process.env.RDP_IDLE_HOOK_FIXTURE||''));
 await app.whenReady();
 main=new BrowserWindow({show:true,width:400,height:300,webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true}});
 await main.loadURL('data:text/html,<p>fixture</p>');
 const raw=main.getNativeWindowHandle(),handle=(raw.length===8?raw.readBigUInt64LE():BigInt(raw.readUInt32LE())).toString();
 let output='',time=0,timer,installed=0,viewLocked=false,delayProof=false,releaseProof;
 const input=createWindowsActivitySource({executable:process.env.RDP_IDLE_HOOK_FIXTURE,handle,spawnProcess:(...args)=>{
  child=spawn(...args);child.stdout.on('data',data=>{output+=data.toString();});return child;
 }});
 const ok=data=>({ok:true,status:200,json:async()=>data});
 const fetch=async(url,options={})=>{
  if(url.endsWith('/api/me'))return ok({user,session_id:sid});
  if(url.endsWith('/lock-settings'))return ok({idle_minutes:15});
  if(url.endsWith('/reauth')){
   if(JSON.parse(options.body).password!=='correct')return {ok:false,status:401};
   if(delayProof)await new Promise(resolve=>{releaseProof=resolve;});
   return ok({user,session_id:sid,token:'renewed-fixture-token'});
  }
  throw Error('Unexpected fixture route');
 };
 dir=fs.mkdtempSync(path.join(os.tmpdir(),'rdpm-activity-lock-'));
 guard=createLockRecoveryGuard({directory:dir,mayRelease:()=>true});assert.equal(guard.arm().armed,true);
 controller=createLockCoordinator({fetch,powerMonitor,BrowserWindow,getMainWindow:()=>main,
  webAppView:{setLocked:value=>{viewLocked=value;}},recoveryGuard:guard,installToken:async token=>{assert.equal(token,'renewed-fixture-token');installed++;return true;},exitSession:async()=>false,
  timerFactory:options=>(timer=createApplicationIdleController({...options,startInput:input,now:()=>time}))});
 registerLockIpc({ipcMain,getCoordinator:()=>controller,requireClientWindow:()=>{throw Error('not used');}});
 assert.equal(await controller.start('https://fixture.invalid','fixture-token'),true);
 try { await waitFor(()=>output.includes('READY\n') && output.includes('ALIVE\n'),'native helper heartbeat'); }
 catch(error){error.message+=`; output=${JSON.stringify(output)}; exit=${child?.exitCode}; signal=${child?.signalCode}`;throw error;}
 time=900000;timer.check();assert.equal(controller.isLocked(),true);assert.equal(main.isVisible(),false);assert.equal(viewLocked,true);
 async function lockWindow(){
  await waitFor(()=>BrowserWindow.getAllWindows().some(w=>w!==main && !w.isDestroyed()),'lock window');
  const lock=BrowserWindow.getAllWindows().find(w=>w!==main && !w.isDestroyed());
  await waitFor(()=>!lock.isDestroyed() && !lock.webContents.isLoadingMainFrame() && lock.webContents.getURL().startsWith('file:'),'lock page');
  return lock;
 }
 let lock=await lockWindow();
 assert.deepEqual(await lock.webContents.executeJavaScript("window.lockWindow.verify('wrong')"),{ok:false,code:'invalid'});assert.equal(main.isVisible(),false);
 // Renderer may close before its successful IPC response is delivered.
 void lock.webContents.executeJavaScript("window.lockWindow.verify('correct')").catch(()=>{});
 await waitFor(()=>!controller.isLocked() && main.isVisible(),'successful fixture authentication');assert.equal(viewLocked,false);assert.equal(installed,1);
 // Lock a second time, then kill the real helper while a correct fixture
 // password response is held back. The old proof must not install its token.
 time=1800000;timer.check();assert.equal(controller.isLocked(),true);assert.equal(main.isVisible(),false);assert.equal(viewLocked,true);
 lock=await lockWindow();delayProof=true;
 const pending=lock.webContents.executeJavaScript("window.lockWindow.verify('correct')");
 await waitFor(()=>typeof releaseProof==='function','pending fixture password proof');
 const revision=controller.securityRevision();child.kill();
 await waitFor(()=>controller.securityRevision()>revision,'helper termination invalidates pending proof');
 delayProof=false;releaseProof();assert.deepEqual(await pending,{ok:false,code:'stale'});assert.equal(installed,1);
 assert.equal(controller.isLocked(),true);assert.equal(main.isVisible(),false);assert.equal(viewLocked,true);
 const failed=await lock.webContents.executeJavaScript("window.lockWindow.verify('correct')");
 assert.deepEqual(failed,{ok:false,code:'offline'});assert.equal(controller.isLocked(),true);assert.equal(main.isVisible(),false);assert.equal(viewLocked,true);
 console.log('Native helper and experimental coordinator: simulated idle lock, fixture reauth, stale pending proof on helper failure; physical input not tested');
}
function finish(code){
 clearTimeout(timeout);try{controller?.stop();}catch{}try{child?.kill();}catch{}
 for(const window of BrowserWindow.getAllWindows())try{window.destroy();}catch{}
 try{if(dir)fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});}catch{}
 app.exit(code);
}
run().then(()=>finish(0),error=>{console.error(error);finish(1);});
