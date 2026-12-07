'use strict';
/**
 * RDP Manager Server — точка входа.
 * Переменные окружения:
 *   RDP_MANAGER_DATA          — каталог для базы данных и ключа (по умолчанию <домашний каталог приложения>/data)
 *   RDP_MANAGER_HOME          — «домашний» каталог приложения (web/, data/). Для однофайловой сборки определяется автоматически
 *   RDP_MANAGER_SECRET        — секрет подписи токенов (по умолчанию генерируется в data/secret.key)
 *   RDP_MANAGER_ADMIN_PASSWORD — опциональный пароль admin для автоматизированного первого запуска
 *   RDP_MANAGER_TLS_CERT / RDP_MANAGER_TLS_KEY — PEM-сертификат и закрытый ключ для HTTPS/WSS
 *   RDP_MANAGER_RDP_ORIGINS — дополнительные разрешённые веб-Origin для выдачи RDP-тикетов
 *   RDP_MANAGER_RDP_MESSAGE_LIMIT_MIB — максимальный размер сообщения RDP WebSocket в МиБ (1–100)
 *   RDP_MANAGER_MAX_RDP_SESSIONS — максимальное число RDP WebSocket-сессий на пользователя (по умолчанию 20)
 *   RDP_MANAGER_API_RATE_LIMIT — число HTTP API-запросов на IP за минуту (по умолчанию 300)
 */
// Installer operations are local-only and do not initialize the HTTP stack.
const setupArg = process.argv.slice(1).find(arg => ['--initial-setup', '--initial-setup-raw', '--initial-setup-status'].includes(arg));
if (setupArg) {
  const setup = require('./initial-setup');
  const operation = setupArg === '--initial-setup-status' ? setup.runSetupStatus() :
    setup.runInitialSetup({ raw: setupArg === '--initial-setup-raw' });
  operation.then(code => { process.exitCode = code; }).catch(() => {
    console.error('Не удалось выполнить первоначальную настройку.');
    process.exitCode = 1;
  });
} else {
const http = require('http');
const https = require('https');
const path = require('path');
const fs = require('fs');
const { installConsoleFileLogger } = require('./file-logger');
const { safeRequestPath } = require('./request-log');
const { HTTP_TIMEOUT_OPTIONS } = require('./http-timeouts');
const { handleJsonError } = require('./json-error-handler');
const { handleServerError } = require('./server-error-handler');
const { createApiRateLimiter } = require('./api-rate-limiter');
const { apiErrorFormat } = require('./api-error-format');
try { installConsoleFileLogger(); }
catch { console.warn('Не удалось открыть файл журнала сервера.'); }
const express = require('express');
const { seedDefaultAdmin, DATA_DIR } = require('./db');
const { WEB_DIR, CLIENT_RENDERER, CLIENT_ASSETS } = require('./paths');
const { attachRdpGateway } = require('./rdp-gateway');
const api = require('./api');
const VERSION = require('../package.json').version;

const PORT = Number(process.env.RDP_MANAGER_PORT || 8720);
const HOST = process.env.RDP_MANAGER_HOST || '0.0.0.0';

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  // Never trust forwarded headers without an explicit trusted proxy configuration.
  if (req.socket.encrypted) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  next();
});
// Normalise error responses before the limiter and JSON parser.
app.use('/api', apiErrorFormat);
// Reject excessive API traffic before parsing request bodies.
app.use('/api', createApiRateLimiter().middleware);
app.use(express.json({ limit: '2mb' }));
// Body-parser errors may carry credentials; never forward the raw error.
app.use(handleJsonError);

// Простой лог запросов
app.use('/api', (req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    console.log(`${new Date().toISOString()} ${req.method} ${safeRequestPath(req.originalUrl)} → ${res.statusCode} (${Date.now() - start}ms)`);
  });
  next();
});

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'rdp-manager-server', version: VERSION }));
app.use('/api', api);

