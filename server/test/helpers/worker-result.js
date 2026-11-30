'use strict';
// Node can emit 'exit' before the final IPC message has been delivered. 'close'
// follows exit AND closure of all stdio/IPC channels, so only then is it safe
// to check that the worker returned a result.
function workerResult(child) {
  const result = new Promise((resolve, reject) => {
    let message;
    let received = false;
    child.on('message', value => {
      if (value !== 'ready') { received = true; message = value; }
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code !== 0 || !received) return reject(new Error(`worker closed: code=${code}, signal=${signal}, result=${received}`));
      resolve(message);
    });
  });
  // A worker may close while the caller is still waiting for the others to
  // become ready. Keep that early rejection handled until it is awaited.
  result.catch(() => {});
  return result;
}
function workerReady(child) {
  return new Promise((resolve, reject) => {
    child.once('message', message => message === 'ready' ? resolve() : reject(new Error('unexpected worker readiness message')));
    child.once('error', reject);
    child.once('close', (code, signal) => reject(new Error(`worker closed before ready: code=${code}, signal=${signal}`)));
  });
}
module.exports = { workerResult, workerReady };
