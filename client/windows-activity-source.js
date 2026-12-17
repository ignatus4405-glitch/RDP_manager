'use strict';
// Experimental adapter; not connected to app startup or included in builds.
// The native helper supplies only READY/ALIVE/ACTIVITY, never input contents.
const {spawn} = require('node:child_process');
const {performance} = require('node:perf_hooks');
function createWindowsActivitySource({executable, handle, ownerPid = process.pid, spawnProcess = spawn, now = () => performance.now(), intervalMs = 1000, timeoutMs = 5000, setIntervalFn = setInterval, clearIntervalFn = clearInterval} = {}) {
  if (typeof executable !== 'string' || !executable || typeof handle !== 'string' || !/^[1-9][0-9]{0,19}$/.test(handle) || (!Number.isSafeInteger(ownerPid) || ownerPid < 1 || ownerPid > 0xffffffff) || typeof spawnProcess !== 'function' || typeof now !== 'function' || !Number.isSafeInteger(intervalMs) || intervalMs < 100 || !Number.isSafeInteger(timeoutMs) || timeoutMs < intervalMs * 2) throw new TypeError('Invalid activity source dependencies');
  return ({note, unavailable}) => {
    if (typeof note !== 'function' || typeof unavailable !== 'function') throw new TypeError('Invalid activity callbacks');
    let child, timer = null, stopped = false, failed = false, cleaned = false, ready = false, buffer = '', lastTime, lastHeartbeat;
    let resolveReady;
    const readiness = new Promise(resolve => { resolveReady = resolve; });
    function readClock() {
      const value = now();
      if (!Number.isFinite(value) || value < 0 || (lastTime !== undefined && value < lastTime)) throw new Error('Activity source clock unavailable');
      lastTime = value; return value;
    }
    function cleanup() {
      if (cleaned) return; cleaned = true;
      if (timer !== null) clearIntervalFn(timer); timer = null;
      try { child?.stdin?.end(); } catch {}
      try { child?.kill(); } catch {}
    }
    function fail() {
      if (stopped || failed) return;
      failed = true; resolveReady(false); cleanup();
      try { unavailable(new Error('Windows activity source unavailable')); } catch {}
    }
    try {
      lastHeartbeat = readClock();
      const env = {...process.env}; delete env.ELECTRON_RUN_AS_NODE;
      child = spawnProcess(executable, [handle, String(ownerPid)], {windowsHide:true, stdio:['pipe','pipe','ignore'], env});
      if (!child || !child.stdout || !child.stdin || typeof child.on !== 'function') throw new Error('Invalid helper process');
      child.on('error', fail); child.on('exit', fail); child.stdout.on('error', fail); child.stdout.on('end', fail); child.stdin.on?.('error', fail);
      child.stdout.on('data', chunk => {
        if (stopped || failed) return;
        try {
          buffer += chunk.toString('utf8');
          if (buffer.length > 256 || /[^A-Z\n]/.test(buffer)) return fail();
          let pos;
          while ((pos = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, pos); buffer = buffer.slice(pos + 1);
            // Do not let a late queued heartbeat or input revive a source whose
            // deadline has already elapsed, even if the timer callback is late.
            const receivedAt = readClock();
            if (receivedAt - lastHeartbeat > timeoutMs) return fail();
            if (line === 'READY' && !ready) { ready = true; lastHeartbeat = receivedAt; resolveReady(true); }
            else if (line === 'ALIVE' && ready) lastHeartbeat = receivedAt;
            else if (line === 'ACTIVITY' && ready) note();
            else return fail();
          }
        } catch { fail(); }
      });
      timer = setIntervalFn(() => { try { if (readClock() - lastHeartbeat > timeoutMs) fail(); } catch { fail(); } }, intervalMs);
      timer?.unref?.();
    } catch (error) { stopped = true; cleanup(); throw error; }
    const dispose = () => { if (stopped) return; stopped = true; resolveReady(false); cleanup(); };
    dispose.ready = readiness;
    return dispose;
  };
}
module.exports = {createWindowsActivitySource};
