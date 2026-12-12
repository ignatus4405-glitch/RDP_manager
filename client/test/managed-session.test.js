'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const create = require('../renderer/managed-session');
function setup(fetch) {
  let token = null, savedId = null;
  const session = create({fetch, getToken:() => token, setToken:(value,id) => { token=value; savedId=id; }});
  return {session, get token() { return token; }, get savedId() { return savedId; }};
}
const ok = body => ({ok:true,json:async()=>body});
test('concurrent expired requests share one rotation, and secret is sent only to the original server', async () => {
  let release, calls=0;
  const app=setup(async (url, options) => {
    calls++; assert.equal(url,'https://server.example/api/auth/refresh');
    assert.equal(options.redirect,'error'); assert.equal(options.credentials,'omit');
    assert.equal(JSON.parse(options.body).refresh_token,'one');
    await new Promise(resolve => { release=resolve; });
    return ok({token:'new',session_id:'sid',refresh_token:'two'});
  });
  app.session.replace('https://server.example',{token:'old',session_id:'sid',refresh_token:'one'});
  const a=app.session.refresh('old'), b=app.session.refresh('old'); assert.equal(calls,1); release();
  assert.deepEqual(await Promise.all([a,b]),[true,true]); assert.equal(app.token,'new'); assert.equal(app.savedId,'sid');
  assert.equal(await app.session.refresh('old'),true); assert.equal(calls,1);
});

test('a lost or malformed refresh response is never replayed', async () => {
  let calls=0;
  const app=setup(async()=>{ calls++; throw new Error('network after possible rotation'); });
  app.session.replace('https://server',{token:'old',session_id:'id',refresh_token:'secret'});
  assert.equal(await app.session.refresh('old'),false); assert.equal(await app.session.refresh('old'),false); assert.equal(calls,1);
  app.session.replace('https://server',{token:'old',session_id:'id',refresh_token:'secret'});
  const malformed=setup(async()=>ok({token:'bad',session_id:'other',refresh_token:'new'}));
  malformed.session.replace('https://server',{token:'old',session_id:'id',refresh_token:'secret'});
  assert.equal(await malformed.session.refresh('old'),false); assert.equal(malformed.token,'old');
});

test('late refresh cannot replace another login or sign it out', async () => {
  let release;
  const app=setup(async()=>{ await new Promise(resolve => {release=resolve;}); return ok({token:'stale',session_id:'first',refresh_token:'new'}); });
  app.session.replace('https://one',{token:'old',session_id:'first',refresh_token:'secret'});
  const pending=app.session.refresh('old');
  app.session.replace('https://two',{token:'second',session_id:'second',refresh_token:'other'});
  release(); assert.equal(await pending,false); assert.equal(app.token,'second'); assert.equal(app.savedId,'second');
});

test('sign out waits for in-flight refresh and revokes the refreshed token', async () => {
  let release; const calls=[];
  const app=setup(async(url,options)=>{ calls.push({url,options}); if(url.endsWith('/refresh')) { await new Promise(resolve=>{release=resolve;}); return ok({token:'new',session_id:'id',refresh_token:'two'}); } return ok({ok:true}); });
  app.session.replace('https://server',{token:'old',session_id:'id',refresh_token:'one'});
  const pending=app.session.refresh('old'), logout=app.session.signOut(); assert.equal(app.session.isClosing(),true);
  release(); assert.equal(await pending,true); assert.equal(await logout,true);
  assert.equal(calls[1].options.headers.Authorization,'Bearer new'); assert.equal(app.token,null); assert.equal(app.savedId,null);
});

test('legacy sessions are locally cleared without invoking global legacy logout', async () => {
  let calls=0; const app=setup(async()=>{calls++; throw new Error('unexpected');});
  app.session.replace('http://server',{token:'legacy'});
  assert.equal(await app.session.signOut(),false); assert.equal(calls,0); assert.equal(app.token,null);
});

test('failed server logout still clears local credentials', async () => {
  const app=setup(async()=>{throw new Error('offline');});
  app.session.replace('http://server',{token:'token',session_id:'id'});
  assert.equal(await app.session.signOut(),false); assert.equal(app.token,null);
});

test('reauth replaces only access token without discarding refresh or changing session epoch', async()=>{
  let calls=0; const app=setup(async()=>{calls++;return ok({token:'refreshed',session_id:'id',refresh_token:'rotated'});});
  app.session.replace('https://server',{token:'old',session_id:'id',refresh_token:'secret'});
  const epoch=app.session.epoch(), snapshot={epoch,server:'https://server',sessionId:'id'};
  assert.equal(app.session.acceptReauth({token:'bad',session_id:'other'},snapshot),false);
  assert.equal(app.session.acceptReauth({token:'reauth',session_id:'id'},snapshot),true); assert.equal(app.token,'reauth');assert.equal(app.session.epoch(),epoch);
  assert.equal(await app.session.refresh('reauth'),true);assert.equal(calls,1);assert.equal(app.token,'refreshed');
  app.session.clear(); assert.equal(app.session.acceptReauth({token:'stale',session_id:'id'},snapshot),false);
});
