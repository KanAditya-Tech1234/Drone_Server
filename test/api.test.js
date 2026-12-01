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
  return { points: d.body.pointCount, photos: d.body.photoCount };
}

test('JSON position with all six new fields', async () => {
  const r = await srv.post('/api/data', { json: FULL });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { status: 'ok', intervalMs: 10000, photoId: null });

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

  // A refused image upload stores no image either.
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

test('body errors: empty, bad JSON, base64 image in JSON, not an image', async () => {
  let r = await srv.post('/api/data', { body: '' });
  assert.equal(r.body.message, 'empty body — send JSON, form-data or an image file');
  r = await srv.post('/api/data', { body: '{"TrackerId": ', headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.body.message, 'invalid JSON');
  r = await srv.post('/api/data', { json: { ...FULL, Image: 'aGVsbG8=' } });
  assert.equal(r.body.message, 'images are not accepted inside JSON — send the image file as form-data or as the raw request body');
  r = await srv.post('/api/data?trackerId=X&lat=1&lon=1', { body: 'hello this is not an image', headers: { 'Content-Type': 'text/plain' } });
  assert.equal(r.body.message, 'body is not an image — send JSON, form-data, or an image file with Content-Type image/...');
});

test('JSON with a wrong Content-Type is still read as JSON', async () => {
  const r = await srv.post('/api/data', { body: JSON.stringify({ TrackerId: 'modem', Latitude: 23.2, Longitude: 72.6 }), headers: { 'Content-Type': 'application/octet-stream' } });
  assert.equal(r.status, 200);
});

test('form-data with image and all six fields: point + image linked', async () => {
  const form = new FormData();
  for (const [k, v] of Object.entries({ ...FULL, TrackerId: 'FORM-01' })) form.append(k, String(v));
  form.append('image', new Blob([IMAGES.png], { type: 'image/png' }), 'shot.png');
  const r = await srv.post('/api/data', { body: form });
  assert.equal(r.status, 200);
  assert.match(r.body.photoId, /^[0-9a-f]{24}$/);

  const d = (await srv.get('/api/data/form-01')).body;
  assert.equal(d.latest.photoId, r.body.photoId);
  assert.equal(d.latest.photoUrl, `/api/data/FORM-01?photo=${r.body.photoId}`);
  assert.equal(d.latest.totalAcres, 152.75);
  assert.equal(d.photos.length, 1);
  const ph = d.photos[0];
  assert.equal(ph.mime, 'image/png');
  assert.equal(ph.originalName, 'shot.png');
  assert.equal(ph.size, IMAGES.png.length);
  assert.equal(ph.flightId, 12);
  assert.equal(ph.sessionAcres, 7.25);
  assert.equal(ph.altitude, '15m');
  assert.ok(ph.seq < d.latest.seq);

  const img = await srv.get(ph.url);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
  assert.match(img.headers.get('cache-control'), /max-age=86400/);
  assert.ok(Buffer.compare(img.body, IMAGES.png) === 0);
});

test('raw image body with details in the URL; ?photo=latest; image without GPS fix', async () => {
  const q = 'trackerId=CAM-01&lat=23.0583&lon=72.5214&alt=20&ts=2026-10-27%2010:00:20&filename=photo.jpg&FlightId=12&BatteryHealth=94&BatteryStatus=GOOD&FlightAcres=2.5&SessionAcres=7.25&TotalAcres=152.75';
  let r = await srv.post(`/api/data?${q}`, { body: IMAGES.jpeg, headers: { 'Content-Type': 'image/jpeg' } });
  assert.equal(r.status, 200);
  const first = r.body.photoId;

  // No fix: stored as an image only.
  r = await srv.post('/api/data?trackerId=CAM-01&lat=0&lon=0', { body: IMAGES.gif, headers: { 'Content-Type': 'application/octet-stream' } });
  assert.equal(r.status, 200);
  const second = r.body.photoId;

  const d = (await srv.get('/api/data/CAM-01')).body;
  assert.equal(d.pointCount, 1);
  assert.equal(d.photoCount, 2);
  assert.equal(d.latest.photoId, first);
  assert.equal(d.latest.batteryHealth, 94);
  assert.equal(d.photos[1].lat, null);
  assert.equal(d.latestPhoto.id, second);

  const latest = await srv.get('/api/data/cam-01?photo=latest');
  assert.equal(latest.headers.get('content-type'), 'image/gif');
  assert.equal(latest.headers.get('cache-control'), 'no-store');

  assert.equal((await srv.get('/api/data/CAM-01?photo=000000000000000000000000')).status, 404);
  assert.equal((await srv.get('/api/data/DRONE-01?photo=' + first)).status, 404);   // another drone's image
});

test('any image type accepted, SVG refused', async () => {
  for (const type of ['jpeg', 'png', 'gif', 'webp', 'bmp', 'tiff', 'heic', 'avif']) {
    const r = await srv.post('/api/data?trackerId=TYPES&lat=23.3&lon=72.3', { body: IMAGES[type], headers: { 'Content-Type': 'application/octet-stream' } });
    assert.equal(r.status, 200, type);
  }
  // Camera RAW: no signature, trusted from the extension.
  let r = await srv.post('/api/data?trackerId=TYPES&lat=23.3&lon=72.3&filename=shot.dng', { body: Buffer.alloc(100, 9), headers: { 'Content-Type': 'application/octet-stream' } });
  assert.equal(r.status, 200);
  const photos = (await srv.get('/api/data/TYPES')).body.photos;
  assert.deepEqual(photos.map(p => p.mime), ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff', 'image/heic', 'image/avif', 'image/x-adobe-dng']);

  const before = await counts();
  r = await srv.post('/api/data?trackerId=SVG&lat=23.3&lon=72.3&filename=x.svg', { body: IMAGES.svg, headers: { 'Content-Type': 'image/svg+xml' } });
  assert.equal(r.status, 400);
  const form = new FormData();
  form.append('TrackerId', 'SVG');
  form.append('image', new Blob([IMAGES.svg], { type: 'image/svg+xml' }), 'x.svg');
  r = await srv.post('/api/data', { body: form });
  assert.equal(r.status, 400);
  // A file claiming to be JPEG whose bytes are not JPEG is refused too.
  r = await srv.post('/api/data?trackerId=SVG&lat=23.3&lon=72.3&filename=x.jpg', { body: Buffer.alloc(100, 1), headers: { 'Content-Type': 'image/jpeg' } });
  assert.equal(r.status, 400);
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

test('MAX_IMAGES keeps only the newest images', async () => {
  const other = await startServer({ env: { MAX_IMAGES: '2' } });
  try {
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const r = await other.post('/api/data?trackerId=MAX&lat=23.1&lon=72.1', { body: IMAGES.jpeg, headers: { 'Content-Type': 'image/jpeg' } });
      ids.push(r.body.photoId);
    }
    const d = (await other.get('/api/data/MAX')).body;
    assert.deepEqual(d.photos.map(p => p.id), ids.slice(1));
    assert.equal(d.points[0].photoId, undefined);      // its image was deleted
    assert.equal(d.points[1].photoId, ids[1]);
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
