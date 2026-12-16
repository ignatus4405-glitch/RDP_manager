'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {createDirectDpapi}=require('../direct-dpapi-prototype');
function fixture() {
 let process,options,args,written,killed=0;
 const api=createDirectDpapi({platform:'win32',executable:'fixture.exe',spawnProcess:(...a)=>{
  [,,options]=a;args=a[1];process=new EventEmitter();process.stdin=new EventEmitter();process.stdout=new EventEmitter();
  process.stdin.end=input=>{written=input;};process.kill=()=>{killed++;};return process;
 }});
 return {api,process:()=>process,args:()=>args,options:()=>options,written:()=>written,killed:()=>killed};
}
test('direct DPAPI sends binary secrets through stdin, never command arguments',async()=>{
 const a=fixture(),input=Buffer.from('sensitive fixture'),promise=a.api.protect(input);
 assert.deepEqual(a.args(),['protect']);assert.deepEqual(a.written(),input);assert.deepEqual(a.options().stdio,['pipe','pipe','ignore']);
 a.process().stdout.emit('data',Buffer.from([0,255,42]));a.process().emit('close',0);assert.deepEqual(await promise,Buffer.from([0,255,42]));
});
test('direct DPAPI fails closed on error, missing or oversized output and invalid input',async()=>{
 for(const failure of [p=>p.emit('close',4),p=>p.emit('close',0),p=>p.stdout.emit('data',Buffer.alloc(65537)),p=>p.emit('error',Error('broken'))]){
  const a=fixture(),promise=a.api.unprotect(Buffer.from('fixture'));failure(a.process());await assert.rejects(promise);assert.equal(a.killed(),1);
 }
 const a=fixture();await assert.rejects(a.api.protect(Buffer.alloc(0)),/Invalid/);await assert.rejects(a.api.protect(Buffer.alloc(65537)),/Invalid/);
 assert.throws(()=>createDirectDpapi({platform:'linux',executable:'fixture'}),/Invalid/);
});
