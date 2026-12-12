'use strict';
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  else root.createSessionListUI = factory;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createSessionListUI({document, api, identity, confirm, onCurrentRevoked}) {
  const $ = id => document.getElementById(id);
  let generation = 0, busy = false;
  const same = (snapshot, localGeneration) => {
    const current = identity();
    return generation === localGeneration && snapshot.user === current.user && snapshot.server === current.server && snapshot.epoch === current.epoch;
  };
  function reset() {
    generation++; busy = false;
    $('sessionListBody').textContent = '';
    $('sessionListStatus').textContent = '';
    $('sessionListRefresh').disabled = false;
    $('sessionLogoutAll').disabled = false;
  }
  function date(value) {
    if (!Number.isSafeInteger(value) || value < 0) return 'Неизвестно';
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? 'Неизвестно' : d.toLocaleString('ru-RU');
  }
  function cell(row, value) { const element = document.createElement('td'); element.textContent = value; row.appendChild(element); }
  async function revoke(session, snapshot, localGeneration) {
    if (busy || !same(snapshot, localGeneration)) return;
    busy = true;
    const approved = await confirm(session.current ? 'Завершить текущий сеанс и выйти? Активные подключения этого приложения закроются.' : 'Завершить этот сеанс? Встроенное RDP-подключение через сервер будет закрыто. Другие типы удалённых подключений могут продолжить работу.');
    if (!approved || !same(snapshot, localGeneration)) { if (same(snapshot, localGeneration)) busy = false; return; }
    $('sessionListStatus').textContent = 'Завершение сеанса…';
    try {
      await api('/auth/sessions/revoke', {method:'POST', body:{session_id:session.id}, noStore:true});
      if (!same(snapshot, localGeneration)) return;
      if (session.current) { onCurrentRevoked(); return; }
      busy = false; await load();
    } catch {
      if (same(snapshot, localGeneration)) $('sessionListStatus').textContent = 'Не удалось подтвердить завершение сеанса. Обновите список и проверьте соединение.';
    } finally { if (same(snapshot, localGeneration)) busy = false; }
  }
  async function load() {
    if (busy) return;
    const snapshot = identity(), localGeneration = ++generation;
    if (!snapshot.user) return;
    busy = true; $('sessionListRefresh').disabled = true;
    $('sessionListStatus').textContent = 'Загрузка сеансов…';
    try {
      const data = await api('/auth/sessions', {noStore:true});
      if (!same(snapshot, localGeneration)) return;
      if (!Array.isArray(data.sessions)) throw new Error('invalid response');
      const body = $('sessionListBody'); body.textContent = '';
      for (const session of data.sessions) {
        if (!session || typeof session.id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(session.id)) continue;
        const row = document.createElement('tr');
        cell(row, (typeof session.client_label === 'string' && session.client_label) || 'Неизвестный клиент');
        cell(row, (typeof session.peer_ip === 'string' && session.peer_ip) || 'Неизвестно');
        cell(row, date(session.created_at)); cell(row, date(session.expires_at));
        cell(row, session.current === true ? 'Текущий' : 'Другой');
        const action = document.createElement('td'), button = document.createElement('button');
        button.type = 'button'; button.className = 'btn-ghost'; button.textContent = session.current === true ? 'Выйти' : 'Завершить';
        button.addEventListener('click', () => { void revoke(session, snapshot, localGeneration); });
        action.appendChild(button); row.appendChild(action); body.appendChild(row);
      }
      $('sessionListStatus').textContent = data.legacy_current ? 'Текущий вход выполнен через старый протокол и не отображается в списке. Старые входы также не перечисляются.' : 'Показаны только управляемые сеансы. Старые входы не перечисляются; за прокси показан адрес прокси.';
    } catch {
      if (same(snapshot, localGeneration)) { $('sessionListBody').textContent = ''; $('sessionListStatus').textContent = 'Не удалось загрузить сеансы. Сервер может не поддерживать управление сеансами.'; }
    } finally { if (same(snapshot, localGeneration)) { busy = false; $('sessionListRefresh').disabled = false; } }
  }
  async function logoutAll() {
    if (busy) return;
    const snapshot = identity(), localGeneration = generation;
    if (!snapshot.user) return;
    busy = true;
    const approved = await confirm('Завершить все входы этой учётной записи, включая текущий? Встроенные RDP-сеансы через сервер закроются; внешние подключения и SSH могут продолжить работу.');
    if (!approved || !same(snapshot, localGeneration)) { if (same(snapshot, localGeneration)) busy = false; return; }
    $('sessionLogoutAll').disabled = true; $('sessionListStatus').textContent = 'Завершение всех сеансов…';
    try {
      await api('/auth/logout-all', {method:'POST', body:{}, noStore:true});
      if (same(snapshot, localGeneration)) onCurrentRevoked();
    } catch {
      if (same(snapshot, localGeneration)) $('sessionListStatus').textContent = 'Сервер не подтвердил завершение всех сеансов. Проверьте соединение и войдите заново при необходимости.';
    } finally { if (same(snapshot, localGeneration)) { busy = false; $('sessionLogoutAll').disabled = false; } }
  }
  $('sessionListRefresh').addEventListener('click', () => { void load(); });
  $('sessionLogoutAll').addEventListener('click', () => { void logoutAll(); });
  return {load, reset};
});
