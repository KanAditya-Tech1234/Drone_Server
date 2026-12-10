const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, stopMongo, clock } = require('./helpers');
const { cell } = require('../src/csv');

test.after(stopMongo);

test('login button sets the cookie; pages redirect without it; logout clears it', async () => {
  const srv = await startServer();
  try {
    let r = await srv.get('/');
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/login?next=%2F');
    r = await srv.get('/drone?tracker=X');
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/login?next=%2Fdrone%3Ftracker%3DX');

    r = await srv.get('/login');
    assert.equal(r.status, 200);
    const html = r.body.toString();
    assert.match(html, /Log in/);
    assert.doesNotMatch(html, /<input/);

    r = await srv.post('/auth/login');
    assert.equal(r.status, 200);
    const setCookie = r.headers.get('set-cookie');
    assert.match(setCookie, /dt_session=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    // A browser-session cookie: no Max-Age or Expires, so closing the browser logs out.
    assert.doesNotMatch(setCookie, /Max-Age|Expires/i);
    const cookie = setCookie.split(';')[0];

    r = await srv.get('/', { headers: { Cookie: cookie } });
    assert.equal(r.status, 200);
    r = await srv.get('/drone', { headers: { Cookie: cookie } });
    assert.equal(r.status, 200);

    // A tampered cookie does not work.
    r = await srv.get('/', { headers: { Cookie: cookie.replace(/.$/, c => (c === 'A' ? 'B' : 'A')) } });
    assert.equal(r.status, 302);

    // Device API needs no login.
    r = await srv.post('/api/data', { json: { TrackerId: 'D1', Latitude: 23.1, Longitude: 72.1, BatteryStatus: '=cmd', BatteryHealth: -5 } });
    assert.equal(r.status, 200);

    // CSV export needs the login.
    r = await srv.get('/api/export/D1/csv');
    assert.equal(r.status, 401);
    r = await srv.get('/api/export/d1/csv', { headers: { Cookie: cookie } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/csv/);
    const csv = r.body.toString('utf8');
    assert.ok(csv.startsWith('﻿"tracker_id","date_time_ist"'));
    assert.match(csv, /"'=cmd"/);
    assert.match(csv, /"-5"/);
    assert.match(csv, /IST|\d{2}-\d{2}-\d{4} \d{2}:\d{2}:\d{2}/);

    r = await srv.post('/auth/logout', { headers: { Cookie: cookie } });
    assert.match(r.headers.get('set-cookie'), /dt_session=;/);
  } finally {
    await srv.close(); await srv.drop();
  }
});

test('a login ends after 12 hours even if the browser stays open', async () => {
  const now = clock('2026-12-10T08:00:00Z');
  const srv = await startServer({ now });
  try {
    const cookie = (await srv.post('/auth/login')).headers.get('set-cookie').split(';')[0];
    now.add(12 * 60 * 60 * 1000 - 1000);
    assert.equal((await srv.get('/', { headers: { Cookie: cookie } })).status, 200);
    now.add(2000);
    const r = await srv.get('/', { headers: { Cookie: cookie } });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/login?next=%2F');
  } finally {
    await srv.close(); await srv.drop();
  }
});

test('CSV cell protection', () => {
  assert.equal(cell('=SUM(A1)'), '"\'=SUM(A1)"');
  assert.equal(cell('@x'), '"\'@x"');
  assert.equal(cell(-5), '"-5"');
  assert.equal(cell('-5'), '"\'-5"');
  assert.equal(cell('a "q"'), '"a ""q"""');
  assert.equal(cell(null), '""');
});

test('data and logins survive a server restart', async () => {
  const first = await startServer({ dbName: `drone_tag_restart_${process.pid}` });
  const r = await first.post('/api/data', { json: { TrackerId: 'KEEP', Latitude: 23.2, Longitude: 72.2, FlightId: 3 } });
  assert.equal(r.status, 200);
  await first.post('/api/data', { json: { intervalMs: 20000 } });
  const cookie = (await first.post('/auth/login')).headers.get('set-cookie').split(';')[0];
  await first.close();

  const second = await startServer({ dbName: first.dbName });
  try {
    const d = (await second.get('/api/data/KEEP')).body;
    assert.equal(d.pointCount, 1);
    assert.equal(d.latest.flightId, 3);
    assert.equal(d.intervalMs, 20000);
    // The cookie signing key is kept in the database, so the login still works.
    assert.equal((await second.get('/', { headers: { Cookie: cookie } })).status, 200);
    // New seq numbers keep increasing after the restart.
    await second.post('/api/data', { json: { TrackerId: 'KEEP', Latitude: 23.3, Longitude: 72.3 } });
    const pts = (await second.get('/api/data/KEEP')).body.points;
    assert.ok(pts[1].seq > pts[0].seq);
  } finally {
    await second.close(); await second.drop();
  }
});

test('server refuses to start without MONGODB_URI', async () => {
  const { start } = require('../server');
  const saved = process.env.MONGODB_URI;
  delete process.env.MONGODB_URI;
  try {
    await assert.rejects(start({ uri: undefined, port: 0, quiet: true }), /MONGODB_URI is not set/);
  } finally {
    if (saved !== undefined) process.env.MONGODB_URI = saved;
  }
});
