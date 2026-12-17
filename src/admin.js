// The admin panel: its own login (user name + password), the list of logins to
// the site, and changing the admin password. Everything lives under /admin.
//
// Until a password is set in the panel, the start password is ADMIN_PASSWORD
// (environment) or "admin123". A changed password is stored in MongoDB as a
// salted scrypt hash, never as text. Forgotten it? Delete the document
// { _id: "admin" } from the "settings" collection: the start password works again.

const crypto = require('crypto');
const { promisify } = require('util');
const express = require('express');
const { readCookie } = require('./auth');
const { ADMIN_USER } = require('./store');

const scrypt = promisify(crypto.scrypt);
const COOKIE = 'dt_admin';
const USERNAME = 'admin';
const MAX_AGE_MS = 2 * 60 * 60 * 1000;       // an admin login lasts 2 hours at most
const MAX_FAILS = 5;                         // wrong passwords per address ...
const LOCK_MS = 15 * 60 * 1000;              // ... within this time, then wait
const MIN_PASSWORD = 8;
const SEEN_EVERY_MS = 30 * 1000;             // store "still here" at most this often per login
const ONLINE_MS = 2.5 * 60 * 1000;           // browsers slow hidden tabs down to one request a minute
const HISTORY_ROWS = 200;                    // dashboard
const USER_ROWS = 2000;                      // one user's page

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const same = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};

// The visitor's address. Render is behind Cloudflare, which puts the real one
// in CF-Connecting-IP; elsewhere Express works it out.
function clientIp(req) {
  const ip = String(req.get('cf-connecting-ip') || req.ip || '').trim().slice(0, 64).replace(/^::ffff:/i, '');
  return ip === '::1' ? '127.0.0.1' : ip || 'unknown';
}

