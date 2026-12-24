'use strict';
/**
 * RDP-шлюз (RDCleanPath over WebSocket).
 *
 * Веб-клиент (ironrdp-wasm в рендерере Electron) не может открыть TCP-сокет напрямую,
 * поэтому все RDP-пакеты туннелируются через WebSocket на этот эндпоинт:
 *
 *   браузер/Electron ⇄ WS /ws/rdp ⇄ этот шлюз ⇄ TCP/TLS ⇄ RDP-сервер
 *
 * Протокол RDCleanPath: ASN.1 DER-кадры поверх WebSocket (бинарные сообщения).
 * Эта реализация адаптирована из примера electerm/ironrdp-wasm (MIT,
 * https://github.com/electerm/ironrdp-wasm, example/lib/rdp-proxy.js)
 * с добавленной аутентификацией и ограничением целей:
 *
 *  - WebSocket доступен только с одноразовым тикетом, выданным авторизованному пользователю, как и остальной API;
 *  - destination из RDCleanPath-запроса обязан совпадать (host:port) с RDP-подключением
 *    из базы данных — шлюз не является открытым релеем на произвольные хосты.
 *
 * Безопасность: пароли через шлюз НЕ сохраняются и НЕ логируются —
 * X.224-запрос формирует WASM-клиент; шлюз лишь проксирует его после TLS-переговоров.
 */
const tls = require('tls');
const net = require('net');
const { WebSocketServer } = require('ws');
const { db } = require('./db');
const { rdpTickets, requestOrigin } = require('./rdp-tickets');
const authEvents = require('./auth-events');

// Legacy tickets lack a session id; session-bound tickets must remain valid
// across upgrades, the async TLS handshake and the life of the relay.
function validBoundSession(userId, tokenVersion, sessionId) {
  return sessionId == null || require('./auth-session-runtime').sessions.valid(userId, tokenVersion, sessionId);
}

// ── RDCleanPath ASN.1 DER Constants ──
const VERSION_1 = 3390; // 3389 + 1

const TAG_SEQUENCE = 0x30;
const TAG_INTEGER = 0x02;
const TAG_OCTET_STRING = 0x04;
const TAG_UTF8STRING = 0x0c;
const TAG_CTX = (n) => 0xa0 + n;

// ────────────────────────────────────────────────────
// ASN.1 DER Low-Level Helpers
// ────────────────────────────────────────────────────

function derEncodeLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let temp = length;
  while (temp > 0) { bytes.unshift(temp & 0xff); temp >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derWrap(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derEncodeLength(content.length), content]);
}

function derEncodeInteger(value) {
  if (value === 0) return derWrap(TAG_INTEGER, Buffer.from([0]));
  const bytes = [];
  let temp = value;
  while (temp > 0) { bytes.unshift(temp & 0xff); temp >>= 8; }
  if (bytes[0] & 0x80) bytes.unshift(0);
  return derWrap(TAG_INTEGER, Buffer.from(bytes));
}

function derEncodeUtf8String(str) {
  return derWrap(TAG_UTF8STRING, Buffer.from(str, 'utf-8'));
}

function derEncodeOctetString(buf) {
  return derWrap(TAG_OCTET_STRING, buf);
}

function derWrapContext(tagNum, content) {
  return derWrap(TAG_CTX(tagNum), content);
}

function derDecodeLength(buf, offset) {
  const first = buf[offset];
  if (first < 0x80) return { length: first, bytesRead: 1 };
  const numBytes = first & 0x7f;
  let length = 0;
  for (let i = 0; i < numBytes; i++) length = (length << 8) | buf[offset + 1 + i];
  return { length, bytesRead: 1 + numBytes };
}

function derDecodeTLV(buf, offset) {
  const tag = buf[offset];
  const { length, bytesRead } = derDecodeLength(buf, offset + 1);
  const headerLen = 1 + bytesRead;
  const value = buf.slice(offset + headerLen, offset + headerLen + length);
  return { tag, value, totalLength: headerLen + length };
}

