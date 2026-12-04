'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const runFile = promisify(execFile);

// Do not accept a renderer-provided path: this is only called with the updater's
// downloadedFile. UAC must be accepted and Start-Process must return before quit.
function createWindowsUpdateLauncher({ stat = fs.stat, run = runFile, systemRoot = process.env.SystemRoot } = {}) {
  return async function launch(file) {
    if (typeof file !== 'string' || !path.win32.isAbsolute(file) || path.win32.extname(file).toLowerCase() !== '.exe' || /[\x00-\x1f]/.test(file)) throw new Error('Некорректный путь загруженного установщика.');
    let info;
    try { info = await stat(file); } catch (err) {
      if (err.code === 'ENOENT') { const missing = new Error('Загруженный установщик отсутствует. Проверьте обновления ещё раз или скачайте установщик со страницы релиза.'); missing.code = 'ERR_UPDATE_FILE_MISSING'; throw missing; }
      throw new Error('Не удалось проверить загруженный установщик. Проверьте доступ к файлу.');
    }
    if (!info.isFile()) throw new Error('Загруженный установщик не является файлом.');
    if (typeof systemRoot !== 'string' || !path.win32.isAbsolute(systemRoot) || /[\x00-\x1f]/.test(systemRoot)) throw new Error('Не найден системный каталог Windows.');
    const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    // Encode a literal; no command-line shell, environment variable or renderer
    // substitution. Single quotes are doubled according to PowerShell syntax.
    const literal = file.replace(/'/g, "''");
    const script = `$ErrorActionPreference='Stop'; try { $p=Start-Process -FilePath '${literal}' -Verb RunAs -PassThru; if ($null -eq $p) { exit 1 }; exit 0 } catch { exit 1 }`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    try { await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], { windowsHide:true, timeout:120000 }); }
    catch { throw new Error('Не удалось запустить установщик с правами администратора. Проверьте запрос UAC, доступ к файлу или откройте установщик вручную со страницы релиза.'); }
    return '';
  };
}
module.exports = { createWindowsUpdateLauncher };