// "Chrome on Windows" from the browser's User-Agent text (a best guess).
function describeDevice(userAgent) {
  const ua = String(userAgent || '');
  const first = list => (list.find(([re]) => re.test(ua)) || [null, 'Unknown'])[1];
  return {
    browser: first([
      [/Edg(e|A|iOS)?\//, 'Edge'], [/OPR\/|Opera/, 'Opera'], [/SamsungBrowser/, 'Samsung Internet'],
      [/Firefox\/|FxiOS/, 'Firefox'], [/Chrome\/|CriOS/, 'Chrome'], [/Safari\//, 'Safari'],
    ]),
    system: first([
      [/Android/, 'Android'], [/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Windows/, 'Windows'],
      [/CrOS/, 'ChromeOS'], [/Mac OS X|Macintosh/, 'Mac'], [/Linux/, 'Linux'],
    ]),
  };
}

function createAdmin({ store, secret, page, now = Date.now, startPassword = 'admin123' }) {
  const router = express.Router();
  const fails = new Map();                   // address -> { count, until }
  const sign = value => crypto.createHmac('sha256', secret).update(`admin|${value}`).digest('base64url');
  const fail = (res, code, message) => res.status(code).json({ status: 'error', message });

  async function passwordOk(password, saved) {
    if (!saved) return same(password, startPassword);
    const hash = await scrypt(password, Buffer.from(saved.salt, 'hex'), 64);
    return crypto.timingSafeEqual(hash, Buffer.from(saved.hash, 'hex'));
  }
  // Part of the cookie's signature, so a new password ends every older admin login.
  const stamp = saved => (saved ? saved.hash : `start:${startPassword}`);

  const cookieOptions = req => ({ httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/admin' });
  function setCookie(req, res, saved, id) {    // id: this login in the stored history
    const value = `${now() + MAX_AGE_MS}.${id}`;
    res.cookie(COOKIE, `${value}.${sign(`${value}|${stamp(saved)}`)}`, cookieOptions(req));
  }
  async function session(req) {                // { id }, or null when not logged in
    const [expires, id, sig] = String(readCookie(req, COOKIE) || '').split('.');
    if (!id || !sig || !/^\d+$/.test(expires) || Number(expires) <= now()) return null;
    return same(sig, sign(`${expires}.${id}|${stamp(await store.adminPassword())}`)) ? { id } : null;
  }
  const requireAdmin = wrap(async (req, res, next) => {
    req.admin = await session(req);
    if (!req.admin) return fail(res, 401, 'log in first');
    recordSeen(req.admin);
    return next();
  });

  // Wrong passwords are counted per address, for the login and the password change.
  function locked(ip) {
    const f = fails.get(ip);
    if (f && f.until <= now()) { fails.delete(ip); return false; }
    return !!f && f.count >= MAX_FAILS;
  }
  function countFail(ip) {
    if (fails.size > 5000) for (const [k, f] of fails) if (f.until <= now()) fails.delete(k);
    const f = fails.get(ip) || { count: 0 };
    fails.set(ip, { count: f.count + 1, until: now() + LOCK_MS });
  }
  const tooMany = res => fail(res, 429, 'Too many wrong tries. Wait 15 minutes and try again.');

  router.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
    next();
  });
  router.use(express.json({ limit: '10kb' }));

  router.get('/login', page('admin-login.html'));
  router.get(['/', '/users', '/user', '/admins'], wrap(async (req, res) => {
    if (!(await session(req))) return res.redirect(302, '/admin/login');
    return page('admin.html')(req, res);
  }));

  router.post('/api/login', wrap(async (req, res) => {
    const ip = clientIp(req);
    if (locked(ip)) return tooMany(res);
    countFail(ip);                           // counted first, so many tries at once cannot slip through
    const { username, password } = req.body || {};
    const saved = await store.adminPassword();
    const good = typeof username === 'string' && typeof password === 'string' && password.length <= 200 &&
      (await passwordOk(password, saved)) && same(username.trim().toLowerCase(), USERNAME);
    if (!good) return fail(res, 401, 'Wrong user name or password.');
    fails.delete(ip);
    setCookie(req, res, saved, await recordLogin(req, ADMIN_USER));
    return res.json({ status: 'ok' });
  }));

  router.post('/api/logout', wrap(async (req, res) => {
    await recordLogout(await session(req));
    res.clearCookie(COOKIE, cookieOptions(req));
    res.json({ status: 'ok' });
  }));

  // How a login ended. Only the Log out button tells the server; for a closed
  // browser the best answer is when its page was last heard from.
  function shape(l) {
    const state = l.outAt ? 'logout' : now() - l.seenAt.getTime() < ONLINE_MS ? 'online' : 'left';
    const endAt = state === 'logout' ? l.outAt : state === 'left' ? l.seenAt : null;
    return { user: l.user, ip: l.ip, browser: l.browser, system: l.system, at: l.at, state, endAt };
  }
  const reply = async (res, data) => res.json({
    status: 'ok', serverTime: new Date(now()).toISOString(), startPassword: !(await store.adminPassword()), ...data,
  });

  router.get('/api/logins', requireAdmin, wrap(async (req, res) => {
    await reply(res, { logins: (await store.loginHistory(null, HISTORY_ROWS)).map(shape) });
  }));

  router.get('/api/admins', requireAdmin, wrap(async (req, res) => {
    const logins = await store.loginHistory(ADMIN_USER, HISTORY_ROWS);
    await reply(res, { logins: logins.map(l => ({ ...shape(l), you: l._id === req.admin.id })) });
  }));

  router.get('/api/users', requireAdmin, wrap(async (req, res) => {
    await reply(res, await store.loginUsers(now()));
  }));

  router.get('/api/users/:user', requireAdmin, wrap(async (req, res) => {
    const logins = (await store.loginHistory(req.params.user, USER_ROWS)).map(shape);
    if (!logins.length) return fail(res, 404, 'No logins are stored for this user.');
    return reply(res, { logins });
  }));

  router.post('/api/password', requireAdmin, wrap(async (req, res) => {
    const ip = clientIp(req);
    if (locked(ip)) return tooMany(res);
    const { current, next: fresh } = req.body || {};
    if (typeof current !== 'string' || typeof fresh !== 'string' || current.length > 200) {
      return fail(res, 400, 'Enter the current and the new password.');
    }
    if (!(await passwordOk(current, await store.adminPassword()))) {
      countFail(ip);
      return fail(res, 400, 'The current password is wrong.');
    }
    if (fresh.length < MIN_PASSWORD || fresh.length > 200) {
      return fail(res, 400, `The new password needs at least ${MIN_PASSWORD} characters.`);
    }
    if (fresh === current) return fail(res, 400, 'The new password is the same as the current one.');
    const salt = crypto.randomBytes(16);
    const saved = { salt: salt.toString('hex'), hash: (await scrypt(fresh, salt, 64)).toString('hex') };
    await store.setAdminPassword(saved);
    fails.delete(ip);
    setCookie(req, res, saved, req.admin.id);              // this browser stays logged in, every other one is out
    return res.json({ status: 'ok' });
  }));

  // Logins, logouts and "still here" are remembered for the admin. A problem
  // here never stops the visitor.
  const quietly = promise => promise.catch(err => console.error('Could not record a login:', err.message));

  async function recordLogin(req, who = null) {   // returns the new login id
    const id = crypto.randomBytes(12).toString('base64url');
    const at = new Date(now());
    const ip = clientIp(req);
    const { browser, system } = describeDevice(req.get('user-agent'));
    const user = who || crypto.createHash('sha256').update([ip, browser, system].join('|')).digest('hex').slice(0, 24);
    await quietly(store.addLogin({ _id: id, user, at, seenAt: at, ip, browser, system }));
    return id;
  }

  async function recordLogout(session) {
    if (!session || !session.id) return;
    seen.delete(session.id);
    await quietly(store.endLogin(session.id, new Date(now())));
  }

  const seen = new Map();                    // login id -> when last stored
  function recordSeen(session) {
    if (!session || !session.id || now() - (seen.get(session.id) || 0) < SEEN_EVERY_MS) return;
    if (seen.size > 5000) seen.clear();
    seen.set(session.id, now());
    quietly(store.loginSeen(session.id, new Date(now())));
  }

  return { router, recordLogin, recordLogout, recordSeen };
}

module.exports = { createAdmin, clientIp, describeDevice };
