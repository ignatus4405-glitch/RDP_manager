'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const create=require('../renderer/session-reauth');
class Element {
  constructor(){this.events={};this.value='';this.textContent='';this.disabled=false;this.open=false;}
  addEventListener(name,fn){this.events[name]=fn;} focus(){this.focused=true;} showModal(){this.open=true;} close(){this.open=false;}
}
function setup(fetch, {lockInteraction = null, conceal = null} = {}){
  const ids=['sessionReauthDialog','sessionReauthForm','sessionReauthPassword','sessionReauthError','sessionReauthSubmit','sessionReauthCancel','sessionReauthUser'];
  const nodes=Object.fromEntries(ids.map(id=>[id,new Element()])); let concealed=0,revealed=0,adopted=0;
  let snapshot={server:'http://server',username:'alice',userId:7,sessionId:'sid',epoch:1,token:'old',closing:false};
  const ui=create({document:{getElementById:id=>nodes[id]},fetch,lockInteraction,identity:()=>snapshot,accept:(data,expected)=>{assert.equal(expected.epoch,1);snapshot={...snapshot,token:data.token};adopted++;return true;},conceal:async()=>{concealed++;if(conceal)await conceal();},reveal:async()=>{revealed++;}});
  return {nodes,ui,change:value=>{snapshot={...snapshot,...value};},get snapshot(){return snapshot;},get concealed(){return concealed;},get revealed(){return revealed;},get adopted(){return adopted;}};
}
const tick=()=>new Promise(setImmediate);
test('reauth authenticates once for concurrent requests, clears password, preserves session identity',async()=>{
  const calls=[];const app=setup(async(url,opts)=>{calls.push({url,opts});return {ok:true,json:async()=>({token:'new',session_id:'sid',user:{id:7,username:'alice'}})};});
  const first=app.ui.open('old'),second=app.ui.open('old');await tick();assert.equal(app.concealed,1);assert.equal(app.nodes.sessionReauthDialog.open,true);
  app.nodes.sessionReauthPassword.value='private-pass';await app.nodes.sessionReauthForm.events.submit({preventDefault(){}});
  assert.deepEqual(await Promise.all([first,second]),[true,true]);assert.equal(calls.length,1);assert.equal(calls[0].url,'http://server/api/auth/reauth');assert.equal(calls[0].opts.redirect,'error');
  assert.equal(JSON.parse(calls[0].opts.body).password,'private-pass');assert.equal(app.nodes.sessionReauthPassword.value,'');assert.equal(app.adopted,1);assert.equal(app.revealed,1);
});
test('wrong password and cancellation keep the session and never disconnect',async()=>{
  const app=setup(async()=>({ok:false,status:401,json:async()=>({error:'untrusted'})}));
  const pending=app.ui.open('old');await tick();app.nodes.sessionReauthPassword.value='wrong';await app.nodes.sessionReauthForm.events.submit({preventDefault(){}});
  assert.match(app.nodes.sessionReauthError.textContent,/неверен/);assert.equal(app.nodes.sessionReauthPassword.value,'');assert.equal(app.nodes.sessionReauthDialog.open,true);
  app.nodes.sessionReauthCancel.events.click();assert.equal(await pending,false);assert.equal(app.adopted,0);assert.equal(app.snapshot.token,'old');assert.equal(app.revealed,1);
});
test('late success for another login is rejected and never adopted',async()=>{
  let resolve;const app=setup(()=>new Promise(r=>{resolve=r;}));const pending=app.ui.open('old');await tick();
  app.nodes.sessionReauthPassword.value='password';const submit=app.nodes.sessionReauthForm.events.submit({preventDefault(){}});
  app.change({epoch:2,username:'other',token:'other-token'});app.ui.cancel();
  resolve({ok:true,json:async()=>({token:'stale',session_id:'sid',user:{id:7,username:'alice'}})});await submit;
  assert.equal(await pending,false);assert.equal(app.adopted,0);assert.equal(app.snapshot.token,'other-token');
});
test('mismatched identity and malformed response never replace the token',async()=>{
  const app=setup(async()=>({ok:true,json:async()=>({token:'new',session_id:'sid',user:{id:8,username:'alice'}})}));
  const pending=app.ui.open('old');await tick();app.nodes.sessionReauthPassword.value='password';await app.nodes.sessionReauthForm.events.submit({preventDefault(){}});
  assert.match(app.nodes.sessionReauthError.textContent,/не соответствует/);assert.equal(app.adopted,0);app.ui.cancel();assert.equal(await pending,false);
});


