'use strict';
const { makeLoginEvent } = require('./login-alerts');

// Journal is stored with the application database and participates in backups.
// Cleanup removes records logically; SQLite/WAL backups may retain old pages.
function createLoginJournal(db, { now = Date.now, maxEntries = 10000, maxAgeMs = 30 * 24 * 60 * 60 * 1000 } = {}) {
  const insert = db.prepare('INSERT INTO login_journal (occurred_at, kind, username, ip) VALUES (?, ?, ?, ?)');
  const expire = db.prepare('DELETE FROM login_journal WHERE occurred_at < ?');
  const trim = db.prepare('DELETE FROM login_journal WHERE id <= COALESCE((SELECT id FROM login_journal ORDER BY id DESC LIMIT 1 OFFSET ?), 0)');
  const recent = db.prepare('SELECT id, occurred_at AS at, kind, username, ip FROM login_journal WHERE id < ? ORDER BY id DESC LIMIT 201');
  const failures = db.prepare("SELECT id, occurred_at AS at, kind, username, ip FROM login_journal WHERE id < ? AND kind IN ('failed', 'blocked') ORDER BY id DESC LIMIT 201");
  function cleanup() { expire.run(now() - maxAgeMs); trim.run(maxEntries); }
  function record(kind, { username, ip }) {
    if (!['success', 'failed', 'blocked'].includes(kind)) throw new Error('Invalid login event');
    const event = makeLoginEvent(kind, username, ip, now());
    db.exec('BEGIN IMMEDIATE');
    try { insert.run(event.at, event.kind, event.username, event.ip); cleanup(); db.exec('COMMIT'); }
    catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
  }
  function list(before = Number.MAX_SAFE_INTEGER, includeSuccess = true) { cleanup(); const rows = (includeSuccess ? recent : failures).all(before); const hasMore = rows.length > 200; const events = rows.slice(0, 200); return { events, nextCursor: hasMore ? events[events.length - 1].id : null }; }
  return { record, list, cleanup };
}
module.exports = { createLoginJournal };
