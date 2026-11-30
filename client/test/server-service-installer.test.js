'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');

const script = fs.readFileSync(path.join(__dirname, '../installer/installer.nsh'), 'utf8').replace(/\r\n/g, '\n');
test('installer checks and stops an existing service before replacing its executable', () => {
  const prepare = script.indexOf('nsExec::ExecToStack', script.indexOf('prepare-server-service.ps1'));
  const overwrite = script.indexOf('File "${RDP_SERVER_PAYLOAD}\\rdp-manager-server.exe"');
  const registration = script.indexOf('register-server-service.ps1"\'');
  assert.ok(prepare >= 0 && prepare < overwrite && registration > overwrite);
});

for (const file of ['prepare-server-service.ps1', 'register-server-service.ps1', 'remove-server-service.ps1']) {
  test(`${file} rejects another service with the same name`, { skip: process.platform !== 'win32' }, () => {
    const target = path.join(__dirname, '../installer', file).replace(/'/g, "''");
    const mock = `function Get-CimInstance { [pscustomobject]@{ PathName = 'C:\\Other\\foreign-service.exe' } }; function Get-ItemProperty { $null }; $env:RDP_INSTALL_DIR = 'C:\\RDP-Manager-Test'; & '${target}'`;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', mock], { encoding: 'utf8' });
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /different service/i);
  });
}

test('register script retains a service registered to the expected path', { skip: process.platform !== 'win32' }, () => {
  const target = path.join(__dirname, '../installer/register-server-service.ps1').replace(/'/g, "''");
  const mock = `function Get-CimInstance { [pscustomobject]@{ PathName = '"C:\\RDP-Manager-Test\\server\\RDPManagerServer.exe"' } }; function Get-ItemProperty { $null }; $env:RDP_INSTALL_DIR = 'C:\\RDP-Manager-Test'; & '${target}'`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', mock], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('prepare waits for a deletion-marked service without changing other services', { skip: process.platform !== 'win32' }, () => {
  const target = path.join(__dirname, '../installer/prepare-server-service.ps1').replace(/'/g, "''");
  const mock = `function Get-ItemProperty { [pscustomobject]@{ DeleteFlag = 1 } }; function Start-Sleep {}; function Get-CimInstance { throw 'unexpected service query' }; $env:RDP_INSTALL_DIR = 'C:\\RDP-Manager-Test'; & '${target}'`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', mock], { encoding: 'utf8' });
  assert.notEqual(result.status, 0); assert.match(result.stderr, /marked for deletion/i); assert.doesNotMatch(result.stderr, /unexpected service query/i);
});

test('upgrades retain service registration; component removal remains explicit', () => {
  const uninstall = script.slice(script.indexOf('!macro customUnInstall'));
  const upgrade = uninstall.slice(uninstall.indexOf('${If} ${isUpdated}'), uninstall.indexOf('${ElseIfNot} ${isUpdated}'));
  assert.match(upgrade, /prepare-server-service\.ps1/);
  assert.doesNotMatch(upgrade, /RDPManagerServer\.exe" uninstall/);
  assert.match(uninstall.slice(uninstall.indexOf('${ElseIfNot} ${isUpdated}')), /RDPManagerServer\.exe" uninstall/);
  assert.match(script, /remove-server-service\.ps1/);
});

test('native installer page and stdin bridge initialise after migration and before service registration', () => {
  const status = script.indexOf('rdpsetup::Run "--initial-setup-status"');
  const provision = script.indexOf('rdpsetup::Run "--initial-setup-raw"');
  const migration = script.indexOf('CopyFiles /SILENT "$RdpPreviousDataDirectory\\*.*"');
  const registration = script.indexOf('-File "$PLUGINSDIR\\register-server-service.ps1"');
  assert.ok(migration < status && status < provision && provision < registration);
  assert.match(script, /Page custom RdpPasswordPageCreate RdpPasswordPageLeave/);
  assert.match(script, /NSD_CreatePassword/g);
  assert.match(script, /StrCmpS \$RdpAdminPassword \$0/);
  assert.match(script.slice(status, registration), /StrCpy \$RdpAdminPassword ""/);
  assert.doesNotMatch(script.slice(status, registration), /initial-server-setup\.ps1/);
  const native = fs.readFileSync(path.join(__dirname, '../installer/native/setup-bridge.cpp'), 'utf8');
  assert.match(native, /CreatePipe/); assert.match(native, /PROC_THREAD_ATTRIBUTE_HANDLE_LIST/);
  assert.match(native, /WriteFile\(writer\.value/); assert.match(native, /WaitForSingleObject\(process\.value, 60000\)/);
  assert.doesNotMatch(native, /command\s*=.*password/);
});

test('Windows setup PowerShell script parses on Windows PowerShell', { skip: process.platform !== 'win32' }, () => {
  const target = path.join(__dirname, '../installer/initial-server-setup.ps1').replace(/'/g, "''");
  const bridge = path.join(__dirname, '../installer/setup-process.ps1').replace(/'/g, "''");
  const command = `foreach ($file in @('${target}', '${bridge}')) { $errors = $null; $tokens = $null; [System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors) | Out-Null; if ($errors.Count) { $errors | Out-String | Write-Error; exit 1 } }`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {encoding:'utf8'});
  assert.equal(result.status, 0, result.stdout + result.stderr);
});


test('electron-builder uses the persisted installer sources', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
  assert.equal(config.build.nsis.include, 'installer/installer.nsh');
  assert.match(script, /!addplugindir .*nsis-plugins/);
});

test('installer shows fixed diagnostic stages without printing child output or credentials', () => {
  const custom = script.slice(script.indexOf('!macro customInstall\n'), script.indexOf('!macro customUnInstall'));
  assert.match(script, /!macro customHeader[\s\S]*?ShowInstDetails show[\s\S]*?!macroend/);
  assert.match(custom, /SetDetailsView show/);
  for (const marker of ['Начало настройки компонентов', 'Проверка и перенос старого сервера', 'Проверка и остановка службы', 'Копирование файлов серверного компонента', 'Проверка первоначальной настройки базы', 'Первоначальная настройка администратора', 'Регистрация службы сервера', 'брандмауэра и запуск службы']) {
    assert.ok(custom.includes(marker), marker);
  }
  const stages = [...custom.matchAll(/!insertmacro RdpInstallStage "([^"]+)"/g)].map(m => m[1]);
  assert.ok(stages.length >= 8);
  assert.ok(stages.every(stage => !stage.includes('$') && !stage.includes('пароль:')));
  const logger = script.slice(script.indexOf('!macro RdpInstallStage'), script.indexOf('!macro customInstall\n'));
  assert.match(logger, /SetDetailsPrint both/); assert.match(logger, /SetDetailsPrint none/);
  assert.doesNotMatch(logger, /FileOpen|FileWrite|Exec/);
});
