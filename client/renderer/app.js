'use strict';
/**
 * RDP Manager — логика клиентского приложения (renderer).
 */

/* ================= Состояние ================= */
const browserOrigin = (typeof window !== 'undefined' && /^https?:$/.test(window.location?.protocol)) ? window.location.origin : null;
const DEFAULT_SERVER = browserOrigin || 'http://localhost:8720';

const state = {
  serverUrl: (localStorage.getItem('rdp_server_url') || DEFAULT_SERVER).replace(/\/+$/, ''),
  // Never read a persisted access token before recovery authorizes restore.
  token: null,
  user: null,
  typeFilter: '',
  connections: [],
  meta: { categories: [], tags: [], typeCounts: [] },
  docs: [],
  currentDocId: null,
};

// When recovery is active, startup and every new server session must be
// checked before the renderer shows protected content.
const recoveryGate = window.createLockRecoveryGate
  ? window.createLockRecoveryGate({bridge:window.rdpManager?.lockRecovery})
  : {initialize:async()=>({restoreAllowed:!window.rdpManager?.lockRecovery}), bind:async()=>({ok:!window.rdpManager?.lockRecovery,cleared:false}), activate:async()=>!window.rdpManager?.lockRecovery, updatePolicy:async()=>false, endSession:async()=>false};

const remembered = window.createRememberedSession({
  store: window.rdpManager?.platform === 'win32' ? window.rdpManager?.rememberedSession : null,
  storage: localStorage,
});
const managedSession = window.createManagedSession({
  persistence: {
    beforeRefresh: binding => remembered.take(binding),
    afterRefresh: (saved, data) => remembered.save(saved.scope, data),
    onError: () => toast('Не удалось безопасно сохранить вход. После перезапуска может потребоваться пароль.', true),
  },
  fetch: (...args) => fetch(...args),
  getToken: () => state.token,
  setToken(token, id) {
    state.token = token;
    if (token) sessionStorage.setItem('rdp_token', token); else sessionStorage.removeItem('rdp_token');
    if (id) sessionStorage.setItem('rdp_session_id', id); else sessionStorage.removeItem('rdp_session_id');
  },
});

// A confirmation must not authorize an action after the account/server changed.
async function confirmCurrentAction(message) {
  const user = state.user, server = state.serverUrl, epoch = managedSession.epoch();
  return !!user && await window.confirmAction(message) && state.user === user && state.serverUrl === server && managedSession.epoch() === epoch && !managedSession.isClosing();
}

const sessionListUI = window.createSessionListUI({
  document, api, identity: () => ({user:state.user, server:state.serverUrl, epoch:managedSession.epoch()}),
  confirm: window.confirmAction, onCurrentRevoked: () => logout(),
});

const lockSettingsUI = window.createLockSettingsUI?.({
  document, api, identity: () => ({user:state.user, server:state.serverUrl, epoch:managedSession.epoch()}),
  onSaved: () => recoveryGate.updatePolicy(state.token),
});

const sessionReauth = window.createSessionReauth({
  document, lockInteraction:window.rdpManager?.lockInteraction, fetch:(...args) => fetch(...args),
  identity: () => ({
    token:state.token, server:state.serverUrl, epoch:managedSession.epoch(), sessionId:managedSession.sessionId(),
    username:state.user?.username || sessionStorage.getItem('rdp_session_username'),
    userId:state.user?.id || Number(sessionStorage.getItem('rdp_session_user_id')) || null,
    closing:managedSession.isClosing(),
  }),
  accept:(data, snapshot) => managedSession.acceptReauth(data, snapshot),
  conceal: async () => {
    if (window.rdpManager?.webApp?.setLocked) await window.rdpManager.webApp.setLocked(true);
    else if (!$('webOverlay').classList.contains('hidden')) throw new Error('Не удалось скрыть встроенное веб-приложение.');
  },
  reveal: async () => { if (window.rdpManager?.webApp?.setLocked) await window.rdpManager.webApp.setLocked(false); },
});

// The main process only sends a verified lock token. Reject delivery if the
// renderer has changed sessions while the lock window was visible.
if (window.rdpManager?.lockToken && window.createLockTokenReceiver) {
  const receiveLockToken = window.createLockTokenReceiver({
    identity: () => ({server:state.serverUrl, epoch:managedSession.epoch(), sessionId:managedSession.sessionId(),
      username:state.user?.username || sessionStorage.getItem('rdp_session_username'),
      userId:state.user?.id || Number(sessionStorage.getItem('rdp_session_user_id')) || null,
      closing:managedSession.isClosing()}),
    accept: (data, expected) => managedSession.acceptReauth(data, expected),
  });
  window.rdpManager.lockToken.onInstall(message => {
    const accepted = receiveLockToken(message);
    Promise.resolve(window.rdpManager.lockToken.acknowledge(message?.id, accepted)).catch(() => {});
  });
}

// Poll server policy without interactive reauthentication or disrupting active
// sessions. If the server is unavailable the controller retains its last policy.
setInterval(() => {
  if (state.user && state.token && !managedSession.isClosing()) void recoveryGate.updatePolicy(state.token);
}, 30000);

// Best effort, client-reported lifecycle. Queue updates behind the start request
// so fast failures/closures cannot overtake it; never block a connection.
window.connectionAudit = {
  start(connection, remoteUsername = null) {
    const token = state.token, server = state.serverUrl, user = state.user, epoch = managedSession.epoch();
    if (!token || !user || !Number.isSafeInteger(connection?.id)) return null;
    let ended = false, isConnected = false;
    const send = async (path, body) => {
      if (state.serverUrl !== server || state.user !== user || managedSession.epoch() !== epoch || managedSession.isClosing()) throw new Error('audit session changed');
      const request = currentToken => fetch(server + '/api/connection-journal' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${currentToken}` }, body: JSON.stringify(body), cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000) });
      const firstToken = state.token;
      let response = await request(firstToken);
      if (response.status === 401 && await managedSession.refresh(firstToken)) {
        if (state.serverUrl !== server || state.user !== user || managedSession.epoch() !== epoch || managedSession.isClosing()) throw new Error('audit session changed');
        response = await request(state.token);
      }
      if (!response.ok) throw new Error('audit unavailable');
      return response.json();
    };
    let chain = send('/start', { connection_id: connection.id, ...(typeof remoteUsername === 'string' && remoteUsername ? { remote_username: remoteUsername.slice(0, 256) } : {}) }).then(data => {
      if (!Number.isSafeInteger(data.id) || data.id < 1) throw new Error('invalid audit response');
      return data.id;
    }).catch(() => { if (managedSession.epoch() === epoch && state.user === user) toast('Не удалось записать подключение в журнал.', true); return null; });
    function report(event) {
      if (ended) return;
      if (event === 'connected') { if (isConnected) return; isConnected = true; }
      else { if (event === 'failed' && isConnected) event = 'ended'; ended = true; }
      chain = chain.then(async id => { if (id === null) return null; await send('/' + id + '/event', { event }); return id; }).catch(() => { if (managedSession.epoch() === epoch && state.user === user) toast('Не удалось обновить журнал подключения.', true); return null; });
    }
    return { connected: () => report('connected'), failed: () => report('failed'), ended: () => report('ended'), unknown: () => report('unknown') };
  },
};

const TYPE_LABEL = { rdp: 'RDP', anydesk: 'AnyDesk', rustdesk: 'RustDesk', ssh: 'SSH', sftp: 'SFTP', web: 'Веб' };

/* ================= Утилиты ================= */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const debounce = (fn, ms = 250) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

function toast(message, isError = false) {
  const t = $('toast');
  t.textContent = message;
  t.classList.toggle('error', !!isError);
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 4000);
}

async function api(path, opts = {}) {
  if (managedSession.isClosing()) throw new Error('Выполняется выход из системы');
  const server = state.serverUrl, epoch = managedSession.epoch();
  // Never replay a mutation approved before a lock after that security
  // transition. A request already delivered to the server cannot be undone.
  const method = String(opts.method || 'GET').toUpperCase();
  const lockBridge = typeof window !== 'undefined' ? window.rdpManager?.lockInteraction : null;
  const guarded = !!lockBridge && !['GET', 'HEAD', 'OPTIONS'].includes(method);
  let lockRevision = null;
  async function checkLockRevision(initial = false) {
    if (!guarded) return;
    let current;
    try { current = await lockBridge.revision(); } catch { throw new Error('Не удалось проверить состояние блокировки.'); }
    if (!Number.isSafeInteger(current) || (!initial && current !== lockRevision)) throw new Error('Состояние блокировки изменилось. Повторите действие.');
    if (initial) lockRevision = current;
    if (managedSession.epoch() !== epoch || state.serverUrl !== server || managedSession.isClosing()) throw new Error('Сеанс изменился');
  }
  if (guarded) await checkLockRevision(true);
  async function send(token) {
    return fetch(server + '/api' + path, {
      method: opts.method || 'GET',
      ...(opts.noStore ? { cache: 'no-store' } : {}),
      credentials: 'omit', redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  }
  const firstToken = state.token;
  let res = await send(firstToken);
  if (managedSession.epoch() !== epoch) throw new Error('Сеанс изменился');
  if (res.status === 401 && firstToken && (path !== '/change-password' || managedSession.sessionId()) && state.serverUrl === server && !managedSession.isClosing()) {
    await checkLockRevision();
    let renewed = await managedSession.refresh(firstToken);
    if (!renewed && managedSession.sessionId() && managedSession.epoch() === epoch && !managedSession.isClosing()) {
      await checkLockRevision();
      renewed = await sessionReauth.open(firstToken);
    }
    if (renewed) {
      await checkLockRevision();
      if (state.serverUrl !== server || managedSession.epoch() !== epoch || managedSession.isClosing()) throw new Error('Сеанс изменился');
      res = await send(state.token);
    }
  }
  if (managedSession.epoch() !== epoch) throw new Error('Сеанс изменился');
  let data = {};
  try { data = await res.json(); } catch { /* пустой ответ */ }
  if (managedSession.epoch() !== epoch) throw new Error('Сеанс изменился');
  if (res.status === 401) {
    // Old servers used 401 for a wrong current password.
    if (managedSession.sessionId()) throw new Error('Сеанс не подтверждён. Открытые подключения не закрыты приложением.');
    if (state.token && path !== '/change-password' && state.serverUrl === server && !managedSession.isClosing()) { logout(); throw new Error('Сессия истекла — войдите снова'); }
    throw new Error(data.error || 'Неверные учётные данные');
  }
  if (!res.ok) throw new Error(data.error || `Ошибка сервера (${res.status})`);
  return data;
}

const isAdmin = () => state.user?.role === 'admin';
window.personalCredentialScope = (conn) => {
  if (!window.rdpManager?.localCredentials || window.rdpManager.platform !== 'win32' || !state.user?.id || !conn?.id || !['rdp', 'rustdesk'].includes(conn.type)) return null;
  return { server: state.serverUrl, userId: state.user.id, userName: state.user.username, connectionId: conn.id, type: conn.type, target: JSON.stringify([conn.address, conn.port || '', conn.rustdesk_server || '', conn.rustdesk_key || '', conn.type === 'rustdesk' ? localStorage.getItem('rustdesk_server') || '' : '', conn.type === 'rustdesk' ? localStorage.getItem('rustdesk_public_key') || '' : '']) };
};


/* ================= Модалка ================= */
function openModal(title, bodyHtml, footerButtons) {
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = bodyHtml;
  $('modalFooter').innerHTML = '';
  for (const btn of footerButtons) {
    const b = document.createElement('button');
    b.textContent = btn.label;
    b.className = btn.class || 'btn-ghost';
    b.addEventListener('click', btn.onClick);
    $('modalFooter').appendChild(b);
  }
  $('modalBackdrop').classList.remove('hidden');
}
const closeModal = () => $('modalBackdrop').classList.add('hidden');
$('modalClose').addEventListener('click', closeModal);
$('modalBackdrop').addEventListener('click', (e) => { if (e.target === $('modalBackdrop')) closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

/* ================= Вход / выход ================= */
$('serverUrl').value = state.serverUrl;

function updateServerTransportStatus() {
  const status = $('serverTransportStatus');
  let protocol = '';
  try { protocol = new URL($('serverUrl').value.trim()).protocol; } catch { /* адрес ещё не введён */ }
  if (protocol === 'http:') {
    status.dataset.kind = 'http';
    status.textContent = 'HTTP: соединение не шифруется. Логин, пароль и данные могут быть перехвачены. По возможности используйте HTTPS.';
  } else if (protocol === 'https:') {
    status.dataset.kind = 'https';
    status.textContent = 'HTTPS: в адресе указан защищённый протокол. Проверьте адрес и доверие к сертификату сервера.';
  } else {
    status.dataset.kind = 'unknown';
    status.textContent = 'Укажите полный адрес сервера, начиная с http:// или https://.';
  }
}
$('serverUrl').addEventListener('input', updateServerTransportStatus);
$('serverUrl').addEventListener('change', updateServerTransportStatus);
updateServerTransportStatus();

// This checks reachability and the advertised API, not the server's identity.
// TLS certificate validation remains the responsibility of the runtime.
async function checkServerBeforeLogin(serverUrl) {
  try {
    const response = await fetch(serverUrl + '/api/health', {
      method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error('unexpected status');
    const data = await response.json();
    if (data?.ok !== true || data?.service !== 'rdp-manager-server') throw new Error('unexpected server');
  } catch {
    throw new Error('Не удалось проверить сервер до входа. Проверьте адрес, сеть, сертификат HTTPS и доступность /api/health.');
  }
}
let loginInProgress = false;
let rememberAfterPasswordChange = false;
const canRememberLogin = window.rdpManager?.platform === 'win32' && !!window.rdpManager?.rememberedSession;
$('rememberLogin').disabled = !canRememberLogin;
if (!canRememberLogin) $('rememberLoginHint').textContent = 'Запоминание доступно только в настольном клиенте Windows.';
async function saveRememberedLogin(user, data, wanted) {
  try {
    await remembered.forget();
    if (!wanted) return;
    if (!data.refresh_token) {
      toast('Вход не запомнен: нужен прямой HTTPS или локальный сервер с поддержкой этой функции.', true);
      return;
    }
    await remembered.save({server:state.serverUrl, userId:user.id, userName:user.username}, data);
  } catch {
    toast('Не удалось безопасно запомнить вход. Проверьте защищённое хранилище Windows.', true);
  }
}


async function doLogin() {
  if (loginInProgress) return;
  updateServerTransportStatus();
  const serverUrl = $('serverUrl').value.trim().replace(/\/+$/, '');
  const username = $('loginUsername').value.trim();
  const password = $('loginPassword').value;
  $('loginError').textContent = '';
  if (!/^https?:\/\//i.test(serverUrl)) { $('loginError').textContent = 'Адрес сервера должен начинаться с http:// или https://'; return; }
  if (!username || !password) { $('loginError').textContent = 'Введите логин и пароль'; return; }

  state.serverUrl = serverUrl;
  localStorage.setItem('rdp_server_url', serverUrl);

  const btn = $('btnLogin');
  loginInProgress = true;
  btn.disabled = true; btn.textContent = 'Проверяем сервер…';
  try {
    await checkServerBeforeLogin(serverUrl);
    btn.textContent = 'Подключаемся…';
    // Без токена в заголовке — это логин
    const res = await fetch(serverUrl + '/api/login', {
      method: 'POST', credentials: 'omit', redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, managed_session: true }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Ошибка сервера (${res.status})`);
    if (typeof data.token !== 'string' || !Number.isSafeInteger(data.user?.id) || data.user.id < 1 || typeof data.user.username !== 'string' || !data.user.username) throw new Error('Сервер вернул некорректный ответ входа.');
    if (!data.user.must_change_password) {
      const recovery = await recoveryGate.bind(serverUrl, data.token, password);
      if (!recovery.ok) throw new Error('Не удалось подготовить безопасное восстановление. Проверьте сервер и войдите снова.');
      if (!recovery.cleared) toast('Вход выполнен, но защита восстановления не подтверждена. При следующем запуске может понадобиться пароль.', true);
    }
    managedSession.replace(serverUrl, data);
    state.user = data.user;
    sessionStorage.setItem('rdp_session_username', data.user.username);
    sessionStorage.setItem('rdp_session_user_id', String(data.user.id));
    if (!data.user.must_change_password && !await recoveryGate.activate(serverUrl, data.token)) {
      logout(); throw new Error('Не удалось включить защиту сеанса. Войдите снова.');
    }
    rememberAfterPasswordChange = canRememberLogin && !!$('rememberLogin').checked && !!data.user?.must_change_password;
    await saveRememberedLogin(data.user, data, canRememberLogin && !!$('rememberLogin').checked && !rememberAfterPasswordChange);
    enterApp();
  } catch (err) {
    $('loginError').textContent = err.message.includes('fetch') ? 'Не удалось связаться с сервером. Проверьте адрес и сеть.' : err.message;
  } finally {
    loginInProgress = false;
    btn.disabled = false; btn.textContent = 'Войти';
  }
}

function logout() {
  // The controller itself refuses to stop while locked.
  void recoveryGate.endSession?.();
  window.closeEmbeddedRustDesk?.();
  window.closeEmbeddedSsh?.();
  window.closeEmbeddedWeb?.();
  if (!$('rdpOverlay').classList.contains('hidden')) closeEmbeddedRdp();
  sessionReauth.cancel(); managedSession.clear(); state.user = null; rememberAfterPasswordChange = false;
  void remembered.forget().catch(() => { $('loginError').textContent = 'Не удалось удалить сохранённый сеанс с компьютера.'; });
  connectionJournalUI?.reset(); sessionListUI.reset(); lockSettingsUI?.reset();
  $('loginSecurityAlert').classList.add('hidden');
  $('journalContent').textContent = ''; $('journalStatus').textContent = ''; $('journalMore').classList.add('hidden'); journalCursor = null; journalRequest++;
  sessionStorage.removeItem('rdp_token');
  sessionStorage.removeItem('rdp_session_username'); sessionStorage.removeItem('rdp_session_user_id');
  $('appView').classList.add('hidden');
  $('requiredPasswordView').classList.add('hidden');
  $('requiredPasswordForm').reset();
  $('requiredPasswordError').textContent = '';
  $('loginView').classList.remove('hidden');
  $('loginPassword').value = '';
}

$('btnLogin').addEventListener('click', doLogin);
$('loginPassword').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
$('loginUsername').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
async function explicitLogout() {
  if (managedSession.isClosing()) return;
  const server = state.serverUrl, user = state.user;
  const revoked = await managedSession.signOut();
  // Do not clear a different login that started while sign-out was pending.
  if (state.serverUrl !== server || state.user !== user) return;
  logout();
  if (!revoked) $('loginError').textContent = 'Локальный выход выполнен, но сервер не подтвердил завершение сеанса. Проверьте подключение; до истечения срока сеанс может оставаться активным на сервере.';
}
$('btnLogout').addEventListener('click', explicitLogout);
$('requiredPasswordLogout').addEventListener('click', explicitLogout);
$('requiredPasswordForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const current = $('requiredCurrentPassword').value, next = $('requiredNewPassword').value;
  const error = $('requiredPasswordError'); error.textContent = '';
  if (Array.from(next).length < 12) { error.textContent = 'Новый пароль — минимум 12 символов'; return; }
  if (next !== $('requiredConfirmPassword').value) { error.textContent = 'Пароли не совпадают'; return; }
  const button = $('requiredPasswordSubmit'); button.disabled = true;
  const activeUser = state.user;
  try {
    const result = await api('/change-password', { method: 'POST', body: { current_password: current, new_password: next } });
    if (state.user !== activeUser) return;
    if (!result.token) throw new Error('Сервер не вернул новый токен. Войдите снова.');
    const recovery = await recoveryGate.bind(state.serverUrl, result.token, next);
    if (state.user !== activeUser) return;
    if (!recovery.ok) { logout(); $('loginError').textContent = 'Пароль изменён, но безопасное восстановление недоступно. Войдите с новым паролем.'; return; }
    if (!recovery.cleared) toast('При следующем запуске может понадобиться пароль.', true);
    managedSession.replace(state.serverUrl, result);
    state.user.must_change_password = false;
    if (!await recoveryGate.activate(state.serverUrl, result.token)) { logout(); $('loginError').textContent = 'Пароль изменён, но защита сеанса недоступна. Войдите с новым паролем.'; return; }
    await saveRememberedLogin(state.user, result, rememberAfterPasswordChange);
    if (state.user !== activeUser) return;
    rememberAfterPasswordChange = false;
    $('requiredPasswordForm').reset(); $('loginPassword').value = '';
    await enterApp();
  } catch (err) { if (state.user === activeUser) error.textContent = err.message; }
  finally { button.disabled = false; }
});


