'use strict';
/**
 * Unit-тесты RDP-шлюза (RDCleanPath): парсинг destination, allowlist по БД,
 * аутентификация WebSocket upgrade. Сеть до RDP-хостов не требуется.
 * Запуск: npm test --workspace server
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-manager-gw-test-'));
process.env.RDP_MANAGER_DATA = dataDir;
process.env.RDP_MANAGER_SECRET = 'test-secret-key-for-unit-tests';
process.env.RDP_MANAGER_ADMIN_PASSWORD = 'gateway-test-secure-password';

const {
  attachRdpGateway,
  parseDestination,
  normalizeHost,
  isKnownRdpTarget,
  parseRDCleanPathRequest,
  buildRDCleanPathError,
  buildRDCleanPathResponse,
  performRDPHandshake,
} = require('../src/rdp-gateway');
const { db, seedDefaultAdmin } = require('../src/db');
const { signToken } = require('../src/auth');
const { rdpTickets } = require('../src/rdp-tickets');
const { WebSocket } = require('ws');

before(async () => {
  await seedDefaultAdmin();
  db.prepare('UPDATE users SET must_change_password = 0 WHERE id = 1').run();
  db.prepare(
    `INSERT INTO connections (type, name, address, port, category, tags, username, description)
     VALUES ('rdp', 'Тестовый узел', '192.168.55.10', 3389, 'Тест', '', 'ivanov', '')`
  ).run();
  db.prepare(
    `INSERT INTO connections (type, name, address, port, category, tags, username, description)
     VALUES ('rdp', 'Узел без порта', 'rdp-node.internal', NULL, 'Тест', '', '', '')`
  ).run();
  db.prepare(
    `INSERT INTO connections (type, name, address, port, category, tags, username, description)
     VALUES ('rdp', 'Нестандартный порт', '192.168.55.11', 3390, 'Тест', '', '', '')`
  ).run();
  db.prepare(
    `INSERT INTO connections (type, name, address, port, category, tags, username, description)
     VALUES ('anydesk', 'Не RDP', 'anydesk-node', NULL, 'Тест', '', '', '')`
  ).run();
});

after(() => {
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

test('parseDestination: хост, хост:порт, IPv6', () => {
  assert.deepEqual(parseDestination('server1'), { host: 'server1', port: 3389 });
  assert.deepEqual(parseDestination('server1:3390'), { host: 'server1', port: 3390 });
  assert.deepEqual(parseDestination('[::1]:3389'), { host: '::1', port: 3389 });
  assert.deepEqual(parseDestination('[fe80::1]'), { host: 'fe80::1', port: 3389 });
  assert.deepEqual(parseDestination('server1:notaport'), { host: 'server1:notaport', port: 3389 });
});

test('normalizeHost: регистр и завершающая точка', () => {
  assert.equal(normalizeHost('SERVER1.'), 'server1');
  assert.equal(normalizeHost('  Node.CORP.local '), 'node.corp.local');
});

test('isKnownRdpTarget: allowlist по базе (host case-insensitive, port default 3389)', () => {
  assert.equal(isKnownRdpTarget('192.168.55.10', 3389), true);
  assert.equal(isKnownRdpTarget('192.168.55.10', 3390), false);
  assert.equal(isKnownRdpTarget('192.168.55.11', 3390), true);
  assert.equal(isKnownRdpTarget('RDP-NODE.INTERNAL', 3389), true, 'регистр не должен влиять');
  assert.equal(isKnownRdpTarget('rdp-node.internal.', 3389), true, 'завершающая точка игнорируется');
  assert.equal(isKnownRdpTarget('unknow-node', 3389), false);
  assert.equal(isKnownRdpTarget('anydesk-node', 3389), false, 'не-RDP подключения отклоняются');
});

/** Минимальный DER-кодер для сборки RDCleanPath-запроса в тесте */
function derLen(n) {
  if (n < 0x80) return [n];
  const bytes = [];
  let t = n;
  while (t > 0) { bytes.unshift(t & 0xff); t >>= 8; }
  return [0x80 | bytes.length, ...bytes];
}
const tlv = (tag, content) => Buffer.concat([Buffer.from([tag]), Buffer.from(derLen(content.length)), content]);
function derInt(value) {
  const bytes = [];
  let t = value;
  while (t > 0) { bytes.unshift(t & 0xff); t >>= 8; }
  if (bytes[0] & 0x80) bytes.unshift(0);
  return tlv(0x02, Buffer.from(bytes));
}

