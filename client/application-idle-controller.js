'use strict';
// Experimental composition only. Not wired into application startup or builds.
// The caller must hide privileged windows on startup failure and must establish
// password proof before unlock. The input source must be independently trusted.
const {createApplicationIdleTracker} = require('./application-idle-tracker');
const {createIdleLockController} = require('./idle-lock-controller');

function createApplicationIdleController({powerMonitor, startInput, onLock, onRelock, onError, now, intervalMs, setIntervalFn, clearIntervalFn} = {}) {
  if (!powerMonitor || typeof powerMonitor.on !== 'function' || typeof powerMonitor.removeListener !== 'function' || typeof startInput !== 'function' || typeof onLock !== 'function') throw new TypeError('Invalid application idle dependencies');
  let controller, active = false;
  const tracker = createApplicationIdleTracker({
    now,
    beforeActivity: () => { if (active) controller.check(); },
    startInput: callbacks => startInput({
      note: callbacks.note,
      unavailable: error => { callbacks.unavailable(error); if (active) controller.check(); },
    }),
  });
  const monitor = {
    on: (...args) => powerMonitor.on(...args),
    removeListener: (...args) => powerMonitor.removeListener(...args),
    getSystemIdleTime: () => tracker.idleSeconds(),
  };
  controller = createIdleLockController({
    powerMonitor:monitor, intervalMs, setIntervalFn, clearIntervalFn, onRelock, onError,
    onLock: reason => {
      // A failed input source must not prevent the caller hiding the UI.
      try { tracker.lock(); } finally { onLock(reason); }
    },
  });
  return {
    start(minutes) {
      if (active) throw new Error('Application idle controller already started');
      tracker.start();
      try { active = true; controller.start(minutes); }
      catch (error) { active = false; controller.stop(); tracker.stop(); throw error; }
    },
    update(minutes) { if (!active) throw new Error('Application idle controller not started'); controller.update(minutes); },
    check() { if (active) controller.check(); },
    // Must only be called after the caller has verified the password.
    unlock() {
      if (!active || !controller.isLocked()) return false;
      if (!tracker.unlock()) return false;
      return controller.unlock();
    },
    stop() {
      if (!active) return;
      active = false;
      try { controller.stop(); } finally { tracker.stop(); }
    },
    isLocked: () => controller.isLocked(),
  };
}
module.exports = {createApplicationIdleController};
