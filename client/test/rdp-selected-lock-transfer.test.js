'use strict';
// Component integration: actual local file capability, picker adapter and
// CLIPRDR callbacks. Lock/session transitions are simulated, not Windows UI.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {createSelectedFileSource}=require('../selected-file-source');
const createPicker=require('../renderer/rdp-selected-files');
const {createRdpFileTransfer}=require('../renderer/rdp-file-transfer');
class Extension { constructor(name,value){this.name=name;this.value=value;} }

test('selected file serves the same bytes before, during and after a simulated lock',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rdpm-lock-transfer-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const filename=path.join(dir,'fixture.bin');
 const bytes=Buffer.alloc(196731);for(let i=0;i<bytes.length;i++)bytes[i]=(i*37)%251;
 await fs.writeFile(filename,bytes);
 const source=createSelectedFileSource({choosePaths:async()=>[filename]});
 let revision=1,locked=false;
 const bridge={chooseFiles:()=>source.choose(),readSelectedFile:(id,offset,size)=>source.read(id,offset,size)};
 const callbacks={},sent=[],session={invokeExtension:ext=>sent.push(ext)};
 const transfer=createRdpFileTransfer({getSession:()=>session,Extension,onStatus:()=>{}});
 transfer.setup({extension:ext=>{callbacks[ext.name]=ext.value;}});
 const active={attempt:1,session,transfer};
 const pick=createPicker({bridge,lockInteraction:{revision:async()=>locked?null:revision},getActive:()=>active,readClipboard:async()=>'',onSelected:(_a,files)=>transfer.offer(files),onError:e=>{throw e;}});
 await pick();assert.equal(sent[0].name,'initiate_file_copy');
 async function read(id,start,size){
  await callbacks.file_contents_request_callback({streamId:id,index:0,flags:2,position:start,size});
  const response=sent.at(-1);assert.equal(response.name,'submit_file_contents');assert.equal(response.value.stream_id,id);assert.equal(response.value.is_error,false);return Buffer.from(response.value.data);
 }
 const first=await read(1,0,65536);
 locked=true;revision++;const middle=await read(2,65536,65536);
 locked=false;revision++;const last=await read(3,131072,bytes.length-131072);
 assert.deepEqual(Buffer.concat([first,middle,last]),bytes);
 source.reset();await readFailure();
 async function readFailure(){
  await callbacks.file_contents_request_callback({streamId:4,index:0,flags:2,position:0,size:1});
  assert.equal(sent.at(-1).value.is_error,true);
 }
});
