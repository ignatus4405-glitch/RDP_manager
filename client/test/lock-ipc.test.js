'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events'),{pathToFileURL}=require('node:url');
const {registerLockIpc}=require('../lock-ipc');
const {createLockCoordinator}=require('../lock-coordinator');
const {requireWindowFrame}=require('../ipc-access');
const path=require('node:path');
const sid='a'.repeat(43), user={id:1,username:'alice'};
function setup(){
 const handlers=new Map(), monitor=new EventEmitter(),windows=[];monitor.getSystemIdleTime=()=>0;
 const main=new EventEmitter();main.isDestroyed=()=>false;main.visible=true;main.hide=()=>{main.visible=false;};main.show=()=>{main.visible=true;};main.webContents=new EventEmitter();main.webContents.mainFrame={url:pathToFileURL(path.join(__dirname,'../renderer/index.html')).href};
 class Window extends EventEmitter{constructor(){super();this.webContents=new EventEmitter();this.webContents.mainFrame={url:''};this.webContents.setWindowOpenHandler=()=>{};windows.push(this);}loadFile(file){this.webContents.mainFrame.url=pathToFileURL(file).href;}isDestroyed(){return false;}close(){}focus(){}}
 const ok=data=>({ok:true,status:200,json:async()=>data});
 const fetch=async url=>url.endsWith('/api/me')?ok({user,session_id:sid}):url.endsWith('/lock-settings')?ok({idle_minutes:15}):ok({user,session_id:sid,token:'new-token'});
 const c=createLockCoordinator({recoveryGuard:{isArmed:()=>true,bindIdentity:()=>true},fetch,powerMonitor:monitor,BrowserWindow:Window,getMainWindow:()=>main,webAppView:{setLocked(){}},installToken:async()=>true,exitSession:async()=>true,timerOptions:{setIntervalFn:()=>1,clearIntervalFn:()=>{}}});
 let enabled=true;registerLockIpc({ipcMain:{handle:(key,fn)=>handlers.set(key,fn)},getCoordinator:()=>enabled?c:null,getRecoveryService:()=>enabled?({canActivate:()=>true,cancelPending:()=>false}):null,requireClientWindow:event=>requireWindowFrame(event,main,path.join(__dirname,'../renderer/index.html'))});
 return {handlers,monitor,main,c,windows,disable:()=>{enabled=false;},event:()=>({sender:main.webContents,senderFrame:main.webContents.mainFrame}),lockEvent:()=>({sender:windows[0].webContents,senderFrame:windows[0].webContents.mainFrame})};
}
test('lifecycle is bound to main frame and cannot be stopped or rebound while locked',async()=>{
 const a=setup(),h=a.handlers, main=a.event();
 assert.equal(await h.get('idle-lock-session-start')(main,'https://example.test','token'),true);
 assert.equal(h.get('idle-lock-interaction-revision')(main),a.c.securityRevision());
 a.monitor.emit('lock-screen');assert.equal(h.get('idle-lock-interaction-revision')(main),null);assert.equal(a.c.isLocked(),true);assert.equal(a.main.visible,false);
 assert.equal(await h.get('idle-lock-session-start')(main,'https://other.test','token'),false);assert.equal(h.get('idle-lock-session-stop')(main),false);
 await assert.rejects(async()=>h.get('idle-lock-window-verify')(main,'pass'),/Недопустимый отправитель/);
 const lock=a.lockEvent();
 assert.throws(()=>h.get('idle-lock-window-cancel-exit')(main),/Недопустимый отправитель/);
 assert.equal(h.get('idle-lock-window-cancel-exit')(lock),true);
 assert.deepEqual(await h.get('idle-lock-window-verify')(lock,'password'),{ok:true});assert.equal(a.c.isLocked(),false);
 assert.equal(h.get('idle-lock-session-stop')(main),true);
});
test('disabled controller and foreign/subframe callers fail closed',async()=>{
 const a=setup(),h=a.handlers,foreign={sender:{},senderFrame:{}};a.disable();
 for(const name of ['idle-lock-session-start','idle-lock-session-policy','idle-lock-session-stop','idle-lock-window-verify','idle-lock-window-exit','idle-lock-window-cancel-exit'])await assert.rejects(async()=>h.get(name)(foreign),/Недопустимый отправитель/);
 assert.equal(h.get('idle-lock-session-stop')(a.event()),false);assert.equal(h.get('idle-lock-session-start')(a.event(),'https://example.test','token'),false);
});
test('stop cancels recovery work only for an unlocked trusted client',async()=>{
 const handlers=new Map();let locked=false,cancels=0,stops=0;
 registerLockIpc({ipcMain:{handle:(key,fn)=>handlers.set(key,fn)},getCoordinator:()=>({isLocked:()=>locked,stop:()=>{stops++;return false;}}),getRecoveryService:()=>({cancelPending:()=>{cancels++;return true;}}),requireClientWindow:event=>{if(event!=='valid')throw Error('foreign');}});
 const stop=handlers.get('idle-lock-session-stop');assert.throws(()=>stop('foreign'),/foreign/);
 locked=true;assert.equal(stop('valid'),false);assert.equal(stops,0);assert.equal(cancels,0);
 locked=false;assert.equal(stop('valid'),true);assert.equal(stops,1);assert.equal(cancels,1);
});
test('legacy start IPC cannot bypass recovery authorization',async()=>{
 const handlers=new Map();let started=0,permitted=false;
 registerLockIpc({ipcMain:{handle:(key,fn)=>handlers.set(key,fn)},getCoordinator:()=>({start:()=>{started++;return true;}}),getRecoveryService:()=>({canActivate:()=>permitted}),requireClientWindow:()=>{}});
 const start=handlers.get('idle-lock-session-start');assert.equal(start({},'server','token'),false);assert.equal(started,0);
 permitted=true;assert.equal(start({},'server','token'),true);assert.equal(started,1);
});
