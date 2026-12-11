'use strict';
// Disposable CI: the real server and Chromium enforce the delivered CSP.
const { app, BrowserWindow } = require('electron');
const { spawn } = require('node:child_process');
const { createServer } = require('node:net');
const https = require('node:https');
const { X509Certificate } = require('node:crypto');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), assert = require('node:assert/strict');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-admin-csp-'));
app.setPath('userData', path.join(dir, 'electron-profile'));
const useTls = process.env.RDP_ADMIN_CSP_TLS === '1';
const installed = process.env.RDP_ADMIN_CSP_INSTALLED === '1';
if (installed && (!process.env.CI || !process.env.RUNNER_TEMP || useTls)) throw new Error('Installed test requires disposable CI and loopback HTTP');
let child, window;
const timer = setTimeout(() => { console.error('Admin CSP test timed out'); cleanup(1); }, 90000);
function cleanup(code) { clearTimeout(timer); if (window && !window.isDestroyed()) window.destroy(); if (child) child.kill(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} app.exit(code); }
async function freePort() { return new Promise((resolve, reject) => { const server = createServer(); server.on('error', reject); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); }); }); }
async function waitFor(fn, label) { for (let n = 0; n < 200; n++) { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 100)); } throw new Error(`Timed out: ${label}`); }
app.whenReady().then(async () => {
  const port = installed ? 8720 : await freePort();
  const env = { ...process.env, RDP_MANAGER_DATA: dir, RDP_MANAGER_HOST: '127.0.0.1', RDP_MANAGER_PORT: String(port), RDP_MANAGER_ADMIN_PASSWORD: 'initial-admin-test-passphrase' };
  delete env.RDP_MANAGER_TLS_CERT; delete env.RDP_MANAGER_TLS_KEY;
  if (useTls) {
    env.RDP_MANAGER_TLS_CERT = path.join(__dirname, '../fixtures/rdp-test-cert.pem');
    env.RDP_MANAGER_TLS_KEY = path.join(__dirname, '../fixtures/rdp-test-key.pem');
    const expectedFingerprint = new X509Certificate(fs.readFileSync(env.RDP_MANAGER_TLS_CERT)).fingerprint256;
    // Test-only trust of exactly this fixture on the isolated loopback server.
    app.on('certificate-error', (event, _contents, url, _error, certificate, callback) => {
      let allowed = false;
      try { allowed = new URL(url).origin === `https://127.0.0.1:${port}` && new X509Certificate(certificate.data).fingerprint256 === expectedFingerprint; } catch {}
      if (allowed) event.preventDefault();
      callback(allowed);
    });
  }
  if (!installed) {
    child = spawn('node', [path.join(__dirname, '../../src/index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
    child.on('error', error => { console.error(error); cleanup(1); });
  }
  const base = `${useTls ? 'https' : 'http'}://127.0.0.1:${port}`;
  const request = async target => {
    if (!useTls) { const response = await fetch(base + target); return { status: response.status, headers: Object.fromEntries(response.headers) }; }
    return new Promise((resolve, reject) => {
      const req = https.get(base + target, { rejectUnauthorized: false }, response => { response.resume(); response.on('end', () => resolve({ status: response.statusCode, headers: response.headers })); });
      req.on('error', reject);
    });
  };
  await waitFor(async () => { try { return (await request('/api/health')).status === 200; } catch { return false; } }, 'server start');
  const headers = await request('/'); assert.match(headers.headers['content-security-policy'], /script-src 'self'/);
  assert.equal(headers.headers['strict-transport-security'] || null, useTls ? 'max-age=31536000' : null);
  window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  await window.loadURL(base);
  const run = code => window.webContents.executeJavaScript(code);
  assert.equal(await run(`getComputedStyle(document.getElementById('requiredPasswordView')).display`), 'none');
  assert.equal(await run(`getComputedStyle(document.getElementById('appView')).display`), 'none');
  assert.notEqual(await run(`getComputedStyle(document.getElementById('loginView')).display`), 'none');
  const initialPassword = installed ? 'Temporary integration password 923!' : 'initial-admin-test-passphrase';
  await run(`document.getElementById('lUser').value='admin'; document.getElementById('lPass').value=${JSON.stringify(initialPassword)}; document.getElementById('btnLogin').click();`);
  // Installer provisioning sets the chosen administrator password directly;
  // only environment-seeded test accounts require an initial password change.
  if (!installed) {
    await waitFor(() => run(`document.getElementById('requiredPasswordView').style.display === 'block'`), 'required password');
    await run(`document.getElementById('requiredCurrent').value=${JSON.stringify(initialPassword)}; document.getElementById('requiredNew').value='updated-admin-test-passphrase'; document.getElementById('requiredConfirm').value='updated-admin-test-passphrase'; document.getElementById('requiredPasswordForm').requestSubmit();`);
  }
  await waitFor(() => run(`document.getElementById('appView').style.display === 'block'`), 'dashboard');
  await run(`document.getElementById('uLogin').value='csp-test'; document.getElementById('uName').value='<img src=x onerror=alert(1)>'; document.getElementById('uPass').value='temporary-test-passphrase'; document.getElementById('btnCreateUser').click();`);
  await waitFor(() => run(`Array.from(document.querySelectorAll('#usersTable tr')).some(row => row.textContent.includes('csp-test'))`), 'create user');
  assert.equal(await run(`document.querySelector('#usersTable img') === null`), true);
  await run(`Array.from(document.querySelectorAll('#usersTable tr')).find(row => row.textContent.includes('csp-test')).querySelector('[data-action=reset]').click()`);
  assert.equal(await run(`document.getElementById('resetDialog').open && document.getElementById('resetUserName').textContent === 'csp-test'`), true);
  await run(`document.getElementById('resetPassword').value='replacement-test-passphrase'; document.getElementById('resetForm').requestSubmit();`);
  await waitFor(() => run(`!document.getElementById('resetDialog').open`), 'password reset');
  await run(`Array.from(document.querySelectorAll('#usersTable tr')).find(row => row.textContent.includes('csp-test')).querySelector('[data-action=toggle]').click()`);
  await waitFor(() => run(`Array.from(document.querySelectorAll('#usersTable tr')).find(row => row.textContent.includes('csp-test'))?.textContent.includes('Отключена')`), 'disable user');
  await run(`Array.from(document.querySelectorAll('#usersTable tr')).find(row => row.textContent.includes('csp-test')).querySelector('[data-action=toggle]').click()`);
  await waitFor(() => run(`Array.from(document.querySelectorAll('#usersTable tr')).find(row => row.textContent.includes('csp-test'))?.querySelector('[data-action=toggle]')?.dataset.disabled === '1'`), 'enable user');
  await run(`window.confirm = () => true; Array.from(document.querySelectorAll('#usersTable tr')).find(row => row.textContent.includes('csp-test')).querySelector('[data-action=delete]').click()`);
  await waitFor(() => run(`!Array.from(document.querySelectorAll('#usersTable tr')).some(row => row.textContent.includes('csp-test'))`), 'delete user');
  await run(`document.getElementById('journalRefresh').click(); document.getElementById('connectionJournalFilter').requestSubmit()`);
  await waitFor(() => run(`document.querySelectorAll('#journalContent tr').length > 0`), 'login journal');
  await waitFor(() => run(`document.getElementById('connectionJournalStatus').textContent === 'Записей нет.'`), 'connection journal');
  // An injected inline script must be rejected by Chromium's actual CSP.
  await run(`window.cspMarker = 0; const injected = document.createElement('script'); injected.textContent = 'window.cspMarker=1'; document.body.appendChild(injected);`);
  assert.equal(await run('window.cspMarker'), 0);
  await run(`const injectedButton = document.createElement('button'); injectedButton.setAttribute('onclick', 'window.cspMarker=2'); document.body.appendChild(injectedButton); injectedButton.click();`);
  assert.equal(await run('window.cspMarker'), 0);
  const background = await run(`getComputedStyle(document.body).backgroundColor`);
  await run(`const injectedStyle = document.createElement('style'); injectedStyle.textContent = 'body { background-color: rgb(1, 2, 3) !important; }'; document.head.appendChild(injectedStyle);`);
  assert.equal(await run(`getComputedStyle(document.body).backgroundColor`), background);
  await run(`document.body.setAttribute('style', 'background-color: rgb(1, 2, 3) !important')`);
  assert.equal(await run(`getComputedStyle(document.body).backgroundColor`), background);
  console.log(`${installed ? 'Installed service' : 'Source server'}: admin CSP login, user creation, reset, disable, enable, deletion and journals verified; inline script, handler and style blocked`);
  cleanup(0);
}).catch(error => { console.error(error); cleanup(1); });
