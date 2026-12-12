'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {createSelectedFileSource}=require('../selected-file-source');
async function fixture(t){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rdpm-pick-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));const file=path.join(dir,'a.txt');await fs.writeFile(file,'abc');return {dir,file};}
test('only explicitly picked files get capabilities; reads are bounded and detect changes',async t=>{
 const {file}=await fixture(t),source=createSelectedFileSource({choosePaths:async()=>[file]});
 const [item]=await source.choose();assert.equal(item.name,'a.txt');assert.equal(item.size,3);assert.equal('path' in item,false);
 assert.equal((await source.read(item.id,1,2)).toString(),'bc');await assert.rejects(source.read('invented',0,1));await assert.rejects(source.read(item.id,0,1024*1024+1));
 await fs.writeFile(file,'changed');await assert.rejects(source.read(item.id,0,1),/изменился/);source.reset();await assert.rejects(source.read(item.id,0,1));
});
test('cancellation and invalid selection grant no capabilities',async t=>{
 const {dir,file}=await fixture(t);let chosen=null;const source=createSelectedFileSource({choosePaths:async()=>chosen});
 assert.equal(await source.choose(),null);chosen=[dir];await assert.rejects(source.choose(),/обычные файлы/);chosen=['relative'];await assert.rejects(source.choose(),/Некорректный/);
 if(process.platform!=='win32'){const link=path.join(dir,'link');await fs.symlink(file,link);chosen=[link];await assert.rejects(source.choose(),/обычные файлы/);}
});
test('session reset invalidates a pending picker and preserves no late capability',async t=>{
 const {file}=await fixture(t);let resolve;const source=createSelectedFileSource({choosePaths:()=>new Promise(r=>{resolve=r;})});
 const pending=source.choose();source.reset();resolve([file]);await assert.rejects(pending,/сессия RDP изменилась/);
});
test('a later selection does not invalidate a file already being transferred',async t=>{
 const {file}=await fixture(t),source=createSelectedFileSource({choosePaths:async()=>[file]});const [first]=await source.choose(),[second]=await source.choose();
 assert.notEqual(first.id,second.id);assert.equal((await source.read(first.id,0,3)).toString(),'abc');assert.equal((await source.read(second.id,0,3)).toString(),'abc');
});
test('session teardown cancels a read already waiting on the filesystem',async t=>{
 const {file}=await fixture(t);let unblock,opened;
 const waiting=new Promise(resolve=>{opened=resolve;});
 const io={lstat:fs.lstat,open:async(...args)=>{
  const handle=await fs.open(...args);
  return {stat:()=>handle.stat(),close:()=>handle.close(),read:async(...readArgs)=>{
   opened();await new Promise(resolve=>{unblock=resolve;});return handle.read(...readArgs);
  }};
 }};
 const source=createSelectedFileSource({choosePaths:async()=>[file],io});const [item]=await source.choose();
 const pending=source.read(item.id,0,3);await waiting;source.reset();unblock();
 await assert.rejects(pending,/Сессия RDP завершена/);
});
