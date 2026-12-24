'use strict';
// Experimental process adapter, not connected to remembered-session-store.
// Pipes carry sensitive bytes; no secrets are passed on the command line.
const {spawn} = require('node:child_process');
function createDirectDpapi({executable, platform = process.platform, spawnProcess = spawn, timeoutMs = 10000} = {}) {
  if (platform !== 'win32' || typeof executable !== 'string' || !executable || typeof spawnProcess !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 100) throw new TypeError('Invalid direct DPAPI dependencies');
  function run(mode, input) {
    if (!Buffer.isBuffer(input) || input.length < 1 || input.length > 65536) return Promise.reject(new TypeError('Invalid direct DPAPI input'));
    return new Promise((resolve, reject) => {
      let child, settled = false, total = 0, chunks = [], timer;
      function finish(error, result) {
        if (settled) return; settled = true;
        clearTimeout(timer);
        if (error) { try { child?.kill(); } catch {} chunks = []; reject(error); }
        else resolve(result);
      }
      try {
        child = spawnProcess(executable, [mode], {windowsHide:true, stdio:['pipe','pipe','ignore']});
        if (!child || !child.stdin || !child.stdout || typeof child.on !== 'function') throw new Error('Invalid DPAPI helper');
        child.on('error', () => finish(new Error('DPAPI helper unavailable')));
        child.stdin.on('error', () => finish(new Error('DPAPI helper input failed')));
        child.stdout.on('error', () => finish(new Error('DPAPI helper output failed')));
        child.stdout.on('data', chunk => {
          if (settled) return;
          total += chunk.length;
          if (total > 65536) return finish(new Error('Invalid DPAPI helper output'));
          chunks.push(Buffer.from(chunk));
        });
        child.on('close', code => {
          if (code !== 0 || !total) return finish(new Error('DPAPI operation failed'));
          const output = Buffer.concat(chunks, total); chunks = []; finish(null, output);
        });
        timer = setTimeout(() => finish(new Error('DPAPI helper timed out')), timeoutMs);
        timer.unref?.();
        child.stdin.end(input);
      } catch { finish(new Error('DPAPI helper unavailable')); }
    });
  }
  return {protect: input => run('protect', input), unprotect: input => run('unprotect', input)};
}
module.exports = {createDirectDpapi};
