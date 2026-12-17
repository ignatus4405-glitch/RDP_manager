'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events'),{pathToFileURL}=require('node:url');
const {createLockCoordinator}=require('../lock-coordinator');
const sid='s'.repeat(43), user={id:1,username:'alice',disabled:false,must_change_password:false};
function setup({install=async()=>true,exit=async()=>true,dialogGuard=null,onError=()=>{},cancelInteractions=()=>{},cancelInstall=()=>{},schedule=()=>{},timerFactory}={}){
 let tick, idle=0, minutes=15, password='right', policyStatus=200;const calls=[],windows=[],monitor=new EventEmitter();monitor.getSystemIdleTime=()=>idle;
 const response=(status,data)=>({ok:status===200,status,json:async()=>data});
 const fetch=async(url,options)=>{
  calls.push({url,options});if(url.endsWith('/api/me'))return response(200,{user,session_id:sid});
  if(url.endsWith('/lock-settings'))return response(policyStatus,{idle_minutes:minutes});
  if(url.endsWith('/reauth'))return JSON.parse(options.body).password===password?response(200,{user,session_id:sid,token:'renewed-token'}):response(401,{});
  throw Error('unexpected request');
 };
 class Window extends EventEmitter{constructor(){super();this.dead=false;this.webContents=new EventEmitter();this.webContents.mainFrame={url:''};this.webContents.setWindowOpenHandler=()=>{};windows.push(this);}loadFile(file){this.webContents.mainFrame.url=pathToFileURL(file).href;} isDestroyed(){return this.dead;}destroy(){this.dead=true;this.emit('closed');}close(){this.destroy();}focus(){}show(){}}
 const main={visible:true,isDestroyed:()=>false,hide(){this.visible=false;},show(){this.visible=true;}};
 const view={locked:false,pending:false,setLocked(v){this.locked=v;},hasPendingInteractions(){return this.pending;}};
 const coordinator=createLockCoordinator({recoveryGuard:{isArmed:()=>true,bindIdentity:()=>true},fetch,powerMonitor:monitor,BrowserWindow:Window,getMainWindow:()=>main,webAppView:view,installToken:install,exitSession:exit,dialogGuard,onError,cancelInteractions,cancelInstall,timerFactory,timerOptions:{setIntervalFn:fn=>{tick=fn;return 1;},clearIntervalFn:()=>{}},schedule});
 return {coordinator,calls,windows,main,view,monitor,tick:()=>tick(),setIdle:n=>{idle=n;},setMinutes:n=>{minutes=n;},failPolicy:()=>{policyStatus=503;},event:()=>{const w=windows.at(-1);return {sender:w.webContents,senderFrame:w.webContents.mainFrame};}};
}
test('server policy triggers lock; only verified token reaches installer and no token reaches lock document',async()=>{
 let installed;const a=setup({install:async token=>{installed=token;return true;}}),c=a.coordinator;
 assert.equal(await c.start('https://example.test','first-token'),true);a.setIdle(899);a.tick();assert.equal(c.isLocked(),false);
 a.setIdle(900);a.tick();assert.equal(c.isLocked(),true);assert.equal(a.main.visible,false);assert.equal(a.view.locked,true);
 assert.equal(await c.start('https://other.test','other-token'),false);assert.equal(c.stop(),false);
 assert.deepEqual(await c.verify(a.event(),'wrong'),{ok:false,code:'invalid'});assert.equal(a.main.visible,false);
 assert.deepEqual(await c.verify(a.event(),'right'),{ok:true});assert.equal(installed,'renewed-token');assert.equal(a.main.visible,true);assert.equal(c.isLocked(),false);
 assert.equal(c.stop(),true);assert.equal(a.monitor.listenerCount('lock-screen'),0);
});
test('suspend during token delivery invalidates unlock; failed exit leaves session protected',async()=>{
 let resolve;const a=setup({install:()=>new Promise(r=>{resolve=r;}),exit:async()=>false});const c=a.coordinator;
 await c.start('https://example.test','token');a.monitor.emit('lock-screen');
 const pending=c.verify(a.event(),'right');await new Promise(setImmediate);a.monitor.emit('suspend');resolve(true);
 assert.deepEqual(await pending,{ok:false,code:'stale'});assert.equal(a.main.visible,false);assert.equal(c.isLocked(),true);
 assert.deepEqual(await c.exit(a.event()),{ok:false,code:'offline'});assert.equal(c.stop(),false);assert.equal(a.main.visible,false);
});
test('missing policy prevents activation; updates are server-derived and can trigger lock',async()=>{
 const a=setup(),c=a.coordinator;a.failPolicy();assert.equal(await c.start('https://example.test','token'),false);assert.equal(c.isActive(),false);
 const b=setup(),d=b.coordinator;await d.start('https://example.test','token');b.setIdle(121);b.setMinutes(2);
 assert.equal(await d.updatePolicy('token'),true);assert.equal(d.isLocked(),true);assert.equal(b.main.visible,false);
});
test('successful explicit exit ends timer without revealing the application',async()=>{
 const a=setup(),c=a.coordinator;await c.start('https://example.test','token');a.monitor.emit('lock-screen');
 assert.deepEqual(await c.exit(a.event()),{ok:true});assert.equal(c.isActive(),false);assert.equal(a.main.visible,false);assert.equal(a.monitor.listenerCount('lock-screen'),0);
});