test('lock cancels an open reauthentication dialog and clears its password',async()=>{
 let onLock,revision=1;const app=setup(async()=>{assert.fail('no request');},{lockInteraction:{onLock:fn=>{onLock=fn;},revision:async()=>revision}});
 const pending=app.ui.open('old');await tick();app.nodes.sessionReauthPassword.value='private';revision++;onLock();
 assert.equal(await pending,false);assert.equal(app.nodes.sessionReauthPassword.value,'');assert.equal(app.nodes.sessionReauthDialog.open,false);assert.equal(app.adopted,0);
});
test('a delayed reauthentication response is not adopted after lock even if notification is delayed',async()=>{
 let release,revision=1;const app=setup(()=>new Promise(resolve=>{release=resolve;}),{lockInteraction:{onLock(){},revision:async()=>revision}});
 const pending=app.ui.open('old');await tick();app.nodes.sessionReauthPassword.value='private';const submit=app.nodes.sessionReauthForm.events.submit({preventDefault(){}});
 revision++;release({ok:true,json:async()=>({token:'new',session_id:'sid',user:{id:7,username:'alice'}})});await submit;
 assert.equal(await pending,false);assert.equal(app.adopted,0);assert.equal(app.nodes.sessionReauthDialog.open,false);
});
test('a lock during conceal cannot open a stale password prompt',async()=>{
 let resume,revision=1;const app=setup(async()=>{assert.fail('no request');},{lockInteraction:{onLock(){},revision:async()=>revision},conceal:()=>new Promise(resolve=>{resume=resolve;})});
 const pending=app.ui.open('old');await tick();revision++;resume();assert.equal(await pending,false);assert.equal(app.nodes.sessionReauthDialog.open,false);assert.equal(app.revealed,1);
});
test('unavailable lock revision denies reauthentication without opening a dialog',async()=>{
 const app=setup(async()=>{assert.fail('no request');},{lockInteraction:{onLock(){},revision:async()=>{throw Error('offline');}}});
 assert.equal(await app.ui.open('old'),false);assert.equal(app.nodes.sessionReauthDialog.open,false);assert.equal(app.concealed,0);
});


test('locking aborts an in-flight reauthentication request and never accepts its response',async()=>{
 let onLock,revision=1,signal;const app=setup((_url,options)=>{signal=options.signal;return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}));},{lockInteraction:{onLock:fn=>{onLock=fn;},revision:async()=>revision}});
 const pending=app.ui.open('old');await tick();app.nodes.sessionReauthPassword.value='secret';const submit=app.nodes.sessionReauthForm.events.submit({preventDefault(){}});
 assert.equal(signal.aborted,false);revision++;onLock();await submit;
 assert.equal(signal.aborted,true);assert.equal(await pending,false);assert.equal(app.adopted,0);assert.equal(app.nodes.sessionReauthPassword.value,'');
});
test('cancel aborts an in-flight reauthentication without logging out the session',async()=>{
 let signal;const app=setup((_url,options)=>{signal=options.signal;return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));});
 const pending=app.ui.open('old');await tick();app.nodes.sessionReauthPassword.value='secret';const submit=app.nodes.sessionReauthForm.events.submit({preventDefault(){}});
 app.ui.cancel();await submit;assert.equal(signal.aborted,true);assert.equal(await pending,false);assert.equal(app.snapshot.token,'old');assert.equal(app.adopted,0);
});
