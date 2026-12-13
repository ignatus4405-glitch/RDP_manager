'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const create=require('../renderer/lock-recovery-gate');
test('disabled or absent feature preserves normal login and automatic restoration',async()=>{
 for(const bridge of [null,{status:async()=>({enabled:false})}]){const g=create({bridge});assert.equal((await g.initialize()).restoreAllowed,true);assert.deepEqual(await g.bind('server','token','password'),{ok:true,cleared:true});}
});
test('failed status, marker, binding and password proof fail safely',async()=>{
 for(const bridge of [{status:async()=>{throw Error();}},{status:async()=>({enabled:true,armed:false,restoreAllowed:true})}]){const g=create({bridge});assert.equal((await g.initialize()).restoreAllowed,false);assert.equal((await g.bind('server','token')).ok,false);}
 const g=create({bridge:{status:async()=>({enabled:true,armed:true,restoreAllowed:false}),bind:async()=>true,confirmPassword:async()=>false}});
 assert.equal((await g.initialize()).restoreAllowed,false);assert.deepEqual(await g.bind('server','token','pass'),{ok:true,cleared:false});
});
test('parallel startup requests share one result and never allow early session binding',async()=>{
 let resolve,calls=0;const gate=create({bridge:{status:()=>{calls++;return new Promise(r=>{resolve=r;});},bind:async()=>true}});
 const a=gate.initialize(),b=gate.initialize();assert.deepEqual(await gate.bind('server','token'),{ok:false,cleared:false});resolve({enabled:true,armed:true,restoreAllowed:false});
 assert.equal((await a).restoreAllowed,false);assert.equal((await b).restoreAllowed,false);assert.equal(calls,1);
});
test('test-mode lifecycle starts and stops only when lock is explicitly enabled',async()=>{
 const calls=[];const gate=create({bridge:{status:async()=>({enabled:true,armed:true,restoreAllowed:true,lockEnabled:true}),bind:async()=>true,activate:async(...args)=>{calls.push(args);return true;},endSession:async()=>true}});
 await gate.initialize();assert.equal((await gate.bind('server','token')).ok,true);assert.equal(await gate.activate('server','token'),true);assert.equal(await gate.endSession(),true);assert.deepEqual(calls,[['server','token']]);
});
test('policy refresh is sent only for an enabled controller and never weakens on failure',async()=>{
 let calls=0;const gate=create({bridge:{status:async()=>({enabled:true,armed:true,restoreAllowed:true,lockEnabled:true}),updatePolicy:async token=>{calls++;assert.equal(token,'token');throw Error('offline');}}});
 await gate.initialize();assert.equal(await gate.updatePolicy('token'),false);assert.equal(calls,1);
 const disabled=create({bridge:{status:async()=>({enabled:false}),updatePolicy:async()=>{throw Error('must not call');}}});await disabled.initialize();assert.equal(await disabled.updatePolicy('token'),false);
});

test('a denied restoration cannot be bypassed by binding a token without password',async()=>{
 let binds=0,proofs=0;
 const gate=create({bridge:{status:async()=>({enabled:true,armed:true,restoreAllowed:false}),bind:async()=>{binds++;return true;},confirmPassword:async()=>{proofs++;return false;}}});
 await gate.initialize();
 for(const password of [undefined,'',null]) assert.deepEqual(await gate.bind('server','token',password),{ok:false,cleared:false});
 assert.equal(binds,0);assert.equal(proofs,0);
 assert.deepEqual(await gate.bind('server','token','password'),{ok:true,cleared:false});
 assert.equal(binds,1);assert.equal(proofs,1);
});
test('failed or unarmed recovery cannot report successful lock activation',async()=>{
 for(const status of [async()=>{throw Error('offline');},async()=>({enabled:true,armed:false,lockEnabled:false})]){
  let calls=0;const gate=create({bridge:{status,activate:async()=>{calls++;return true;}}});await gate.initialize();
  assert.equal(await gate.activate('server','token'),false);assert.equal(calls,0);
 }
});