function derDecodeInteger(buf) {
  let val = 0;
  for (let i = 0; i < buf.length; i++) val = (val << 8) | buf[i];
  return val;
}

function derDecodeChildren(buf) {
  const children = [];
  let offset = 0;
  while (offset < buf.length) {
    const tlv = derDecodeTLV(buf, offset);
    children.push(tlv);
    offset += tlv.totalLength;
  }
  return children;
}

// ────────────────────────────────────────────────────
// RDCleanPath PDU Parsing & Encoding
// ────────────────────────────────────────────────────

function parseRDCleanPathRequest(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const outer = derDecodeTLV(buf, 0);
  if (outer.tag !== TAG_SEQUENCE) {
    throw new Error(`Ожидался SEQUENCE (0x30), получено 0x${outer.tag.toString(16)}`);
  }
  const children = derDecodeChildren(outer.value);

  let version = null;
  let destination = null;
  let proxyAuth = null;
  let x224ConnectionRequest = null;
  let preconnectionBlob = null;

  for (const child of children) {
    const ctxTag = child.tag & 0x1f;
    switch (ctxTag) {
      case 0: {
        const intTlv = derDecodeTLV(child.value, 0);
        version = derDecodeInteger(intTlv.value);
        break;
      }
      case 2: {
        const strTlv = derDecodeTLV(child.value, 0);
        destination = strTlv.value.toString('utf-8');
        break;
      }
      case 3: {
        const strTlv = derDecodeTLV(child.value, 0);
        proxyAuth = strTlv.value.toString('utf-8');
        break;
      }
      case 5: {
        const strTlv = derDecodeTLV(child.value, 0);
        preconnectionBlob = strTlv.value.toString('utf-8');
        break;
      }
      case 6: {
        const octTlv = derDecodeTLV(child.value, 0);
        x224ConnectionRequest = octTlv.value;
        break;
      }
    }
  }

  if (version !== VERSION_1) throw new Error(`Неподдерживаемая версия RDCleanPath: ${version}`);
  if (!destination) throw new Error('В RDCleanPath-запросе нет destination');
  if (!x224ConnectionRequest) throw new Error('В RDCleanPath-запросе нет x224_connection_pdu');

  return { destination, proxyAuth, x224ConnectionRequest, preconnectionBlob };
}

function buildRDCleanPathResponse(serverAddr, x224Response, certChain) {
  const parts = [];
  parts.push(derWrapContext(0, derEncodeInteger(VERSION_1)));
  parts.push(derWrapContext(6, derEncodeOctetString(x224Response)));
  const certSeq = derWrap(TAG_SEQUENCE, Buffer.concat(certChain.map((c) => derEncodeOctetString(c))));
  parts.push(derWrapContext(7, certSeq));
  parts.push(derWrapContext(9, derEncodeUtf8String(serverAddr)));
  return derWrap(TAG_SEQUENCE, Buffer.concat(parts));
}

function buildRDCleanPathError(errorCode, httpStatusCode) {
  const errParts = [];
  errParts.push(derWrapContext(0, derEncodeInteger(errorCode)));
  if (httpStatusCode != null) errParts.push(derWrapContext(1, derEncodeInteger(httpStatusCode)));
  const parts = [];
  parts.push(derWrapContext(0, derEncodeInteger(VERSION_1)));
  parts.push(derWrapContext(1, derWrap(TAG_SEQUENCE, Buffer.concat(errParts))));
  return derWrap(TAG_SEQUENCE, Buffer.concat(parts));
}

// ────────────────────────────────────────────────────
// Destination parsing + allowlist по базе подключений
// ────────────────────────────────────────────────────

