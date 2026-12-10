const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, stopMongo, clock, IMAGES } = require('./helpers');

let srv;
test.before(async () => { srv = await startServer(); });
test.after(async () => { await srv.close(); await srv.drop(); await stopMongo(); });

const FULL = {
  TrackerId: 'DRONE-01', Latitude: '23.057984', Longitude: '72.521018', Altitude: '15',
  Timestamp: '2026-11-20 10:00:00', FlightId: 12, BatteryHealth: 96, BatteryStatus: 'GOOD',
  FlightAcres: 2.5, SessionAcres: 7.25, TotalAcres: 152.75,
};

async function counts() {
  const d = await srv.get('/api/data');
  return { points: d.body.pointCount };
}

test('JSON position with all six new fields', async () => {
  const r = await srv.post('/api/data', { json: FULL });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { status: 'ok', intervalMs: 10000 });

  const d = await srv.get('/api/data/DRONE-01');
  assert.equal(d.status, 200);
  assert.equal(d.headers.get('cache-control'), 'no-store');
  const p = d.body.latest;
  assert.equal(p.trackerId, 'DRONE-01');
  assert.equal(p.lat, 23.057984);
  assert.equal(p.lon, 72.521018);
  assert.equal(p.altitude, '15m');
  assert.equal(p.maplink, 'https://maps.google.com/?q=23.057984,72.521018');
  assert.equal(p.flightId, 12);
  assert.equal(p.batteryHealth, 96);
  assert.equal(p.batteryStatus, 'GOOD');
  assert.equal(p.flightAcres, 2.5);
  assert.equal(p.sessionAcres, 7.25);
  assert.equal(p.totalAcres, 152.75);
  assert.equal(typeof p.seq, 'number');
  assert.ok(p.receivedAt.endsWith('Z'));
  assert.equal(p.distanceFromStartM, 0);
  assert.equal(p.photoId, undefined);
});

test('field spellings: lower case, snake case, text numbers; missing = null', async () => {
  const r = await srv.post('/api/data', {
    json: { trackerId: 'spell-1', lat: 23.1, lng: '72.5', flight_id: '7', battery_health: '-3', battstatus: 'LOW', flight_acres: '3', session_acres: '4.5' },
  });
  assert.equal(r.status, 200);
  const p = (await srv.get('/api/data/spell-1')).body.latest;
  assert.equal(p.flightId, 7);
  assert.equal(p.batteryHealth, -3);
  assert.equal(p.batteryStatus, 'LOW');
  assert.equal(p.flightAcres, 3);
  assert.equal(p.sessionAcres, 4.5);
  assert.equal(p.totalAcres, null);
  assert.equal(p.altitude, null);
});

test('whole-number and decimal rules with exact messages, nothing stored', async () => {
  const before = await counts();
  let r = await srv.post('/api/data', { json: { ...FULL, FlightId: 1.5, BatteryHealth: 'abc' } });
  assert.equal(r.status, 400);
  assert.equal(r.body.message, 'FlightId must be a whole number; BatteryHealth must be a whole number');

  r = await srv.post('/api/data', { json: { ...FULL, TotalAcres: 'lots' } });
  assert.equal(r.body.message, 'TotalAcres must be a number (decimals allowed, e.g. 3.75)');

  r = await srv.post('/api/data', { json: { ...FULL, BatteryStatus: 'x'.repeat(41) } });
  assert.equal(r.body.message, 'BatteryStatus must be text up to 40 characters (e.g. "GOOD", "LOW")');

  r = await srv.post('/api/data', { json: { TrackerId: 'X' } });
  assert.equal(r.body.message, 'invalid or missing coordinates (Latitude/Longitude)');

  r = await srv.post('/api/data', { json: { TrackerId: 'X', Latitude: 91, Longitude: 10 } });
  assert.equal(r.status, 400);

  // A refused form-data upload (with a file attached) stores nothing either.
  const form = new FormData();
  form.append('TrackerId', 'REFUSED');
  form.append('Latitude', '23.1');
  form.append('Longitude', '72.5');
  form.append('FlightId', '2.5');
  form.append('image', new Blob([IMAGES.jpeg], { type: 'image/jpeg' }), 'a.jpg');
  r = await srv.post('/api/data', { body: form });
  assert.equal(r.status, 400);
  assert.equal(r.body.message, 'FlightId must be a whole number');

  assert.deepEqual(await counts(), before);
  assert.equal((await srv.get('/api/data/REFUSED')).status, 404);
});

