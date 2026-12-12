'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events'),path=require('node:path'),{pathToFileURL}=require('node:url');
const {createLockTokenBridge}=require('../lock-token-bridge');
const createReceiver=require('../renderer/lock-token-receiver');
const id='r'.repeat(43), sid='s'.repeat(43), bound={server:'https://host.test',sessionId:sid,userId:4,username:'alice'};
function setup(){
 const wc=new EventEmitter();wc.mainFrame={url:pathToFileURL(path.join(__dirname,'../renderer/index.html')).href};wc.isDestroyed=()=>false;const sent=[];wc.send=(channel,data)=>sent.push({channel,data});
 const window=new EventEmitter();window.webContents=wc;window.isDestroyed=()=>false;let current=window;
 const bridge=createLockTokenBridge({getMainWindow:()=>current,makeId:()=>id,timeoutMs:30});
 return {wc,window,bridge,sent,event:()=>({sender:wc,senderFrame:wc.mainFrame}),changeWindow:()=>{current=null;}};
}
test('only exact trusted frame and challenge can acknowledge token installation',async()=>{
 const a=setup(),pending=a.bridge.install('secret-token',bound);assert.equal(a.sent.length,1);assert.equal(a.sent[0].channel,'idle-lock-install-token');
 assert.throws(()=>a.bridge.acknowledge({sender:{},senderFrame:a.wc.mainFrame},id,true),/Недопустимый отправитель/);
 assert.equal(a.bridge.acknowledge(a.event(),'x'.repeat(43),true),false);assert.equal(a.bridge.acknowledge(a.event(),id,'yes'),false);
 assert.equal(await a.bridge.install('other',bound),false);assert.equal(a.bridge.acknowledge(a.event(),id,true),true);assert.equal(await pending,true);
 assert.equal(a.bridge.acknowledge(a.event(),id,true),false);assert.equal(a.wc.listenerCount('did-start-navigation'),0);
});
test('navigation, renderer failure, cancellation, wrong document and timeout fail closed',async()=>{
 for(const kind of ['navigation','crash','cancel','window']){
  const a=setup(),pending=a.bridge.install('token',bound);
  if(kind==='navigation')a.wc.emit('did-start-navigation',{},'file:///other',false,true);
  if(kind==='crash')a.wc.emit('render-process-gone');
  if(kind==='cancel')a.bridge.cancel();
  if(kind==='window'){a.changeWindow();assert.equal(a.bridge.acknowledge(a.event(),id,true),false);a.bridge.cancel();}
  assert.equal(await pending,false);assert.equal(a.wc.listenerCount('destroyed'),0);
 }
 const bad=setup();bad.wc.mainFrame.url='https://host.test/';assert.equal(await bad.bridge.install('token',bound),false);assert.equal(bad.sent.length,0);
 const timed=setup(),p=timed.bridge.install('token',bound);await new Promise(r=>setTimeout(r,50));assert.equal(await p,false);
});
test('renderer rejects a different session, account or server and accepts only matching identity',()=>{
 let current={...bound,epoch:2,closing:false,server:'https://HOST.test/'},adopted=[];
 const receive=createReceiver({identity:()=>current,accept:(data,snapshot)=>{adopted.push({data,snapshot});return true;}});
 const msg={id,token:'new-token',identity:bound};assert.equal(receive(msg),true);assert.equal(adopted[0].data.session_id,sid);
 for(const change of [{sessionId:'x'.repeat(43)},{username:'bob'},{userId:8},{server:'https://other.test'},{closing:true}]){
  current={...bound,epoch:2,closing:false,...change};assert.equal(receive(msg),false);
 }
 assert.equal(adopted.length,1);
});
test('renderer rejects malformed tokens and failures in session adoption',()=>{
 const current={...bound,epoch:0,closing:false};const recv=createReceiver({identity:()=>current,accept:()=>{throw Error('no');}});
 assert.equal(recv({identity:bound,token:'abc'}),false);assert.equal(recv({identity:bound,token:'x\nheader'}),false);assert.equal(recv({identity:bound,token:''}),false);
});

test('coordinator, main bridge and renderer cooperate without sending the token to lock window',async()=>{
 const {createLockCoordinator}=require('../lock-coordinator');const windows=[],monitor=new EventEmitter();monitor.getSystemIdleTime=()=>0;
 const main=new EventEmitter();main.visible=true;main.isDestroyed=()=>false;main.hide=()=>{main.visible=false;};main.show=()=>{main.visible=true;};
 main.webContents=new EventEmitter();const wc=main.webContents;wc.isDestroyed=()=>false;wc.mainFrame={url:pathToFileURL(path.join(__dirname,'../renderer/index.html')).href};
 let current={...bound,epoch:1,closing:false,token:'old-token'}, messages=[];
 const receiver=createReceiver({identity:()=>current,accept:(data,expected)=>{if(current!==expected)return false;current={...current,token:data.token};return true;}});
 const bridge=createLockTokenBridge({getMainWindow:()=>main,makeId:()=>id});
 wc.send=(channel,data)=>{messages.push({channel,data});queueMicrotask(()=>bridge.acknowledge({sender:wc,senderFrame:wc.mainFrame},data.id,receiver(data)));};
 class LockWindow extends EventEmitter{constructor(){super();this.dead=false;this.webContents=new EventEmitter();this.webContents.mainFrame={url:''};this.webContents.setWindowOpenHandler=()=>{};windows.push(this);}loadFile(file){this.webContents.mainFrame.url=pathToFileURL(file).href;}isDestroyed(){return this.dead;}close(){this.dead=true;this.emit('closed');}focus(){}}
 const ok=data=>({ok:true,status:200,json:async()=>data});
 const fetch=async url=>url.endsWith('/api/me')?ok({user:{id:4,username:'alice'},session_id:sid}):url.endsWith('/lock-settings')?ok({idle_minutes:15}):ok({user:{id:4,username:'alice'},session_id:sid,token:'new-token'});
 const c=createLockCoordinator({recoveryGuard:{isArmed:()=>true,bindIdentity:()=>true},fetch,powerMonitor:monitor,BrowserWindow:LockWindow,getMainWindow:()=>main,webAppView:{setLocked(){}},installToken:bridge.install,exitSession:async()=>true,timerOptions:{setIntervalFn:()=>1,clearIntervalFn:()=>{}}});
 assert.equal(await c.start(bound.server,'old-token'),true);monitor.emit('lock-screen');assert.equal(main.visible,false);
 const w=windows[0],result=await c.verify({sender:w.webContents,senderFrame:w.webContents.mainFrame},'password');
 assert.deepEqual(result,{ok:true});assert.equal(current.token,'new-token');assert.equal(main.visible,true);
 assert.equal(messages.length,1);assert.equal(messages[0].channel,'idle-lock-install-token');assert.equal(w.webContents.send,undefined);c.stop();
});