/** "host:port" / "[::1]:3389" → { host, port } (порт по умолчанию 3389) */
function parseDestination(destination) {
  const dest = String(destination || '').trim();
  if (dest.startsWith('[')) {
    const bracketEnd = dest.indexOf(']');
    if (bracketEnd === -1) throw new Error(`Недопустимый IPv6 destination: ${dest}`);
    const host = dest.slice(1, bracketEnd);
    const rest = dest.slice(bracketEnd + 1);
    const port = rest.startsWith(':') ? parseInt(rest.slice(1), 10) : 3389;
    return { host, port: Number.isNaN(port) ? 3389 : port };
  }
  const lastColon = dest.lastIndexOf(':');
  if (lastColon === -1) return { host: dest, port: 3389 };
  const host = dest.slice(0, lastColon);
  const port = parseInt(dest.slice(lastColon + 1), 10);
  if (Number.isNaN(port)) return { host: dest, port: 3389 };
  return { host, port };
}

/** Нормализация хоста для сравнения: lowercase, без завершающей точки */
function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/\.$/, '');
}

/**
 * Проверяет, что destination совпадает с RDP-подключением в базе данных
 * (host — без учёта регистра и завершающей точки; port — с дефолтом 3389).
 */
function isKnownRdpTarget(host, port) {
  const h = normalizeHost(host);
  const p = Number(port) || 3389;
  if (!h) return false;
  const rows = db.prepare(`SELECT address, port FROM connections WHERE type = 'rdp'`).all();
  return rows.some((row) => {
    const addr = String(row.address || '').trim();
    let rowHost = addr;
    let rowPort = row.port != null ? Number(row.port) : 3389;
    // Подстраховка: если порт хранится прямо в address ("host:3389" / "[::1]:3389")
    if (addr.includes(':') && !net.isIP(addr)) {
      try { const parsed = parseDestination(addr); rowHost = parsed.host; rowPort = parsed.port; } catch { /* оставляем как есть */ }
    }
    if (!Number.isFinite(rowPort) || rowPort <= 0) rowPort = 3389;
    return normalizeHost(rowHost) === h && rowPort === p;
  });
}

// ────────────────────────────────────────────────────
// Network: TCP + X.224 + TLS + Certificate Extraction
// ────────────────────────────────────────────────────

function performRDPHandshake(host, port, x224Request, timeoutMs = 15000, signal) {
  return new Promise((resolve, reject) => {
    let done = false, tlsSocket, received = Buffer.alloc(0);
    const tcpSocket = net.createConnection({host, port});
    const timer = setTimeout(() => fail(new Error('RDP handshake timeout')), timeoutMs);
    const abort = () => fail(new Error('RDP handshake cancelled'));
    const fail = (error) => {
      if (done) return;
      done = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      if (tlsSocket) tlsSocket.destroy();
      tcpSocket.destroy();
      reject(error);
    };
    signal?.addEventListener('abort', abort, {once:true});
    if (signal?.aborted) { abort(); return; }
    tcpSocket.once('error', fail);
    tcpSocket.once('close', () => { if (!done) fail(new Error('RDP connection closed')); });
    tcpSocket.once('connect', () => tcpSocket.write(x224Request));
    function onData(chunk) {
      received = Buffer.concat([received, chunk]);
      if (received.length < 4) return;
      const length = received.readUInt16BE(2);
      if (received[0] !== 3 || received[1] !== 0 || length < 4 || length > 65535 || received.length > length) {
        fail(new Error('Invalid X.224 response')); return;
      }
      if (received.length < length) return;
      tcpSocket.removeListener('data', onData);
      const x224Response = received;
      // No name is sent for IP literals; identity is explicitly verified later.
      const options = {socket:tcpSocket, rejectUnauthorized:false};
      const secureContext = require('./rdp-ca-roots').secureContext;
      if (secureContext) options.secureContext = secureContext;
      if (!net.isIP(host)) options.servername = host;
      tlsSocket = tls.connect(options, () => {
        if (done) { tlsSocket.destroy(); return; }
        try {
          const certChain = extractCertChain(tlsSocket.getPeerCertificate(true));
          done = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
          resolve({x224Response, certChain, tlsSocket});
        } catch (error) { fail(error); }
      });
      tlsSocket.on('error', error => { if (!done) fail(error); });
      tlsSocket.once('close', () => { if (!done) fail(new Error('TLS connection closed')); });
    }
    tcpSocket.on('data', onData);
  });
}

