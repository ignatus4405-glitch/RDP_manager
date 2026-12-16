'use strict';
// Disposable Windows CI: actual Electron safeStorage -> direct DPAPI prototype
// migration in the same Windows account/profile. Not an installed-client test.
const {app,safeStorage}=require('electron');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execFile}=require('node:child_process'),{promisify}=require('node:util');
const assert=require('node:assert/strict');
const {createRememberedSessionStore}=require('../../remembered-session-store');
const {createDirectDpapi}=require('../../direct-dpapi-prototype');
const scope={server:'https://fixture.invalid',userId:5,userName:'fixture'};
const first={sessionId:'a'.repeat(43),refreshToken:'b'.repeat(43),expiresAt:4102444800000};
const second={sessionId:'a'.repeat(43),refreshToken:'c'.repeat(43),expiresAt:4102444800000};
const mode=process.env.RDP_DIRECT_MIGRATION_MODE,directory=process.env.RDP_DIRECT_MIGRATION_DIR;
const timeout=setTimeout(()=>{console.error('Direct DPAPI migration smoke timed out');app.exit(1);},60000);
async function worker(){
 assert.ok(directory && ['legacy','migrate','read'].includes(mode));
 const profile=path.join(directory,'profile');fs.mkdirSync(profile,{recursive:true});app.setPath('userData',profile);app.setPath('sessionData',profile);
 await app.whenReady();assert.equal(safeStorage.isEncryptionAvailable(),true);
 const data=path.join(directory,'credentials'),legacy=createRememberedSessionStore({safeStorage,directory:data});
 if(mode==='legacy'){await legacy.put(scope,first);return;}
 const direct=createDirectDpapi({executable:process.env.RDP_DIRECT_DPAPI_FIXTURE});
 const store=createRememberedSessionStore({safeStorage,directory:data,directDpapi:direct});
 if(mode==='migrate'){
  assert.deepEqual(await store.get(scope),first);await store.put(scope,second);
  await assert.rejects(legacy.get(scope),/расшифровать/);
 }else{
  assert.deepEqual(await store.get(scope),second);assert.equal(await store.removeIfSession(scope,second.sessionId),true);assert.equal(await store.get(scope),null);
 }
}
async function run(){
 assert.equal(process.platform,'win32');assert.ok(process.env.CI && process.env.RUNNER_TEMP && fs.existsSync(process.env.RDP_DIRECT_DPAPI_FIXTURE||''));
 if(mode)return worker();
 const temp=fs.mkdtempSync(path.join(process.env.RUNNER_TEMP,'rdpm-direct-migration-'));
 try{
  for(const phase of ['legacy','migrate','read']){
   const env={...process.env,RDP_DIRECT_MIGRATION_MODE:phase,RDP_DIRECT_MIGRATION_DIR:temp};delete env.ELECTRON_RUN_AS_NODE;
   await promisify(execFile)(process.execPath,[__filename],{env,timeout:45000,windowsHide:true});
  }
  console.log('Electron safeStorage record migrated to opt-in direct DPAPI and read in a fresh process');
 }finally{fs.rmSync(temp,{recursive:true,force:true,maxRetries:8,retryDelay:250});}
}
run().then(()=>{clearTimeout(timeout);app.exit(0);},error=>{console.error(error);clearTimeout(timeout);app.exit(1);});
