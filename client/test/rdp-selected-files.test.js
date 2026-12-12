'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const create=require('../renderer/rdp-selected-files');
const tick=()=>new Promise(setImmediate);
function fixture(){
 let revision=1,resolveChoose,active={attempt:1,session:{},transfer:{}},errors=[],chosen=[];
 const bridge={chooseFiles:()=>new Promise(resolve=>{resolveChoose=resolve;}),readSelectedFile:async(_id,start,size)=>Buffer.from('abcdef').subarray(start,start+size)};
 const choose=create({bridge,lockInteraction:{revision:async()=>revision},getActive:()=>active,readClipboard:async()=> 'text',onSelected:(a,files,text)=>chosen.push({a,files,text}),onError:e=>errors.push(e)});
 return {choose,finish:files=>resolveChoose(files),setRevision:n=>{revision=n;},setActive:value=>{active=value;},get active(){return active;},chosen,errors};
}
test('picked files offer bounded capability-backed slices',async()=>{
 const a=fixture(),p=a.choose();await tick();a.finish([{id:'cap',name:'file',size:6}]);await p;
 assert.equal(a.chosen.length,1);assert.equal(a.chosen[0].text,'text');assert.equal(Buffer.from(await a.chosen[0].files[0].slice(1,4).arrayBuffer()).toString(),'bcd');
});
test('a lock or a changed RDP session invalidates a late selection',async()=>{
 for(const mutate of [a=>a.setRevision(2),a=>a.setActive({attempt:2,session:{},transfer:{}})]){
  const a=fixture(),p=a.choose();await tick();mutate(a);a.finish([{id:'cap',name:'file',size:6}]);await p;assert.equal(a.chosen.length,0);
 }
});
test('while locked or while another selection is pending no new picker is started',async()=>{
 const locked=fixture();locked.setRevision(null);await locked.choose();assert.equal(locked.chosen.length,0);
 const a=fixture(),p=a.choose();await tick();await a.choose();a.finish(null);await p;assert.equal(a.chosen.length,0);
});
test('stale picker errors are suppressed after a lock transition',async()=>{
 let revision=1,rejectPicker,errors=[];
 const active={attempt:1,session:{},transfer:{}};
 const choose=create({bridge:{chooseFiles:()=>new Promise((_,reject)=>{rejectPicker=reject;})},lockInteraction:{revision:async()=>revision},getActive:()=>active,readClipboard:async()=>'',onSelected:()=>assert.fail(),onError:e=>errors.push(e)});
 const p=choose();await tick();revision=2;rejectPicker(Error('cancelled'));await p;assert.deepEqual(errors,[]);
});
test('lock while clipboard read is pending invalidates the selection',async()=>{
 let revision=1,finishRead,selected=0;const active={attempt:1,session:{},transfer:{}};
 const choose=create({bridge:{chooseFiles:async()=>[{id:'cap',name:'f',size:1}]},lockInteraction:{revision:async()=>revision},getActive:()=>active,readClipboard:()=>new Promise(resolve=>{finishRead=resolve;}),onSelected:()=>selected++,onError:()=>assert.fail()});
 const p=choose();await tick();revision=2;finishRead('');await p;assert.equal(selected,0);
});