/* ================= Переход между разделами ================= */
document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-item[data-view]').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('main .view').forEach((v) => v.classList.toggle('hidden', v.id !== btn.dataset.view));
    if (btn.dataset.view === 'profileView') { sessionListUI.load(); void lockSettingsUI?.load(); }
    if (btn.dataset.view === 'usersView') loadUsers();
    if (btn.dataset.view === 'journalView') loadLoginJournal();
    if (btn.dataset.view === 'connectionJournalView') connectionJournalUI.load();
    if (btn.dataset.view === 'docsView') loadDocuments();
  });
});

// Горячая клавиша работает только в рабочем пространстве менеджера. Не
// перехватываем ввод в сессиях, модальных окнах и редактируемых полях.
function handleConnectionSearchShortcut(event) {
  if (event.defaultPrevented || event.isComposing || event.repeat || !event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || event.code !== 'KeyK') return;
  if ($('appView').classList.contains('hidden') || !$('loginView').classList.contains('hidden') || !$('requiredPasswordView').classList.contains('hidden')) return;
  if (['modalBackdrop', 'rdpOverlay', 'rustdeskOverlay', 'sshOverlay', 'webOverlay'].some((id) => !$(id).classList.contains('hidden')) || document.querySelector('dialog[open]')) return;
  const target = event.target;
  if (target !== $('connSearch') && (target?.isContentEditable || target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])'))) return;
  const navigation = document.querySelector('.nav-item[data-view="connectionsView"]');
  if (!navigation) return;
  event.preventDefault();
  navigation.click();
  $('connSearch').focus();
}
document.addEventListener('keydown', handleConnectionSearchShortcut);

function applyRoleVisibility() {
  document.querySelectorAll('.admin-only').forEach((el) => el.classList.toggle('hidden', !isAdmin()));
}

// Команды менеджера не должны перехватывать клавиатуру удалённых сессий.
function handleConnectionCommandShortcut(event) {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey || event.metaKey) return;
  const create = event.ctrlKey && event.code === 'KeyN';
  const refresh = !event.ctrlKey && event.key === 'F5';
  if (!create && !refresh) return;
  if ($('appView').classList.contains('hidden') || !$('loginView').classList.contains('hidden') || !$('requiredPasswordView').classList.contains('hidden')) return;
  if (['modalBackdrop', 'rdpOverlay', 'rustdeskOverlay', 'sshOverlay', 'webOverlay'].some((id) => !$(id).classList.contains('hidden')) || document.querySelector('dialog[open]')) return;
  const target = event.target;
  if (target?.isContentEditable || target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
  if (create) {
    if (!isAdmin()) return;
    event.preventDefault();
    openConnectionModal(null);
  } else if (!$('connectionsView').classList.contains('hidden')) {
    event.preventDefault();
    void loadConnections();
  }
}
document.addEventListener('keydown', handleConnectionCommandShortcut);

