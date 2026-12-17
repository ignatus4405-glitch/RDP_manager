'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {pathToFileURL}=require('node:url');
const {createLockWindow,lockPage}=require('../lock-window');
function setup({verify=async()=> 'ok',exit=async()=>true,failReveal=false,commitReveal=()=>true,rollbackReveal=()=>{}}={}) {
  const windows=[], calls=[], scheduled=[];
  class Window extends EventEmitter {
    constructor(options){super();this.options=options;this.destroyed=false;this.webContents=new EventEmitter();this.webContents.mainFrame={url:''};this.webContents.setWindowOpenHandler=fn=>{this.openHandler=fn;};windows.push(this);}
    loadFile(file){this.webContents.mainFrame.url=pathToFileURL(file).href;return Promise.resolve();}
    isDestroyed(){return this.destroyed;} destroy(){this.destroyed=true;this.emit('closed');} show(){calls.push('lock-show');} focus(){calls.push('lock-focus');}
    close(){const event={prevented:false,preventDefault(){this.prevented=true;}};this.emit('close',event);if(!event.prevented){this.destroyed=true;this.emit('closed');}return !event.prevented;}
  }
  const main={visible:true,isDestroyed:()=>false,hide(){this.visible=false;calls.push('main-hide');},show(){this.visible=true;calls.push('main-show');}};
  const web={setLocked(value){calls.push('web-'+value);if(!value&&failReveal)throw Error('view failure');}};
  const errors=[],manager=createLockWindow({BrowserWindow:Window,getMainWindow:()=>main,webAppView:web,verifyPassword:verify,exitSession:exit,commitReveal,rollbackReveal,onFailure:e=>errors.push(e),schedule:fn=>scheduled.push(fn)});
  return {manager,windows,calls,main,errors,scheduled,event:()=>({sender:windows[0].webContents,senderFrame:windows[0].webContents.mainFrame})};
}
test('lock hides parent and web view, blocks close and protects its document',async()=>{
  const a=setup();a.manager.show();const w=a.windows[0];
  assert.deepEqual(a.calls.slice(0,2),['main-hide','web-true']);assert.equal(a.main.visible,false);assert.equal(a.manager.isLocked(),true);
  assert.equal(w.options.webPreferences.sandbox,true);assert.equal(w.options.webPreferences.contextIsolation,true);assert.equal(w.options.webPreferences.nodeIntegration,false);
  assert.equal(w.openHandler().action,'deny');const event={prevented:false,preventDefault(){this.prevented=true;}};w.webContents.emit('will-navigate',event,'https://example.test');assert.equal(event.prevented,true);
  assert.equal(w.close(),false);assert.equal(w.destroyed,false);w.emit('ready-to-show');assert.equal(a.calls.at(-1),'lock-show');
  const result=await a.manager.verify(a.event(),'password');assert.deepEqual(result,{ok:true});assert.equal(a.main.visible,true);assert.equal(a.manager.isLocked(),false);assert.equal(w.destroyed,true);
});
test('foreign frames cannot verify or exit; wrong password and rejected requests leave it locked',async()=>{
  const a=setup({verify:async()=> 'invalid'});a.manager.show();
  await assert.rejects(a.manager.verify({sender:{},senderFrame:{}},'password'),/Недопустимый отправитель IPC/);
  await assert.rejects(a.manager.exit({sender:a.windows[0].webContents,senderFrame:{url:pathToFileURL(lockPage).href}}),/Недопустимый отправитель IPC/);
  assert.deepEqual(await a.manager.verify(a.event(),''),{ok:false,code:'invalid'});
  assert.deepEqual(await a.manager.verify(a.event(),'wrong'),{ok:false,code:'invalid'});assert.equal(a.main.visible,false);assert.equal(a.manager.isLocked(),true);
});
test('pending verification excludes concurrent requests; failure to restore remains locked',async()=>{
  let resolve;const a=setup({verify:()=>new Promise(r=>{resolve=r;}),failReveal:true});a.manager.show();
  const pending=a.manager.verify(a.event(),'password');assert.deepEqual(await a.manager.verify(a.event(),'second'),{ok:false,code:'busy'});assert.deepEqual(await a.manager.exit(a.event()),{ok:false,code:'busy'});
  resolve('ok');assert.deepEqual(await pending,{ok:false,code:'offline'});assert.equal(a.main.visible,false);assert.equal(a.manager.isLocked(),true);assert.ok(a.errors.length);
});
test('explicit exit requires successful cleanup and never reveals the main window',async()=>{
  const rejected=setup({exit:async()=>false});rejected.manager.show();assert.deepEqual(await rejected.manager.exit(rejected.event()),{ok:false,code:'offline'});assert.equal(rejected.manager.isLocked(),true);assert.equal(rejected.main.visible,false);
  const accepted=setup();accepted.manager.show();assert.deepEqual(await accepted.manager.exit(accepted.event()),{ok:true});assert.equal(accepted.main.visible,false);assert.equal(accepted.windows[0].destroyed,true);
});

