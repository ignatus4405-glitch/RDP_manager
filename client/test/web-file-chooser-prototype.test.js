'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {createWebFileChooserPrototype}=require('../web-file-chooser-prototype');
const tick=()=>new Promise(setImmediate);
function fixture(options={}){
 const contents=new EventEmitter(),debug=contents.debugger=new EventEmitter(),calls=[],errors=[],dialogOptions=[];
 let attached=false,locked=false,finish;
 debug.attach=()=>{attached=true;};debug.detach=()=>{attached=false;};debug.isAttached=()=>attached;
 debug.sendCommand=async function(name,args,sessionId){if(arguments.length===3 && !sessionId)throw Error('Empty session id is not allowed');calls.push({name,args,...(sessionId ? {sessionId} : {})});if(name==='DOM.describeNode')return {node:{nodeName:'INPUT',attributes:['id','f','type','file']}};};
 const dialogs={showOpenDialog:(_window,opts)=>{dialogOptions.push(opts);return new Promise(resolve=>{finish=resolve;});}};
 const guard=createWebFileChooserPrototype({contents,window:{},dialogs,isLocked:()=>locked,allowDirectories:options.allowDirectories,onFailure:e=>errors.push(e.message)});
 return {contents,debug,calls,errors,dialogOptions,guard,lock:()=>{locked=true;guard.invalidate();},finish:files=>finish({canceled:false,filePaths:files})};
}
test('intercepts a selection and forwards only chosen paths to the requested node',async()=>{
 const a=fixture();await a.guard.start();a.debug.emit('message',{},'Page.fileChooserOpened',{backendNodeId:5,mode:'selectSingle'});await tick();a.finish(['/tmp/example']);await tick();
 assert.deepEqual(a.calls.at(-1),{name:'DOM.setFileInputFiles',args:{files:['/tmp/example'],backendNodeId:5}});a.guard.close();assert.equal(a.debug.isAttached(),false);
});
test('selection is discarded across lock, navigation or close and cannot overlap',async()=>{
 for(const mutate of [a=>a.lock(),a=>a.contents.emit('did-start-navigation',{},'',false,true),a=>a.guard.close()]){
  const a=fixture();await a.guard.start();a.debug.emit('message',{},'Page.fileChooserOpened',{backendNodeId:1,mode:'selectMultiple'});
  a.debug.emit('message',{},'Page.fileChooserOpened',{backendNodeId:2,mode:'selectSingle'});await tick();mutate(a);a.finish(['/tmp/example']);await tick();
  assert.equal(a.calls.some(c=>c.name==='DOM.setFileInputFiles'),false);a.guard.close();
 }
});
test('unknown chooser modes and invalid nodes fail closed; unexpected detach is reported',async()=>{
 const a=fixture();await a.guard.start();
 for(const params of [{backendNodeId:1,mode:'selectFolder'},{backendNodeId:0,mode:'selectSingle'},{mode:'selectSingle'}])a.debug.emit('message',{},'Page.fileChooserOpened',params);
 assert.equal(a.guard.isPending(),false);a.debug.emit('detach');assert.match(a.errors[0],/detached/);a.guard.close();
});
test('failed instrumentation cannot leave debugger attached',async()=>{
 const a=fixture();a.debug.sendCommand=async()=>{throw Error('no CDP');};await assert.rejects(a.guard.start(),/no CDP/);assert.equal(a.debug.isAttached(),false);
});

test('out-of-process frames are paused until their own interceptor is ready',async()=>{
 const a=fixture();await a.guard.start();a.debug.emit('message',{},'Target.attachedToTarget',{sessionId:'child',targetInfo:{type:'iframe'}});await tick();
 assert.deepEqual(a.calls.filter(c=>c.sessionId==='child').map(c=>c.name),['Page.enable','Page.setInterceptFileChooserDialog','Target.setAutoAttach','Runtime.runIfWaitingForDebugger']);
 a.debug.emit('message',{},'Page.fileChooserOpened',{backendNodeId:8,mode:'selectSingle'},'child');await tick();a.finish(['/tmp/example']);await tick();
 assert.deepEqual(a.calls.at(-1),{name:'DOM.setFileInputFiles',args:{files:['/tmp/example'],backendNodeId:8},sessionId:'child'});a.guard.close();
});