async function enterApp() {
  $('loginView').classList.add('hidden');
  if (state.user.must_change_password) {
    $('appView').classList.add('hidden'); $('requiredPasswordView').classList.remove('hidden');
    $('requiredCurrentPassword').focus(); return;
  }
  $('requiredPasswordView').classList.add('hidden');
  $('appView').classList.remove('hidden');
  $('sideServer').textContent = state.serverUrl.replace(/^https?:\/\//, '');
  $('userName').textContent = state.user.full_name || state.user.username;
  $('userAvatar').textContent = (state.user.full_name || state.user.username || '?').trim().charAt(0).toUpperCase();
  $('userRole').textContent = state.user.role === 'admin' ? 'Администратор' : 'Сотрудник';
  $('mustChangeBanner').classList.toggle('hidden', !state.user.must_change_password);
  $('profUsername').textContent = state.user.username;
  $('profFullName').textContent = state.user.full_name || '—';
  $('profRole').textContent = state.user.role === 'admin' ? 'Администратор' : 'Сотрудник';
  $('profServer').textContent = state.serverUrl;
  applyRoleVisibility();
  await loadConnections();
}

/* ================= Подключения ================= */
async function loadMeta() {
  try {
    state.meta = await api('/connections/meta');
    const catSel = $('connCategory');
    const cur = catSel.value;
    catSel.innerHTML = '<option value="all">Все категории</option>' +
      state.meta.categories.map((c) => `<option value="${esc(c.category)}">${esc(c.category)} (${c.count})</option>`).join('');
    catSel.value = cur || 'all';

    const tagSel = $('connTag');
    const curTag = tagSel.value;
    tagSel.innerHTML = '<option value="">Все теги</option>' +
      state.meta.tags.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('');
    tagSel.value = curTag || '';

    const counts = { rdp: 0, anydesk: 0, rustdesk: 0, ssh: 0, sftp: 0, web: 0 };
    for (const row of state.meta.typeCounts) counts[row.type] = row.count;
    const total = counts.rdp + counts.anydesk + counts.rustdesk + counts.ssh + counts.sftp + counts.web;
    $('cntAll').textContent = total || '';
    $('cntRdp').textContent = counts.rdp || '';
    $('cntAnydesk').textContent = counts.anydesk || '';
    $('cntRustdesk').textContent = counts.rustdesk || '';
    $('cntSsh').textContent = counts.ssh || '';
    $('cntSftp').textContent = counts.sftp || '';
    $('cntWeb').textContent = counts.web || '';
  } catch (err) { /* метаданные не критичны */ }
}

async function loadConnections() {
  const params = new URLSearchParams();
  const search = $('connSearch').value.trim();
  const category = $('connCategory').value;
  const tag = $('connTag').value;
  if (search) params.set('search', search);
  if (category && category !== 'all') params.set('category', category);
  if (tag) params.set('tag', tag);
  if (state.typeFilter) params.set('type', state.typeFilter);

  try {
    const { connections } = await api('/connections?' + params.toString());
    state.connections = connections;
    renderConnections();
    loadMeta();
  } catch (err) {
    toast(err.message, true);
  }
}

function renderConnections() {
  const grid = $('connectionsGrid');
  $('connectionsEmpty').classList.toggle('hidden', state.connections.length !== 0);
  grid.innerHTML = state.connections.map((c) => `
    <article class="conn-card" data-id="${c.id}">
      ${isAdmin() ? `
        <div class="admin-tools">
          <button data-action="edit" title="Редактировать">✏️</button>
          <button data-action="delete" title="Удалить">🗑️</button>
        </div>` : ''}
      <span class="conn-type ${esc(c.type)}">${TYPE_LABEL[c.type] || esc(c.type)}</span>
      <div class="conn-name">${esc(c.name)}</div>
      <div class="conn-addr" title="${esc(c.address)}">${esc(c.address)}${c.type === 'rdp' && c.port && c.port !== 3389 ? ':' + c.port : ''}</div>
      ${c.description ? `<div class="conn-desc">${esc(c.description)}</div>` : '<div class="conn-desc"></div>'}
      <div class="conn-meta">
        <span class="chip cat">${esc(c.category)}</span>
        ${c.tags ? c.tags.split(',').map((t) => t.trim()).filter(Boolean).map((t) => `<span class="chip">${esc(t)}</span>`).join('') : ''}
        ${c.username ? `<span class="chip" title="Имя пользователя">👤 ${esc(c.username)}</span>` : ''}
        ${c.has_secret ? '<span class="chip shared-secret" title="Серверный пароль могут получить все активные пользователи после смены начального пароля">Общий пароль</span>' : ''}
      </div>
      <div class="card-actions">
        <button class="btn-primary" data-action="launch">Подключить →</button>
      </div>
    </article>`).join('');
}

/* ================= Встроенная RDP-сессия (ironrdp-wasm, как в RDM) ================= */
const RDP_SCANCODE_MAP = {
  'Escape': 0x01, 'Digit1': 0x02, 'Digit2': 0x03, 'Digit3': 0x04,
  'Digit4': 0x05, 'Digit5': 0x06, 'Digit6': 0x07, 'Digit7': 0x08,
  'Digit8': 0x09, 'Digit9': 0x0A, 'Digit0': 0x0B, 'Minus': 0x0C,
  'Equal': 0x0D, 'Backspace': 0x0E, 'Tab': 0x0F,
  'KeyQ': 0x10, 'KeyW': 0x11, 'KeyE': 0x12, 'KeyR': 0x13,
  'KeyT': 0x14, 'KeyY': 0x15, 'KeyU': 0x16, 'KeyI': 0x17,
  'KeyO': 0x18, 'KeyP': 0x19, 'BracketLeft': 0x1A, 'BracketRight': 0x1B,
  'Enter': 0x1C, 'ControlLeft': 0x1D,
  'KeyA': 0x1E, 'KeyS': 0x1F, 'KeyD': 0x20, 'KeyF': 0x21,
  'KeyG': 0x22, 'KeyH': 0x23, 'KeyJ': 0x24, 'KeyK': 0x25,
  'KeyL': 0x26, 'Semicolon': 0x27, 'Quote': 0x28, 'Backquote': 0x29,
  'ShiftLeft': 0x2A, 'Backslash': 0x2B,
  'KeyZ': 0x2C, 'KeyX': 0x2D, 'KeyC': 0x2E, 'KeyV': 0x2F,
  'KeyB': 0x30, 'KeyN': 0x31, 'KeyM': 0x32, 'Comma': 0x33,
  'Period': 0x34, 'Slash': 0x35, 'ShiftRight': 0x36,
  'NumpadMultiply': 0x37, 'AltLeft': 0x38, 'Space': 0x39,
  'CapsLock': 0x3A,
  'F1': 0x3B, 'F2': 0x3C, 'F3': 0x3D, 'F4': 0x3E,
  'F5': 0x3F, 'F6': 0x40, 'F7': 0x41, 'F8': 0x42,
  'F9': 0x43, 'F10': 0x44,
  'NumLock': 0x45, 'ScrollLock': 0x46,
  'Numpad7': 0x47, 'Numpad8': 0x48, 'Numpad9': 0x49,
  'NumpadSubtract': 0x4A, 'Numpad4': 0x4B, 'Numpad5': 0x4C,
  'Numpad6': 0x4D, 'NumpadAdd': 0x4E, 'Numpad1': 0x4F,
  'Numpad2': 0x50, 'Numpad3': 0x51, 'Numpad0': 0x52,
  'NumpadDecimal': 0x53,
  'F11': 0x57, 'F12': 0x58,
  'NumpadEnter': 0xE01C, 'ControlRight': 0xE01D,
  'NumpadDivide': 0xE035, 'PrintScreen': 0xE037,
  'AltRight': 0xE038, 'Home': 0xE047, 'ArrowUp': 0xE048,
  'PageUp': 0xE049, 'ArrowLeft': 0xE04B, 'ArrowRight': 0xE04D,
  'End': 0xE04F, 'ArrowDown': 0xE050, 'PageDown': 0xE051,
  'Insert': 0xE052, 'Delete': 0xE053,
  'MetaLeft': 0xE05B, 'MetaRight': 0xE05C, 'ContextMenu': 0xE05D,
  'Pause': 0xE11D45,
};

/** Состояние встроенной RDP-сессии */
const rdpSession = {
  conn: null,
  session: null,
  inputAttached: false,
  resizeAttached: false,
  lastSizeW: 0,
  lastSizeH: 0,
};

let rdpConnectionAttempt = 0;
let rdpCredentialGeneration = 0;
for (const id of ['rdpUsername', 'rdpDomain', 'rdpPassword']) $(id).addEventListener('input', () => { rdpCredentialGeneration++; });
let rdpLayoutFocusToken = 0;
let releaseRdpKeys = () => {};

const rdpConnAddress = (conn) =>
  `${conn.address}${conn.type === 'rdp' && conn.port && conn.port !== 3389 ? ':' + conn.port : ''}`;

// Чистый базовый URL (для логов и сообщений — без токена)
const rdpGatewayBase = () => `${state.serverUrl.replace(/^http(s?)/, 'ws$1')}/ws/rdp`;

// The access token must never appear in a WebSocket URL.
const rdpGatewayUrl = (ticket) => `${rdpGatewayBase()}?ticket=${encodeURIComponent(ticket)}`;

/** Простейшее сравнение версий '1.3.0' < '1.4.0' → true */
function rdpSemverLt(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  }
  return false;
}

/**
 * Предполетная проверка сервера: шлюз /ws/rdp появился в v1.3.0.
 * Возвращает строку с проблемой или null, если всё ок.
 */
async function rdpPreflight() {
  try {
    const res = await fetch(`${state.serverUrl}/api/health`);
    if (!res.ok) return null; // health не отвечает — разберётся основной поток
    const data = await res.json().catch(() => null);
    const ver = String(data?.version || '').trim();
    if (ver && rdpSemverLt(ver, '1.3.0')) {
      return `Сервер RDP Manager v${ver} не поддерживает встроенный RDP: шлюз /ws/rdp появился в v1.3.0. Обновите сервер до актуальной версии или используйте «Во внешнем клиенте».`;
    }
    return null;
  } catch {
    return null; // сеть/CORS — основной поток сам покажет ошибку
  }
}

function setRdpStatus(text, kind = 'idle') {
  const el = $('rdpStatus');
  el.textContent = text;
  el.dataset.kind = kind;
}

function showRdpForm(show) {
  $('rdpConnectForm').classList.toggle('hidden', !show);
  $('rdpScreenWrap').classList.toggle('hidden', show);
}

/** Текст ошибки RDP с учётом IronErrorKind из WASM и сетевых ошибок */
function rdpErrorText(err) {
  try {
    if (err && typeof err.kind === 'function') {
      const kind = err.kind();
      if (kind === 1) return 'Неверный пароль. Проверьте учётные данные.';
      if (kind === 2) return 'Вход на компьютер отклонён: пользователь или пароль не подошёл.';
      if (kind === 3) return 'Недостаточно прав для входа на этот узел (AccessDenied).';
      if (kind === 4) return 'Шлюз RDP Manager вернул ошибку (RDCleanPath). Проверьте, что узел есть в базе и сервер видит его по сети.';
      if (kind === 5) return `Не удалось подключиться к RDP-шлюзу (${rdpGatewayBase()}). Убедитесь, что сервер обновлён до v1.3.0+, шлюз /ws/rdp доступен, и ни один прокси/фаервол перед сервером не режет WebSocket (Upgrade). Либо используйте «Во внешнем клиенте».`;
      if (kind === 6) return 'Не удалось согласовать параметры RDP (NegotiationFailure). Узел требует NLA/TLS, не является RDP-сервером или не отвечает.';
    }
  } catch { /* не IronError — отдаём message */ }
  const msg = String(err?.message || err || 'Неизвестная ошибка');
  if (/\b403\b/.test(msg)) return 'Шлюз отклонил цель: подключение не найдено в базе RDP Manager.';
  if (/failed to fetch|load failed|network ?error|fetch is aborted/i.test(msg)) {
    return 'Не удалось выполнить запрос к серверу. Проверьте сетевое подключение и что сервер RDP Manager запущен и доступен.';
  }
  if (/unexpected server response:\s*401/i.test(msg)) return 'Сессия истекла — войдите в RDP Manager заново.';
  if (/unexpected server response:\s*404/i.test(msg)) return 'Сервер не знает адрес /ws/rdp — обновите сервер RDP Manager до версии 1.3.0 и новее.';
  if (/unexpected server response:\s*5\d\d/i.test(msg)) return 'Шлюз сервера вернул ошибку 5xx. Смотрите логи сервера RDP Manager.';
  if (/timed?\s*out|timeout|ETIMED/i.test(msg)) return 'Превышено время ожидания: узел не отвечает или сервер не имеет доступа к нему по сети (TCP 3389/порт RDP).';
  if (/ECONNREFUSED/i.test(msg)) return 'Узел отклонил соединение (ECONNREFUSED). RDP не запущен на узле или порт закрыт.';
  if (/ECONNRESET|EPIPE|socket hang up/i.test(msg)) return 'Соединение с узлом разорвано. Проверьте доступность узла и настройки NLA.';
  if (/certificate/i.test(msg)) return 'Проблема с TLS-сертификатом узла.';
  return msg;
}

function openEmbeddedRdp(conn) {
  const credentialGeneration = ++rdpCredentialGeneration;
  rdpSession.conn = conn;
  $('rdpConnName').textContent = conn.name || conn.address;
  $('rdpConnAddr').textContent = rdpConnAddress(conn);
  $('rdpFormName').textContent = conn.name || conn.address;
  $('rdpUsername').value = conn.username || '';
  $('rdpDomain').value = conn.domain || '';
  $('rdpPassword').value = '';
  $('rdpFormError').textContent = '';
  $('rdpScreenHint').textContent = 'Подключение…';
  $('rdpScreenHint').classList.remove('hidden');
  $('rdpScreenWrap').classList.remove('fill');
  showRdpForm(true);
  setRdpStatus('Не подключено', 'idle');
  $('rdpDisconnectBtn').disabled = true;
  $('rdpOverlay').classList.remove('hidden');
  setTimeout(() => $('rdpPassword').focus(), 60);
  const scope = window.personalCredentialScope(conn);
  $('rdpRemember').disabled = !scope; $('rdpForget').disabled = !scope; $('rdpRemember').checked = Boolean(scope);
  const selected = conn;
  (async () => {
    if (scope) {
      try {
        const saved = await window.rdpManager.localCredentials.get(scope);
        if (rdpCredentialGeneration !== credentialGeneration || rdpSession.conn !== selected || $('rdpOverlay').classList.contains('hidden')) return;
        if (saved && typeof saved.username === 'string' && typeof saved.password === 'string' && typeof saved.domain === 'string') { $('rdpUsername').value = saved.username; $('rdpDomain').value = saved.domain; $('rdpPassword').value = saved.password; return; }
      } catch (error) { if (rdpCredentialGeneration !== credentialGeneration || rdpSession.conn !== selected) return; $('rdpFormError').textContent = `Локальные данные недоступны: ${error.message}`; }
    }
    if (rdpCredentialGeneration !== credentialGeneration || rdpSession.conn !== selected) return;
    if (conn.has_secret && window.canSendConnectionSecret(state.serverUrl)) {

    // Never overwrite text entered by the user or a subsequently opened card.
    const selected = conn;
    api('/connections/' + conn.id + '/secret', { noStore: true }).then(({ password }) => {
      if (rdpCredentialGeneration === credentialGeneration && rdpSession.conn === selected && !$('rdpOverlay').classList.contains('hidden') && !$('rdpPassword').value && typeof password === 'string') $('rdpPassword').value = password;
    }).catch(() => { if (rdpCredentialGeneration === credentialGeneration && rdpSession.conn === selected) $('rdpFormError').textContent = 'Не удалось получить сохранённый пароль; введите его вручную.'; });
    } else if (conn.has_secret) $('rdpFormError').textContent = 'Для сохранённого пароля подключитесь к серверу по HTTPS или введите пароль вручную.';
  })();
}
$('rdpForget').addEventListener('click', async () => {
  const selected = rdpSession.conn, scope = window.personalCredentialScope(selected); if (!scope) return;
  const generation = ++rdpCredentialGeneration;
  try { await window.rdpManager.localCredentials.remove(scope); if (rdpSession.conn === selected && generation === rdpCredentialGeneration) { $('rdpPassword').value = ''; $('rdpRemember').checked = false; toast('Локальные данные удалены'); } } catch (error) { if (rdpSession.conn === selected && generation === rdpCredentialGeneration) $('rdpFormError').textContent = error.message; }
});