test('native dialog guard remains closed across lock and rejects stale confirmation after unlock',async()=>{
 const {createNativeDialogGuard}=require('../native-dialog-guard');let resolveDialog,installCount=0;
 const guard=createNativeDialogGuard({showMessageBox:()=>new Promise(r=>{resolveDialog=r;})});
 // Use the same real coordinator and guarded native dialog with a mock Electron window.
 const monitor=new EventEmitter();monitor.getSystemIdleTime=()=>0;let screen;
 class Window extends EventEmitter{constructor(){super();screen=this;this.webContents=new EventEmitter();this.webContents.mainFrame={url:''};this.webContents.setWindowOpenHandler=()=>{};}loadFile(f){this.webContents.mainFrame.url=pathToFileURL(f).href;}isDestroyed(){return false;}close(){}focus(){}}
 const main={visible:true,isDestroyed:()=>false,hide(){this.visible=false;},show(){this.visible=true;}};
 const ok=data=>({ok:true,status:200,json:async()=>data});const fetch=async url=>url.endsWith('/api/me')?ok({user,session_id:sid}):url.endsWith('/lock-settings')?ok({idle_minutes:15}):ok({user,session_id:sid,token:'new'});
 const c=createLockCoordinator({recoveryGuard:{isArmed:()=>true,bindIdentity:()=>true},fetch,powerMonitor:monitor,BrowserWindow:Window,getMainWindow:()=>main,webAppView:{setLocked(){}},dialogGuard:guard,installToken:async()=>{installCount++;return true;},exitSession:async()=>true,timerOptions:{setIntervalFn:()=>1,clearIntervalFn:()=>{}}});
 await c.start('https://example.test','token');const prior=guard.showMessageBox(main,{buttons:['OK','Cancel'],cancelId:1});monitor.emit('lock-screen');
 const event={sender:screen.webContents,senderFrame:screen.webContents.mainFrame};
 assert.deepEqual(await c.verify(event,'pass'),{ok:false,code:'offline'});assert.equal(installCount,0);assert.equal(main.visible,false);
 resolveDialog({response:0});assert.deepEqual(await prior,{response:1,checkboxChecked:false});
 assert.deepEqual(await c.verify(event,'pass'),{ok:true});assert.equal(guard.isLocked(),false);assert.equal(main.visible,true);c.stop();
});

