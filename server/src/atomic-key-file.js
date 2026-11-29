'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Publish complete key bytes in the same directory without overwriting a key
// published by another process. Filesystem must support same-volume hard links.
function publishKeyFile(keyPath, value) {
  const tmp = path.join(path.dirname(keyPath), `.key-${crypto.randomBytes(16).toString('hex')}.tmp`);
  let created = false;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    created = true;
    try { fs.writeFileSync(fd, value); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try { fs.linkSync(tmp, keyPath); return Buffer.from(value); }
    catch (error) { if (error.code !== 'EEXIST') throw error; return fs.readFileSync(keyPath); }
  } finally {
    if (created) fs.unlinkSync(tmp);
  }
}
module.exports = { publishKeyFile };
