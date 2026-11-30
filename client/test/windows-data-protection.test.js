'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../installer');
const script = fs.readFileSync(path.join(root, 'installer.nsh'), 'utf8').replace(/\r\n/g, '\n');
const windows = process.platform === 'win32';
function run(file, env) {
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, file)], {
    env: {...process.env, ...env}, encoding: 'utf8', timeout: 60000,
  });
}

test('removal keeps data and declines unverified recursive deletion', () => {
  const uninstall = script.slice(script.indexOf('!macro customUnInstall'));
  assert.doesNotMatch(uninstall, /Delete "\$RdpDataDirectory\\(?:rdp-manager\.db|secret\.key)/);
  assert.doesNotMatch(uninstall, /MB_YESNO/);
  assert.match(uninstall, /RdpRemovalSafety/);
  assert.match(uninstall, /GetOptions.*--delete-app-data[\s\S]*?Abort/);
  assert.match(uninstall, /!macro customRemoveFiles[\s\S]*?\$RdpRemovalSafety == "SAFE"[\s\S]*?RMDir \/r "\$INSTDIR"/);
  assert.match(script.slice(script.indexOf('!macro customInit'), script.indexOf('!macro customPageAfterChangeDir')), /check-removal-safety\.ps1/);
});

test('path preflight refuses overlap and reparse points, allows separate fixed directories', {skip: !windows}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-remove-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const install = path.join(dir, 'app'); const data = path.join(dir, 'app-data');
  fs.mkdirSync(install); fs.mkdirSync(data); fs.writeFileSync(path.join(data, 'rdp-manager.db'), 'test-data');
  const check = (app, db) => {
    const result = run('check-removal-safety.ps1', {RDP_INSTALL_DIR:app, RDP_INSTALL_DATA:db});
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  assert.equal(check(install, data), 'SAFE');
  const serviceDir = path.join(install, 'server'); fs.mkdirSync(serviceDir);
  const xml = path.join(serviceDir, 'RDPManagerServer.xml');
  const safeXmlPath = data.replace(/&/g, '&amp;');
  fs.writeFileSync(xml, `<service><env name="RDP_MANAGER_DATA" value="${safeXmlPath}" /></service>`);
  assert.equal(check(install, data), 'SAFE');
  fs.writeFileSync(xml, `<service><env name="RDP_MANAGER_DATA" value="${install}\\data" /></service>`);
  assert.equal(check(install, data), 'KEEP');
  fs.writeFileSync(xml, '<broken>');
  assert.equal(check(install, data), 'KEEP');
  fs.writeFileSync(xml, `<service><env name="RDP_MANAGER_DATA" value="${safeXmlPath}" /><env name="RDP_MANAGER_DATA" value="${safeXmlPath}" /></service>`);
  assert.equal(check(install, data), 'KEEP');
  fs.unlinkSync(xml);
  const wrapper = path.join(serviceDir, 'RDPManagerServer.exe'); fs.writeFileSync(wrapper, 'test');
  assert.equal(check(install, data), 'KEEP');
  fs.unlinkSync(wrapper);
  assert.equal(check(install, path.join(install, 'data')), 'KEEP');
  assert.equal(check(install, dir), 'KEEP');
  assert.equal(check(install, install), 'KEEP');
  const alias = path.join(dir, 'alias'); fs.symlinkSync(install, alias, 'junction');
  assert.equal(check(install, path.join(alias, 'data')), 'KEEP');
  fs.symlinkSync(data, path.join(install, 'linked'), 'junction');
  assert.equal(check(install, data), 'KEEP');
  assert.equal(fs.readFileSync(path.join(data, 'rdp-manager.db'), 'utf8'), 'test-data');
});

test('new Windows data directory gets protected ACL; existing ACL stays unchanged', {skip: !windows}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-acl-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const target = path.join(dir, 'new data');
  let result = run('prepare-data-directory.ps1', {RDP_INSTALL_DATA:target});
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), 'PROTECTED');
  const acl = p => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-Acl -LiteralPath $env:CHECK_PATH).Sddl'], {env:{...process.env, CHECK_PATH:p}, encoding:'utf8'}).stdout.trim();
  const before = acl(target); assert.ok(before);
  result = run('prepare-data-directory.ps1', {RDP_INSTALL_DATA:target});
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), 'EXISTING');
  assert.equal(acl(target), before);
  const existing = path.join(dir, 'existing'); fs.mkdirSync(existing);
  const oldAcl = acl(existing); assert.ok(oldAcl);
  result = run('prepare-data-directory.ps1', {RDP_INSTALL_DATA:existing});
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), 'EXISTING');
  assert.equal(acl(existing), oldAcl);
});

test('legacy compatibility changes only the exact known helper', {skip: !windows}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-helper-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const tools = path.join(dir, 'tools'); const install = path.join(dir, 'app');
  fs.mkdirSync(tools); fs.mkdirSync(path.join(install, 'server'), {recursive:true});
  for (const name of ['upgrade-service-helper.ps1', 'prepare-server-service-legacy.ps1']) fs.copyFileSync(path.join(root, name), path.join(tools, name));
  fs.copyFileSync(path.join(root, 'prepare-server-service.ps1'), path.join(tools, 'prepare-server-service-fixed.ps1'));
  const target = path.join(install, 'server', 'prepare-server-service.ps1');
  const legacy = fs.readFileSync(path.join(root, 'prepare-server-service-legacy.ps1'), 'utf8');
  fs.writeFileSync(target, legacy.replace(/\r?\n/g, '\r\n'));
  const execute = () => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(tools, 'upgrade-service-helper.ps1')], {env:{...process.env, RDP_INSTALL_DIR:install}, encoding:'utf8'});
  let result = execute(); assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(path.join(root, 'prepare-server-service.ps1'), 'utf8'));
  fs.writeFileSync(target, '# custom administrator script\n');
  result = execute(); assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(target, 'utf8'), '# custom administrator script\n');
});
