'use strict';
// Disposable Windows CI only: real DPAPI, same Electron profile/account,
// separate processes and a forcibly terminated fixture. This is not the
// installed app, a physical OS lock or a power-loss test.
const {app,safeStorage,BrowserWindow,ipcMain:electronIpcMain}=require('electron');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {spawn,execFile}=require('node:child_process'),{promisify}=require('node:util'),{once,EventEmitter}=require('node:events');
const {createLockRecoveryGuard}=require('../../lock-recovery-guard');
const {createLockRecoveryService}=require('../../lock-recovery-service');
const {createRememberedSessionStore}=require('../../remembered-session-store');
const createGate=require('../../renderer/lock-recovery-gate');
// The worker must finish marker cleanup after its last test window closes.
app.on('window-all-closed',()=>{});
const mode=process.env.RDP_RECOVERY_CRASH_MODE,dir=process.env.RDP_RECOVERY_CRASH_DIR;
const scope=mode?{server:process.env.RDP_RECOVERY_FIXTURE_SERVER,userId:Number(process.env.RDP_RECOVERY_FIXTURE_USER_ID),userName:'admin'}:null;
const identity=mode?{server:scope.server,userId:scope.userId,username:scope.userName}:null;
const credential=mode?JSON.parse(process.env.RDP_RECOVERY_FIXTURE_CREDENTIAL || 'null'):null;
const timer=setTimeout(()=>{console.error('Recovery crash smoke timed out');app.exit(1);},150000);
async function worker(){
 assert.equal(process.platform,'win32');assert.ok(dir && ['seed','crash','recover','fresh','crash-first','recover-first'].includes(mode));
 const profile=path.join(dir,'profile');fs.mkdirSync(profile,{recursive:true});app.setPath('userData',profile);app.setPath('sessionData',profile);
 await app.whenReady();assert.equal(safeStorage.isEncryptionAvailable(),true);
 const guard=createLockRecoveryGuard({directory:path.join(dir,'markers'),mayRelease:()=>true,mayCleanStale:()=>true});
 const store=createRememberedSessionStore({safeStorage,directory:path.join(dir,'credentials')});
 if(mode==='seed'){await store.put(scope,credential);return;}
 if(mode==='crash' || mode==='crash-first'){
  assert.deepEqual(guard.arm(),{armed:true,restoreAllowed:true});assert.equal(guard.bindIdentity(identity),true);
  if(mode==='crash-first') await store.put(scope,credential);
  else assert.deepEqual(await store.get(scope),credential);
  assert.ok(process.send && process.connected);
  const delay=Number(process.env.RDP_RECOVERY_FIXTURE_DELAY_MS || 0);
  if(!Number.isSafeInteger(delay) || delay<0 || delay>5000) throw Error('Invalid fixture delay');
  if(delay) await new Promise(resolve=>setTimeout(resolve,delay));
  let keyPresent=false;try{keyPresent=typeof JSON.parse(fs.readFileSync(path.join(profile,'Local State'),'utf8'))?.os_crypt?.encrypted_key==='string';}catch{}
  process.send({ready:true,keyPresent});process.on('disconnect',()=>app.exit(1));
  setInterval(()=>{},1000);return new Promise(()=>{});
 }
 if(mode==='recover' || mode==='recover-first'){
  let reads=0,requests=0,entered=0;
  // Verify identity and password through the real local server and the same
  // main-process service used by the prototype, never a renderer assertion.
  let coordinator=null;
  const service=createLockRecoveryService({directory:path.join(dir,'markers'),fetch:(...args)=>fetch(...args),isLocked:()=>coordinator?.isLocked() ?? false,securityRevision:()=>coordinator?.securityRevision() ?? 0,mayClose:()=>true});
  const gate=createGate({bridge:{status:async()=>({enabled:true,...service.arm(),lockEnabled:false}),bind:(server,token)=>service.bind(server,token),confirmPassword:password=>service.verifyAndClear(password)}});
  const status=await gate.initialize();assert.equal(status.armed,true);assert.equal(status.restoreAllowed,false);
  // Run the actual renderer startup function with a real remembered-session
  // component and store. No refresh credential or prior access token may be
  // used while recovery is denied; the UI must ask for a password.
  const vm=require('node:vm'),source=fs.readFileSync(path.join(__dirname,'../../renderer/app.js'),'utf8');
  const start=source.indexOf('(async function restoreSession()'),end=source.indexOf('\n})();',start);
  assert.ok(start>=0 && end>start);const script=source.slice(start,end+6);
  const remembered=require('../../renderer/remembered-session');
  const items=new Map([['rdp_remembered_session',JSON.stringify({...scope,sessionId:credential.sessionId})]]);
  const storage={getItem:key=>items.get(key)||null,setItem:(key,value)=>items.set(key,value),removeItem:key=>items.delete(key)};
  const realStore={get:async(...args)=>{reads++;return store.get(...args);},put:(...args)=>store.put(...args),remove:(...args)=>store.remove(...args)};
  const elements={btnLogin:{disabled:false},rememberLogin:{checked:false},loginError:{textContent:''}},state={serverUrl:scope.server,token:'old-fixture-access',user:null};
  const context=vm.createContext({state,canRememberLogin:true,loginInProgress:false,AbortSignal,recoveryGate:gate,sessionStorage:{setItem(){},removeItem(){},getItem(){throw Error('unexpected sessionStorage read');}},$:id=>elements[id],remembered:remembered({store:realStore,storage}),managedSession:{clear:()=>{state.token=null;},replace:()=>{throw Error('unexpected session replacement');}},checkServerBeforeLogin:async()=>{throw Error('unexpected health check');},fetch:async()=>{requests++;throw Error('unexpected refresh');},enterApp:async()=>{entered++;},toast(){},api:async()=>{throw Error('unexpected access-token use');}});
  await vm.runInContext(script,context);assert.equal(reads,0);assert.equal(requests,0);assert.equal(entered,0);assert.equal(state.token,null);assert.match(elements.loginError.textContent,/паролем/);
  assert.deepEqual(await gate.bind(scope.server,process.env.RDP_RECOVERY_FIXTURE_TOKEN),{ok:false,cleared:false});
  // Exercise both main-process IPC entry points against the real service: an
  // authenticated token alone must not bypass the stale-marker password gate.
  const handlers=new Map(),ipcMain={handle:(name,fn)=>{handlers.set(name,fn);electronIpcMain.handle(name,fn);}};
  const monitor=new EventEmitter();monitor.getSystemIdleTime=()=>0;
  const mainPage=path.join(__dirname,'../../renderer/index.html');
  const mainWindow=new BrowserWindow({width:500,height:350,show:true,webPreferences:{preload:path.join(__dirname,'../../preload.js'),sandbox:true,contextIsolation:true,nodeIntegration:false}});
  const {requireWindowFrame}=require('../../ipc-access');
  const requireClientWindow=event=>requireWindowFrame(event,mainWindow,mainPage);
  const requireInteractiveClient=event=>{requireClientWindow(event);if(coordinator?.isLocked())throw Error('locked');};
  const webApp=require('../../web-app-view').createWebAppView(()=>mainWindow);
  const tokenBridge=require('../../lock-token-bridge').createLockTokenBridge({getMainWindow:()=>mainWindow});
  let installedToken=null;
  coordinator=require('../../lock-coordinator').createLockCoordinator({
   fetch:(...args)=>fetch(...args),powerMonitor:monitor,BrowserWindow,getMainWindow:()=>mainWindow,
   webAppView:webApp,recoveryGuard:{isArmed:()=>service.recoveryGuard.isArmed(),bindIdentity:value=>service.recoveryGuard.bindIdentity(value)},
   installToken:async(value,bound)=>{installedToken=value;return tokenBridge.install(value,bound);},cancelInstall:tokenBridge.cancel,exitSession:async()=>false,
  });
  require('../../lock-ipc').registerLockIpc({ipcMain,getCoordinator:()=>coordinator,getRecoveryService:()=>service,requireClientWindow});
  require('../../lock-recovery-ipc').registerRecoveryIpc({ipcMain,getService:()=>service,getCoordinator:()=>coordinator,requireInteractiveClient});
  electronIpcMain.handle('idle-lock-token-ack',(event,id,accepted)=>{requireClientWindow(event);return tokenBridge.acknowledge(event,id,accepted);});
  electronIpcMain.handle('app-version',event=>{requireClientWindow(event);return 'fixture';});
  electronIpcMain.handle('update-state',event=>{requireClientWindow(event);return {phase:'idle'};});
  await mainWindow.loadFile(mainPage);
  const loadedUntil=Date.now()+10000;
  while(Date.now()<loadedUntil && !await mainWindow.webContents.executeJavaScript("document.getElementById('loginError').textContent.includes('паролем')")) await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(await mainWindow.webContents.executeJavaScript("document.getElementById('loginError').textContent.includes('паролем')"),true);
  webApp.open({url:'https://127.0.0.1:1/',username:'',password:'',bounds:{x:0,y:0,width:300,height:200}});
  const embedded=mainWindow.contentView.children.find(view=>view.webContents);assert.ok(embedded);assert.equal(embedded.getVisible(),true);
  const event={sender:mainWindow.webContents,senderFrame:mainWindow.webContents.mainFrame};
  const token=process.env.RDP_RECOVERY_FIXTURE_TOKEN;
  assert.equal(await service.bind(scope.server,token),true);
  assert.equal(await handlers.get('lock-recovery-activate')(event,scope.server,token),false);
  assert.equal(await handlers.get('idle-lock-session-start')(event,scope.server,token),false);
  if(mode==='recover') assert.deepEqual(await gate.bind(scope.server,token,'wrong-fixture-password'),{ok:false,cleared:false});
  assert.equal(await handlers.get('lock-recovery-activate')(event,scope.server,token),false);
  // Use the actual login form, sandboxed preload and recovery IPC. The
  // previous session remains a fixture; the form creates a new managed one.
  await mainWindow.webContents.executeJavaScript(`document.getElementById('serverUrl').value=${JSON.stringify(scope.server)};document.getElementById('loginUsername').value='admin';document.getElementById('loginPassword').value='wrong-fixture-password';document.getElementById('btnLogin').click();`);
  const wrongUntil=Date.now()+15000;
  while(Date.now()<wrongUntil && !await mainWindow.webContents.executeJavaScript("!loginInProgress && !!document.getElementById('loginError').textContent")) await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(await mainWindow.webContents.executeJavaScript("!loginInProgress && !!document.getElementById('loginError').textContent"),true,'wrong-password login did not fail');
  assert.equal(coordinator.isActive(),false);
  assert.equal(await handlers.get('lock-recovery-activate')(event,scope.server,token),false);
  await mainWindow.webContents.executeJavaScript("document.getElementById('loginPassword').value='recovery-fixture-new-password-123';document.getElementById('btnLogin').click();");
  const loginUntil=Date.now()+15000;
  while(Date.now()<loginUntil && !await mainWindow.webContents.executeJavaScript("!loginInProgress && !document.getElementById('appView').classList.contains('hidden')")) await new Promise(resolve=>setTimeout(resolve,50));
  const loginError=await mainWindow.webContents.executeJavaScript("document.getElementById('loginError').textContent");
  assert.equal(await mainWindow.webContents.executeJavaScript("!loginInProgress && !document.getElementById('appView').classList.contains('hidden')"),true,`login failed: ${loginError}`);
  assert.equal(coordinator.isActive(),true);
  assert.equal(await mainWindow.webContents.executeJavaScript('state.user.id'),scope.userId);
  assert.notEqual(await mainWindow.webContents.executeJavaScript('state.token'),token);
  // The real coordinator and isolated Electron lock window contact the same
  // server. The OS lock is simulated; delivery uses the real app renderer.
  monitor.emit('lock-screen');assert.equal(coordinator.isLocked(),true);assert.equal(mainWindow.isVisible(),false);assert.equal(embedded.getVisible(),false);
  const lock=BrowserWindow.getAllWindows().find(window=>window!==mainWindow);assert.ok(lock);
  const until=Date.now()+10000;
  while(Date.now()<until && (lock.isDestroyed() || lock.webContents.isLoadingMainFrame() || !lock.webContents.getURL().startsWith('file:'))) await new Promise(resolve=>setTimeout(resolve,50));
  assert.ok(!lock.isDestroyed() && lock.webContents.getURL().startsWith('file:'),'lock window did not load');
  void lock.webContents.executeJavaScript("window.lockWindow.verify('recovery-fixture-new-password-123')").catch(()=>{});
  const unlockUntil=Date.now()+15000;
  while(Date.now()<unlockUntil && coordinator.isLocked()) await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(coordinator.isLocked(),false);assert.equal(mainWindow.isVisible(),true);assert.equal(embedded.getVisible(),true);assert.ok(installedToken);
  assert.equal(await mainWindow.webContents.executeJavaScript('state.token'),installedToken);
  assert.equal(coordinator.stop(),true);webApp.close();mainWindow.destroy();
  if(mode==='recover-first') {
   // A new DPAPI profile may not survive immediate termination; fail safe
   // with a fresh password login rather than asserting guaranteed durability.
   try {assert.deepEqual(await store.get(scope),credential);console.log('First-write DPAPI fixture remained readable');}
   catch(error) {if(!/Не удалось расшифровать сохранённый сеанс/.test(error.message))throw error;console.log('First-write DPAPI fixture unreadable; password login required');}
  } else assert.deepEqual(await store.get(scope),credential);
  assert.equal(service.close(),true);return;
 }
 assert.deepEqual(guard.arm(),{armed:true,restoreAllowed:true});assert.deepEqual(await store.get(scope),credential);assert.equal(guard.release(),true);
}
async function main(){
 assert.equal(process.platform,'win32');if(mode)return worker();
 assert.ok(process.env.CI && process.env.RUNNER_TEMP,'disposable runner required');
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'rdpm-recovery-crash-'));let child,server;
 try{
  // A real disposable local server issues the fixture's managed session.
  const net=require('node:net');
  const port=await new Promise((resolve,reject)=>{const listener=net.createServer();listener.once('error',reject);listener.listen(0,'127.0.0.1',()=>{const port=listener.address().port;listener.close(()=>resolve(port));});});
  const base=`http://127.0.0.1:${port}`;
  server=spawn('node',['--disable-warning=ExperimentalWarning',path.join(__dirname,'../../../server/src/index.js')],{env:{...process.env,RDP_MANAGER_ADMIN_PASSWORD:'recovery-fixture-initial-password',RDP_MANAGER_SECRET:'recovery-fixture-secret',RDP_MANAGER_PORT:String(port),RDP_MANAGER_HOST:'127.0.0.1',RDP_MANAGER_DATA:path.join(temp,'server'),RDP_MANAGER_LOG_DIR:path.join(temp,'logs')},stdio:['ignore','ignore','pipe'],windowsHide:true});
  let serverLog='';server.stderr.on('data',chunk=>{serverLog+=chunk.toString();});
  let ready=false;for(let i=0;i<80;i++){try{if((await fetch(base+'/api/health')).ok){ready=true;break;}}catch{}await new Promise(resolve=>setTimeout(resolve,150));}
  assert.ok(ready,`fixture server not ready: ${serverLog}`);
  const post=(route,body,token)=>fetch(base+route,{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});
  const login=await post('/api/login',{username:'admin',password:'recovery-fixture-initial-password',managed_session:true});assert.equal(login.status,200);
  const initial=await login.json();const changedResponse=await post('/api/change-password',{current_password:'recovery-fixture-initial-password',new_password:'recovery-fixture-new-password-123'},initial.token);assert.equal(changedResponse.status,200);
  const changed=await changedResponse.json();assert.ok(changed.refresh_token && changed.session_id && changed.token);
  const profileResponse=await fetch(base+'/api/me',{headers:{authorization:'Bearer '+changed.token}});assert.equal(profileResponse.status,200);
  const profile=await profileResponse.json();assert.ok(Number.isSafeInteger(profile.user?.id));
  const fixtureCredential={sessionId:changed.session_id,refreshToken:changed.refresh_token,expiresAt:changed.expires_at};
  const envFor=(phase,workDir=temp,delay=0)=>{const env={...process.env,RDP_RECOVERY_CRASH_MODE:phase,RDP_RECOVERY_CRASH_DIR:workDir,RDP_RECOVERY_FIXTURE_DELAY_MS:String(delay),RDP_RECOVERY_FIXTURE_SERVER:base,RDP_RECOVERY_FIXTURE_USER_ID:String(profile.user.id),RDP_RECOVERY_FIXTURE_TOKEN:changed.token,RDP_RECOVERY_FIXTURE_CREDENTIAL:JSON.stringify(fixtureCredential)};delete env.ELECTRON_RUN_AS_NODE;return env;};
  // Persist the fixture in an orderly process before simulating a later crash.
  await promisify(execFile)(process.execPath,[__filename],{env:envFor('seed'),timeout:45000,windowsHide:true});
  let seedKey=false;try{seedKey=typeof JSON.parse(fs.readFileSync(path.join(temp,'profile','Local State'),'utf8'))?.os_crypt?.encrypted_key==='string';}catch{}
  console.log(`::notice title=DPAPI clean fixture::key_after_seed_exit=${seedKey}`);
  async function terminateFixture(phase,workDir=temp,delay=0){
   child=spawn(process.execPath,[__filename],{env:envFor(phase,workDir,delay),stdio:['ignore','ignore','pipe','ipc'],windowsHide:true});
   let stderr='';child.stderr.on('data',chunk=>{stderr+=chunk.toString();});
   const message=await Promise.race([once(child,'message').then(([msg])=>msg),once(child,'close').then(([code])=>{throw Error(`fixture exited before ready (${code}): ${stderr}`);})]);
   assert.equal(message.ready,true);const closed=once(child,'close');assert.equal(child.kill(),true);await closed;child=null;
   return message;
  }
  await terminateFixture('crash');
  for(const phase of ['recover','fresh'])await promisify(execFile)(process.execPath,[__filename],{env:envFor(phase),timeout:45000,windowsHide:true});
  for(const delay of [0,1000,5000]){
   const firstDir=path.join(temp,`first-write-${delay}`);fs.mkdirSync(firstDir);
   const snapshot=await terminateFixture('crash-first',firstDir,delay);
   let keyAfterKill=false;try{keyAfterKill=typeof JSON.parse(fs.readFileSync(path.join(firstDir,'profile','Local State'),'utf8'))?.os_crypt?.encrypted_key==='string';}catch{}
   const result=await promisify(execFile)(process.execPath,[__filename],{env:envFor('recover-first',firstDir),timeout:45000,windowsHide:true});
   let keyAfterCleanExit=false;try{keyAfterCleanExit=typeof JSON.parse(fs.readFileSync(path.join(firstDir,'profile','Local State'),'utf8'))?.os_crypt?.encrypted_key==='string';}catch{}
   const readable=result.stdout.includes('First-write DPAPI fixture remained readable');
   const unreadable=result.stdout.includes('First-write DPAPI fixture unreadable');
   assert.notEqual(readable,unreadable,'fixture must report a single decryption outcome');
   console.log(`::notice title=DPAPI crash fixture::delay_ms=${delay}; key_before_kill=${snapshot.keyPresent}; key_after_kill=${keyAfterKill}; key_after_clean_exit=${keyAfterCleanExit}; readable=${readable}`);
  }
  console.log('Windows DPAPI recovery marker denied automatic restore after forcibly terminated Electron process');
 }finally{try{child?.kill();}catch{}if(server && server.exitCode===null && server.signalCode===null){const stopped=once(server,'close');server.kill();await Promise.race([stopped,new Promise(resolve=>setTimeout(resolve,5000))]);}fs.rmSync(temp,{recursive:true,force:true,maxRetries:8,retryDelay:250});}
}
main().then(()=>{clearTimeout(timer);app.exit(0);},error=>{console.error(error);clearTimeout(timer);app.exit(1);});
