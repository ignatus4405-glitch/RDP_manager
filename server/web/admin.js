'use strict';
const transportStatus = document.getElementById('transportStatus');
if (window.location.protocol === 'http:') {
  transportStatus.dataset.kind = 'http';
  transportStatus.textContent = 'HTTP: соединение не шифруется. При сетевом доступе логин, пароль и данные могут быть перехвачены. По возможности используйте HTTPS.';
} else if (window.location.protocol === 'https:') {
  transportStatus.dataset.kind = 'https';
  transportStatus.textContent = 'HTTPS: браузер подключён к этому адресу по HTTPS. Проверьте адрес и доверие к сертификату сервера.';
} else {
  transportStatus.dataset.kind = 'unknown';
  transportStatus.textContent = 'Не удалось определить протокол подключения. Проверьте адрес сервера.';
}
let token = sessionStorage.getItem('rdp_admin_token') || null;
let me = null;

const $ = (id) => document.getElementById(id);
const toast = (msg) => { const t = $('toast'); t.textContent = msg; t.style.display = 'block'; setTimeout(() => t.style.display = 'none', 3500); };

async function api(path, opts = {}) {
  const res = await fetch('/api' + path, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch {}
  if (res.status === 401) { logout(); throw new Error(data.error || 'Требуется вход'); }
  if (!res.ok) throw new Error(data.error || ('Ошибка ' + res.status));
  return data;
}

async function login() {
  try {
    const data = await api('/login', { method: 'POST', body: { username: $('lUser').value.trim(), password: $('lPass').value } });
    if (data.user.role !== 'admin') { toast('Панель доступна только администраторам'); return; }
    token = data.token; me = data.user;
    sessionStorage.setItem('rdp_admin_token', token);
    showApp();
  } catch (e) { toast(e.message); }
}

function logout() {
  connectionJournalUI?.reset();
  token = null; me = null; $('journalContent').textContent = ''; $('journalStatus').textContent = ''; $('journalMore').style.display = 'none'; journalCursor = null; journalRequest++; $('loginSecurityAlert').style.display = 'none'; sessionStorage.removeItem('rdp_admin_token');
  $('appView').style.display = 'none'; $('requiredPasswordView').style.display = 'none'; $('requiredPasswordForm').reset(); $('requiredError').textContent = ''; $('lPass').value = ''; $('loginView').style.display = 'block';
}

async function showApp() {
  $('loginView').style.display = 'none'; $('appView').style.display = 'none'; $('requiredPasswordView').style.display = 'none';
  try {
    const { user } = await api('/me'); me = user;
    if (user.role !== 'admin') { logout(); toast('Панель доступна только администраторам'); return; }
    if (user.must_change_password) { $('requiredPasswordView').style.display = 'block'; $('requiredCurrent').focus(); return; }
    $('appView').style.display = 'block';
    $('whoAmI').textContent = `Вы вошли: ${user.full_name || user.username} (администратор)`;
    refresh();
  } catch (e) { logout(); toast(e.message); }
}
$('requiredLogout').addEventListener('click', logout);
$('requiredPasswordForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const current = $('requiredCurrent').value, next = $('requiredNew').value;
  const error = $('requiredError'); error.textContent = '';
  if (Array.from(next).length < 12) { error.textContent = 'Новый пароль — минимум 12 символов'; return; }
  if (next !== $('requiredConfirm').value) { error.textContent = 'Пароли не совпадают'; return; }
  $('requiredSubmit').disabled = true;
  const activeToken = token;
  try {
    const result = await api('/change-password', { method: 'POST', body: { current_password: current, new_password: next } });
    if (token !== activeToken) return;
    if (!result.token) throw new Error('Сервер не вернул новый токен. Войдите снова.');
    token = result.token; sessionStorage.setItem('rdp_admin_token', token);
    $('requiredPasswordForm').reset(); $('lPass').value = ''; await showApp();
  } catch (e) { if (token === activeToken) error.textContent = e.message; }
  finally { $('requiredSubmit').disabled = false; }
});

async function refresh() {
  try {
    const stats = await api('/stats');
    $('stConnections').textContent = stats.connections;
    $('stDocuments').textContent = stats.documents;
    $('stUsers').textContent = stats.users;
    $('stAdmins').textContent = stats.admins;
    const { users } = await api('/users');
    $('usersTable').innerHTML = users.map(u => `
      <tr>
        <td><strong>${esc(u.username)}</strong></td>
        <td>${esc(u.full_name || '—')}</td>
        <td><span class="badge ${u.role === 'admin' ? 'admin' : 'employee'}">${u.role === 'admin' ? 'Администратор' : 'Сотрудник'}</span></td>
        <td>${u.disabled ? '<span class="badge off">Отключена</span>' : (u.must_change_password ? '<span class="muted">Пароль не сменён</span>' : '<span style="color:var(--green)">Активна</span>')}</td>
        <td>
          <button class="ghost small" data-action="toggle" data-id="${Number.isSafeInteger(u.id) && u.id > 0 ? u.id : 0}" data-disabled="${u.disabled ? 0 : 1}">${u.disabled ? 'Включить' : 'Отключить'}</button>
          <button class="ghost small" data-action="reset" data-id="${Number.isSafeInteger(u.id) && u.id > 0 ? u.id : 0}" data-username="${esc(u.username)}">Сброс пароля</button>
          <button class="danger small" data-action="delete" data-id="${Number.isSafeInteger(u.id) && u.id > 0 ? u.id : 0}" data-username="${esc(u.username)}">Удалить</button>
        </td>
      </tr>`).join('');
  } catch (e) { toast(e.message); }
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));

