'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {createLockedSessionExit}=require('../locked-session-exit');
const identity={server:'https://server.example',userId:1,username:'alice',sessionId:'a'.repeat(43)};
test('exit revokes current session and removes only its saved credential',async()=>{
 const calls=[],exit=createLockedSessionExit({platform:'win32',rememberedSessions:{removeIfSession:async(...args)=>{calls.push(args);return true;}},quit:async status=>{calls.push(status);return true;}});
 assert.equal(await exit.run({identity,revoke:async()=>true}),true);assert.deepEqual(calls[0],[{server:identity.server,userId:1,userName:'alice'},identity.sessionId]);assert.deepEqual(calls[1],{revoked:true,removed:true});
});
test('network failure or failed deletion requires a separate confirmation and retries incomplete work',async()=>{
 let quits=0,revokes=0,removes=0;const exit=createLockedSessionExit({platform:'win32',rememberedSessions:{removeIfSession:async()=>{removes++;return false;}},quit:async state=>{quits++;assert.deepEqual(state,{revoked:false,removed:false});return true;}});
 assert.equal(await exit.run({identity,revoke:async()=>false,force:true}),false);
 assert.equal(await exit.run({identity,revoke:async()=>{revokes++;return false;}}),'unconfirmed');assert.equal(quits,0);
 assert.equal(await exit.run({identity,revoke:async()=>{revokes++;return false;},force:true}),true);assert.equal(quits,1);assert.equal(revokes,2);assert.equal(removes,2);
});
test('does not erase newer remembered session; successful logout is not replayed after cleanup failure',async()=>{
 let calls=0,removes=0;const exit=createLockedSessionExit({platform:'win32',rememberedSessions:{removeIfSession:async()=>++removes>1},quit:async()=>true});
 const revoke=async()=>{calls++;return true;};assert.equal(await exit.run({identity,revoke}),'unconfirmed');assert.equal(await exit.run({identity,revoke}),true);assert.equal(calls,1);assert.equal(removes,2);
});
test('only supported secure scopes use the Windows credential store',async()=>{
 let calls=0;const rememberedSessions={removeIfSession:async()=>{calls++;return true;}},quit=async()=>true;
 for(const [platform,server] of [['linux','https://server'],['win32','http://192.0.2.1:8720']]){const x=createLockedSessionExit({platform,rememberedSessions,quit});assert.equal(await x.run({identity:{...identity,server},revoke:async()=>true}),true);}
 assert.equal(calls,0);const local=createLockedSessionExit({platform:'win32',rememberedSessions,quit});assert.equal(await local.run({identity:{...identity,server:'http://127.0.0.1:8720'},revoke:async()=>true}),true);assert.equal(calls,1);
});
test('a new security revision invalidates pending exit and its force confirmation',async()=>{
 let current=true,finish,quits=0;
 const exit=createLockedSessionExit({platform:'linux',rememberedSessions:{removeIfSession:async()=>true},quit:async()=>{quits++;return true;}});
 const pending=exit.run({identity,revision:1,isCurrent:()=>current,revoke:()=>new Promise(resolve=>{finish=resolve;})});
 await new Promise(resolve=>setImmediate(resolve)); current=false; finish(false);
 assert.equal(await pending,false);assert.equal(quits,0);
 assert.equal(await exit.run({identity,revision:2,revoke:async()=>false}),'unconfirmed');
 assert.equal(await exit.run({identity,revision:3,revoke:async()=>false,force:true}),false);
});

test('cancelling force confirmation requires a fresh failed exit attempt',async()=>{
 let quits=0;const exit=createLockedSessionExit({platform:'linux',rememberedSessions:{removeIfSession:async()=>true},quit:async()=>{quits++;return true;}});
 const context={identity,revoke:async()=>false};
 assert.equal(await exit.run(context),'unconfirmed');exit.cancel();
 assert.equal(await exit.run({...context,force:true}),false);assert.equal(quits,0);
 assert.equal(await exit.run(context),'unconfirmed');assert.equal(await exit.run({...context,force:true}),true);assert.equal(quits,1);
});
