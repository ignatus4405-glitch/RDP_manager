'use strict';
// Windows-only smoke: establish that each actual OS dialog is visible in the
// helper, then lock, wait for process exit and verify the cancelled result.
// This does not test packaged binaries, production activation or real RDP.
const {app, BrowserWindow} = require('electron');
const {spawn, execFile} = require('node:child_process');
const {promisify} = require('node:util');
const path = require('node:path'), assert = require('node:assert/strict');
const {createIsolatedDialog} = require('../../isolated-dialog');
const {createNativeDialogGuard} = require('../../native-dialog-guard');
const execute = promisify(execFile), helper = path.join(__dirname, 'windows-dialog-visible.ps1');
const deadline = setTimeout(() => { console.error('Dialog smoke timed out'); app.exit(1); }, 120000);
let parent, currentChild, childOutput='', visibilityError='';
async function visible(pid,title) {
  try { await execute('powershell.exe',['-NoProfile','-NonInteractive','-File',helper,'-ProcessId',String(pid),'-Title',title],{timeout:5000,windowsHide:true}); return true; }
  catch (error) { visibilityError = (String(error.stdout || '') + String(error.stderr || '')).slice(-4000); return false; }
}
async function run() {
  assert.equal(process.platform,'win32');
  await app.whenReady();
  parent = new BrowserWindow({width:480,height:320,show:true,webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true}});
  const backend=createIsolatedDialog({spawnProcess:(exe,args,options)=>{ currentChild=spawn(exe,args,{...options,stdio:['ignore','pipe','pipe','ipc']}); for (const stream of [currentChild.stdout,currentChild.stderr]) stream.on('data', chunk => { childOutput=(childOutput+chunk).slice(-8000); }); return currentChild; }});
  const guard=createNativeDialogGuard(backend);
  for (const [method,options] of [
    ['showOpenDialog',{title:'RDP Manager Test Open',properties:['openFile']}],
    ['showSaveDialog',{title:'RDP Manager Test Save',defaultPath:'example.txt'}],
    ['showMessageBox',{title:'RDP Manager Test Message',message:'Test',buttons:['Отмена','OK'],cancelId:0}],
    ['showPrompt',{title:'Ввод на веб-сайте',message:'Test',defaultValue:'fixture value'}],
  ]) {
    guard.unlock(); childOutput=''; visibilityError=''; const pending=guard[method](parent,options), child=currentChild;
    assert.ok(child?.pid); let found=false;
    for (let n=0;n<15 && !found;n++) { found=await visible(child.pid,options.title); if(!found) await new Promise(r=>setTimeout(r,350)); }
    assert.ok(found,`${method}: native dialog did not become visible in helper; child exit=${child.exitCode} signal=${child.signalCode}; output=${childOutput}; visibility error=${visibilityError}`);
    assert.equal(parent.isEnabled(),false); guard.lock();
    const result=await pending;
    assert.equal(guard.activeCount(),0);assert.equal(parent.isEnabled(),true);
    assert.equal(await visible(child.pid,options.title),false);
    if (method==='showMessageBox') assert.equal(result.response,0); else assert.equal(result.canceled,true);
  }
  guard.unlock();const pending=guard.showPrompt(parent,{title:'Ввод на веб-сайте',message:'Test',defaultValue:'fixture value'}), promptChild=currentChild;
  await new Promise(r=>setTimeout(r,250));let found=false;
  for(let n=0;n<15&&!found;n++){found=await visible(promptChild.pid,'Ввод на веб-сайте');if(!found)await new Promise(r=>setTimeout(r,350));}
  assert.ok(found,'prompt window not visible');
  await execute('powershell.exe',['-NoProfile','-NonInteractive','-STA','-File',path.join(__dirname,'windows-dialog-submit.ps1'),'-ProcessId',String(promptChild.pid),'-Title','Ввод на веб-сайте'],{timeout:10000,windowsHide:true});
  assert.deepEqual(await pending,{canceled:false,value:'fixture value'});
  console.log('Windows native dialog process cancellation and sandboxed prompt smoke passed');
}
run().then(()=>{clearTimeout(deadline);parent?.destroy();app.exit(0);},error=>{console.error(error);clearTimeout(deadline);currentChild?.kill();parent?.destroy();app.exit(1);});
