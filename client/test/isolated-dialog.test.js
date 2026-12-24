'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events'),fs=require('node:fs');
const {createIsolatedDialog}=require('../isolated-dialog'),{createNativeDialogGuard}=require('../native-dialog-guard');
function setup(){
 const children=[],parent=new EventEmitter();let enabled=true;
 parent.isDestroyed=()=>false;parent.isEnabled=()=>enabled;parent.setEnabled=v=>{enabled=v;};
 const spawnProcess=(...args)=>{const child=new EventEmitter();child.args=args;child.killCount=0;child.kill=()=>{child.killCount++;};child.send=(request,cb)=>{child.request=request;cb();};children.push(child);return child;};
 const isolated=createIsolatedDialog({executable:'electron',worker:'worker.js',spawnProcess,env:{ELECTRON_RUN_AS_NODE:'1',OTHER:'value'}});
 return {children,parent,isolated,enabled:()=>enabled};
}
test('dialog uses dedicated process and waits for its exit before revealing result',async()=>{
 const a=setup(),result=a.isolated.showOpenDialog(a.parent,{title:'open'}),child=a.children[0];
 assert.equal(a.enabled(),false);assert.deepEqual(child.args[1],['worker.js']);assert.equal(child.args[2].env.ELECTRON_RUN_AS_NODE,undefined); const profile=child.args[2].env.RDP_MANAGER_DIALOG_PROFILE; assert.equal(fs.existsSync(profile),true);assert.equal(child.request.method,'showOpenDialog');
 let settled=false;result.finally(()=>{settled=true;});child.emit('message',{type:'result',value:{canceled:false,filePaths:['C:\\file.txt']}});await new Promise(setImmediate);assert.equal(settled,false);
 child.emit('exit',0);assert.equal(settled,false);child.emit('close',0);assert.deepEqual(await result,{canceled:false,filePaths:['C:\\file.txt']});assert.equal(a.enabled(),true);assert.equal(fs.existsSync(profile),false);
});
test('lock kills pending process, waits for exit and discards any result',async()=>{
 const a=setup(),guard=createNativeDialogGuard(a.isolated),result=guard.showSaveDialog(a.parent,{}),child=a.children[0];
 guard.lock();assert.equal(child.killCount,1);assert.equal(guard.activeCount(),1);child.emit('message',{type:'result',value:{canceled:false,filePath:'secret'}});guard.unlock();
 assert.equal(guard.activeCount(),1);child.emit('exit',1);child.emit('close',1);assert.deepEqual(await result,{canceled:true,filePath:undefined});assert.equal(guard.activeCount(),0);assert.equal(a.enabled(),true);
});
test('closed parent or invalid result never yields a selection; concurrent dialogs are rejected',async()=>{
 const a=setup(),pending=a.isolated.showMessageBox(a.parent,{buttons:['Cancel','OK'],cancelId:0}),child=a.children[0];
 await assert.rejects(a.isolated.showOpenDialog(a.parent,{}),/недоступен/);child.emit('message',{type:'result',value:{response:99}});a.parent.emit('closed');assert.equal(child.killCount,1);child.emit('exit',0);child.emit('close',0);await assert.rejects(pending,/отменён/);
});
test('spawn error fails closed and restores parent only after close event',async()=>{
 const a=setup(),pending=a.isolated.showOpenDialog(a.parent,{}),child=a.children[0];child.emit('error',Error('spawn failed'));assert.equal(a.enabled(),false);child.emit('close',-1);await assert.rejects(pending,/spawn failed/);assert.equal(a.enabled(),true);
});
test('prompt returns validated text only after helper exits',async()=>{
 const a=setup(),pending=a.isolated.showPrompt(a.parent,{title:'input',message:'question',defaultValue:''}),child=a.children[0];
 child.emit('message',{type:'result',value:{canceled:false,value:'answer'}});assert.equal(a.enabled(),false);child.emit('close',0);
 assert.deepEqual(await pending,{canceled:false,value:'answer'});assert.equal(a.enabled(),true);
});
test('prompt cancelled by lock discards an already-sent value',async()=>{
 const a=setup(),guard=createNativeDialogGuard(a.isolated),pending=guard.showPrompt(a.parent,{title:'input',message:'question',defaultValue:''}),child=a.children[0];
 child.emit('message',{type:'result',value:{canceled:false,value:'private'}});guard.lock();guard.unlock();child.emit('close',0);
 assert.deepEqual(await pending,{canceled:true,value:undefined});assert.equal(guard.activeCount(),0);
});

test('worker result is rejected if the process crashes or is terminated after sending it',async()=>{
 for(const [code,signal] of [[1,null],[null,'SIGTERM']]){
  const a=setup(),pending=a.isolated.showPrompt(a.parent,{title:'input',message:'question',defaultValue:''}),child=a.children[0];
  child.emit('message',{type:'result',value:{canceled:false,value:'private'}});
  child.emit('close',code,signal);await assert.rejects(pending,/завершился с ошибкой/);assert.equal(a.enabled(),true);
 }
});
test('a failed helper cannot grant confirmation through the native dialog guard',async()=>{
 const a=setup(),guard=createNativeDialogGuard(a.isolated),pending=guard.showMessageBox(a.parent,{buttons:['Cancel','OK'],cancelId:0}),child=a.children[0];
 child.emit('message',{type:'result',value:{response:1}});child.emit('close',1,null);
 await assert.rejects(pending,/завершился с ошибкой/);assert.equal(guard.activeCount(),0);
});
