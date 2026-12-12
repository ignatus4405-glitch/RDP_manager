'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {createNativeDialogGuard}=require('../native-dialog-guard');
const win={isDestroyed:()=>false}, options={buttons:['Да','Нет'],cancelId:1};
function setup(){
 const requests=[], dialog={};
 for(const name of ['showMessageBox','showOpenDialog','showSaveDialog'])dialog[name]=(...args)=>new Promise((resolve,reject)=>requests.push({name,args,resolve,reject}));
 return {guard:createNativeDialogGuard(dialog),requests};
}
test('ordinary dialogs preserve original results and active count',async()=>{
 const {guard,requests}=setup();const p=guard.showMessageBox(win,options);assert.equal(guard.activeCount(),1);
 requests[0].resolve({response:0});assert.deepEqual(await p,{response:0});assert.equal(guard.activeCount(),0);
 assert.throws(()=>guard.showMessageBox(win,{buttons:['Yes']}),/cancel/);
});
test('dialogs started before a lock never grant consent or reveal selections even after unlock',async()=>{
 const {guard,requests}=setup();const msg=guard.showMessageBox(win,options),open=guard.showOpenDialog(win,{}),save=guard.showSaveDialog(win,{});
 guard.lock();guard.unlock();requests[0].resolve({response:0});requests[1].resolve({canceled:false,filePaths:['private']});requests[2].resolve({canceled:false,filePath:'private'});
 assert.deepEqual(await msg,{response:1,checkboxChecked:false});assert.deepEqual(await open,{canceled:true,filePaths:[]});assert.deepEqual(await save,{canceled:true,filePath:undefined});assert.equal(guard.activeCount(),0);
});
test('dialogs are not created while locked; rejected old dialogs resolve as cancelled',async()=>{
 const {guard,requests}=setup();const old=guard.showOpenDialog(win,{});guard.lock();
 assert.deepEqual(await guard.showMessageBox(win,options),{response:1,checkboxChecked:false});assert.deepEqual(await guard.showSaveDialog(win,{}),{canceled:true,filePath:undefined});assert.equal(requests.length,1);
 requests[0].reject(Error('failed'));assert.deepEqual(await old,{canceled:true,filePaths:[]});guard.unlock();
 const next=guard.showSaveDialog(win,{});requests[1].reject(Error('real failure'));await assert.rejects(next,/real failure/);
});
test('destroyed parent makes pending result unusable',async()=>{
 let dead=false;const parent={isDestroyed:()=>dead};const {guard,requests}=setup();const pending=guard.showMessageBox(parent,options);dead=true;requests[0].resolve({response:0});
 assert.deepEqual(await pending,{response:1,checkboxChecked:false});
});
