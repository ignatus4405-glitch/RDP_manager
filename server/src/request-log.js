'use strict';
// Only fixed route shapes are logged. Unknown paths, parameter values and all
// query strings may contain credentials supplied by a client or proxy.
const fixedRoutes = new Set(['/api/health', '/api/login', '/api/security/login-alerts', '/api/security/login-journal', '/api/connection-journal', '/api/connection-journal/start', '/api/auth/logout', '/api/auth/logout-all', '/api/auth/refresh', '/api/auth/unlock', '/api/auth/reauth', '/api/security/lock-settings', '/api/auth/sessions', '/api/auth/sessions/revoke', '/api/me', '/api/change-password', '/api/users', '/api/rdp/ticket', '/api/connections', '/api/connections/meta', '/api/documents', '/api/stats']);
const patterns = [
  [/^\/api\/connection-journal\/\d+\/event$/, '/api/connection-journal/:id/event'],
  [/^\/api\/users\/\d+\/reset-password$/, '/api/users/:id/reset-password'],
  [/^\/api\/users\/\d+$/, '/api/users/:id'],
  [/^\/api\/connections\/\d+\/secret$/, '/api/connections/:id/secret'],
  [/^\/api\/connections\/\d+$/, '/api/connections/:id'],
  [/^\/api\/documents\/\d+$/, '/api/documents/:id'],
];
function safeRequestPath(originalUrl) {
  const pathname = String(originalUrl || '').split('?', 1)[0];
  if (fixedRoutes.has(pathname)) return pathname;
  for (const [pattern, route] of patterns) if (pattern.test(pathname)) return route;
  return '/api/[other]';
}
module.exports = { safeRequestPath };
