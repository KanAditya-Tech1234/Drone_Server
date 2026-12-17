// Admin pages, refreshed every 10 seconds: login history (/admin), users
// (/admin/users), one user (/admin/user?id=...), admin logins (/admin/admins). Also the password change.
(function () {
  const { el, fmtIST, fmtDuration, getJSON } = window.DT;
  const REFRESH_MS = 10000;
  const $ = id => document.getElementById(id);
  const toLogin = () => { location.href = '/admin/login'; };

  const fill = (id, rows, columns) => $(id).replaceChildren(...(rows.length ? rows
    : [el('tr', {}, el('td', { colspan: columns, class: 'empty' }, 'Nobody has logged in yet. Logins appear here as they happen.'))]));

  // "Logout" and "Stayed" of one login.
  function ending(l, serverTime) {
    const until = l.endAt || serverTime;
    const stayed = fmtDuration(Math.max(0, Math.round((Date.parse(until) - Date.parse(l.at)) / 1000)));
    if (l.state === 'online') return [el('td', { class: 'online' }, 'Online now'), el('td', {}, stayed)];
    return [el('td', {}, l.state === 'logout' ? fmtIST(l.endAt) : `Closed, ${fmtIST(l.endAt)}`), el('td', {}, stayed)];
  }

  // A row that opens the user's page: a real link for the keyboard, the whole row for the mouse.
  function userRow(user, cells) {
    const href = `/admin/user?id=${encodeURIComponent(user)}`;
    const row = el('tr', { class: 'clickable' }, ...cells(text => el('td', {}, el('a', { href }, text))));
    row.addEventListener('click', e => { if (!e.target.closest('a')) location.href = href; });
    return row;
  }

  const PAGES = {
    '/admin': {
      box: 'historyPage', url: '/admin/api/logins',
      draw: d => fill('history', d.logins.map(l => userRow(l.user, link => [
        el('td', {}, fmtIST(l.at)), ...ending(l, d.serverTime), link(l.ip), el('td', {}, l.system), el('td', {}, l.browser),
      ])), 6),
    },
    '/admin/users': {
      box: 'usersPage', url: '/admin/api/users',
      draw(d) {
        $('tUsers').textContent = d.totals.users;
        $('tDay').textContent = d.totals.lastDay;
        $('tWeek').textContent = d.totals.lastWeek;
        $('tAll').textContent = d.totals.logins;
        $('tKept').textContent = `Kept for ${d.keptDays} days`;
        fill('users', d.users.map(u => userRow(u.user, link => [
          link(u.ip), el('td', {}, u.system), el('td', {}, u.browser), el('td', {}, u.logins),
          el('td', {}, fmtIST(u.firstAt)), el('td', {}, fmtIST(u.lastAt)),
        ])), 6);
      },
    },
    '/admin/admins': {
      box: 'adminsPage', url: '/admin/api/admins',
      draw: d => fill('admins', d.logins.map(l => el('tr', {},
        el('td', {}, fmtIST(l.at)), ...ending(l, d.serverTime),
        el('td', {}, l.you ? `${l.ip} (you)` : l.ip), el('td', {}, l.system), el('td', {}, l.browser))), 6),
    },
    '/admin/user': {
      box: 'userPage', url: `/admin/api/users/${encodeURIComponent(new URLSearchParams(location.search).get('id') || '-')}`,
      draw(d) {
        const u = d.logins[0];
        const outs = d.logins.filter(l => l.state === 'logout').length;
        $('userName').textContent = u.ip;
        $('userFacts').textContent = `${u.browser} on ${u.system}. Logins: ${d.logins.length}, ended with the Log out button: ${outs}.`;
        fill('userLogins', d.logins.map(l => el('tr', {}, el('td', {}, fmtIST(l.at)), ...ending(l, d.serverTime))), 3);
      },
    },
  };
  const path = location.pathname.replace(/\/+$/, '');
  const current = PAGES[path] || PAGES['/admin'];
  $(current.box).hidden = false;
  const tab = document.querySelector(`.nav a[href="${path === '/admin/user' ? '/admin/users' : path}"]`);
  if (tab) tab.classList.add('active');

  async function refresh() {
    try {
      const d = await getJSON(current.url);
      $('startPassword').hidden = !d.startPassword;
      current.draw(d);
      $('status').textContent = `Updated ${fmtIST(d.serverTime)}. Refreshes every 10 s.`;
    } catch (err) {
      if (err.status === 401) { toLogin(); return; }
      if (err.status === 404) { $('status').textContent = 'No logins are stored for this user.'; return; }
      $('status').textContent = `Could not load the logins (${err.message}). Retrying…`;
    }
    setTimeout(refresh, REFRESH_MS);
  }

  $('adminLogout').addEventListener('click', async () => {
    await fetch('/admin/api/logout', { method: 'POST' }).catch(() => {});
    toLogin();
  });

  const dialog = $('passwordDialog');
  $('openPassword').addEventListener('click', () => {
    $('passwordForm').reset();
    $('passwordError').textContent = '';
    dialog.showModal();
    $('current').focus();
  });
  $('cancelPassword').addEventListener('click', () => dialog.close());
  $('passwordForm').addEventListener('submit', async e => {
    e.preventDefault();
    $('passwordError').textContent = '';
    if ($('fresh').value !== $('repeat').value) { $('passwordError').textContent = 'The two new passwords are not the same.'; return; }
    try {
      const res = await fetch('/admin/api/password', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current: $('current').value, next: $('fresh').value }),
      });
      if (res.status === 401) { toLogin(); return; }
      const body = await res.json();
      if (!res.ok) { $('passwordError').textContent = body.message; return; }
      dialog.close();
      $('startPassword').hidden = true;
      $('openPassword').textContent = 'Password changed';
      setTimeout(() => { $('openPassword').textContent = 'Change password'; }, 4000);
    } catch (err) {
      $('passwordError').textContent = 'Could not reach the server. Please try again.';
    }
  });

  refresh();
})();
