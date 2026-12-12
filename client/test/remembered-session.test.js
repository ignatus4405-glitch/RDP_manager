'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const createRemembered=require('../renderer/remembered-session');
const createManaged=require('../renderer/managed-session');
const scope={server:'https://server',userId:1,userName:'alice'};
const id='a'.repeat(43), first='b'.repeat(43), second='c'.repeat(43);
const data={session_id:id,refresh_token:first,expires_at:100000};
function setup() {
  const files=new Map(), items=new Map();
  const store={async put(s,v){files.set(JSON.stringify(s),{...v});},async get(s){return files.get(JSON.stringify(s))||null;},async remove(s){files.delete(JSON.stringify(s));}};
  const storage={getItem:k=>items.get(k)||null,setItem:(k,v)=>items.set(k,v),removeItem:k=>items.delete(k)};
  return {files,items,store,storage,remembered:createRemembered({store,storage})};
}
test('saved secret is removed before use; only nonsecret pointer is in localStorage',async()=>{
  const app=setup(); await app.remembered.save(scope,data);
  assert.ok(!JSON.stringify([...app.items]).includes(first));
  const saved=await app.remembered.take({server:scope.server,sessionId:id});
  assert.equal(saved.refreshToken,first); assert.equal(app.files.size,0); assert.equal(app.remembered.pointer(),null);
  assert.equal(await app.remembered.take(),null);
});
test('rotation consumes persisted old secret before network and saves only replacement',async()=>{
  const app=setup(); let token='old', sawRemoved=false;
  await app.remembered.save(scope,data);
  const manager=createManaged({getToken:()=>token,setToken:v=>{token=v;},
    persistence:{beforeRefresh:binding=>app.remembered.take(binding),afterRefresh:(saved,next)=>app.remembered.save(saved.scope,next)},
    fetch:async()=>{sawRemoved=app.files.size===0 && app.remembered.pointer()===null; return {ok:true,json:async()=>({token:'new',session_id:id,refresh_token:second,expires_at:100000})};}});
  manager.replace(scope.server,{...data,token:'old'});
  assert.equal(await manager.refresh('old'),true); assert.equal(sawRemoved,true); assert.equal(token,'new');
  const saved=await app.remembered.take(); assert.equal(saved.refreshToken,second);
});
test('lost refresh response cannot leave the old token available for automatic retry',async()=>{
  const app=setup(); await app.remembered.save(scope,data); let token='old';
  const manager=createManaged({getToken:()=>token,setToken:v=>{token=v;},
    persistence:{beforeRefresh:x=>app.remembered.take(x),afterRefresh:(s,d)=>app.remembered.save(s.scope,d)},fetch:async()=>{throw Error('lost');}});
  manager.replace(scope.server,{...data,token:'old'}); assert.equal(await manager.refresh('old'),false);
  assert.equal(app.files.size,0); assert.equal(app.remembered.pointer(),null); assert.equal(await manager.refresh('old'),false);
});
test('forget during pending save cannot resurrect a remembered login',async()=>{
  const app=setup(); let release; const original=app.store.put;
  app.store.put=async(s,v)=>{await new Promise(r=>{release=r;}); await original(s,v);};
  const pending=app.remembered.save(scope,data); await new Promise(setImmediate);
  const forgotten=app.remembered.forget(); release(); assert.equal(await pending,false); await forgotten;
  assert.equal(app.remembered.pointer(),null); assert.equal(app.files.size,0);
});
test('failed persisted-secret deletion prevents rotation from reaching the server',async()=>{
  const app=setup(); await app.remembered.save(scope,data); let token='old', calls=0, warned=0;
  app.store.remove=async()=>{throw Error('filesystem');};
  const manager=createManaged({getToken:()=>token,setToken:v=>{token=v;}, persistence:{beforeRefresh:x=>app.remembered.take(x),onError:()=>{warned++;}},fetch:async()=>{calls++;}});
  manager.replace(scope.server,{...data,token:'old'}); assert.equal(await manager.refresh('old'),false);
  assert.equal(calls,0); assert.equal(warned,1);
});