function teardownRdpSession() {
  rdpSession.audit?.ended(); rdpSession.audit = null;
  rdpLayoutFocusToken++;
  window.rdpManager?.rdpLayoutFocus?.(false, rdpLayoutFocusToken);
  releaseRdpKeys();
  rdpConnectionAttempt++;
  $('rdpConnectBtn').disabled = false;
  const s = rdpSession.session;
  rdpSession.session = null;
  rdpSession.lastSizeW = 0;
  rdpSession.lastSizeH = 0;
  stopRdpClipboardSync();
  rdpFileTransfer?.reset();
  rdpFileTransfer = null;
  void window.rdpManager?.fileTransfer?.resetSelectedFiles?.().catch(() => {});
  $('rdpFileSend').disabled = true;
  $('rdpFileReceive').disabled = true;
  $('rdpFileSend').classList.remove('hidden');
  $('rdpFileReceive').classList.remove('hidden');
  if (s) { try { s.shutdown(); } catch { /* уже завершена */ } }
  $('rdpDisconnectBtn').disabled = true;
}

function closeEmbeddedRdp() {
  rdpCredentialGeneration++;
  $('rdpPassword').value = '';
  rdpSession.conn = null;
  teardownRdpSession();
  const canvas = $('rdpCanvas');
  const ctx = canvas.getContext('2d');
  if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
  $('rdpOverlay').classList.add('hidden');
}

/**
 * Размер десктопа: всё доступное пространство под канвой (внутри .rdp-body),
 * чётные значения, разумные пределы (RDP). Вызывается при подключении и при изменении окна.
 */
function rdpAvailableSize() {
  const body = document.querySelector('.rdp-body');
  const rect = body ? body.getBoundingClientRect() : { width: 0, height: 0 };
  const even = (n) => Math.max(2, Math.floor(n / 2) * 2);
  const width = Math.min(4096, Math.max(640, even(rect.width || window.innerWidth)));
  const height = Math.min(2160, Math.max(480, even(rect.height || (window.innerHeight - 46))));
  return { width, height };
}

/** Попросить удалённый рабочий стол сменить разрешение (display control). */
function requestRdpResize(force) {
  const session = rdpSession.session;
  if (!session) return;
  const { width, height } = rdpAvailableSize();
  if (!force && width === rdpSession.lastSizeW && height === rdpSession.lastSizeH) return;
  try {
    session.resize(width, height);
    const canvas = $('rdpCanvas');
    canvas.width = width;
    canvas.height = height;
    rdpSession.lastSizeW = width;
    rdpSession.lastSizeH = height;
    setRdpStatus(`Подключено · ${width}×${height}`, 'connected');
  } catch (err) {
    console.warn('RDP resize:', err);
  }
}

/** Следим за изменением размеров окна (с debounce). */
function attachRdpResizeOnce() {
  if (rdpSession.resizeAttached) return;
  rdpSession.resizeAttached = true;
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    if (!rdpSession.session) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => requestRdpResize(false), 250);
  });
}

/** Буфер обмена (текст): двусторонний, через IPC главного процесса при наличии мостика. */
const RDP_CLIPBOARD_POLL_MS = 800;
let rdpClipboardTimer = null;
let rdpClipboardSyncing = false;
let rdpClipboardForcePending = false;
let rdpClipboardGeneration = 0;
const rdpClipboardState = { ignoreLocal: null, lastPushed: null, suspendedText: null, localFiles: false, receiving: false, lastRich: null, ignoreRich: null, writingRemote: 0 };
let rdpFileTransfer = null;
const rdpVirtualOffers = new Map();
window.rdpManager?.fileTransfer?.onVirtualRead(async (request) => {
  const offer = rdpVirtualOffers.get(request.token);
  if (!offer) return; // Another session may own this OLE token.
  try {
    const bytes = await offer.read(request.index, request.position, request.size);
    await window.rdpManager.fileTransfer.virtualRespond({ token: request.token, requestId: request.requestId, bytes });
  } catch (error) {
    await window.rdpManager.fileTransfer.virtualRespond({ token: request.token, requestId: request.requestId, error: true }).catch(() => {});
  }
});

async function rdpReadLocalClipboard() {
  try {
    if (window.rdpManager?.readClipboard) return await window.rdpManager.readClipboard();
    const text = await navigator.clipboard?.readText?.();
    return typeof text === 'string' ? text : null;
  } catch (error) { console.warn('Не удалось прочитать буфер обмена:', error); return null; }
}

async function rdpWriteLocalClipboard(text) {
  try {
    if (window.rdpManager?.writeClipboard) { await window.rdpManager.writeClipboard(text); return; }
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return; }
    // Запасной путь без secure context (веб-панель по http://): временный textarea + execCommand
    const previousFocus = document.activeElement;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    try {
      if (!document.execCommand('copy')) throw new Error('Доступ к буферу обмена запрещён');
    } finally { ta.remove(); previousFocus?.focus(); }
  } catch (error) { console.warn('Не удалось записать буфер обмена:', error); throw error; }
}

async function rdpPushClipboardText(text) {
  const session = rdpSession.session;
  if (!session || !window.IronRDP) throw new Error('Сессия неактивна');
  const data = new window.IronRDP.ClipboardData();
  if (text) data.addText('text/plain', text);
  await session.onClipboardPaste(data);
  rdpClipboardState.lastPushed = text;
  console.log(`[rdp] буфер: отправлено удалённому ${text ? `${text.length} симв.` : '(пусто)'}`);
}

/** Synchronize immediately after connection, and periodically afterwards. */
function startRdpClipboardSync() {
  stopRdpClipboardSync();
  rdpClipboardState.lastPushed = null;
  void syncRdpClipboard(true);
  rdpClipboardTimer = setInterval(() => { void syncRdpClipboard(); }, RDP_CLIPBOARD_POLL_MS);
}

async function syncRdpClipboard(force = false) {
    if (!rdpSession.session || rdpClipboardState.receiving || rdpClipboardState.writingRemote) return;
    if (rdpClipboardSyncing) { rdpClipboardForcePending ||= force; return; }
    const generation = rdpClipboardGeneration;
    const session = rdpSession.session;
    const isCurrent = () => generation === rdpClipboardGeneration && session === rdpSession.session;
    rdpClipboardSyncing = true;
    try {
      if (window.rdpManager?.fileTransfer) {
        const bridge = window.rdpManager.fileTransfer;
        if (await bridge.virtualActive()) return;
        if (!isCurrent()) return;
        const snapshot = await bridge.clipboardFiles();
        if (!isCurrent() || !rdpFileTransfer || rdpClipboardState.receiving || rdpClipboardState.writingRemote) return;
        rdpClipboardState.localFiles = Boolean(snapshot);
        if (snapshot) {
          if (!snapshot.unchanged && snapshot.files.length) {
            const files = snapshot.files.map((file) => ({
              ...file,
              slice(start, end) {
                return { arrayBuffer: async () => {
                  const bytes = await bridge.readClipboardFile(file.id, start, end - start);
                  return new Uint8Array(bytes).buffer;
                } };
              },
            }));
            try { rdpFileTransfer.offer(files); }
            catch (error) { await bridge.resetClipboardFiles(); throw error; }
          } else if (snapshot.unchanged && force) {
            rdpFileTransfer.reoffer();
          }
          return;
        }
      }
      if (window.rdpManager?.fileTransfer?.readRich) {
        const rich = await window.rdpManager.fileTransfer.readRich();
        if (!isCurrent() || rdpClipboardState.receiving || rdpClipboardState.writingRemote) return;
        if (rich.signature === rdpClipboardState.ignoreRich) {
          rdpClipboardState.ignoreRich = null;
          rdpClipboardState.lastRich = rich.signature;
          return;
        }
        if (!force && rich.signature === rdpClipboardState.lastRich) return;
        const data = new window.IronRDP.ClipboardData();
        for (const entry of rich.entries) {
          if (entry.type === 'image/png') data.addBinary(entry.type, new Uint8Array(entry.value));
          else data.addText(entry.type, entry.value);
        }
        await session.onClipboardPaste(data);
        if (isCurrent()) rdpClipboardState.lastRich = rich.signature;
        return;
      }
      const text = await rdpReadLocalClipboard();
      if (!isCurrent() || text === null) return;
      if (rdpClipboardState.suspendedText !== null) {
        if (text === rdpClipboardState.suspendedText) return;
        rdpClipboardState.suspendedText = null;
      }
      if (text === rdpClipboardState.ignoreLocal) {
        // Мы сами записали этот текст из remote — в remote не отправляем
        rdpClipboardState.ignoreLocal = null;
        rdpClipboardState.lastPushed = text;
        return;
      }
      if (!force && text === rdpClipboardState.lastPushed) return;
      await rdpPushClipboardText(text ?? '');
    } catch (err) {
      // Важно: lastPushed не обновляем — содержимое будет отправлено на следующей итерации
      console.warn('Clipboard (local→remote):', err);
    } finally {
      if (generation === rdpClipboardGeneration) {
        rdpClipboardSyncing = false;
        if (rdpClipboardForcePending) {
          rdpClipboardForcePending = false;
          void syncRdpClipboard(true);
        }
      }
    }
}

function stopRdpClipboardSync() {
  rdpClipboardGeneration++;
  rdpClipboardForcePending = false;
  if (rdpClipboardTimer) { clearInterval(rdpClipboardTimer); rdpClipboardTimer = null; }
  rdpClipboardSyncing = false;
  rdpClipboardState.ignoreLocal = null;
  rdpClipboardState.lastPushed = null;
  rdpClipboardState.suspendedText = null;
  rdpClipboardState.localFiles = false;
  rdpClipboardState.receiving = false;
  rdpClipboardState.lastRich = null;
  rdpClipboardState.ignoreRich = null;
  rdpClipboardState.writingRemote = 0;
  window.rdpManager?.fileTransfer?.resetClipboardFiles().catch(() => {});
}

/** Буфер обмена: remote ↔ local (текст). Локальный буфер поллим, пока сессия активна. */
function setupRdpClipboard(builder, isCurrent = () => true) {
  builder.remoteClipboardChangedCallback(async (clipboardData) => {
    if (!isCurrent()) return;
    try {
      if (!clipboardData || clipboardData.isEmpty()) return;
      const entries = clipboardData.items().map((item) => ({ type: item.mimeType(), value: item.value() }))
        .filter((item) => ['text/plain', 'text/html', 'image/png'].includes(item.type));
      if (!entries.length) return;
      if (window.rdpManager?.fileTransfer?.writeRich) {
        // Multiple remote updates may overlap. A completed older write must
        // not resume local polling while another write is still in flight.
        const generation = rdpClipboardGeneration;
        rdpClipboardState.writingRemote++;
        try {
          const signature = await window.rdpManager.fileTransfer.writeRich(entries);
          if (isCurrent() && generation === rdpClipboardGeneration) rdpClipboardState.ignoreRich = signature;
        } finally {
          if (isCurrent() && generation === rdpClipboardGeneration) rdpClipboardState.writingRemote--;
        }
      } else {
        const text = entries.find((item) => item.type === 'text/plain')?.value;
        if (typeof text === 'string') {
          rdpClipboardState.ignoreLocal = text;
          try { await rdpWriteLocalClipboard(text); }
          catch (error) { rdpClipboardState.ignoreLocal = null; throw error; }
        }
      }
    } catch (err) {
      console.warn('Clipboard (remote→local):', err);
    }
  });

  // Канал CLIPRDR просит наш список форматов (при инициализации и далее, когда remote ждёт
  // наши данные) — пушим текущее содержимое локального буфера
  builder.forceClipboardUpdateCallback(() => { if (isCurrent()) void syncRdpClipboard(true); });
}

