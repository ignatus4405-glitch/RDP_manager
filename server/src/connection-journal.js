'use strict';
// Client-reported connection lifecycle, not tamper-proof security auditing.
function createConnectionJournal(db, { now = Date.now, maxEntries = 10000, maxAgeMs = 30 * 24 * 60 * 60 * 1000 } = {}) {
  const expire = db.prepare('DELETE FROM connection_session_journal WHERE started_at < ?');
  const trim = db.prepare('DELETE FROM connection_session_journal WHERE id <= COALESCE((SELECT id FROM connection_session_journal ORDER BY id DESC LIMIT 1 OFFSET ?), 0)');
  function cleanup() { expire.run(now() - maxAgeMs); trim.run(maxEntries); }
  function start(user, connection, remoteUsername = null) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const id = db.prepare(`INSERT INTO connection_session_journal (user_id, token_version, username, remote_username, connection_id, connection_name, connection_type, started_at, outcome)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`).run(user.id, user.tokenVersion, user.username, remoteUsername, connection.id, connection.name, connection.type, now()).lastInsertRowid;
      cleanup(); db.exec('COMMIT'); return Number(id);
    } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
  }
  function event(user, id, event) {
    const time = now();
    if (event === 'connected') return db.prepare("UPDATE connection_session_journal SET outcome='connected', connected_at=? WHERE id=? AND user_id=? AND token_version=? AND outcome='pending' AND ended_at IS NULL").run(time, id, user.id, user.tokenVersion).changes;
    if (event === 'failed') return db.prepare("UPDATE connection_session_journal SET outcome='failed', ended_at=? WHERE id=? AND user_id=? AND token_version=? AND outcome='pending' AND ended_at IS NULL").run(time, id, user.id, user.tokenVersion).changes;
    if (event === 'unknown') return db.prepare("UPDATE connection_session_journal SET outcome='unknown' WHERE id=? AND user_id=? AND token_version=? AND outcome='pending' AND ended_at IS NULL").run(id, user.id, user.tokenVersion).changes;
    if (event === 'ended') return db.prepare("UPDATE connection_session_journal SET outcome=CASE WHEN outcome='pending' THEN 'unknown' ELSE outcome END, ended_at=? WHERE id=? AND user_id=? AND token_version=? AND outcome IN ('pending','connected') AND ended_at IS NULL").run(time, id, user.id, user.tokenVersion).changes;
    throw new Error('invalid event');
  }
  function list(filters = {}) {
    cleanup();
    const where = ['id < ?']; const params = [filters.before || Number.MAX_SAFE_INTEGER];
    if (filters.from !== undefined) { where.push('started_at >= ?'); params.push(filters.from); }
    if (filters.to !== undefined) { where.push('started_at < ?'); params.push(filters.to); }
    for (const [filter, column] of [['username', 'username'], ['remote_username', 'remote_username'], ['connection', 'connection_name']]) {
      if (filters[filter]) { where.push(`unicode_contains(${column}, ?) = 1`); params.push(filters[filter]); }
    }
    if (filters.type) { where.push('connection_type = ?'); params.push(filters.type); }
    if (filters.outcome) { where.push('outcome = ?'); params.push(filters.outcome); }
    const rows = db.prepare(`SELECT id, username, remote_username, connection_id, connection_name, connection_type, started_at, connected_at, ended_at, outcome FROM connection_session_journal WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT 201`).all(...params);
    const events = rows.slice(0, 200); return { events, nextCursor: rows.length > 200 ? events[events.length - 1].id : null };
  }
  return { start, event, list, cleanup };
}
module.exports = { createConnectionJournal };