test('an iframe is not resumed when installing its interceptor fails',async()=>{
 const a=fixture();await a.guard.start();const send=a.debug.sendCommand;
 a.debug.sendCommand=async function(name,args,sessionId){if(name==='Page.setInterceptFileChooserDialog' && sessionId==='child')throw Error('interceptor unavailable');return send.apply(this,arguments);};
 a.debug.emit('message',{},'Target.attachedToTarget',{sessionId:'child',targetInfo:{type:'iframe'}});await tick();
 assert.deepEqual(a.errors,['interceptor unavailable']);assert.equal(a.calls.some(c=>c.sessionId==='child' && c.name==='Runtime.runIfWaitingForDebugger'),false);a.guard.close();
});

test('directory inputs never open an ordinary file picker',async()=>{
 const a=fixture(),send=a.debug.sendCommand;
 a.debug.sendCommand=async function(name,...args){if(name==='DOM.describeNode')return {node:{nodeName:'INPUT',attributes:['type','file','webkitdirectory','']}};return send.call(this,name,...args);};
 await a.guard.start();a.debug.emit('message',{},'Page.fileChooserOpened',{backendNodeId:3,mode:'selectMultiple'});await tick();
 assert.equal(a.guard.isPending(),false);assert.equal(a.calls.some(c=>c.name==='DOM.setFileInputFiles'),false);assert.deepEqual(a.errors,[]);a.guard.close();
});
test('a lock during node inspection cannot open a picker',async()=>{
 const a=fixture(),send=a.debug.sendCommand;let finishDescribe;
 a.debug.sendCommand=async function(name,...args){if(name==='DOM.describeNode')return new Promise(resolve=>{finishDescribe=resolve;});return send.call(this,name,...args);};
 await a.guard.start();a.debug.emit('message',{},'Page.fileChooserOpened',{backendNodeId:3,mode:'selectSingle'});a.lock();finishDescribe({node:{nodeName:'INPUT',attributes:['type','file']}});await tick();
 assert.equal(a.guard.isPending(),false);assert.equal(a.calls.some(c=>c.name==='DOM.setFileInputFiles'),false);a.guard.close();
});

test('changing an input to a directory picker while the dialog is open discards the result',async()=>{
 const a=fixture(),send=a.debug.sendCommand;let changed=false;
 a.debug.sendCommand=async function(name,...args){if(name==='DOM.describeNode' && changed)return {node:{nodeName:'INPUT',attributes:['type','file','webkitdirectory','']}};return send.call(this,name,...args);};
 await a.guard.start();a.debug.emit('message',{},'Page.fileChooserOpened',{backendNodeId:3,mode:'selectSingle'});await tick();changed=true;a.finish(['/tmp/example']);await tick();
 assert.equal(a.calls.some(c=>c.name==='DOM.setFileInputFiles'),false);a.guard.close();
});

test('opt-in directory chooser passes exactly one directory and discards a selection after lock',async()=>{
 const a=fixture({allowDirectories:true}),send=a.debug.sendCommand;
 a.debug.sendCommand=async function(name,...args){if(name==='DOM.describeNode')return {node:{nodeName:'INPUT',attributes:['type','file','webkitdirectory','']}};return send.call(this,name,...args);};
 await a.guard.start();a.debug.emit('message',{},'Page.fileChooserOpened',{backendNodeId:3,mode:'selectMultiple'});await tick();assert.deepEqual(a.dialogOptions[0].properties,['openDirectory']);a.finish(['/tmp/example']);await tick();
 assert.deepEqual(a.calls.at(-1),{name:'DOM.setFileInputFiles',args:{files:['/tmp/example'],backendNodeId:3}});a.guard.close();
 const b=fixture({allowDirectories:true}),sendB=b.debug.sendCommand;
 b.debug.sendCommand=async function(name,...args){if(name==='DOM.describeNode')return {node:{nodeName:'INPUT',attributes:['type','file','webkitdirectory','']}};return sendB.call(this,name,...args);};
 await b.guard.start();b.debug.emit('message',{},'Page.fileChooserOpened',{backendNodeId:4,mode:'selectMultiple'});await tick();b.lock();b.finish(['/tmp/example']);await tick();
 assert.equal(b.calls.some(c=>c.name==='DOM.setFileInputFiles'),false);b.guard.close();
});

