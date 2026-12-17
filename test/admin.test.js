const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, stopMongo, clock } = require('./helpers');
const { describeDevice } = require('../src/admin');

test.after(stopMongo);

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const cookieOf = r => r.headers.get('set-cookie').split(';')[0];
const signIn = (srv, password, headers) => srv.post('/admin/api/login', { json: { username: 'admin', password }, headers });

async function withServer(options, fn) {
  const srv = await startServer(options);
  try { await fn(srv); } finally { await srv.close(); await srv.drop(); }
}

test('site logins are listed for the admin, grouped by address and device', () => withServer({}, async srv => {
  const visit = (ip, ua) => srv.post('/auth/login', { headers: { 'CF-Connecting-IP': ip, 'User-Agent': ua } });
  const r = await visit('203.0.113.5', CHROME);
  assert.deepEqual(r.body, { status: 'ok' });                    // nothing new for the visitor
  await visit('203.0.113.5', CHROME);
  await visit('198.51.100.7', IPHONE);

  const Cookie = cookieOf(await signIn(srv, 'admin123'));
  assert.equal((await srv.get('/admin', { headers: { Cookie } })).status, 200);
  const get = async url => (await srv.get(url, { headers: { Cookie } })).body;
  const d = await get('/admin/api/users');
  assert.deepEqual(d.totals, { users: 2, logins: 3, lastDay: 3, lastWeek: 3 });
  assert.equal(d.startPassword, true);
  const desk = d.users.find(u => u.ip === '203.0.113.5');
  assert.equal(desk.logins, 2);
  assert.equal(desk.browser, 'Chrome');
  assert.equal(desk.system, 'Windows');
  const history = (await get('/admin/api/logins')).logins;
  assert.equal(history.length, 3);
  assert.equal(history[0].system, 'iPhone');
  const one = (await get(`/admin/api/users/${desk.user}`)).logins;
  assert.equal(one.length, 2);
  assert.ok(one.every(l => l.ip === '203.0.113.5'));
  assert.equal((await srv.get('/admin/api/users/nobody', { headers: { Cookie } })).status, 404);
}));

test('admin pages need the admin login; the site login is not enough', () => withServer({}, async srv => {
  const site = cookieOf(await srv.post('/auth/login'));
  const forged = site.replace('dt_session', 'dt_admin');
  for (const Cookie of ['', site, forged]) {
    const page = await srv.get('/admin', { headers: { Cookie } });
    assert.equal(page.status, 302);
    assert.equal(page.headers.get('location'), '/admin/login');
    assert.equal((await srv.get('/admin/api/logins', { headers: { Cookie } })).status, 401);
    assert.equal((await srv.post('/admin/api/password', { json: { current: 'admin123', next: 'something-new' }, headers: { Cookie } })).status, 401);
  }
  assert.equal((await srv.get('/admin/login')).status, 200);
  const r = await signIn(srv, 'admin123');
  assert.match(r.headers.get('set-cookie'), /Path=\/admin; HttpOnly; SameSite=Strict/);
  const admin = cookieOf(r).replace('dt_admin', 'dt_session');
  assert.equal((await srv.get('/', { headers: { Cookie: admin } })).status, 302);
}));

test('changing the password ends other admin logins and survives a restart', async () => {
  const first = await startServer({ dbName: `drone_tag_admin_${process.pid}` });
  const one = { Cookie: cookieOf(await signIn(first, 'admin123')) };
  const two = { Cookie: cookieOf(await signIn(first, 'admin123')) };
  const change = (current, next) => first.post('/admin/api/password', { json: { current, next }, headers: one });
  assert.equal((await change('wrong-one', 'new-secret-1')).body.message, 'The current password is wrong.');
  assert.equal((await change('admin123', 'short')).status, 400);
  assert.equal((await change('admin123', 'admin123')).status, 400);
  const ok = await change('admin123', 'new-secret-1');
  assert.equal(ok.status, 200);
  assert.equal((await first.get('/admin/api/logins', { headers: two })).status, 401);
  assert.equal((await first.get('/admin/api/logins', { headers: { Cookie: cookieOf(ok) } })).body.startPassword, false);
  assert.ok(!JSON.stringify(await first.store.adminPassword()).includes('new-secret-1'));
  await first.close();

  const second = await startServer({ dbName: first.dbName });
  try {
    assert.equal((await signIn(second, 'admin123')).status, 401);
    assert.equal((await signIn(second, 'new-secret-1')).status, 200);
  } finally { await second.close(); await second.drop(); }
});

test('five wrong passwords lock that address for 15 minutes', async () => {
  const now = clock('2026-12-17T08:00:00Z');
  await withServer({ now }, async srv => {
    const from = ip => ({ 'CF-Connecting-IP': ip });
    const tries = await Promise.all(Array.from({ length: 8 }, () => signIn(srv, 'nope', from('203.0.113.9'))));
    assert.equal(tries.filter(r => r.status === 401).length, 5);
    assert.equal((await signIn(srv, 'admin123', from('203.0.113.9'))).status, 429);
    assert.equal((await signIn(srv, 'admin123', from('203.0.113.10'))).status, 200);
    now.add(15 * 60 * 1000 + 1);
    const r = await signIn(srv, 'admin123', from('203.0.113.9'));
    assert.equal(r.status, 200);
    now.add(2 * 60 * 60 * 1000);                                 // an admin login ends after 2 hours
    assert.equal((await srv.get('/admin/api/logins', { headers: { Cookie: cookieOf(r) } })).status, 401);
  });
});