test('OS lock during identity binding is retained and locks immediately after binding',async()=>{
 const monitor=new EventEmitter();monitor.getSystemIdleTime=()=>0;let resolveFirst, calls=0,lockWindows=0;
 class LockWindow extends EventEmitter{constructor(){super();lockWindows++;this.webContents=new EventEmitter();this.webContents.mainFrame={url:''};this.webContents.setWindowOpenHandler=()=>{};}loadFile(file){this.webContents.mainFrame.url=pathToFileURL(file).href;}isDestroyed(){return false;}focus(){}}
 const main={visible:true,isDestroyed:()=>false,hide(){this.visible=false;},show(){this.visible=true;}};
 const ok=data=>({ok:true,status:200,json:async()=>data});
 const fetch=async url=>{if(++calls===1)return new Promise(resolve=>{resolveFirst=resolve;});return url.endsWith('/lock-settings')?ok({idle_minutes:15}):ok({user,session_id:sid});};
 const c=createLockCoordinator({recoveryGuard:{isArmed:()=>true,bindIdentity:()=>true},fetch,powerMonitor:monitor,BrowserWindow:LockWindow,getMainWindow:()=>main,webAppView:{setLocked(){}},installToken:async()=>true,exitSession:async()=>true,timerOptions:{setIntervalFn:()=>1,clearIntervalFn:()=>{}}});
 const pending=c.start('https://example.test','token');assert.equal(await c.start('https://other.test','token'),false);monitor.emit('lock-screen');resolveFirst(ok({user,session_id:sid}));
 assert.equal(await pending,true);assert.equal(c.isLocked(),true);assert.equal(main.visible,false);assert.equal(lockWindows,1);assert.equal(monitor.listenerCount('lock-screen'),1);
});
test('failed binding removes temporary power listeners',async()=>{
 const monitor=new EventEmitter();monitor.getSystemIdleTime=()=>0;
 const c=createLockCoordinator({recoveryGuard:{isArmed:()=>true,bindIdentity:()=>true},fetch:async()=>{throw Error('offline');},powerMonitor:monitor,BrowserWindow:class {},getMainWindow:()=>null,webAppView:{setLocked(){}},installToken:async()=>true,exitSession:async()=>true});
 assert.equal(await c.start('https://example.test','token'),false);assert.equal(c.isActive(),false);assert.equal(monitor.listenerCount('lock-screen'),0);assert.equal(monitor.listenerCount('suspend'),0);
});

test('token handoff cancellation error cannot prevent the main window being hidden',async()=>{
 const monitor=new EventEmitter();monitor.getSystemIdleTime=()=>0;const errors=[];
 class Window extends EventEmitter{constructor(){super();this.webContents=new EventEmitter();this.webContents.mainFrame={url:''};this.webContents.setWindowOpenHandler=()=>{};}loadFile(f){this.webContents.mainFrame.url=pathToFileURL(f).href;}isDestroyed(){return false;}}
 const main={visible:true,isDestroyed:()=>false,hide(){this.visible=false;},show(){this.visible=true;}};
 const ok=data=>({ok:true,status:200,json:async()=>data});const fetch=async url=>url.endsWith('/lock-settings')?ok({idle_minutes:15}):ok({user,session_id:sid});
 const c=createLockCoordinator({recoveryGuard:{isArmed:()=>true,bindIdentity:()=>true},fetch,powerMonitor:monitor,BrowserWindow:Window,getMainWindow:()=>main,webAppView:{setLocked(){}},installToken:async()=>true,cancelInstall:()=>{throw Error('cancel failed');},exitSession:async()=>true,onError:e=>errors.push(e),timerOptions:{setIntervalFn:()=>1,clearIntervalFn:()=>{}}});
 await c.start('https://example.test','token');monitor.emit('lock-screen');assert.equal(c.isLocked(),true);assert.equal(main.visible,false);assert.equal(errors.length,1);
});

test('controller refuses activation without an armed and bound recovery guard',async()=>{
 const monitor=new EventEmitter();monitor.getSystemIdleTime=()=>0;let checks=0;
 const ok=data=>({ok:true,status:200,json:async()=>data});const fetch=async()=>{checks++;return ok({user,session_id:sid});};
 const deps={fetch,powerMonitor:monitor,BrowserWindow:class{},getMainWindow:()=>null,webAppView:{setLocked(){}},installToken:async()=>true,exitSession:async()=>true};
 const missing=createLockCoordinator(deps);assert.equal(await missing.start('https://example.test','token'),false);assert.equal(checks,0);
 const failed=createLockCoordinator({...deps,recoveryGuard:{isArmed:()=>true,bindIdentity:()=>false}});
 assert.equal(await failed.start('https://example.test','token'),false);assert.equal(checks,1);assert.equal(failed.isActive(),false);assert.equal(monitor.listenerCount('lock-screen'),0);
});

