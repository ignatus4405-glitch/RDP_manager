'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function defaultAlive(value) {
  try { process.kill(value, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; } // inaccessible is not dead
}

// Pre-arm before automatic restoration or any protected content is shown.
// An existing marker means a previous or parallel process may have locked or
// crashed: automatic restore must be denied. No token/password is stored.
// This is a local crash-recovery mechanism, not protection from an attacker
// running as the same operating-system user or administrator.
function createLockRecoveryGuard({directory, pid = process.pid, random = () => crypto.randomBytes(24).toString('hex'), isAlive = defaultAlive, mayRelease = () => false, mayCleanStale = () => false, io = fs}) {
  if (typeof directory !== 'string' || !directory || !Number.isSafeInteger(pid) || pid < 1 || typeof random !== 'function' || typeof isAlive !== 'function' || typeof mayRelease !== 'function' || typeof mayCleanStale !== 'function') throw new TypeError('Invalid recovery dependencies');
  let ownPath = null, ownContents = null, attempted = false, armed = false, allowed = false, boundHash = null;
  const pattern = /^session-([1-9]\d*)-([a-f0-9]{48})\.lock$/;
  function arm() {
    if (attempted) return {armed, restoreAllowed:allowed};
    attempted = true;
    try {
      io.mkdirSync(directory, {recursive:true, mode:0o700});
      const nonce = random();
      if (typeof nonce !== 'string' || !/^[a-f0-9]{48}$/.test(nonce)) throw new Error('Invalid nonce');
      const file = path.join(directory, `session-${pid}-${nonce}.lock`);
      const contents = `v1:${pid}:${nonce}\n`;
      const fd = io.openSync(file, 'wx', 0o600);
      try { io.writeFileSync(fd, contents, 'utf8'); io.fsyncSync(fd); }
      finally { io.closeSync(fd); }
      ownPath = file; ownContents = contents; armed = true;
      // Checking after creation makes concurrent startups fail closed: at most
      // the first process can see its marker alone and restore automatically.
      const entries = io.readdirSync(directory);
      allowed = entries.length === 1 && entries[0] === path.basename(file);
    } catch { allowed = false; }
    return {armed, restoreAllowed:allowed};
  }
  function identityHash(identity) {
    if (!identity || typeof identity.server !== 'string' || identity.server.length > 2048 || !Number.isSafeInteger(identity.userId) || identity.userId < 1 || typeof identity.username !== 'string' || !identity.username || identity.username.length > 100) throw new TypeError('Invalid identity');
    const url = new URL(identity.server);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new TypeError('Invalid server');
    const server = url.href.replace(/\/+$/, '');
    return crypto.createHash('sha256').update(JSON.stringify([server, identity.userId, identity.username])).digest('hex');
  }
  // Bind before showing any protected content. The input must be derived from
  // an authenticated server response, never from unverified renderer fields.
  function bindIdentity(identity) {
    if (!armed || !ownPath) return false;
    let temp = null, tempCreated = false;
    try {
      const hash = identityHash(identity);
      if (boundHash) return boundHash === hash;
      const stat = io.lstatSync(ownPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 || io.readFileSync(ownPath, 'utf8') !== ownContents) return false;
      const match = pattern.exec(path.basename(ownPath));
      if (!match) return false;
      const contents = `v2:${pid}:${match[2]}:${hash}\n`;
      temp = ownPath + '.tmp';
      const fd = io.openSync(temp, 'wx', 0o600); tempCreated = true;
      try { io.writeFileSync(fd, contents, 'utf8'); io.fsyncSync(fd); }
      finally { io.closeSync(fd); }
      io.renameSync(temp, ownPath); temp = null;
      ownContents = contents; boundHash = hash;
      return true;
    } catch { return false; }
    finally { if (temp && tempCreated) { try { io.unlinkSync(temp); } catch {} } }
  }
  // Only the main process may call this AFTER it has independently verified a
  // password with the server. Never expose this operation directly to renderer.
  // Markers of live/inaccessible processes and unrecognized entries are kept.
  function clearStaleAfterPassword(identity) {
    if (!armed) return false;
    try {
      const hash = identityHash(identity);
      if (!boundHash || hash !== boundHash || mayCleanStale(identity) !== true) return false;
      for (const name of io.readdirSync(directory)) {
        const match = pattern.exec(name);
        if (!match || name === path.basename(ownPath)) continue;
        const otherPid = Number(match[1]);
        if (!Number.isSafeInteger(otherPid) || otherPid < 1 || otherPid === pid || isAlive(otherPid)) continue;
        const file = path.join(directory, name);
        const stat = io.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256) continue;
        if (io.readFileSync(file, 'utf8') !== `v2:${otherPid}:${match[2]}:${hash}\n`) continue;
        try { io.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      // Success means no other marker remains. Live, unknown or other-account
      // markers still prohibit future automatic restoration.
      return io.readdirSync(directory).every(name => name === path.basename(ownPath));
    } catch { return false; }
  }
  // Only an orderly, unlocked application exit may call release. A locked or
  // unclean exit deliberately leaves the marker for the next process.
  function release() {
    if (!armed || !ownPath) return false;
    try {
      if (mayRelease() !== true) return false;
      const stat = io.lstatSync(ownPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 || io.readFileSync(ownPath, 'utf8') !== ownContents) return false;
      io.unlinkSync(ownPath); armed = false; allowed = false; return true;
    } catch { return false; }
  }
  return {arm, bindIdentity, clearStaleAfterPassword, release, isArmed:() => armed, isBound:() => !!boundHash};
}
module.exports = {createLockRecoveryGuard};
