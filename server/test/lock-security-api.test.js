'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {DatabaseSync}=require('node:sqlite');
const net=require('node:net'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');

test('idle-lock policy is persistent and admin-controlled; unlock rechecks password and rate limits',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rdpm-lock-api-'));
  const port=await new Promise((resolve,reject)=>{const s=net.createServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
  const base=`http://127.0.0.1:${port}`;
  const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning',path.join(__dirname,'../src/index.js')],{env:{...process.env,RDP_MANAGER_ADMIN_PASSWORD:'lock-admin-initial-pass',RDP_MANAGER_PORT:String(port),RDP_MANAGER_HOST:'127.0.0.1',RDP_MANAGER_DATA:dir,RDP_MANAGER_LOG_DIR:path.join(dir,'logs')},stdio:['ignore','pipe','pipe']});
  let logs='';child.stdout.on('data',d=>{logs+=d;});child.stderr.on('data',d=>{logs+=d;});
  t.after(async()=>{child.kill('SIGTERM');await Promise.race([new Promise(r=>child.once('exit',r)),new Promise(r=>setTimeout(r,5000))]);for(let i=0;i<5;i++){try{fs.rmSync(dir,{recursive:true,force:true});break;}catch{await new Promise(r=>setTimeout(r,200));}}});
  let ready=false;for(let i=0;i<60;i++){try{if((await fetch(base+'/api/health')).ok){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,150));}assert.ok(ready,logs);
  const request=(method,url,body,token)=>fetch(base+url,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const login=async(username,password)=>(await (await request('POST','/api/login',{username,password,managed_session:true})).json()).token;
  let admin=await login('admin','lock-admin-initial-pass');
  assert.equal((await request('GET','/api/security/lock-settings',undefined,admin)).status,403);
  const changed=await request('POST','/api/change-password',{current_password:'lock-admin-initial-pass',new_password:'lock-admin-new-password'},admin);assert.equal(changed.status,200);admin=(await changed.json()).token;
  const settings=await request('GET','/api/security/lock-settings',undefined,admin);assert.equal(settings.status,200);assert.equal(settings.headers.get('cache-control'),'no-store');assert.equal((await settings.json()).idle_minutes,15);
  assert.equal((await request('GET','/api/security/lock-settings')).status,401);
  for(const value of [0,-1,1441,1.5,'15',null]) assert.equal((await request('PUT','/api/security/lock-settings',{idle_minutes:value},admin)).status,400);
  assert.equal((await request('PUT','/api/security/lock-settings',{idle_minutes:20},admin)).status,200);
  let db=new DatabaseSync(path.join(dir,'rdp-manager.db'));assert.equal(db.prepare('SELECT idle_lock_minutes FROM security_settings WHERE id=1').get().idle_lock_minutes,20);db.close();
  // Exercise the actual administrator settings UI against this server.
  const createSettingsUI=require('../../client/renderer/lock-settings');
  class Element { constructor(){this.value='';this.disabled=false;this.textContent='';this.events={};} addEventListener(name,fn){this.events[name]=fn;} }
  const nodes=Object.fromEntries(['lockSettingsForm','lockSettingsMinutes','lockSettingsSave','lockSettingsStatus'].map(id=>[id,new Element()]));
  const user={role:'admin'}, ui=createSettingsUI({document:{getElementById:id=>nodes[id]},identity:()=>({user,server:base,epoch:1}),api:async(route,options={})=>{
    const r=await request(options.method||'GET','/api'+route,options.body,admin);if(!r.ok)throw Error('request failed');return r.json();
  }});
  await ui.load();assert.equal(nodes.lockSettingsMinutes.value,'20');
  nodes.lockSettingsMinutes.value='21';await nodes.lockSettingsForm.events.submit({preventDefault(){}});assert.match(nodes.lockSettingsStatus.textContent,/сохранена/);
  assert.equal((await (await request('GET','/api/security/lock-settings',undefined,admin)).json()).idle_minutes,21);
  nodes.lockSettingsMinutes.value='20';await nodes.lockSettingsForm.events.submit({preventDefault(){}});

  const create=await request('POST','/api/users',{username:'locktest',password:'locktest-initial-password',role:'employee'},admin);assert.equal(create.status,201);
  let employee=await login('locktest','locktest-initial-password');
  const eChange=await request('POST','/api/change-password',{current_password:'locktest-initial-password',new_password:'locktest-changed-password'},employee);assert.equal(eChange.status,200);employee=(await eChange.json()).token;
  const sidOf=token=>JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString()).sid;
  // A valid password cannot attach an account to somebody else's session.
  assert.equal((await request('POST','/api/auth/reauth',{username:'admin',password:'lock-admin-new-password',session_id:sidOf(employee)})).status,401);
  const reauth=await request('POST','/api/auth/reauth',{username:'admin',password:'lock-admin-new-password',session_id:sidOf(admin)});
  assert.equal(reauth.status,200); assert.equal((await reauth.json()).session_id,sidOf(admin));
  assert.equal((await request('PUT','/api/security/lock-settings',{idle_minutes:10},employee)).status,403);
  assert.equal((await (await request('GET','/api/security/lock-settings',undefined,employee)).json()).idle_minutes,20);
  assert.equal((await request('POST','/api/auth/unlock',{password:'locktest-changed-password'})).status,401);
  const ok=await request('POST','/api/auth/unlock',{password:'locktest-changed-password'},employee);assert.equal(ok.status,200);assert.equal(ok.headers.get('cache-control'),'no-store');
  for(let i=0;i<5;i++) {const bad=await request('POST','/api/auth/unlock',{password:'wrong-unlock-pass'},employee);assert.equal(bad.status,403);assert.equal((await bad.json()).code,'INVALID_PASSWORD');}
  assert.equal((await request('POST','/api/auth/unlock',{password:'locktest-changed-password'},employee)).status,429);
  assert.equal((await request('POST','/api/login',{username:'locktest',password:'locktest-changed-password'})).status,429);
  const alerts=await (await request('GET','/api/security/login-alerts',undefined,admin)).json();assert.ok(alerts.events.some(event=>event.username==='locktest'&&event.kind==='failed'));assert.ok(alerts.events.some(event=>event.username==='locktest'&&event.kind==='blocked'));
  assert.equal((await request('POST','/api/auth/logout',{},employee)).status,200);
  assert.equal((await request('POST','/api/auth/unlock',{password:'locktest-changed-password'},employee)).status,401);
  assert.ok(!logs.includes('wrong-unlock-pass'));assert.ok(!logs.includes('locktest-changed-password'));
});
