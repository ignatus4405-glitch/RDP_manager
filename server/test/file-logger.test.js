'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createFileLogger } = require('../src/file-logger');

test('file logger writes timestamped entries and rotates bounded log files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-manager-file-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logger = createFileLogger(dir, { maxBytes: 90, keepFiles: 2 });
  logger.write('INFO', 'first event');
  logger.write('WARN', 'x'.repeat(90));
  logger.write('ERROR', 'last event');

  const active = fs.readFileSync(logger.filePath, 'utf8');
  const rotated = fs.readFileSync(`${logger.filePath}.1`, 'utf8');
  assert.match(active, /\[ERROR\] last event/);
  assert.match(rotated, /\[WARN\]/);
  assert.match(active, /^\d{4}-\d\d-\d\dT/);
});

test('logger bounds individual entries, neutralizes newlines and prunes expired lines', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-log-age-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let time = Date.parse('2026-01-01T00:00:00.000Z');
  const logger = createFileLogger(dir, { maxBytes: 100, keepFiles: 2, maxAgeMs: 1000, now: () => time });
  t.after(() => logger.close());
  logger.write('INFO', 'old');
  time += 600;
  logger.write('INFO', 'new\nforged');
  time += 401;
  logger.cleanup();
  const text = fs.readFileSync(logger.filePath, 'utf8');
  assert.doesNotMatch(text, /old/); assert.match(text, /new forged/);
  logger.write('INFO', 'ёж'.repeat(200));
  for (const file of fs.readdirSync(dir)) assert.ok(fs.statSync(path.join(dir, file)).size <= 100);
  time += 1001; logger.cleanup();
  assert.equal(fs.readFileSync(logger.filePath, 'utf8'), '');
  assert.deepEqual(fs.readdirSync(dir), ['server.log']);
});

test('retention runs on startup for active and rotated logs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-log-start-cleanup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const active = path.join(dir, 'server.log');
  fs.writeFileSync(active, '2026-01-01T00:00:00.000Z [INFO] old\r\n2026-02-01T00:00:00.000Z [INFO] new\r\nold unparseable continuation\r\n');
  fs.writeFileSync(active + '.1', '2026-01-01T00:00:00.000Z [INFO] old archive\r\n');
  const logger = createFileLogger(dir, { now: () => Date.parse('2026-02-02T00:00:00.000Z'), maxAgeMs: 30 * 86400000 });
  t.after(() => logger.close());
  assert.equal(fs.readFileSync(active, 'utf8'), '2026-02-01T00:00:00.000Z [INFO] new\r\n');
  assert.equal(fs.existsSync(active + '.1'), false);
});
