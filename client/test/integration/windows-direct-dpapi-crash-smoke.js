'use strict';
// Disposable Windows CI only. Same-user process crash, not power-loss testing.
// Uses direct DPAPI prototype independently of Electron safeStorage and the app.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {fork}=require('node:child_process');
const {createDirectDpapi}=require('../../direct-dpapi-prototype');
const digest=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const timeout=setTimeout(()=>{console.error('Direct DPAPI crash smoke timed out');process.exit(1);},30000);
let dir,writer;
async function worker(){
 const api=createDirectDpapi({executable:process.env.RDP_DIRECT_DPAPI_FIXTURE});
 const file=process.env.RDP_DIRECT_DPAPI_DATA;
 if(process.env.RDP_DIRECT_DPAPI_ROLE==='write'){
  const plain=crypto.randomBytes(64),hash=digest(plain),encrypted=await api.protect(plain);plain.fill(0);
  const fd=fs.openSync(file+'.tmp','wx',0o600);
  try{fs.writeFileSync(fd,encrypted);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  fs.renameSync(file+'.tmp',file);
  process.send({ready:true,hash});setInterval(()=>{},1000);
 }else if(process.env.RDP_DIRECT_DPAPI_ROLE==='read'){
  const encrypted=fs.readFileSync(file),plain=await api.unprotect(encrypted);
  const hash=digest(plain);plain.fill(0);process.send({hash});
  const tampered=Buffer.from(encrypted);tampered[tampered.length-1]^=1;
  try{await api.unprotect(tampered);process.send({tamperedAccepted:true});}
  catch{process.send({tamperedRejected:true});}
  process.disconnect();
 }else throw Error('Unexpected worker role');
}
function launch(role,file){
 return fork(__filename,[],{env:{...process.env,RDP_DIRECT_DPAPI_ROLE:role,RDP_DIRECT_DPAPI_DATA:file},stdio:['ignore','pipe','pipe','ipc'],windowsHide:true});
}
function message(child,predicate){return new Promise((resolve,reject)=>{
 const onMessage=value=>{if(predicate(value)){cleanup();resolve(value);}};
 const onExit=code=>{cleanup();reject(Error(`worker exited before expected message: ${code}`));};
 const onError=error=>{cleanup();reject(error);};
 function cleanup(){child.off('message',onMessage);child.off('exit',onExit);child.off('error',onError);}
 child.on('message',onMessage);child.on('exit',onExit);child.on('error',onError);
});}
async function parent(){
 assert.equal(process.platform,'win32');assert.ok(process.env.CI && process.env.RUNNER_TEMP && fs.existsSync(process.env.RDP_DIRECT_DPAPI_FIXTURE||''));
 dir=fs.mkdtempSync(path.join(process.env.RUNNER_TEMP,'direct-dpapi-'));const file=path.join(dir,'session.bin');
 writer=launch('write',file);const {hash}=await message(writer,value=>value.ready===true);
 const exited=new Promise(resolve=>writer.once('exit',resolve));writer.kill();await exited;writer=null;
 const reader=launch('read',file),messages=[];
 await new Promise((resolve,reject)=>{
  let stderr='';reader.stderr.on('data',data=>{stderr=(stderr+data.toString()).slice(-2048);});
  reader.on('message',value=>messages.push(value));reader.on('error',reject);
  reader.on('exit',code=>code===0?resolve():reject(Error(`reader failed ${code}: ${stderr}`)));
 });
 assert.ok(messages.some(value=>value.hash===hash));assert.ok(messages.some(value=>value.tamperedRejected===true));assert.equal(messages.some(value=>value.tamperedAccepted===true),false);
 console.log('Direct user DPAPI: first write readable in fresh process after forced termination; tampered ciphertext rejected; power loss not tested');
}
(async()=>{try{
 if(process.env.RDP_DIRECT_DPAPI_ROLE)await worker();else await parent();
 clearTimeout(timeout);
 }catch(error){console.error(error);clearTimeout(timeout);process.exitCode=1;}
 finally{try{writer?.kill();}catch{}try{if(dir)fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});}catch{}}
})();
