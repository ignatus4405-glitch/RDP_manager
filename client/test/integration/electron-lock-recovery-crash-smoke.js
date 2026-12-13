'use strict';
// Disposable Windows CI only: real DPAPI, same Electron profile/account,
// separate processes and a forcibly terminated fixture. This is not the
// installed app, a physical OS lock or a power-loss test.
const {app,safeStorage}=require('electron');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {spawn,execFile}=require('node:child_process'),{promisify}=require('node:util'),{once}=require('node:events');
const {createLockRecoveryGuard}=require('../../lock-recovery-guard');
const {createLockRecoveryService}=require('../../lock-recovery-service');
const {createRememberedSessionStore}=require('../../remembered-session-store');
const createGate=require('../../renderer/lock-recovery-gate');
const mode=process.env.RDP_RECOVERY_CRASH_MODE,dir=process.env.RDP_RECOVERY_CRASH_DIR;
const scope=mode?{server:process.env.RDP_RECOVERY_FIXTURE_SERVER,userId:Number(process.env.RDP_RECOVERY_FIXTURE_USER_ID),userName:'admin'}:null;
const identity=mode?{server:scope.server,userId:scope.userId,username:scope.userName}:null;
const credential=mode?JSON.parse(process.env.RDP_RECOVERY_FIXTURE_CREDENTIAL || 'null'):null;
const timer=setTimeout(()=>{console.error('Recovery crash smoke timed out');app.exit(1);},90000);
async function worker(){
 assert.equal(process.platform,'win32');assert.ok(dir && ['seed','crash','recover','fresh'].includes(mode));
 const profile=path.join(dir,'profile');fs.mkdirSync(profile,{recursive:true});app.setPath('userData',profile);app.setPath('sessionData',profile);
 await app.whenReady();assert.equal(safeStorage.isEncryptionAvailable(),true);
 const guard=createLockRecoveryGuard({directory:path.join(dir,'markers'),mayRelease:()=>true,mayCleanStale:()=>true});
 const store=createRememberedSessionStore({safeStorage,directory:path.join(dir,'credentials')});
 if(mode==='seed'){await store.put(scope,credential);return;}
 if(mode==='crash'){
  assert.deepEqual(guard.arm(),{armed:true,restoreAllowed:true});assert.equal(guard.bindIdentity(identity),true);
  assert.deepEqual(await store.get(scope),credential);assert.ok(process.send && process.connected);
  process.send({ready:true});process.on('disconnect',()=>app.exit(1));
  setInterval(()=>{},1000);return new Promise(()=>{});
 }
 if(mode==='recover'){
  let reads=0;
  // Verify identity and password through the real local server and the same
  // main-process service used by the prototype, never a renderer assertion.
  const service=createLockRecoveryService({directory:path.join(dir,'markers'),fetch:(...args)=>fetch(...args),isLocked:()=>false,securityRevision:()=>1,mayClose:()=>true});
  const gate=createGate({bridge:{status:async()=>({enabled:true,...service.arm(),lockEnabled:false}),bind:(server,token)=>service.bind(server,token),confirmPassword:password=>service.verifyAndClear(password)}});
  const status=await gate.initialize();assert.equal(status.armed,true);assert.equal(status.restoreAllowed,false);
  if(status.restoreAllowed){reads++;await store.get(scope);}assert.equal(reads,0,'stale marker must block automatic credential read');
  assert.deepEqual(await gate.bind(scope.server,process.env.RDP_RECOVERY_FIXTURE_TOKEN),{ok:false,cleared:false});
  assert.deepEqual(await gate.bind(scope.server,process.env.RDP_RECOVERY_FIXTURE_TOKEN,'wrong-fixture-password'),{ok:true,cleared:false});
  assert.deepEqual(await gate.bind(scope.server,process.env.RDP_RECOVERY_FIXTURE_TOKEN,'recovery-fixture-new-password-123'),{ok:true,cleared:true});
  assert.deepEqual(await store.get(scope),credential);assert.equal(service.close(),true);return;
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
  const envFor=phase=>{const env={...process.env,RDP_RECOVERY_CRASH_MODE:phase,RDP_RECOVERY_CRASH_DIR:temp,RDP_RECOVERY_FIXTURE_SERVER:base,RDP_RECOVERY_FIXTURE_USER_ID:String(profile.user.id),RDP_RECOVERY_FIXTURE_TOKEN:changed.token,RDP_RECOVERY_FIXTURE_CREDENTIAL:JSON.stringify(fixtureCredential)};delete env.ELECTRON_RUN_AS_NODE;return env;};
  // Persist the fixture in an orderly process before simulating a later crash.
  await promisify(execFile)(process.execPath,[__filename],{env:envFor('seed'),timeout:45000,windowsHide:true});
  child=spawn(process.execPath,[__filename],{env:envFor('crash'),stdio:['ignore','ignore','pipe','ipc'],windowsHide:true});
  let stderr='';child.stderr.on('data',chunk=>{stderr+=chunk.toString();});
  const message=await Promise.race([once(child,'message').then(([msg])=>msg),once(child,'close').then(([code])=>{throw Error(`fixture exited before ready (${code}): ${stderr}`);})]);
  assert.equal(message.ready,true);const closed=once(child,'close');assert.equal(child.kill(),true);await closed;child=null;
  for(const phase of ['recover','fresh'])await promisify(execFile)(process.execPath,[__filename],{env:envFor(phase),timeout:45000,windowsHide:true});
  console.log('Windows DPAPI recovery marker denied automatic restore after forcibly terminated Electron process');
 }finally{try{child?.kill();}catch{}if(server && server.exitCode===null && server.signalCode===null){const stopped=once(server,'close');server.kill();await Promise.race([stopped,new Promise(resolve=>setTimeout(resolve,5000))]);}fs.rmSync(temp,{recursive:true,force:true,maxRetries:8,retryDelay:250});}
}
main().then(()=>{clearTimeout(timer);app.exit(0);},error=>{console.error(error);clearTimeout(timer);app.exit(1);});
