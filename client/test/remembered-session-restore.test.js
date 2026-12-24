'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../renderer/app.js'),'utf8');
const start=source.indexOf('(async function restoreSession()');
const script=source.slice(start,source.indexOf('\n})();',start)+6);
function harness({health=true,mismatch=false,allowRestore=true,allowBind=true,gate=null,takeError=null,storedToken=null,storedSessionId=null,pointer=true,apiHandler=null}={}) {
  const saved={scope:{server:'https://server',userId:7,userName:'alice'},sessionId:'a'.repeat(43),refreshToken:'b'.repeat(43),expiresAt:10000};
  const data={token:'access',session_id:saved.sessionId,refresh_token:'c'.repeat(43),expires_at:10000};
  let taken=0, persisted=0, entered=0, cleared=0, reads=[]; const calls=[];
  const elements={btnLogin:{disabled:false},rememberLogin:{checked:false},loginError:{textContent:''}};
  const state={serverUrl:saved.scope.server,token:null,user:null};
  const ctx=vm.createContext({state,canRememberLogin:true,loginInProgress:false,AbortSignal,recoveryGate:gate || {initialize:async()=>({restoreAllowed:allowRestore}),bind:async()=>({ok:allowBind}),activate:async()=>true,endSession:async()=>true},sessionStorage:{setItem(){},removeItem(){},getItem(key){reads.push(key);return key==='rdp_token'?storedToken:key==='rdp_session_id'?storedSessionId:null;}},
    $:id=>elements[id],
    remembered:{pointer:()=>pointer?({...saved.scope,sessionId:saved.sessionId}):null,take:async()=>{taken++;if(takeError)throw takeError;return saved;},save:async()=>{persisted++;}},
    managedSession:{replace:(_base,value)=>{state.token=value.token;},clear:()=>{cleared++;state.token=null;}},
    checkServerBeforeLogin:async()=>{if(!health)throw Error('offline');},
    fetch:async(url,opts)=>{calls.push({url,opts}); return url.endsWith('/refresh')?{ok:true,json:async()=>data}:{ok:true,json:async()=>({user:{id:mismatch?8:7,username:'alice',must_change_password:false}})};},
    enterApp:async()=>{entered++;},toast(){},api:apiHandler || (async()=>{throw Error('unexpected');})});
  return {run:()=>vm.runInContext(script,ctx),state,elements,calls,get taken(){return taken;},get persisted(){return persisted;},get entered(){return entered;},get cleared(){return cleared;},get reads(){return reads;}};
}
test('startup refreshes a consumed saved credential and verifies account before entering',async()=>{
  const app=harness(); await app.run(); assert.equal(app.taken,1); assert.equal(app.persisted,1); assert.equal(app.entered,1);
  assert.equal(app.state.user.username,'alice'); assert.equal(app.elements.rememberLogin.checked,true);
  assert.equal(app.calls[0].opts.redirect,'error'); assert.equal(JSON.parse(app.calls[0].opts.body).refresh_token,'b'.repeat(43));
});
test('startup never consumes the saved credential when health check fails',async()=>{
  const app=harness({health:false}); await app.run(); assert.equal(app.taken,0); assert.equal(app.calls.length,0); assert.equal(app.entered,0);
  assert.match(app.elements.loginError.textContent,/Войдите с паролем/);
});
test('different account response is not saved or entered',async()=>{
  const app=harness({mismatch:true}); await app.run(); assert.equal(app.taken,1); assert.equal(app.persisted,0); assert.equal(app.entered,0); assert.equal(app.state.token,null);
});
test('recovery gate blocks both saved refresh and existing token restoration',async()=>{
 const app=harness({allowRestore:false});app.state.token='old-token';await app.run();assert.equal(app.taken,0);assert.equal(app.calls.length,0);assert.equal(app.entered,0);assert.equal(app.state.token,null);assert.match(app.elements.loginError.textContent,/паролем/);
});
test('a refreshed session is not saved or shown before identity binding succeeds',async()=>{
 const app=harness({allowBind:false});await app.run();assert.equal(app.taken,1);assert.equal(app.persisted,0);assert.equal(app.entered,0);assert.equal(app.state.token,null);
});
test('real gate blocks startup after a previous locked process and does not consume refresh',async()=>{
 const createGate=require('../renderer/lock-recovery-gate');let binds=0;
 const gate=createGate({bridge:{status:async()=>({enabled:true,armed:true,restoreAllowed:false}),bind:async()=>{binds++;return true;}}});
 const app=harness({gate});await app.run();assert.equal(app.taken,0);assert.equal(app.entered,0);assert.equal(binds,0);
});

test('unreadable saved credentials require password without sending a refresh',async()=>{
 const app=harness({takeError:Error('Не удалось расшифровать сохранённый сеанс.')});await app.run();
 assert.equal(app.taken,1);assert.equal(app.calls.length,0);assert.equal(app.entered,0);assert.equal(app.persisted,0);
 assert.equal(app.state.token,null);assert.match(app.elements.loginError.textContent,/Войдите с паролем/);
});


test('sessionStorage tokens remain unread until recovery approves startup',async()=>{
 let resolve;const gate={initialize:()=>new Promise(r=>{resolve=r;})};
 const app=harness({gate,storedToken:'secret',storedSessionId:'a'.repeat(43)});const pending=app.run();
 assert.deepEqual(app.reads,[]);assert.equal(app.elements.btnLogin.disabled,true);
 resolve({restoreAllowed:false});await pending;assert.deepEqual(app.reads,[]);assert.equal(app.state.token,null);assert.equal(app.elements.btnLogin.disabled,false);
});
test('existing session restore holds the login control until server binding and activation finish',async()=>{
 let resolve;const gate={initialize:async()=>({restoreAllowed:true}),bind:()=>new Promise(r=>{resolve=r;}),activate:async()=>true};
 const app=harness({gate,pointer:false,storedToken:'old-token',storedSessionId:'a'.repeat(43),apiHandler:async()=>({user:{id:7,username:'alice'}})});
 const pending=app.run();await new Promise(setImmediate);assert.equal(app.elements.btnLogin.disabled,true);assert.equal(app.entered,0);
 resolve({ok:true});await pending;assert.equal(app.entered,1);assert.equal(app.elements.btnLogin.disabled,false);
});