test('failed lock-window creation leaves the main window hidden and can be retried',()=>{
  const a=setup(); let tries=0;
  class SometimesWindow extends EventEmitter {
    constructor(){super();if(++tries===1)throw Error('creation failure');this.webContents=new EventEmitter();this.webContents.mainFrame={url:''};this.webContents.setWindowOpenHandler=()=>{};}
    loadFile(file){this.webContents.mainFrame.url=pathToFileURL(file).href;} isDestroyed(){return false;} focus(){}
  }
  const manager=createLockWindow({BrowserWindow:SometimesWindow,getMainWindow:()=>a.main,webAppView:{setLocked(){}},verifyPassword:async()=> 'ok',exitSession:async()=>true});
  assert.throws(()=>manager.show(),/creation failure/);assert.equal(manager.isLocked(),true);assert.equal(a.main.visible,false);
  assert.doesNotThrow(()=>manager.show());assert.equal(tries,2);assert.equal(a.main.visible,false);
});

test('failure to secure the child view prevents the lock window and remains hidden until retried',()=>{
  const a=setup();let attempts=0;
  const manager=createLockWindow({BrowserWindow:a.windows.constructor,getMainWindow:()=>a.main,
    webAppView:{setLocked(){attempts++;throw Error('view failure');}},verifyPassword:async()=> 'ok',exitSession:async()=>true});
  assert.throws(()=>manager.show(),/view failure/);assert.equal(manager.isLocked(),true);assert.equal(a.main.visible,false);
  assert.throws(()=>manager.show(),/view failure/);assert.equal(attempts,2);assert.equal(a.main.visible,false);
});

test('crashed renderer is recreated, old verification cannot unlock and retries are bounded',async()=>{
  let finish;const a=setup({verify:()=>new Promise(resolve=>{finish=resolve;})});a.manager.show();
  const old=a.windows[0], pending=a.manager.verify(a.event(),'password');
  old.webContents.emit('render-process-gone');assert.equal(old.destroyed,true);assert.equal(a.main.visible,false);
  assert.equal(a.scheduled.length,1);a.scheduled.shift()();assert.equal(a.windows.length,2);
  finish('ok');assert.deepEqual(await pending,{ok:false,code:'stale'});assert.equal(a.main.visible,false);
  for(let n=0;n<3;n++){a.windows.at(-1).webContents.emit('render-process-gone');if(a.scheduled.length)a.scheduled.shift()();}
  assert.equal(a.windows.length,4);assert.equal(a.scheduled.length,0);assert.equal(a.manager.isLocked(),true);assert.equal(a.main.visible,false);
  a.manager.show();assert.equal(a.windows.length,5);assert.equal(a.main.visible,false);
});
test('failed parent hide and replaced main window cannot be bypassed on retry',async()=>{
  const a=setup();let calls=0;const initial=a.main.hide;
  a.main.hide=function(){if(++calls===1)throw Error('hide failed');initial.call(this);};
  assert.throws(()=>a.manager.show(),/hide failed/);assert.equal(a.manager.isLocked(),true);assert.equal(a.windows.length,0);
  a.manager.show();assert.equal(a.main.visible,false);assert.equal(a.windows.length,1);
  // A new main window must not be shown as a consequence of the old lock.
  let current=a.main;const b=setup();
  const manager=createLockWindow({BrowserWindow:class extends EventEmitter{constructor(){super();this.webContents=new EventEmitter();this.webContents.mainFrame={url:''};this.webContents.setWindowOpenHandler=()=>{};} loadFile(f){this.webContents.mainFrame.url=pathToFileURL(f).href;} isDestroyed(){return false;}},getMainWindow:()=>current,webAppView:{setLocked(){}},verifyPassword:async()=> 'ok',exitSession:async()=>true});
  manager.show();current=b.main;assert.throws(()=>manager.show(),/изменилось/);assert.equal(a.main.visible,false);
});

