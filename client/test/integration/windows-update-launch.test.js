'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs/promises');const os=require('node:os');const path=require('node:path');
const {createWindowsUpdateLauncher}=require('../../windows-update-launcher');
test('Windows launcher starts a real executable through RunAs', {timeout:30000,skip:process.platform!=='win32'||!process.env.RDP_UPDATE_TEST_EXE},async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"rdp update's test "));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const executable=path.join(dir,'installer.exe');const marker=path.join(dir,'launched');
  await fs.copyFile(process.env.RDP_UPDATE_TEST_EXE,executable);
  process.env.RDP_UPDATE_TEST_MARKER=marker;t.after(()=>delete process.env.RDP_UPDATE_TEST_MARKER);
  const launch=createWindowsUpdateLauncher();assert.equal(await launch(executable),'');
  let seen=false;for(let i=0;i<50;i++){try{await fs.stat(marker);seen=true;break;}catch(e){if(e.code!=='ENOENT')throw e;await new Promise(resolve=>setTimeout(resolve,100));}}
  assert.equal(seen,true,'launched executable did not write its marker');
  await fs.rm(executable);await assert.rejects(launch(executable),/отсутствует/);
});
