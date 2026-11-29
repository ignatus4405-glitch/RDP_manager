'use strict';
// Shared admin-only journal UI; always render untrusted values as text nodes.
window.initConnectionJournal = function ({ baseUrl, session, isVisible }) {
  const $ = id => document.getElementById(id);
  const form = $('connectionJournalFilter'), body = $('connectionJournalBody'), status = $('connectionJournalStatus'), more = $('connectionJournalMore');
  let cursor = null, request = 0, filters = null;
  const labels = { pending: 'В процессе / нет данных', connected: 'Подключено', failed: 'Ошибка', unknown: 'Неизвестно' };
  const safe = value => String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '�').slice(0, 200);
  const dateText = value => Number.isSafeInteger(value) && Number.isFinite(new Date(value).getTime()) ? new Date(value).toLocaleString() : '—';
  function reset() { request++; cursor = null; filters = null; body.textContent = ''; status.textContent = ''; more.hidden = true; }
  function readFilters() {
    const params = new URLSearchParams();
    for (const [field, key] of [['connectionJournalUser','username'], ['connectionJournalRemoteUser','remote_username'], ['connectionJournalName','connection'], ['connectionJournalType','type'], ['connectionJournalResult','outcome']]) {
      const value = $(field).value.trim(); if (value) params.set(key, value);
    }
    for (const [field, key, next] of [['connectionJournalFrom','from',false], ['connectionJournalTo','to',true]]) {
      const value = $(field).value; if (!value) continue;
      const date = new Date(value + 'T00:00:00'); if (!Number.isFinite(date.getTime())) throw new Error('Укажите корректные даты.');
      if (next) date.setDate(date.getDate() + 1);
      params.set(key, String(date.getTime()));
    }
    if (params.has('from') && params.has('to') && Number(params.get('from')) >= Number(params.get('to'))) throw new Error('Начало периода должно быть не позже окончания.');
    return params.toString();
  }
  async function load(append = false) {
    const active = session(); if (!active?.token || active.user?.role !== 'admin' || active.user.must_change_password || !isVisible()) return;
    const activeToken = active.token, activeUser = active.user;
    if (append && !cursor) return;
    const current = ++request;
    try {
      if (!append) { filters = readFilters(); cursor = null; body.textContent = ''; more.hidden = true; status.textContent = 'Загрузка…'; }
      const query = new URLSearchParams(filters); if (append) query.set('before', String(cursor));
      const response = await fetch(baseUrl() + '/api/connection-journal?' + query, { headers: { Authorization: `Bearer ${activeToken}` }, cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error('Не удалось загрузить журнал. Проверьте соединение и версию сервера.');
      const data = await response.json();
      if (current !== request || session()?.token !== activeToken || session()?.user !== activeUser || !isVisible()) return;
      if (!Array.isArray(data.events) || data.events.length > 200 || (data.nextCursor !== null && (!Number.isSafeInteger(data.nextCursor) || data.nextCursor <= 0))) throw new Error('Некорректный ответ сервера.');
      const fragment = document.createDocumentFragment();
      for (const event of data.events) {
        const row = document.createElement('tr');
        const duration = Number.isSafeInteger(event.ended_at) && Number.isSafeInteger(event.connected_at) && event.ended_at >= event.connected_at ? `${Math.floor((event.ended_at - event.connected_at) / 1000)} с` : '—';
        for (const value of [dateText(event.started_at), safe(event.username), safe(event.remote_username) || 'Неизвестно', safe(event.connection_name), safe(event.connection_type).toUpperCase(), labels[event.outcome] || 'Неизвестно', dateText(event.ended_at), duration]) {
          const cell = document.createElement('td'); cell.textContent = value; row.appendChild(cell);
        }
        fragment.appendChild(row);
      }
      body.appendChild(fragment); cursor = data.nextCursor; more.hidden = !cursor;
      status.textContent = !append && data.events.length === 0 ? 'Записей нет.' : '';
    } catch (error) {
      if (current !== request || session()?.token !== activeToken || session()?.user !== activeUser) return;
      status.textContent = error.message || 'Не удалось загрузить журнал.'; cursor = null; more.hidden = true;
    }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  more.addEventListener('click', () => { void load(true); });
  $('connectionJournalClear').addEventListener('click', () => {
    for (const id of ['connectionJournalFrom', 'connectionJournalTo', 'connectionJournalUser', 'connectionJournalRemoteUser', 'connectionJournalName', 'connectionJournalType', 'connectionJournalResult']) $(id).value = '';
    void load();
  });
  return { load, reset };
};