test('RDCleanPath: запрос разбирается (version, destination, x224)', () => {
  const x224 = Buffer.from([0xe0, 0x00, 0x00, 0x00, 0x00, 0x00]); // произвольная X.224 CR
  const request = tlv(0x30, Buffer.concat([
    tlv(0xa0, derInt(3390)),                  // [0] version
    tlv(0xa2, tlv(0x0c, Buffer.from('192.168.55.10:3389', 'utf8'))), // [2] destination
    tlv(0xa6, tlv(0x04, x224)),                // [6] x224_connection_pdu
  ]));

  const parsed = parseRDCleanPathRequest(request);
  assert.equal(parsed.destination, '192.168.55.10:3389');
  assert.deepEqual(parsed.x224ConnectionRequest, x224);
});

test('RDCleanPath: ответ и ошибка имеют форму SEQUENCE с version 3390', () => {
  const x224Rsp = Buffer.from([0xd0, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const resp = buildRDCleanPathResponse('192.168.55.10:3389', x224Rsp, []);
  assert.equal(resp[0], 0x30);
  const err = buildRDCleanPathError(1, 502);
  assert.equal(err[0], 0x30);
  assert.ok(err.length > 10);
});

test('WebSocket принимает только одноразовый тикет с доступом к выбранной цели', async () => {
  const server = http.createServer((req, res) => { res.statusCode = 404; res.end('not found'); });
  attachRdpGateway(server, { path: '/ws/rdp' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  const rawUpgrade = (query) => new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(
        `GET /ws/rdp${query} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: MDEyMzQ1Njc4OWFiY2RlZg==\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    let buf = '';
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      if (buf.includes('\r\n\r\n')) { sock.destroy(); resolve(buf); }
    });
    sock.on('error', (err) => { if (buf) { resolve(buf); } else reject(err); });
    sock.setTimeout(5000, () => { sock.destroy(); reject(new Error('timeout')); });
  });

  const denied = await rawUpgrade('?token=bad-token');
  assert.match(denied, /^HTTP\/1\.1 401/);

  const token = signToken({ sub: 1, username: 'admin', role: 'admin', ver: 0 });
  assert.match(await rawUpgrade(`?token=${encodeURIComponent(token)}`), /^HTTP\/1\.1 401/);
  const issue = () => rdpTickets.issue({ userId: 1, tokenVersion: 0, connectionId: 1, ip: '127.0.0.1' });
  const blockedTicket = issue();
  db.prepare('UPDATE users SET must_change_password = 1 WHERE id = 1').run();
  assert.match(await rawUpgrade(`?ticket=${blockedTicket}`), /^HTTP\/1\.1 401/);
  db.prepare('UPDATE users SET must_change_password = 0 WHERE id = 1').run();
  const ticket = issue();
  assert.match(await rawUpgrade(`?ticket=${ticket}`), /^HTTP\/1\.1 101/);
  assert.match(await rawUpgrade(`?ticket=${ticket}`), /^HTTP\/1\.1 401/);
  const deniedTicket = issue();
  db.prepare('UPDATE users SET disabled = 1, token_version = token_version + 1 WHERE id = 1').run();
  assert.match(await rawUpgrade(`?ticket=${deniedTicket}`), /^HTTP\/1\.1 401/);
  db.prepare('UPDATE users SET disabled = 0 WHERE id = 1').run();
  assert.match(await rawUpgrade(`?ticket=${issue()}`), /^HTTP\/1\.1 401/);
  db.prepare('UPDATE users SET token_version = 0 WHERE id = 1').run();

  const mismatch = issue();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/rdp?ticket=${mismatch}`);
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const request = tlv(0x30, Buffer.concat([
    tlv(0xa0, derInt(3390)), tlv(0xa2, tlv(0x0c, Buffer.from('private-host-marker:3390'))), tlv(0xa6, tlv(0x04, Buffer.from([0xe0, 0, 0, 0, 0, 0]))),
  ]));
  const captured = []; const originalWarn = console.warn;
  console.warn = (...args) => captured.push(args.join(' '));
  try {
    const result = new Promise((resolve) => ws.once('message', resolve)); ws.send(request);
    assert.deepEqual(await result, buildRDCleanPathError(1, 403));
    assert.ok(captured.some(line => line.includes('цель не найдена')));
    assert.ok(captured.every(line => !line.includes('private-host-marker')));
  } finally { console.warn = originalWarn; }
  ws.terminate();

  // Закрываем все оставшиеся сокеты (в т.ч. апгрейднутые), иначе server.close() зависает
  server.closeAllConnections?.();
  server.closeIdleConnections?.();
  await new Promise((r) => server.close(r));
});

test('RDP handshake timeout is removed after TLS establishment', async (t) => {
  const context = tls.createSecureContext({
    key: fs.readFileSync(path.join(__dirname, 'fixtures/rdp-test-key.pem')),
    cert: fs.readFileSync(path.join(__dirname, 'fixtures/rdp-test-cert.pem')),
  });
  let peer;
  const server = net.createServer((socket) => {
    socket.once('data', () => {
      socket.write(Buffer.from([3, 0, 0, 4]));
      peer = new tls.TLSSocket(socket, { isServer: true, secureContext: context });
      peer.on('error', () => {});
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { peer?.destroy(); server.close(); });
  const { tlsSocket } = await performRDPHandshake('127.0.0.1', server.address().port, Buffer.from([1]), 2000);
  t.after(() => tlsSocket.destroy());
  await new Promise((resolve) => setTimeout(resolve, 2200));
  assert.equal(tlsSocket.destroyed, false);
});

test('RDP WebSocket quota is per user, consumes denied tickets and frees slots on close', async (t) => {
  const { parseRdpSessionLimit } = require('../src/rdp-gateway');
  assert.equal(parseRdpSessionLimit('3'), 3);
  for (const invalid of ['', '0', '1001', '-1', '2.5', '1x']) assert.throws(() => parseRdpSessionLimit(invalid));
  const userId = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'employee')").run('quota-user', 'test').lastInsertRowid);
  const server = http.createServer();
  const wss = attachRdpGateway(server, { maxSessionsPerUser: 2 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  });
  const issue = (user) => rdpTickets.issue({ userId: user, tokenVersion: 0, connectionId: 1, ip: '127.0.0.1' });
  const open = (ticket) => new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws/rdp?ticket=${ticket}`);
    socket.once('open', () => resolve({ socket, status: 101 }));
    socket.once('unexpected-response', (_request, response) => { response.resume(); resolve({ status: response.statusCode }); });
    socket.once('error', reject);
  });
  const first = await open(issue(1)); const second = await open(issue(1));
  assert.equal(first.status, 101); assert.equal(second.status, 101);
  const deniedTicket = issue(1);
  assert.equal((await open(deniedTicket)).status, 429);
  assert.equal((await open(deniedTicket)).status, 401);
  const anotherUser = await open(issue(userId)); assert.equal(anotherUser.status, 101);
  const serverSocket = [...wss.clients].find((socket) => socket.user.id === 1);
  const serverClosed = new Promise((resolve) => serverSocket.once('close', resolve));
  first.socket.close(); await serverClosed;
  const replacement = await open(issue(1)); assert.equal(replacement.status, 101);
});

test('relay never logs forwarded data or error text', () => {
  const { EventEmitter } = require('node:events');
  const { setupRelay } = require('../src/rdp-gateway');
  const ws = new EventEmitter(); ws.readyState = 1; ws.send = () => {}; ws.close = () => { ws.readyState = 3; };
  const socket = new EventEmitter(); socket.destroyed = false; socket.write = () => {}; socket.destroy = () => { socket.destroyed = true; };
  const logs = []; const originalLog = console.log, originalError = console.error;
  console.log = (...args) => logs.push(args.join(' ')); console.error = (...args) => logs.push(args.join(' '));
  try {
    setupRelay(ws, socket, '[rdp]');
    ws.emit('message', Buffer.from('clipboard-secret-marker'), true);
    socket.emit('data', Buffer.from('rdp-secret-marker'));
    ws.emit('error', new Error('websocket-secret-marker'));
    socket.emit('error', new Error('tls-secret-marker'));
    assert.ok(logs.length > 0);
    for (const marker of ['clipboard-secret-marker', 'rdp-secret-marker', 'websocket-secret-marker', 'tls-secret-marker']) assert.ok(logs.every(line => !line.includes(marker)));
  } finally { console.log = originalLog; console.error = originalError; }
});

test('revocation terminates only the affected open RDP websockets', async (t) => {
  const authEvents = require('../src/auth-events');
  const userId = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'employee')").run('revocation-user', 'test').lastInsertRowid);
  const server = http.createServer(); const wss = attachRdpGateway(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { for (const ws of wss.clients) ws.terminate(); await new Promise(resolve => wss.close(resolve)); await new Promise(resolve => server.close(resolve)); });
  const connect = async id => {
    const ticket = rdpTickets.issue({ userId: id, tokenVersion: 0, connectionId: 1, ip: '127.0.0.1' });
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws/rdp?ticket=${ticket}`);
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); }); return ws;
  };
  const one = await connect(1), two = await connect(userId);
  const closed = new Promise(resolve => one.once('close', resolve));
  db.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = 1').run();
  authEvents.emit('revoked', 1); await closed;
  assert.equal(one.readyState, WebSocket.CLOSED); assert.equal(two.readyState, WebSocket.OPEN);
  db.prepare('UPDATE users SET token_version = 0 WHERE id = 1').run();
});

test('gateway detects database revocation without in-process notification', async (t) => {
  const id = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'employee')").run('external-revocation-user', 'test').lastInsertRowid);
  const server = http.createServer(); const wss = attachRdpGateway(server, { sessionCheckIntervalMs: 50 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { for (const ws of wss.clients) ws.terminate(); await new Promise(resolve => wss.close(resolve)); await new Promise(resolve => server.close(resolve)); });
  const ticket = rdpTickets.issue({ userId: id, tokenVersion: 0, connectionId: 1, ip: '127.0.0.1' });
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws/rdp?ticket=${ticket}`);
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const closed = new Promise(resolve => ws.once('close', resolve));
  db.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(id);
  await closed; assert.equal(ws.readyState, WebSocket.CLOSED);
});

test('RDP handshake accepts fragmented TPKT and enforces a wall clock timeout', async (t) => {
  const context = tls.createSecureContext({key:fs.readFileSync(path.join(__dirname,'fixtures/rdp-integration-a-key.pem')), cert:fs.readFileSync(path.join(__dirname,'fixtures/rdp-integration-a-cert.pem'))});
  let peer;
  const server = net.createServer(socket => {
    socket.on('error',()=>{});
    socket.once('data', data => {
      if (data[0] === 0) return; // idle peer
      socket.write(Buffer.from([3,0]));
      setTimeout(() => { if (socket.destroyed) return; socket.write(Buffer.from([0,4])); peer=new tls.TLSSocket(socket,{isServer:true,secureContext:context}); peer.on('error',()=>{}); },10);
    });
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{peer?.destroy(); await new Promise(r=>server.close(r));});
  const result=await performRDPHandshake('127.0.0.1',server.address().port,Buffer.from([1]),500);
  assert.deepEqual(result.x224Response,Buffer.from([3,0,0,4])); result.tlsSocket.destroy();
  await assert.rejects(performRDPHandshake('127.0.0.1',server.address().port,Buffer.from([0]),50),/timeout/);
});

test('RDP handshake cancellation closes the in-flight TCP connection', async t => {
  let closed;
  const peerClosed = new Promise(resolve => {closed=resolve;});
  const server=net.createServer(socket=>{socket.on('error',()=>{}); socket.once('close',closed);});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>await new Promise(resolve=>server.close(resolve)));
  const abort=new AbortController();
  const pending=performRDPHandshake('127.0.0.1',server.address().port,Buffer.from([1]),10000,abort.signal);
  await new Promise(resolve=>server.once('connection',resolve));
  abort.abort(); await assert.rejects(pending,/cancelled/); await peerClosed;
});


test('RDP message limit is bounded and rejects oversized fragmented WebSocket messages', async (t) => {
  const {parseRdpMessageLimit}=require('../src/rdp-gateway');
  assert.equal(parseRdpMessageLimit('1'),1024*1024);assert.equal(parseRdpMessageLimit('100'),100*1024*1024);
  for(const invalid of ['', '0', '101', '-1', '1.5', '4x']) assert.throws(()=>parseRdpMessageLimit(invalid));
  const server=http.createServer();const wss=attachRdpGateway(server,{maxMessageBytes:1024*1024});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{for(const socket of wss.clients)socket.terminate();await new Promise(resolve=>wss.close(resolve));await new Promise(resolve=>server.close(resolve));});
  const ticket=rdpTickets.issue({userId:1,tokenVersion:0,connectionId:1,ip:'127.0.0.1'});
  const ws=new WebSocket(`ws://127.0.0.1:${server.address().port}/ws/rdp?ticket=${ticket}`);
  await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
  const closed=new Promise(resolve=>ws.once('close',(code)=>resolve(code)));
  ws.send(Buffer.alloc(600*1024),{fin:false});ws.send(Buffer.alloc(600*1024),{fin:true});
  assert.equal(await closed,1009);
});

test('authenticated idle RDP WebSocket closes after first-message deadline', {timeout:16000}, async (t) => {
  const server=http.createServer();const wss=attachRdpGateway(server);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{for(const socket of wss.clients)socket.terminate();await new Promise(resolve=>wss.close(resolve));await new Promise(resolve=>server.close(resolve));});
  const ticket=rdpTickets.issue({userId:1,tokenVersion:0,connectionId:1,ip:'127.0.0.1'});
  const ws=new WebSocket(`ws://127.0.0.1:${server.address().port}/ws/rdp?ticket=${ticket}`);
  await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
  const start=Date.now();const code=await new Promise(resolve=>ws.once('close',resolve));
  const elapsed=Date.now()-start;assert.equal(code,1006);assert.ok(elapsed>=8500 && elapsed<14500,`closed after ${elapsed} ms`);
});

