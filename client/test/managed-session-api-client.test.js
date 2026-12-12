'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
const script = source.slice(source.indexOf('async function api(path'), source.indexOf('const isAdmin'));
function harness(fetch, refresh, {sessionId=null, reauth=async()=>false}={}) {
  const state = {token:'old',serverUrl:'https://one'}; let epoch=0, loggedOut=0;
  const managedSession={isClosing:()=>false,sessionId:()=>sessionId,epoch:()=>epoch,refresh:async token=>refresh(token,state)};
  const ctx=vm.createContext({state,managedSession,sessionReauth:{open:token=>reauth(token,state)},fetch,logout(){loggedOut++;state.token=null;}});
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
