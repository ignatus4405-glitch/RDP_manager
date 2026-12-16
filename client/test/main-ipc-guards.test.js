'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),{EventEmitter}=require('node:events'),{pathToFileURL}=require('node:url');

async function harness(manager=false, credentialGet=()=>null, options={}) {
  const handlers=new Map(), events=new Map(), windows=[], recoveryCalls=[], webChooserOptions=[];
  class Window extends EventEmitter {
    constructor(options){super();this.options=options;this.webContents=new EventEmitter();this.webContents.mainFrame={url:''};this.webContents.setWindowOpenHandler=()=>{};this.webContents.send=()=>{};windows.push(this);}
    loadFile(file){recoveryCalls.push('window-load');this.webContents.mainFrame.url=pathToFileURL(file).href;}
    isDestroyed(){return false;}
  }
  const app=new EventEmitter();Object.assign(app,{getPath:()=>'/tmp',getVersion:()=> '1.0.0',isPackaged:!!options.packaged,requestSingleInstanceLock:()=>true,whenReady:()=>Promise.resolve(),quit:()=>{}});
  const powerMonitor=new EventEmitter();powerMonitor.getSystemIdleTime=()=>0;
  const electron={app,powerMonitor,BrowserWindow:Window,ipcMain:{handle:(name,fn)=>handlers.set(name,fn),on:(name,fn)=>events.set(name,fn)},shell:{},dialog:{},clipboard:{readText:()=> 'clipboard-test'},safeStorage:{},nativeImage:{},Notification:{},Menu:{}};
  const generic=()=>({});
  const stubs={
    './lock-recovery-service':{createLockRecoveryService:()=>{recoveryCalls.push('create');return {recoveryGuard:{isArmed:()=>true,bindIdentity:()=>true},arm:()=>{recoveryCalls.push('arm');return {armed:true,restoreAllowed:true};},close:()=>{recoveryCalls.push('close');return true;}};}},
    './lock-coordinator':{createLockCoordinator:()=>{recoveryCalls.push('coordinator');return {isLocked:()=>false,isActive:()=>false,noteSecurityEvent:()=>true,securityRevision:()=>0};}},
    './web-app-view':{createWebAppView:(_get,_electron,_dialogs,config)=>{webChooserOptions.push(config);return {};}}, './web-file-chooser-prototype':{createWebFileChooserPrototype:()=>{}}, './local-credentials':{createLocalCredentials:generic}, './remembered-session-store':{createRememberedSessionStore:()=>({get:credentialGet,put:()=>true,remove:()=>true,removeIfSession:()=>true})},
    './rdp-file-writer':{createRdpFileWriter:()=>options.fileWriter || {}}, './clipboard-file-source':{createClipboardFileSource:generic},
    './selected-file-source':{createSelectedFileSource:()=>({choose:async()=>[{id:'test-cap',name:'fixture',size:3}],read:async(id,offset,size)=>{if(id!=='test-cap')throw Error('invalid capability');return Buffer.from('abc').subarray(offset,offset+size);},reset:()=>{}})},
    './rdp-clipboard-receiver':{createClipboardReceiver:generic}, './clipboard-rich':{createRichClipboard:generic},
    './windows-virtual-clipboard':{createWindowsVirtualClipboard:generic}, './windows-layout-hook':{createWindowsLayoutHook:generic},
    './ssh-session':{createSshSession:()=>options.sshSession || {}}, './update-controller':{createUpdateController:()=>({check:()=>{},getState:()=>({phase:'idle'})})},
    'electron-updater':{}, electron,
  };
  const filename=path.join(__dirname,'../main.js');
  const load=name=>Object.hasOwn(stubs,name)?stubs[name]:name.startsWith('./')?require(path.join(path.dirname(filename),name)):require(name);
  const fakeProcess={argv:manager?['electron','main','--server-manager']:['electron','main'],platform:options.platform || 'linux',env:options.idleTest?{RDP_MANAGER_TEST_IDLE_LOCK:'1'}:options.recoveryTest?{RDP_MANAGER_TEST_LOCK_RECOVERY:'1'}:{},resourcesPath:'/tmp'};
  const context=vm.createContext({require:load,__dirname:path.dirname(filename),process:fakeProcess,console,Buffer,URL,AbortSignal,setInterval:()=>0,clearInterval:()=>{},setImmediate});
  vm.runInContext(fs.readFileSync(filename,'utf8'),context);
  await new Promise(resolve=>setImmediate(resolve));
  return {handlers,events,window:windows[0],app,recoveryCalls,webChooserOptions,setLocked:() => vm.runInContext('lockCoordinator = { isLocked: () => true }',context), setCoordinator:mock => { context.lockMock=mock; vm.runInContext('lockCoordinator = lockMock',context); }};
}

