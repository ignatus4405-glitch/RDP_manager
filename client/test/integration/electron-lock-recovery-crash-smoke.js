'use strict';
// Disposable Windows CI only: real DPAPI, same Electron profile/account,
// separate processes and a forcibly terminated fixture. This is not the
// installed app, a physical OS lock, a power-loss test or server auth.
const {app,safeStorage}=require('electron');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {spawn,execFile}=require('node:child_process'),{promisify}=require('node:util'),{once}=require('node:events');
const {createLockRecoveryGuard}=require('../../lock-recovery-guard');
const {createRememberedSessionStore}=require('../../remembered-session-store');
const createGate=require('../../renderer/lock-recovery-gate');
const mode=process.env.RDP_RECOVERY_CRASH_MODE,dir=process.env.RDP_RECOVERY_CRASH_DIR;
const scope={server:'https://recovery-fixture.invalid',userId:31,userName:'fixture-user'};
const identity={server:scope.server,userId:scope.userId,username:scope.userName};
const credential={sessionId:'a'.repeat(43),refreshToken:'b'.repeat(43),expiresAt:4102444800000};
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
  // The bridge simulates password confirmation: the test does not claim to
  // exercise a real authentication server. File/PID/DPAPI are all real.
  const gate=createGate({bridge:{status:async()=>({enabled:true,...guard.arm(),lockEnabled:false}),bind:async()=>guard.bindIdentity(identity),confirmPassword:async password=>password==='fixture-password' && guard.clearStaleAfterPassword(identity)}});
  const status=await gate.initialize();assert.equal(status.armed,true);assert.equal(status.restoreAllowed,false);
  if(status.restoreAllowed){reads++;await store.get(scope);}assert.equal(reads,0,'stale marker must block automatic credential read');
  assert.deepEqual(await gate.bind(scope.server,'fixture-access'),{ok:false,cleared:false});
  assert.deepEqual(await gate.bind(scope.server,'fixture-access','wrong'),{ok:true,cleared:false});
  assert.deepEqual(await gate.bind(scope.server,'fixture-access','fixture-password'),{ok:true,cleared:true});
  assert.deepEqual(await store.get(scope),credential);assert.equal(guard.release(),true);return;
 }
 assert.deepEqual(guard.arm(),{armed:true,restoreAllowed:true});assert.deepEqual(await store.get(scope),credential);assert.equal(guard.release(),true);
}
async function main(){
 assert.equal(process.platform,'win32');if(mode)return worker();
 assert.ok(process.env.CI && process.env.RUNNER_TEMP,'disposable runner required');
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'rdpm-recovery-crash-'));let child;
 const envFor=phase=>{const env={...process.env,RDP_RECOVERY_CRASH_MODE:phase,RDP_RECOVERY_CRASH_DIR:temp};delete env.ELECTRON_RUN_AS_NODE;return env;};
 try{
  // Persist the fixture in an orderly process before simulating a later crash.
  await promisify(execFile)(process.execPath,[__filename],{env:envFor('seed'),timeout:45000,windowsHide:true});
  child=spawn(process.execPath,[__filename],{env:envFor('crash'),stdio:['ignore','ignore','pipe','ipc'],windowsHide:true});
  let stderr='';child.stderr.on('data',chunk=>{stderr+=chunk.toString();});
  const message=await Promise.race([once(child,'message').then(([msg])=>msg),once(child,'close').then(([code])=>{throw Error(`fixture exited before ready (${code}): ${stderr}`);})]);
  assert.equal(message.ready,true);const closed=once(child,'close');assert.equal(child.kill(),true);await closed;child=null;
  for(const phase of ['recover','fresh'])await promisify(execFile)(process.execPath,[__filename],{env:envFor(phase),timeout:45000,windowsHide:true});
  console.log('Windows DPAPI recovery marker denied automatic restore after forcibly terminated Electron process');
 }finally{try{child?.kill();}catch{}fs.rmSync(temp,{recursive:true,force:true,maxRetries:8,retryDelay:250});}
}
main().then(()=>{clearTimeout(timer);app.exit(0);},error=>{console.error(error);clearTimeout(timer);app.exit(1);});