test('real recovery marker is bound to server identity before controller activation',async t=>{
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path');const {createLockRecoveryGuard}=require('../lock-recovery-guard');
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rdpm-guard-coordinator-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const recoveryGuard=createLockRecoveryGuard({directory,pid:10,random:()=> 'a'.repeat(48)});assert.equal(recoveryGuard.arm().restoreAllowed,true);
 const monitor=new EventEmitter();monitor.getSystemIdleTime=()=>0;const ok=data=>({ok:true,status:200,json:async()=>data});
 const c=createLockCoordinator({recoveryGuard,fetch:async url=>url.endsWith('/lock-settings')?ok({idle_minutes:15}):ok({user,session_id:sid}),powerMonitor:monitor,BrowserWindow:class{},getMainWindow:()=>null,webAppView:{setLocked(){}},installToken:async()=>true,exitSession:async()=>true,timerOptions:{setIntervalFn:()=>1,clearIntervalFn:()=>{}}});
 assert.equal(await c.start('https://example.test','token'),true);assert.equal(recoveryGuard.isBound(),true);
 const contents=fs.readFileSync(path.join(directory,fs.readdirSync(directory)[0]),'utf8');assert.match(contents,/^v2:/);assert.doesNotMatch(contents,/token|alice|example/);assert.equal(c.stop(),true);
});

test('OS security event before activation is not lost during login',async()=>{
 const monitor=new EventEmitter();monitor.getSystemIdleTime=()=>0;const main={visible:true,isDestroyed:()=>false,hide(){this.visible=false;},show(){this.visible=true;}};
 class Window extends EventEmitter{constructor(){super();this.webContents=new EventEmitter();this.webContents.mainFrame={url:''};this.webContents.setWindowOpenHandler=()=>{};}loadFile(f){this.webContents.mainFrame.url=pathToFileURL(f).href;}isDestroyed(){return false;}}
 const ok=data=>({ok:true,status:200,json:async()=>data});
 const c=createLockCoordinator({recoveryGuard:{isArmed:()=>true,bindIdentity:()=>true},fetch:async url=>url.endsWith('/lock-settings')?ok({idle_minutes:15}):ok({user,session_id:sid}),powerMonitor:monitor,BrowserWindow:Window,getMainWindow:()=>main,webAppView:{setLocked(){}},installToken:async()=>true,exitSession:async()=>true,timerOptions:{setIntervalFn:()=>1,clearIntervalFn:()=>{}}});
 assert.equal(c.noteSecurityEvent('system-lock'),true);assert.equal(await c.start('https://example.test','token'),true);assert.equal(c.isLocked(),true);assert.equal(main.visible,false);
});

test('unconfirmed locked exit keeps the controller locked until explicit force confirmation',async()=>{
 let attempts=0;const a=setup({exit:async({force})=>{attempts++;return force?true:'unconfirmed';}}),c=a.coordinator;
 await c.start('https://example.test','token');a.monitor.emit('lock-screen');
 assert.deepEqual(await c.exit(a.event(),false),{ok:false,code:'unconfirmed'});assert.equal(c.isLocked(),true);assert.equal(a.main.visible,false);
 assert.deepEqual(await c.exit(a.event(),true),{ok:true});assert.equal(attempts,2);assert.equal(a.main.visible,false);
});

