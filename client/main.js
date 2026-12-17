'use strict';
/**
 * RDP Manager — главный процесс Electron.
 * Окно приложения + безопасный запуск внешних программ (mstsc / AnyDesk / RustDesk).
 */
const { app, BrowserWindow, ipcMain, shell, dialog, clipboard, ClipboardItem, safeStorage, Tray, Menu, nativeImage, Notification, net, powerMonitor } = require('electron');
const { spawn, execFile, execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { Blob } = require('node:buffer');
const { compareVersions, parseServiceStatus, readLogTail, serverPanelUrl } = require('./server-manager-utils');
const { createUpdateController } = require('./update-controller');
const { createWindowsUpdateLauncher } = require('./windows-update-launcher');
const { requireWindowFrame, protectLocalWindow, validateLaunchConnection } = require('./ipc-access');
const { createLocalCredentials } = require('./local-credentials');
const { createRememberedSessionStore } = require('./remembered-session-store');
const { createLockTokenBridge } = require('./lock-token-bridge');
const { createNativeDialogGuard } = require('./native-dialog-guard');
const { createIsolatedDialog } = require('./isolated-dialog');
const { registerLockIpc } = require('./lock-ipc');
const { registerRecoveryIpc } = require('./lock-recovery-ipc');
const { createLockRecoveryService } = require('./lock-recovery-service');
const { createLockCoordinator } = require('./lock-coordinator');
const { createWindowsApplicationIdleFactory } = require('./windows-application-idle-factory');
const { createLockedSessionExit } = require('./locked-session-exit');
const { createRdpFileWriter } = require('./rdp-file-writer');
const { createClipboardFileSource } = require('./clipboard-file-source');
const { createSelectedFileSource } = require('./selected-file-source');
const { createClipboardReceiver, clipboardFingerprint } = require('./rdp-clipboard-receiver');
const { createRichClipboard } = require('./clipboard-rich');
const { createWindowsVirtualClipboard } = require('./windows-virtual-clipboard');
const { createWindowsLayoutHook } = require('./windows-layout-hook');
const { createSshSession } = require('./ssh-session');
const { createWebAppView } = require('./web-app-view');
// Prototype uses a disposable process on Windows only in the explicit dev test.
// Packaged clients retain existing dialogs until real Windows validation.
const testWebLock = process.platform === 'win32' && !app.isPackaged && process.env.RDP_MANAGER_TEST_IDLE_LOCK === '1';
const dialogBackend = testWebLock ? createIsolatedDialog() : dialog;
const nativeDialogs = createNativeDialogGuard(dialogBackend);
const webChooser = testWebLock ? require('./web-file-chooser-prototype').createWebFileChooserPrototype : null;
const webAppView = createWebAppView(() => mainWindow, undefined, nativeDialogs, {createChooser:webChooser});
const localCredentials = createLocalCredentials({ safeStorage, directory: path.join(app.getPath('userData'), 'local-credentials') });
const rememberedSessions = createRememberedSessionStore({ safeStorage, directory: path.join(app.getPath('userData'), 'remembered-sessions') });

// electron-updater (auto-update from GitHub Releases). В dev-режиме не используется.
let autoUpdater = null;
try { ({ autoUpdater } = require('electron-updater')); } catch { autoUpdater = null; }

let mainWindow = null;
// Kept disabled until native-dialog and window-lifecycle behavior is verified.
let lockCoordinator = null;
// Recovery service remains inactive until full lifecycle integration is ready.
let lockRecoveryService = null;
let retainRecoveryOnExit = false;
// Dormant until the lock controller is integrated; only the main frame may acknowledge.
const lockTokenBridge = createLockTokenBridge({getMainWindow:() => mainWindow});
let serverManagerWindow = null;
let serverManagerTray = null;
let allowServerManagerQuit = false;
const serverManagerMode = process.argv.includes('--server-manager');
const serverManagerStartInTray = process.argv.includes('--server-manager-tray');
const fileWriter = createRdpFileWriter({
  choosePath: async (name) => {
    const result = await nativeDialogs.showSaveDialog(mainWindow, { title: 'Сохранить файл из RDP', defaultPath: String(name) });
    return result.canceled ? null : result.filePath;
  },
});
const virtualClipboardExecutable = app.isPackaged ? path.join(process.resourcesPath, 'rdp-virtual-clipboard.exe') : path.join(__dirname, 'build', 'rdp-virtual-clipboard.exe');
const windowsVirtualClipboard = createWindowsVirtualClipboard({
  executable: virtualClipboardExecutable,
  sendRequest: (request) => {
    if (!mainWindow || mainWindow.isDestroyed()) throw new Error('Окно клиента недоступно.');
    mainWindow.webContents.send('rdp-virtual-read', request);
  },
});
const layoutHookExecutable = app.isPackaged ? path.join(process.resourcesPath, 'rdp-layout-hook.exe') : path.join(__dirname, 'build', 'rdp-layout-hook.exe');
let layoutFocusToken = null;
const layoutHook = createWindowsLayoutHook({
  executable: layoutHookExecutable,
  onSwitch: () => { if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) mainWindow.webContents.send('rdp-layout-switch', layoutFocusToken); },
  onError: (error) => console.warn('RDP keyboard hook:', error.message),
});
const clipboardFileSource = createClipboardFileSource({ clipboard });
const selectedFileSource = createSelectedFileSource({choosePaths:async () => {
  const result = await nativeDialogs.showOpenDialog(mainWindow, {title:'Выберите файлы для отправки по RDP', properties:['openFile','multiSelections']});
  return result.canceled ? null : result.filePaths;
}});
const richClipboard = createRichClipboard({ clipboard, ClipboardItem });
const clipboardReceiver = createClipboardReceiver({ clipboard, ClipboardItem, tempDirectory: app.getPath('temp') });
const sftpClipboardDirectories = new Set();
const sshSession = createSshSession({
  emit: (event) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ssh-event', event); },
  verifyHost: async ({ host, port, fingerprint }) => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const result = await nativeDialogs.showMessageBox(mainWindow, { type: 'warning', title: 'Проверка ключа SSH-сервера', message: `Сверьте ключ сервера ${host}:${port}`, detail: `${fingerprint}\n\nСверьте отпечаток по доверенному каналу. Если он отличается или неизвестен — отмените подключение. Ключ подтверждается отдельно при каждом подключении.`, buttons: ['Отмена', 'Ключ совпадает'], defaultId: 0, cancelId: 0, noLink: true });
    return result.response === 1;
  },
  chooseUpload: async () => { const result = await nativeDialogs.showOpenDialog(mainWindow, { title: 'Выберите файл для загрузки по SFTP', properties: ['openFile'] }); return result.canceled ? null : result.filePaths[0]; },
  chooseDownload: async (name) => { const result = await nativeDialogs.showSaveDialog(mainWindow, { title: 'Сохранить файл SFTP', defaultPath: name }); return result.canceled ? null : result.filePath; },
  readClipboardFiles: async () => {
    const items = await clipboard.read();
    const item = items.find((entry) => entry.types.includes('text/uri-list'));
    if (!item) return [];
    const blob = await item.getType('text/uri-list');
    if (blob.size > 1024 * 1024) throw new Error('Список файлов в буфере слишком велик.');
    const urls = (await blob.text()).split(/\r?\n/).filter((line) => line && !line.startsWith('#'));
    if (urls.length > 128) throw new Error('За один раз можно вставить до 128 файлов.');
    return urls.map((url) => fileURLToPath(url));
  },
  confirmDelete: async ({ side, target, directory }) => (await nativeDialogs.showMessageBox(mainWindow, { type: 'warning', title: 'Удаление', message: `Удалить ${directory ? 'пустую папку' : 'объект'}?`, detail: `${side === 'local' ? 'На компьютере' : 'На сервере'}: ${target}\n\nУдаление необратимо. Непустые папки не удаляются.`, buttons: ['Отмена', 'Удалить'], defaultId: 0, cancelId: 0, noLink: true })).response === 1,
  stageFile: async (name) => {
    const dir = await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'rdpm-sftp-'));
    let retained = false;
    return { file: path.join(dir, name), keep: () => { retained = true; sftpClipboardDirectories.add(dir); }, discard: () => retained ? Promise.resolve() : fs.promises.rm(dir, { recursive: true, force: true }) };
  },
  publishFile: async (file) => { await clipboard.write([new ClipboardItem({ 'text/uri-list': new Blob([pathToFileURL(file).href + '\r\n'], { type: 'text/uri-list' }) })]); },
  localStart: app.getPath('documents'),
  confirmOverwrite: async (target, location = 'remote') => (await nativeDialogs.showMessageBox(mainWindow, { type: 'warning', title: 'Файл уже существует', message: location === 'local' ? 'Перезаписать локальный файл?' : 'Перезаписать удалённый файл?', detail: target, buttons: ['Отмена', 'Перезаписать'], defaultId: 0, cancelId: 0, noLink: true })).response === 1,
});
const SERVER_SERVICE_NAME = 'RDPManagerServer';
const GH_REPO = 'ignatus4405-glitch/RDP_manager';
const GH_RELEASES_LATEST = `https://api.github.com/repos/${GH_REPO}/releases/latest`;
const RELEASE_PAGE = `https://github.com/${GH_REPO}/releases/latest`;
const hasServerManagerLock = !serverManagerMode || app.requestSingleInstanceLock();
if (!hasServerManagerLock) app.quit();
else if (serverManagerMode) app.on('second-instance', () => { app.whenReady().then(showServerManagerWindow); });

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#0d1117',
    title: 'RDP Manager',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  protectLocalWindow(mainWindow, path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.on('blur', () => { layoutFocusToken = null; layoutHook.stop(); });
  mainWindow.on('closed', () => { webAppView.close(); sshSession.close(); layoutHook.stop(); mainWindow = null; clipboardFileSource.reset(); selectedFileSource.reset(); fileWriter.cancelAll(); clipboardReceiver.cancelAll(); windowsVirtualClipboard.clear(); });
}

