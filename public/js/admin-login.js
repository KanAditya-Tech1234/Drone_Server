(function () {
  const $ = id => document.getElementById(id);
  const desk = document.querySelector('.desk');
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  $('show').addEventListener('click', () => {
    const show = $('password').type === 'password';
    $('password').type = show ? 'text' : 'password';
    $('show').textContent = show ? 'Hide' : 'Show';
    $('show').setAttribute('aria-pressed', String(show));
  });

  $('form').addEventListener('submit', async e => {
    e.preventDefault();
    desk.classList.remove('wrong');
    $('error').textContent = '';
    $('submit').disabled = true;
    $('submit').textContent = 'Checking…';
    let message = 'Could not reach the server. Please try again.';
    try {
      const res = await fetch('/admin/api/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: $('username').value, password: $('password').value }),
      });
      if (res.ok) {
        document.body.classList.add('granted');
        setTimeout(() => { location.href = '/admin'; }, calm ? 0 : 650);
        return;
      }
      message = (await res.json()).message || message;
    } catch (err) { /* message above */ }
    $('error').textContent = message;
    $('submit').disabled = false;
    $('submit').textContent = 'Sign in';
    desk.classList.add('wrong');
    $('password').select();
  });
})();
