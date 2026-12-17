'use strict';
// Experimental backend for a disposable Electron dialog process. Cancellation
// terminates the process and waits for its exit; it never reports a selection
// received after cancellation. Not enabled in packaged builds.
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {spawn} = require('node:child_process');
function createIsolatedDialog({executable = process.execPath, spawnProcess = spawn, worker = path.join(__dirname, 'dialog-worker.js'), env = process.env, killTimeoutMs = 3000} = {}) {
  let active = null;
  function cancelAll() { if (active) active.cancel(); }
  function validResult(method, options, value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if (method === 'showMessageBox') return Array.isArray(options?.buttons) && Number.isInteger(value.response) && value.response >= 0 && value.response < options.buttons.length && (value.checkboxChecked === undefined || typeof value.checkboxChecked === 'boolean');
    if (typeof value.canceled !== 'boolean') return false;
    if (method === 'showPrompt') return value.canceled || (typeof value.value === 'string' && value.value.length <= 4096);
    if (method === 'showOpenDialog') return Array.isArray(value.filePaths) && value.filePaths.every(p => typeof p === 'string' && p.length > 0) && (value.canceled || value.filePaths.length > 0);
    return value.canceled ? value.filePath === undefined || typeof value.filePath === 'string' : typeof value.filePath === 'string' && value.filePath.length > 0;
  }
  function run(method, parent, options) {
    if (active || !parent || parent.isDestroyed()) return Promise.reject(new Error('Диалог недоступен.'));
    if (!['showMessageBox', 'showOpenDialog', 'showSaveDialog', 'showPrompt'].includes(method)) return Promise.reject(new Error('Недопустимый диалог.'));
    let wasEnabled = false, profile;
    try {
      profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rdpm-dialog-'));
      wasEnabled = parent.isEnabled();
      if (wasEnabled) parent.setEnabled(false);
    } catch {
      if (profile) { try { fs.rmSync(profile, {recursive:true,force:true}); } catch {} }
      return Promise.reject(new Error('Не удалось защитить окно диалога.'));
    }
    return new Promise((resolve, reject) => {
      let child, cancelled = false, result = null, failure = null, killTimer = null, completed = false;
      const childEnv = {...env, RDP_MANAGER_DIALOG_PROFILE:profile}; delete childEnv.ELECTRON_RUN_AS_NODE;
      const entry = {cancel}; active = entry;
      function cancel() {
        cancelled = true;
        if (!child) return;
        try { child.kill(); } catch { /* Wait for actual process exit; never report completion early. */ }
      }
      function finish() {
        if (completed) return; completed = true;
        if (killTimer) clearTimeout(killTimer);
        parent.removeListener('closed', cancel);
        if (active === entry) active = null;
        try { fs.rmSync(profile, {recursive:true,force:true}); } catch { /* A crash can also leave a temporary profile; it contains no session tokens. */ }
        try { if (wasEnabled && !parent.isDestroyed()) parent.setEnabled(true); } catch { failure ||= new Error('Не удалось восстановить окно.'); }
        if (cancelled) return reject(new Error('Диалог отменён.'));
        if (failure || !result) return reject(failure || new Error('Диалог не вернул результат.'));
        resolve(result);
      }
      parent.on('closed', cancel);
      try {
        child = spawnProcess(executable, [worker], {env:childEnv, stdio:['ignore','ignore','ignore','ipc']});
        child.once('error', error => { failure = error; });
        child.on('message', message => {
          if (cancelled || result || !message || message.type !== 'result' || !validResult(method, options, message.value)) return;
          result = message.value;
          // The worker must exit before we let the parent window resume.
          killTimer = setTimeout(cancel, killTimeoutMs); killTimer.unref?.();
        });
        // 'close' follows process exit and drained IPC; 'exit' alone may
        // precede delivery of the final result message.
        child.once('close', (code, signal) => {
          // A result sent before a crash or forced termination is not a
          // completed dialog. Only an orderly worker exit can grant consent.
          if (code !== 0 || signal) failure ||= new Error('Процесс диалога завершился с ошибкой.');
          finish();
        });
        child.send({type:'dialog', method, options}, error => { if (error) { failure = error; cancel(); } });
      } catch (error) { failure = error; if (child) cancel(); else finish(); }
    });
  }
  return {showMessageBox:(w,o)=>run('showMessageBox',w,o), showOpenDialog:(w,o)=>run('showOpenDialog',w,o), showSaveDialog:(w,o)=>run('showSaveDialog',w,o), showPrompt:(w,o)=>run('showPrompt',w,o), cancelAll};
}
module.exports = {createIsolatedDialog};
