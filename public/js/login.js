(function () {
  const button = document.getElementById('login');
  const label = button.querySelector('.label-text');
  const error = document.getElementById('error');
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Only go back to a page on this site ("/drone?tracker=X"), never to another site.
  function nextPage() {
    const next = new URLSearchParams(location.search).get('next');
    if (next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\')) return next;
    return '/';
  }

  button.addEventListener('click', async () => {
    button.disabled = true;
    error.textContent = '';
    label.textContent = 'Taking off…';
    try {
      const res = await fetch('/auth/login', { method: 'POST' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // Let the card "take off" before the map opens.
      document.body.classList.add('launching');
      setTimeout(() => { location.href = nextPage(); }, calm ? 0 : 700);
    } catch (err) {
      error.textContent = 'Could not log in. Please try again.';
      label.textContent = 'Log in';
      button.disabled = false;
    }
  });
})();