/** Клавиатура/мышь/колесо на canvas. Обработчики подключаются один раз. */
function attachRdpInputOnce() {
  if (rdpSession.inputAttached) return;
  rdpSession.inputAttached = true;

  const canvas = $('rdpCanvas');
  const applyTx = (build) => {
    const session = rdpSession.session;
    if (!session || !window.IronRDP) return;
    try {
      const tx = new window.IronRDP.InputTransaction();
      build(tx, window.IronRDP.DeviceEvent);
      session.applyInputs(tx);
    } catch (err) {
      console.warn('RDP input:', err);
    }
  };

  const pressedKeys = new Set();
  releaseRdpKeys = () => {
    if (!pressedKeys.size) return;
    applyTx((tx, DE) => { for (const code of pressedKeys) tx.addEvent(DE.keyReleased(code)); });
    pressedKeys.clear();
  };
  const updateLayoutFocus = () => {
    const active = Boolean(rdpSession.session && document.activeElement === canvas && document.hasFocus());
    rdpLayoutFocusToken++;
    window.rdpManager?.rdpLayoutFocus?.(active, rdpLayoutFocusToken);
  };
  canvas.addEventListener('focus', updateLayoutFocus);
  canvas.addEventListener('blur', () => { updateLayoutFocus(); releaseRdpKeys(); });
  window.addEventListener('focus', updateLayoutFocus);
  window.addEventListener('blur', () => { updateLayoutFocus(); releaseRdpKeys(); });
  window.rdpManager?.onRdpLayoutSwitch?.((token) => {
    if (token !== rdpLayoutFocusToken || !rdpSession.session || document.activeElement !== canvas || !document.hasFocus()) return;
    // The OS consumed the second modifier locally. Send a complete, balanced
    // Alt+Shift chord independently of which modifier was pressed first.
    applyTx((tx, DE) => {
      tx.addEvent(DE.keyPressed(0x38));
      tx.addEvent(DE.keyPressed(0x2a));
      tx.addEvent(DE.keyReleased(0x2a));
      tx.addEvent(DE.keyReleased(0x38));
    });
    pressedKeys.delete(0x38);
    pressedKeys.delete(0x2a);
  });

  canvas.addEventListener('keydown', (e) => {
    const scancode = RDP_SCANCODE_MAP[e.code];
    if (scancode == null) return;
    e.preventDefault();
    pressedKeys.add(scancode);
    applyTx((tx, DE) => tx.addEvent(DE.keyPressed(scancode)));
  });
  canvas.addEventListener('keyup', (e) => {
    const scancode = RDP_SCANCODE_MAP[e.code];
    if (scancode == null) return;
    e.preventDefault();
    pressedKeys.delete(scancode);
    applyTx((tx, DE) => tx.addEvent(DE.keyReleased(scancode)));
  });
  canvas.addEventListener('mousemove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const x = Math.round((e.clientX - rect.left) * scaleX);
    const y = Math.round((e.clientY - rect.top) * scaleY);
    applyTx((tx, DE) => tx.addEvent(DE.mouseMove(x, y)));
  });
  canvas.addEventListener('mousedown', (e) => {
    e.preventDefault();
    canvas.focus();
    applyTx((tx, DE) => tx.addEvent(DE.mouseButtonPressed(e.button)));
  });
  canvas.addEventListener('mouseup', (e) => {
    e.preventDefault();
    applyTx((tx, DE) => tx.addEvent(DE.mouseButtonReleased(e.button)));
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const amount = (e.deltaY !== 0 ? (e.deltaY > 0 ? -1 : 1) : 0);
    applyTx((tx, DE) => {
      if (e.deltaY !== 0) tx.addEvent(DE.wheelRotations(true, amount, 1));
      if (e.deltaX !== 0) tx.addEvent(DE.wheelRotations(false, e.deltaX > 0 ? -1 : 1, 1));
    });
  }, { passive: false });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
}

async function startEmbeddedRdp() {
  rdpCredentialGeneration++; // Do not insert a late saved password into an active/new attempt.
  const conn = rdpSession.conn;
  if (!conn) return;
  let credentials;
  try { credentials = window.rdpCredentials($('rdpUsername').value, $('rdpDomain').value); }
  catch (error) { $('rdpFormError').textContent = error.message; return; }
  const username = credentials.username;
  const password = $('rdpPassword').value;
  const localScope = window.personalCredentialScope(conn);
  const rememberCredentials = $('rdpRemember').checked;
  const localValue = { username: $('rdpUsername').value, domain: $('rdpDomain').value, password };
  const formError = $('rdpFormError');
  formError.textContent = '';
  if (!password) { formError.textContent = 'Введите пароль'; return; }
  if (!state.token) { formError.textContent = 'Сессия истекла — войдите снова'; return; }
  if (!window.IronRDP) {
    formError.textContent = 'Встроенный RDP не собран: отсутствует vendor/ironrdp/bundle.js (npm run build:ironrdp --workspace client).';
    return;
  }

  rdpSession.audit = window.connectionAudit.start(conn, credentials.qualifiedUsername);
  const attempt = ++rdpConnectionAttempt;
  const isCurrentAttempt = () => attempt === rdpConnectionAttempt;
  const connectBtn = $('rdpConnectBtn');
  connectBtn.disabled = true;
  const destination = rdpConnAddress(conn);

  // Предполетная проверка версии сервера (/ws/rdp есть только в v1.3.0+)
  const preflightProblem = await rdpPreflight();
  if (!isCurrentAttempt()) return;
  if (preflightProblem) {
    rdpSession.audit?.failed(); rdpSession.audit = null;
    formError.textContent = preflightProblem;
    setRdpStatus('Сервер слишком старый', 'error');
    connectBtn.disabled = false;
    return;
  }
  console.log(`[rdp] шлюз: ${rdpGatewayBase()}, цель: ${destination}`);

  try {
    const certificateVerified = await window.verifyRdpCertificate({
      connectionId:conn.id, request:api, prompt:window.confirmAction, isCurrent:isCurrentAttempt,
    });
    if (!certificateVerified) return;
    const IronRDP = window.IronRDP;
    await IronRDP.init();
    if (!isCurrentAttempt()) return;
    try { IronRDP.setup('info'); } catch { /* логирование не критично */ }

    // Размер десктопа: всё доступное пространство .rdp-body, чётные значения
    const { width, height } = rdpAvailableSize();

    const canvas = $('rdpCanvas');
    canvas.width = width;
    canvas.height = height;

    const enableCredssp = new IronRDP.Extension('enable_credssp', true);
    const enableDisplayControl = new IronRDP.Extension('display_control', true);
    const builder = new IronRDP.SessionBuilder();
    builder.username(username);
    if (credentials.domain) builder.serverDomain(credentials.domain);
    builder.password(password);
    builder.destination(destination);
    builder.authToken('none');
    builder.desktopSize(new IronRDP.DesktopSize(width, height));
    builder.renderCanvas(canvas);
    builder.extension(enableCredssp);
    builder.extension(enableDisplayControl);
    builder.setCursorStyleCallbackContext(canvas);
    builder.setCursorStyleCallback((style) => { canvas.style.cursor = style || 'default'; });
    setupRdpClipboard(builder, isCurrentAttempt);
    const useVirtualClipboard = Boolean(await window.rdpManager?.fileTransfer?.virtualAvailable());
    if (!isCurrentAttempt()) return;
    let virtualClipboardToken = null;
    const virtualClipboard = useVirtualClipboard ? {
      async publish(offer) {
        const token = await window.rdpManager.fileTransfer.virtualPublish(offer.files);
        if (!isCurrentAttempt()) {
          await window.rdpManager.fileTransfer.virtualClear(token);
          throw new Error('Сессия RDP завершена.');
        }
        if (virtualClipboardToken) rdpVirtualOffers.delete(virtualClipboardToken);
        virtualClipboardToken = token;
        rdpVirtualOffers.set(token, offer);
        try { await window.rdpManager.fileTransfer.virtualActivate(token); }
        catch (error) { rdpVirtualOffers.delete(token); throw error; }
      },
      async clear() {
        const token = virtualClipboardToken;
        virtualClipboardToken = null;
        if (!token) return;
        rdpVirtualOffers.delete(token);
        await window.rdpManager.fileTransfer.virtualClear(token);
      },
    } : null;
    rdpFileTransfer = window.createRdpFileTransfer({
      getSession: () => rdpSession.session,
      Extension: IronRDP.Extension,
      onStatus: (message) => { if (isCurrentAttempt() && message.startsWith('Ошибка')) toast(message, true); },
      onRemoteFiles: (receiving) => {
        if (!isCurrentAttempt()) return;
        rdpClipboardState.receiving = receiving;
        rdpClipboardState.suspendedText = window.rdpManager?.fileTransfer ? null : (rdpClipboardState.lastPushed ?? '');
        const transfer = rdpFileTransfer;
        if (!window.rdpManager?.fileTransfer) rdpReadLocalClipboard().then((text) => {
          if (rdpFileTransfer === transfer) rdpClipboardState.suspendedText = text ?? '';
        });
      },
      virtualClipboard,
      clipboardReceiver: window.rdpManager?.fileTransfer ? {
        begin: (files) => window.rdpManager.fileTransfer.receiveBegin(files),
        open: (id, index) => window.rdpManager.fileTransfer.receiveOpen(id, index),
        write: (id, index, chunk) => window.rdpManager.fileTransfer.receiveWrite(id, index, chunk),
        close: (id, index) => window.rdpManager.fileTransfer.receiveClose(id, index),
        commit: (id) => window.rdpManager.fileTransfer.receiveCommit(id),
        cancel: (id) => window.rdpManager.fileTransfer.receiveCancel(id),
      } : null,
      onClipboardFinished: async (success) => {
        if (!isCurrentAttempt()) return;
        if (useVirtualClipboard && !success) {
          $('rdpFileSend').classList.remove('hidden');
          $('rdpFileReceive').classList.remove('hidden');
        }
        if (success && !useVirtualClipboard) {
          // Mark the staged files as already seen, to avoid echoing them back to RDP.
          try { await window.rdpManager.fileTransfer.clipboardFiles(); } catch (error) { console.warn('Clipboard:', error); }
        }
        if (isCurrentAttempt()) rdpClipboardState.receiving = false;
      },
      openFile: async (name) => {
        if (window.rdpManager?.fileTransfer) {
          const file = window.rdpManager.fileTransfer;
          const id = await file.begin(name);
          return { write: (chunk) => file.write(id, chunk), close: () => file.finish(id), abort: () => file.cancel(id) };
        }
        throw new Error('Потоковое сохранение файлов доступно только в десктоп-клиенте.');
      },
    });
    rdpFileTransfer.setup(builder);

    showRdpForm(false);
    setRdpStatus('Подключение…', 'connecting');
    $('rdpScreenHint').classList.remove('hidden');
    $('rdpScreenHint').textContent = `Подключение к ${destination}…`;

    // Fetch immediately before connecting, so initialization does not consume its TTL.
    const ticket = await api('/rdp/ticket', { method: 'POST', body: { connection_id: conn.id }, noStore: true });
    if (!isCurrentAttempt()) return;
    builder.proxyAddress(rdpGatewayUrl(ticket.ticket));
    const session = await builder.connect();
    if (!isCurrentAttempt()) { try { session.shutdown(); } catch { /* already closed */ } return; }
    rdpSession.session = session;
    rdpSession.audit?.connected();
    if (localScope) {
      const save = rememberCredentials ? window.rdpManager.localCredentials.put(localScope, localValue) : window.rdpManager.localCredentials.remove(localScope);
      void save.catch((error) => toast(`Не удалось сохранить локальные данные: ${error.message}`, true));
    }

    const ds = session.desktopSize();
    canvas.width = ds.width;
    canvas.height = ds.height;
    rdpSession.lastSizeW = ds.width;
    rdpSession.lastSizeH = ds.height;

    attachRdpInputOnce();
    attachRdpResizeOnce();
    startRdpClipboardSync();
    $('rdpPassword').value = '';
    $('rdpDisconnectBtn').disabled = false;
    $('rdpFileSend').classList.toggle('hidden', useVirtualClipboard);
    $('rdpFileReceive').classList.toggle('hidden', useVirtualClipboard);
    $('rdpFileSend').disabled = false;
    $('rdpFileReceive').disabled = false;
    setRdpStatus(`Подключено · ${ds.width}×${ds.height}`, 'connected');
    $('rdpScreenHint').classList.add('hidden');
    canvas.focus();
    session.run().then((info) => {
      if (rdpSession.session !== session) return;
      let reason = '';
      try { reason = info?.reason ? info.reason() : ''; } catch { /* ignore */ }
      teardownRdpSession();
      showRdpForm(true);
      setRdpStatus(reason ? `Сессия завершена (${reason})` : 'Сессия завершена', 'idle');
    }).catch((err) => {
      if (rdpSession.session !== session) return;
      teardownRdpSession();
      showRdpForm(true);
      $('rdpFormError').textContent = rdpErrorText(err);
      setRdpStatus('Ошибка сессии', 'error');
    });
  } catch (err) {
    if (!isCurrentAttempt()) return;
    rdpSession.audit?.failed(); rdpSession.audit = null;
    teardownRdpSession();
    showRdpForm(true);
    formError.textContent = rdpErrorText(err);
    setRdpStatus('Ошибка подключения', 'error');
  } finally {
    if (isCurrentAttempt()) connectBtn.disabled = false;
  }
}

