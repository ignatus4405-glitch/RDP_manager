'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../renderer/lock.js'),'utf8');
class El { constructor(){this.value='';this.textContent='';this.disabled=false;this.listeners={};}addEventListener(k,f){this.listeners[k]=f;}focus(){this.focused=true;} }
function setup(verify,exit,confirm=()=>true,cancelExit=async()=>true){
 const nodes=Object.fromEntries(['unlockForm','unlockPassword','unlockError','unlockButton','exitButton'].map(id=>[id,new El()]));
 const ctx=vm.createContext({document:{getElementById:id=>nodes[id]},window:{lockWindow:{verify,exit,cancelExit},confirm}});vm.runInContext(source,ctx);return nodes;
}
test('lock UI clears password immediately, prevents duplicate submission and shows fixed errors',async()=>{
 let finish,calls=0,seen;const nodes=setup(password=>{calls++;seen=password;return new Promise(r=>{finish=r;});},async()=>({ok:true}));
 nodes.unlockPassword.value='private-password';const pending=nodes.unlockForm.listeners.submit({preventDefault(){}});
 assert.equal(nodes.unlockPassword.value,'');assert.equal(nodes.unlockButton.disabled,true);assert.equal(seen,'private-password');
 await nodes.unlockForm.listeners.submit({preventDefault(){}});assert.equal(calls,1);
 finish({ok:false,code:'invalid',error:'secret remote content'});await pending;
 assert.match(nodes.unlockError.textContent,/Неверный пароль/);assert.doesNotMatch(nodes.unlockError.textContent,/secret/);assert.equal(nodes.unlockButton.disabled,false);
});
test('exit requires explicit confirmation; empty passwords are not sent',async()=>{
 let verifies=0,exits=0;
 const denied=setup(async()=>{verifies++;},async()=>{exits++;},()=>false);
 await denied.unlockForm.listeners.submit({preventDefault(){}});assert.equal(verifies,0);assert.match(denied.unlockError.textContent,/Введите пароль/);
 await denied.exitButton.listeners.click();assert.equal(exits,0);
 const accepted=setup(async()=>({ok:true}),async()=>{exits++;return {ok:true};});
 await accepted.exitButton.listeners.click();assert.equal(exits,1);
});
test('lock document has restrictive CSP and no inline executable code',()=>{
 const html=fs.readFileSync(path.join(__dirname,'../renderer/lock.html'),'utf8');
 assert.match(html,/default-src 'none'/);assert.match(html,/script-src 'self'/);assert.match(html,/form-action 'none'/);
 assert.doesNotMatch(html,/<script\s*>|\son\w+\s*=/i);assert.match(html,/src="lock.js"/);
 assert.match(html,/Внешние окна mstsc, RustDesk/);assert.match(html,/остаются доступными/);
});
test('unconfirmed server logout requires a second explicit decision before forced exit',async()=>{
 let confirmations=0,cancelled=0;const attempts=[];
 const denied=setup(async()=>({ok:true}),async force=>{attempts.push(force);return {ok:false,code:'unconfirmed'};},()=>++confirmations===1,async()=>{cancelled++;});
 await denied.exitButton.listeners.click();assert.deepEqual(attempts,[false]);assert.equal(confirmations,2);assert.equal(cancelled,1);
 const accepted=setup(async()=>({ok:true}),async force=>{attempts.push(force);return force?{ok:true}:{ok:false,code:'unconfirmed'};},()=>true);
 await accepted.exitButton.listeners.click();assert.deepEqual(attempts,[false,false,true]);
});