// Встроенная серверная веб-панель (статус, пользователи)
// This policy is limited to the admin document, not the source-only /app/ client.
// Inline styling is still required by the existing panel; executable inline
// scripts and handlers are forbidden. Proxy headers are not trusted.
const ADMIN_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
app.use(express.static(WEB_DIR, { setHeaders(res, filePath) {
  if (path.extname(filePath).toLowerCase() === '.html') res.setHeader('Content-Security-Policy', ADMIN_CSP);
} }));

// Веб-режим десктоп-клиента: если рядом есть client/renderer, он доступен по /app/
const webMode = fs.existsSync(path.join(CLIENT_RENDERER, 'index.html'));
if (webMode) {
  app.use('/assets', express.static(CLIENT_ASSETS));
  app.use('/app', express.static(CLIENT_RENDERER));
}

// 404 для API и обработчик ошибок
app.use('/api', (req, res) => res.status(404).json({ error: 'Маршрут не найден' }));
app.use(handleServerError);

const certPath = process.env.RDP_MANAGER_TLS_CERT;
const keyPath = process.env.RDP_MANAGER_TLS_KEY;
if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('Укажите оба параметра RDP_MANAGER_TLS_CERT и RDP_MANAGER_TLS_KEY.');
const tlsEnabled = Boolean(certPath);
const server = tlsEnabled
  ? https.createServer({ ...HTTP_TIMEOUT_OPTIONS, cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath), minVersion: 'TLSv1.2' }, app)
  : http.createServer(HTTP_TIMEOUT_OPTIONS, app);
// RDP-шлюз (RDCleanPath поверх WebSocket) для встроенных RDP-сессий в клиенте
attachRdpGateway(server, { path: '/ws/rdp' });

async function start() {
  // Never accept requests until initial account provisioning has completed.
  const seededAdmin = await seedDefaultAdmin();
  server.listen(PORT, HOST, () => {
    console.log('==============================================');
    console.log(`  RDP Manager Server  v${VERSION}`);
    const scheme = tlsEnabled ? 'https' : 'http';
    const wsScheme = tlsEnabled ? 'wss' : 'ws';
    console.log(`  API:          ${scheme}://${HOST}:${PORT}/api`);
    console.log(`  RDP-шлюз:     ${wsScheme}://${HOST}:${PORT}/ws/rdp  (встроенный RDP в клиенте)`);
    console.log(`  Веб-панель:   ${scheme}://${HOST}:${PORT}/`);
    if (webMode) console.log(`  Веб-режим:    ${scheme}://${HOST}:${PORT}/app/  (клиент в браузере)`);
    console.log(`  База данных:  ${DATA_DIR}`);
    if (!['127.0.0.1', '::1', 'localhost'].includes(HOST.toLowerCase())) {
      console.warn('  ВНИМАНИЕ: сервер слушает сетевой адрес. Ограничьте доступ брандмауэром; для только локального доступа задайте RDP_MANAGER_HOST=127.0.0.1.');
    }
    if (!tlsEnabled) {
      console.warn('  ВНИМАНИЕ: прямое HTTP-соединение не шифруется. Используйте HTTPS/WSS; при TLS-прокси защитите также участок прокси—сервер.');
    }
    if (seededAdmin) {
      console.log('----------------------------------------------');
      console.log('  Создана учётная запись администратора:');
      console.log(`    логин:  ${seededAdmin.username}`);
      console.log('    начальный пароль задан политикой установки; смените его при первом входе.');
    }
    console.log('==============================================');
  });
}
start().catch((error) => {
  if (error.code === 'INITIAL_SETUP_REQUIRED' || error.code === 'INITIAL_PASSWORD_POLICY') {
    console.error('Для новой базы задайте пароль администратора через мастер установки или локальную первоначальную настройку. Сервер не запущен.');
    process.exitCode = 1;
    return;
  }
  // Do not log the error object: environment-dependent data may be sensitive.
  console.error('Не удалось инициализировать сервер. Проверьте состояние базы и настройки.');
  process.exitCode = 1;
});

} // normal server startup
