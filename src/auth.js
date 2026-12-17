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

function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch (err) { return null; }
    }
  }
  return null;
}

function createAuth({ secret, now = Date.now }) {
  const sign = value => crypto.createHmac('sha256', secret).update(value).digest('base64url');

  // The cookie is "<expires>.<login id>.<signature>". Cookies from before login
  // ids existed ("<expires>.<signature>") stay valid until they run out.
  // Returns { id } (id null for an old cookie), or null when not logged in.
  function session(req) {
    const parts = String(readCookie(req, COOKIE) || '').split('.');
    if (parts.length !== 2 && parts.length !== 3) return null;
    const sig = parts.pop();
    const [expires, id = null] = parts;
    if (!/^\d+$/.test(expires)) return null;
    const expected = Buffer.from(sign(parts.join('.')));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
    return Number(expires) > now() ? { id } : null;
  }
  const loggedIn = req => session(req) !== null;

  function cookieOptions(req) {
    return { httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/' };
  }

  function login(req, res, id) {
    const value = `${now() + MAX_AGE_MS}.${id}`;
    res.cookie(COOKIE, `${value}.${sign(value)}`, cookieOptions(req));   // no maxAge: gone when the browser closes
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

  return { session, loggedIn, login, logout, requirePage, requireApi, COOKIE };
}

module.exports = { createAuth, readCookie };
