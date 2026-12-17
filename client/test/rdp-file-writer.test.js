'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createRdpFileWriter } = require('../rdp-file-writer');

test('streamed save commits complete files and removes incomplete temporary files', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdp-write-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const destination = path.join(dir, 'result.txt');
  const writer = createRdpFileWriter({ choosePath: async () => destination });
  await fs.writeFile(destination, 'old');
  const id = await writer.begin('result.txt');
  await writer.write(id, Uint8Array.from([65, 66]));
  assert.equal(await fs.readFile(destination, 'utf8'), 'old');
  await writer.write(id, Uint8Array.from([67]));
  await writer.finish(id);
  assert.equal(await fs.readFile(destination, 'utf8'), 'ABC');
  const cancelled = await writer.begin('result.txt');
  await writer.write(cancelled, Uint8Array.from([88]));
  await writer.cancel(cancelled);
  assert.deepEqual(await fs.readdir(dir), ['result.txt']);
  assert.equal(await fs.readFile(destination, 'utf8'), 'ABC');
});

test('lock revision changing during destination selection prevents a new file transfer', async t => {
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rdp-write-lock-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 let release,valid=true;const writer=createRdpFileWriter({choosePath:()=>new Promise(resolve=>{release=resolve;})});
 const pending=writer.begin('file',()=>valid);valid=false;release(path.join(dir,'file'));
 await assert.rejects(pending,/блокировки изменилось/);assert.deepEqual(await fs.readdir(dir),[]);
});

test('lock revision changing while temporary file opens removes it and refuses a transfer', async t => {
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rdp-write-open-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 let release,opened;const wait=new Promise(resolve=>{opened=resolve;}),gate=new Promise(resolve=>{release=resolve;});let valid=true;
 const io={...fs,open:async(...args)=>{const handle=await fs.open(...args);opened();await gate;return handle;}};
 const writer=createRdpFileWriter({choosePath:async()=>path.join(dir,'file'),io});
 const pending=writer.begin('file',()=>valid);await wait;valid=false;release();
 await assert.rejects(pending,/блокировки изменилось/);assert.deepEqual(await fs.readdir(dir),[]);
});

test('already started RDP file write is not interrupted by a later lock', async t => {
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rdp-write-running-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 let valid=true;const destination=path.join(dir,'file'),writer=createRdpFileWriter({choosePath:async()=>destination});
 const id=await writer.begin('file',()=>valid);valid=false;await writer.write(id,Buffer.from('data'));await writer.finish(id);
 assert.equal(await fs.readFile(destination,'utf8'),'data');
});

test('authorization failure after opening a temporary file removes it', async t => {
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rdp-write-auth-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 let checks=0;const writer=createRdpFileWriter({choosePath:async()=>path.join(dir,'file')});
 await assert.rejects(writer.begin('file',()=>{if(++checks===3)throw Error('guard error');return true;}),/блокировки изменилось/);
 assert.deepEqual(await fs.readdir(dir),[]);
});
