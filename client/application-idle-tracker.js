'use strict';
// Experimental primitive only: it is not connected to app startup, an input
// hook, or production lock. The input source MUST attribute actual user input
// to the manager's windows; web content and remote traffic are not trusted.
const {performance} = require('node:perf_hooks');
function createApplicationIdleTracker({startInput, now = () => performance.now(), beforeActivity = () => {}, onActivityFailure = () => {}} = {}) {
  if (typeof startInput !== 'function' || typeof now !== 'function' || typeof beforeActivity !== 'function' || typeof onActivityFailure !== 'function') throw new TypeError('Invalid activity tracker dependencies');
  let state = 'stopped', generation = 0, lastTime = null, lastActivity = null, teardown = null, failure = null;
  function clock() {
    const value = now();
    if (!Number.isFinite(value) || value < 0 || (lastTime !== null && value < lastTime)) throw new Error('Монотонные часы недоступны.');
    lastTime = value; return value;
  }
  function fail(error) { failure ||= error instanceof Error ? error : new Error('Источник активности недоступен.'); }
  function check() {
    if (state === 'stopped') throw new Error('Отслеживание активности не запущено.');
    if (failure) throw failure;
  }
  function start() {
    if (state !== 'stopped') throw new Error('Отслеживание активности уже запущено.');
    const current = ++generation; failure = null; lastTime = null; state = 'active';
    try {
      lastActivity = clock();
      // Neither keys nor coordinates cross this boundary. Ignore stale source
      // callbacks and input while locked; neither grants another session time.
      const note = () => {
        if (current !== generation || state !== 'active' || failure) return;
        try {
          // A delayed timer must not let the first input after the deadline
          // reset inactivity before the controller has checked the old value.
          beforeActivity();
          if (current !== generation || state !== 'active' || failure) return;
          lastActivity = clock();
        } catch (error) {
          fail(error);
          // The input callback cannot throw into the native source. Notify the
          // owner immediately rather than waiting for the next timer tick.
          try { onActivityFailure(failure); } catch {}
        }
      };
      const unavailable = error => { if (current === generation && state !== 'stopped') fail(error); };
      const dispose = startInput({note, unavailable});
      if (typeof dispose !== 'function') throw new TypeError('Input source must provide teardown');
      teardown = dispose;
      if (failure) throw failure;
    } catch (error) {
      ++generation; state = 'stopped';
      try { teardown?.(); } catch {} teardown = null; lastTime = lastActivity = null; failure = null;
      throw error;
    }
  }
  function idleSeconds() { check(); try { return (clock() - lastActivity) / 1000; } catch (error) { fail(error); throw failure; } }
  function lock() { check(); state = 'locked'; }
  function unlock() {
    check(); if (state !== 'locked') return false;
    try { lastActivity = clock(); } catch (error) { fail(error); throw failure; }
    state = 'active'; return true;
  }
  async function ready() {
    const current = generation, source = teardown;
    if (state === 'stopped' || failure || !source) return false;
    try {
      if (source.ready && await source.ready !== true) return false;
      return current === generation && state !== 'stopped' && !failure;
    } catch { return false; }
  }
  function stop() {
    if (state === 'stopped') return;
    ++generation; state = 'stopped'; const dispose = teardown; teardown = null;
    try { dispose?.(); } finally { lastTime = lastActivity = null; failure = null; }
  }
  return {start, stop, idleSeconds, lock, unlock, ready};
}
module.exports = {createApplicationIdleTracker};