test('unlock waits for an in-flight web chooser command before revealing content',async()=>{
 let installed=0;const a=setup({install:async()=>{installed++;return true;}}),c=a.coordinator;
 await c.start('https://example.test','token');a.monitor.emit('lock-screen');a.view.pending=true;
 assert.deepEqual(await c.verify(a.event(),'right'),{ok:false,code:'offline'});assert.equal(installed,0);assert.equal(a.main.visible,false);
 a.view.pending=false;assert.deepEqual(await c.verify(a.event(),'right'),{ok:true});assert.equal(installed,1);assert.equal(a.main.visible,true);c.stop();
});
test('a chooser becoming pending during token installation prevents reveal',async()=>{
 let release;const a=setup({install:()=>new Promise(resolve=>{release=resolve;})}),c=a.coordinator;
 await c.start('https://example.test','token');a.monitor.emit('lock-screen');const result=c.verify(a.event(),'right');await new Promise(setImmediate);
 a.view.pending=true;release(true);assert.deepEqual(await result,{ok:false,code:'offline'});assert.equal(a.main.visible,false);assert.equal(c.isLocked(),true);
});

test('out-of-order policy responses cannot restore an older timeout',async()=>{
 const monitor=new EventEmitter();let idle=0,tick,policyCalls=0,releaseOld;monitor.getSystemIdleTime=()=>idle;
 const ok=data=>({ok:true,status:200,json:async()=>data});
 const fetch=async url=>{
  if(url.endsWith('/lock-settings')) {
   policyCalls++;if(policyCalls===1)return ok({idle_minutes:15});
   if(policyCalls===2)return new Promise(resolve=>{releaseOld=resolve;});
   return ok({idle_minutes:2});
  }
  return ok({user,session_id:sid});
 };
 class Window extends EventEmitter{constructor(){super();this.webContents=new EventEmitter();this.webContents.setWindowOpenHandler=()=>{};}loadFile(){}isDestroyed(){return false;}show(){}focus(){}}
 const main={isDestroyed:()=>false,hide(){},show(){}};
 const c=createLockCoordinator({recoveryGuard:{isArmed:()=>true,bindIdentity:()=>true},fetch,powerMonitor:monitor,BrowserWindow:Window,getMainWindow:()=>main,webAppView:{setLocked(){}},installToken:async()=>true,exitSession:async()=>true,timerOptions:{setIntervalFn:fn=>{tick=fn;return 1;},clearIntervalFn:()=>{}}});
 assert.equal(await c.start('https://example.test','token'),true);
 const old=c.updatePolicy('token');await new Promise(setImmediate);assert.equal(typeof releaseOld,'function');
 assert.equal(await c.updatePolicy('token'),true);releaseOld(ok({idle_minutes:15}));assert.equal(await old,false);
 idle=121;tick();assert.equal(c.isLocked(),true);
});


test('dialog barrier failure cannot prevent hiding or permit unlock until a successful relock',async()=>{
 let fail=true,installed=0;const errors=[];
 const guard={lock(){if(fail)throw Error('dialog barrier failed');},unlock(){},activeCount:()=>0};
 const a=setup({dialogGuard:guard,onError:e=>errors.push(e),install:async()=>{installed++;return true;}}),c=a.coordinator;
 assert.equal(await c.start('https://example.test','token'),true);
 a.monitor.emit('lock-screen');assert.equal(a.main.visible,false);assert.equal(a.view.locked,true);assert.equal(c.isLocked(),true);assert.equal(errors.length,1);
 assert.deepEqual(await c.verify(a.event(),'right'),{ok:false,code:'offline'});assert.equal(installed,0);assert.equal(a.main.visible,false);
 fail=false;a.monitor.emit('suspend');assert.deepEqual(await c.verify(a.event(),'right'),{ok:true});assert.equal(installed,1);assert.equal(a.main.visible,true);assert.equal(c.stop(),true);
});
test('dialog barrier failure on relock still invalidates pending token handoff',async()=>{
 let fail=false,release;const errors=[];
 const guard={lock(){if(fail)throw Error('dialog barrier failed');},unlock(){},activeCount:()=>0};
 const a=setup({dialogGuard:guard,onError:e=>errors.push(e),install:()=>new Promise(resolve=>{release=resolve;})}),c=a.coordinator;
 await c.start('https://example.test','token');a.monitor.emit('lock-screen');
 const pending=c.verify(a.event(),'right');await new Promise(setImmediate);fail=true;a.monitor.emit('suspend');release(true);
 assert.deepEqual(await pending,{ok:false,code:'stale'});assert.equal(a.main.visible,false);assert.equal(c.isLocked(),true);assert.equal(errors.length,1);
 assert.deepEqual(await c.verify(a.event(),'right'),{ok:false,code:'offline'});
});


