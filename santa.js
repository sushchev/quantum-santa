(() => {
  'use strict';

  const app = document.querySelector('#app');
  const message = document.querySelector('#message');
  const locationURL = new URL(location.href);
  const room = locationURL.searchParams.get('r') || "86dec9b915883e2b43f726c2";
  const fragment = new URLSearchParams(locationURL.hash.slice(1));
  const setup = fragment.get('setup');
  const admin = fragment.get('admin');
  const guestKey = 'quantum-santa:' + room;
  let guest = fragment.get('gift') || storedGuest();
  let state = null;
  let busy = false;
  let dialog = null;
  let revealed = false;
  let recoveredLink = null;
  if (fragment.has('gift') && guest) storeGuest();

  function storedGuest() {
    try { return localStorage.getItem(guestKey); }
    catch { return null; }
  }

  function storeGuest() {
    try { localStorage.setItem(guestKey, guest); }
    catch { /* The copyable personal link works without browser storage. */ }
  }

  function escape(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[char]);
  }

  function panel(content) {
    app.innerHTML = '<div class="panel">' + content + '</div>';
  }

  function feedback(text, error = false) {
    message.textContent = text;
    message.toggleAttribute('data-error', error);
  }

  function link(tokenName, token, id = room) {
    const url = new URL('.', location.href);
    if (id) url.searchParams.set('r', id);
    if (tokenName) url.hash = new URLSearchParams([[tokenName, token]]).toString();
    return url.href;
  }

  async function api(action, fields = {}) {
    const response = await fetch("https://script.google.com/macros/s/AKfycbzrlTgrLozXPG4BZ3xFwG3uu0wchbS1jI9JhCjh1k7W6WnrmMlCw3uaNamOLcaGk5ddHA/exec", {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({ action, room, admin, guest: admin ? null : guest, ...fields }),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (!response.ok) throw new Error('Сервис временно недоступен.');
    let result;
    try { result = await response.json(); }
    catch { throw new Error('Сервис временно недоступен.'); }
    if (result.status >= 400) throw new Error(result.body.error || 'Сервис временно недоступен.');
    return result.body;
  }
  function copyField(id, label, value) {
    return '<div class="linkbox"><label for="' + id + '">' + label + '</label><div>' +
      '<input id="' + id + '" readonly value="' + escape(value) + '" spellcheck="false">' +
      '<button class="secondary" type="button" data-copy="' + id + '">Копировать</button></div></div>';
  }

  function header(status) {
    const done = Boolean(state.drawnAt);
    return '<div class="badge' + (done ? ' finished' : '') + '">' + status + '</div><h2>' + escape(state.title) + '</h2>';
  }

  function totalText(total) {
    const tens = total % 100;
    const ones = total % 10;
    return total + ' ' + (tens >= 11 && tens <= 14 ? 'участников' :
      ones === 1 ? 'участник' : ones >= 2 && ones <= 4 ? 'участника' : 'участников');
  }

  function showAdmin() {
    const done = Boolean(state.drawnAt);
    const list = state.roster.length ? '<ul class="roster" aria-label="Список участников">' +
      state.roster.map(person => '<li><span>' + escape(person.name) + '</span>' +
        (done ? '<button class="text-button" type="button" data-recover="' + escape(person.key) + '">Восстановить ссылку</button>' : '<button class="text-button" type="button" data-remove="' + person.key +
          '" aria-label="Удалить ' + escape(person.name) + '">Удалить</button>') + '</li>').join('') + '</ul>' : '';
    let confirm = '';
    if (dialog?.action === 'draw') {
      confirm = '<div class="confirm"><p>В жеребьёвке участвуют все из текущего списка. После запуска список закроется, а пары сохранятся.</p>' +
        '<div class="actions"><button class="primary" data-do="confirm">Подтвердить жеребьёвку</button><button class="secondary" data-do="cancel">Отмена</button></div></div>';
    }
    if (dialog?.action === 'remove') {
      confirm = '<div class="confirm"><p>Удалить участника <strong>' + escape(dialog.name) +
        '</strong> из списка?</p><div class="actions"><button class="primary" data-do="confirm">Да, удалить</button>' +
        '<button class="secondary" data-do="cancel">Отмена</button></div></div>';
    }
    panel(header(done ? 'Жеребьёвка проведена' : 'Регистрация открыта') +
      '<p class="muted">' + (done ? 'Участники могут открыть свой результат по личной ссылке.' :
        'Пригласите участников и запустите жеребьёвку, когда все зарегистрируются.') + '</p>' +
      copyField('invite', 'Общая ссылка для участников', link()) +
      '<h3 class="facts">' + totalText(state.total) + '</h3>' + list +
      (done ? '<p class="muted facts">Квантовый источник · ' + escape(state.source) + '</p>' :
        '<div class="actions"><button class="primary" data-do="askDraw"' +
        (state.total < 2 || dialog ? ' disabled' : '') + '>Провести жеребьёвку</button>' +
        '<button class="secondary" data-do="refresh">Обновить список</button></div>' +
        (state.total < 2 ? '<p class="muted facts">Для жеребьёвки нужны хотя бы двое.</p>' : '')) +
      (recoveredLink ? copyField('recovered-link', 'Восстановленная личная ссылка', recoveredLink) +
        '<button class="secondary" data-do="hideRecovery">Скрыть ссылку</button>' : '') + confirm);
  }

  function showParticipant() {
    const done = Boolean(state.drawnAt);
    const title = header(done ? 'Жеребьёвка проведена' : 'Регистрация открыта');
    if (state.me) {
      const me = state.me;
      const result = revealed && me.recipient ? '<div class="recipient"><span>Вы дарите подарок</span><strong>' +
        escape(me.recipient) + '</strong>' + (me.wish ? '<p>' + escape(me.wish) + '</p>' : '') + '</div>' : '';
      panel(title +
        '<p class="muted">Вы в списке под именем <strong>' + escape(me.name) + '</strong>.</p>' +
        (done ? (result || '<button class="primary wide" data-do="reveal">Открыть получателя</button>') :
          '<p>Сохраните личную ссылку. По ней можно вернуться за результатом с любого устройства.</p>' +
          '<button class="secondary" data-do="refresh">Проверить результат</button>') +
        copyField('personal', 'Ваша личная ссылка', link('gift', guest)));
    } else if (done) {
      panel(title + '<p class="muted">Регистрация закрыта. Откройте сохранённую личную ссылку. Если потеряли её, обратитесь к организатору за восстановлением.</p>');
    } else {
      panel(title + '<p class="muted">' + totalText(state.total) + ' в списке. Запишитесь, чтобы принять участие.</p>' +
        '<form id="join" class="forms"><div><label for="name">Ваше имя</label><input id="name" name="name" required minlength="2" maxlength="64" ' +
        'autocomplete="name" placeholder="Имя и фамилия"></div><div><label for="wish">Пожелание к подарку <span>· по желанию</span></label>' +
        '<textarea id="wish" name="wish" maxlength="400" placeholder="Что вас порадует?"></textarea></div>' +
        '<button class="primary wide" type="submit">Участвовать</button></form>');
    }
  }

  async function refresh({ quiet = false } = {}) {
    if (!room) return;
    try {
      const current = await api('view');
      const changed = JSON.stringify(current) !== JSON.stringify(state);
      if (quiet && (!changed || busy || dialog)) return;
      const values = new FormData(app.querySelector('#join') || document.createElement('form'));
      state = current;
      if (admin) showAdmin(); else showParticipant();
      const form = document.querySelector('#join');
      if (form) {
        form.elements.name.value = values.get('name') ?? '';
        form.elements.wish.value = values.get('wish') ?? '';
      }
    } catch (error) {
      if (quiet) return;
      if (!state) panel('<h2>Не удалось открыть обмен</h2><button class="secondary" data-do="refresh">Попробовать ещё раз</button>');
      feedback(error.message, true);
    }
  }

  function showCreate() {
    panel('<h2>Создать обмен</h2><p class="muted">После создания появятся общая ссылка для участников и отдельная ссылка организатора.</p>' +
      '<form id="create" class="forms"><div><label for="event">Название обмена</label><input id="event" name="title" required minlength="2" ' +
      'maxlength="72" value="Квантовый Тайный Санта"></div><button class="primary" type="submit">Создать обмен</button></form>');
  }

  async function run(button, action) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    feedback('');
    try { await action(); }
    catch (error) { feedback(error.message, true); }
    finally {
      busy = false;
      button.disabled = false;
    }
  }

  app.addEventListener('submit', event => {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.target));
    const button = event.submitter || event.target.querySelector('button');
    if (event.target.id === 'join') {
      run(button, async () => {
        guest ||= Array.from(crypto.getRandomValues(new Uint8Array(32)),
          b => b.toString(16).padStart(2, '0')).join('');
        storeGuest();
        await api('join', fields);
        await refresh();
        feedback('Вы зарегистрировались. Скопируйте личную ссылку.');
      });
    }
    if (event.target.id === 'create') {
      run(button, async () => {
        const created = await api('create', { ...fields, setup });
        const adminLink = link('admin', created.admin, created.room);
        history.replaceState(null, '', '/');
        panel('<div class="badge">Регистрация открыта</div><h2>Обмен создан</h2>' +
          copyField('new-invite', 'Общая ссылка для участников', link(null, null, created.room)) +
          copyField('new-admin', 'Личная ссылка организатора', adminLink) +
          '<div class="actions"><a class="primary" href="' + escape(adminLink) + '">Открыть управление</a></div>');
      });
    }
  });

  app.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button || busy) return;
    if (button.dataset.copy) {
      const input = document.getElementById(button.dataset.copy);
      try {
        await navigator.clipboard.writeText(input.value);
        feedback('Ссылка скопирована.');
      } catch {
        input.focus();
        input.select();
        feedback('Ссылка выделена. Скопируйте её.');
      }
    }
    if (button.dataset.recover) {
      run(button, async () => {
        recoveredLink = null;
        const result = await api('view', { recoveryKey: button.dataset.recover });
        if (typeof result.recovery !== 'string' || !/^r1\.[a-f0-9]{64}\.[a-f0-9]{64}$/.test(result.recovery))
          throw new Error('Восстановление ещё недоступно на сервере.');
        recoveredLink = link('gift', result.recovery);
        showAdmin();
        feedback('Скопируйте ссылку и передайте только этому участнику.');
      });
      return;
    }
    if (button.dataset.remove) {
      const person = state.roster.find(p => p.key === button.dataset.remove);
      dialog = { action: 'remove', ...person };
      showAdmin();
      app.querySelector('[data-do="confirm"]').focus();
    }
    switch (button.dataset.do) {
      case 'hideRecovery':
        recoveredLink = null;
        showAdmin();
        feedback('');
        break;
      case 'refresh':
        dialog = null;
        feedback('');
        await refresh();
        break;
      case 'reveal':
        revealed = true;
        showParticipant();
        break;
      case 'askDraw':
        dialog = { action: 'draw', revision: state.revision };
        showAdmin();
        app.querySelector('[data-do="confirm"]').focus();
        break;
      case 'cancel':
        dialog = null;
        showAdmin();
        break;
      case 'confirm':
        run(button, async () => {
          const operation = dialog;
          dialog = null;
          button.textContent = operation.action === 'draw' ? 'Запрашиваем квантовые числа…' : 'Удаляем…';
          try {
            await api(operation.action, { revision: operation.revision, key: operation.key });
          } finally {
            await refresh();
          }
          feedback(operation.action === 'draw' ? 'Жеребьёвка проведена.' : 'Участник удалён.');
        });
        break;
    }
  });

  if (setup && !room) {
    showCreate();
  } else if (room) {
    refresh();
    setInterval(() => {
      if (!document.hidden && !busy && !dialog && state && !state.drawnAt && (admin || state.me)) {
        refresh({ quiet: true });
      }
    }, 60000);
  } else {
    panel('<h2>Обмен подарками</h2><p class="muted">Для регистрации откройте общую ссылку, которую прислал организатор. Если вы уже зарегистрировались, вернитесь по личной ссылке.</p>');
  }
})();
