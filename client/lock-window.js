'use strict';
const path = require('node:path');
const { requireWindowFrame, protectLocalWindow } = require('./ipc-access');
const lockPage = path.join(__dirname, 'renderer', 'lock.html');
const lockPreload = path.join(__dirname, 'preload-lock.js');

// Isolated main-process lock window. Not wired into the app yet. The caller's
// verifier must contact the server and check the same user's current session;
// this object never accepts a boolean supplied by the lock renderer itself.
function createLockWindow({BrowserWindow, getMainWindow, webAppView, verifyPassword, exitSession, cancelExit = () => {}, beforeReveal = async () => true, commitReveal = () => true, rollbackReveal = () => {}, onUnlocked = () => {}, onFailure = () => {}, schedule = (fn) => { const timer = setTimeout(fn, 100); timer.unref?.(); }}) {
  if (typeof BrowserWindow !== 'function' || typeof getMainWindow !== 'function' || !webAppView || typeof webAppView.setLocked !== 'function' || typeof verifyPassword !== 'function' || typeof exitSession !== 'function' || typeof cancelExit !== 'function' || typeof beforeReveal !== 'function' || typeof commitReveal !== 'function' || typeof rollbackReveal !== 'function' || typeof schedule !== 'function') throw new TypeError('Invalid lock dependencies');
  let win = null, locked = false, pending = false, allowClose = false, viewSecured = false, parentSecured = false, lockedMain = null, generation = 0, recoveryAttempts = 0, recoveryPending = null;
  function main() { const current = getMainWindow(); return current && !current.isDestroyed() ? current : null; }
  function report(error) { try { onFailure(error); } catch {} }
  function requireSender(event) { requireWindowFrame(event, win, lockPage); }
  // Bound the attempts: a broken renderer must not spawn an infinite crash loop.
  function recover() {
    if (!locked || recoveryPending || recoveryAttempts >= 3) return;
    const ticket = {}; recoveryPending = ticket;
    const revision = generation;
    schedule(() => {
      if (recoveryPending !== ticket) return;
      recoveryPending = null;
      if (!locked || revision !== generation) return;
      // A live lock window is insufficient if rollback failed to hide the
      // parent or secure its view. Retry those barriers before focusing it.
      if (win && !win.isDestroyed() && parentSecured && viewSecured) return;
      recoveryAttempts++;
      try { show(); } catch (error) { report(error); recover(); }
    });
  }
  function failed(window, error) {
    if (!locked || win !== window) return;
    report(error);
    try { window.destroy(); } catch (failure) { report(failure); }
    if (win === window && window.isDestroyed()) win = null;
    if (!win) recover();
  }
  function create() {
    const window = new BrowserWindow({
      width:460, height:420, minWidth:400, minHeight:380, show:false, resizable:false,
      autoHideMenuBar:true, title:'RDP Manager — блокировка',
      webPreferences:{preload:lockPreload, contextIsolation:true, nodeIntegration:false, sandbox:true},
    });
    win = window; allowClose = false;
    try {
      protectLocalWindow(window, lockPage);
      window.on('close', event => { if (locked && !allowClose) event.preventDefault(); });
      window.on('closed', () => { if (win === window) { win = null; if (locked) recover(); } });
      window.webContents.on('render-process-gone', () => failed(window, new Error('Lock renderer unavailable')));
      window.once('ready-to-show', () => { if (locked && win === window && !window.isDestroyed()) window.show(); });
      try { Promise.resolve(window.loadFile(lockPage)).catch(error => failed(window, error)); }
      catch (error) { failed(window, error); throw error; }
      return window;
    } catch (error) {
      if (win === window) { try { window.destroy(); } catch {} if (win === window) win = null; }
      throw error;
    }
  }
  function showAttempt() {
    if (locked) {
      if (main() !== lockedMain) throw new Error('Окно приложения изменилось во время блокировки.');
      if (!parentSecured) { lockedMain.hide(); parentSecured = true; }
      if (!viewSecured) { webAppView.setLocked(true, 'idle-lock'); viewSecured = true; }
      if (win && !win.isDestroyed()) win.focus();
      else { try { create(); } catch (error) { report(error); throw error; } }
      return;
    }
    const window = main();
    if (!window) throw new Error('Окно приложения недоступно.');
    locked = true; generation++; lockedMain = window; recoveryAttempts = 0; recoveryPending = null; parentSecured = false;
    // Hide first: if hiding the WebContentsView fails, it still cannot be
    // exposed through the hidden parent. No RDP/SSH close operations occur.
    window.hide(); parentSecured = true;
    try { webAppView.setLocked(true, 'idle-lock'); viewSecured = true; } catch (error) { report(error); throw error; }
    try { create(); } catch (error) { report(error); throw error; }
  }
  // Initial hide, view protection or window creation can fail synchronously.
  // The coordinator has already latched its lock in that case, so retry here
  // just as we do after a renderer crash; never silently unlock on failure.
  function show() {
    try { return showAttempt(); }
    catch (error) { if (locked) recover(); throw error; }
  }
  async function verify(event, password) {
    requireSender(event);
    if (!locked || pending) return {ok:false, code:'busy'};
    if (typeof password !== 'string' || !password || password.length > 1024) return {ok:false, code:'invalid'};
    const current = win, revision = generation; pending = true;
    try {
      let result;
      try { result = await verifyPassword(password); } catch { result = 'offline'; }
      if (!locked || generation !== revision || current !== win) return {ok:false, code:'stale'};
      if (result !== 'ok') return {ok:false, code:['invalid','limited','offline','expired'].includes(result) ? result : 'offline'};
      // Install the server-issued token (and any other prerequisites) before
      // revealing content. A failure or changed window keeps it hidden.
      let prepared = false;
      try { prepared = await beforeReveal() === true; } catch (error) { report(error); }
      if (!locked || generation !== revision || current !== win) return {ok:false, code:'stale'};
      if (!prepared) return {ok:false, code:'offline'};
      const window = main();
      if (!window || window !== lockedMain || !parentSecured || !viewSecured) return {ok:false, code:'offline'};
      try {
        // The caller must synchronously commit safety prerequisites while the
        // parent and view are still hidden. Never await inside this transition.
        if (commitReveal() !== true) throw new Error('Unlock prerequisites unavailable');
        if (!locked || generation !== revision || current !== win || main() !== window) throw new Error('Unlock invalidated');
        webAppView.setLocked(false, 'idle-lock');
        if (!locked || generation !== revision || current !== win || main() !== window) throw new Error('Unlock invalidated');
        window.show();
        if (!locked || generation !== revision || current !== win || main() !== window) throw new Error('Unlock invalidated');
      } catch (error) {
        parentSecured = false;
        try { window.hide(); parentSecured = true; } catch {}
        viewSecured = false;
        try { webAppView.setLocked(true, 'idle-lock'); viewSecured = true; } catch {}
        try { rollbackReveal(); } catch (failure) { report(failure); }
        report(error);
        // A rollback may itself fail after show() has made content visible.
        // Retry protection even when the lock window is still alive.
        if (!parentSecured || !viewSecured) { recoveryAttempts = 0; recover(); }
        return {ok:false, code:'offline'};
      }
      locked = false; viewSecured = false; parentSecured = false; lockedMain = null; generation++; allowClose = true;
      if (current && !current.isDestroyed()) current.close();
      try { onUnlocked(); } catch (error) { report(error); }
      return {ok:true};
    } finally { pending = false; }
  }
  async function exit(event, force = false) {
    requireSender(event);
    if (typeof force !== 'boolean') return {ok:false, code:'invalid'};
    if (!locked || pending) return {ok:false, code:'busy'};
    const current = win, revision = generation; pending = true;
    try {
      let result = false;
      try { result = await exitSession(force); } catch { /* keep window locked */ }
      if (!locked || generation !== revision || current !== win) return {ok:false, code:'stale'};
      if (result === 'unconfirmed') return {ok:false, code:'unconfirmed'};
      if (result !== true) return {ok:false, code:'offline'};
      locked = false; viewSecured = false; parentSecured = false; lockedMain = null; generation++; allowClose = true;
      if (current && !current.isDestroyed()) current.close();
      return {ok:true};
    } finally { pending = false; }
  }
  function cancelExitConfirmation(event) {
    requireSender(event);
    if (!locked || pending) return false;
    cancelExit();
    return true;
  }
  // An OS lock or suspend during asynchronous verification invalidates it;
  // the pending response must not reveal the app after the new security event.
  function invalidate() {
    if (!locked) return false;
    generation++; recoveryPending = null;
    if (!win || win.isDestroyed() || !parentSecured || !viewSecured) recover();
    return true;
  }
  return {show, verify, exit, cancelExitConfirmation, invalidate, isLocked:() => locked, window:() => win};
}
module.exports = {createLockWindow, lockPage};
