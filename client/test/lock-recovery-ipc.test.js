'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {registerRecoveryIpc}=require('../lock-recovery-ipc');
test('recovery IPC requires a trusted unlocked main frame, and disabled service never fabricates proof',async()=>{
 const handlers=new Map(), valid={}, calls=[];let service=null,locked=false;
 registerRecoveryIpc({ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},getService:()=>service,requireInteractiveClient:event=>{if(event!==valid)throw Error('foreign');if(locked)throw Error('locked');}});
 for(const handler of handlers.values())await assert.rejects(async()=>handler({}),/foreign/);
 assert.deepEqual(handlers.get('lock-recovery-status')(valid),{enabled:false});assert.equal(handlers.get('lock-recovery-bind')(valid,'server','token'),false);assert.equal(handlers.get('lock-recovery-confirm-password')(valid,'pass'),false);
 service={arm:()=>({armed:true,restoreAllowed:false}),bind:async(...args)=>{calls.push(args);return true;},verifyAndClear:async pass=>{calls.push(pass);return false;}};
 assert.deepEqual(handlers.get('lock-recovery-status')(valid),{enabled:true,armed:true,restoreAllowed:false,lockEnabled:false});
 assert.equal(await handlers.get('lock-recovery-bind')(valid,'server','token'),true);assert.equal(await handlers.get('lock-recovery-confirm-password')(valid,'wrong'),false);assert.equal(calls.length,2);
 locked=true;for(const handler of handlers.values())await assert.rejects(async()=>handler(valid),/locked/);
});
