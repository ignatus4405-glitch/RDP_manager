'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createSftpEditor, LIMIT } = require('../sftp-editor');

test('local text editing preserves line endings, detects conflicts and rejects unsafe data', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sftp-editor-')); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const state = { busy: false }, editor = createSftpEditor({ getState: () => state, isCurrent: () => true });
  await fs.writeFile(path.join(dir, 'notes.txt'), '\ufeffone\r\ntwo\r\n');
  let opened = await editor.open('session', 'local', dir, 'notes.txt'); assert.equal(opened.text, 'one\ntwo\n');
  await editor.save('session', opened.token, 'new\n'); assert.equal(await fs.readFile(path.join(dir, 'notes.txt'), 'utf8'), '\ufeffnew\r\n');
  opened = await editor.open('session', 'local', dir, 'notes.txt'); await fs.writeFile(path.join(dir, 'notes.txt'), 'another writer');
  await assert.rejects(editor.save('session', opened.token, 'my changes'), /изменён извне/i);
  assert.equal(await fs.readFile(path.join(dir, 'notes.txt'), 'utf8'), 'another writer');
  await fs.writeFile(path.join(dir, 'invalid'), Buffer.from([0xff, 0xfe]));
  await assert.rejects(editor.open('session', 'local', dir, 'invalid'), /UTF-8/);
  await fs.writeFile(path.join(dir, 'binary'), Buffer.from([0, 1])); await assert.rejects(editor.open('session', 'local', dir, 'binary'), /двоичные/i);
  await fs.writeFile(path.join(dir, 'mixed'), 'a\r\nb\n'); await assert.rejects(editor.open('session', 'local', dir, 'mixed'), /смешанные/i);
  await fs.writeFile(path.join(dir, 'large'), Buffer.alloc(LIMIT + 1, 65)); await assert.rejects(editor.open('session', 'local', dir, 'large'), /2 МиБ/);
  await assert.rejects(editor.open('session', 'local', dir, '../escape'), /имя файла/i);
  opened = await editor.open('session', 'local', dir, 'notes.txt'); editor.reset(); await assert.rejects(editor.save('session', opened.token, 'new'), /устарел/i);
});

test('lock transition blocks unstarted edits but does not interrupt a write already in progress',async()=>{
 let content=Buffer.from('before'),held=null,pause=false,writes=0,authorized=true,lockOnWrite=false;
 const attrs=()=>({size:content.length,mtime:100,mode:0o100644,uid:0,gid:0,isFile:()=>true});
 const sftp={
  lstat(_f,cb){cb(null,attrs());},open(_f,_flags,cb){cb(null,Buffer.from('h'));},fstat(_h,cb){cb(null,attrs());},close(_h,cb){cb();},
  read(_h,buffer,_off,length,pos,cb){const run=()=>{const n=Math.min(length,Math.max(0,content.length-pos));content.copy(buffer,0,pos,pos+n);cb(null,n);};if(pause){pause=false;held=run;}else run();},
  write(_h,buffer,off,len,pos,cb){writes++;const next=Buffer.alloc(Math.max(content.length,pos+len));content.copy(next);buffer.copy(next,pos,off,off+len);content=next;if(lockOnWrite)authorized=false;cb();},
  fsetstat(_h,value,cb){const next=Buffer.alloc(value.size);content.copy(next);content=next;cb();},
 };
 const state={busy:false,sftp},editor=createSftpEditor({getState:()=>state,isCurrent:()=>true});
 let opened=await editor.open('id','remote','/','file');pause=true;
 const pending=editor.save('id',opened.token,'changed',()=>authorized);await new Promise(setImmediate);assert.equal(typeof held,'function');authorized=false;held();
 await assert.rejects(pending,/блокировки изменилось/);assert.equal(content.toString(),'before');assert.equal(writes,0);
 authorized=true;opened=await editor.open('id','remote','/','file');pause=true;
 const truncation=editor.save('id',opened.token,'',()=>authorized);await new Promise(setImmediate);authorized=false;held();
 await assert.rejects(truncation,/блокировки изменилось/);assert.equal(content.toString(),'before');assert.equal(writes,0);
 authorized=true;opened=await editor.open('id','remote','/','file');lockOnWrite=true;
 const replacement='x'.repeat(40000);assert.deepEqual(await editor.save('id',opened.token,replacement,()=>authorized),{ok:true});
 assert.equal(authorized,false);assert.ok(writes>=2);assert.equal(content.toString(),replacement);
});
