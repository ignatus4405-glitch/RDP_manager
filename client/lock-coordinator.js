'use strict';
const {createLockIdentity} = require('./lock-identity');
const {createIdleLockController} = require('./idle-lock-controller');
const {createLockWindow} = require('./lock-window');

// Composition only; not registered in main.js. Integration must authenticate
// all IPC senders, protect/hide native dialogs and windows, and supply a token
// installer that acknowledges the SAME renderer/session before showing it.
// timerFactory is main-process-only; the experimental input source is opt-in.
function createLockCoordinator({fetch, powerMonitor, BrowserWindow, getMainWindow, webAppView, installToken, exitSession, cancelExit = () => {}, cancelInteractions = () => {}, cancelInstall = () => {}, dialogGuard = null, recoveryGuard = null, onError = () => {}, timerOptions = {}, timerFactory = createIdleLockController, schedule}) {
  if (typeof installToken !== 'function' || typeof exitSession !== 'function' || typeof cancelExit !== 'function' || typeof cancelInteractions !== 'function' || typeof cancelInstall !== 'function' || typeof onError !== 'function' || typeof timerFactory !== 'function' || (recoveryGuard && ['isArmed','bindIdentity'].some(name => typeof recoveryGuard[name] !== 'function')) || (dialogGuard && ['lock','unlock','activeCount'].some(name => typeof dialogGuard[name] !== 'function'))) throw new TypeError('Invalid lock dependencies');
  const identity = createLockIdentity({fetch});
  let state = 'inactive', epoch = 0, policyRevision = 0, pendingToken = null, earlySecurityEvent = null, dialogLockFailed = false, interactionCancelFailed = false, tokenCancelFailed = false;
  const report = error => { try { onError(error); } catch {} };
  const cancelDelivery = () => { try { cancelInstall(); return true; } catch (error) { report(error); return false; } };
  function cancelForLock() {
    // Failure must not prevent hiding the parent, but also must not allow a
    // reveal while outstanding actions or token delivery may still be live.
    interactionCancelFailed = true;
    try { cancelInteractions(); interactionCancelFailed = false; } catch (error) { report(error); }
    tokenCancelFailed = !cancelDelivery();
  }
  function lockDialogs() {
    if (!dialogGuard) return;
    // Even if the dialog barrier fails, the main window must still be hidden.
    // Never reveal again until a later security event establishes the barrier.
    dialogLockFailed = true;
    try { dialogGuard.lock(); dialogLockFailed = false; } catch (error) { report(error); }
  }
  function interactionsPending() {
    try { return dialogLockFailed || interactionCancelFailed || tokenCancelFailed || !!(dialogGuard && dialogGuard.activeCount() !== 0) || (typeof webAppView?.hasPendingInteractions === 'function' && webAppView.hasPendingInteractions() !== false); }
    catch (error) { report(error); return true; }
  }
  let screen;
  const timer = timerFactory({
    ...timerOptions, powerMonitor, onError:report,
    onLock:() => { cancelForLock(); lockDialogs(); pendingToken = null; epoch++; if (screen.isLocked()) screen.invalidate(); screen.show(); },
    onRelock:() => { cancelForLock(); lockDialogs(); pendingToken = null; epoch++; screen.invalidate(); },
  });
  screen = createLockWindow({
    BrowserWindow, getMainWindow, webAppView, schedule,
    onFailure:report,
    cancelExit,
    verifyPassword:async password => {
      const version = epoch;
      pendingToken = null;
      const result = await identity.verify(password);
      if (state !== 'active' || epoch !== version || !timer.isLocked()) return 'stale';
      if (result.status === 'ok') pendingToken = result.token;
      return result.status;
    },
    beforeReveal:async () => {
      const version = epoch, token = pendingToken, boundIdentity = identity.snapshot(); pendingToken = null;
      if (state !== 'active' || !timer.isLocked() || !token || !boundIdentity || interactionsPending()) return false;
      const installed = await installToken(token, boundIdentity);
      return installed === true && state === 'active' && timer.isLocked() && version === epoch && !interactionsPending();
    },
    // Commit the timer and dialog state before the parent can be shown. If a
    // prerequisite or reveal fails, re-latch the timer and reapply barriers.
    commitReveal:() => {
      if (!timer.isLocked() || !timer.unlock()) return false;
      dialogGuard?.unlock();
      return true;
    },
    rollbackReveal:() => { if (!timer.isLocked()) timer.lock('reveal-failed'); },
    onUnlocked:() => { pendingToken = null; epoch++; },
    exitSession:async force => {
      const version = epoch;
      if (state !== 'active' || !timer.isLocked()) return false;
      const closed = await exitSession({force, identity:identity.snapshot(), revoke:identity.revoke, revision:version, isCurrent:() => state === 'active' && epoch === version && timer.isLocked()});
      if (state !== 'active' || epoch !== version) return false;
      if (closed === 'unconfirmed') return 'unconfirmed';
      if (closed !== true) return false;
      cancelDelivery(); pendingToken = null; epoch++; timer.stop(); identity.clear(); state = 'inactive';
      return true;
    },
  });
  async function start(server, token) {
    if (state !== 'inactive' || screen.isLocked() || !recoveryGuard?.isArmed()) return false;
    state = 'binding'; const version = ++epoch;
    // A system lock or suspend can happen during the server round trips. Do
    // not lose it just because the idle timer has not started yet.
    let earlyLock = null;
    const systemLock = () => { earlyLock = 'system-lock'; };
    const suspend = () => { earlyLock = 'suspend'; };
    powerMonitor.on('lock-screen', systemLock);
    powerMonitor.on('suspend', suspend);
    try {
      if (!await identity.bind(server, token) || state !== 'binding' || epoch !== version) return false;
      if (!recoveryGuard.isArmed() || !recoveryGuard.bindIdentity(identity.snapshot())) return false;
      const minutes = await identity.readPolicy(token);
      if (state !== 'binding' || epoch !== version || minutes === null) return false;
      if (dialogGuard && dialogGuard.activeCount() !== 0) return false;
      dialogGuard?.unlock(); state = 'active'; timer.start(minutes);
      // An asynchronous source must prove readiness before the renderer may
      // display authenticated data. A failed/stale source never activates.
      if (typeof timer.ready === 'function' && await timer.ready() !== true) {
        if (state === 'active' && epoch === version && !timer.isLocked() && !screen.isLocked()) { timer.stop(); identity.clear(); state = 'inactive'; }
        return false;
      }
      if (state !== 'active' || epoch !== version) return false;
      const reason = earlyLock || earlySecurityEvent; earlySecurityEvent = null;
      if (reason) timer.lock(reason);
      return true;
    } catch (error) {
      report(error);
      if (epoch === version && state === 'active' && !timer.isLocked() && !screen.isLocked()) { timer.stop(); identity.clear(); state = 'inactive'; }
      return false;
    }
    finally {
      powerMonitor.removeListener('lock-screen', systemLock);
      powerMonitor.removeListener('suspend', suspend);
      if (state === 'binding' && epoch === version) { identity.clear(); state = 'inactive'; }
    }
  }
  // Renderer-facing IPC must only expose this while unlocked and must not let
  // callers replace the bound identity. The timeout itself comes from server.
  async function updatePolicy(token) {
    if (state !== 'active') return false;
    const version = epoch, request = ++policyRevision, minutes = await identity.readPolicy(token);
    // A slow older request must never undo a later policy refresh, including
    // when that later refresh failed and the previous policy was retained.
    if (state !== 'active' || epoch !== version || request !== policyRevision || minutes === null) return false;
    timer.update(minutes); return true;
  }
  // Main process calls this for OS lock/suspend while activation has not yet
  // attached its own listeners. Do not discard an event during login.
  function noteSecurityEvent(reason) {
    if (!['system-lock', 'suspend'].includes(reason) || state === 'active') return false;
    earlySecurityEvent = reason; return true;
  }
  function stop() {
    // Logout while startup is awaiting the server must invalidate the pending
    // bind. Its finalizer must not clear a newer activation's identity.
    if (state === 'binding') {
      epoch++; pendingToken = null; identity.clear(); state = 'inactive'; return true;
    }
    if (state !== 'active' || timer.isLocked() || screen.isLocked()) return false;
    cancelDelivery(); epoch++; pendingToken = null; timer.stop(); identity.clear(); state = 'inactive'; return true;
  }
  return {start, stop, updatePolicy, noteSecurityEvent, verify:screen.verify, exit:screen.exit, cancelExitConfirmation:screen.cancelExitConfirmation, isLocked:() => timer.isLocked() || screen.isLocked(), isActive:() => state === 'active', securityRevision:() => epoch};
}
module.exports = {createLockCoordinator};