// Chromium's native input dialog cannot be cancelled reliably on lock. The
// desktop client uses a main-process picker; browser development retains input.
if (window.rdpManager) $('rdpFileInput').disabled = true;
const chooseRdpFiles = window.rdpManager?.fileTransfer?.chooseFiles && window.rdpManager?.fileTransfer?.readSelectedFile && window.rdpManager?.lockInteraction && window.createRdpSelectedFilePicker
  ? window.createRdpSelectedFilePicker({
    bridge:window.rdpManager.fileTransfer, lockInteraction:window.rdpManager.lockInteraction,
    getActive:()=>({attempt:rdpConnectionAttempt,session:rdpSession.session,transfer:rdpFileTransfer}),
    readClipboard:rdpReadLocalClipboard,
    onSelected:(active,files,text)=>{active.transfer.offer(files);rdpClipboardState.suspendedText=text;},
    onError:error=>toast(error.message,true),
  }) : null;
$('rdpFileSend').addEventListener('click', () => {
  if (chooseRdpFiles) void chooseRdpFiles();
  else if (!window.rdpManager) $('rdpFileInput').click();
  else toast('Безопасный выбор файлов недоступен.',true);
});
$('rdpFileInput').addEventListener('change', async (event) => {
  try {
    const localText = await rdpReadLocalClipboard();
    rdpFileTransfer.offer(event.target.files);
    rdpClipboardState.suspendedText = localText;
  } catch (error) { toast(error.message, true); }
  event.target.value = '';
});
$('rdpFileReceive').addEventListener('click', async () => {
  const button = $('rdpFileReceive');
  button.disabled = true;
  try { await rdpFileTransfer.download(); }
  catch (error) { toast(error.message, true); }
  finally { button.disabled = !rdpSession.session; }
});

$('rdpConnectForm').addEventListener('submit', (e) => { e.preventDefault(); startEmbeddedRdp(); });
$('rdpDisconnectBtn').addEventListener('click', () => {
  teardownRdpSession();
  showRdpForm(true);
  setRdpStatus('Отключено', 'idle');
});
$('rdpCloseBtn').addEventListener('click', closeEmbeddedRdp);
$('rdpOverlay').addEventListener('keydown', (e) => {
  // Esc закрывает окно только вне canvas — при фокусе canvas Esc уходит в удалённый сеанс
  if (e.key === 'Escape' && e.target !== $('rdpCanvas')) closeEmbeddedRdp();
});
$('rdpFillBtn').addEventListener('click', () => {
  $('rdpScreenWrap').classList.toggle('fill');
});
$('rdpExternalBtn').addEventListener('click', () => {
  const conn = rdpSession.conn;
  if (!conn) return;
  if (window.rdpManager?.launch) {
    let username;
    try { username = window.rdpCredentials($('rdpUsername').value, $('rdpDomain').value).qualifiedUsername; }
    catch (error) { toast(error.message, true); return; }
    const audit = window.connectionAudit.start(conn, username);
    window.rdpManager.launch({ type: 'rdp', name: conn.name, address: conn.address, port: conn.port, username })
      .then((r) => { if (r.ok) audit?.unknown(); else audit?.failed(); toast(r.message, !r.ok); }).catch(() => { audit?.failed(); toast('Не удалось запустить подключение.', true); });
  } else {
    toast('Внешний запуск доступен в десктоп-приложении', true);
  }
});

/** Запуск подключения: RDP — во встроенном окне (как в RDM); AnyDesk/RustDesk — нативными обработчиками */
async function launchConnection(conn, btn) {
  if (conn.type === 'rdp') {
    openEmbeddedRdp(conn);
    return;
  }
  if (conn.type === 'rustdesk') {
    window.openEmbeddedRustDesk(conn);
    return;
  }
  if (conn.type === 'web') {
    if (!window.rdpManager?.webApp) { toast('Встроенные веб-приложения доступны только в десктоп-клиенте.', true); return; }
    window.openEmbeddedWeb(conn, async () => {
      if (!window.canSendConnectionSecret(state.serverUrl)) throw new Error('Для сохранённого пароля требуется HTTPS.');
      return (await api('/connections/' + conn.id + '/secret', { noStore: true })).password;
    });
    return;
  }
  if (conn.type === 'ssh' || conn.type === 'sftp') {
    if (!window.rdpManager?.ssh) { toast('SSH/SFTP доступен только в десктоп-клиенте.', true); return; }
    window.openEmbeddedSsh(conn, async () => {
      if (!window.canSendConnectionSecret(state.serverUrl)) throw new Error('Для сохранённого пароля требуется HTTPS.');
      return (await api('/connections/' + conn.id + '/secret', { noStore: true })).password;
    });
    return;
  }
  if (window.rdpManager?.launch) {
    btn.disabled = true;
    const audit = window.connectionAudit.start(conn);
    try { const result = await window.rdpManager.launch({ type: conn.type, name: conn.name, address: conn.address, port: conn.port, username: conn.username });
      if (result.ok) audit?.unknown(); else audit?.failed(); toast(result.message, !result.ok);
    } catch { audit?.failed(); toast('Не удалось запустить подключение.', true); } finally { btn.disabled = false; }
    return;
  }
  // Режим браузера: AnyDesk/RustDesk открываются по protocol handler
  const id = String(conn.address || '').replace(/\s+/g, '');
  if (conn.type === 'anydesk') { window.connectionAudit.start(conn)?.unknown(); window.location.href = 'anydesk:' + id; toast('Передаю AnyDesk системному обработчику…'); }
  else if (conn.type === 'rustdesk') { window.connectionAudit.start(conn)?.unknown(); window.location.href = 'rustdesk://' + id; toast('Передаю RustDesk системному обработчику…'); }
  else toast(`Неизвестный тип подключения: ${conn.type}`, true);
}

$('connectionsGrid').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const card = btn.closest('.conn-card');
  const conn = state.connections.find((c) => c.id === Number(card.dataset.id));
  if (!conn) return;

  const action = btn.dataset.action;
  if (action === 'launch') {
    await launchConnection(conn, btn);
  } else if (action === 'edit') {
    openConnectionModal(conn);
  } else if (action === 'delete') {
    if (!await confirmCurrentAction(`Удалить подключение «${conn.name}»?`) || !state.connections.includes(conn)) return;
    try { await api('/connections/' + conn.id, { method: 'DELETE' }); toast('Подключение удалено'); loadConnections(); }
    catch (err) { toast(err.message, true); }
  }
});

$('connSearch').addEventListener('input', debounce(loadConnections));
$('connCategory').addEventListener('change', loadConnections);
$('connTag').addEventListener('change', loadConnections);
$('typePills').addEventListener('click', (e) => {
  const pill = e.target.closest('.pill');
  if (!pill) return;
  state.typeFilter = pill.dataset.type;
  document.querySelectorAll('#typePills .pill').forEach((p) => p.classList.toggle('active', p === pill));
  loadConnections();
});

/* ---------- Модалка подключения ---------- */
function openConnectionModal(conn) {
  const isEdit = !!conn;
  const c = conn || { type: 'rdp', name: '', address: '', port: 3389, category: '', tags: '', username: '', description: '' };
  const catOptions = state.meta.categories.map((x) => `<option value="${esc(x.category)}"></option>`).join('');
  openModal(isEdit ? 'Редактировать подключение' : 'Новое подключение', `
    <label>Тип *</label>
    <select id="fType">
      <option value="rdp" ${c.type === 'rdp' ? 'selected' : ''}>RDP (mstsc / FreeRDP)</option>
      <option value="anydesk" ${c.type === 'anydesk' ? 'selected' : ''}>AnyDesk (ID, напр. 123 456 789)</option>
      <option value="rustdesk" ${c.type === 'rustdesk' ? 'selected' : ''}>RustDesk (ID)</option>
      <option value="ssh" ${c.type === 'ssh' ? 'selected' : ''}>SSH (терминал)</option>
      <option value="sftp" ${c.type === 'sftp' ? 'selected' : ''}>SFTP (файлы)</option>
      <option value="web" ${c.type === 'web' ? 'selected' : ''}>Веб-приложение (HTTPS)</option>
    </select>
    <div id="fRustDeskConfig" class="hidden">
      <label for="fRustDeskServer">Сервер ID RustDesk *</label>
      <input id="fRustDeskServer" value="${esc(c.rustdesk_server || '')}" placeholder="IP или имя сервера" spellcheck="false" />
      <label for="fRustDeskKey">Публичный ключ сервера RustDesk *</label>
      <input id="fRustDeskKey" value="${esc(c.rustdesk_key || '')}" placeholder="id_ed25519.pub" spellcheck="false" />
    </div>
    <label>Название *</label>
    <input id="fName" value="${esc(c.name)}" placeholder="Сервер 1С, ПК бухгалтера…" />
    <div class="form-row">
      <div>
        <label>Адрес / ID *</label>
        <input id="fAddress" value="${esc(c.address)}" placeholder="192.168.0.11 или 123 456 789" spellcheck="false" />
      </div>
      <div id="fPortWrap">
        <label id="fPortLabel">Порт</label>
        <input id="fPort" type="number" min="1" max="65535" value="${c.port ?? (c.type === 'ssh' || c.type === 'sftp' ? 22 : 3389)}" />
      </div>
    </div>
    <div class="form-row">
      <div>
        <label>Категория</label>
        <input id="fCategory" list="categoryList" value="${esc(c.category)}" placeholder="Серверы, Рабочие станции…" />
        <datalist id="categoryList">${catOptions}</datalist>
      </div>
      <div>
        <label>Теги (через запятую)</label>
        <input id="fTags" value="${esc(c.tags)}" placeholder="1c, бухгалтерия" />
      </div>
    </div>
    <label>Имя пользователя (необязательно)</label>
    <input id="fUsername" value="${esc(c.username)}" placeholder="administrator" autocomplete="off" spellcheck="false" />
    <div id="fDomainWrap" class="hidden">
      <label for="fDomain">Домен RDP (необязательно)</label>
      <input id="fDomain" value="${esc(c.domain || '')}" placeholder="DOMAIN" autocomplete="off" spellcheck="false" />
    </div>
    <div id="fSecretWrap" class="hidden">
      <label for="fPassword">Пароль подключения (необязательно)</label>
      <input id="fPassword" type="password" value="" placeholder="${c.has_secret ? 'Оставьте пустым, чтобы сохранить прежний' : 'Не сохраняется, если пусто'}" autocomplete="new-password" aria-describedby="fSharedSecretWarning" />
      ${c.has_secret ? '<label><input id="fClearPassword" type="checkbox" /> Удалить сохранённый пароль</label>' : ''}
      <div id="fSharedSecretWarning" class="shared-secret-warning"><strong>Общий серверный пароль.</strong> Все активные пользователи после смены начального пароля могут получить его, в том числе через API. Не сохраняйте здесь личный пароль. Это не локальные личные данные RDP/RustDesk.</div>
      <p class="muted tiny">Сохранение и получение общего пароля доступны только по HTTPS или непосредственно с этого компьютера.</p>
    </div>
    <label>Описание</label>
    <input id="fDescription" value="${esc(c.description)}" placeholder="Краткое пояснение для коллег" />
  `, [
    { label: 'Отмена', class: 'btn-ghost', onClick: closeModal },
    {
      label: isEdit ? 'Сохранить' : 'Создать', class: 'btn-primary',
      onClick: async () => {
        const payload = {
          type: $('fType').value,
          name: $('fName').value.trim(),
          address: $('fAddress').value.trim(),
          port: ['rdp', 'ssh', 'sftp'].includes($('fType').value) ? Number($('fPort').value) || ($('fType').value === 'rdp' ? 3389 : 22) : null,
          category: $('fCategory').value.trim() || 'Общее',
          tags: $('fTags').value.trim(),
          username: $('fUsername').value.trim(),
          domain: $('fType').value === 'rdp' ? $('fDomain').value.trim() : '',
          description: $('fDescription').value.trim(),
          rustdesk_server: $('fType').value === 'rustdesk' ? $('fRustDeskServer').value.trim() : '',
          rustdesk_key: $('fType').value === 'rustdesk' ? $('fRustDeskKey').value.trim() : '',
        };
        const newPassword = ['rdp', 'ssh', 'sftp', 'web'].includes(payload.type) ? $('fPassword').value : '';
        const clearPassword = ['rdp', 'ssh', 'sftp', 'web'].includes(payload.type) && Boolean($('fClearPassword')?.checked);
        if (newPassword && clearPassword) { toast('Укажите новый пароль или выберите удаление, но не оба действия.', true); return; }
        if (isEdit && c.has_secret && !newPassword && !clearPassword && ['type', 'address', 'username', 'domain'].some((key) => (c[key] || '') !== (payload[key] || '')) && !await confirmCurrentAction('Адрес, тип или учётная запись изменились. Сохранённый пароль будет удалён. Продолжить?')) return;
        if ((newPassword || clearPassword) && !window.canSendConnectionSecret(state.serverUrl)) { toast('Для хранения пароля подключитесь к серверу по HTTPS.', true); return; }
        try {
          if (payload.type === 'rustdesk') window.RustDeskConfig.directRustDeskConfig({ server: payload.rustdesk_server, publicKey: payload.rustdesk_key });
          const result = isEdit ? await api('/connections/' + c.id, { method: 'PUT', body: payload }) : await api('/connections', { method: 'POST', body: payload });
          const id = isEdit ? c.id : result.connection.id;
          if (newPassword || clearPassword) {
            try {
              if (newPassword) await api('/connections/' + id + '/secret', { method: 'PUT', body: { password: newPassword }, noStore: true });
              else await api('/connections/' + id + '/secret', { method: 'DELETE', noStore: true });
            } catch (error) {
              closeModal(); loadConnections();
              toast(`Карточка сохранена, но пароль не изменён: ${error.message}`, true);
              return;
            }
          }
          closeModal();
          toast(isEdit ? 'Подключение сохранено' : 'Подключение создано');
          loadConnections();
        } catch (err) { toast(err.message, true); }
      },
    },
  ]);

  const syncPortVisibility = () => {
    $('fPortWrap').style.visibility = ['rdp', 'ssh', 'sftp'].includes($('fType').value) ? 'visible' : 'hidden';
    $('fPortLabel').textContent = $('fType').value === 'rdp' ? 'Порт RDP' : 'Порт SSH';
    $('fRustDeskConfig').classList.toggle('hidden', $('fType').value !== 'rustdesk');
    $('fDomainWrap').classList.toggle('hidden', $('fType').value !== 'rdp');
    $('fSecretWrap').classList.toggle('hidden', !['rdp', 'ssh', 'sftp', 'web'].includes($('fType').value));
  };
  let previousType = $('fType').value;
  $('fType').addEventListener('change', () => {
    const next = $('fType').value;
    if ((next === 'rdp' && previousType !== 'rdp') || (['ssh', 'sftp'].includes(next) && !['ssh', 'sftp'].includes(previousType))) $('fPort').value = next === 'rdp' ? '3389' : '22';
    previousType = next; syncPortVisibility();
  });
  syncPortVisibility();
}