function createServerManagerWindow() {
  if (serverManagerWindow && !serverManagerWindow.isDestroyed()) {
    serverManagerWindow.show();
    serverManagerWindow.focus();
    return;
  }

  serverManagerWindow = new BrowserWindow({
    width: 1040,
    height: 820,
    minWidth: 680,
    minHeight: 680,
    backgroundColor: '#0d1117',
    title: 'RDP Manager Server — Управление',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    autoHideMenuBar: true,
    show: !serverManagerStartInTray,
    webPreferences: {
      preload: path.join(__dirname, 'preload-server-manager.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  protectLocalWindow(serverManagerWindow, path.join(__dirname, 'renderer', 'server-manager.html'));
  serverManagerWindow.loadFile(path.join(__dirname, 'renderer', 'server-manager.html'));
  serverManagerWindow.on('close', (event) => {
    if (process.platform === 'win32' && !allowServerManagerQuit) {
      event.preventDefault();
      serverManagerWindow.hide();
    }
  });
  serverManagerWindow.on('closed', () => { serverManagerWindow = null; });
}

function showServerManagerWindow() {
  createServerManagerWindow();
}

function notifyServerManager(title, body) {
  if (Notification.isSupported()) new Notification({ title, body }).show();
  else if (serverManagerWindow && !serverManagerWindow.isDestroyed()) {
    serverManagerWindow.webContents.send('server-manager-toast', body);
  }
}

function createServerManagerTray() {
  if (process.platform !== 'win32' || serverManagerTray) return;
  const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.png'));
  serverManagerTray = new Tray(icon);
  serverManagerTray.setToolTip('RDP Manager Server');
  serverManagerTray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Открыть управление сервером', click: showServerManagerWindow },
    { label: 'Открыть веб-панель', click: () => openServerPanel().catch((error) => notifyServerManager('RDP Manager Server', error.message)) },
    { type: 'separator' },
    { label: 'Запустить службу', click: () => runServerServiceAction('start').catch((error) => notifyServerManager('Ошибка службы', error.message)) },
    { label: 'Остановить службу', click: () => runServerServiceAction('stop').catch((error) => notifyServerManager('Ошибка службы', error.message)) },
    { type: 'separator' },
    { label: 'Проверить обновления', click: async () => {
      try {
        const result = await checkServerManagerUpdates();
        sendServerManagerUpdate(result);
        notifyServerManager('RDP Manager Server', result.available ? `Доступна версия ${result.latest}` : `Установлена последняя версия ${result.current}`);
      } catch (error) { notifyServerManager('Проверка обновлений', error.message); }
    } },
    { type: 'separator' },
    { label: 'Выход', click: () => { allowServerManagerQuit = true; app.quit(); } },
  ]));
  serverManagerTray.on('double-click', showServerManagerWindow);
}

function getServerManagerDataDirectory() {
  const programData = process.env.ProgramData || process.env.PROGRAMDATA || path.join(process.env.SystemDrive || 'C:\\', 'ProgramData');
  return path.join(programData, 'RDP Manager Server');
}

function runFile(command, args, options = {}) {
  return new Promise((resolve) => {
    execFile(command, args, { windowsHide: true, timeout: options.timeout || 15_000, ...options }, (error, stdout, stderr) => {
      const numericCode = error && Number.isInteger(error.code) ? error.code : (error ? 1 : 0);
      resolve({ error, code: numericCode, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

async function getServerServiceStatus() {
  if (process.platform !== 'win32') return { supported: false, installed: false, state: 'unsupported', stateCode: null };
  const result = await runFile('sc.exe', ['query', SERVER_SERVICE_NAME]);
  const parsed = parseServiceStatus(`${result.stdout}\n${result.stderr}`, result.code);
  if (result.error && result.error.code === 'ENOENT') {
    return { supported: true, installed: false, state: 'unknown', stateCode: null, error: 'Не найден sc.exe — невозможно проверить службу.' };
  }
  return { supported: true, ...parsed };
}

async function runServerServiceAction(action) {
  if (process.platform !== 'win32') throw new Error('Управление службой доступно только в Windows.');
  if (!['start', 'stop', 'restart'].includes(action)) throw new Error('Недопустимая команда службы.');

  const command = action === 'start' ? 'Start-Service' : action === 'stop' ? 'Stop-Service' : 'Restart-Service';
  const script = `$ErrorActionPreference='Stop'; try { ${command} -Name '${SERVER_SERVICE_NAME}' -Force; exit 0 } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const argumentsForElevated = `-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand ${encoded}`;
  const outerScript = `$ErrorActionPreference='Stop'; try { $p = Start-Process -FilePath \"$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -ArgumentList '${argumentsForElevated}' -Verb RunAs -Wait -PassThru; exit $p.ExitCode } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
  const result = await runFile('powershell.exe', ['-NoLogo', '-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', outerScript], { timeout: 120_000 });
  if (result.error || result.code !== 0) {
    const output = (result.stderr || result.stdout || '').trim();
    throw new Error(output || result.error?.message || (result.error ? 'Запрос UAC отменён или не удалось запустить PowerShell.' : `Команда службы завершилась с кодом ${result.code}.`));
  }
  await new Promise((resolve) => setTimeout(resolve, 800));
  return getServerServiceStatus();
}

async function openServerPanel() {
  const status = await getServerServiceStatus();
  if (!status.installed || status.state !== 'running') return { ok: false, message: 'Служба не запущена.' };
  const configPath = app.isPackaged
    ? path.join(path.dirname(process.execPath), 'server', 'RDPManagerServer.xml')
    : path.join(__dirname, '..', 'server', 'installer', 'windows', 'RDPManagerServer.xml');
  try {
    const url = serverPanelUrl(await fs.promises.readFile(configPath, 'utf8'), process.env);
    await shell.openExternal(url);
    return { ok: true };
  } catch (error) { return { ok: false, message: `Не удалось определить адрес панели из настроек службы: ${error.message}` }; }
}

function getManagedServerVersion() {
  try {
    const version = app.isPackaged
      ? fs.readFileSync(path.join(path.dirname(process.execPath), 'server', 'server-version.txt'), 'utf8').trim()
      : JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'server', 'package.json'), 'utf8')).version;
    if (/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) return version;
  } catch { /* Missing server component, unreadable file or invalid development package. */ }
  throw new Error('Не удалось определить версию серверного компонента. Проверьте его установку и файл server-version.txt.');
}

async function checkServerManagerUpdates() {
  const current = getManagedServerVersion();
  const response = await fetch(GH_RELEASES_LATEST, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'RDP-Manager-Server-Manager' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`GitHub API вернул HTTP ${response.status}.`);
  const release = await response.json();
  const latest = String(release.tag_name || '').replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(latest)) throw new Error('GitHub вернул некорректную версию релиза.');
  const releaseUrl = typeof release.html_url === 'string' && /^https:\/\/github\.com\/ignatus4405-glitch\/RDP_manager\/releases\//.test(release.html_url)
    ? release.html_url
    : RELEASE_PAGE;
  return { current, latest, available: compareVersions(latest, current) > 0, releaseUrl };
}

function sendServerManagerUpdate(result) {
  if (serverManagerWindow && !serverManagerWindow.isDestroyed()) {
    serverManagerWindow.webContents.send('server-manager-update', result);
  }
}

async function openServerRelease(url) {
  let target = RELEASE_PAGE;
  try {
    const parsed = new URL(String(url || ''));
    if (parsed.protocol === 'https:' && parsed.hostname === 'github.com' && parsed.pathname.startsWith(`/ignatus4405-glitch/RDP_manager/releases/`)) target = parsed.toString();
  } catch { /* Use the fixed latest-release page for invalid renderer input. */ }
  return shell.openExternal(target);
}

/* ---------- Проверка, есть ли программа в PATH ---------- */
function which(binary) {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(cmd, [binary], { stdio: ['ignore', 'pipe', 'ignore'] });
    return true;
  } catch {
    return false;
  }
}

/**
 * Запускает подключение. conn = { type, name, address, port, username }
 * Возвращает { ok, message }
 */
function launchConnection(conn) {
  const type = String(conn?.type || '');
  const address = String(conn?.address || '').trim();
  const name = String(conn?.name || address);
  if (!address) return { ok: false, message: 'Пустой адрес подключения' };

  // Адреса не должны содержать управляющих символов
  if (/[\r\n\x00-\x1f]/.test(address)) return { ok: false, message: 'Недопустимые символы в адресе' };

  try {
    if (type === 'rdp') {
      const username = String(conn?.username || '');
      if (/[\r\n\x00-\x1f\x7f]/.test(username)) return { ok: false, message: 'Недопустимое имя пользователя RDP' };
      return launchRdp(address, Number(conn?.port) || 3389, username, name);
    }
    if (type === 'anydesk') return launchAnyDesk(address, name);
    if (type === 'rustdesk') return launchRustDesk(address, name);
    return { ok: false, message: `Неизвестный тип подключения: ${type}` };
  } catch (err) {
    return { ok: false, message: `Не удалось запустить: ${err.message}` };
  }
}

function launchRdp(address, port, username, name) {
  const target = port === 3389 ? address : `${address}:${port}`;

  if (process.platform === 'win32') {
    const args = [`/v:${target}`];
    if (username) args.push(`/u:${username}`);
    spawn('mstsc.exe', args, { detached: true, stdio: 'ignore' }).unref();
    return { ok: true, message: `Открываю RDP: ${name}` };
  }

  if (process.platform === 'darwin') {
    // Microsoft Remote Desktop на macOS открывает .rdp файлы
    const rdpFile = path.join(os.tmpdir(), `rdp-manager-${Date.now()}.rdp`);
    const userLine = username ? `username:s:${username}\r\n` : '';
    fs.writeFileSync(rdpFile, `full address:s:${target}\r\n${userLine}prompt for credentials:i:1\r\n`);
    spawn('open', [rdpFile], { detached: true, stdio: 'ignore' }).unref();
    return { ok: true, message: `Открываю RDP: ${name}` };
  }

  // Linux: xfreerdp → freerdp → remmina
  const cli = ['xfreerdp3', 'xfreerdp', 'wlfreerdp'].find(which);
  if (cli) {
    const args = [`/v:${target}`, '/cert:ignore'];
    if (username) args.push(`/u:${username}`);
    spawn(cli, args, { detached: true, stdio: 'ignore' }).unref();
    return { ok: true, message: `Открываю RDP (${cli}): ${name}` };
  }
  if (which('remmina')) {
    spawn('remmina', ['-c', `rdp://${target}`], { detached: true, stdio: 'ignore' }).unref();
    return { ok: true, message: `Открываю RDP (remmina): ${name}` };
  }
  return { ok: false, message: 'Не найден клиент RDP. Установите Remmina или FreeRDP (sudo apt install remmina / freerdp2-x11).' };
}

function launchAnyDesk(address, name) {
  const id = address.replace(/\s+/g, '');
  const exe = process.platform === 'win32'
    ? path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'AnyDesk', 'AnyDesk.exe')
    : null;

  if (process.platform === 'win32' && exe && fs.existsSync(exe)) {
    spawn(exe, [id], { detached: true, stdio: 'ignore' }).unref();
    return { ok: true, message: `Открываю AnyDesk: ${name}` };
  }
  if (which('anydesk')) {
    spawn('anydesk', [id], { detached: true, stdio: 'ignore' }).unref();
    return { ok: true, message: `Открываю AnyDesk: ${name}` };
  }
  shell.openExternal(`anydesk:${id}`);
  return { ok: true, message: `Передаю AnyDesk (${id}) системному обработчику…` };
}

function launchRustDesk(address, name) {
  const id = address.replace(/\s+/g, '');
  if (which('rustdesk')) {
    spawn('rustdesk', ['--connect', id], { detached: true, stdio: 'ignore' }).unref();
    return { ok: true, message: `Открываю RustDesk: ${name}` };
  }
  shell.openExternal(`rustdesk://${id}`);
  return { ok: true, message: `Передаю RustDesk (${id}) системному обработчику…` };
}

/* ---------- Автоматическое обновление из GitHub Releases ---------- */
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // раз в 6 часов
let updateTimer = null;

let updateController;

function initAutoUpdates() {
  updateController = createUpdateController({
    updater: autoUpdater,
    supported: app.isPackaged && (process.platform === 'win32' || (process.platform === 'linux' && Boolean(process.env.APPIMAGE))),
    currentVersion: app.getVersion(),
    openInstaller: process.platform === 'win32' ? createWindowsUpdateLauncher() : null,
    quit: () => { allowServerManagerQuit = true; setImmediate(() => app.quit()); },
    onChange: (state) => {
      for (const window of [mainWindow, serverManagerWindow]) {
        if (window && !window.isDestroyed()) window.webContents.send('update-state', state);
      }
    },
  });
  const check = () => updateController.check();
  check();
  updateTimer = setInterval(check, UPDATE_CHECK_INTERVAL_MS);
}

/* ---------- IPC ---------- */
ipcMain.handle('launch-connection', (event, conn) => { requireInteractiveClient(event); return launchConnection(validateLaunchConnection(conn)); });
ipcMain.handle('app-version', (event) => { requireTrustedWindow(event); return app.getVersion(); });
/* Клипборд главного процесса: надёжно работает без разрешений renderer'а */
ipcMain.handle('clipboard-read', (event) => { requireClientWindow(event); return clipboard.readText(); });
ipcMain.handle('clipboard-write', async (event, text) => { requireClientWindow(event); if (typeof text !== 'string') throw new TypeError('Недопустимый текст буфера.'); await clipboard.writeText(text); return true; });
function requireClientWindow(event) {
  requireWindowFrame(event, mainWindow, path.join(__dirname, 'renderer', 'index.html'));
}
function requireInteractiveClient(event) {
  requireClientWindow(event);
  if (lockCoordinator?.isLocked()) throw new Error('Приложение заблокировано.');
}
// Awaited credential operations must not deliver secrets if a lock started
// (even if it was subsequently unlocked) while storage was being accessed.
async function runInteractiveClient(event, operation) {
  requireInteractiveClient(event);
  const coordinator = lockCoordinator;
  const revision = coordinator?.securityRevision();
  const result = await operation();
  requireInteractiveClient(event);
  if (coordinator !== lockCoordinator || revision !== coordinator?.securityRevision()) throw new Error('Состояние блокировки изменилось.');
  return result;
}
// Capture a main-process-only authorization for a mutation that has not yet
// begun. Once a multi-chunk write starts, stopping it can corrupt the file.
function captureInteractiveClient(event) {
  requireInteractiveClient(event);
  const coordinator = lockCoordinator, revision = coordinator?.securityRevision();
  return () => {
    try { requireInteractiveClient(event); return coordinator === lockCoordinator && revision === coordinator?.securityRevision(); }
    catch { return false; }
  };
}
function requireTrustedWindow(event) {
  if (serverManagerWindow && event.sender === serverManagerWindow.webContents) return requireServerManager(event);
  return requireClientWindow(event);
}
registerLockIpc({ipcMain, getCoordinator:() => lockCoordinator, getRecoveryService:() => lockRecoveryService, requireClientWindow});
registerRecoveryIpc({ipcMain, getService:() => lockRecoveryService, requireInteractiveClient, getCoordinator:() => lockCoordinator});
ipcMain.on('rdp-layout-focus', (event, focused, token) => {
  try { requireClientWindow(event); } catch { return; }
  if (!focused || !Number.isSafeInteger(token) || process.platform !== 'win32' || !mainWindow.isFocused() || !fs.existsSync(layoutHookExecutable)) { layoutFocusToken = null; layoutHook.stop(); return; }
  layoutFocusToken = token;
  const handle = mainWindow.getNativeWindowHandle();
  const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE());
  layoutHook.start(hwnd);
});
ipcMain.handle('idle-lock-token-ack', (event, id, accepted) => { requireClientWindow(event); return lockTokenBridge.acknowledge(event, id, accepted); });
ipcMain.handle('web-app-open', (event, options) => { requireInteractiveClient(event); return webAppView.open(options); });
ipcMain.handle('web-app-close', (event, id) => { requireClientWindow(event); if (typeof id === 'string') webAppView.close(id); });
ipcMain.handle('web-app-set-locked', (event, locked) => { requireClientWindow(event); webAppView.setLocked(locked, 'reauth'); });
ipcMain.handle('web-app-bounds', (event, id, rect) => { requireClientWindow(event); webAppView.bounds(id, rect); });
ipcMain.handle('web-app-action', (event, id, command) => { requireClientWindow(event); webAppView.action(id, command); });
ipcMain.handle('ssh-open', (event, options) => { requireInteractiveClient(event); return sshSession.open(options); });
ipcMain.handle('ssh-close', (event, id) => { requireClientWindow(event); if (typeof id === 'string') sshSession.close(id); });
ipcMain.handle('ssh-write', (event, id, data) => { requireInteractiveClient(event); return sshSession.write(id, data); });
ipcMain.handle('ssh-resize', (event, id, cols, rows) => { requireClientWindow(event); return sshSession.resize(id, cols, rows); });
ipcMain.handle('ssh-list', (event, id, directory) => { return runInteractiveClient(event, () => sshSession.list(id, directory)); });
ipcMain.handle('ssh-properties-open', (event, id, side, dir, name) => { return runInteractiveClient(event, () => sshSession.propertiesOpen(id, side, dir, name)); });
ipcMain.handle('ssh-properties-save', (event, id, token, changes) => { const current = captureInteractiveClient(event); return sshSession.propertiesSave(id, token, changes, current); });
ipcMain.handle('ssh-properties-reset', (event, id) => { requireClientWindow(event); if (typeof id === 'string') sshSession.propertiesReset(id); });
ipcMain.handle('ssh-operate', (event, id, side, directory, name, action, value) => { const current = captureInteractiveClient(event); return sshSession.operate(id, side, directory, name, action, value, current); });
ipcMain.handle('ssh-editor-open', (event, id, side, dir, name) => { return runInteractiveClient(event, () => sshSession.editorOpen(id, side, dir, name)); });
ipcMain.handle('ssh-editor-save', (event, id, token, text) => { const current = captureInteractiveClient(event); return sshSession.editorSave(id, token, text, current); });
ipcMain.handle('ssh-editor-reset', (event, id) => { requireClientWindow(event); if (typeof id === 'string') sshSession.editorReset(id); });
ipcMain.handle('ssh-create-file', (event, id, side, directory, name) => { requireInteractiveClient(event); return sshSession.createFile(id, side, directory, name); });
ipcMain.handle('ssh-create-link', (event, id, side, directory, name, target) => { requireInteractiveClient(event); return sshSession.createLink(id, side, directory, name, target); });
ipcMain.handle('ssh-create-directory', (event, id, side, directory, name) => { requireInteractiveClient(event); return sshSession.createDirectory(id, side, directory, name); });
ipcMain.handle('ssh-paste-files', (event, id, directory) => { const current = captureInteractiveClient(event); return sshSession.pasteFiles(id, directory, current); });
ipcMain.handle('ssh-local-list', (event, id, directory) => { return runInteractiveClient(event, () => sshSession.localList(id, directory)); });
ipcMain.handle('ssh-transfer-between', (event, id, local, remote, name, direction) => { const current = captureInteractiveClient(event); return sshSession.transferBetween(id, local, remote, name, direction, current); });
ipcMain.handle('ssh-transfer', (event, id, remote, direction) => { const current = captureInteractiveClient(event); return sshSession.transfer(id, remote, direction, current); });
ipcMain.handle('rdp-virtual-available', (event) => { requireClientWindow(event); return process.platform === 'win32' && fs.existsSync(virtualClipboardExecutable); });
ipcMain.handle('rdp-virtual-active', (event) => { requireClientWindow(event); return windowsVirtualClipboard.isActive(); });
ipcMain.handle('rdp-virtual-publish', async (event, files, expectedFingerprint, asyncMode) => {
  requireClientWindow(event);
  if (process.platform !== 'win32') throw new Error('OLE доступен только в Windows.');
  if (expectedFingerprint !== undefined) {
    if (typeof expectedFingerprint !== 'string' || windowsVirtualClipboard.isActive() || await clipboardFingerprint(clipboard) !== expectedFingerprint) throw new Error('Локальный буфер изменился; удалённые файлы не опубликованы.');
  }
  return windowsVirtualClipboard.publish(files, { asyncMode: asyncMode === true });
});
ipcMain.handle('rdp-clipboard-fingerprint', async (event) => {
  requireClientWindow(event);
  if (windowsVirtualClipboard.isActive()) throw new Error('Буфер используется другим сеансом.');
  return clipboardFingerprint(clipboard);
});
ipcMain.handle('rdp-virtual-activate', (event, token) => { requireClientWindow(event); return windowsVirtualClipboard.activate(token); });
ipcMain.handle('rdp-virtual-clear', (event, token) => { requireClientWindow(event); if (typeof token !== 'string') return; return windowsVirtualClipboard.clear(token); });
ipcMain.handle('rdp-virtual-response', (event, response) => { requireClientWindow(event); return windowsVirtualClipboard.respond(response); });
ipcMain.handle('rdp-clipboard-read-text-only', (event) => { requireClientWindow(event); return windowsVirtualClipboard.isActive() ? null : richClipboard.readTextOnly(); });
ipcMain.handle('rdp-clipboard-read-rich', (event) => { requireClientWindow(event); return richClipboard.read(); });
ipcMain.handle('rdp-clipboard-write-rich', (event, entries) => { requireClientWindow(event); return richClipboard.write(entries); });
ipcMain.handle('rdp-clipboard-files', (event) => { requireClientWindow(event); return clipboardFileSource.inspect(); });
ipcMain.handle('rdp-clipboard-file-read', (event, id, offset, size) => { requireClientWindow(event); return clipboardFileSource.read(id, offset, size); });
ipcMain.handle('rdp-clipboard-files-reset', (event) => { requireClientWindow(event); clipboardFileSource.reset(); });
ipcMain.handle('rdp-clipboard-receive-begin', (event, files) => { requireClientWindow(event); return clipboardReceiver.begin(files); });
ipcMain.handle('rdp-clipboard-receive-open', (event, id, index) => { requireClientWindow(event); return clipboardReceiver.open(id, index); });
ipcMain.handle('rdp-clipboard-receive-write', (event, id, index, data) => { requireClientWindow(event); return clipboardReceiver.write(id, index, data); });
ipcMain.handle('rdp-clipboard-receive-close', (event, id, index) => { requireClientWindow(event); return clipboardReceiver.close(id, index); });
ipcMain.handle('rdp-clipboard-receive-commit', (event, id) => { requireClientWindow(event); return clipboardReceiver.commit(id); });
ipcMain.handle('rdp-clipboard-receive-cancel', (event, id) => { requireClientWindow(event); return clipboardReceiver.cancel(id); });
ipcMain.handle('rdp-selected-files-choose', event => runInteractiveClient(event, () => selectedFileSource.choose()));
// Reads and resets remain available while locked so existing RDP transfers and
// disconnect cleanup continue; only the selection itself requires interaction.
ipcMain.handle('rdp-selected-files-read', (event,id,offset,size) => { requireClientWindow(event); return selectedFileSource.read(id,offset,size); });
ipcMain.handle('rdp-selected-files-reset', event => { requireClientWindow(event); selectedFileSource.reset(); });
ipcMain.handle('rdp-file-begin', (event, name) => {
  const current = captureInteractiveClient(event);
  const safeName = String(name || 'file').split(/[\\/]/).pop().replace(/[\x00-\x1f<>:"|?*]/g, '_') || 'file';
  return fileWriter.begin(safeName, current);
});
ipcMain.handle('rdp-file-write', (event, id, chunk) => { requireClientWindow(event); return fileWriter.write(id, chunk); });
ipcMain.handle('rdp-file-finish', (event, id) => { requireClientWindow(event); return fileWriter.finish(id); });
ipcMain.handle('rdp-file-cancel', (event, id) => { requireClientWindow(event); return fileWriter.cancel(id); });
ipcMain.handle('local-credentials-get', (event, scope) => { return runInteractiveClient(event, () => localCredentials.get(scope)); });
ipcMain.handle('local-credentials-put', (event, scope, value) => { return runInteractiveClient(event, () => localCredentials.put(scope, value)); });
ipcMain.handle('local-credentials-remove', (event, scope) => { return runInteractiveClient(event, () => localCredentials.remove(scope)); });
ipcMain.handle('remembered-session-get', (event, scope) => { return runInteractiveClient(event, () => rememberedSessions.get(scope)); });
ipcMain.handle('remembered-session-put', (event, scope, value) => { return runInteractiveClient(event, () => rememberedSessions.put(scope, value)); });
ipcMain.handle('remembered-session-remove', (event, scope) => { return runInteractiveClient(event, () => rememberedSessions.remove(scope)); });
ipcMain.handle('update-state', (event) => { requireTrustedWindow(event); return updateController.getState(); });
ipcMain.handle('update-check', (event) => { requireTrustedWindow(event); return updateController.check(); });
ipcMain.handle('update-install', async (event) => {
  requireTrustedWindow(event);
  if (updateController.getState().phase !== 'ready') return { ok: false, message: 'Обновление ещё не загружено.' };
  const prompt = serverManagerWindow ? dialog : nativeDialogs;
  const { response } = await prompt.showMessageBox(serverManagerWindow || mainWindow, {
    type: 'question', title: 'Установка обновления',
    message: 'Установить обновление сейчас?',
    detail: 'Подтвердите запрос Windows на запуск установщика. После запуска приложение закроется; завершите установку в появившемся окне. При обновлении сервера служба будет временно остановлена. Сохраните работу и закройте другие окна RDP Manager.',
    buttons: ['Установить', 'Отмена'], defaultId: 1, cancelId: 1, noLink: true,
  });
  if (response !== 0) return { ok: false, cancelled: true };
  const started = await updateController.install();
  if (started && process.platform !== 'win32') allowServerManagerQuit = true;
  return { ok: started, message: started ? undefined : 'Установка уже запускается или обновление недоступно.' };
});
ipcMain.handle('open-external', (event, url) => {
  requireInteractiveClient(event);
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) return shell.openExternal(url);
  return Promise.resolve();
});
function requireServerManager(event) {
  requireWindowFrame(event, serverManagerWindow, path.join(__dirname, 'renderer', 'server-manager.html'));
}
ipcMain.handle('server-manager-status', (event) => { requireServerManager(event); return getServerServiceStatus(); });
ipcMain.handle('server-manager-action', async (event, action) => {
  requireServerManager(event);
  const status = await runServerServiceAction(action);
  return { ok: true, status, message: action === 'start' ? 'Служба запущена.' : action === 'stop' ? 'Служба остановлена.' : 'Служба перезапущена.' };
});
ipcMain.handle('server-manager-logs', (event) => {
  requireServerManager(event);
  const logDirectory = path.join(getServerManagerDataDirectory(), 'logs');
  const logFile = path.join(logDirectory, 'server.log');
  return { ...readLogTail(logFile), logFile, logDirectory };
});
ipcMain.handle('server-manager-open-log-folder', async (event) => {
  requireServerManager(event);
  const logDirectory = path.join(getServerManagerDataDirectory(), 'logs');
  fs.mkdirSync(logDirectory, { recursive: true });
  const error = await shell.openPath(logDirectory);
  if (error) throw new Error(error);
  return { ok: true };
});
ipcMain.handle('server-manager-open-panel', (event) => { requireServerManager(event); return openServerPanel(); });
ipcMain.handle('server-manager-update-check', async (event) => {
  requireServerManager(event);
  const result = await checkServerManagerUpdates();
  sendServerManagerUpdate(result);
  return result;
});
ipcMain.handle('server-manager-open-release', (event, url) => { requireServerManager(event); return openServerRelease(url); });

app.whenReady().then(() => {
  if (!hasServerManagerLock) return;
  if (serverManagerMode) {
    createServerManagerWindow();
    createServerManagerTray();
    initAutoUpdates();
  } else {
    // Development-only test harness; never enabled in packaged builds. The
    // Idle locking requires a separate explicit test flag.
    if (!app.isPackaged && (process.env.RDP_MANAGER_TEST_LOCK_RECOVERY === '1' || process.env.RDP_MANAGER_TEST_IDLE_LOCK === '1')) {
      lockRecoveryService = createLockRecoveryService({
        directory:path.join(app.getPath('userData'), 'lock-recovery-test'),
        fetch:(...args) => net.fetch(...args),
        isLocked:() => !!lockCoordinator?.isLocked(),
        securityRevision:() => lockCoordinator?.securityRevision() ?? 0,
        mayClose:() => !retainRecoveryOnExit && !lockCoordinator?.isLocked(),
      });
      lockRecoveryService.arm();
      if (process.env.RDP_MANAGER_TEST_IDLE_LOCK === '1') {
        // Development-only. Native modal windows are not yet known to be
        // hidden on Windows: this is NOT production protection.
        const lockedExit = createLockedSessionExit({
          platform:process.platform, rememberedSessions,
          quit:async (_status, isCurrent) => {
            if (!isCurrent()) return false;
            // Keep the recovery marker even after a confirmed server logout:
            // sessionStorage must never silently bypass the locked exit.
            retainRecoveryOnExit = true;
            app.exit(0);
            return true;
          },
        });
        // Explicit source-mode experiment only; never opt packaged clients in.
        // Failure to start this source must prevent activation; it is not yet
        // a trusted production input boundary.
        const applicationIdleTest = process.platform === 'win32' && process.env.RDP_MANAGER_TEST_APPLICATION_IDLE === '1';
        const timerFactory = applicationIdleTest ? createWindowsApplicationIdleFactory({
          getMainWindow:() => mainWindow,
          executable:process.env.RDP_MANAGER_TEST_IDLE_HELPER || path.join(__dirname, 'build', 'app-idle-hook.exe'),
        }) : undefined;
        lockCoordinator = createLockCoordinator({
          ...(timerFactory ? {timerFactory} : {}),
          fetch:(...args) => net.fetch(...args), powerMonitor, BrowserWindow,
          getMainWindow:() => mainWindow, webAppView, dialogGuard:nativeDialogs,
          recoveryGuard:{isArmed:() => lockRecoveryService.recoveryGuard.isArmed(), bindIdentity:identity => lockRecoveryService.recoveryGuard.bindIdentity(identity)},
          installToken:lockTokenBridge.install, cancelInstall:lockTokenBridge.cancel,
          cancelInteractions:() => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('idle-lock-interaction-cancel'); },
          exitSession:context => lockedExit.run(context), cancelExit:lockedExit.cancel,
          onError:() => console.warn('Тестовая блокировка: ошибка защищённого окна.'),
        });
        powerMonitor.on('lock-screen', () => lockCoordinator.noteSecurityEvent('system-lock'));
        powerMonitor.on('suspend', () => lockCoordinator.noteSecurityEvent('suspend'));
      }
    }
    createWindow();
    initAutoUpdates();
  }
  app.on('activate', () => {
    if (serverManagerMode) showServerManagerWindow();
    else if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  if (lockRecoveryService) lockRecoveryService.close();
  for (const dir of sftpClipboardDirectories) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
  sftpClipboardDirectories.clear();
  allowServerManagerQuit = true;
  if (serverManagerTray) {
    serverManagerTray.destroy();
    serverManagerTray = null;
  }
});

app.on('window-all-closed', () => {
  if (updateTimer) clearInterval(updateTimer);
  if (process.platform !== 'darwin') app.quit();
});
