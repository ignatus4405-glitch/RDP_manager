'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
const script = source.slice(source.indexOf('async function api(path'), source.indexOf('const isAdmin'));
function harness(fetch, refresh, {sessionId=null, reauth=async()=>false, lockInteraction=null}={}) {
  const state = {token:'old',serverUrl:'https://one'}; let epoch=0, loggedOut=0;
  const managedSession={isClosing:()=>false,sessionId:()=>sessionId,epoch:()=>epoch,refresh:async token=>refresh(token,state)};
  const ctx=vm.createContext({window:{rdpManager:{lockInteraction}},state,managedSession,sessionReauth:{open:token=>reauth(token,state)},fetch,logout(){loggedOut++;state.token=null;}});
  vm.runInContext(script,ctx);
  return {state, invoke:(path,opts)=>ctx.api(path,opts), setEpoch:()=>{epoch++;}, get loggedOut(){return loggedOut;}};
}
test('API retries an unauthorized request once with the rotated token', async()=>{
  const calls=[]; const app=harness(async(url,opts)=>{ calls.push(opts.headers.Authorization); return {status:calls.length===1?401:200,ok:calls.length!==1,json:async()=>({ok:true})}; },async(token,state)=>{assert.equal(token,'old'); state.token='new';return true;});
  assert.equal((await app.invoke('/connections')).ok,true);
  assert.deepEqual(calls,['Bearer old','Bearer new']); assert.equal(app.loggedOut,0);
});
test('a delayed unauthorized response is never replayed with a different login', async()=>{
  let finish; const calls=[]; const app=harness(async(url,opts)=>{calls.push(opts.headers.Authorization); return new Promise(resolve=>{finish=resolve;});},async()=>{throw new Error('must not refresh');});
  const pending=app.invoke('/connections'); app.state.token='other-user'; app.setEpoch(); finish({status:401,ok:false,json:async()=>({})});
  await assert.rejects(pending,/Сеанс изменился/); assert.deepEqual(calls,['Bearer old']); assert.equal(app.loggedOut,0);
});

test('an expired managed token reauthenticates and retries without ending the session', async()=>{
  const calls=[];let prompts=0;
  const app=harness(async(_url,opts)=>{calls.push(opts.headers.Authorization);return {status:calls.length===1?401:200,ok:calls.length!==1,json:async()=>({ok:true})};},async()=>false,{sessionId:'sid',reauth:async(token,state)=>{prompts++;assert.equal(token,'old');state.token='new';return true;}});
  assert.equal((await app.invoke('/connections')).ok,true);assert.deepEqual(calls,['Bearer old','Bearer new']);assert.equal(prompts,1);assert.equal(app.loggedOut,0);
});
test('cancelled reauthentication leaves active managed sessions open',async()=>{
  const app=harness(async()=>({status:401,ok:false,json:async()=>({})}),async()=>false,{sessionId:'sid',reauth:async()=>false});
  await assert.rejects(app.invoke('/connections'),/Открытые подключения не закрыты/);assert.equal(app.loggedOut,0);assert.equal(app.state.token,'old');
});


test('mutation is not retried when lock changes during token refresh',async()=>{
 let revision=1,release;const calls=[];
 const app=harness(async(_url,opts)=>{calls.push(opts);return {status:401,ok:false,json:async()=>({})};},async(_token,state)=>{await new Promise(resolve=>{release=resolve;});state.token='new';return true;},{sessionId:'sid',lockInteraction:{revision:async()=>revision}});
 const request=app.invoke('/auth/logout-all',{method:'POST',body:{}});await new Promise(setImmediate);revision++;release();
 await assert.rejects(request,/блокировки изменилось/);assert.equal(calls.length,1);assert.equal(app.loggedOut,0);
});
test('mutation is not sent or refreshed while lock revision is unavailable',async()=>{
 for(const result of [null,Error('offline')]){
  let sends=0,refreshes=0;const app=harness(async()=>{sends++;},async()=>{refreshes++;},{lockInteraction:{revision:async()=>{if(result instanceof Error)throw result;return result;}}});
  await assert.rejects(app.invoke('/auth/logout-all',{method:'POST',body:{}}),/блокировки/);assert.equal(sends,0);assert.equal(refreshes,0);
 }
});
test('delayed unauthorized mutation response cannot start refresh across a lock',async()=>{
 let revision=1,release,refreshes=0;const app=harness(()=>new Promise(resolve=>{release=resolve;}),async()=>{refreshes++;return true;},{sessionId:'sid',lockInteraction:{revision:async()=>revision}});
 const pending=app.invoke('/auth/sessions/revoke',{method:'POST',body:{session_id:'id'}});await new Promise(setImmediate);revision++;release({status:401,ok:false,json:async()=>({})});
 await assert.rejects(pending,/блокировки изменилось/);assert.equal(refreshes,0);
});
test('mutation retries normally when its lock revision remains unchanged',async()=>{
 let sends=0;const app=harness(async()=>({status:++sends===1?401:200,ok:sends===2,json:async()=>({ok:true})}),async(_token,state)=>{state.token='new';return true;},{lockInteraction:{revision:async()=>7}});
 assert.equal((await app.invoke('/auth/logout-all',{method:'POST',body:{}})).ok,true);assert.equal(sends,2);
});