test('ADMIN_PASSWORD replaces the start password', () => withServer({ env: { ADMIN_PASSWORD: 'from-the-env' } }, async srv => {
  assert.equal((await signIn(srv, 'admin123')).status, 401);
  assert.equal((await signIn(srv, 'from-the-env')).status, 200);
  assert.equal((await srv.post('/admin/api/login', { json: { username: 'root', password: 'from-the-env' } })).status, 401);
  assert.equal((await srv.post('/admin/api/login', { json: { username: { $ne: 1 }, password: { $ne: 1 } } })).status, 401);
}));

test('a login still works when it cannot be recorded; device names', () => withServer({}, async srv => {
  srv.store.addLogin = async () => { throw new Error('disk full'); };
  assert.equal((await srv.post('/auth/login')).status, 200);
  assert.deepEqual(describeDevice('Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36 EdgA/140.0'), { browser: 'Edge', system: 'Android' });
  assert.deepEqual(describeDevice(undefined), { browser: 'Unknown', system: 'Unknown' });
}));

test('logouts are recorded; a closed browser ends when its page was last heard from', async () => {
  const now = clock('2026-12-17T08:00:00Z');
  const MIN = 60 * 1000;
  await withServer({ now }, async srv => {
    const admin = { Cookie: cookieOf(await signIn(srv, 'admin123')) };
    const history = async () => (await srv.get('/admin/api/logins', { headers: admin })).body.logins;
    const a = { Cookie: cookieOf(await srv.post('/auth/login')) };
    assert.equal((await history())[0].state, 'online');
    now.add(10 * MIN);
    await srv.post('/auth/logout', { headers: a });
    await srv.post('/auth/logout', { headers: a });              // pressing again changes nothing
    let l = (await history())[0];
    assert.equal(l.state, 'logout');
    assert.equal(l.endAt, '2026-12-17T08:10:00.000Z');

    now.add(10 * MIN);
    const b = { Cookie: cookieOf(await srv.post('/auth/login')) };
    now.add(5 * MIN);
    await srv.get('/api/data', { headers: b });                  // the open map asks for news
    for (let i = 0; i < 50 && (await history())[0].state !== 'online'; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal((await history())[0].state, 'online');
    now.add(5 * MIN);                                            // browser closed: silence
    l = (await history())[0];
    assert.equal(l.state, 'left');
    assert.equal(l.endAt, '2026-12-17T08:25:00.000Z');
    assert.equal((await history())[1].state, 'logout');
  });
});

test('login cookies from before login ids still work', () => withServer({ env: { SESSION_SECRET: 'test-secret' } }, async srv => {
  const expires = String(Date.now() + 60000);
  const sig = require('node:crypto').createHmac('sha256', 'test-secret').update(expires).digest('base64url');
  const Cookie = `dt_session=${expires}.${sig}`;
  assert.equal((await srv.get('/', { headers: { Cookie } })).status, 200);
  assert.equal((await srv.post('/auth/logout', { headers: { Cookie } })).status, 200);
  assert.equal((await srv.get('/', { headers: { Cookie: Cookie + 'x' } })).status, 302);
}));

test('admin logins and logouts are recorded, apart from the visitors', () => withServer({}, async srv => {
  const ua = { 'User-Agent': CHROME };
  await signIn(srv, 'nope', ua);                                 // a wrong password is not a login
  const one = { Cookie: cookieOf(await signIn(srv, 'admin123', { ...ua, 'CF-Connecting-IP': '203.0.113.5' })) };
  const two = { Cookie: cookieOf(await signIn(srv, 'admin123', { 'User-Agent': IPHONE })) };
  assert.equal((await srv.post('/admin/api/logout', { headers: one })).status, 200);

  const changed = await srv.post('/admin/api/password', { json: { current: 'admin123', next: 'new-secret-1' }, headers: two });
  const Cookie = cookieOf(changed);                              // same login, new cookie
  const { logins } = (await srv.get('/admin/api/admins', { headers: { Cookie } })).body;
  assert.equal(logins.length, 2);
  assert.deepEqual(logins.map(l => [l.system, l.state, l.you]), [['iPhone', 'online', true], ['Windows', 'logout', false]]);
  assert.equal(logins[1].ip, '203.0.113.5');
  assert.equal((await srv.get('/admin/api/logins', { headers: { Cookie } })).body.logins.length, 0);
  assert.equal((await srv.get('/admin/api/users', { headers: { Cookie } })).body.totals.logins, 0);
  assert.equal((await srv.get('/admin/api/admins')).status, 401);
}));