test('body errors: empty, bad JSON, not JSON', async () => {
  let r = await srv.post('/api/data', { body: '' });
  assert.equal(r.status, 400);
  assert.equal(r.body.message, 'empty body — send the position as JSON or form-data');
  r = await srv.post('/api/data', { body: '{"TrackerId": ', headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.body.message, 'invalid JSON');
  r = await srv.post('/api/data', { body: 'hello', headers: { 'Content-Type': 'text/plain' } });
  assert.equal(r.body.message, 'send the position as JSON or form-data (images are not stored)');
});

test('JSON with a wrong Content-Type is still read as JSON', async () => {
  const r = await srv.post('/api/data', { body: JSON.stringify({ TrackerId: 'modem', Latitude: 23.2, Longitude: 72.6 }), headers: { 'Content-Type': 'application/octet-stream' } });
  assert.equal(r.status, 200);
});

test('form-data: all six fields stored, an attached image is ignored', async () => {
  const form = new FormData();
  for (const [k, v] of Object.entries({ ...FULL, TrackerId: 'FORM-01' })) form.append(k, String(v));
  form.append('image', new Blob([IMAGES.jpeg], { type: 'image/jpeg' }), 'shot.jpg');
  const r = await srv.post('/api/data', { body: form });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { status: 'ok', intervalMs: 10000 });

  const d = (await srv.get('/api/data/form-01')).body;
  assert.equal(d.pointCount, 1);
  assert.equal(d.latest.totalAcres, 152.75);
  assert.equal(d.latest.sessionAcres, 7.25);
  assert.equal(d.latest.photoId, undefined);
  assert.equal(d.photos, undefined);
  assert.equal(d.photoCount, undefined);
});

test('older camera upload: position from the URL is stored, the image body is ignored', async () => {
  const q = 'trackerId=CAM-01&lat=23.0583&lon=72.5214&alt=20&ts=2026-10-27%2010:00:20&filename=photo.jpg&FlightId=12&BatteryHealth=94&BatteryStatus=GOOD&FlightAcres=2.5&SessionAcres=7.25&TotalAcres=152.75';
  let r = await srv.post(`/api/data?${q}`, { body: IMAGES.jpeg, headers: { 'Content-Type': 'image/jpeg' } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { status: 'ok', intervalMs: 10000 });
  const d = (await srv.get('/api/data/CAM-01')).body;
  assert.equal(d.pointCount, 1);
  assert.equal(d.latest.batteryHealth, 94);
  assert.equal(d.latest.altitude, '20m');

  // No position anywhere: refused, nothing stored.
  const before = await counts();
  r = await srv.post('/api/data?trackerId=CAM-01', { body: IMAGES.jpeg, headers: { 'Content-Type': 'image/jpeg' } });
  assert.equal(r.status, 400);
  assert.equal(r.body.message, 'send the position as JSON or form-data (images are not stored)');
  r = await srv.post('/api/data?trackerId=CAM-01&lat=0&lon=0', { body: IMAGES.jpeg, headers: { 'Content-Type': 'image/jpeg' } });
  assert.equal(r.status, 400);
  assert.equal(r.body.message, 'invalid or missing coordinates (Latitude/Longitude)');
  assert.deepEqual(await counts(), before);
});

test('case-insensitive tracker IDs, ?since=, unknown tracker 404', async () => {
  await srv.post('/api/data', { json: { TrackerId: 'Case-Drone', Latitude: 23.4, Longitude: 72.4 } });
  await srv.post('/api/data', { json: { TrackerId: 'CASE-DRONE', Latitude: 23.41, Longitude: 72.4 } });
  const d = (await srv.get('/api/data/case-drone')).body;
  assert.equal(d.pointCount, 2);
  assert.equal(d.trackerId, 'Case-Drone');
  assert.equal(d.trackers.filter(t => t.toLowerCase() === 'case-drone').length, 1);

  const since = (await srv.get(`/api/data/CASE-drone?since=${d.points[0].seq}`)).body;
  assert.equal(since.points.length, 1);
  assert.equal(since.points[0].seq, d.points[1].seq);
  assert.equal(since.pointCount, 2);

  const missing = await srv.get('/api/data/NOPE');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.message, 'no data for tracker "NOPE"');
  assert.ok(missing.body.trackers.includes('Case-Drone'));
});

