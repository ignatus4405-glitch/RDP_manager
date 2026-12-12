'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const create=require('../renderer/action-confirm');
class Element {
 constructor(tag){this.tag=tag;this.children=[];this.events={};this.open=false;this.removed=false;}
 append(...nodes){this.children.push(...nodes);} appendChild(node){this.children.push(node);}
 addEventListener(type,fn){this.events[type]=fn;} showModal(){this.open=true;} focus(){} remove(){this.removed=true;}
 close(){this.open=false;this.events.close?.();} click(){this.events.click?.();}
}
const tick=()=>new Promise(setImmediate);
function setup(){
 const body=new Element('body'),document={body,createElement:tag=>new Element(tag)};
 let revision=1,onLock;const bridge={revision:async()=>revision,onLock:fn=>{onLock=fn;}};
 const confirm=create({document,bridge});
 return {body,confirm,lock(){revision++;onLock();},setRevision(n){revision=n;},dialog:()=>body.children.at(-1)};
}
test('renders text safely, cancels by default and accepts only explicit approval',async()=>{
 const a=setup(),p=a.confirm('<script>test</script>');await tick();const d=a.dialog();
 assert.equal(d.children[0].textContent,'<script>test</script>');assert.equal(d.open,true);
 d.children[1].children[0].click();assert.equal(await p,false);assert.equal(d.removed,true);
 const q=a.confirm('Continue?');await tick();a.dialog().children[1].children[1].click();assert.equal(await q,true);
});
test('lock, relock, or revision change invalidates a pending confirmation',async()=>{
 const a=setup(),p=a.confirm('Continue?');await tick();const d=a.dialog();a.lock();assert.equal(await p,false);assert.equal(d.removed,true);
 const q=a.confirm('Continue?');await tick();a.setRevision(7);a.dialog().children[1].children[1].click();assert.equal(await q,false);
 a.setRevision(null);assert.equal(await a.confirm('locked'),false);
});
test('second confirmation cannot replace a pending confirmation',async()=>{
 const a=setup(),p=a.confirm('first');await tick();assert.equal(await a.confirm('second'),false);a.dialog().children[1].children[0].click();assert.equal(await p,false);
});
test('locking while an RDP certificate prompt is open cannot confirm the fingerprint',async()=>{
 const {verifyRdpCertificate}=require('../renderer/rdp-certificate');const a=setup(),calls=[];
 const certificate={decision:'confirm',reason:'self_signed',host:'rdp.example',port:3389,fingerprint:Array(32).fill('AB').join(':'),challenge:'x'.repeat(43)};
 const pending=verifyRdpCertificate({connectionId:4,prompt:a.confirm,isCurrent:()=>true,request:async route=>{calls.push(route);return certificate;}});
 await tick();const d=a.dialog();assert.ok(d.children[0].textContent.includes(certificate.fingerprint));a.lock();
 await assert.rejects(pending,/не подтверждён/);assert.deepEqual(calls,['/rdp/certificate/inspect']);assert.equal(d.removed,true);
});
