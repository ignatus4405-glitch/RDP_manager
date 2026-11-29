'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createConnectionSecrets } = require('../../src/connection-secrets');
const dir = process.argv[2]; let record;
const db = { prepare(sql) { return sql.startsWith('SELECT 1') ? { get: () => undefined } : { run: (_id, iv, ciphertext, tag) => { record = { iv: iv.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: tag.toString('base64') }; } }; } };
process.send('ready');
process.on('message', () => {
  try {
    createConnectionSecrets({ db, dataDir: dir }).save(1, 'shared-test-password');
    process.send({ key: fs.readFileSync(path.join(dir, 'connection-secrets.key')).toString('base64'), record }, () => process.disconnect());
  } catch (error) { process.send({ error: error.message }, () => process.disconnect()); }
});