test('failed cancellation hides the application but prevents token installation and reveal',async()=>{
 for(const failed of ['interactions','delivery']){
  let fail=true,installed=0;const errors=[];
  const cancel=()=>{if(fail)throw Error('cancel failed');};
  const a=setup({onError:e=>errors.push(e),install:async()=>{installed++;return true;},
    cancelInteractions:failed==='interactions'?cancel:()=>{},cancelInstall:failed==='delivery'?cancel:()=>{}}),c=a.coordinator;
  assert.equal(await c.start('https://example.test','token'),true);a.monitor.emit('lock-screen');
  assert.equal(a.main.visible,false);assert.equal(a.view.locked,true);assert.equal(errors.length,1);
  assert.deepEqual(await c.verify(a.event(),'right'),{ok:false,code:'offline'});assert.equal(installed,0);
  fail=false;a.monitor.emit('suspend');assert.deepEqual(await c.verify(a.event(),'right'),{ok:true});assert.equal(installed,1);assert.equal(c.stop(),true);
 }
});


test('logout during identity binding cancels the old start without disturbing a new session',async()=>{
 const monitor=new EventEmitter();monitor.getSystemIdleTime=()=>0;let releaseOld,fetchCount=0,binds=0;
 const ok=data=>({ok:true,status:200,json:async()=>data});
 const fetch=async url=>{
  if(url.endsWith('/api/me') && ++fetchCount===1)return new Promise(resolve=>{releaseOld=resolve;});
  if(url.endsWith('/lock-settings'))return ok({idle_minutes:15});
  if(url.endsWith('/reauth'))return ok({user,session_id:sid,token:'renewed'});
  return ok({user,session_id:sid});
 };
 class Window extends EventEmitter{constructor(){super();this.webContents=new EventEmitter();this.webContents.mainFrame={url:''};this.webContents.setWindowOpenHandler=()=>{};}loadFile(f){this.webContents.mainFrame.url=pathToFileURL(f).href;}isDestroyed(){return false;}close(){}focus(){}}
 const main={visible:true,isDestroyed:()=>false,hide(){this.visible=false;},show(){this.visible=true;}};
 const c=createLockCoordinator({recoveryGuard:{isArmed:()=>true,bindIdentity:()=>{binds++;return true;}},fetch,powerMonitor:monitor,BrowserWindow:Window,getMainWindow:()=>main,webAppView:{setLocked(){}},installToken:async()=>true,exitSession:async()=>true,timerOptions:{setIntervalFn:()=>1,clearIntervalFn:()=>{}}});
 const old=c.start('https://old.example','old');assert.equal(c.stop(),true);
 assert.equal(await c.start('https://new.example','new'),true);assert.equal(binds,1);
 releaseOld(ok({user,session_id:sid}));assert.equal(await old,false);assert.equal(c.isActive(),true);assert.equal(binds,1);
 monitor.emit('lock-screen');assert.equal(c.isLocked(),true);assert.equal(main.visible,false);assert.equal(c.stop(),false);
});
test('logout while lock policy is in flight cancels activation and keeps timer stopped',async()=>{
 const monitor=new EventEmitter();monitor.getSystemIdleTime=()=>0;let release,intervals=0;
 const ok=data=>({ok:true,status:200,json:async()=>data});
 const fetch=async url=>url.endsWith('/lock-settings')?new Promise(resolve=>{release=resolve;}):ok({user,session_id:sid});
 const c=createLockCoordinator({recoveryGuard:{isArmed:()=>true,bindIdentity:()=>true},fetch,powerMonitor:monitor,BrowserWindow:class{},getMainWindow:()=>null,webAppView:{setLocked(){}},installToken:async()=>true,exitSession:async()=>true,timerOptions:{setIntervalFn:()=>{intervals++;return 1;},clearIntervalFn:()=>{}}});
 const pending=c.start('https://example.test','token');await new Promise(setImmediate);assert.equal(typeof release,'function');assert.equal(c.stop(),true);
 release(ok({idle_minutes:15}));assert.equal(await pending,false);assert.equal(c.isActive(),false);assert.equal(intervals,0);assert.equal(monitor.listenerCount('lock-screen'),0);
});


