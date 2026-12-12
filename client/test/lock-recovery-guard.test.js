'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createLockRecoveryGuard}=require('../lock-recovery-guard');
const identity={server:'https://server.example',userId:5,username:'alice'};
function setup(t){const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rdpm-lock-recovery-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));return directory;}
function create(directory,pid,letter,isAlive=()=>false){return createLockRecoveryGuard({directory,pid,random:()=>letter.repeat(48),isAlive,mayRelease:()=>true,mayCleanStale:()=>true});}
test('marker is armed before auto restore; clean unlocked exit removes only own marker',t=>{
 const dir=setup(t),a=create(dir,10,'a');assert.deepEqual(a.arm(),{armed:true,restoreAllowed:true});assert.equal(a.isArmed(),true);
 assert.equal(fs.readdirSync(dir).length,1);assert.equal(a.release(),true);assert.equal(fs.readdirSync(dir).length,0);
 assert.deepEqual(create(dir,11,'b').arm(),{armed:true,restoreAllowed:true});
});
test('a crash denies automatic restoration; password-confirmed cleanup removes only dead processes',t=>{
 const dir=setup(t),crashed=create(dir,10,'a'),other=create(dir,20,'b'),current=create(dir,30,'c',pid=>pid===20);
 crashed.arm();crashed.bindIdentity(identity);other.arm();other.bindIdentity(identity);assert.deepEqual(current.arm(),{armed:true,restoreAllowed:false});
 assert.equal(current.bindIdentity(identity),true);assert.equal(current.clearStaleAfterPassword(identity),false);const files=fs.readdirSync(dir);assert.equal(files.length,2);assert.ok(files.some(n=>n.startsWith('session-20-')));
 assert.equal(current.release(),true);assert.equal(other.release(),true);assert.deepEqual(create(dir,40,'d').arm(),{armed:true,restoreAllowed:true});
});
test('parallel markers are never removed just because this process was authenticated',t=>{
 const dir=setup(t),a=create(dir,10,'a',()=>true),b=create(dir,11,'b',()=>true);
 assert.equal(a.arm().restoreAllowed,true);assert.equal(a.bindIdentity(identity),true);assert.equal(b.arm().restoreAllowed,false);assert.equal(b.bindIdentity(identity),true);assert.equal(b.clearStaleAfterPassword(identity),false);assert.equal(fs.readdirSync(dir).length,2);
 assert.equal(b.release(),true);assert.equal(a.isArmed(),true);assert.equal(fs.readdirSync(dir).length,1);
});
test('unknown or corrupted entries fail closed and are never removed by cleanup',t=>{
 const dir=setup(t);fs.writeFileSync(path.join(dir,'unexpected'),'x');fs.writeFileSync(path.join(dir,`session-55-${'f'.repeat(48)}.lock`),'bad');
 const a=create(dir,10,'a');assert.equal(a.arm().restoreAllowed,false);assert.equal(a.bindIdentity(identity),true);assert.equal(a.clearStaleAfterPassword(identity),false);assert.equal(fs.readdirSync(dir).length,3);
 const own=fs.readdirSync(dir).find(x=>x.startsWith('session-10-'));fs.writeFileSync(path.join(dir,own),'changed');assert.equal(a.release(),false);assert.equal(a.isArmed(),true);
});
test('errors and unavailable storage never permit automatic restore',t=>{
 const dir=setup(t);const a=createLockRecoveryGuard({directory:dir,pid:1,random:()=> 'z'.repeat(48)});assert.deepEqual(a.arm(),{armed:false,restoreAllowed:false});
 const io={...fs,fsyncSync(){throw Error('disk error');}};const b=createLockRecoveryGuard({directory:dir,pid:2,random:()=> 'b'.repeat(48),io});assert.deepEqual(b.arm(),{armed:false,restoreAllowed:false});
 const c=create(dir,3,'c');assert.deepEqual(c.arm(),{armed:true,restoreAllowed:false});
});
test('without trusted main-process authorization neither cleanup nor release is possible',t=>{
 const dir=setup(t),guard=createLockRecoveryGuard({directory:dir,pid:12,random:()=> 'a'.repeat(48)});
 assert.equal(guard.arm().armed,true);assert.equal(guard.clearStaleAfterPassword(identity),false);assert.equal(guard.release(),false);assert.equal(fs.readdirSync(dir).length,1);
});
test('real crashed child leaves a marker that prevents restoration in a new process',t=>{
 const {spawnSync}=require('node:child_process'),dir=setup(t),modulePath=path.join(__dirname,'../lock-recovery-guard.js');
 const script="const {createLockRecoveryGuard}=require(process.argv[1]);const g=createLockRecoveryGuard({directory:process.argv[2]});if(!g.arm().armed||!g.bindIdentity({server:'https://server.example',userId:5,username:'alice'}))process.exit(2);process.exit(0);";
 const child=spawnSync(process.execPath,['-e',script,modulePath,dir],{encoding:'utf8'});assert.equal(child.status,0,child.stderr);
 const next=createLockRecoveryGuard({directory:dir,mayCleanStale:()=>true,mayRelease:()=>true});
 assert.deepEqual(next.arm(),{armed:true,restoreAllowed:false});assert.equal(next.bindIdentity(identity),true);assert.equal(next.clearStaleAfterPassword(identity),true);assert.equal(fs.readdirSync(dir).length,1);assert.equal(next.release(),true);
});
test('a different account or server cannot clear the crashed user marker',t=>{
 const dir=setup(t),alice=create(dir,10,'a');alice.arm();assert.equal(alice.bindIdentity(identity),true);
 for(const [i,other] of [{...identity,userId:6,username:'bob'},{...identity,server:'https://other.example'}].entries()){
  const guard=create(dir,20+i,i?'c':'b');assert.equal(guard.arm().restoreAllowed,false);assert.equal(guard.bindIdentity(other),true);
  assert.equal(guard.clearStaleAfterPassword(other),false);assert.equal(guard.clearStaleAfterPassword(identity),false);
  assert.ok(fs.readdirSync(dir).some(n=>n.startsWith('session-10-')));assert.equal(guard.release(),true);
 }
 const relog=create(dir,30,'d');relog.arm();assert.equal(relog.bindIdentity({...identity,server:'https://SERVER.example/'}),true);assert.equal(relog.clearStaleAfterPassword(identity),true);
 assert.equal(fs.readdirSync(dir).some(n=>n.startsWith('session-10-')),false);
});
test('unbound crash markers are preserved; active guard cannot switch identity',t=>{
 const dir=setup(t),unknown=create(dir,10,'a');unknown.arm();
 const second=create(dir,20,'b');second.arm();assert.equal(second.bindIdentity(identity),true);assert.equal(second.bindIdentity({...identity,userId:8}),false);
 assert.equal(second.clearStaleAfterPassword(identity),false);assert.equal(fs.readdirSync(dir).length,2);
});

