'use strict';
// electron-builder needs an x64 helper, x86 NSIS plugin and a staged server.
// Build on Windows using a locally installed MSVC toolchain; never silently
// reuse old binaries, since they may not match the current source.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const build = path.join(root, 'client', 'build');
const plugin = path.join(build, 'nsis-plugins');

function quote(value) {
  if (typeof value !== 'string' || /["\r\n%]/.test(value)) throw new Error('Путь сборки содержит неподдерживаемые символы (кавычки, перевод строки или %).');
  return `"${value}"`;
}
function run(cmd, args, cwd = root, options = {}) { execFileSync(cmd, args, { cwd, stdio: 'inherit', windowsHide: true, ...options }); }
function prepare() {
  if (process.platform !== 'win32') return;
  const vswhere = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (!fs.existsSync(vswhere)) throw new Error('Не найден vswhere.exe. Установите Visual Studio Build Tools с компонентом C++ для x86 и x64.');
  const vs = execFileSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], { encoding:'utf8', windowsHide:true }).trim();
  if (!vs) throw new Error('Не найден Visual C++ toolchain. Установите Visual Studio Build Tools с компонентом C++ для x86 и x64.');
  const vc = arch => path.join(vs, 'VC', 'Auxiliary', 'Build', `vcvars${arch}.bat`);
  if (!fs.existsSync(vc('64')) || !fs.existsSync(vc('32'))) throw new Error('Не найдены скрипты настройки компилятора Visual C++ x86/x64.');
  fs.mkdirSync(plugin, {recursive:true});
  const cpp = name => quote(path.join(root, 'client', 'windows', name));
  const out = name => quote(path.join(build, name));
  const cmd64 = `call ${quote(vc('64'))} && cl /nologo /EHsc /std:c++17 /DUNICODE /D_UNICODE ${cpp('virtual-clipboard.cpp')} ${cpp('virtual-clipboard-host.cpp')} /Fe:${out('rdp-virtual-clipboard.exe')} /link ole32.lib shell32.lib user32.lib uuid.lib crypt32.lib && cl /nologo /EHsc /std:c++17 ${cpp('rdp-layout-hook.cpp')} /Fe:${out('rdp-layout-hook.exe')} /link user32.lib`;
  const cmd32 = `call ${quote(vc('32'))} && cl /nologo /EHsc /std:c++17 /LD ${quote(path.join(root, 'client', 'installer', 'native', 'setup-bridge.cpp'))} /Fe:${quote(path.join(plugin, 'rdpsetup.dll'))}`;
  for (const command of [cmd64, cmd32]) run(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${command}"`], build, {windowsVerbatimArguments:true});
  run(process.execPath, [path.join(root, 'server', 'scripts', 'build-sea.js')]);
  run(process.execPath, [path.join(root, 'client', 'scripts', 'stage-windows-server.js')]);
}
if (require.main === module) {
  try { prepare(); } catch (error) { console.error(`Подготовка Windows-сборки не удалась: ${error.message}`); process.exitCode = 1; }
}
module.exports = {prepare, quote};
