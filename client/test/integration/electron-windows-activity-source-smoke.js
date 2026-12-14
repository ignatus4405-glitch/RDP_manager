'use strict';
// Disposable Windows CI only. Exercises helper startup, heartbeat and failure
// with a real Electron window. It does not simulate physical user input.
const {app,BrowserWindow}=require('electron');
const assert=require('node:assert/strict'),fs=require('node:fs');
const {spawn}=require('node:child_process');
const {createApplicationIdleTracker}=require('../../application-idle-tracker');
const {createWindowsActivitySource}=require('../../windows-activity-source');
let win,child,tracker;const timeout=setTimeout(()=>{console.error('Activity helper smoke timed out');app.exit(1);},20000);
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitFor(fn,label){const until=Date.now()+10000;while(Date.now()<until){if(fn())return;await delay(50);}throw Error('Timed out: '+label);}
async function run(){
 assert.equal(process.platform,'win32');assert.ok(process.env.CI && process.env.RUNNER_TEMP && fs.existsSync(process.env.RDP_IDLE_HOOK_FIXTURE || ''));
 await app.whenReady();win=new BrowserWindow({show:true,width:320,height:240,webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true}});await win.loadURL('data:text/html,<p>fixture</p>');
 const raw=win.getNativeWindowHandle(),handle=(raw.length===8?raw.readBigUInt64LE():BigInt(raw.readUInt32LE())).toString();
 let ready=false,heartbeat=false,output='';
 const input=createWindowsActivitySource({executable:process.env.RDP_IDLE_HOOK_FIXTURE,handle,spawnProcess:(...args)=>{
  child=spawn(...args);child.stdout.on('data',data=>{output+=data.toString();ready=output.includes('READY\n');heartbeat=output.includes('ALIVE\n');});return child;
 }});
 tracker=createApplicationIdleTracker({startInput:input});tracker.start();
 try { await waitFor(()=>ready && heartbeat,'native hook startup and heartbeat'); }
 catch(error) { error.message+=`; output=${JSON.stringify(output)}; exit=${child?.exitCode}; signal=${child?.signalCode}`; throw error; }
 assert.ok(tracker.idleSeconds()>=0);
 child.kill();await waitFor(()=>{try{tracker.idleSeconds();return false;}catch{return true;}},'native hook failure detection');
 console.log('Windows activity helper started, emitted a heartbeat and failed closed after termination; physical input not tested');
}
run().then(()=>{clearTimeout(timeout);tracker?.stop();win?.destroy();app.exit(0);},error=>{console.error(error);clearTimeout(timeout);try{tracker?.stop();}catch{}try{win?.destroy();}catch{}app.exit(1);});