$('usersTable').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button || !$('usersTable').contains(button)) return;
  const id = Number(button.dataset.id);
  if (!Number.isSafeInteger(id) || id <= 0) return;
  if (button.dataset.action === 'toggle' && ['0', '1'].includes(button.dataset.disabled)) void toggleDisable(id, button.dataset.disabled === '1');
  else if (button.dataset.action === 'reset') resetPass(id, button.dataset.username || '');
  else if (button.dataset.action === 'delete') void removeUser(id, button.dataset.username || '');
});

async function toggleDisable(id, disabled) {
  try { await api('/users/' + id, { method: 'PUT', body: { disabled: !!disabled } }); toast('Готово'); refresh(); }
  catch (e) { toast(e.message); }
}

let resetUserId = null, resetGeneration = 0;
function resetPass(id, username) {
  resetUserId = id; resetGeneration++;
  $('resetSubmit').disabled = false;
  $('resetUserName').textContent = username;
  $('resetPassword').value = '';
  $('resetPasswordError').textContent = '';
  $('resetPassword').dispatchEvent(new Event('input'));
  $('resetDialog').showModal();
  $('resetPassword').focus();
}
$('resetForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  if ($('resetSubmit').disabled) return;
  const id = resetUserId, generation = resetGeneration, password = $('resetPassword').value;
  $('resetSubmit').disabled = true; $('resetPasswordError').textContent = '';
  try {
    await api(`/users/${id}/reset-password`, { method: 'POST', body: { password } });
    if (generation !== resetGeneration) return;
    $('resetDialog').close(); $('resetPassword').value = ''; resetUserId = null;
    toast('Пароль сброшен. Пользователь сменит его при входе.'); refresh();
  } catch (e) { if (generation === resetGeneration) $('resetPasswordError').textContent = e.message; }
  finally { if (generation === resetGeneration) $('resetSubmit').disabled = false; }
});
$('resetCancel').addEventListener('click', () => { $('resetDialog').close(); });
$('resetDialog').addEventListener('close', () => { $('resetPassword').value = ''; resetUserId = null; resetGeneration++; });

async function removeUser(id, username) {
  if (!confirm(`Удалить учётную запись «${username}»? Действие необратимо.`)) return;
  try { await api('/users/' + id, { method: 'DELETE' }); toast('Учётная запись удалена'); refresh(); }
  catch (e) { toast(e.message); }
}

window.passwordStrength.bind($('requiredNew'), $('requiredNewHint'));
window.passwordStrength.bind($('uPass'), $('uPassHint'));
window.passwordStrength.bind($('resetPassword'), $('resetPasswordHint'));
async function pollLoginSecurityAlerts() {
  const node = $('loginSecurityAlert');
  const activeToken = token, activeUser = me;
  if (!activeToken || !activeUser || activeUser.role !== 'admin' || activeUser.must_change_password || $('appView').style.display === 'none') { node.style.display = 'none'; return; }
  try {
    const response = await fetch('/api/security/login-alerts', { headers: { Authorization: `Bearer ${activeToken}` }, cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('unavailable');
    const data = await response.json();
    if (token !== activeToken || me !== activeUser) return;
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
    node.style.display = data.failed || data.blocked ? 'block' : 'none';
  } catch {
    if (token !== activeToken || me !== activeUser) return;
    node.textContent = 'Не удалось проверить оповещения о входе; проверьте соединение и авторизацию.';
    node.style.display = 'block';
  }
}
setInterval(pollLoginSecurityAlerts, 30000);

let journalCursor = null, journalRequest = 0;
async function loadLoginJournal(append = false) {
  const activeToken = token, activeUser = me;
  if (!activeToken || activeUser?.role !== 'admin' || activeUser.must_change_password) return;
  const request = ++journalRequest;
  const cursor = append ? journalCursor : null;
  if (append && !cursor) return;
  if (!append) { journalCursor = null; $('journalContent').textContent = ''; $('journalStatus').textContent = 'Загрузка…'; $('journalMore').style.display = 'none'; }
  try {
    const response = await fetch('' + '/api/security/login-journal?includeSuccess=1' + (cursor ? '&before=' + encodeURIComponent(cursor) : ''), { headers: { Authorization: `Bearer ${activeToken}` }, cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('unavailable');
    const data = await response.json();
    if (token !== activeToken || me !== activeUser || request !== journalRequest) return;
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
    $('journalMore').style.display = journalCursor ? 'inline-block' : 'none';
  } catch {
    if (token !== activeToken || me !== activeUser || request !== journalRequest) return;
    $('journalStatus').textContent = 'Не удалось загрузить журнал. Проверьте соединение, авторизацию и версию сервера.';
    journalCursor = null; $('journalMore').style.display = 'none';
  }
}
$('journalRefresh').addEventListener('click', () => loadLoginJournal());
$('journalMore').addEventListener('click', () => loadLoginJournal(true));

const connectionJournalUI = window.initConnectionJournal({ baseUrl: () => '', session: () => ({ token, user: me }), isVisible: () => $('appView').style.display !== 'none' });
$('btnLogin').addEventListener('click', login);
$('lPass').addEventListener('keydown', e => { if (e.key === 'Enter') login(); });
$('btnLogout').addEventListener('click', logout);
$('btnCreateUser').addEventListener('click', async () => {
  try {
    await api('/users', { method: 'POST', body: { username: $('uLogin').value.trim(), full_name: $('uName').value.trim(), role: $('uRole').value, password: $('uPass').value } });
    $('uLogin').value = ''; $('uName').value = ''; $('uPass').value = '';
    toast('Учётная запись создана'); refresh();
  } catch (e) { toast(e.message); }
});

if (token) showApp();