test('all registered invoke handlers reject foreign sender and subframe before their side effects',async()=>{
  for(const manager of [false,true]) {
    const {handlers,events,window}=await harness(manager);
    const foreign={sender:{},senderFrame:{url:'https://example.invalid/'}};
    const subframe={sender:window.webContents,senderFrame:{url:window.webContents.mainFrame.url}};
    for(const [name,handler] of handlers) {
      for(const event of [foreign,subframe]) {
        await assert.rejects(async()=>handler(event),/Недопустимый отправитель IPC/,`${name} allowed untrusted ${manager?'manager':'client'} event`);
      }
    }
    assert.doesNotThrow(()=>events.get('rdp-layout-focus')(foreign,true,1));
    const valid={sender:window.webContents,senderFrame:window.webContents.mainFrame};
    assert.equal(await handlers.get('app-version')(valid),'1.0.0');
    assert.equal((await handlers.get('update-state')(valid)).phase,'idle');
    if(!manager) {
      assert.equal(await handlers.get('clipboard-read')(valid),'clipboard-test');
      assert.equal(await handlers.get('remembered-session-get')(valid, {}),null);
    } else {
      await assert.rejects(async()=>handlers.get('clipboard-read')(valid),/Недопустимый отправитель IPC/);
      await assert.rejects(async()=>handlers.get('remembered-session-get')(valid, {}),/Недопустимый отправитель IPC/);
      await assert.rejects(async()=>handlers.get('remembered-session-put')(valid, {}, {}),/Недопустимый отправитель IPC/);
      await assert.rejects(async()=>handlers.get('remembered-session-remove')(valid, {}),/Недопустимый отправитель IPC/);
    }
    window.webContents.mainFrame.url='https://example.invalid/';
    await assert.rejects(async()=>handlers.get('app-version')(valid),/Недопустимый отправитель IPC/);
  }
});

test('locked main frame cannot launch applications or access protected credential stores',async()=>{
 const {handlers,window,setLocked}=await harness(false);const event={sender:window.webContents,senderFrame:window.webContents.mainFrame};setLocked();
 for(const name of ['launch-connection','web-app-open','rdp-selected-files-choose','ssh-open','ssh-write','ssh-list','ssh-properties-open','ssh-properties-save','ssh-operate','ssh-editor-open','ssh-editor-save','ssh-create-file','ssh-create-link','ssh-create-directory','ssh-paste-files','ssh-local-list','ssh-transfer-between','ssh-transfer','local-credentials-get','local-credentials-put','local-credentials-remove','remembered-session-get','remembered-session-put','remembered-session-remove','open-external']) {
   await assert.rejects(async()=>handlers.get(name)(event,{}),/Приложение заблокировано/,`${name} allowed a locked caller`);
 }
 // Data-transfer channels are not blanket-blocked, to avoid breaking active RDP transfers.
 assert.equal(await handlers.get('clipboard-read')(event),'clipboard-test');
});

test('locked IPC permits only previously granted selected-file reads, not new selections',async()=>{
 const {handlers,window,setLocked}=await harness(false);
 const event={sender:window.webContents,senderFrame:window.webContents.mainFrame};
 const [file]=await handlers.get('rdp-selected-files-choose')(event);assert.equal(file.id,'test-cap');
 setLocked();
 await assert.rejects(async()=>handlers.get('rdp-selected-files-choose')(event),/заблокировано/);
 assert.equal((await handlers.get('rdp-selected-files-read')(event,file.id,1,2)).toString(),'bc');
 await assert.rejects(async()=>handlers.get('rdp-selected-files-read')(event,'invalid',0,1),/invalid capability/);
});

test('a delayed credential response cannot cross a lock and unlock transition',async()=>{
 let resolve;const a=await harness(false,()=>new Promise(r=>{resolve=r;}));let revision=1;
 a.setCoordinator({isLocked:()=>false,securityRevision:()=>revision});
 const event={sender:a.window.webContents,senderFrame:a.window.webContents.mainFrame};
 const pending=a.handlers.get('remembered-session-get')(event,{});revision++;resolve({refreshToken:'secret'});
 await assert.rejects(pending,/Состояние блокировки изменилось/);
});

test('recovery test mode arms before client load and is impossible in packaged builds',async()=>{
 const testApp=await harness(false,()=>null,{recoveryTest:true});assert.deepEqual(testApp.recoveryCalls.slice(0,3),['create','arm','window-load']);
 const event={sender:testApp.window.webContents,senderFrame:testApp.window.webContents.mainFrame};
 assert.equal((await testApp.handlers.get('lock-recovery-status')(event)).enabled,true);testApp.app.emit('before-quit');assert.equal(testApp.recoveryCalls.at(-1),'close');
 const packaged=await harness(false,()=>null,{recoveryTest:true,packaged:true});assert.deepEqual(packaged.recoveryCalls,['window-load']);
 const packagedEvent={sender:packaged.window.webContents,senderFrame:packaged.window.webContents.mainFrame};assert.equal((await packaged.handlers.get('lock-recovery-status')(packagedEvent)).enabled,false);
});

