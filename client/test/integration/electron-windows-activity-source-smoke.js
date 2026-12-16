'use strict';
// Disposable Windows CI only. Exercises helper startup, heartbeat and failure
// with a real Electron window and experimental idle composition. Time is
// advanced artificially; physical input and production lock are not tested.
const {app,BrowserWindow,powerMonitor}=require('electron');
const assert=require('node:assert/strict'),fs=require('node:fs');
const {spawn}=require('node:child_process');
const {createApplicationIdleController}=require('../../application-idle-controller');
const {createWindowsActivitySource}=require('../../windows-activity-source');
let win,child,controller;const timeout=setTimeout(()=>{console.error('Activity helper smoke timed out');app.exit(1);},20000);
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitFor(fn,label){const until=Date.now()+10000;while(Date.now()<until){if(fn())return;await delay(50);}throw Error('Timed out: '+label);}
async function run(){
 assert.equal(process.platform,'win32');assert.ok(process.env.CI && process.env.RUNNER_TEMP && fs.existsSync(process.env.RDP_IDLE_HOOK_FIXTURE || '') && fs.existsSync(process.env.RDP_IDLE_INJECTION_FIXTURE || ''));
 await app.whenReady();win=new BrowserWindow({show:true,width:320,height:240,webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true}});await win.loadURL('data:text/html,<p>fixture</p>');
 const raw=win.getNativeWindowHandle(),handle=(raw.length===8?raw.readBigUInt64LE():BigInt(raw.readUInt32LE())).toString();
 let ready=false,heartbeat=false,output='';
 const input=createWindowsActivitySource({executable:process.env.RDP_IDLE_HOOK_FIXTURE,handle,spawnProcess:(...args)=>{
  child=spawn(...args);child.stdout.on('data',data=>{output+=data.toString();ready=output.includes('READY\n');heartbeat=output.includes('ALIVE\n');});return child;
 }});
 let time=0;const reasons=[];
 controller=createApplicationIdleController({powerMonitor,startInput:input,now:()=>time,onLock:reason=>{reasons.push(reason);win.hide();}});controller.start(15);
 try { await waitFor(()=>ready && heartbeat,'native hook startup and heartbeat'); }
 catch(error) { error.message+=`; output=${JSON.stringify(output)}; exit=${child?.exitCode}; signal=${child?.signalCode}`; throw error; }
 // Independent low-level hook proves the synthetic F24 event really arrived
 // with LLKHF_INJECTED while this exact Electron window was foreground.
 win.focus();await delay(200);
 const before=output,heartbeats=before.split('ALIVE\n').length-1;
 const injection=spawn(process.env.RDP_IDLE_INJECTION_FIXTURE,[handle],{windowsHide:true,stdio:['ignore','pipe','pipe']});
 let injectionOutput='';injection.stdout.on('data',data=>{injectionOutput+=data.toString();});injection.stderr.on('data',data=>{injectionOutput+=data.toString();});
 const code=await new Promise((resolve,reject)=>{injection.on('error',reject);injection.on('close',resolve);});
 assert.equal(code,0,`injection observer failed: ${injectionOutput}`);assert.match(injectionOutput,/OBSERVED_INJECTED_KEY/);
 await waitFor(()=>output.split('ALIVE\n').length-1>=heartbeats+2,'heartbeats after injected input');
 assert.equal(output.slice(before.length).includes('ACTIVITY\n'),false,'injected input must not reset inactivity');
 time=899999;controller.check();assert.equal(controller.isLocked(),false);
 time=900000;controller.check();assert.equal(controller.isLocked(),true);assert.deepEqual(reasons,['idle']);assert.equal(win.isVisible(),false);
 // Fixture-only reset, not a test of password proof or production unlock.
 assert.equal(controller.unlock(),true);win.show();assert.equal(win.isVisible(),true);
 child.kill();await waitFor(()=>controller.isLocked(),'native hook failure detection');
 assert.deepEqual(reasons,['idle','idle-unavailable']);assert.equal(win.isVisible(),false);
 assert.throws(()=>controller.unlock(),/unavailable/);
 console.log('Real Windows helper and experimental idle composition: heartbeat, simulated deadline and process failure, injected key rejected; no physical input or password proof tested');
}
run().then(()=>{clearTimeout(timeout);controller?.stop();win?.destroy();app.exit(0);},error=>{console.error(error);clearTimeout(timeout);try{controller?.stop();}catch{}try{win?.destroy();}catch{}app.exit(1);});
