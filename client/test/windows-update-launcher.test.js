'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const {createWindowsUpdateLauncher}=require('../windows-update-launcher');
const file="C:\\Users\\Example's User\\AppData\\Local\\pending\\update.exe";
test('launcher requests elevation for the exact updater file without a command shell',async()=>{
  let called;const launcher=createWindowsUpdateLauncher({systemRoot:'C:\\Windows',stat:async f=>{assert.equal(f,file);return {isFile:()=>true};},run:async(...args)=>{called=args;}});
  assert.equal(await launcher(file),'');assert.equal(called[0],'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  const command=Buffer.from(called[1].at(-1),'base64').toString('utf16le');
  assert.ok(command.includes("Example''s User"));assert.ok(command.includes('-Verb RunAs -PassThru'));assert.equal(called[2].shell,undefined);
});
test('launcher refuses invalid or missing files and reports UAC errors without leaking paths',async()=>{
  let count=0;const stat=async()=>{count++;throw Object.assign(new Error('private'),{code:'ENOENT'});};
  const launch=createWindowsUpdateLauncher({systemRoot:'C:\\Windows',stat});
  for(const bad of ['not-absolute.exe','C:\\a.cmd','C:\\a.exe\n',null]) await assert.rejects(launch(bad),/Некорректный/);
  assert.equal(count,0);await assert.rejects(launch(file),/отсутствует/);
  const denied=createWindowsUpdateLauncher({systemRoot:'C:\\Windows',stat:async()=>({isFile:()=>true}),run:async()=>{throw new Error(file);}});
  await assert.rejects(denied(file),err=>/UAC/.test(err.message)&&!err.message.includes(file));
});