test('idle-lock test mode creates coordinator before window but is disabled in packaged builds',async()=>{
 const app=await harness(false,()=>null,{idleTest:true});assert.deepEqual(app.recoveryCalls.slice(0,4),['create','arm','coordinator','window-load']);
 const event={sender:app.window.webContents,senderFrame:app.window.webContents.mainFrame};assert.equal((await app.handlers.get('lock-recovery-status')(event)).lockEnabled,true);
 const packaged=await harness(false,()=>null,{idleTest:true,packaged:true});assert.deepEqual(packaged.recoveryCalls,['window-load']);
});

test('experimental web chooser can only activate in unpackaged Windows test mode',async()=>{
 for(const [options,enabled] of [[{platform:'win32',idleTest:true},true],[{platform:'win32',idleTest:true,packaged:true},false],[{platform:'win32'},false],[{platform:'linux',idleTest:true},false]]) {
  const a=await harness(false,()=>null,options);assert.equal(typeof a.webChooserOptions[0].createChooser==='function',enabled);
 }
});


test('locked SFTP blocks new actions without aborting a transfer already started',async()=>{
 let finish,started=0;const sshSession={transferBetween:()=>{started++;return new Promise(resolve=>{finish=resolve;});}};
 const a=await harness(false,()=>null,{sshSession});const event={sender:a.window.webContents,senderFrame:a.window.webContents.mainFrame};
 const pending=a.handlers.get('ssh-transfer-between')(event,'session','local','remote','file','upload');
 assert.equal(started,1);a.setLocked();
 await assert.rejects(async()=>a.handlers.get('ssh-transfer-between')(event,'session','local','remote','other','upload'),/заблокировано/);
 finish({ok:true});assert.deepEqual(await pending,{ok:true});assert.equal(started,1);
});

test('late SFTP reads do not cross a lock and unlock transition',async()=>{
 let resolve;const sshSession={editorOpen:()=>new Promise(r=>{resolve=r;})};
 const a=await harness(false,()=>null,{sshSession});let revision=1;a.setCoordinator({isLocked:()=>false,securityRevision:()=>revision});
 const event={sender:a.window.webContents,senderFrame:a.window.webContents.mainFrame};
 const pending=a.handlers.get('ssh-editor-open')(event,'session','remote','/','secret');
 revision++;resolve({content:'sensitive'});await assert.rejects(pending,/Состояние блокировки изменилось/);
});

