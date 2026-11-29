'use strict';
const { performance } = require('node:perf_hooks');

function parseApiRateLimit(value = process.env.RDP_MANAGER_API_RATE_LIMIT) {
  if (value === undefined) return 300;
  const text = String(value);
  if (!/^[0-9]+$/.test(text) || Number(text) < 1 || Number(text) > 100000) throw new Error('RDP_MANAGER_API_RATE_LIMIT должен быть целым числом от 1 до 100000.');
  return Number(text);
}

// Fixed windows, bounded memory, and socket IPs only; independent per process.
function createApiRateLimiter({ limit = parseApiRateLimit(), windowMs = 60_000, maxEntries = 10_000, now = () => performance.now() } = {}) {
  limit = parseApiRateLimit(limit);
  const entries = new Map();
  let nextSweep = 0;
  function take(ip) {
    const time = now();
    if (time >= nextSweep) {
      for (const [key, item] of entries) if (item.until <= time) entries.delete(key);
      nextSweep = time + 1000;
    }
    const key = String(ip || 'unknown').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
    let entry = entries.get(key);
    if (entry && entry.until <= time) { entries.delete(key); entry = null; }
    if (!entry) {
      if (entries.size >= maxEntries) return { allowed: false, status: 503, retry: 1 };
      entry = { count: 0, until: time + windowMs }; entries.set(key, entry);
    }
    if (entry.count >= limit) return { allowed: false, status: 429, retry: Math.max(1, Math.ceil((entry.until - time) / 1000)) };
    entry.count++;
    return { allowed: true };
  }
  function middleware(req, res, next) {
    const result = take(req.socket.remoteAddress);
    if (result.allowed) return next();
    res.setHeader('Retry-After', String(result.retry));
    return res.status(result.status).json(result.status === 429
      ? { error: 'Слишком много запросов. Повторите попытку позже.', code: 'RATE_LIMITED' }
      : { error: 'Сервер занят. Повторите попытку позже.', code: 'RATE_LIMIT_CAPACITY' });
  }
  return { take, middleware };
}
module.exports = { createApiRateLimiter, parseApiRateLimit };
