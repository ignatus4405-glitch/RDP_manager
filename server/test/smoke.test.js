'use strict';
/**
 * Смоук-тест сервера: поднимает настоящий процесс на случайном порту
 * с временным каталогом БД и проверяет основные сценарии API.
 * Запуск: npm test --workspace server
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { WebSocket } = require('ws');
const { createConnectionSecrets } = require('../src/connection-secrets');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(base, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) return true;
    } catch { /* ещё не поднялся */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

test('server smoke: health → login → CRUD → защита доступа', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-manager-test-'));
  // Simulate the connections table from a pre-migration installation.
  const oldDb = new DatabaseSync(path.join(dataDir, 'rdp-manager.db'));
  oldDb.exec(`CREATE TABLE connections (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL CHECK(type IN ('rdp','anydesk','rustdesk')), name TEXT NOT NULL, address TEXT NOT NULL, port INTEGER, category TEXT NOT NULL DEFAULT 'Общее', tags TEXT NOT NULL DEFAULT '', username TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO connections (type, name, address) VALUES ('rustdesk', 'Старое', '123');
    CREATE TABLE connection_secrets (connection_id INTEGER PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE, iv BLOB NOT NULL, ciphertext BLOB NOT NULL, tag BLOB NOT NULL);`);
  createConnectionSecrets({ db: oldDb, dataDir }).save(1, 'legacy-secret');
  oldDb.close();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'src', 'index.js')],
    {
      env: { ...process.env, RDP_MANAGER_ADMIN_PASSWORD: 'unique-smoke-admin-password', RDP_MANAGER_SECRET: 'smoke-session-test-secret', RDP_MANAGER_PORT: String(port), RDP_MANAGER_HOST: '127.0.0.1', RDP_MANAGER_DATA: dataDir, RDP_MANAGER_LOG_DIR: path.join(dataDir, 'logs') },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let childLog = '';
  child.stdout.on('data', (d) => { childLog += d; });
  child.stderr.on('data', (d) => { childLog += d; });
  t.after(async () => {
    child.kill('SIGTERM');
    // Ждём выхода процесса — на Windows иначе файлы SQLite остаются залоченными
    await Promise.race([
      new Promise((r) => child.once('exit', r)),
      new Promise((r) => setTimeout(r, 5000)),
    ]);
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(dataDir, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 200)); }
    }
    if (process.env.DEBUG_SMOKE) console.log('--- server log ---\n' + childLog);
  });

  assert.ok(await waitForServer(base), 'сервер не поднялся за отведённое время. Лог сервера:\n' + childLog);
  assert.match(childLog, /прямое HTTP-соединение не шифруется/);
  assert.doesNotMatch(childLog, /сервер слушает сетевой адрес/);

  const post = (url, body, token) =>
    fetch(base + url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  const get = (url, token) => fetch(base + url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });

  const headers = await get('/api/health');
  assert.equal(headers.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(headers.headers.get('x-frame-options'), 'DENY');
  assert.equal(headers.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(headers.headers.get('strict-transport-security'), null);
  const spoofed = await fetch(base + '/api/health', { headers: { 'X-Forwarded-Proto': 'https' } });
  assert.equal(spoofed.headers.get('strict-transport-security'), null);
  assert.equal(headers.headers.get('x-powered-by'), null);
  for (const route of ['/', '/index.html']) {
    const panel = await get(route);
    assert.equal(panel.status, 200);
    const policy = panel.headers.get('content-security-policy');
    assert.match(policy, /script-src 'self'/);
    assert.doesNotMatch(policy, /script-src[^;]*'unsafe-inline'/);
    assert.match(policy, /frame-ancestors 'none'/);
    assert.match(policy, /style-src 'self'/);
    assert.doesNotMatch(policy, /style-src[^;]*'unsafe-inline'/);
    const html = await panel.text();
    assert.match(html, /<script src="admin.js"><\/script>/);
    assert.doesNotMatch(html, /<script\s*>|<style\s*>|\s(?:onclick|style)\s*=/i);
    assert.match(html, /href="admin.css"/);
  }
  const css = await get('/admin.css');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);
  const adminJs = await get('/admin.js');
  assert.equal(adminJs.status, 200);
  assert.match(adminJs.headers.get('content-type'), /javascript/);
  assert.equal(adminJs.headers.get('content-security-policy'), null);
  // The browser-only development client is not governed by the admin policy.
  const browserClient = await get('/app/index.html');
  assert.equal(browserClient.headers.get('content-security-policy'), null);


  // Body-parser client errors must not leak submitted credentials into responses or logs.
  const secretMarker = 'sensitive-test-password-9d40f';
  const malformed = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: `{"password":"${secretMarker}"` });
  assert.equal(malformed.status, 400);
  const malformedBody = await malformed.json();
  assert.equal(malformedBody.code, 'INVALID_JSON');
  assert.ok(!JSON.stringify(malformedBody).includes(secretMarker));
  const oversized = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ payload: 'a'.repeat(2 * 1024 * 1024) }) });
  assert.equal(oversized.status, 413); assert.equal((await oversized.json()).code, 'BODY_TOO_LARGE');
  const unsupported = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'br' }, body: '{}' });
  assert.equal(unsupported.status, 415); assert.equal((await unsupported.json()).code, 'UNSUPPORTED_ENCODING');
  const corruptGzip = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }, body: secretMarker });
  assert.equal(corruptGzip.status, 400); assert.equal((await corruptGzip.json()).code, 'INVALID_ENCODING');
  const unsupportedCharset = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json; charset=iso-8859-1' }, body: '{}' });
  assert.equal(unsupportedCharset.status, 415); assert.equal((await unsupportedCharset.json()).code, 'UNSUPPORTED_CHARSET');
  assert.equal((await get('/api/health')).status, 200);
  assert.ok(!childLog.includes(secretMarker), 'malformed JSON must not be logged');

  // Concurrent scrypt checks must not block the server event loop.
  const logins = Array.from({ length: 20 }, (_, i) => post('/api/login', { username: 'absent' + i, password: 'wrong' }));
  const start = Date.now();
  assert.equal((await get('/api/health')).status, 200);
  assert.ok(Date.now() - start < 1500, 'health should remain responsive during login checks');
  const failures = await Promise.all(logins);
  assert.ok(failures.every((r) => r.status === 401));

  for (let i = 0; i < 5; i++) assert.equal((await post('/api/login', { username: 'unknown-rate-test', password: 'wrong' })).status, 401);
  const limited = await post('/api/login', { username: 'unknown-rate-test', password: 'wrong' });
  assert.equal(limited.status, 429); assert.equal((await limited.json()).code, 'RATE_LIMITED');

  const forgedForward = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.77' }, body: JSON.stringify({ username: 'proxy-test', password: 'a-private-test-password' }) });
  assert.equal(forgedForward.status, 401);

  // 1. Логин администратора по умолчанию
  const badLogin = await post('/api/login', { username: 'admin', password: 'wrong-password' });
  assert.equal(badLogin.status, 401);
  const unknownLogin = await post('/api/login', { username: 'missing-comparison-user', password: 'wrong-password' });
  assert.equal(unknownLogin.status, badLogin.status);
  const unknownLoginBody = await unknownLogin.json(), badLoginBody = await badLogin.json();
  assert.deepEqual(unknownLoginBody, badLoginBody); assert.equal(badLoginBody.code, 'UNAUTHORIZED');

  const login = await post('/api/login', { username: 'admin', password: 'unique-smoke-admin-password' });
  assert.equal(login.status, 200);
  let { token, user } = await login.json();
  assert.equal(user.role, 'admin');
  assert.equal(user.must_change_password, true);
  // First login must not provide access to any application API or RDP tickets.
  assert.equal((await get('/api/me', token)).status, 200);
  for (const url of ['/api/connections', '/api/documents', '/api/users', '/api/stats']) {
    const blocked = await get(url, token);
    assert.equal(blocked.status, 403); assert.equal((await blocked.json()).code, 'PASSWORD_CHANGE_REQUIRED');
  }
  assert.equal((await post('/api/rdp/ticket', { connection_id: 1 }, token)).status, 403);
  // Default admin must change their initial password before using stored secrets.
  const lockedSecret = await fetch(base + '/api/connections/1/secret', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(lockedSecret.status, 403);
  assert.equal((await post('/api/change-password', { current_password: 'unique-smoke-admin-password', new_password: 'unique-smoke-admin-password' }, token)).status, 400);
  assert.equal((await get('/api/users', token)).status, 403);
  const logoutResult = await post('/api/auth/logout', {}, token);
  assert.equal(logoutResult.status, 200); assert.equal((await get('/api/me', token)).status, 401);
  token = (await (await post('/api/login', { username: 'admin', password: 'unique-smoke-admin-password' })).json()).token;
  const initialToken = token;
  for (const invalid of ['short', 'Password1234', 'admin']) {
    const rejected = await post('/api/change-password', { current_password: 'unique-smoke-admin-password', new_password: invalid }, token);
    assert.equal(rejected.status, 400);
  }
  const passwordChanged = await post('/api/change-password', { current_password: 'unique-smoke-admin-password', new_password: 'safe-admin-passphrase-456' }, token);
  assert.equal(passwordChanged.status, 200);
  token = (await passwordChanged.json()).token;
  assert.equal((await get('/api/me', initialToken)).status, 401);
  const alertsResponse = await get('/api/security/login-alerts', token);
  assert.equal(alertsResponse.status, 200); assert.equal(alertsResponse.headers.get('cache-control'), 'no-store');
  const alerts = await alertsResponse.json(); assert.ok(alerts.failed >= 27); assert.ok(alerts.blocked >= 1);
  assert.deepEqual(Object.keys(alerts).sort(), ['blocked', 'events', 'failed', 'windowMinutes']);
  assert.ok(alerts.events.some(event => event.username === 'proxy-test' && event.ip === '127.0.0.1'));
  assert.ok(!JSON.stringify(alerts).includes('198.51.100.77'));
  assert.ok(!JSON.stringify(alerts).includes('a-private-test-password'));
  assert.ok(alerts.events.some(event => event.username === 'admin' && event.ip === '127.0.0.1' && event.kind === 'failed'));
  assert.ok(alerts.events.some(event => event.username === 'unknown-rate-test' && event.kind === 'blocked'));
  assert.ok(!JSON.stringify(alerts).includes('wrong-password'));
  assert.ok(alerts.events.length <= 100);
  assert.equal((await get('/api/security/login-alerts')).status, 401);
  const journalResponse = await get('/api/security/login-journal?includeSuccess=1', token); assert.equal(journalResponse.status, 200); assert.equal(journalResponse.headers.get('cache-control'), 'no-store');
  const journal = await journalResponse.json(); assert.ok(journal.events.some(event => event.username === 'proxy-test' && event.ip === '127.0.0.1'));
  assert.ok(journal.events.some(event => event.kind === 'success' && event.username === 'admin' && event.ip === '127.0.0.1'));
  const legacyJournal = await (await get('/api/security/login-journal', token)).json();
  assert.ok(legacyJournal.events.length > 0); assert.ok(legacyJournal.events.every(event => event.kind !== 'success'));
  const beforeSuccessAlerts = await (await get('/api/security/login-alerts', token)).json();
  assert.equal((await post('/api/login', { username: 'admin', password: 'safe-admin-passphrase-456' })).status, 200);
  assert.deepEqual(await (await get('/api/security/login-alerts', token)).json(), beforeSuccessAlerts);
  assert.equal((await post('/api/login', { username: 'invalid-form-test', password: '' })).status, 400);
  const afterInvalid = await (await get('/api/security/login-journal?includeSuccess=1', token)).json();
  assert.ok(afterInvalid.events.some(event => event.kind === 'failed' && event.username === 'invalid-form-test'));
  assert.ok(!JSON.stringify(journal).includes('a-private-test-password')); assert.equal(journal.writeFailed, false);
  assert.equal((await get('/api/security/login-journal')).status, 401);
  assert.equal((await get('/api/security/login-journal?before=bad', token)).status, 400);

  assert.equal((await get('/api/connection-journal')).status, 401);
  assert.equal((await post('/api/connection-journal/start', { connection_id: 999999 }, token)).status, 404);
  assert.equal((await get('/api/connection-journal?outcome=arbitrary', token)).status, 400);

  // 2. Создание подключения (типизация/валидация)
  const badConn = await post('/api/connections', { type: 'vnc', name: 'x', address: 'y' }, token);
  assert.equal(badConn.status, 400);

  const created = await post('/api/connections', { type: 'rdp', name: 'Тест', address: '192.0.2.10', tags: ' a , b ' }, token);
  assert.equal(created.status, 201);
  const { connection } = await created.json();
  assert.equal((await post('/api/connection-journal/start', { connection_id: connection.id, remote_username: 'x'.repeat(257) }, token)).status, 400);
  assert.equal((await post('/api/connection-journal/start', { connection_id: connection.id, remote_username: { name: 'invalid' } }, token)).status, 400);
  const connectionJournalStart = await post('/api/connection-journal/start', { connection_id: connection.id, remote_username: 'DOMAIN\\remote-user' }, token);
  assert.equal(connectionJournalStart.status, 201); const connectionJournalId = (await connectionJournalStart.json()).id;
  assert.equal((await post('/api/connection-journal/' + connectionJournalId + '/event', { event: 'connected' }, token)).status, 200);
  assert.equal((await post('/api/connection-journal/' + connectionJournalId + '/event', { event: 'ended' }, token)).status, 200);
  assert.equal((await post('/api/connection-journal/' + connectionJournalId + '/event', { event: 'ended' }, token)).status, 404);
  const connectionJournalResponse = await get('/api/connection-journal?type=rdp&outcome=connected&username=ADMIN&remote_username=REMOTE-USER', token);
  assert.equal(connectionJournalResponse.status, 200); assert.equal(connectionJournalResponse.headers.get('cache-control'), 'no-store');
  const connectionJournalEvents = (await connectionJournalResponse.json()).events;
  assert.ok(connectionJournalEvents.some(event => event.id === connectionJournalId && event.connection_id === connection.id && event.remote_username === 'DOMAIN\\remote-user' && event.ended_at !== null));
  // Bind the authenticated HTTP request origin to the actual WebSocket upgrade.
  const issueFromOrigin = async origin => {
    const res = await fetch(base + '/api/rdp/ticket', { method:'POST', headers:{'Content-Type':'application/json', Authorization:`Bearer ${token}`, Origin:origin}, body:JSON.stringify({connection_id:connection.id}) });
    assert.equal(res.status,200);return (await res.json()).ticket;
  };
  const tryOrigin = (ticket, origin) => new Promise((resolve,reject)=>{
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/rdp?ticket=${ticket}`, {origin});
    ws.once('open',()=>{ws.terminate();resolve(101);});
    ws.once('unexpected-response',(_request,response)=>{response.resume();resolve(response.statusCode);});
    ws.once('error',reject);
  });
  for (const origin of ['null',base]) {
    const good=await issueFromOrigin(origin);assert.equal(await tryOrigin(good,origin),101);
    const bad=await issueFromOrigin(origin);assert.equal(await tryOrigin(bad,'https://other.example'),401);assert.equal(await tryOrigin(bad,origin),401);
  }
  const electronTicket=(await (await post('/api/rdp/ticket',{connection_id:connection.id},token)).json()).ticket;
  assert.equal(await tryOrigin(electronTicket,'file://'),101);
  const deniedOrigin=await fetch(base+'/api/rdp/ticket',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`,Origin:'https://other.example'},body:JSON.stringify({connection_id:connection.id})});
  assert.equal(deniedOrigin.status,403);
  const ticketResponse = await post('/api/rdp/ticket', { connection_id: connection.id }, token);
  assert.equal(ticketResponse.status, 200);
  assert.equal(ticketResponse.headers.get('cache-control'), 'no-store');
  const rdpTicket = (await ticketResponse.json()).ticket;
  assert.match(rdpTicket, /^[A-Za-z0-9_-]{43}$/);
  await get('/api/health?ticket=' + encodeURIComponent(rdpTicket));
  // Future session-bound tokens are exercised directly, without enabling the
  // new login protocol. Revocation from another DB connection is detected by
  // the gateway's periodic check and does not close a different session.
  const sessionDb = new DatabaseSync(path.join(dataDir, 'rdp-manager.db'));
  sessionDb.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
  const sessionStore = require('../src/auth-session-store').createAuthSessionStore(sessionDb);
  const sessionUser = sessionDb.prepare("SELECT id, token_version FROM users WHERE username='admin'").get();
  const boundA = sessionStore.create(sessionUser.id, sessionUser.token_version, Date.now() + 60000);
  const boundB = sessionStore.create(sessionUser.id, sessionUser.token_version, Date.now() + 60000);
  function boundToken(session) {
    const crypto = require('node:crypto');
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url');
    const body = Buffer.from(JSON.stringify({sub:sessionUser.id, ver:sessionUser.token_version, sid:session.id, iat:now, exp:now+900})).toString('base64url');
    return `${header}.${body}.${crypto.createHmac('sha256', 'smoke-session-test-secret').update(`${header}.${body}`).digest('base64url')}`;
  }
  const tokenA = boundToken(boundA), tokenB = boundToken(boundB);
  assert.equal((await get('/api/me', tokenA)).status, 200);
  const issueBoundTicket = async tok => (await (await post('/api/rdp/ticket', {connection_id:connection.id}, tok)).json()).ticket;
  const pendingA = await issueBoundTicket(tokenA);
  const ticketA = await issueBoundTicket(tokenA), ticketB = await issueBoundTicket(tokenB);
  const boundSocketA = new WebSocket(`ws://127.0.0.1:${port}/ws/rdp?ticket=${ticketA}`);
  const boundSocketB = new WebSocket(`ws://127.0.0.1:${port}/ws/rdp?ticket=${ticketB}`);
  await Promise.all([boundSocketA, boundSocketB].map(socket => new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); })));
  const closedA = new Promise(resolve => boundSocketA.once('close', resolve));
  assert.equal(sessionStore.revoke(sessionUser.id, boundA.id), true);
  assert.equal((await get('/api/me', tokenA)).status, 401);
  assert.equal((await get('/api/me', tokenB)).status, 200);
  assert.equal(await tryOrigin(pendingA, 'file://'), 401);
  await Promise.race([closedA, new Promise((_, reject) => setTimeout(() => reject(new Error('session revocation did not close RDP socket')), 8000))]);
  assert.equal(boundSocketB.readyState, WebSocket.OPEN);
  boundSocketB.close(); sessionStore.revokeAll(sessionUser.id); sessionDb.close();
  // Password change must revoke the old token and close an existing gateway socket.
  const rdpSocket = new WebSocket(`ws://127.0.0.1:${port}/ws/rdp?ticket=${rdpTicket}`);
  await new Promise((resolve, reject) => { rdpSocket.once('open', resolve); rdpSocket.once('error', reject); });
  const socketClosed = new Promise(resolve => rdpSocket.once('close', resolve));
  const priorToken = token;
  const secondChange = await post('/api/change-password', { current_password: 'safe-admin-passphrase-456', new_password: 'safe-admin-second-phrase' }, token);
  assert.equal(secondChange.status, 200); token = (await secondChange.json()).token;
  await socketClosed; assert.equal(rdpSocket.readyState, WebSocket.CLOSED);
  assert.equal((await get('/api/me', priorToken)).status, 401);
  const logoutTicket = (await (await post('/api/rdp/ticket', { connection_id: connection.id }, token)).json()).ticket;
  const logoutSocket = new WebSocket(`ws://127.0.0.1:${port}/ws/rdp?ticket=${logoutTicket}`);
  await new Promise((resolve, reject) => { logoutSocket.once('open', resolve); logoutSocket.once('error', reject); });
  const logoutClosed = new Promise(resolve => logoutSocket.once('close', resolve));
  const logoutToken = token;
  assert.equal((await post('/api/auth/logout', {}, token)).status, 200);
  await logoutClosed; assert.equal((await get('/api/me', logoutToken)).status, 401);
  token = (await (await post('/api/login', { username: 'admin', password: 'safe-admin-second-phrase' })).json()).token;
  assert.ok(token);
  assert.equal((await post('/api/rdp/ticket', { connection_id: 999999 }, token)).status, 404);
  assert.equal((await post('/api/rdp/ticket', { connection_id: connection.id })).status, 401);
  assert.equal(connection.port, 3389);
  assert.equal(connection.tags, 'a,b');
  assert.equal(connection.domain, '');
  const domainUpdate = await fetch(base + '/api/connections/' + connection.id, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ domain: 'EXAMPLE' }) });
  assert.equal(domainUpdate.status, 200);
  assert.equal((await domainUpdate.json()).connection.domain, 'EXAMPLE');
  const invalidDomain = await post('/api/connections', { type: 'rdp', name: 'bad', address: 'host', domain: 'domain\\user' }, token);
  assert.equal(invalidDomain.status, 400);

  const legacy = (await (await get('/api/connections?type=rustdesk', token)).json()).connections[0];
  assert.equal(legacy.rustdesk_server, '');
  assert.equal(legacy.rustdesk_key, '');
  assert.equal(legacy.domain, '');
  assert.equal((await (await get('/api/connections/' + legacy.id + '/secret', token)).json()).password, 'legacy-secret');
  const webCreated = await post('/api/connections', { type: 'web', name: 'Portal', address: 'https://example.com/login', username: 'alice' }, token);
  assert.equal(webCreated.status, 201);
  assert.equal((await webCreated.json()).connection.type, 'web');
  for (const address of ['http://example.com', 'https://u:p@example.com', 'file:///tmp/x']) {
    assert.equal((await post('/api/connections', { type: 'web', name: 'Bad', address }, token)).status, 400);
  }
  const sshCreated = await post('/api/connections', { type: 'ssh', name: 'SSH', address: 'ssh.example', username: 'alice' }, token);
  assert.equal(sshCreated.status, 201);
  assert.equal((await sshCreated.json()).connection.port, 22);
  const key = Buffer.alloc(32, 42).toString('base64');
  const rd = await post('/api/connections', { type: 'rustdesk', name: 'RD', address: '123456', rustdesk_server: '37.17.55.196', rustdesk_key: key }, token);
  assert.equal(rd.status, 201);
  const rdConnection = (await rd.json()).connection;
  assert.equal(rdConnection.rustdesk_server, '37.17.55.196');
  assert.equal(rdConnection.rustdesk_key, key);
  const updated = await fetch(base + '/api/connections/' + rdConnection.id, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ name: 'RD2' }) });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).connection.rustdesk_key, key);
  const badKey = await post('/api/connections', { type: 'rustdesk', name: 'Bad', address: '123', rustdesk_server: 'host', rustdesk_key: 'bad' }, token);
  assert.equal(badKey.status, 400);

  const secretUrl = base + '/api/connections/' + rdConnection.id + '/secret';
  const savedSecret = await fetch(secretUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ password: ' SSH $пароль ' }) });
  assert.equal(savedSecret.status, 200);
  const secretReply = await fetch(secretUrl, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(secretReply.headers.get('cache-control'), 'no-store');
  assert.equal((await secretReply.json()).password, ' SSH $пароль ');
  const exposedList = JSON.stringify(await (await get('/api/connections?type=rustdesk', token)).json());
  assert.equal(exposedList.includes('SSH $пароль'), false);
  assert.match(exposedList, /"has_secret":1/);
  const forwarded = await fetch(secretUrl, { headers: { Authorization: `Bearer ${token}`, 'X-Forwarded-Proto': 'https' } });
  assert.equal(forwarded.status, 403);

  // 3. Поиск и фильтр по тегу
  const found = await get('/api/connections?tag=' + encodeURIComponent('b'), token);
  const { connections } = await found.json();
  assert.equal(connections.length, 1);

  // 4. Документы
  const searchCyrillic = await get('/api/connections?search=' + encodeURIComponent('тЕст'), token);
  assert.ok((await searchCyrillic.json()).connections.some((c) => c.id === connection.id));
  const doc = await post('/api/documents', { title: 'Инструкция', content: '# Привет' }, token);
  const searchDoc = await get('/api/documents?search=' + encodeURIComponent('пРИВЕТ'), token);
  assert.ok((await searchDoc.json()).documents.some((d) => d.title === 'Инструкция'));
  assert.equal(doc.status, 201);
  const docId = (await doc.json()).document.id;
  const boundary = 'я'.repeat(512 * 1024); // Exactly 1 MiB in UTF-8.
  const atLimit = await post('/api/documents', { title: 'На границе', content: boundary }, token);
  assert.equal(atLimit.status, 201);
  const tooLarge = await post('/api/documents', { title: 'Слишком большой', content: boundary + 'я' }, token);
  assert.equal(tooLarge.status, 413); assert.equal((await tooLarge.json()).code, 'DOCUMENT_TOO_LARGE');
  const putDoc = (id, body) => fetch(base + '/api/documents/' + id, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const blockedEdit = await putDoc(docId, { content: boundary + 'я' });
  assert.equal(blockedEdit.status, 413);
  assert.equal((await (await get('/api/documents/' + docId, token)).json()).document.content, '# Привет');
  // Simulate a document saved by an earlier version, before the new limit.
  const legacyDb = new DatabaseSync(path.join(dataDir, 'rdp-manager.db'));
  const legacyContent = boundary + 'яя';
  legacyDb.prepare('UPDATE documents SET content = ? WHERE id = ?').run(legacyContent, docId); legacyDb.close();
  assert.equal((await putDoc(docId, { title: 'Переименовано' })).status, 200);
  assert.equal((await putDoc(docId, { content: legacyContent })).status, 200);
  assert.equal((await putDoc(docId, { content: legacyContent + 'я' })).status, 413);
  assert.equal((await putDoc(docId, { content: legacyContent.slice(0, -1) })).status, 200);
  assert.equal((await (await get('/api/documents/' + docId, token)).json()).document.content, legacyContent.slice(0, -1));

  // 5. Создание сотрудника и проверка прав
  for (const invalid of ['short', 'Password1234', 'verylongusername']) {
    const rejected = await post('/api/users', { username: 'verylongusername', password: invalid, role: 'employee' }, token);
    assert.equal(rejected.status, 400);
  }
  const emp = await post('/api/users', { username: 'sotrudnik', password: 'safe-test-passphrase-1', role: 'employee', full_name: 'Тест' }, token);
  assert.equal(emp.status, 201);
  const empLogin = await post('/api/login', { username: 'sotrudnik', password: 'safe-test-passphrase-1' });
  const empToken = (await empLogin.json()).token;

  const empCreate = await post('/api/connections', { type: 'rdp', name: 'hack', address: '192.0.2.99' }, empToken);
  assert.equal(empCreate.status, 403, 'сотрудник не должен создавать подключения');
  const empUsers = await get('/api/users', empToken);
  assert.equal(empUsers.status, 403, 'сотрудник не должен видеть список пользователей');
  const employeeSecretBeforeChange = await get('/api/connections/' + rdConnection.id + '/secret', empToken);
  assert.equal(employeeSecretBeforeChange.status, 403);
  const empWriteSecret = await fetch(secretUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${empToken}` }, body: JSON.stringify({ password: 'bad' }) });
  assert.equal(empWriteSecret.status, 403);
  const empRead = await get('/api/connections', empToken);
  assert.equal(empRead.status, 403, 'до смены пароля подключения недоступны');

  const another = await post('/api/users', { username: 'otheradmin', password: 'safe-test-passphrase-3', role: 'admin' }, token);
  const otherId = (await another.json()).user.id;
  const initialOtherToken = (await (await post('/api/login', { username: 'otheradmin', password: 'safe-test-passphrase-3' })).json()).token;
  assert.equal((await get('/api/users', initialOtherToken)).status, 403);
  const otherChange = await post('/api/change-password', { current_password: 'safe-test-passphrase-3', new_password: 'safe-test-passphrase-5' }, initialOtherToken);
  assert.equal(otherChange.status, 200);
  const otherToken = (await otherChange.json()).token;
  assert.equal((await get('/api/users', otherToken)).status, 200);
  const demote = await fetch(base + '/api/users/' + otherId, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ role: 'employee' }) });
  assert.equal(demote.status, 200);
  assert.equal((await get('/api/users', otherToken)).status, 401);
  const demotedToken = (await (await post('/api/login', { username: 'otheradmin', password: 'safe-test-passphrase-5' })).json()).token;
  assert.equal((await get('/api/users', demotedToken)).status, 403);
  for (const invalid of ['short', 'Password1234', 'otheradmin']) {
    assert.equal((await post('/api/users/' + otherId + '/reset-password', { password: invalid }, token)).status, 400);
  }
  assert.equal((await post('/api/users/' + otherId + '/reset-password', { password: 'safe-test-passphrase-4' }, token)).status, 200);
  assert.equal((await get('/api/me', demotedToken)).status, 401);
  const resetToken = (await (await post('/api/login', { username: 'otheradmin', password: 'safe-test-passphrase-4' })).json()).token;
  assert.equal((await get('/api/me', resetToken)).status, 200);
  assert.equal((await get('/api/connections', resetToken)).status, 403);
  assert.equal((await post('/api/rdp/ticket', { connection_id: connection.id }, resetToken)).status, 403);

  // 6. Неверный текущий пароль не должен выглядеть как истёкшая сессия.
  const badChange = await post('/api/change-password', { current_password: 'wrong', new_password: 'safe-test-passphrase-2' }, empToken);
  assert.equal(badChange.status, 400);
  assert.equal((await badChange.json()).error, 'Текущий пароль указан неверно');
  assert.equal((await get('/api/me', empToken)).status, 200);

  // Смена пароля и вход по новому паролю.
  const change = await post('/api/change-password', { current_password: 'safe-test-passphrase-1', new_password: 'safe-test-passphrase-2' }, empToken);
  assert.equal(change.status, 200);
  const relogin = await post('/api/login', { username: 'sotrudnik', password: 'safe-test-passphrase-2' });
  assert.equal(relogin.status, 200);
  const employeeToken = (await relogin.json()).token;
  assert.equal((await get('/api/connections', employeeToken)).status, 200);
  assert.equal((await get('/api/security/login-alerts', employeeToken)).status, 403);
  assert.equal((await get('/api/security/login-journal', employeeToken)).status, 403);
  assert.equal((await get('/api/connection-journal', employeeToken)).status, 403);
  assert.equal((await post('/api/connection-journal/' + connectionJournalId + '/event', { event: 'ended' }, employeeToken)).status, 404);
  const employeeSecret = await get('/api/connections/' + rdConnection.id + '/secret', employeeToken);
  assert.equal((await employeeSecret.json()).password, ' SSH $пароль ');
  const disable = await fetch(base + '/api/users/' + (await emp.json()).user.id, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ disabled: true }) });
  assert.equal(disable.status, 200);
  assert.equal((await get('/api/connections/' + rdConnection.id + '/secret', employeeToken)).status, 401);
  assert.equal((await get('/api/connections', employeeToken)).status, 401);
  const disabledLogin = await post('/api/login', { username: 'sotrudnik', password: 'safe-test-passphrase-2' });
  const unknownDisabledComparison = await post('/api/login', { username: 'missing-disabled-comparison', password: 'safe-test-passphrase-2' });
  assert.equal(disabledLogin.status, 401); assert.equal(unknownDisabledComparison.status, 401);
  assert.deepEqual(await disabledLogin.json(), await unknownDisabledComparison.json());
  const deletedSecret = await fetch(secretUrl, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
  assert.equal(deletedSecret.status, 200);
  assert.equal((await (await get('/api/connections/' + rdConnection.id + '/secret', token)).json()).password, null);
  assert.equal((await fetch(secretUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ password: 'old-service' }) })).status, 200);
  const rdpSecretUrl = base + '/api/connections/' + connection.id + '/secret';
  assert.equal((await fetch(rdpSecretUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ password: 'port-secret' }) })).status, 200);
  const changedPort = await fetch(base + '/api/connections/' + connection.id, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ port: 3391 }) });
  assert.equal(changedPort.status, 200);
  assert.equal((await (await get('/api/connections/' + connection.id + '/secret', token)).json()).password, null, 'changing port must not reuse its password');
  const changedAddress = await fetch(base + '/api/connections/' + rdConnection.id, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ address: 'different' }) });
  assert.equal(changedAddress.status, 200);
  assert.equal((await (await get('/api/connections/' + rdConnection.id + '/secret', token)).json()).password, null, 'changing target must not reuse its password');
  assert.equal((await fetch(secretUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ password: 'old-service' }) })).status, 200);
  const changedType = await fetch(base + '/api/connections/' + rdConnection.id, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ type: 'anydesk' }) });
  assert.equal(changedType.status, 200);
  assert.equal((await (await get('/api/connections/' + rdConnection.id + '/secret', token)).json()).password, null, 'changing protocol must not reuse its password');

  // 7. Отрицательный путь: обращение без токена
  const anon = await get('/api/connections');
  assert.equal(anon.status, 401); assert.equal((await anon.json()).code, 'UNAUTHORIZED');
  const missing = await get('/api/nonexistent-PRIVATE-MARKER');
  assert.equal(missing.status, 404); const missingBody = await missing.json();
  assert.equal(missingBody.code, 'NOT_FOUND'); assert.ok(!JSON.stringify(missingBody).includes('PRIVATE-MARKER'));
  await get('/api/private-path-marker?password=query-secret-marker&ticket=ticket-secret-marker');
  await get('/api/health?token=jwt-query-marker&secret=other-query-marker');
  const fileLog = fs.readFileSync(path.join(dataDir, 'logs', 'server.log'), 'utf8');
  for (const marker of [secretMarker, 'private-path-marker', 'query-secret-marker', 'ticket-secret-marker', 'jwt-query-marker', 'other-query-marker', ' SSH $пароль ', 'old-service', token, employeeToken, rdpTicket]) {
    assert.ok(!fileLog.includes(marker), `sensitive marker found in file log`);
  }
  assert.match(fileLog, /\/api\/\[other\]/);
});