test('initial view protection failure is retried by the locked coordinator',async()=>{
 const scheduled=[],errors=[];const a=setup({schedule:fn=>scheduled.push(fn),onError:error=>errors.push(error)}),c=a.coordinator;
 const original=a.view.setLocked;let attempts=0;
 a.view.setLocked=function(value){if(value && ++attempts===1)throw Error('view failed');return original.call(this,value);};
 assert.equal(await c.start('https://example.test','token'),true);a.monitor.emit('lock-screen');
 assert.equal(c.isLocked(),true);assert.equal(a.main.visible,false);assert.equal(a.windows.length,0);assert.equal(scheduled.length,1);assert.ok(errors.length);
 scheduled.shift()();assert.equal(a.view.locked,true);assert.equal(a.windows.length,1);assert.equal(a.main.visible,false);
 assert.deepEqual(await c.verify(a.event(),'right'),{ok:true});assert.equal(a.main.visible,true);assert.equal(c.stop(),true);
});


test('failed dialog unlock rolls the timer back before any window is shown',async()=>{
 let fail=true;const errors=[];const dialog={lock(){},unlock(){if(fail)throw Error('dialog unlock failed');},activeCount:()=>0};
 const a=setup({dialogGuard:dialog,onError:e=>errors.push(e)});fail=false;await a.coordinator.start('https://example.test','token');a.monitor.emit('lock-screen');fail=true;
 assert.deepEqual(await a.coordinator.verify(a.event(),'right'),{ok:false,code:'offline'});assert.equal(a.main.visible,false);assert.equal(a.view.locked,true);assert.equal(a.coordinator.isLocked(),true);assert.equal(a.coordinator.stop(),false);
 fail=false;assert.deepEqual(await a.coordinator.verify(a.event(),'right'),{ok:true});assert.equal(a.main.visible,true);assert.ok(errors.length);a.coordinator.stop();
});

test('synchronous OS lock during window reveal cancels unlock and restores protection',async()=>{
 const a=setup();await a.coordinator.start('https://example.test','token');a.monitor.emit('lock-screen');
 a.main.show=function(){this.visible=true;a.monitor.emit('lock-screen');};
 assert.deepEqual(await a.coordinator.verify(a.event(),'right'),{ok:false,code:'offline'});assert.equal(a.main.visible,false);assert.equal(a.view.locked,true);assert.equal(a.coordinator.isLocked(),true);assert.equal(a.coordinator.stop(),false);
});


test('security event while restoring the view prevents the parent from being shown',async()=>{
 const a=setup();await a.coordinator.start('https://example.test','token');a.monitor.emit('lock-screen');let shown=0;
 const set=a.view.setLocked;a.view.setLocked=function(value){set.call(this,value);if(!value)a.monitor.emit('lock-screen');};a.main.show=()=>{shown++;};
 assert.deepEqual(await a.coordinator.verify(a.event(),'right'),{ok:false,code:'offline'});assert.equal(shown,0);assert.equal(a.main.visible,false);assert.equal(a.view.locked,true);assert.equal(a.coordinator.isLocked(),true);
});


