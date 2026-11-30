'use strict';

// Local installer protocol: exactly one JSON document on stdin. No password in
// argv, environment, logs or response. The installer must keep the pipe private.
const MAX_INPUT_BYTES = 8192;
async function readBytes(input) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of input) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_INPUT_BYTES) throw new Error('INPUT_TOO_LARGE');
    chunks.push(buffer);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

async function readSetupInput(input) {
  const value = JSON.parse(await readBytes(input));
  if (!value || Array.isArray(value) || typeof value !== 'object' ||
      Object.keys(value).length !== 1 || typeof value.password !== 'string') throw new Error('INVALID_INPUT');
  return value.password;
}

async function runInitialSetup({ input = process.stdin, output = process.stdout, raw = false } = {}) {
  // Open the DB only when this local command is invoked. The HTTP server is
  // never imported or started in this path.
  const { db, provisionInitialAdmin } = require('./db');
  try {
    const password = raw ? await readBytes(input) : await readSetupInput(input);
    const result = await provisionInitialAdmin(password);
    output.write(JSON.stringify({ status: result.created ? 'created' : 'already_initialized' }) + '\n');
    return 0;
  } catch (error) {
    // Do not print arbitrary exceptions or parsed input, which may contain secrets.
    const code = error.code === 'INITIAL_PASSWORD_POLICY' ? 'INITIAL_PASSWORD_POLICY' : 'SETUP_FAILED';
    output.write(JSON.stringify({ status: 'error', code }) + '\n');
    return raw && code === 'INITIAL_PASSWORD_POLICY' ? 3 : 1;
  } finally { db.close(); }
}
// Exit 2 means a fresh database; any other error fails closed. This command
// does not accept or expose a password and does not start the server.
async function runSetupStatus({ output = process.stdout } = {}) {
  const { db } = require('./db');
  try {
    const initialized = Boolean(db.prepare('SELECT 1 FROM users LIMIT 1').get());
    output.write(JSON.stringify({ status: initialized ? 'already_initialized' : 'needs_setup' }) + '\n');
    return initialized ? 0 : 2;
  } finally { db.close(); }
}
module.exports = { readSetupInput, runInitialSetup, runSetupStatus, MAX_INPUT_BYTES };
