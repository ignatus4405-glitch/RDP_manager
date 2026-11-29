'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { publishKeyFile } = require('./atomic-key-file');

function createTokenSecretProvider({ dataDir, env = process.env }) {
  const keyPath = path.join(dataDir, 'secret.key');
  let cached;
  function validate(raw) {
    const secret = raw.toString('utf8').trim();
    if (!secret) throw new Error('Ключ подписи токенов пуст; восстановите его из резервной копии.');
    return secret;
  }
  return function getTokenSecret() {
    if (cached !== undefined) return cached;
    if (env.RDP_MANAGER_SECRET) { cached = env.RDP_MANAGER_SECRET; return cached; }
    try { cached = validate(fs.readFileSync(keyPath)); return cached; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const secret = crypto.randomBytes(48).toString('hex');
    cached = validate(publishKeyFile(keyPath, secret));
    return cached;
  };
}
module.exports = { createTokenSecretProvider };