test('experimental application timer drives coordinator and rejects a failed source while password proof is pending',async()=>{
 const {createApplicationIdleController}=require('../application-idle-controller');let time=0,source,release,installs=0;
 const timerFactory=options=>createApplicationIdleController({...options,now:()=>time,startInput:callbacks=>{source=callbacks;return()=>{};}});
 const a=setup({timerFactory,install:()=>++installs===1?new Promise(resolve=>{release=resolve;}):Promise.resolve(true)});
 assert.equal(await a.coordinator.start('https://example.test','token'),true);time=900000;source.note();
 assert.equal(a.coordinator.isLocked(),true);assert.equal(a.main.visible,false);
 const proof=a.coordinator.verify(a.event(),'right');await new Promise(setImmediate);assert.equal(typeof release,'function');
 source.unavailable(Error('lost helper'));release(true);assert.deepEqual(await proof,{ok:false,code:'stale'});
 assert.equal(a.main.visible,false);assert.equal(a.view.locked,true);assert.equal(a.coordinator.isLocked(),true);
 assert.deepEqual(await a.coordinator.verify(a.event(),'right'),{ok:false,code:'offline'});assert.equal(a.main.visible,false);
});

test('experimental source failure inside reveal commit relocks before parent is shown',async()=>{
 const {createApplicationIdleController}=require('../application-idle-controller');let source,fail=false,shows=0;
 const timerFactory=options=>createApplicationIdleController({...options,startInput:callbacks=>{source=callbacks;return()=>{};}});
 const dialog={lock(){},unlock(){if(fail)source.unavailable(Error('lost helper'));},activeCount:()=>0};
 const a=setup({timerFactory,dialogGuard:dialog});assert.equal(await a.coordinator.start('https://example.test','token'),true);a.monitor.emit('lock-screen');
 a.main.show=()=>{shows++;};fail=true;assert.deepEqual(await a.coordinator.verify(a.event(),'right'),{ok:false,code:'offline'});
 assert.equal(shows,0);assert.equal(a.main.visible,false);assert.equal(a.view.locked,true);assert.equal(a.coordinator.isLocked(),true);
});

test('experimental timer unlocks after proof and rolls back if the view cannot be restored',async()=>{
 const {createApplicationIdleController}=require('../application-idle-controller');let source,time=0;
 const timerFactory=options=>createApplicationIdleController({...options,now:()=>time,startInput:callbacks=>{source=callbacks;return()=>{};}});
 const a=setup({timerFactory});await a.coordinator.start('https://example.test','token');time=900000;source.note();
 const set=a.view.setLocked;let fail=true;a.view.setLocked=function(value){if(!value&&fail)throw Error('view failed');return set.call(this,value);};
 assert.deepEqual(await a.coordinator.verify(a.event(),'right'),{ok:false,code:'offline'});assert.equal(a.main.visible,false);assert.equal(a.coordinator.isLocked(),true);
 fail=false;assert.deepEqual(await a.coordinator.verify(a.event(),'right'),{ok:true});assert.equal(a.main.visible,true);assert.equal(a.coordinator.isLocked(),false);
 time=1799999;source.note();assert.equal(a.coordinator.isLocked(),false);time=2699999;source.note();assert.equal(a.coordinator.isLocked(),true);assert.equal(a.main.visible,false);
});

test('activation waits for source readiness and refuses failure or cancellation',async()=>{
 const {createApplicationIdleController}=require('../application-idle-controller');
 let resolve,callbacks,stops=0;
 const timerFactory=options=>createApplicationIdleController({...options,startInput:source=>{
  callbacks=source;const stop=()=>{stops++;};stop.ready=new Promise(r=>{resolve=r;});return stop;
 }});
 const a=setup({timerFactory});let settled=false;const start=a.coordinator.start('https://example.test','token').then(v=>{settled=true;return v;});
 await new Promise(setImmediate);assert.equal(settled,false);resolve(true);assert.equal(await start,true);assert.equal(a.coordinator.stop(),true);
 const b=setup({timerFactory});const failed=b.coordinator.start('https://example.test','token');await new Promise(setImmediate);
 callbacks.unavailable(Error('lost'));resolve(false);assert.equal(await failed,false);assert.equal(b.coordinator.isLocked(),true);assert.equal(b.main.visible,false);
 const c=setup({timerFactory});const cancelled=c.coordinator.start('https://example.test','token');await new Promise(setImmediate);
 assert.equal(c.coordinator.stop(),true);resolve(true);assert.equal(await cancelled,false);assert.equal(c.coordinator.isActive(),false);assert.equal(stops,2);
});