$('btnAddConnection').addEventListener('click', () => openConnectionModal(null));

/* ================= Документация ================= */
const docSearchDebounced = debounce(loadDocuments);
$('docSearch').addEventListener('input', docSearchDebounced);
$('docCategory').addEventListener('change', loadDocuments);

async function loadDocuments() {
  const params = new URLSearchParams();
  const search = $('docSearch').value.trim();
  const category = $('docCategory').value;
  if (search) params.set('search', search);
  if (category && category !== 'all') params.set('category', category);
  try {
    const { documents, categories } = await api('/documents?' + params.toString());
    state.docs = documents;
    const catSel = $('docCategory');
    const cur = catSel.value;
    catSel.innerHTML = '<option value="all">Все разделы</option>' +
      categories.map((c) => `<option value="${esc(c.category)}">${esc(c.category)} (${c.count})</option>`).join('');
    catSel.value = cur || 'all';
    renderDocsList();
  } catch (err) { toast(err.message, true); }
}

function renderDocsList() {
  const list = $('docsList');
  if (state.docs.length === 0) { list.innerHTML = '<div class="empty" style="padding:24px 8px">Документы не найдены</div>'; return; }
  list.innerHTML = state.docs.map((d) => `
    <button class="doc-item ${d.id === state.currentDocId ? 'active' : ''}" data-id="${d.id}">
      <strong>${esc(d.title)}</strong>
      <span>${esc(d.category)} · обновлён ${esc((d.updated_at || '').slice(0, 10))}</span>
    </button>`).join('');
}

$('docsList').addEventListener('click', (e) => {
  const item = e.target.closest('.doc-item');
  if (item) openDocument(Number(item.dataset.id));
});

async function openDocument(id) {
  try {
    const { document: doc } = await api('/documents/' + id);
    state.currentDocId = id;
    renderDocsList();
    $('docsReaderEmpty').classList.add('hidden');
    const article = $('docArticle');
    article.innerHTML = window.renderMarkdown(doc.content);
    article.dataset.docId = id;
    article.dataset.title = doc.title;
    article.dataset.category = doc.category;
    article.classList.remove('hidden');
    $('docActions').classList.toggle('hidden', !isAdmin());
    state.currentDoc = doc;
  } catch (err) { toast(err.message, true); }
}

function openDocumentModal(doc) {
  const isEdit = !!doc;
  const d = doc || { title: '', category: '', content: '' };
  const catOptions = [...new Set(state.docs.map((x) => x.category))].map((c) => `<option value="${esc(c)}"></option>`).join('');
  openModal(isEdit ? 'Редактировать документ' : 'Новый документ', `
    <label>Заголовок *</label>
    <input id="fDocTitle" value="${esc(d.title)}" placeholder="Как подключиться к 1С…" />
    <label>Раздел</label>
    <input id="fDocCategory" list="docCatList" value="${esc(d.category)}" placeholder="Инструкции, Регламенты…" />
    <datalist id="docCatList">${catOptions}</datalist>
    <label>Содержимое (Markdown: # заголовок, **жирный**, списки, \`код\`)</label>
    <textarea id="fDocContent" spellcheck="false" placeholder="# Заголовок&#10;&#10;Текст инструкции…">${esc(d.content)}</textarea>
  `, [
    { label: 'Отмена', class: 'btn-ghost', onClick: closeModal },
    {
      label: isEdit ? 'Сохранить' : 'Создать', class: 'btn-primary',
      onClick: async () => {
        const payload = { title: $('fDocTitle').value.trim(), category: $('fDocCategory').value.trim() || 'Общая', content: $('fDocContent').value };
        try {
          if (isEdit) await api('/documents/' + d.id, { method: 'PUT', body: payload });
          else await api('/documents', { method: 'POST', body: payload });
          closeModal();
          toast(isEdit ? 'Документ сохранён' : 'Документ создан');
          await loadDocuments();
          if (isEdit) openDocument(d.id);
        } catch (err) { toast(err.message, true); }
      },
    },
  ]);
}

$('btnAddDocument').addEventListener('click', () => openDocumentModal(null));
$('btnEditDoc').addEventListener('click', () => state.currentDoc && openDocumentModal(state.currentDoc));
$('btnDeleteDoc').addEventListener('click', async () => {
  if (!state.currentDoc) return;
  const doc = state.currentDoc;
  if (!await confirmCurrentAction(`Удалить документ «${doc.title}»?`) || state.currentDoc !== doc) return;
  try {
    await api('/documents/' + doc.id, { method: 'DELETE' });
    state.currentDoc = null; state.currentDocId = null;
    $('docArticle').classList.add('hidden'); $('docActions').classList.add('hidden'); $('docsReaderEmpty').classList.remove('hidden');
    toast('Документ удалён');
    loadDocuments();
  } catch (err) { toast(err.message, true); }
});
// ссылки из документа открываем в системном браузере
$('docArticle').addEventListener('click', (e) => {
  const a = e.target.closest('a[href^="http"]');
  if (a && window.rdpManager?.openExternal) { e.preventDefault(); window.rdpManager.openExternal(a.href); }
});

/* ================= Пользователи ================= */
async function loadUsers() {
  if (!isAdmin()) return;
  try {
    const { users } = await api('/users');
    $('usersTableBody').innerHTML = users.map((u) => `
      <tr>
        <td><strong>${esc(u.username)}</strong></td>
        <td>${esc(u.full_name || '—')}</td>
        <td><span class="badge ${esc(u.role)}">${u.role === 'admin' ? 'Администратор' : 'Сотрудник'}</span></td>
        <td>${u.disabled ? '<span class="badge off">Отключена</span>' : (u.must_change_password ? '<span class="muted">До смены пароля</span>' : '<span class="badge ok">Активна</span>')}</td>
        <td class="muted">${esc((u.created_at || '').slice(0, 10))}</td>
        <td>
          <div class="row-actions">
            <button class="btn-ghost" data-action="toggle-disable" data-id="${u.id}" data-disabled="${u.disabled ? '1' : '0'}">${u.disabled ? 'Включить' : 'Отключить'}</button>
            <button class="btn-ghost" data-action="reset-pass" data-id="${u.id}" data-username="${esc(u.username)}">Сброс пароля</button>
            <button class="btn-danger" data-action="delete-user" data-id="${u.id}" data-username="${esc(u.username)}">Удалить</button>
          </div>
        </td>
      </tr>`).join('');
  } catch (err) { toast(err.message, true); }
}

$('usersTableBody').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const { action, id, username } = btn.dataset;
  try {
    if (action === 'toggle-disable') {
      await api('/users/' + id, { method: 'PUT', body: { disabled: btn.dataset.disabled !== '1' } });
      toast('Готово'); loadUsers();
    } else if (action === 'reset-pass') {
      openResetPasswordModal(Number(id), username);
    } else if (action === 'delete-user') {
      if (!await confirmCurrentAction(`Удалить учётную запись «${username}»?`)) return;
      await api('/users/' + id, { method: 'DELETE' });
      toast('Учётная запись удалена'); loadUsers();
    }
  } catch (err) { toast(err.message, true); }
});

function openAddUserModal() {
  openModal('Новая учётная запись', `
    <label>Логин * (латиница, цифры, _ . @ -)</label>
    <input id="fNewLogin" autocomplete="off" spellcheck="false" placeholder="ivanov" />
    <label>ФИО</label>
    <input id="fNewName" placeholder="Иванов Иван Иванович" />
    <label>Роль</label>
    <select id="fNewRole"><option value="employee">Сотрудник</option><option value="admin">Администратор</option></select>
    <label>Временный пароль * (мин. 12 символов)</label>
    <input id="fNewPass" type="password" autocomplete="new-password" aria-describedby="fNewPassHint" />
    <p id="fNewPassHint" class="muted tiny" aria-live="polite"></p>
  `, [
    { label: 'Отмена', class: 'btn-ghost', onClick: closeModal },
    {
      label: 'Создать', class: 'btn-primary',
      onClick: async () => {
        try {
          await api('/users', { method: 'POST', body: { username: $('fNewLogin').value.trim(), full_name: $('fNewName').value.trim(), role: $('fNewRole').value, password: $('fNewPass').value } });
          closeModal(); toast('Учётная запись создана. Пароль нужно сменить при первом входе.'); loadUsers();
        } catch (err) { toast(err.message, true); }
      },
    },
  ]);
  window.passwordStrength.bind($('fNewPass'), $('fNewPassHint'));
}

function openResetPasswordModal(id, username) {
  openModal(`Сброс пароля — ${username}`, `
    <label>Новый временный пароль * (мин. 12 символов)</label>
    <input id="fResetPass" type="password" autocomplete="new-password" aria-describedby="fResetPassHint" />
    <p id="fResetPassHint" class="muted tiny" aria-live="polite"></p>
    <p class="muted" style="margin-top:8px;font-size:12px">Пользователь будет обязан сменить пароль при следующем входе.</p>
  `, [
    { label: 'Отмена', class: 'btn-ghost', onClick: closeModal },
    {
      label: 'Сбросить', class: 'btn-primary',
      onClick: async () => {
        try {
          await api(`/users/${id}/reset-password`, { method: 'POST', body: { password: $('fResetPass').value } });
          closeModal(); toast('Пароль сброшен'); loadUsers();
        } catch (err) { toast(err.message, true); }
      },
    },
  ]);
  window.passwordStrength.bind($('fResetPass'), $('fResetPassHint'));
}

$('btnAddUser').addEventListener('click', openAddUserModal);

/* ================= Профиль / смена пароля ================= */
$('btnChangePassword').addEventListener('click', async () => {
  const cur = $('curPassword').value, next = $('newPassword').value, next2 = $('newPassword2').value;
  if (Array.from(next).length < 12) return toast('Новый пароль — минимум 12 символов', true);
  if (next !== next2) return toast('Пароли не совпадают', true);
  const profileUser = state.user;
  const rememberedCurrent = remembered.pointer()?.sessionId === managedSession.sessionId();
  try {
    const result = await api('/change-password', { method: 'POST', body: { current_password: cur, new_password: next } });
    if (result.token) {
      const recovery = await recoveryGate.bind(state.serverUrl, result.token, next);
      if (state.user !== profileUser) return;
      if (!recovery.ok) { logout(); $('loginError').textContent = 'Пароль изменён, но безопасное восстановление недоступно. Войдите с новым паролем.'; return; }
      if (!recovery.cleared) toast('При следующем запуске может понадобиться пароль.', true);
      managedSession.replace(state.serverUrl, result);
      if (!await recoveryGate.activate(state.serverUrl, result.token)) { logout(); $('loginError').textContent = 'Пароль изменён, но защита сеанса недоступна. Войдите с новым паролем.'; return; }
      await saveRememberedLogin(state.user, result, rememberedCurrent);
      if (state.user !== profileUser) return;
    }
    $('curPassword').value = ''; $('newPassword').value = ''; $('newPassword2').value = '';
    if (state.user) { state.user.must_change_password = false; $('mustChangeBanner').classList.add('hidden'); }
    toast('Пароль изменён');
  } catch (err) { toast(err.message, true); }
});