test('WebSocket upgrade fails closed on session database errors without stopping the server',async t=>{
 const {sessions}=require('../src/auth-session-runtime');
 const session=sessions.create(1,0,Date.now()+60000);assert.ok(session);
 const server=http.createServer((_req,res)=>res.end('ok')),wss=attachRdpGateway(server,{sessionCheckIntervalMs:60000});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const originalPrepare=db.prepare,originalValid=sessions.valid;
 t.after(async()=>{db.prepare=originalPrepare;sessions.valid=originalValid;for(const ws of wss.clients)ws.terminate();await new Promise(resolve=>wss.close(resolve));await new Promise(resolve=>server.close(resolve));sessions.revoke(1,session.id);});
 const issue=()=>rdpTickets.issue({userId:1,tokenVersion:0,sessionId:session.id,connectionId:1,ip:'127.0.0.1'});
 const open=ticket=>new Promise((resolve,reject)=>{
  const socket=new WebSocket(`ws://127.0.0.1:${server.address().port}/ws/rdp?ticket=${ticket}`);
  socket.once('open',()=>{socket.terminate();resolve(101);});
  socket.once('unexpected-response',(_req,res)=>{res.resume();resolve(res.statusCode);});socket.once('error',reject);
 });
 for(const mode of ['user','session']){
  const ticket=issue();assert.ok(ticket);
  if(mode==='user')db.prepare=()=>{throw Error('private database diagnostic');};
  else sessions.valid=()=>{throw Error('private session diagnostic');};
  try{assert.equal(await open(ticket),503);}finally{db.prepare=originalPrepare;sessions.valid=originalValid;}
  // The failed authorization consumed its one-shot ticket.
  assert.equal(await open(ticket),401);
  assert.equal(await open(issue()),101);
 }
});
