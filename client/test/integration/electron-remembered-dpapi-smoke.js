'use strict';
// Windows smoke for actual Electron safeStorage/DPAPI, across separate
// processes in the same Windows account. Fixture tokens are not real secrets.
const {app, safeStorage} = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {execFile} = require('node:child_process'), {promisify} = require('node:util');
const assert = require('node:assert/strict');
const {createRememberedSessionStore} = require('../../remembered-session-store');
const directory = process.env.RDP_DPAPI_TEST_DIR;
const mode = process.env.RDP_DPAPI_TEST_MODE;
const scope = {server:'https://dpapi-test.invalid',userId:21,userName:'fixture-user'};
const first = {sessionId:'a'.repeat(43),refreshToken:'b'.repeat(43),expiresAt:4102444800000};
const second = {sessionId:'c'.repeat(43),refreshToken:'d'.repeat(43),expiresAt:4102444800000};
const timeout = setTimeout(() => { console.error('DPAPI smoke timed out'); app.exit(1); }, 60000);
async function worker() {
  assert.equal(process.platform, 'win32');
  assert.ok(directory && (mode === 'write' || mode === 'read'));
  // Both launches must use the same app profile, just as the installed client does.
  const profile=path.join(directory,'profile'); fs.mkdirSync(profile,{recursive:true});
  app.setPath('userData',profile);
  app.setPath('sessionData',profile);
  await app.whenReady();
  assert.equal(safeStorage.isEncryptionAvailable(),true,'Windows safeStorage is unavailable');
  const credentials=path.join(directory,'credentials');
  const store=createRememberedSessionStore({safeStorage,directory:credentials});
  if (mode === 'write') {
    await store.put(scope,first);
    const files=fs.readdirSync(credentials).filter(file=>file.endsWith('.dat'));
    assert.equal(files.length,1);
    const bytes=fs.readFileSync(path.join(credentials,files[0]));
    assert.equal(bytes.includes(Buffer.from(first.refreshToken)),false);
    assert.equal(bytes.includes(Buffer.from(scope.userName)),false);
  } else {
    assert.deepEqual(await store.get(scope),first);
    assert.equal(await store.get({...scope,userId:22}),null);
    await store.put(scope,second);
    assert.equal(await store.removeIfSession(scope,first.sessionId),false);
    assert.deepEqual(await store.get(scope),second);
    assert.equal(await store.removeIfSession(scope,second.sessionId),true);
    assert.equal(await store.get(scope),null);
  }
}
async function main() {
  assert.equal(process.platform,'win32');
  if (mode) return worker();
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'rdpm-dpapi-test-'));
  try {
    for (const phase of ['write','read']) {
      const env={...process.env,RDP_DPAPI_TEST_MODE:phase,RDP_DPAPI_TEST_DIR:temp}; delete env.ELECTRON_RUN_AS_NODE;
      await promisify(execFile)(process.execPath,[__filename],{env,timeout:45000,windowsHide:true});
    }
    console.log('Windows DPAPI remembered session persisted across separate Electron processes');
  } finally { fs.rmSync(temp,{recursive:true,force:true,maxRetries:8,retryDelay:250}); }
}
main().then(()=>{clearTimeout(timeout);app.exit(0);},error=>{console.error(error);clearTimeout(timeout);app.exit(1);});