test('reveal waits for trusted token installation and rejects failure or stale window',async()=>{
  let finish;const a=setup();
  const events=[];class Window extends EventEmitter{
    constructor(){super();this.dead=false;this.webContents=new EventEmitter();this.webContents.mainFrame={url:''};this.webContents.setWindowOpenHandler=()=>{};}
    loadFile(file){this.webContents.mainFrame.url=pathToFileURL(file).href;} isDestroyed(){return this.dead;} destroy(){this.dead=true;this.emit('closed');} close(){this.destroy();}
  }
  const manager=createLockWindow({BrowserWindow:Window,getMainWindow:()=>a.main,webAppView:{setLocked(){}},verifyPassword:async()=> 'ok',exitSession:async()=>true,beforeReveal:()=>new Promise(resolve=>{finish=resolve;}),schedule:fn=>events.push(fn)});
  manager.show();let w=manager.window(), event={sender:w.webContents,senderFrame:w.webContents.mainFrame};
  let pending=manager.verify(event,'password');await new Promise(setImmediate);assert.equal(a.main.visible,false);finish(false);
  assert.deepEqual(await pending,{ok:false,code:'offline'});assert.equal(a.main.visible,false);
  pending=manager.verify(event,'password');await new Promise(setImmediate);w.destroy();events.shift()();finish(true);
  assert.deepEqual(await pending,{ok:false,code:'stale'});assert.equal(a.main.visible,false);assert.equal(manager.isLocked(),true);
});

test('load rejection destroys broken lock document and schedules bounded recovery',async()=>{
  const a=setup(),queue=[],created=[];class Window extends EventEmitter{
    constructor(){super();this.dead=false;this.webContents=new EventEmitter();this.webContents.mainFrame={url:''};this.webContents.setWindowOpenHandler=()=>{};created.push(this);}
    loadFile(){return Promise.reject(Error('load failed'));} isDestroyed(){return this.dead;} destroy(){this.dead=true;this.emit('closed');}
  }
  const manager=createLockWindow({BrowserWindow:Window,getMainWindow:()=>a.main,webAppView:{setLocked(){}},verifyPassword:async()=> 'ok',exitSession:async()=>true,schedule:fn=>queue.push(fn)});
  manager.show();await new Promise(setImmediate);assert.equal(created[0].dead,true);assert.equal(queue.length,1);
  for(let i=0;i<3;i++){queue.shift()();await new Promise(setImmediate);}
  assert.equal(created.length,4);assert.equal(queue.length,0);assert.equal(manager.isLocked(),true);assert.equal(a.main.visible,false);
});

test('security event invalidates in-flight password verification without revealing content',async()=>{
 let resolve;const a=setup({verify:()=>new Promise(r=>{resolve=r;})});a.manager.show();
 const pending=a.manager.verify(a.event(),'password');assert.equal(a.manager.invalidate(),true);resolve('ok');
 assert.deepEqual(await pending,{ok:false,code:'stale'});assert.equal(a.main.visible,false);assert.equal(a.manager.isLocked(),true);
});