test('a live process marker survives cleanup; after forced termination cleanup requires matching identity', {timeout:20000}, async t=>{
 const {spawn}=require('node:child_process');
 const {once}=require('node:events');
 const dir=setup(t),modulePath=path.join(__dirname,'../lock-recovery-guard.js');
 const code=`const {createLockRecoveryGuard}=require(process.argv[1]);
 const guard=createLockRecoveryGuard({directory:process.argv[2]});
 if (!guard.arm().armed || !guard.bindIdentity(${JSON.stringify(identity)})) process.exit(2);
 process.send({ready:true,pid:process.pid}); setInterval(()=>{},1000);`;
 const child=spawn(process.execPath,['-e',code,modulePath,dir],{stdio:['ignore','ignore','pipe','ipc'],env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}});
 t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();});
 const ready=await Promise.race([once(child,'message').then(([message])=>message),once(child,'exit').then(()=>{throw Error('child exited before arming');})]);
 assert.equal(ready.ready,true);assert.equal(ready.pid,child.pid);
 const guard=createLockRecoveryGuard({directory:dir,mayCleanStale:()=>true,mayRelease:()=>true});
 assert.deepEqual(guard.arm(),{armed:true,restoreAllowed:false});assert.equal(guard.bindIdentity(identity),true);
 assert.equal(guard.clearStaleAfterPassword(identity),false,'a live process must never be cleaned');
 assert.equal(fs.readdirSync(dir).length,2);
 const stopped=once(child,'close');assert.equal(child.kill(),true);await stopped;
 assert.equal(guard.clearStaleAfterPassword({...identity,userId:6,username:'other'}),false);
 assert.equal(fs.readdirSync(dir).length,2);
 assert.equal(guard.clearStaleAfterPassword(identity),true);assert.equal(fs.readdirSync(dir).length,1);
 assert.equal(guard.release(),true);
});
