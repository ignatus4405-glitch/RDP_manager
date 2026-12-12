'use strict';
const crypto = require('node:crypto');
const path = require('node:path');
const {isExpectedDocument, requireWindowFrame} = require('./ipc-access');
const mainPage = path.join(__dirname, 'renderer', 'index.html');

// Main-process half of the future lock token handoff. The caller registers
// acknowledge as a sender-checked IPC handler; the lock window never sees it.
function createLockTokenBridge({getMainWindow, timeoutMs = 5000, makeId = () => crypto.randomBytes(32).toString('base64url')}) {
  if (typeof getMainWindow !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || typeof makeId !== 'function') throw new TypeError('Invalid bridge dependencies');
  let pending = null;
  function cancel() { if (pending) pending.finish(false); }
  function install(token, identity) {
    if (pending) return Promise.resolve(false);
    const window = getMainWindow();
    const wc = window && !window.isDestroyed() && window.webContents;
    if (!wc || wc.isDestroyed() || !isExpectedDocument(wc.mainFrame?.url, mainPage) || typeof token !== 'string' || !token || token.length > 16384 || /[\r\n]/.test(token) ||
      !identity || typeof identity.server !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(identity.sessionId || '') || !Number.isSafeInteger(identity.userId) || identity.userId < 1 || typeof identity.username !== 'string' || !identity.username || identity.username.length > 100) return Promise.resolve(false);
    let id;
    try { id = makeId(); } catch { return Promise.resolve(false); }
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(id)) return Promise.resolve(false);
    return new Promise(resolve => {
      const entry = {id, window, frame:wc.mainFrame, finish};
      let timer;
      function abort() { finish(false); }
      function navigation(_event, _url, _inPlace, isMainFrame) { if (isMainFrame !== false) abort(); }
      function finish(ok) {
        if (pending !== entry) return;
        pending = null; clearTimeout(timer);
        wc.removeListener('did-start-navigation', navigation);
        wc.removeListener('render-process-gone', abort);
        wc.removeListener('destroyed', abort);
        window.removeListener('closed', abort);
        resolve(ok);
      }
      pending = entry;
      wc.on('did-start-navigation', navigation); wc.on('render-process-gone', abort); wc.on('destroyed', abort); window.on('closed', abort);
      timer = setTimeout(abort, timeoutMs); timer.unref?.();
      try { wc.send('idle-lock-install-token', {id, token, identity:{server:identity.server,sessionId:identity.sessionId,userId:identity.userId,username:identity.username}}); }
      catch { finish(false); }
    });
  }
  function acknowledge(event, id, accepted) {
    const entry = pending;
    if (!entry) return false;
    requireWindowFrame(event, entry.window, mainPage);
    if (getMainWindow() !== entry.window || event.senderFrame !== entry.frame || typeof id !== 'string' || id !== entry.id || typeof accepted !== 'boolean') return false;
    entry.finish(accepted);
    return true;
  }
  return {install, acknowledge, cancel};
}
module.exports = {createLockTokenBridge};
