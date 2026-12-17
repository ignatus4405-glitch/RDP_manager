'use strict';
// Disposable Windows CI only. Real source-mode Electron app, managed server,
// and embedded IronRDP session against the runner's temporary RDP account.
// The lock-screen event is simulated; no user secrets or clipboard data logged.
const {app,BrowserWindow,powerMonitor}=require('electron');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const childProcess=require('node:child_process'),{spawn}=childProcess,{promisify}=require('node:util');const assert=require('node:assert/strict'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rdpm-real-lock-'));
const profile=path.join(dir,'profile');fs.mkdirSync(profile,{recursive:true});app.setPath('userData',profile);app.setPath('sessionData',profile);
process.env.RDP_MANAGER_TEST_IDLE_LOCK='1';
process.env.RDP_MANAGER_TEST_APPLICATION_IDLE='1';
process.env.RDP_MANAGER_TEST_IDLE_HELPER=process.env.RDP_IDLE_HOOK_FIXTURE;
const managerPassword='Fixture-Manager-Password-9876!',initialPassword='Fixture-Initial-Password-1234!';
const deadline=setTimeout(()=>{console.error('Real RDP lock smoke timed out');void finish(1);},240000);
let child,main,base,pickerChild,idleChild,idleOutput='',releaseIdle,serverOutput='',remoteWork,remoteTask;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitFor(fn,label,timeout=20000){const until=Date.now()+timeout;let result;while(Date.now()<until){result=await fn();if(result)return result;await delay(100);}throw new Error('Timed out: '+label);}
async function port(){return new Promise((resolve,reject)=>{const s=net.createServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});}
async function post(route,body,token){const response=await fetch(base+route,{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});if(!response.ok)throw Error(`Fixture API ${route}: ${response.status}`);return response.json();}
async function run(){
  assert.equal(process.platform,'win32');assert.equal(process.env.RDP_S06_WINDOWS_TEST,'1');assert.ok(process.env.RDP_S06_USERNAME && process.env.RDP_S06_PASSWORD);assert.ok(fs.existsSync(process.env.RDP_IDLE_HOOK_FIXTURE || ''));
  const p=await port();base=`http://127.0.0.1:${p}`;
  const env={...process.env,RDP_MANAGER_ADMIN_PASSWORD:initialPassword,RDP_MANAGER_SECRET:'isolated-rdp-lock-secret',RDP_MANAGER_PORT:String(p),RDP_MANAGER_HOST:'127.0.0.1',RDP_MANAGER_DATA:path.join(dir,'server'),RDP_MANAGER_LOG_DIR:path.join(dir,'logs')};
  delete env.ELECTRON_RUN_AS_NODE;
  child=spawn('node',[path.join(__dirname,'../../../server/src/index.js')],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  for(const stream of [child.stdout,child.stderr])stream.on('data',data=>{serverOutput=(serverOutput+data).slice(-4000);});
  child.on('error',error=>{serverOutput=error.message;});
  await waitFor(async()=>{try{return (await fetch(base+'/api/health',{signal:AbortSignal.timeout(1000)})).ok;}catch{return false;}},'fixture server',30000);
  const initial=await post('/api/login',{username:'admin',password:initialPassword,managed_session:true});
  const changed=await post('/api/change-password',{current_password:initialPassword,new_password:managerPassword},initial.token);
  const created=await post('/api/connections',{type:'rdp',name:'RDP lock fixture',address:'127.0.0.1',port:3389},changed.token);
  const conn=created.connection;assert.ok(conn?.id);
  let gotMain;const mainReady=new Promise(resolve=>{gotMain=resolve;});
  app.on('browser-window-created',(_event,window)=>{if(!main){main=window;window.webContents.once('did-finish-load',()=>gotMain());}});
  // Hold the actual helper's READY briefly to verify the real login does not
  // reveal authenticated content until the main process receives readiness.
  childProcess.spawn=(exe,args,options)=>{
    const proc=spawn(exe,args,options);
    if(Array.isArray(args) && args.some(arg=>typeof arg==='string' && arg.endsWith('dialog-worker.js')))pickerChild=proc;
    if(exe===process.env.RDP_IDLE_HOOK_FIXTURE){
      idleChild=proc;let hold=true;const buffered=[],emit=proc.stdout.emit;
      proc.stdout.emit=function(event,...values){
        if(event==='data'){idleOutput+=values[0].toString();if(hold){buffered.push(values[0]);return true;}}
        return emit.call(this,event,...values);
      };
      releaseIdle=()=>{hold=false;for(const data of buffered)emit.call(proc.stdout,'data',data);};
    }
    return proc;
  };
  require('../../main');await mainReady;
  const evalInMain=code=>main.webContents.executeJavaScript(code);
  await evalInMain(`document.getElementById('serverUrl').value=${JSON.stringify(base)};document.getElementById('loginUsername').value='admin';document.getElementById('loginPassword').value=${JSON.stringify(managerPassword)};document.getElementById('btnLogin').click();`);
  await waitFor(()=>idleChild && idleOutput.includes('READY\n'),'native helper READY',10000);
  assert.equal(await evalInMain("document.getElementById('appView').classList.contains('hidden')"),true,'authenticated content must remain hidden until helper READY is delivered');
  releaseIdle();
  await waitFor(()=>evalInMain("!document.getElementById('appView').classList.contains('hidden')"),'manager login',30000);
  await waitFor(()=>idleOutput.includes('ALIVE\n'),'native activity heartbeat',10000);
  await evalInMain(`openEmbeddedRdp(${JSON.stringify(conn)});document.getElementById('rdpUsername').value=${JSON.stringify(process.env.RDP_S06_USERNAME)};document.getElementById('rdpPassword').value=${JSON.stringify(process.env.RDP_S06_PASSWORD)};document.getElementById('rdpConnectBtn').click();`);
  const result=await waitFor(()=>evalInMain(`(()=>{const d=document.querySelector('dialog.action-confirm-dialog[open]');if(d)return 'confirm';const s=document.getElementById('rdpStatus').dataset.kind;return s==='connected'?'connected':s==='error'?'error':null;})()`),'RDP certificate or connection',45000);
  if(result==='confirm')await evalInMain("document.querySelector('dialog.action-confirm-dialog[open] .btn-primary').click()");
  if(result==='error')throw Error('RDP connection failed before confirmation: '+await evalInMain("document.getElementById('rdpFormError').textContent"));
  await waitFor(()=>evalInMain("document.getElementById('rdpStatus').dataset.kind==='connected'"),'embedded RDP connection',45000);
  assert.equal(await evalInMain('window.__rdpLockSmokeSession=rdpSession.session;!!window.__rdpLockSmokeSession'),true);
  assert.equal(await evalInMain("document.getElementById('rdpFileInput').disabled"),true);
  // Prove data crosses the live RDP channel, not just that the UI still says
  // connected. The worker lives in the disposable remote interactive session.
  // RDP status can become connected before the remote desktop's logon and
  // clipboard service are ready for an interactive scheduled task.
  await waitFor(async()=>{
    try {
      const {stdout}=await promisify(childProcess.execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',"if (Get-Process rdpclip -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 }) { 'ready' }"],{timeout:5000,windowsHide:true});
      return stdout.trim()==='ready';
    } catch { return false; }
  },'remote desktop clipboard service',45000);
  const suffix=crypto.randomBytes(8).toString('hex');
  remoteWork=path.join(process.env.PUBLIC,`rdp-lock-ci-${suffix}`);remoteTask=`RdpLockCi-${suffix}`;
  fs.mkdirSync(remoteWork);fs.copyFileSync(path.join(__dirname,'windows-rdp-lock-clipboard-worker.ps1'),path.join(remoteWork,'worker.ps1'));
  const launcher=path.join(__dirname,'../../../server/test/integration/windows-rdp-clipboard-launcher.ps1');
  await promisify(childProcess.execFile)('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',launcher,'-WorkDir',remoteWork,'-UserName',process.env.RDP_S06_USERNAME,'-TaskName',remoteTask],{timeout:30000,windowsHide:true});
  const remoteReady=async file=>{const error=path.join(remoteWork,'error.txt');if(fs.existsSync(error))throw Error('RDP worker: '+fs.readFileSync(error,'utf8'));return fs.existsSync(path.join(remoteWork,file));};
  try { await waitFor(()=>remoteReady('ready'),'remote RDP clipboard worker',45000); }
  catch(error) {
    try {
      const result=childProcess.spawnSync('schtasks.exe',['/query','/tn',remoteTask,'/v','/fo','list'],{encoding:'utf8',windowsHide:true,timeout:10000});
      error.message+='; scheduled task: '+String(result.stdout || result.stderr).replace(/\s+/g,' ').slice(0,2000);
    } catch {} throw error;
  }
  const sendProbe=async phase=>{
    const value=`rdp-lock-ci-${phase}`;
    // Keep normal polling from overwriting this test offer.
    await evalInMain(`rdpWriteLocalClipboard(${JSON.stringify(value)})`);
    let nextOffer=0;
    await waitFor(async()=>{
      if(await remoteReady(`${phase}-received`))return true;
      if(Date.now()>=nextOffer){nextOffer=Date.now()+1000;await evalInMain(`rdpPushClipboardText(${JSON.stringify(value)})`);}
      return false;
    },`${phase} RDP clipboard probe`,35000);
  };
  await sendProbe('before');
  // Open the guarded manual picker while real RDP is running. The button may be
  // hidden when virtual clipboard is available, so this invokes its handler.
  await evalInMain("document.getElementById('rdpFileSend').click()");
  await waitFor(()=>pickerChild?.pid,'native RDP file picker process');
  const dialogProbe=path.join(__dirname,'windows-dialog-visible.ps1');
  await waitFor(async()=>{try{await promisify(childProcess.execFile)('powershell.exe',['-NoProfile','-NonInteractive','-File',dialogProbe,'-ProcessId',String(pickerChild.pid),'-Title','Выберите файлы для отправки по RDP'],{timeout:5000,windowsHide:true});return true;}catch{return false;}},'visible native RDP file picker',30000);
  assert.equal(main.isEnabled(),false);powerMonitor.emit('lock-screen');assert.equal(main.isVisible(),false);
  await waitFor(()=>pickerChild.exitCode!==null || pickerChild.signalCode!==null,'picker termination');
  await waitFor(()=>main.isEnabled(),'main window enabled after cancelled picker');
  const lock=await waitFor(()=>BrowserWindow.getAllWindows().find(w=>w!==main&&!w.isDestroyed()),'lock window');
  await waitFor(()=>!lock.webContents.isLoadingMainFrame() && lock.webContents.getURL().startsWith('file:'),'lock renderer');
  assert.deepEqual(await lock.webContents.executeJavaScript("window.lockWindow.verify('wrong-fixture-password')"),{ok:false,code:'invalid'});
  assert.equal(main.isVisible(),false);assert.equal(await evalInMain('rdpSession.session===window.__rdpLockSmokeSession'),true);
  void lock.webContents.executeJavaScript(`window.lockWindow.verify(${JSON.stringify(managerPassword)})`).catch(()=>{});
  await waitFor(()=>main.isVisible() && lock.isDestroyed(),'unlock',30000);
  await delay(2000);
  const after=await evalInMain("({same:rdpSession.session===window.__rdpLockSmokeSession,connected:document.getElementById('rdpStatus').dataset.kind==='connected'})");
  assert.deepEqual(after,{same:true,connected:true});
  await sendProbe('after');
  const remoteSession=fs.readFileSync(path.join(remoteWork,'ready'),'utf8');
  assert.equal(fs.readFileSync(path.join(remoteWork,'before-received'),'utf8'),remoteSession);
  assert.equal(fs.readFileSync(path.join(remoteWork,'after-received'),'utf8'),remoteSession);
  idleChild.kill();
  await waitFor(()=>!main.isVisible(),'helper failure hides main window',10000);
  assert.equal(await evalInMain('rdpSession.session===window.__rdpLockSmokeSession'),true);
  console.log('Real embedded Windows RDP survived simulated lock and helper failure in source mode; native picker and clipboard text checked; no physical input tested');
}
async function finish(code){
  clearTimeout(deadline);childProcess.spawn=spawn;try{idleChild?.kill();}catch{}app.removeAllListeners('window-all-closed');try{if(main&&!main.isDestroyed())main.destroy();}catch{}
  for(const win of BrowserWindow.getAllWindows())try{win.destroy();}catch{}
  if(remoteTask){for(const args of [['/end','/tn',remoteTask],['/delete','/tn',remoteTask,'/f']])try{childProcess.spawnSync('schtasks.exe',args,{stdio:'ignore',windowsHide:true,timeout:10000});}catch{}}
  if(remoteWork)try{fs.rmSync(remoteWork,{recursive:true,force:true,maxRetries:8,retryDelay:250});}catch{}
  if(child){child.kill();await Promise.race([new Promise(resolve=>child.once('exit',resolve)),delay(3000)]);}
  try{fs.rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:250});}catch{}
  app.exit(code);
}
run().then(()=>finish(0),error=>{console.error(error.message);if(serverOutput)console.error('Fixture server output: '+serverOutput);void finish(1);});