test('a sent DOM command remains pending across a lock until Chromium responds',async()=>{
 const a=fixture(),send=a.debug.sendCommand;let finishCommand;
 a.debug.sendCommand=async function(name,...args){if(name==='DOM.setFileInputFiles')return new Promise(resolve=>{finishCommand=resolve;});return send.call(this,name,...args);};
 await a.guard.start();a.debug.emit('message',{},'Page.fileChooserOpened',{backendNodeId:3,mode:'selectSingle'});await tick();a.finish(['/tmp/example']);await tick();
 assert.equal(typeof finishCommand,'function');a.lock();assert.equal(a.guard.isPending(),true);finishCommand({});await tick();assert.equal(a.guard.isPending(),false);a.guard.close();
});
test('web confirm is approved only before a lock transition',async()=>{
 for(const locked of [false,true]){
  const a=fixture(),calls=a.calls;let finish;
  // Recreate with a message-box backend so its result can race a lock.
  const guard=createWebFileChooserPrototype({contents:a.contents,window:{},dialogs:{showOpenDialog:async()=>({canceled:true}),showMessageBox:()=>new Promise(resolve=>{finish=resolve;})},isLocked:()=>locked && changed});
  let changed=false;await guard.start();
  a.debug.emit('message',{},'Page.javascriptDialogOpening',{type:'confirm',message:'fixture'});await tick();
  assert.equal(guard.isPending(),true);if(locked){changed=true;guard.invalidate();}finish({response:1});await tick();
  assert.deepEqual(calls.at(-1),{name:'Page.handleJavaScriptDialog',args:{accept:!locked}});assert.equal(guard.isPending(),false);guard.close();
 }
});
test('unsupported web prompt is cancelled instead of accepting unverified input',async()=>{
 const a=fixture();await a.guard.start();a.debug.emit('message',{},'Page.javascriptDialogOpening',{type:'prompt',message:'fixture'});await tick();
 assert.deepEqual(a.calls.at(-1),{name:'Page.handleJavaScriptDialog',args:{accept:false}});a.guard.close();
});
test('prompt forwards entered text only before lock and never returns stale text',async()=>{
 for(const locked of [false,true]){
  const a=fixture();let finish,changed=false;
  const guard=createWebFileChooserPrototype({contents:a.contents,window:{},dialogs:{showOpenDialog:async()=>({canceled:true}),showPrompt:()=>new Promise(resolve=>{finish=resolve;})},isLocked:()=>changed});
  await guard.start();a.debug.emit('message',{},'Page.javascriptDialogOpening',{type:'prompt',message:'fixture',defaultPrompt:'initial'});await tick();
  if(locked){changed=true;guard.invalidate();}finish({canceled:false,value:'answer'});await tick();
  assert.deepEqual(a.calls.at(-1),{name:'Page.handleJavaScriptDialog',args:locked?{accept:false}:{accept:true,promptText:'answer'}});guard.close();
 }
});
test('beforeunload retains explicit user choice and rejects stale consent',async()=>{
 for(const locked of [false,true]){
  const a=fixture();let finish,changed=false,options;
  const guard=createWebFileChooserPrototype({contents:a.contents,window:{},dialogs:{showOpenDialog:async()=>({canceled:true}),showMessageBox:(_w,o)=>{options=o;return new Promise(resolve=>{finish=resolve;});}},isLocked:()=>changed});
  await guard.start();a.debug.emit('message',{},'Page.javascriptDialogOpening',{type:'beforeunload',message:''});await tick();
  assert.equal(options.cancelId,0);if(locked){changed=true;guard.invalidate();}finish({response:1});await tick();
  assert.deepEqual(a.calls.at(-1),{name:'Page.handleJavaScriptDialog',args:{accept:!locked}});guard.close();
 }
});

test('debugger detach errors are reported to the owner',async()=>{
 const a=fixture();await a.guard.start();a.debug.detach=()=>{throw Error('detach failed');};
 assert.throws(()=>a.guard.close(),/detach failed/);
});