function extractCertChain(peerCert) {
  const certs = [];
  if (!peerCert || !peerCert.raw) return certs;
  const seen = new Set();
  let current = peerCert;
  while (current && current.raw) {
    const fingerprint = current.fingerprint256 || current.raw.toString('hex');
    if (seen.has(fingerprint)) break;
    seen.add(fingerprint);
    certs.push(Buffer.from(current.raw));
    if (current.issuerCertificate && current.issuerCertificate !== current) current = current.issuerCertificate;
    else break;
  }
  return certs;
}

function setupRelay(ws, tlsSocket, logPrefix) {
  tlsSocket.on('data', (data) => {
    try { if (ws.readyState === 1) ws.send(data); } catch { console.error(`${logPrefix} ошибка передачи TLS→WS`); }
  });

  ws.on('message', (data, isBinary) => {
    try { if (!tlsSocket.destroyed) tlsSocket.write(isBinary ? data : Buffer.from(data)); } catch { console.error(`${logPrefix} ошибка передачи WS→TLS`); }
  });

  const cleanup = (source) => {
    if (!tlsSocket.destroyed) tlsSocket.destroy();
    if (ws.readyState === 1) { try { ws.close(); } catch { /* уже закрыт */ } }
    console.log(`${logPrefix} соединение закрыто (${source})`);
  };

  tlsSocket.on('end', () => cleanup('TLS end'));
  tlsSocket.on('error', () => { console.error(`${logPrefix} ошибка TLS`); cleanup('TLS error'); });
  ws.on('close', () => cleanup('WebSocket close'));
  ws.on('error', () => { console.error(`${logPrefix} ошибка WebSocket`); cleanup('WebSocket error'); });
}