/* ================= Обновления из GitHub Releases ================= */
const GH_REPO = 'ignatus4405-glitch/RDP_manager';
let currentVersion = null;
let updateReleaseUrl = `https://github.com/${GH_REPO}/releases/latest`;

function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

async function getCurrentVersion() {
  if (currentVersion) return currentVersion;
  try { currentVersion = window.rdpManager?.version ? await window.rdpManager.version() : 'dev'; } catch { currentVersion = 'dev'; }
  $('profVersion').textContent = 'v' + currentVersion;
  return currentVersion;
}

function openReleasePage() {
  if (window.rdpManager?.openExternal) window.rdpManager.openExternal(updateReleaseUrl);
  else window.open(updateReleaseUrl, '_blank', 'noopener');
}

function showUpdateBanner(mode, version, detail = '') {
  const ready = mode === 'ready';
  const downloading = mode === 'downloading';
  const message = ready ? `Версия ${version} загружена и готова к установке.`
    : downloading ? `Загрузка версии ${version || ''}${detail ? `: ${detail}%` : '…'}`
    : `Не удалось обновить автоматически: ${detail}. Можно скачать установщик.`;
  for (const [bannerId, textId, buttonId] of [
    ['updateBanner', 'updateBannerText', 'updateBannerBtn'],
    ['loginUpdateBanner', 'loginUpdateText', 'loginUpdateBtn'],
  ]) {
    const banner = $(bannerId);
    banner.className = `update-banner${ready ? ' ready' : downloading ? ' downloading' : ''}`;
    $(textId).textContent = message;
    const btn = $(buttonId);
    btn.textContent = ready ? 'Установить' : 'Открыть релиз';
    btn.onclick = ready ? installUpdate : openReleasePage;
  }
}

async function installUpdate() {
  try {
    const result = await window.rdpManager.updates.install();
    if (!result.ok && !result.cancelled) toast(result.message || 'Не удалось установить обновление.', true);
  } catch (error) { toast(`Не удалось установить обновление: ${error.message}`, true); }
}

function renderUpdateState(update) {
  if (!update?.supported) return;
  const status = $('updateStatus');
  if (update.phase === 'checking') status.textContent = 'Проверяю…';
  else if (update.phase === 'current') status.textContent = `У вас последняя версия (v${update.currentVersion})`;
  else if (update.phase === 'downloading') {
    status.textContent = `Загрузка версии ${update.version || ''}: ${update.progress || 0}%`;
    showUpdateBanner('downloading', update.version, update.progress);
  } else if (update.phase === 'ready') {
    status.textContent = `Версия ${update.version} готова к установке`;
    showUpdateBanner('ready', update.version);
  } else if (update.phase === 'error') {
    status.textContent = `Не удалось обновить: ${update.error}`;
    showUpdateBanner('error', '', update.error);
  }
}

if (window.rdpManager?.updates) {
  window.rdpManager.updates.onState(renderUpdateState);
  window.rdpManager.updates.state().then(renderUpdateState).catch(() => {});
}

$('btnCheckUpdates').addEventListener('click', async () => {
  const status = $('updateStatus');
  status.textContent = 'Проверяю…';
  try {
    const result = await window.rdpManager?.updates?.check?.();
    if (result?.supported) { renderUpdateState(result); return; }
    const res = await fetch(`https://api.github.com/repos/${GH_REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const release = await res.json();
    const current = await getCurrentVersion();
    const latest = String(release.tag_name || '').replace(/^v/, '');
    status.textContent = latest && compareVersions(latest, current) > 0
      ? `Доступна версия ${latest}. Откройте страницу релиза.`
      : `У вас последняя версия (v${current})`;
    if (latest && compareVersions(latest, current) > 0) showUpdateBanner('error', '', 'автоустановка недоступна в этом режиме');
  } catch (error) { status.textContent = 'Не удалось проверить: ' + error.message; }
});

getCurrentVersion();

/* ================= Автовход по сохранённой сессии ================= */
(async function restoreSession() {
  loginInProgress = true; $('btnLogin').disabled = true;
  try {
    let recovery;
    try { recovery = await recoveryGate.initialize(); }
    catch { recovery = {restoreAllowed:false}; }
    if (!recovery?.restoreAllowed) {
      managedSession.clear();
      sessionStorage.removeItem('rdp_session_username'); sessionStorage.removeItem('rdp_session_user_id');
      $('loginError').textContent = 'Для безопасности требуется вход с паролем.';
      return;
    }
    // sessionStorage can survive renderer reload; read it only after the
    // main-process recovery service has approved automatic restoration.
    state.token = sessionStorage.getItem('rdp_token') || null;
    const existingSessionId = sessionStorage.getItem('rdp_session_id');
    if (state.token && existingSessionId) managedSession.replace(state.serverUrl, {token:state.token, session_id:existingSessionId});
    const savedPointer = remembered.pointer();
    if (canRememberLogin && savedPointer && savedPointer.server === state.serverUrl) {
      try {
        await checkServerBeforeLogin(savedPointer.server);
        const saved = await remembered.take({server:savedPointer.server, sessionId:savedPointer.sessionId});
        if (!saved) throw new Error('Сохранённый сеанс отсутствует.');
        const response = await fetch(saved.scope.server + '/api/auth/refresh', {
          method:'POST', credentials:'omit', redirect:'error', cache:'no-store', signal:AbortSignal.timeout(8000),
          headers:{'Content-Type':'application/json'}, body:JSON.stringify({refresh_token:saved.refreshToken}),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || typeof data.token !== 'string' || typeof data.refresh_token !== 'string' || data.session_id !== saved.sessionId) throw new Error('Сохранённый сеанс истёк или был отозван.');
        const me = await fetch(saved.scope.server + '/api/me', {headers:{Authorization:'Bearer ' + data.token}, credentials:'omit', redirect:'error', cache:'no-store', signal:AbortSignal.timeout(8000)});
        const profile = await me.json().catch(() => ({}));
        if (!me.ok || profile.user?.id !== saved.scope.userId || profile.user?.username !== saved.scope.userName || profile.user?.must_change_password) throw new Error('Учётная запись сеанса изменилась.');
        const recoveryBinding = await recoveryGate.bind(saved.scope.server, data.token);
        if (!recoveryBinding.ok) throw new Error('Не удалось закрепить сеанс.');
        managedSession.replace(saved.scope.server, data); state.user = profile.user;
        sessionStorage.setItem('rdp_session_username', profile.user.username); sessionStorage.setItem('rdp_session_user_id', String(profile.user.id));
        if (!await recoveryGate.activate(saved.scope.server, data.token)) throw new Error('Не удалось включить защиту сеанса.');
        // Keep memory login even if the disk write fails; do not claim it is remembered.
        try { await remembered.save(saved.scope, data); }
        catch { toast('Не удалось обновить сохранённый вход. При следующем запуске понадобится пароль.', true); }
        $('rememberLogin').checked = true;
        await enterApp(); return;
      } catch {
        managedSession.clear(); state.user = null; void recoveryGate.endSession?.();
        $('loginError').textContent = 'Не удалось восстановить сохранённый вход. Войдите с паролем.';
        return;
      }
    }
    if (!state.token) return;
    try {
      const { user } = await api('/me');
      const recoveryBinding = await recoveryGate.bind(state.serverUrl, state.token);
      if (!recoveryBinding.ok) throw new Error('Не удалось закрепить сеанс.');
      state.user = user;
      if (!await recoveryGate.activate(state.serverUrl, state.token)) throw new Error('Не удалось включить защиту сеанса.');
      sessionStorage.setItem('rdp_session_username', user.username); sessionStorage.setItem('rdp_session_user_id', String(user.id));
      await enterApp();
    } catch {
      managedSession.clear(); state.user = null; void recoveryGate.endSession?.();
      toast('Не удалось связаться с сервером. Войдите снова.', true);
    }
  } finally { loginInProgress = false; $('btnLogin').disabled = false; }
})();

window.passwordStrength.bind($('requiredNewPassword'), $('requiredPasswordHint'));
window.passwordStrength.bind($('newPassword'), $('newPasswordHint'));

// Read-only background notification must not call api(): an expired token
// should not unexpectedly close active remote sessions during a silent poll.
async function pollLoginSecurityAlerts() {
  const node = $('loginSecurityAlert');
  const token = state.token, user = state.user;
  if (!token || user?.role !== 'admin' || user.must_change_password || $('appView').classList.contains('hidden')) { node.classList.add('hidden'); return; }
  try {
    const response = await fetch(state.serverUrl + '/api/security/login-alerts', { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('unavailable');
    const data = await response.json();
    if (state.token !== token || state.user !== user) return;
    if (!Number.isSafeInteger(data.failed) || !Number.isSafeInteger(data.blocked) || data.failed < 0 || data.blocked < 0 || data.windowMinutes !== 15) throw new Error('invalid');
    const summary = `Вход: за последние 15 минут — неудачных попыток: ${data.failed}, отклонено ограничителем: ${data.blocked}. Счётчик этого процесса сервера.`;
    const events = Array.isArray(data.events) ? data.events.slice(0, 100) : null;
    const safe = value => String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '�').slice(0, 100);
    const lines = events ? events.map(event => {
      const time = Number.isSafeInteger(event.at) && Number.isFinite(new Date(event.at).getTime()) ? new Date(event.at).toLocaleString() : 'время неизвестно';
      const kind = event.kind === 'blocked' ? 'отклонён ограничителем' : 'неудачный вход';
      return `${time} — ${kind} — логин: ${safe(event.username) || 'не указан'} — IP: ${safe(event.ip) || 'неизвестен'}`;
    }) : [];
    node.textContent = summary + (events ? (lines.length ? '\nПоследние попытки (до 100):\n' + lines.join('\n') : '') : '\nДетали попыток недоступны в этой версии сервера.');
    node.classList.toggle('hidden', data.failed === 0 && data.blocked === 0);
  } catch {
    if (state.token !== token || state.user !== user) return;
    node.textContent = 'Не удалось проверить оповещения о входе; проверьте соединение и авторизацию.';
    node.classList.remove('hidden');
  }
}
setInterval(pollLoginSecurityAlerts, 30000);

let journalCursor = null, journalRequest = 0;
async function loadLoginJournal(append = false) {
  const activeToken = state.token, activeUser = state.user;
  if (!activeToken || activeUser?.role !== 'admin' || activeUser.must_change_password) return;
  const request = ++journalRequest;
  const cursor = append ? journalCursor : null;
  if (append && !cursor) return;
  if (!append) { journalCursor = null; $('journalContent').textContent = ''; $('journalStatus').textContent = 'Загрузка…'; $('journalMore').classList.add('hidden'); }
  try {
    const response = await fetch(state.serverUrl + '/api/security/login-journal?includeSuccess=1' + (cursor ? '&before=' + encodeURIComponent(cursor) : ''), { headers: { Authorization: `Bearer ${activeToken}` }, cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('unavailable');
    const data = await response.json();
    if (state.token !== activeToken || state.user !== activeUser || request !== journalRequest) return;
    if (!Array.isArray(data.events) || data.events.length > 200 || (data.nextCursor !== null && (!Number.isSafeInteger(data.nextCursor) || data.nextCursor <= 0))) throw new Error('invalid');
    const safe = value => String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '�').slice(0, 100);
    const rows = document.createDocumentFragment();
    for (const event of data.events) {
      const time = Number.isSafeInteger(event.at) && Number.isFinite(new Date(event.at).getTime()) ? new Date(event.at).toLocaleString() : 'время неизвестно';
      const kind = ({ success: 'Успешный вход', failed: 'Неудачный вход', blocked: 'Отклонён ограничителем' })[event.kind] || 'Неизвестно';
      const row = document.createElement('tr');
      for (const value of [time, kind, safe(event.username) || 'не указан', safe(event.ip) || 'неизвестен']) {
        const cell = document.createElement('td'); cell.textContent = value; row.appendChild(cell);
      }
      rows.appendChild(row);
    }
    $('journalContent').appendChild(rows);
    $('journalStatus').textContent = data.writeFailed ? 'ВНИМАНИЕ: некоторые записи не удалось сохранить после запуска сервера.' : (data.supportsSuccess !== true ? 'Сервер старой версии: успешные входы не сохраняются. Обновите сервер.' : (!append && !data.events.length ? 'Записей нет.' : ''));
    journalCursor = data.nextCursor;
    $('journalMore').classList.toggle('hidden', !journalCursor);
  } catch {
    if (state.token !== activeToken || state.user !== activeUser || request !== journalRequest) return;
    $('journalStatus').textContent = 'Не удалось загрузить журнал. Проверьте соединение, авторизацию и версию сервера.';
    journalCursor = null; $('journalMore').classList.add('hidden');
  }
}
$('journalRefresh').addEventListener('click', () => loadLoginJournal());
$('journalMore').addEventListener('click', () => loadLoginJournal(true));

const connectionJournalUI = window.initConnectionJournal({ baseUrl: () => state.serverUrl, session: () => ({ token: state.token, user: state.user }), isVisible: () => !$('appView').classList.contains('hidden') && !$('connectionJournalView').classList.contains('hidden') });
