(function () {
  const button = document.getElementById('login');
  const error = document.getElementById('error');

  // Only go back to a page on this site ("/drone?tracker=X"), never to another site.
  function nextPage() {
    const next = new URLSearchParams(location.search).get('next');
    if (next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\')) return next;
    return '/';
  }

  button.addEventListener('click', async () => {
    button.disabled = true;
    error.textContent = '';
    try {
      const res = await fetch('/auth/login', { method: 'POST' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      location.href = nextPage();
    } catch (err) {
      error.textContent = 'Could not log in. Please try again.';
      button.disabled = false;
    }
  });
})();
