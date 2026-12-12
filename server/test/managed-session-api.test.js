'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { WebSocket } = require('ws');
const crypto = require('node:crypto');
const net = require('node:net'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');

test('managed API sessions rotate, revoke independently, and retain legacy compatibility', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-managed-api-'));
  const port = await new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '../src/index.js')], {
    env:{...process.env, RDP_MANAGER_ADMIN_PASSWORD:'unique-managed-password', RDP_MANAGER_SECRET:'managed-api-test-secret', RDP_MANAGER_PORT:String(port), RDP_MANAGER_HOST:'127.0.0.1', RDP_MANAGER_DATA:dir, RDP_MANAGER_LOG_DIR:path.join(dir,'logs')}, stdio:['ignore','pipe','pipe']
  });
  let log = ''; child.stdout.on('data', d => { log += d; }); child.stderr.on('data', d => { log += d; });
  t.after(async () => { child.kill('SIGTERM'); await Promise.race([new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 5000))]); for (let i = 0; i < 5; i++) { try { fs.rmSync(dir, {recursive:true,force:true}); break; } catch { await new Promise(r => setTimeout(r, 200)); } } });
  let ready = false;
  for (let i=0;i<60;i++) { try { if ((await fetch(base+'/api/health')).ok) { ready=true; break; } } catch {} await new Promise(r=>setTimeout(r,150)); }
  assert.ok(ready, log);
  const post = (url, body, token, extra={}) => fetch(base+url, {method:'POST', headers:{'content-type':'application/json', ...(token ? {authorization:`Bearer ${token}`} : {}), ...extra}, body:JSON.stringify(body)});
  const get = (url, token) => fetch(base+url, {headers:{authorization:`Bearer ${token}`}});
  const login = async (password, extra={}) => post('/api/login', {username:'admin',password,managed_session:true}, null, extra);
  // Initial password change must not issue a refresh token before policy is met.
  let initial = await login('unique-managed-password'); assert.equal(initial.status, 200); assert.equal(initial.headers.get('cache-control'), 'no-store'); initial = await initial.json();
  assert.equal(initial.refresh_token, undefined);
  let changed = await post('/api/change-password', {current_password:'unique-managed-password',new_password:'managed-new-passphrase-789'}, initial.token);
  assert.equal(changed.status, 200); changed = await changed.json(); assert.ok(changed.refresh_token); assert.notEqual(changed.session_id, initial.session_id);
  assert.equal((await get('/api/me',initial.token)).status,401);
  const aRes = await login('managed-new-passphrase-789', {'user-agent':'Electron/99 Windows NT secret-should-not-be-stored'}), bRes = await login('managed-new-passphrase-789');
  assert.equal(aRes.status,200); assert.equal(bRes.status,200);
  const a=await aRes.json(), b=await bRes.json(); assert.ok(a.refresh_token && b.refresh_token);
  const listed = await get('/api/auth/sessions',a.token); assert.equal(listed.headers.get('cache-control'),'no-store');
  const sessions = (await listed.json()).sessions; assert.equal(sessions.length,3); assert.equal(sessions.filter(x => x.current).length,1); assert.ok(!JSON.stringify(sessions).includes(a.refresh_token));
  const thisSession = sessions.find(s=>s.current); assert.equal(thisSession.client_label,'Приложение · Windows'); assert.equal(thisSession.peer_ip,'127.0.0.1');
  assert.ok(!JSON.stringify(sessions).includes('secret-should-not-be-stored'));
  const db = new DatabaseSync(path.join(dir,'rdp-manager.db')); const hashes = db.prepare('SELECT refresh_hash FROM auth_sessions').all(); db.close();
  assert.ok(!JSON.stringify(hashes).includes(a.refresh_token));
  const refresh = await post('/api/auth/refresh',{refresh_token:a.refresh_token}); assert.equal(refresh.status,200); assert.equal(refresh.headers.get('cache-control'),'no-store');
  const rotated = await refresh.json(); assert.notEqual(rotated.refresh_token,a.refresh_token); assert.equal(rotated.session_id,a.session_id);
  assert.equal((await post('/api/auth/refresh',{refresh_token:a.refresh_token})).status,401);
  assert.equal((await post('/api/auth/refresh',{refresh_token:rotated.refresh_token},null,{'x-forwarded-proto':'https'})).status,403);
  // An untrusted proxy header must not make plaintext HTTP secure or consume a credential.
  const rotated2 = await post('/api/auth/refresh',{refresh_token:rotated.refresh_token}); assert.equal(rotated2.status,200);
  const proxiedHttp = await login('managed-new-passphrase-789',{'x-forwarded-proto':'https'}); assert.equal(proxiedHttp.status,200);
  const remote = await proxiedHttp.json(); assert.equal(remote.refresh_token,undefined);
  // Use a raw HTTP Host header: fetch implementations may normalize Host.
  const directNetwork = await new Promise((resolve, reject) => {
    const payload = JSON.stringify({username:'admin',password:'managed-new-passphrase-789',managed_session:true});
    const req = require('node:http').request({host:'127.0.0.1',port,path:'/api/login',method:'POST',headers:{host:'manager.example','content-type':'application/json','content-length':Buffer.byteLength(payload)}}, response => {
      let body=''; response.on('data', chunk => { body += chunk; }); response.on('end', () => resolve({status:response.statusCode, body:JSON.parse(body)}));
    }); req.on('error',reject); req.end(payload);
  });
  assert.equal(directNetwork.status,200); assert.equal(directNetwork.body.refresh_token,undefined);
  // Network-HTTP sessions keep their RDP gateway socket after a short access
  // token expires, and password reauthentication keeps the same session id.
  assert.ok(remote.expires_at > Date.now() + 29 * 24 * 60 * 60 * 1000);
  const created=await post('/api/connections',{type:'rdp',name:'reauth-test',address:'127.0.0.1',port:3389},changed.token);
  assert.equal(created.status,201); const connection=(await created.json()).connection;
  const issued=await post('/api/rdp/ticket',{connection_id:connection.id},remote.token); assert.equal(issued.status,200);
  const ticket=(await issued.json()).ticket, socket=new WebSocket(`ws://127.0.0.1:${port}/ws/rdp?ticket=${ticket}`);
  await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);});
  const payload=JSON.parse(Buffer.from(remote.token.split('.')[1],'base64url').toString());
  const now=Math.floor(Date.now()/1000); payload.iat=now-1200; payload.exp=now-300;
  const header=remote.token.split('.')[0], body=Buffer.from(JSON.stringify(payload)).toString('base64url');
  const expired=`${header}.${body}.${crypto.createHmac('sha256','managed-api-test-secret').update(`${header}.${body}`).digest('base64url')}`;
  assert.equal((await get('/api/me',expired)).status,401); assert.equal(socket.readyState,WebSocket.OPEN);
  // Exercise the actual renderer API/reauth coordinator against the real
  // server while an RDP gateway WebSocket remains open.
  const vm=require('node:vm');
  const appSource=fs.readFileSync(path.join(__dirname,'../../client/renderer/app.js'),'utf8');
  const apiSource=appSource.slice(appSource.indexOf('async function api(path'),appSource.indexOf('const isAdmin'));
  let shown;const visible=new Promise(resolve=>{shown=resolve;});
  class E { constructor(){this.events={};this.value='';this.textContent='';this.open=false;this.disabled=false;} addEventListener(k,f){this.events[k]=f;} focus(){} showModal(){this.open=true;shown();} close(){this.open=false;} }
  const names=['sessionReauthDialog','sessionReauthForm','sessionReauthPassword','sessionReauthError','sessionReauthSubmit','sessionReauthCancel','sessionReauthUser'];
  const nodes=Object.fromEntries(names.map(name=>[name,new E()]));
  const state={serverUrl:base,token:expired,user:{id:payload.sub,username:'admin'}};
  const managedSession=require('../../client/renderer/managed-session')({fetch,getToken:()=>state.token,setToken:value=>{state.token=value;}});
  managedSession.replace(base,{token:expired,session_id:remote.session_id});
  const sessionReauth=require('../../client/renderer/session-reauth')({document:{getElementById:id=>nodes[id]},fetch,identity:()=>({server:base,token:state.token,epoch:managedSession.epoch(),sessionId:managedSession.sessionId(),username:'admin',userId:state.user.id,closing:managedSession.isClosing()}),accept:(value,snapshot)=>managedSession.acceptReauth(value,snapshot)});
  const ctx=vm.createContext({state,managedSession,sessionReauth,fetch,logout:()=>{throw Error('must not close active connection');}});vm.runInContext(apiSource,ctx);
  const pendingList=ctx.api('/connections');
  await Promise.race([visible,new Promise((_,reject)=>setTimeout(()=>reject(Error('reauth dialog missing')),5000))]);
  nodes.sessionReauthPassword.value='managed-new-passphrase-789';
  await nodes.sessionReauthForm.events.submit({preventDefault(){}});
  assert.ok(Array.isArray((await pendingList).connections));assert.equal(socket.readyState,WebSocket.OPEN);
  const reauthPayload={username:'admin',password:'managed-new-passphrase-789',session_id:remote.session_id};
  const bad=await post('/api/auth/reauth',{...reauthPayload,password:'wrong-reauth-password'}); assert.equal(bad.status,401);
  const restoredResponse=await post('/api/auth/reauth',reauthPayload,null,{'x-forwarded-proto':'https'});
  assert.equal(restoredResponse.status,200); assert.equal(restoredResponse.headers.get('cache-control'),'no-store');
  const restored=await restoredResponse.json(); assert.equal(restored.session_id,remote.session_id); assert.equal(restored.refresh_token,undefined);
  assert.equal((await get('/api/me',restored.token)).status,200); assert.equal(socket.readyState,WebSocket.OPEN);
  // Main-process identity anchor is derived from the live server, not renderer
  // supplied account details. Reauth must not close the active RDP socket.
  const anchor=require('../../client/lock-identity').createLockIdentity({fetch});
  assert.equal(await anchor.bind(base,restored.token),true);
  assert.equal(await anchor.readPolicy(restored.token),15);
  assert.equal((await anchor.verify('wrong-password')).status,'invalid');
  const lockResult=await anchor.verify('managed-new-passphrase-789');
  assert.equal(lockResult.status,'ok'); assert.equal(socket.readyState,WebSocket.OPEN);
  const meResult=await get('/api/me',lockResult.token); assert.equal(meResult.headers.get('cache-control'),'no-store');
  assert.equal((await meResult.json()).session_id,remote.session_id);
  // Recovery cleanup requires the main process to verify the password against
  // the live managed session; it must not close the existing RDP socket.
  const recoveryDir=path.join(dir,'recovery-test');
  const oldGuard=require('../../client/lock-recovery-guard').createLockRecoveryGuard({directory:recoveryDir,pid:111111,random:()=> 'a'.repeat(48)});
  assert.equal(oldGuard.arm().armed,true);assert.equal(oldGuard.bindIdentity({server:base,userId:remote.user.id,username:remote.user.username}),true);
  const recovery=require('../../client/lock-recovery-service').createLockRecoveryService({directory:recoveryDir,fetch,isLocked:()=>false,securityRevision:()=>1,mayClose:()=>true,guardOptions:{pid:111112,random:()=> 'b'.repeat(48),isAlive:()=>false}});
  const gate=require('../../client/renderer/lock-recovery-gate')({bridge:{status:async()=>({enabled:true,...recovery.arm()}),bind:(server,token)=>recovery.bind(server,token),confirmPassword:password=>recovery.verifyAndClear(password)}});
  assert.equal((await gate.initialize()).restoreAllowed,false);
  assert.deepEqual(await gate.bind(base,restored.token,'managed-new-passphrase-789'),{ok:true,cleared:true});assert.equal(fs.readdirSync(recoveryDir).length,1);
  assert.equal(socket.readyState,WebSocket.OPEN);assert.equal(recovery.close(),true);
  const socketClosed=new Promise(resolve=>socket.once('close',resolve));
  let exitState;
  const lockedExit=require('../../client/locked-session-exit').createLockedSessionExit({platform:'linux',rememberedSessions:{removeIfSession:async()=>true},quit:async state=>{exitState=state;return true;}});
  assert.equal(await lockedExit.run({identity:anchor.snapshot(),revoke:anchor.revoke}),true);await socketClosed;
  assert.deepEqual(exitState,{revoked:true,removed:true});
  assert.equal((await get('/api/me',b.token)).status,200);
  assert.equal((await post('/api/auth/reauth',reauthPayload)).status,401);
  assert.equal((await anchor.verify('managed-new-passphrase-789')).status,'expired');
  assert.ok(!log.includes('wrong-reauth-password'));
  assert.equal((await post('/api/auth/sessions/revoke',{session_id:'invalid'},a.token)).status,404);
  assert.equal((await post('/api/auth/logout',{},a.token)).status,200);
  assert.equal((await get('/api/me',a.token)).status,401); assert.equal((await get('/api/me',b.token)).status,200);
  assert.equal((await post('/api/auth/refresh',{refresh_token:(await rotated2.json()).refresh_token})).status,401);
  assert.equal((await post('/api/auth/sessions/revoke',{session_id:b.session_id},changed.token)).status,200);
  assert.equal((await get('/api/me',b.token)).status,401);
  assert.equal((await post('/api/auth/logout-all',{},changed.token)).status,200);
  assert.equal((await get('/api/me',remote.token)).status,401);
  const legacy = await post('/api/login',{username:'admin',password:'managed-new-passphrase-789'}); const legacyData = await legacy.json();
  assert.equal(legacyData.session_id,undefined); assert.equal((await post('/api/auth/logout',{},legacyData.token)).status,200);
  assert.equal((await get('/api/me',legacyData.token)).status,401);
});
