'use strict';
/**
 * Безопасный мостик между renderer-процессом и Node/Electron.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rdpManager', {
  /** Запустить подключение (RDP / AnyDesk / RustDesk). conn = {type, name, address, port, username} */
  launch: (conn) => ipcRenderer.invoke('launch-connection', conn),
  /** Версия приложения (строка, напр. "1.1.0") */
  version: () => ipcRenderer.invoke('app-version'),
  /** Внешняя ссылка в системном браузере (http/https) */
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  /** Прочитать системный буфер обмена (текст) — из главного процесса, без разрешений renderer'а */
  readClipboard: () => ipcRenderer.invoke('clipboard-read'),
  /** Записать текст в системный буфер обмена */
  writeClipboard: (text) => ipcRenderer.invoke('clipboard-write', text),
  /** ОС клиента: win32 | linux | darwin */
  platform: process.platform,
  rdpLayoutFocus: (focused, token) => ipcRenderer.send('rdp-layout-focus', Boolean(focused), token),
  onRdpLayoutSwitch: (cb) => bindChannel('rdp-layout-switch', cb),
  localCredentials: {
    get: (scope) => ipcRenderer.invoke('local-credentials-get', scope),
    put: (scope, value) => ipcRenderer.invoke('local-credentials-put', scope, value),
    remove: (scope) => ipcRenderer.invoke('local-credentials-remove', scope),
  },
  rememberedSession: {
    get: scope => ipcRenderer.invoke('remembered-session-get', scope),
    put: (scope, value) => ipcRenderer.invoke('remembered-session-put', scope, value),
    remove: scope => ipcRenderer.invoke('remembered-session-remove', scope),
  },
  lockRecovery: {
    status: () => ipcRenderer.invoke('lock-recovery-status'),
    bind: (server, token) => ipcRenderer.invoke('lock-recovery-bind', server, token),
    activate: (server, token) => ipcRenderer.invoke('lock-recovery-activate', server, token),
    confirmPassword: password => ipcRenderer.invoke('lock-recovery-confirm-password', password),
    endSession: () => ipcRenderer.invoke('idle-lock-session-stop'),
    updatePolicy: token => ipcRenderer.invoke('idle-lock-session-policy', token),
  },
  lockInteraction: {
    revision: () => ipcRenderer.invoke('idle-lock-interaction-revision'),
    onLock: cb => bindChannel('idle-lock-interaction-cancel', cb),
  },
  lockToken: {
    onInstall: cb => bindChannel('idle-lock-install-token', cb),
    acknowledge: (id, accepted) => ipcRenderer.invoke('idle-lock-token-ack', id, accepted),
  },
  webApp: {
    open: (options) => ipcRenderer.invoke('web-app-open', options),
    setLocked: locked => ipcRenderer.invoke('web-app-set-locked', locked),
    close: (id) => ipcRenderer.invoke('web-app-close', id),
    bounds: (id, rect) => ipcRenderer.invoke('web-app-bounds', id, rect),
    action: (id, command) => ipcRenderer.invoke('web-app-action', id, command),
    onEvent: (cb) => bindChannel('web-app-event', cb),
  },
  ssh: {
    open: (options) => ipcRenderer.invoke('ssh-open', options),
    close: (id) => ipcRenderer.invoke('ssh-close', id),
    write: (id, data) => ipcRenderer.invoke('ssh-write', id, data),
    resize: (id, cols, rows) => ipcRenderer.invoke('ssh-resize', id, cols, rows),
    list: (id, directory) => ipcRenderer.invoke('ssh-list', id, directory),
    localList: (id, directory) => ipcRenderer.invoke('ssh-local-list', id, directory),
    createDirectory: (id, side, directory, name) => ipcRenderer.invoke('ssh-create-directory', id, side, directory, name),
    propertiesOpen: (id, side, directory, name) => ipcRenderer.invoke('ssh-properties-open', id, side, directory, name),
    propertiesSave: (id, token, changes) => ipcRenderer.invoke('ssh-properties-save', id, token, changes),
    propertiesReset: (id) => ipcRenderer.invoke('ssh-properties-reset', id),
    operate: (id, side, directory, name, action, value) => ipcRenderer.invoke('ssh-operate', id, side, directory, name, action, value),
    editorOpen: (id, side, directory, name) => ipcRenderer.invoke('ssh-editor-open', id, side, directory, name),
    editorSave: (id, token, text) => ipcRenderer.invoke('ssh-editor-save', id, token, text),
    editorReset: (id) => ipcRenderer.invoke('ssh-editor-reset', id),
    createFile: (id, side, directory, name) => ipcRenderer.invoke('ssh-create-file', id, side, directory, name),
    createLink: (id, side, directory, name, target) => ipcRenderer.invoke('ssh-create-link', id, side, directory, name, target),
    pasteFiles: (id, directory) => ipcRenderer.invoke('ssh-paste-files', id, directory),
    transferBetween: (id, local, remote, name, direction) => ipcRenderer.invoke('ssh-transfer-between', id, local, remote, name, direction),
    transfer: (id, remote, direction) => ipcRenderer.invoke('ssh-transfer', id, remote, direction),
    onEvent: (cb) => bindChannel('ssh-event', cb),
  },
  fileTransfer: {
    virtualAvailable: () => ipcRenderer.invoke('rdp-virtual-available'),
    virtualActive: () => ipcRenderer.invoke('rdp-virtual-active'),
    virtualPublish: (files, fingerprint, asyncMode) => ipcRenderer.invoke('rdp-virtual-publish', files, fingerprint, asyncMode),
    clipboardFingerprint: () => ipcRenderer.invoke('rdp-clipboard-fingerprint'),
    virtualActivate: (token) => ipcRenderer.invoke('rdp-virtual-activate', token),
    virtualClear: (token) => ipcRenderer.invoke('rdp-virtual-clear', token),
    virtualRespond: (response) => ipcRenderer.invoke('rdp-virtual-response', response),
    onVirtualRead: (cb) => bindChannel('rdp-virtual-read', cb),
    readTextOnly: () => ipcRenderer.invoke('rdp-clipboard-read-text-only'),
    readRich: () => ipcRenderer.invoke('rdp-clipboard-read-rich'),
    writeRich: (entries) => ipcRenderer.invoke('rdp-clipboard-write-rich', entries),
    clipboardFiles: () => ipcRenderer.invoke('rdp-clipboard-files'),
    readClipboardFile: (id, offset, size) => ipcRenderer.invoke('rdp-clipboard-file-read', id, offset, size),
    resetClipboardFiles: () => ipcRenderer.invoke('rdp-clipboard-files-reset'),
    receiveBegin: (files) => ipcRenderer.invoke('rdp-clipboard-receive-begin', files),
    receiveOpen: (id, index) => ipcRenderer.invoke('rdp-clipboard-receive-open', id, index),
    receiveWrite: (id, index, chunk) => ipcRenderer.invoke('rdp-clipboard-receive-write', id, index, chunk),
    receiveClose: (id, index) => ipcRenderer.invoke('rdp-clipboard-receive-close', id, index),
    receiveCommit: (id) => ipcRenderer.invoke('rdp-clipboard-receive-commit', id),
    receiveCancel: (id) => ipcRenderer.invoke('rdp-clipboard-receive-cancel', id),
    chooseFiles: () => ipcRenderer.invoke('rdp-selected-files-choose'),
    readSelectedFile: (id, offset, size) => ipcRenderer.invoke('rdp-selected-files-read', id, offset, size),
    resetSelectedFiles: () => ipcRenderer.invoke('rdp-selected-files-reset'),
    begin: (name) => ipcRenderer.invoke('rdp-file-begin', name),
    write: (id, chunk) => ipcRenderer.invoke('rdp-file-write', id, chunk),
    finish: (id) => ipcRenderer.invoke('rdp-file-finish', id),
    cancel: (id) => ipcRenderer.invoke('rdp-file-cancel', id),
  },
  /** Проверка и установка обновлений из GitHub Releases */
  updates: {
    /** Ручная проверка. Возвращает { packaged, version?, error? } — packaged:false в dev-режиме */
    check: () => ipcRenderer.invoke('update-check'),
    state: () => ipcRenderer.invoke('update-state'),
    onState: (cb) => bindChannel('update-state', cb),
    /** Перезапустить и установить загруженное обновление */
    install: () => ipcRenderer.invoke('update-install'),
    /** Подписка на «доступна новая версия» (версия придёт аргументом) */
    onAvailable: (cb) => bindChannel('update-available', cb),
    /** Подписка на «обновление загружено и готово к установке» */
    onDownloaded: (cb) => bindChannel('update-downloaded', cb),
    /** Подписка на ошибку проверки обновлений */
    onError: (cb) => bindChannel('update-error', cb),
  },

});

function bindChannel(channel, cb) {
  if (typeof cb !== 'function') throw new TypeError('Callback required');
  const listener = (_event, value) => cb(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}