test('GET /api/data returns every drone with trackerStatus', async () => {
  const d = (await srv.get('/api/data')).body;
  assert.equal(d.status, 'ok');
  assert.equal(d.trackerId, null);
  assert.equal(d.sessions, undefined);
  const st = d.trackerStatus.find(t => t.trackerId === 'DRONE-01');
  assert.equal(st.intervalMs, 10000);
  assert.equal(st.session.status, 'live');
  assert.ok(d.points.length >= 1);
});

test('settings: delay, reset refused without ALLOW_RESET, unknown action', async () => {
  let r = await srv.post('/api/data', { json: { intervalMs: 15000 } });
  assert.deepEqual(r.body, { status: 'ok', message: 'delay updated', intervalMs: 15000 });
  r = await srv.post('/api/data', { json: FULL });
  assert.equal(r.body.intervalMs, 15000);
  r = await srv.post('/api/data', { json: { intervalMs: 500 } });
  assert.equal(r.status, 400);
  r = await srv.post('/api/data', { json: { action: 'reset' } });
  assert.equal(r.status, 403);
  r = await srv.post('/api/data', { json: { action: 'explode' } });
  assert.equal(r.status, 400);
  assert.equal(r.body.message, 'unknown action (only "reset" is supported)');
  const form = new FormData();
  form.append('intervalMs', '10000');
  r = await srv.post('/api/data', { body: form });
  assert.equal(r.body.intervalMs, 10000);
});

test('health, security headers, unknown API route', async () => {
  const h = await srv.get('/health');
  assert.equal(h.status, 200);
  assert.equal(h.body.status, 'ok');
  assert.equal(h.body.success, true);
  assert.equal(h.body.database, 'connected');
  assert.equal(typeof h.body.storageUsedMB, 'number');
  assert.equal(h.headers.get('cache-control'), 'no-store');
  assert.equal(h.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(h.headers.get('referrer-policy'));
  assert.match(h.headers.get('content-security-policy'), /script-src 'self' https:\/\/unpkg.com/);

  const u = await srv.get('/api/nothing');
  assert.equal(u.status, 404);
  assert.equal(u.body.status, 'error');
});

test('reset works when ALLOW_RESET=true', async () => {
  const other = await startServer({ env: { ALLOW_RESET: 'true' } });
  try {
    await other.post('/api/data', { json: FULL });
    const r = await other.post('/api/data', { json: { action: 'reset' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.message, 'cleared');
    assert.equal((await other.get('/api/data')).body.pointCount, 0);
  } finally {
    await other.close(); await other.drop();
  }
});

test('IST device timestamps', async () => {
  const now = clock('2026-12-01T10:00:30Z');
  const other = await startServer({ now });
  try {
    await other.post('/api/data', { json: { TrackerId: 'T', Latitude: 23.1, Longitude: 72.1, Timestamp: '2026-12-01 15:30:00' } });
    await other.post('/api/data', { json: { TrackerId: 'T', Latitude: 23.1, Longitude: 72.1, Timestamp: '2026-12-01T09:59:00Z' } });
    await other.post('/api/data', { json: { TrackerId: 'T', Latitude: 23.1, Longitude: 72.1, Timestamp: String(Date.parse('2026-12-01T09:58:00Z') / 1000) } });
    await other.post('/api/data', { json: { TrackerId: 'T', Latitude: 23.1, Longitude: 72.1, Timestamp: '2027-06-01 10:00:00' } });   // far future
    await other.post('/api/data', { json: { TrackerId: 'T', Latitude: 23.1, Longitude: 72.1 } });
    const pts = (await other.get('/api/data/T')).body.points;
    assert.equal(pts[0].recordedAt, '2026-12-01T10:00:00.000Z');
    assert.equal(pts[0].timeSource, 'device');
    assert.equal(pts[1].recordedAt, '2026-12-01T09:59:00.000Z');
    assert.equal(pts[2].recordedAt, '2026-12-01T09:58:00.000Z');
    assert.equal(pts[3].timeSource, 'server');
    assert.equal(pts[3].recordedAt, '2026-12-01T10:00:30.000Z');
    assert.equal(pts[4].timeSource, 'server');
  } finally {
    await other.close(); await other.drop();
  }
});