function handleConnection(ws) {
  const firstMessageTimeout = setTimeout(() => ws.terminate(), 10000);
  ws.once('close', () => clearTimeout(firstMessageTimeout));
  ws.once('message', async (data) => {
    clearTimeout(firstMessageTimeout);
    const requestData = Buffer.isBuffer(data) ? data : Buffer.from(data);
    let host = '?'; let port = 0; let establishedSocket;
    try {
      const request = parseRDCleanPathRequest(requestData);
      ({ host, port } = parseDestination(request.destination));
      const logPrefix = '[rdp]';

      // Allowlist по базе подключений — шлюз не ходит к произвольным хостам
      const currentUser = db.prepare('SELECT disabled, must_change_password, token_version FROM users WHERE id = ?').get(ws.user.id);
      if (!currentUser || currentUser.disabled || currentUser.must_change_password || currentUser.token_version !== ws.user.token_version || !validBoundSession(ws.user.id, ws.user.token_version, ws.sessionId)) {
        ws.send(buildRDCleanPathError(1, 403)); ws.close(); return;
      }
      const row = db.prepare("SELECT address, port FROM connections WHERE id = ? AND type = 'rdp'").get(ws.connectionId);
      // Check the specific selected record again, not just any allowed RDP target.
      let expectedHost = row?.address, expectedPort = row?.port || 3389;
      if (expectedHost?.includes(':') && !net.isIP(expectedHost)) { const parsed = parseDestination(expectedHost); expectedHost = parsed.host; expectedPort = parsed.port; }
      if (!row || normalizeHost(expectedHost) !== normalizeHost(host) || Number(expectedPort) !== Number(port)) {
        console.warn(`${logPrefix} отказ: цель не найдена среди RDP-подключений БД`);
        ws.send(buildRDCleanPathError(1, 403));
        ws.close();
        return;
      }

      console.log(`${logPrefix} RDCleanPath: установка соединения…`);
      const abort = new AbortController();
      const cancelHandshake = () => abort.abort();
      ws.once('close', cancelHandshake);
      let handshake;
      try {
        handshake = await performRDPHandshake(host, port, require('./rdp-x224').sanitizeX224Request(request.x224ConnectionRequest), 15000, abort.signal);
      } finally { ws.removeListener('close', cancelHandshake); }
      const { x224Response, certChain, tlsSocket } = handshake;
      establishedSocket = tlsSocket;
      // Never send the response or relay credentials until the certificate of
      // this exact socket has been validated against the user's pin and target.
      if (ws.readyState !== 1) { tlsSocket.destroy(); return; }
      const current = db.prepare('SELECT disabled, must_change_password, token_version FROM users WHERE id = ?').get(ws.user.id);
      const latest = db.prepare("SELECT address, port FROM connections WHERE id = ? AND type = 'rdp'").get(ws.connectionId);
      let currentHost = latest?.address, currentPort = latest?.port || 3389;
      if (currentHost?.includes(':') && !net.isIP(currentHost)) { const parsed = parseDestination(currentHost); currentHost = parsed.host; currentPort = parsed.port; }
      if (!current || current.disabled || current.must_change_password || current.token_version !== ws.user.token_version || !validBoundSession(ws.user.id, ws.user.token_version, ws.sessionId) || !latest || normalizeHost(currentHost) !== normalizeHost(host) || Number(currentPort) !== Number(port)) {
        tlsSocket.destroy(); ws.send(buildRDCleanPathError(1, 403)); ws.close(); return;
      }
      const pin = require('./rdp-certificate-runtime').pins.lookup(ws.user.id, ws.connectionId);
      const decision = require('./rdp-certificate-socket').evaluateRdpSocket({socket:tlsSocket, host, port, pin});
      if (decision.decision !== 'accept') {
        tlsSocket.destroy(); ws.send(buildRDCleanPathError(1, 403)); ws.close(); return;
      }
      ws.send(buildRDCleanPathResponse(`${host}:${port}`, x224Response, certChain));
      console.log(`${logPrefix} TLS установлен, начинается ретрансляция`);
      setupRelay(ws, tlsSocket, logPrefix);
      establishedSocket = null; // relay owns cleanup from this point
    } catch {
      establishedSocket?.destroy();
      console.error('[rdp] ошибка шлюза при установке соединения');
      try { ws.send(buildRDCleanPathError(1, 502)); } catch { /* сокет уже закрыт */ }
      try { ws.close(); } catch { /* уже закрыт */ }
    }
  });

  ws.on('error', () => { /* ошибки логируются в relay/handshake */ });
}

/**
 * Подключает RDP-шлюз к HTTP-серверу (upgrade на /ws/rdp?ticket=<одноразовый тикет>).
 * Вызывать ПОСЛЕ создания http.Server и ДО server.listen().
 */
function parseRdpSessionLimit(value = process.env.RDP_MANAGER_MAX_RDP_SESSIONS) {
  if (value === undefined) return 20;
  const text = String(value);
  if (!/^[0-9]+$/.test(text) || Number(text) < 1 || Number(text) > 1000) throw new Error('RDP_MANAGER_MAX_RDP_SESSIONS должен быть целым числом от 1 до 1000.');
  return Number(text);
}

