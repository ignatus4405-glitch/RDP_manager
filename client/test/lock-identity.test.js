'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {createLockIdentity}=require('../lock-identity');
const sid='a'.repeat(43), user={id:7,username:'alice',disabled:false,must_change_password:false};
const response=(status,body)=>({ok:status>=200&&status<300,status,json:async()=>body});
function fixture(){
  const calls=[];let post=response(200,{token:'new-token',session_id:sid,user}), me=response(200,{session_id:sid,user});
  const identity=createLockIdentity({fetch:async(url,options)=>{calls.push({url,options});return options.method==='POST'?post:me;}});
  return {identity,calls,setPost:v=>{post=v;},setMe:v=>{me=v;}};
}
test('server-bound identity reauthenticates and independently verifies the new bearer',async()=>{
  const a=fixture();assert.equal(await a.identity.bind('https://example.test/prefix/', 'first-token'),true);
  assert.deepEqual(await a.identity.verify('pass'),{status:'ok',token:'new-token'});
  assert.equal(a.calls[0].url,'https://example.test/prefix/api/me');assert.equal(a.calls[1].url,'https://example.test/prefix/api/auth/reauth');
  assert.deepEqual(JSON.parse(a.calls[1].options.body),{username:'alice',password:'pass',session_id:sid});
  assert.equal(a.calls[2].options.headers.Authorization,'Bearer new-token');
  for(const call of a.calls){assert.equal(call.options.redirect,'error');assert.equal(call.options.credentials,'omit');assert.equal(call.options.cache,'no-store');assert.ok(call.options.signal);}
});
test('invalid server, legacy session, mismatched account and revoked session fail closed',async()=>{
  const a=fixture();for(const server of ['https://user:pass@example.test','ftp://example.test','https://example.test/?q=1','https://example.test/#hash'])assert.equal(await a.identity.bind(server,'token'),false);
  a.setMe(response(200,{session_id:null,user}));assert.equal(await a.identity.bind('https://example.test','token'),false);
  a.setMe(response(200,{session_id:sid,user}));assert.equal(await a.identity.bind('https://example.test','token'),true);
  a.setPost(response(200,{token:'new-token',session_id:sid,user:{...user,id:8}}));assert.equal((await a.identity.verify('pass')).status,'offline');
  a.setPost(response(401,{}));assert.equal((await a.identity.verify('pass')).status,'invalid');
  a.setPost(response(429,{}));assert.equal((await a.identity.verify('pass')).status,'limited');
  a.setPost(response(200,{token:'new-token',session_id:sid,user}));a.setMe(response(401,{}));assert.equal((await a.identity.verify('pass')).status,'expired');
});
test('clear or rebinding invalidates an in-flight success, and concurrent verification is rejected',async()=>{
  let resolvePost;const f=fixture();await f.identity.bind('https://example.test','token');
  const delayed={ok:true,status:200,json:()=>new Promise(resolve=>{resolvePost=resolve;})};f.setPost(delayed);
  const pending=f.identity.verify('pass');await new Promise(setImmediate);
  assert.equal((await f.identity.verify('pass')).status,'busy');f.identity.clear();resolvePost({token:'new-token',session_id:sid,user});
  assert.equal((await pending).status,'stale');assert.equal((await f.identity.verify('pass')).status,'expired');
});
test('failed newer bind supersedes a pending older bind',async()=>{
  let resolve;const identity=createLockIdentity({fetch:()=>new Promise(r=>{resolve=r;})});
  const pending=identity.bind('https://example.test','token');assert.equal(await identity.bind('not a URL','token'),false);
  resolve(response(200,{session_id:sid,user}));assert.equal(await pending,false);assert.equal(identity.isBound(),false);
});

