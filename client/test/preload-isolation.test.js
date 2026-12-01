'use strict';
const {test} = require('node:test'); const assert = require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), vm=require('node:vm');
function load(file) {
  const calls=[], listeners=new Map(); let bridge;
  const ipcRenderer={invoke:(...args)=>{calls.push(args);return Promise.resolve();},send:(...args)=>calls.push(args),on:(name,fn)=>listeners.set(name,fn),removeListener:(name,fn)=>{if(listeners.get(name)===fn)listeners.delete(name);}};
  const electron={ipcRenderer,contextBridge:{exposeInMainWorld:(key,value)=>{assert.equal(key,'rdpManager');bridge=value;}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..',file),'utf8'),{require:(name)=>{assert.equal(name,'electron');return electron;},process:{platform:'win32'}});
  return {bridge,calls,listeners};
}
test('client preload does not expose Windows service management', async()=>{
  const {bridge,calls}=load('preload.js'); assert.equal(bridge.server,undefined);
  assert.ok(bridge.ssh && bridge.fileTransfer && bridge.webApp && bridge.localCredentials);
  await bridge.updates.check(); assert.deepEqual(calls[0],['update-check']);
});
test('manager preload exposes only service, update, and version APIs', async()=>{
  const {bridge,calls,listeners}=load('preload-server-manager.js');
  assert.deepEqual(Object.keys(bridge).sort(),['server','updates','version']);
  assert.equal(bridge.launch,undefined);assert.equal(bridge.ssh,undefined);assert.equal(bridge.fileTransfer,undefined);assert.equal(bridge.webApp,undefined);
  await bridge.server.action('start'); await bridge.version(); await bridge.updates.check();
  assert.deepEqual(calls.map(c=>c[0]),['server-manager-action','app-version','update-check']);
  let received;const unsubscribe=bridge.server.onToast(msg=>{received=msg;});listeners.get('server-manager-toast')({},'ready');assert.equal(received,'ready');unsubscribe();assert.equal(listeners.size,0);
});
