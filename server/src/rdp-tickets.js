'use strict';
const crypto = require('node:crypto');

// The serialized browser origin (including Electron's opaque "null") is
// bound to the authenticated ticket request. Missing Origin is a distinct
// native-client case, not a wildcard. Never trust forwarded headers.
function requestOrigin(req) {
  const raw = req.rawHeaders || [];
  let count = 0;
  for (let i = 0; i < raw.length; i += 2) if (raw[i].toLowerCase() === 'origin') count++;
  if (count > 1) return {valid:false};
  const origin = req.headers?.origin;
  if (origin === undefined) return {valid:true, origin:null};
  if (origin === 'null' || origin === 'file://') return {valid:true, origin};
  if (typeof origin !== 'string' || origin.length > 2048) return {valid:false};
  try {
    const parsed = new URL(origin);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin) return {valid:false};
    return {valid:true, origin};
  } catch { return {valid:false}; }
}


// Additional explicitly configured browser origins are exact serialized HTTP(S)
// origins. The local Electron client and non-browser clients have separate
// compatibility rules and never gain authority solely from this header.
function parseAllowedOrigins(value = '') {
  if (typeof value !== 'string' || value.length > 8192) throw new Error('Некорректный RDP_MANAGER_RDP_ORIGINS.');
  if (!value.trim()) return new Set();
  const entries = value.split(',').map(x => x.trim());
  if (entries.length > 64 || entries.some(x => !x)) throw new Error('Некорректный RDP_MANAGER_RDP_ORIGINS.');
  for (const origin of entries) {
    const parsed = requestOrigin({headers:{origin},rawHeaders:['Origin',origin]});
    if (!parsed.valid || origin === 'null' || origin === 'file://') throw new Error('Некорректный RDP_MANAGER_RDP_ORIGINS: укажите полные HTTP(S) origins.');
  }
  return new Set(entries);
}
function allowedRequestOrigin(req, origin, allowlist) {
  if (origin === null || origin === 'null' || origin === 'file://') return true;
  if (allowlist.has(origin)) return true;
  // Host is used only for the same-host browser case, never as proof of client
  // identity; the authenticated token and one-shot ticket remain mandatory.
  try {
    const host = req.headers.host;
    if (typeof host !== 'string' || !host || /[\s\/@?#]/.test(host)) return false;
    const target = new URL(`http://${host}`);
    return target.host === host.toLowerCase() && new URL(origin).host === target.host;
  } catch { return false; }
}

function createTicketStore({ now = Date.now, ttl = 30000, capacity = 4096 } = {}) {
  const tickets = new Map();
  function issue(info) {
    const time = now();
    for (const [key, value] of tickets) if (value.expires <= time) tickets.delete(key);
    if (tickets.size >= capacity) return null;
    const ticket = crypto.randomBytes(32).toString('base64url');
    tickets.set(ticket, { ...info, expires: time + ttl });
    return ticket;
  }
  function consume(ticket, ip, origin = null) {
    if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) return null;
    const value = tickets.get(ticket);
    if (!value) return null;
    tickets.delete(ticket); // Consume even if the address or expiry is wrong.
    // Electron file documents omit Origin on fetch but send file:// on WS.
    // Only a ticket issued without Origin can use that compatibility case.
    const expected = value.origin ?? null;
    const matches = expected === origin || (expected === null && origin === 'file://');
    return value.expires > now() && value.ip === ip && matches ? value : null;
  }
  return { issue, consume };
}
module.exports = { requestOrigin, parseAllowedOrigins, allowedRequestOrigin, allowedOrigins:parseAllowedOrigins(process.env.RDP_MANAGER_RDP_ORIGINS), createTicketStore, rdpTickets: createTicketStore() };
