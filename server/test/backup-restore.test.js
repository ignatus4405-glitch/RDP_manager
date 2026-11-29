'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const dbModule = path.resolve(__dirname, '../src/db.js');
const secretsModule = path.resolve(__dirname, '../src/connection-secrets.js');
const script = `
const assert = require('node:assert/strict');
const { db, DATA_DIR, getTokenSecret, seedDefaultAdmin } = require(${JSON.stringify(dbModule)});
const vault = require(${JSON.stringify(secretsModule)}).createConnectionSecrets({ db, dataDir: DATA_DIR });
const { passwords } = require(${JSON.stringify(path.resolve(__dirname, '../src/password-hasher.js'))});
(async () => { await seedDefaultAdmin();
if (process.argv[1] === 'create') {
  db.prepare("INSERT INTO connections (type,name,address) VALUES ('rdp','backup test','example.test')").run();
  vault.save(1, 'test secret');
  db.prepare("INSERT INTO documents (title,content) VALUES ('backup document','test content')").run();
  process.stdout.write(getTokenSecret());
} else {
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(db.prepare('SELECT name FROM connections WHERE id=1').get().name, 'backup test');
  assert.equal(db.prepare('SELECT content FROM documents WHERE title=?').get('backup document').content, 'test content');
  assert.equal(vault.read(1), 'test secret');
  assert.ok(await passwords.verify('backup-admin-password', db.prepare("SELECT password_hash FROM users WHERE username='admin'").get().password_hash));
  process.stdout.write(getTokenSecret());
}
db.close(); })().catch(err => { console.error(err); process.exitCode=1; });
`;

test('offline backup restores database, login hash and both independent keys', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdpm-backup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const original = path.join(root, 'original'); const backup = path.join(root, 'backup'); const restored = path.join(root, 'restored');
  const run = (dir, mode) => {
    const env = { ...process.env, RDP_MANAGER_DATA: dir, RDP_MANAGER_ADMIN_PASSWORD: 'backup-admin-password' };
    delete env.RDP_MANAGER_SECRET;
    return execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', script, mode], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  };
  const tokenKey = run(original, 'create'); // child exits and closes SQLite before copy
  assert.ok(fs.existsSync(path.join(original, 'secret.key')));
  assert.ok(fs.existsSync(path.join(original, 'connection-secrets.key')));
  fs.cpSync(original, backup, { recursive: true });
  fs.cpSync(backup, restored, { recursive: true });
  assert.equal(run(restored, 'verify'), tokenKey);
  fs.unlinkSync(path.join(restored, 'connection-secrets.key'));
  assert.throws(() => run(restored, 'verify')); // missing key must not silently generate a replacement
  assert.equal(fs.existsSync(path.join(restored, 'connection-secrets.key')), false);
});
