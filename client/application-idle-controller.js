'use strict';
// Experimental composition only. Not wired into application startup or builds.
// The caller must hide privileged windows on startup failure and must establish
// password proof before unlock. The input source must be independently trusted.
const {createApplicationIdleTracker} = require('./application-idle-tracker');
const {createIdleLockController} = require('./idle-lock-controller');

function createApplicationIdleController({powerMonitor, startInput, onLock, onRelock, onError, now, intervalMs, setIntervalFn, clearIntervalFn} = {}) {
  if (!powerMonitor || typeof powerMonitor.on !== 'function' || typeof powerMonitor.removeListener !== 'function' || typeof startInput !== 'function' || typeof onLock !== 'function' || (onRelock !== undefined && typeof onRelock !== 'function') || (onError !== undefined && typeof onError !== 'function')) throw new TypeError('Invalid application idle dependencies');
  let controller, active = false, generation = 0;
  const tracker = createApplicationIdleTracker({
    now,
    beforeActivity: () => { if (active) controller.check(); },
    onActivityFailure: () => { if (active) controller.check(); },
    startInput: callbacks => {
      const current = generation;
      return startInput({
        note: callbacks.note,
        unavailable: error => {
          if (current !== generation) return;
          callbacks.unavailable(error);
          if (!active) return;
          if (!controller.isLocked()) controller.check();
          else {
            // Invalidate an in-flight password proof even while already locked.
            try { onRelock?.('idle-unavailable'); } catch (failure) { try { onError?.(failure); } catch {} }
          }
        },
      });
    },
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
      generation++;
      try { tracker.start(); } catch (error) { generation++; throw error; }
      try { active = true; controller.start(minutes); }
      catch (error) { active = false; generation++; controller.stop(); tracker.stop(); throw error; }
    },
    async ready() { return active && await tracker.ready() && active; },
    update(minutes) { if (!active) throw new Error('Application idle controller not started'); controller.update(minutes); },
    check() { if (active) controller.check(); },
    lock(reason) { return active && controller.lock(reason); },
    // Must only be called after the caller has verified the password.
    unlock() {
      if (!active || !controller.isLocked()) return false;
      if (!tracker.unlock()) return false;
      return controller.unlock();
    },
    stop() {
      if (!active) return;
      active = false; generation++;
      try { controller.stop(); } finally { tracker.stop(); }
    },
    isLocked: () => controller.isLocked(),
  };
}
module.exports = {createApplicationIdleController};
