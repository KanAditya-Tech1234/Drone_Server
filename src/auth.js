// The one-button login. POST /auth/login sets a signed cookie; the two pages
// and the CSV export need it. This is a door, not security: anyone who opens
// the site can press the button.
//
// The cookie is a browser-session cookie (no Max-Age / Expires), so the
// browser deletes it when it is closed and the next visit asks to log in
// again. The signed time inside it also ends the login after 12 hours, for a
// browser that is left open or that restores its tabs on start-up.

const crypto = require('crypto');

const COOKIE = 'dt_session';
const MAX_AGE_MS = 12 * 60 * 60 * 1000;

function createAuth({ secret, now = Date.now }) {
  const sign = value => crypto.createHmac('sha256', secret).update(value).digest('base64url');

  function readCookie(req) {
    const header = req.headers.cookie || '';
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === COOKIE) return decodeURIComponent(part.slice(i + 1).trim());
    }
    return null;
  }

  function loggedIn(req) {
    const token = readCookie(req);
    if (!token) return false;
    const [expires, sig] = token.split('.');
    if (!expires || !sig || !/^\d+$/.test(expires)) return false;
    const expected = Buffer.from(sign(expires));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return false;
    return Number(expires) > now();
  }

  function cookieOptions(req) {
    return { httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/' };
  }

  function login(req, res) {
    const expires = String(now() + MAX_AGE_MS);
    res.cookie(COOKIE, `${expires}.${sign(expires)}`, cookieOptions(req));   // no maxAge: gone when the browser closes
    res.set('Cache-Control', 'no-store').json({ status: 'ok' });
  }

  function logout(req, res) {
    res.clearCookie(COOKIE, cookieOptions(req));
    res.set('Cache-Control', 'no-store').json({ status: 'ok' });
  }

  // For pages: no cookie -> /login?next=<this page>.
  function requirePage(req, res, next) {
    if (loggedIn(req)) return next();
    res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl)}`);
  }

  // For API routes that need the login (CSV export).
  function requireApi(req, res, next) {
    if (loggedIn(req)) return next();
    res.status(401).json({ status: 'error', message: 'log in first' });
  }

  return { loggedIn, login, logout, requirePage, requireApi, COOKIE };
}

module.exports = { createAuth };
