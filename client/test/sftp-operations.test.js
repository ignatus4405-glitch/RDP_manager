'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const { createSftpOperations } = require('../sftp-operations');

test('local operations reject overwrites, confirm deletes and publish real clipboard paths', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sftp-ops-')); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'dest'); await fs.mkdir(dest); await fs.writeFile(path.join(dir, 'file.txt'), 'content');
  let confirm = false, copied; const state = { busy: false };
  const ops = createSftpOperations({ getState: () => state, isCurrent: () => true, confirmDelete: async () => confirm, publishFile: async (file) => { copied = file; } });
  await ops.perform('id', 'local', dir, 'file.txt', 'duplicate', 'copy.txt'); assert.equal(await fs.readFile(path.join(dir, 'copy.txt'), 'utf8'), 'content');
  await assert.rejects(ops.perform('id', 'local', dir, 'file.txt', 'duplicate', 'copy.txt'), /существует/i);
  await assert.rejects(ops.perform('id', 'local', dir, 'file.txt', 'rename', '../escape'), /имя/i);
  await ops.perform('id', 'local', dir, 'copy.txt', 'rename', 'renamed.txt');
  await ops.perform('id', 'local', dir, 'renamed.txt', 'move', dest); assert.equal(await fs.readFile(path.join(dest, 'renamed.txt'), 'utf8'), 'content');
  await ops.perform('id', 'local', dir, 'file.txt', 'clipboard'); assert.equal(copied, path.join(dir, 'file.txt'));
  assert.deepEqual(await ops.perform('id', 'local', dir, 'file.txt', 'delete'), { cancelled: true });
  confirm = true; await assert.rejects(ops.perform('id', 'local', dir, 'dest', 'delete')); assert.equal(await fs.readFile(path.join(dest, 'renamed.txt'), 'utf8'), 'content');
  await ops.perform('id', 'local', dir, 'file.txt', 'delete'); await assert.rejects(fs.stat(path.join(dir, 'file.txt')), { code: 'ENOENT' });
});

test('remote operations clean failed clipboard staging and never overwrite targets', async () => {
  const state = { busy: false }, files = new Map([['/src', { mode: 0o100644, size: 1, mtime: 1, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false }], ['/exists', { mode: 0o100644, size: 1, mtime: 1, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false }]]);
  state.sftp = { lstat(file, cb) { const item = files.get(file); if (!item) cb({ code: 2 }); else cb(null, item); }, open(_src, _flags, cb) { cb(new Error('connection lost')); }, rename() { throw new Error('rename should not be called'); } };
  let discarded = false, published = false;
  const ops = createSftpOperations({ getState: () => state, isCurrent: () => true, confirmDelete: async () => true, stageFile: async () => ({ file: '/tmp/test', keep() {}, discard: async () => { discarded = true; } }), publishFile: async () => { published = true; }, progress() {} });
  await assert.rejects(ops.perform('id', 'remote', '/', 'src', 'rename', 'exists'), /существует/i);
  await assert.rejects(ops.perform('id', 'remote', '/', 'src', 'clipboard'), /connection lost/);
  assert.equal(discarded, true); assert.equal(published, false); assert.equal(state.busy, false);
  await assert.rejects(ops.perform('id', 'remote', '/', '../escape', 'delete'), /имя/i);
});

test('security revision prevents delete and rename after asynchronous checks',async()=>{
 const state={busy:false},info={mode:0o100644,size:1,mtime:1,isFile:()=>true,isDirectory:()=>false,isSymbolicLink:()=>false};
 let release,stage='',authorized=true,deleted=0,renamed=0,sourceChecks=0;
 state.sftp={lstat(name,cb){if(stage==='delete-final'&&name==='/src'&&++sourceChecks===2){release=()=>cb(null,info);return;}if(stage==='rename-destination'&&name==='/dst'){release=()=>cb({code:2});return;}cb(null,info);},unlink(_p,cb){deleted++;cb();},rename(_a,_b,cb){renamed++;cb();}};
 const ops=createSftpOperations({getState:()=>state,isCurrent:()=>true,confirmDelete:async()=>true});
 stage='delete-final';const pending=ops.perform('id','remote','/','src','delete',undefined,()=>authorized);await new Promise(setImmediate);
 authorized=false;release();await assert.rejects(pending,/блокировки изменилось/);assert.equal(deleted,0);
 stage='rename-destination';authorized=true;const pendingRename=ops.perform('id','remote','/','src','rename','dst',()=>authorized);await new Promise(setImmediate);
 authorized=false;release();await assert.rejects(pendingRename,/блокировки изменилось/);assert.equal(renamed,0);assert.equal(state.busy,false);
});

test('started recursive copy continues after locking, but unpublished staged clipboard data is discarded',async()=>{
 const state={busy:false},info={mode:0o40755,size:0,mtime:1,isFile:()=>false,isDirectory:()=>true,isSymbolicLink:()=>false};
 let authorized=true,made=0,published=0,discarded=0,release;
 state.sftp={lstat(p,cb){if(p==='/dst')cb({code:2});else cb(null,info);},mkdir(_p,cb){made++;authorized=false;cb();},readdir(_p,cb){cb(null,[]);}};
 const ops=createSftpOperations({getState:()=>state,isCurrent:()=>true,confirmDelete:async()=>true,
  stageFile:()=>new Promise(resolve=>{release=()=>resolve({file:'/tmp/staged',keep(){},discard:async()=>{discarded++;}});}),publishFile:async()=>{published++;},progress(){}});
 assert.deepEqual(await ops.perform('id','remote','/','src','duplicate','dst',()=>authorized),{ok:true});assert.equal(made,1);assert.equal(authorized,false);
 authorized=true;const pending=ops.perform('id','remote','/','src','clipboard',undefined,()=>authorized);await new Promise(setImmediate);
 authorized=false;release();await assert.rejects(pending,/блокировки изменилось/);assert.equal(discarded,1);assert.equal(published,0);
});

test('a completed remote clipboard copy is not published after a lock transition',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'sftp-staging-lock-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const state={busy:false},info={mode:0o40755,size:0,mtime:1,isFile:()=>false,isDirectory:()=>true,isSymbolicLink:()=>false};
 let release,authorized=true,discarded=0,published=0;
 state.sftp={lstat(_p,cb){cb(null,info);},readdir(_p,cb){release=()=>cb(null,[]);}};
 const ops=createSftpOperations({getState:()=>state,isCurrent:()=>true,confirmDelete:async()=>true,progress(){},
  stageFile:async()=>({file:path.join(root,'copy'),keep(){},discard:async()=>{discarded++;await fs.rm(path.join(root,'copy'),{recursive:true,force:true});}}),publishFile:async()=>{published++;}});
 const pending=ops.perform('id','remote','/','src','clipboard',undefined,()=>authorized);
 while(!release)await new Promise(setImmediate);
 authorized=false;release();await assert.rejects(pending,/блокировки изменилось/);assert.equal(published,0);assert.equal(discarded,1);
});
