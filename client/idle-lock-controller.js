'use strict';
// Main-process timing only. This controller does not show a lock screen or
// authenticate; callers must keep the manager hidden until verification.
function createIdleLockController({powerMonitor, onLock, onRelock = () => {}, onError = () => {}, intervalMs = 1000, setIntervalFn = setInterval, clearIntervalFn = clearInterval}) {
  if (!powerMonitor || typeof powerMonitor.getSystemIdleTime !== 'function' || typeof powerMonitor.on !== 'function' || typeof powerMonitor.removeListener !== 'function' || typeof onLock !== 'function' || typeof onRelock !== 'function' || typeof onError !== 'function' || !Number.isSafeInteger(intervalMs) || intervalMs < 100) throw new TypeError('Invalid idle-lock dependencies');
  let timer = null, active = false, locked = false, minutes = 15;
  function duration(value) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 1440) throw new TypeError('Некорректный таймаут блокировки.');
    return value;
  }
  function lock(reason) {
    if (!active || locked) return false;
    // Latch first: a failure to draw a lock screen must never mark it unlocked.
    locked = true;
    try { onLock(reason); } catch (error) { try { onError(error); } catch {} }
    return true;
  }
  function check() {
    if (!active || locked) return;
    try {
      const seconds = powerMonitor.getSystemIdleTime();
      if (!Number.isFinite(seconds) || seconds < 0) throw new Error('Состояние бездействия недоступно.');
      if (seconds >= minutes * 60) lock('idle');
    } catch (error) { try { onError(error); } catch {} lock('idle-unavailable'); }
  }
  function securityEvent(reason) {
    if (!active) return;
    if (locked) { try { onRelock(reason); } catch (error) { try { onError(error); } catch {} } }
    else lock(reason);
  }
  function onOsLock() { securityEvent('system-lock'); }
  function onSuspend() { securityEvent('suspend'); }
  function start(value) {
    minutes = duration(value);
    if (!active) {
      active = true;
      powerMonitor.on('lock-screen', onOsLock);
      powerMonitor.on('suspend', onSuspend);
      timer = setIntervalFn(check, intervalMs);
      timer?.unref?.();
    }
    check();
  }
  function update(value) { minutes = duration(value); check(); }
  // The caller must enforce password reauthentication before invoking unlock.
  function unlock() { if (!active || !locked) return false; locked = false; return true; }
  // Used only when the client session actually ends, not as a lock bypass.
  function stop() {
    if (timer !== null) clearIntervalFn(timer);
    timer = null;
    powerMonitor.removeListener('lock-screen', onOsLock);
    powerMonitor.removeListener('suspend', onSuspend);
    active = false; locked = false;
  }
  return {start, update, lock, check, unlock, stop, isLocked:() => locked, isActive:() => active};
}
module.exports = {createIdleLockController};
