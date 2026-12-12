'use strict';
const { db } = require('./db');
const { createAuthSessionStore } = require('./auth-session-store');
// Shared by API authorization and RDP; legacy clients still use legacy tokens.
const sessions = createAuthSessionStore(db);
// Expired or invalidated sessions are removed after startup and periodically.
try { sessions.cleanup(); } catch { console.error('[auth] Не удалось очистить сеансы.'); }
const timer = setInterval(() => { try { sessions.cleanup(); } catch { console.error('[auth] Не удалось очистить сеансы.'); } }, 60 * 60 * 1000);
timer.unref();
module.exports = { sessions };