test('initial failures schedule bounded recovery without a second security event',()=>{
 for(const failure of ['hide','view','creation']){
  const a=setup(),queue=[];let attempts=0,created=0,viewLocked=false;
  const hide=a.main.hide;
  if(failure==='hide') a.main.hide=function(){if(++attempts===1)throw Error('hide failed');hide.call(this);};
  const view={setLocked(value){if(failure==='view' && ++attempts===1)throw Error('view failed');viewLocked=value;}};
  class Window extends EventEmitter{
   constructor(){super();if(failure==='creation' && ++attempts===1)throw Error('creation failed');created++;this.webContents=new EventEmitter();this.webContents.mainFrame={url:''};this.webContents.setWindowOpenHandler=()=>{};}
   loadFile(file){this.webContents.mainFrame.url=pathToFileURL(file).href;}isDestroyed(){return false;}focus(){}
  }
  const manager=createLockWindow({BrowserWindow:Window,getMainWindow:()=>a.main,webAppView:view,verifyPassword:async()=> 'ok',exitSession:async()=>true,schedule:fn=>queue.push(fn)});
  assert.throws(()=>manager.show(),/failed/,failure);assert.equal(manager.isLocked(),true);assert.equal(queue.length,1);
  if(failure!=='hide')assert.equal(a.main.visible,false);
  queue.shift()();assert.equal(a.main.visible,false);assert.equal(viewLocked,true);assert.equal(created,1);assert.equal(queue.length,0);
 }
});

test('repeated initial protection failures exhaust recovery without showing a lock window',()=>{
 const a=setup(),queue=[];let attempts=0;
 const manager=createLockWindow({BrowserWindow:class {},getMainWindow:()=>a.main,webAppView:{setLocked(){attempts++;throw Error('view failed');}},verifyPassword:async()=> 'ok',exitSession:async()=>true,schedule:fn=>queue.push(fn)});
 assert.throws(()=>manager.show(),/view failed/);for(let i=0;i<3;i++){assert.equal(queue.length,1);queue.shift()();}
 assert.equal(attempts,4);assert.equal(queue.length,0);assert.equal(manager.isLocked(),true);assert.equal(a.main.visible,false);
});


test('synchronous commit must succeed before the window or view is shown',async()=>{
 for(const commit of [()=>false,()=>{throw Error('source unavailable');}]){
  let rollbacks=0;const a=setup({commitReveal:commit,rollbackReveal:()=>{rollbacks++;}});a.manager.show();
  assert.deepEqual(await a.manager.verify(a.event(),'password'),{ok:false,code:'offline'});
  assert.equal(a.main.visible,false);assert.equal(a.manager.isLocked(),true);assert.equal(a.calls.includes('main-show'),false);assert.equal(rollbacks,1);
 }
});
test('a security event reentering the reveal transition rolls it back',async()=>{
 let a,rollbacks=0;a=setup({commitReveal:()=>{a.manager.invalidate();return true;},rollbackReveal:()=>{rollbacks++;}});a.manager.show();
 assert.deepEqual(await a.manager.verify(a.event(),'password'),{ok:false,code:'offline'});assert.equal(a.main.visible,false);assert.equal(a.calls.includes('main-show'),false);assert.equal(a.manager.isLocked(),true);assert.equal(rollbacks,1);
});

test('failed hide during reveal rollback is retried even with a live lock window',async()=>{
 const a=setup();a.manager.show();
 let hides=0;
 a.main.hide=function(){if(++hides===1)throw Error('hide failed');this.visible=false;};
 a.main.show=function(){this.visible=true;throw Error('show failed after visibility changed');};
 assert.deepEqual(await a.manager.verify(a.event(),'password'),{ok:false,code:'offline'});
 assert.equal(a.manager.isLocked(),true);assert.equal(a.main.visible,true);
 assert.equal(a.scheduled.length,1);a.scheduled.shift()();
 assert.equal(a.main.visible,false);assert.equal(a.manager.isLocked(),true);
});

test('security event does not cancel the retry of a failed rollback barrier',async()=>{
 const a=setup();a.manager.show();let hides=0;
 a.main.hide=function(){if(++hides===1)throw Error('hide failed');this.visible=false;};
 a.main.show=function(){this.visible=true;throw Error('show failed');};
 await a.manager.verify(a.event(),'password');
 assert.equal(a.scheduled.length,1);a.manager.invalidate();assert.equal(a.scheduled.length,2);
 a.scheduled.shift()();assert.equal(a.main.visible,true);a.scheduled.shift()();
 assert.equal(a.main.visible,false);assert.equal(a.manager.isLocked(),true);
});
