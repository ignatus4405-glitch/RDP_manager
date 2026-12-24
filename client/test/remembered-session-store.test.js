'use strict';
const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
const { createRememberedSessionStore } = require('../remembered-session-store');
const crypt = {isEncryptionAvailable:()=>true, encryptString:s=>Buffer.from(s).map(x=>x^0x93), decryptString:b=>Buffer.from(b).map(x=>x^0x93).toString()};
const scope = {server:'https://server.example',userId:1,userName:'alice'};
const val = {sessionId:'a'.repeat(43),refreshToken:'b'.repeat(43),expiresAt:2000};
test('remembered sessions are encrypted and separated by server and user', async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rdpm-saved-session-')); t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const store=createRememberedSessionStore({safeStorage:crypt,directory,platform:'win32',now:()=>1000});
  await store.put(scope,{...val,password:'must-never-save'}); assert.deepEqual(await store.get(scope),val);
  const data=await fs.readFile(path.join(directory,(await fs.readdir(directory))[0]));
  assert.doesNotMatch(data.toString(),/bbbb|alice|must-never-save/);
  assert.doesNotMatch(crypt.decryptString(data),/must-never-save|password/);
  for(const change of [{server:'https://other.example'},{userId:2},{userName:'bob'}]) assert.equal(await store.get({...scope,...change}),null);
  const second={...val,refreshToken:'c'.repeat(43)}; await store.put(scope,second); assert.deepEqual(await store.get(scope),second);
  await store.remove(scope); assert.equal(await store.get(scope),null);
});
test('scopes reject unsecured network HTTP and malformed credentials', async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rdpm-saved-session-')); t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const store=createRememberedSessionStore({safeStorage:crypt,directory,platform:'win32',now:()=>1000});
  for (const server of ['http://192.0.2.1:8720','https://user:pass@example','https://example/?token=secret','file:///tmp/a','https://example/#fragment']) await assert.rejects(store.put({...scope,server},val));
  for (const server of ['http://127.0.0.1:8720','http://localhost:8720','http://[::1]:8720']) { await store.put({...scope,server},val); assert.deepEqual(await store.get({...scope,server}),val); }
  await assert.rejects(store.put(scope,{...val,refreshToken:'bad'})); await assert.rejects(store.put(scope,{...val,expiresAt:1000}));
  const unavailable=createRememberedSessionStore({safeStorage:crypt,directory,platform:'linux',now:()=>1000});
  await assert.rejects(unavailable.put(scope,val),/Windows/); await unavailable.remove(scope);
});
test('expired entries are deleted and ciphertext cannot be rebound to another account', async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rdpm-saved-session-')); t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  let time=1000; const store=createRememberedSessionStore({safeStorage:crypt,directory,platform:'win32',now:()=>time});
  await store.put(scope,val); const file=(await fs.readdir(directory))[0]; const ciphertext=await fs.readFile(path.join(directory,file));
  const other={...scope,userId:2}; await store.put(other,val);
  const otherFile=(await fs.readdir(directory)).find(x=>x!==file); await fs.writeFile(path.join(directory,otherFile),ciphertext);
  await assert.rejects(store.get(other),/не соответствует/);
  time=2000; assert.equal(await store.get(scope),null); assert.equal((await fs.readdir(directory)).includes(file),false);
});
test('operations on one scope are serialized in order', async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rdpm-saved-session-')); t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const store=createRememberedSessionStore({safeStorage:crypt,directory,platform:'win32',now:()=>1000});
  const writes=[store.put(scope,val),store.put(scope,{...val,refreshToken:'c'.repeat(43)}),store.remove(scope)];
  await Promise.all(writes); assert.equal(await store.get(scope),null);
});
test('locked-exit cleanup removes only the expected remembered session, serialized with rotation',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rdpm-saved-session-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const store=createRememberedSessionStore({safeStorage:crypt,directory,platform:'win32',now:()=>1000});
 assert.equal(await store.removeIfSession(scope,val.sessionId),true);
 await store.put(scope,val);const newSession={...val,sessionId:'z'.repeat(43),refreshToken:'q'.repeat(43)};
 await Promise.all([store.put(scope,newSession),store.removeIfSession(scope,val.sessionId).then(result=>assert.equal(result,false))]);
 assert.deepEqual(await store.get(scope),newSession);assert.equal(await store.removeIfSession(scope,newSession.sessionId),true);assert.equal(await store.get(scope),null);
 await assert.rejects(store.removeIfSession(scope,'invalid'));
});
test('locked-exit cleanup fails closed if encrypted session cannot be checked',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rdpm-saved-session-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const good=createRememberedSessionStore({safeStorage:crypt,directory,platform:'win32',now:()=>1000});await good.put(scope,val);
 const unavailable=createRememberedSessionStore({safeStorage:{...crypt,isEncryptionAvailable:()=>false},directory,platform:'win32',now:()=>1000});
 await assert.rejects(unavailable.removeIfSession(scope,val.sessionId),/Windows/);assert.deepEqual(await good.get(scope),val);
});

test('opt-in direct DPAPI reads legacy safeStorage records and writes a separate tagged format',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rdpm-direct-store-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 let protects=0,unprotects=0;
 const direct={protect:async value=>{protects++;return Buffer.from(value).map(x=>x^0x62);},unprotect:async value=>{unprotects++;return Buffer.from(value).map(x=>x^0x62);}};
 const legacy=createRememberedSessionStore({safeStorage:crypt,directory,platform:'win32',now:()=>1000});
 const store=createRememberedSessionStore({safeStorage:crypt,directDpapi:direct,directory,platform:'win32',now:()=>1000});
 await legacy.put(scope,val);assert.deepEqual(await store.get(scope),val);assert.equal(unprotects,0);
 await store.put(scope,val);assert.equal(protects,1);assert.deepEqual(await store.get(scope),val);assert.equal(unprotects,1);
 await assert.rejects(legacy.get(scope),/расшифровать/);
 assert.equal(await store.removeIfSession(scope,'z'.repeat(43)),false);assert.equal(await store.removeIfSession(scope,val.sessionId),true);
});
test('direct DPAPI failures never fall back to legacy or replace an existing saved session',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rdpm-direct-fail-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const legacy=createRememberedSessionStore({safeStorage:crypt,directory,platform:'win32',now:()=>1000});await legacy.put(scope,val);
 const failed=createRememberedSessionStore({safeStorage:crypt,directory,platform:'win32',now:()=>1000,directDpapi:{protect:async()=>{throw Error('failed');},unprotect:async()=>{throw Error('failed');}}});
 await assert.rejects(failed.put(scope,{...val,refreshToken:'z'.repeat(43)}));assert.deepEqual(await legacy.get(scope),val);
 const direct={protect:async value=>Buffer.from(value),unprotect:async()=>{throw Error('failed');}};
 const store=createRememberedSessionStore({safeStorage:crypt,directory,platform:'win32',now:()=>1000,directDpapi:direct});await store.put(scope,val);
 await assert.rejects(store.get(scope),/расшифровать/);await assert.rejects(store.removeIfSession(scope,val.sessionId),/расшифровать/);
 assert.equal((await fs.readdir(directory)).length,1);
});
