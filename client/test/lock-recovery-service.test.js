'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createLockRecoveryGuard}=require('../lock-recovery-guard');
const {createLockRecoveryService}=require('../lock-recovery-service');
const user={id:5,username:'alice'},sid='s'.repeat(43),identity={server:'https://server.example',userId:5,username:'alice'};
function setup(t){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rdpm-recovery-service-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const old=createLockRecoveryGuard({directory,pid:10,random:()=> 'a'.repeat(48)});assert.equal(old.arm().armed,true);assert.equal(old.bindIdentity(identity),true);
 let locked=false,revision=1,allowClose=true,postStatus=200,releasePost=null;const calls=[];
 const ok=(status,data)=>({ok:status===200,status,json:async()=>data});
 const fetch=async(url,options)=>{calls.push({url,options});
  if(url.endsWith('/reauth')){
   if(releasePost) await new Promise(resolve=>{releasePost(resolve);});
   return postStatus===200?ok(200,{token:'new-token',session_id:sid,user}):ok(postStatus,{});
  }
  return ok(200,{session_id:sid,user});
 };
 const service=createLockRecoveryService({directory,fetch,isLocked:()=>locked,securityRevision:()=>revision,mayClose:()=>allowClose,guardOptions:{pid:20,random:()=> 'b'.repeat(48),isAlive:()=>false}});
 return {service,directory,calls,setStatus:s=>{postStatus=s;},setLocked:v=>{locked=v;revision++;},preventClose:()=>{allowClose=false;},pausePost:fn=>{releasePost=fn;}};
}
test('server-verified password is required to clear only matching stale markers',async t=>{
 const a=setup(t),s=a.service;assert.deepEqual(s.arm(),{armed:true,restoreAllowed:false});assert.equal(await s.bind(identity.server,'existing-token'),true);
 a.setStatus(401);assert.deepEqual(await s.verifyAndClear('wrong'),{verified:false,cleared:false});assert.equal(fs.readdirSync(a.directory).length,2);
 a.setStatus(200);assert.deepEqual(await s.verifyAndClear('right-password'),{verified:true,cleared:true});assert.equal(fs.readdirSync(a.directory).length,1);
 const contents=fs.readFileSync(path.join(a.directory,fs.readdirSync(a.directory)[0]),'utf8');assert.doesNotMatch(contents,/password|token|alice|server/);
 assert.equal(s.close(),true);
});
test('lock and unlock during password verification invalidates stale success',async t=>{
 const a=setup(t),s=a.service;s.arm();await s.bind(identity.server,'existing-token');let resume;a.pausePost(resolve=>{resume=resolve;});
 const pending=s.verifyAndClear('password');await new Promise(setImmediate);a.setLocked(true);a.setLocked(false);resume();
 assert.deepEqual(await pending,{verified:false,cleared:false});assert.equal(fs.readdirSync(a.directory).length,2);assert.equal(s.close(),true);
});
test('locked, busy, or unsafe close cannot clear or release marker',async t=>{
 const a=setup(t),s=a.service;s.arm();await s.bind(identity.server,'token');a.setLocked(true);
 assert.deepEqual(await s.verifyAndClear('password'),{verified:false,cleared:false});assert.equal(s.close(),false);a.setLocked(false);a.preventClose();assert.equal(s.close(),false);
 assert.equal(fs.readdirSync(a.directory).length,2);
});
test('another account cannot clear a stale marker even with its own valid password',async t=>{
 const a=setup(t);const other={id:6,username:'bob'},ok=data=>({ok:true,status:200,json:async()=>data});
 const s=createLockRecoveryService({directory:a.directory,fetch:async url=>url.endsWith('/reauth')?ok({token:'new',session_id:sid,user:other}):ok({session_id:sid,user:other}),isLocked:()=>false,securityRevision:()=>1,mayClose:()=>true,guardOptions:{pid:30,random:()=> 'c'.repeat(48),isAlive:()=>false}});
 assert.equal(s.arm().restoreAllowed,false);assert.equal(await s.bind(identity.server,'token'),true);assert.deepEqual(await s.verifyAndClear('bob-password'),{verified:true,cleared:false});
 assert.ok(fs.readdirSync(a.directory).some(name=>name.startsWith('session-10-')));assert.equal(s.close(),true);
});
test('switching accounts keeps both markers until orderly unlocked exit',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rdpm-recovery-switch-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 let counter=0,currentUser=user;const ok=data=>({ok:true,status:200,json:async()=>data});
 const service=createLockRecoveryService({directory,fetch:async url=>url.endsWith('/reauth')?ok({token:'new',session_id:sid,user:currentUser}):ok({session_id:sid,user:currentUser}),isLocked:()=>false,securityRevision:()=>1,mayClose:()=>true,guardOptions:{pid:30,random:()=>String(++counter).repeat(48),isAlive:()=>false}});
 assert.equal(service.arm().restoreAllowed,true);assert.equal(await service.bind(identity.server,'token-a'),true);
 currentUser={id:6,username:'bob'};assert.equal(await service.bind(identity.server,'token-b'),true);assert.equal(fs.readdirSync(directory).length,2);
 assert.deepEqual(await service.verifyAndClear('password'),{verified:true,cleared:false});assert.equal(fs.readdirSync(directory).length,2);
 assert.equal(service.close(),true);assert.equal(fs.readdirSync(directory).length,0);
});
test('recovery gate requires actual password proof even when a valid session token is supplied',async t=>{
 const a=setup(t),s=a.service;
 // An unrecognized entry must remain in place, even after valid reauthentication.
 fs.writeFileSync(path.join(a.directory,'unknown-marker'),'do not remove');
 const gate=require('../renderer/lock-recovery-gate')({bridge:{
  status:async()=>({enabled:true,...s.arm()}),bind:(...args)=>s.bind(...args),confirmPassword:password=>s.verifyAndClear(password)
 }});
 assert.equal((await gate.initialize()).restoreAllowed,false);
 a.setStatus(401);
 assert.deepEqual(await gate.bind(identity.server,'existing-token','wrong'),{ok:false,cleared:false});
 assert.equal(fs.readdirSync(a.directory).length,3);
 a.setStatus(200);
 assert.deepEqual(await gate.bind(identity.server,'existing-token','correct'),{ok:true,cleared:false});
 assert.ok(fs.existsSync(path.join(a.directory,'unknown-marker')));
 assert.equal(s.close(),true);
});
test('cancelled old bind cannot interfere with new login or clear its marker',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rdpm-recovery-cancel-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 let releaseOld, calls=0;const ok=data=>({ok:true,status:200,json:async()=>data});
 const service=createLockRecoveryService({directory,fetch:async()=>{if(++calls===1)return new Promise(resolve=>{releaseOld=resolve;});return ok({session_id:sid,user});},isLocked:()=>false,securityRevision:()=>1,mayClose:()=>true,guardOptions:{pid:20,random:()=> 'b'.repeat(48)}});
 service.arm();const old=service.bind(identity.server,'old');assert.equal(service.cancelPending(),true);
 assert.equal(await service.bind(identity.server,'new'),true);releaseOld(ok({session_id:sid,user}));assert.equal(await old,false);
 assert.equal(service.recoveryGuard.isBound(),true);assert.equal(fs.readdirSync(directory).length,1);assert.equal(service.close(),true);
});
test('cancelled password verification cannot clear markers or disrupt a later proof',async t=>{
 const a=setup(t),s=a.service;s.arm();await s.bind(identity.server,'token');let resume;a.pausePost(resolve=>{resume=resolve;});
 const old=s.verifyAndClear('password');await new Promise(setImmediate);assert.equal(s.cancelPending(),true);
 a.pausePost(null);assert.equal(await s.bind(identity.server,'new-token'),true);
 assert.deepEqual(await s.verifyAndClear('password'),{verified:true,cleared:true});
 resume();assert.deepEqual(await old,{verified:false,cleared:false});assert.equal(fs.readdirSync(a.directory).length,1);assert.equal(s.close(),true);
});
test('cancellation is refused while locked and does not release the recovery marker',async t=>{
 const a=setup(t),s=a.service;s.arm();await s.bind(identity.server,'token');a.setLocked(true);
 assert.equal(s.cancelPending(),false);assert.equal(fs.readdirSync(a.directory).length,2);a.setLocked(false);assert.equal(s.close(),true);
});
