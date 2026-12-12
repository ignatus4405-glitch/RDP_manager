'use strict';
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  else root.createLockTokenReceiver = factory;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createLockTokenReceiver({identity, accept}) {
  if (typeof identity !== 'function' || typeof accept !== 'function') throw new TypeError('Invalid token receiver');
  function normalized(value) {
    try {
      const u = new URL(value);
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) return null;
      return u.href.replace(/\/+$/, '');
    } catch { return null; }
  }
  return function receive(message) {
    try {
      const bound = message?.identity, current = identity();
      if (!bound || !current || current.closing || !Number.isSafeInteger(current.epoch) || !normalized(current.server) || normalized(current.server) !== normalized(bound.server) || current.sessionId !== bound.sessionId || current.username !== bound.username || current.userId !== bound.userId || typeof message.token !== 'string' || !message.token || message.token.length > 16384 || /[\r\n]/.test(message.token)) return false;
      return accept({token:message.token, session_id:bound.sessionId}, current) === true;
    } catch { return false; }
  };
});