function parseRdpMessageLimit(value = process.env.RDP_MANAGER_RDP_MESSAGE_LIMIT_MIB) {
  if (value === undefined) return 100 * 1024 * 1024;
  const text = String(value);
  if (!/^[0-9]+$/.test(text) || Number(text) < 1 || Number(text) > 100) throw new Error('RDP_MANAGER_RDP_MESSAGE_LIMIT_MIB должен быть целым числом от 1 до 100.');
  return Number(text) * 1024 * 1024;
}
function attachRdpGateway(server, { path: wsPath = '/ws/rdp', maxSessionsPerUser = parseRdpSessionLimit(), sessionCheckIntervalMs = 5000, maxMessageBytes = parseRdpMessageLimit() } = {}) {
  maxSessionsPerUser = parseRdpSessionLimit(maxSessionsPerUser);
  if (!Number.isSafeInteger(maxMessageBytes) || maxMessageBytes < 1024 * 1024 || maxMessageBytes > 100 * 1024 * 1024) throw new Error('Некорректный лимит сообщения RDP.');
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxMessageBytes, perMessageDeflate: false });
  const sessionsByUser = new Map();
  function revokeSessions(userId) {
    for (const ws of wss.clients) if (ws.user?.id === userId) ws.terminate();
  }
  function revokeOneSession(userId, sessionId) {
    for (const ws of wss.clients) if (ws.user?.id === userId && ws.sessionId === sessionId) ws.terminate();
  }
  authEvents.on('revoked', revokeSessions);
  authEvents.on('session-revoked', revokeOneSession);
  // Changes in other server processes are not visible to the event emitter.
  const checkSessions = setInterval(() => {
    for (const ws of wss.clients) {
      try {
        const user = db.prepare('SELECT disabled, must_change_password, token_version FROM users WHERE id = ?').get(ws.user.id);
        if (!user || user.disabled || user.must_change_password || user.token_version !== ws.user.token_version || !validBoundSession(ws.user.id, ws.user.token_version, ws.sessionId)) ws.terminate();
      } catch { ws.terminate(); } // fail closed if the database cannot be read
    }
  }, sessionCheckIntervalMs);
  checkSessions.unref();
  wss.once('close', () => { clearInterval(checkSessions); authEvents.off('revoked', revokeSessions); authEvents.off('session-revoked', revokeOneSession); });

  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { socket.destroy(); return; }
    if (url.pathname !== wsPath) return; // не наш эндпоинт — отдаём другим обработчикам

    const origin = requestOrigin(req);
    // Consume even a malformed or mismatched origin to prevent retries.
    const ticket = rdpTickets.consume(url.searchParams.get('ticket'), req.socket.remoteAddress || '', origin.valid ? origin.origin : Symbol('invalid origin'));
    let user, sessionValid;
    try {
      user = ticket && db.prepare('SELECT id, username, role, disabled, must_change_password, token_version FROM users WHERE id = ?').get(ticket.userId);
      sessionValid = !!user && !user.disabled && !user.must_change_password && user.token_version === ticket.tokenVersion && validBoundSession(ticket.userId, ticket.tokenVersion, ticket.sessionId);
    } catch {
      // Upgrade callbacks are outside Express error handling. A database
      // failure must reject this already-consumed ticket, not crash the server
      // or let an unverified session through.
      console.error('[rdp] проверка сеанса недоступна');
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    if (!sessionValid) {
      console.warn('[rdp] отказ в upgrade: невалидный или отсутствующий токен');
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    if ((sessionsByUser.get(user.id) || 0) >= maxSessionsPerUser) {
      console.warn('[rdp] отказ в upgrade: достигнут лимит сессий пользователя');
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sessionsByUser.set(user.id, (sessionsByUser.get(user.id) || 0) + 1);
      ws.once('close', () => {
        const remaining = (sessionsByUser.get(user.id) || 1) - 1;
        if (remaining) sessionsByUser.set(user.id, remaining);
        else sessionsByUser.delete(user.id);
      });
      ws.user = user;
      ws.sessionId = ticket.sessionId ?? null;
      ws.connectionId = ticket.connectionId;
      handleConnection(ws);
    });
  });

  return wss;
}

module.exports = {
  attachRdpGateway,
  parseRdpSessionLimit,
  parseRdpMessageLimit,
  // Экспорт для unit-тестов
  parseDestination,
  normalizeHost,
  isKnownRdpTarget,
  parseRDCleanPathRequest,
  buildRDCleanPathResponse,
  buildRDCleanPathError,
  extractCertChain,
  performRDPHandshake,
  setupRelay,
};