test('real SFTP transfer continues through simulated IPC lock while new actions are denied',{timeout:30000},async t=>{
 const crypto=require('node:crypto'),os=require('node:os'),{Server}=require('ssh2'),{createSshSession}=require('../ssh-session');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'sftp-lock-test-'));const data=crypto.randomBytes(262151);
 fs.writeFileSync(path.join(root,'first.bin'),data);fs.writeFileSync(path.join(root,'second.bin'),data);fs.writeFileSync(path.join(root,'pending.bin'),data);
 const {privateKey}=crypto.generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs1',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}});
 const files=new Map(),handles=new Map();let serial=0,releaseWrite,notifyWrite,releaseStat,notifyStat;
 const firstWrite=new Promise(resolve=>{notifyWrite=resolve;}),pendingStat=new Promise(resolve=>{notifyStat=resolve;});
 const server=new Server({hostKeys:[privateKey]},client=>{
  client.on('error',()=>{});client.on('authentication',ctx=>ctx.method==='password'?ctx.accept():ctx.reject());
  client.on('ready',()=>client.on('session',accept=>accept().on('sftp',accept=>{
   const s=accept();s.on('error',()=>{});
   s.on('LSTAT',(id,name)=>{if(name==='/pending.bin'){releaseStat=()=>s.status(id,2);notifyStat();return;}const data=files.get(name);if(!data)return s.status(id,2);s.attrs(id,{mode:0o100644,size:data.length,uid:0,gid:0,atime:1,mtime:1});});
   s.on('OPEN',(id,name,flags)=>{if(flags & 2)files.set(name,Buffer.alloc(0));const handle=String(++serial);handles.set(handle,name);s.handle(id,Buffer.from(handle));});
   s.on('WRITE',(id,handle,offset,chunk)=>{const name=handles.get(handle.toString()),bytes=Buffer.from(chunk);
    const commit=()=>{const old=files.get(name),next=Buffer.alloc(Math.max(old.length,offset+bytes.length));old.copy(next);bytes.copy(next,offset);files.set(name,next);s.status(id,0);};
    // Hold the actual remote write, not just its response, until locked.
    if(!releaseWrite){releaseWrite=commit;notifyWrite();}else commit();
   });
   s.on('CLOSE',(id,handle)=>{handles.delete(handle.toString());s.status(id,0);});
  })));
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 let ready,rejectReady;const readyPromise=new Promise((resolve,reject)=>{ready=resolve;rejectReady=reject;});
 const ssh=createSshSession({verifyHost:async()=>true,emit:event=>{if(event.type==='ready')ready();if(event.type==='error')rejectReady(Error(event.message));}});
 t.after(()=>{ssh.close();server.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
 const a=await harness(false,()=>null,{sshSession:ssh});let locked=false,revision=0;
 a.setCoordinator({isLocked:()=>locked,securityRevision:()=>revision});
 const event={sender:a.window.webContents,senderFrame:a.window.webContents.mainFrame};
 const {id}=a.handlers.get('ssh-open')(event,{host:'127.0.0.1',port:server.address().port,username:'fixture',password:'fixture',mode:'sftp'});await readyPromise;
 const transfer=a.handlers.get('ssh-transfer-between')(event,id,root,'/','first.bin','upload');
 await firstWrite;locked=true;revision++;
 await assert.rejects(async()=>a.handlers.get('ssh-transfer-between')(event,id,root,'/','second.bin','upload'),/заблокировано/);
 assert.equal(locked,true);releaseWrite();assert.equal((await transfer).ok,true);assert.deepEqual(files.get('/first.bin'),data);assert.equal(files.has('/second.bin'),false);
 locked=false;revision++;assert.equal((await a.handlers.get('ssh-transfer-between')(event,id,root,'/','second.bin','upload')).ok,true);
 assert.deepEqual(files.get('/second.bin'),data);
 // Delay destination checking until a lock and unlock have occurred. The
 // request began unlocked but no transfer may start under the old revision.
 const preflight=a.handlers.get('ssh-transfer-between')(event,id,root,'/','pending.bin','upload');
 await pendingStat;locked=true;revision++;locked=false;revision++;releaseStat();
 await assert.rejects(preflight,/блокировки изменилось/);assert.equal(files.has('/pending.bin'),false);
});

test('SFTP save IPC supplies a main-process authorization invalidated by lock or coordinator replacement',async()=>{
 const leases=[];const sshSession={editorSave:(_id,_token,_text,current)=>{leases.push(current);},propertiesSave:(_id,_token,_changes,current)=>{leases.push(current);},operate:(_id,_side,_dir,_name,_action,_value,current)=>{leases.push(current);},transfer:(_id,_remote,_dir,current)=>{leases.push(current);},transferBetween:(_id,_local,_remote,_name,_dir,current)=>{leases.push(current);},pasteFiles:(_id,_dir,current)=>{leases.push(current);}};
 const a=await harness(false,()=>null,{sshSession});let locked=false,revision=1;const coordinator={isLocked:()=>locked,securityRevision:()=>revision};a.setCoordinator(coordinator);
 const event={sender:a.window.webContents,senderFrame:a.window.webContents.mainFrame};
 a.handlers.get('ssh-editor-save')(event,'id','token','text');a.handlers.get('ssh-properties-save')(event,'id','token',{});a.handlers.get('ssh-operate')(event,'id','remote','/','file','delete');
 a.handlers.get('ssh-transfer')(event,'id','/','upload');a.handlers.get('ssh-transfer-between')(event,'id','local','/','name','upload');a.handlers.get('ssh-paste-files')(event,'id','/');
 assert.deepEqual(leases.map(fn=>fn()),[true,true,true,true,true,true]);locked=true;assert.deepEqual(leases.map(fn=>fn()),[false,false,false,false,false,false]);
 locked=false;revision++;assert.deepEqual(leases.map(fn=>fn()),[false,false,false,false,false,false]);
 a.handlers.get('ssh-editor-save')(event,'id','token','text');assert.equal(leases[6](),true);a.setCoordinator({isLocked:()=>false,securityRevision:()=>revision});assert.equal(leases[6](),false);
});


test('RDP save begins only while interactive and captures a lock revision',async()=>{
 let permission;const a=await harness(false,()=>null,{fileWriter:{begin:(_name,allowed)=>{permission=allowed;return 'handle';}}});let locked=false,revision=1;
 a.setCoordinator({isLocked:()=>locked,securityRevision:()=>revision});const event={sender:a.window.webContents,senderFrame:a.window.webContents.mainFrame};
 assert.equal(a.handlers.get('rdp-file-begin')(event,'name'),'handle');assert.equal(permission(),true);locked=true;assert.equal(permission(),false);
 await assert.rejects(async()=>a.handlers.get('rdp-file-begin')(event,'name'),/заблокировано/);locked=false;revision++;assert.equal(permission(),false);
});
