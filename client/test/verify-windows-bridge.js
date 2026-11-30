'use strict';
const path = require('node:path');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { passwords } = require('../../server/src/password-hasher');
(async () => {
  const db = new DatabaseSync(path.join(process.env.RDP_BRIDGE_TEST_DATA, 'rdp-manager.db'));
  try {
    const users = db.prepare('SELECT username, password_hash FROM users').all();
    assert.equal(users.length, 1);
    assert.equal(users[0].username, 'admin');
    assert.equal(await passwords.verify('Пароль для мастера 123!', users[0].password_hash), true);
  } finally { db.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