test('policy is read from the same authenticated server session and validated',async()=>{
 const calls=[];let body={idle_minutes:12};const f=createLockIdentity({fetch:async(url,options)=>{
   calls.push({url,options});return response(200,url.endsWith('/lock-settings')?body:{session_id:sid,user});
 }});
 assert.equal(await f.bind('https://example.test','token'),true);assert.equal(await f.readPolicy('token'),12);
 assert.equal(calls.at(-1).url,'https://example.test/api/security/lock-settings');assert.equal(calls.at(-1).options.headers.Authorization,'Bearer token');
 for(const value of [0,1441,'15',null]){body={idle_minutes:value};assert.equal(await f.readPolicy('token'),null);}
 f.clear();assert.equal(await f.readPolicy('token'),null);
});
test('logout sends only the verified managed bearer and never falls back to global logout',async()=>{
 const calls=[];const anchor=createLockIdentity({fetch:async(url,opts)=>{calls.push({url,opts});return url.endsWith('/api/me')?response(200,{session_id:sid,user}):response(200,{ok:true});}});
 assert.equal(await anchor.bind('https://example.test','access-token'),true);assert.equal(await anchor.revoke(),true);
 const logout=calls.at(-1);assert.equal(logout.url,'https://example.test/api/auth/logout');assert.equal(logout.opts.headers.Authorization,'Bearer access-token');assert.equal(logout.opts.redirect,'error');assert.equal(logout.opts.body,'{}');
 assert.equal(await anchor.revoke(),false);assert.equal((await anchor.verify('password')).status,'expired');
});
test('failed and stale logout responses are never reported as confirmed',async()=>{
 let resolve;const anchor=createLockIdentity({fetch:async(url)=>url.endsWith('/api/me')?response(200,{session_id:sid,user}):new Promise(r=>{resolve=r;})});
 await anchor.bind('https://example.test','token');const pending=anchor.revoke();assert.equal(await anchor.revoke(),false);anchor.clear();resolve(response(200,{}));assert.equal(await pending,false);
});

test('a delayed policy response cannot overwrite a token obtained by reauthentication',async()=>{
 let finishPolicy,logoutToken;
 const anchor=createLockIdentity({fetch:async(url,opts)=>{
  if(url.endsWith('/api/security/lock-settings')) return new Promise(resolve=>{finishPolicy=resolve;});
  if(url.endsWith('/api/auth/reauth')) return response(200,{token:'renewed-token',session_id:sid,user});
  if(url.endsWith('/api/auth/logout')){logoutToken=opts.headers.Authorization;return response(200,{});}
  return response(200,{session_id:sid,user});
 }});
 assert.equal(await anchor.bind('https://example.test','old-token'),true);
 const policy=anchor.readPolicy('old-token');await new Promise(setImmediate);
 assert.equal(typeof finishPolicy,'function');assert.deepEqual(await anchor.verify('password'),{status:'ok',token:'renewed-token'});
 finishPolicy(response(200,{idle_minutes:15}));assert.equal(await policy,15);
 assert.equal(await anchor.revoke(),true);assert.equal(logoutToken,'Bearer renewed-token');
});
test('an older policy request cannot overwrite a newer verified access token',async()=>{
 let finishFirst,policyRequests=0,logoutToken;
 const anchor=createLockIdentity({fetch:async(url,opts)=>{
  if(url.endsWith('/api/security/lock-settings')){policyRequests++;if(policyRequests===1)return new Promise(resolve=>{finishFirst=resolve;});return response(200,{idle_minutes:15});}
  if(url.endsWith('/api/auth/logout')){logoutToken=opts.headers.Authorization;return response(200,{});}
  return response(200,{session_id:sid,user});
 }});
 await anchor.bind('https://example.test','old');const first=anchor.readPolicy('old');await new Promise(setImmediate);
 assert.equal(await anchor.readPolicy('new'),15);finishFirst(response(200,{idle_minutes:15}));assert.equal(await first,15);
 assert.equal(await anchor.revoke(),true);assert.equal(logoutToken,'Bearer new');
});

test('a later policy request may replace the token when the earlier response arrives first',async()=>{
 let finishFirst,finishSecond,requests=0,logoutToken;
 const anchor=createLockIdentity({fetch:async(url,opts)=>{
  if(url.endsWith('/api/security/lock-settings')){requests++;return new Promise(resolve=>{if(requests===1)finishFirst=resolve;else finishSecond=resolve;});}
  if(url.endsWith('/api/auth/logout')){logoutToken=opts.headers.Authorization;return response(200,{});}
  return response(200,{session_id:sid,user});
 }});
 await anchor.bind('https://example.test','initial');const first=anchor.readPolicy('old');await new Promise(setImmediate);
 const second=anchor.readPolicy('new');await new Promise(setImmediate);
 finishFirst(response(200,{idle_minutes:15}));assert.equal(await first,15);
 finishSecond(response(200,{idle_minutes:15}));assert.equal(await second,15);
 assert.equal(await anchor.revoke(),true);assert.equal(logoutToken,'Bearer new');
});
