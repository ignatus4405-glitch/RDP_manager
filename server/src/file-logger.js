'use strict';

const fs = require('fs');
const path = require('path');
const util = require('util');

function createFileLogger(logDirectory, { filename = 'server.log', maxBytes = 5 * 1024 * 1024, keepFiles = 5, maxAgeMs = 30 * 24 * 60 * 60 * 1000, now = () => Date.now() } = {}) {
  if (!logDirectory) return null;
  fs.mkdirSync(logDirectory, { recursive: true });
  const filePath = path.join(logDirectory, filename);

  // Reap old entries even when a file contains both old and recent lines.
  // Each entry is one line; legacy continuation lines cannot be dated and
  // are discarded. This logger assumes one process owns the log directory.
  function cleanup() {
    const cutoff = now() - maxAgeMs;
    for (let index = 0; index <= keepFiles; index++) {
      const target = index ? `${filePath}.${index}` : filePath;
      let text;
      try { text = fs.readFileSync(target, 'utf8'); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      const kept = text.split(/\r?\n/).filter((line) => {
        const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) \[/.exec(line);
        const time = match ? Date.parse(match[1]) : NaN;
        return Number.isFinite(time) && time >= cutoff;
      });
      const result = kept.length ? kept.join('\r\n') + '\r\n' : '';
      if (result === text) continue;
      if (!result && index) fs.unlinkSync(target);
      else fs.writeFileSync(target, result, 'utf8');
    }
  }

  function rotate(incomingBytes) {
    let currentSize = 0;
    try { currentSize = fs.statSync(filePath).size; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (currentSize === 0 || currentSize + incomingBytes <= maxBytes) return;

    try { fs.unlinkSync(`${filePath}.${keepFiles}`); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (let index = keepFiles - 1; index >= 1; index -= 1) {
      try { fs.renameSync(`${filePath}.${index}`, `${filePath}.${index + 1}`); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    try { fs.renameSync(filePath, `${filePath}.1`); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  cleanup();
  const timer = setInterval(() => { try { cleanup(); } catch { /* retry on next sweep */ } }, 60 * 60 * 1000);
  timer.unref();
  return {
    filePath,
    cleanup,
    close() { clearInterval(timer); },
    write(level, message) {
      const header = `${new Date(now()).toISOString()} [${String(level).replace(/[^A-Z]/g, '').slice(0, 8)}] `;
      const budget = Math.max(0, maxBytes - Buffer.byteLength(header) - 2);
      let body = '', size = 0;
      for (const char of String(message).replace(/[\x00-\x1f\x7f]/g, ' ')) {
        const bytes = Buffer.byteLength(char);
        if (size + bytes > budget) break;
        body += char; size += bytes;
      }
      const entry = `${header}${body}\r\n`;
      rotate(Buffer.byteLength(entry));
      fs.appendFileSync(filePath, entry, { encoding: 'utf8' });
    },
  };
}

function installConsoleFileLogger({ logDirectory = process.env.RDP_MANAGER_LOG_DIR, ...options } = {}) {
  const logger = createFileLogger(logDirectory, options);
  if (!logger) return null;

  const original = {};
  const levels = { log: 'INFO', info: 'INFO', warn: 'WARN', error: 'ERROR' };
  for (const [method, level] of Object.entries(levels)) {
    original[method] = console[method];
    console[method] = (...args) => {
      original[method].apply(console, args);
      try { logger.write(level, util.format(...args)); } catch { /* Logging must never take the server down. */ }
    };
  }

  return {
    filePath: logger.filePath,
    restore() {
      for (const method of Object.keys(original)) console[method] = original[method];
      logger.close();
    },
  };
}

module.exports = { createFileLogger, installConsoleFileLogger };
