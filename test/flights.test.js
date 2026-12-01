const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, stopMongo, clock, offset, ZIGZAG } = require('./helpers');
const { flightDistance } = require('../src/distance');
const Geo = require('../public/js/geo');

test.after(stopMongo);

function pointsFrom(metres, startIso = '2026-12-01T10:00:00Z', stepSec = 10) {
  return metres.map(([e, n], i) => ({
    ...offset(e, n), seq: i + 1,
    receivedAt: new Date(Date.parse(startIso) + i * stepSec * 1000).toISOString(),
  }));
}

test('10-point zig-zag: 330 m flown and an 80 m x 90 m area box', () => {
  const { summary } = flightDistance(pointsFrom(ZIGZAG));
  assert.equal(summary.flownM, 330);
  assert.equal(summary.areaBox.widthM, 80);
  assert.equal(summary.areaBox.heightM, 90);
  assert.equal(summary.straightLineM, Math.round(Math.hypot(80, 90) * 10) / 10);
  assert.equal(summary.startEndBox.alongSidesM, 170);
});

test('jitter below 3 m is not counted', () => {
  const pts = pointsFrom([[0, 0], [1, 1], [2, 0], [1, -1], [0, 0], [10, 0]]);
  const { summary } = flightDistance(pts);
  assert.equal(summary.flownM, 10);
  assert.equal(summary.ignoredSmallMoves, 4);
});

test('a GPS jump (fast out and straight back) is skipped; a real zig-zag is counted', () => {
  const jump = flightDistance(pointsFrom([[0, 0], [10, 0], [2000, 0], [11, 0], [20, 0]]));
  assert.equal(jump.summary.ignoredJumps, 1);
  assert.deepEqual(jump.jumpSeqs, [3]);
  assert.ok(Math.abs(jump.summary.flownM - 20) < 0.5);

  // Fast, but it moves on to a new place: counted.
  const zig = flightDistance(pointsFrom([[0, 0], [1000, 0], [1000, 1000]]));
  assert.equal(zig.summary.ignoredJumps, 0);
  assert.equal(zig.summary.flownM, 2000);
});

test('browser range summary matches the server', () => {
  const pts = pointsFrom(ZIGZAG);
  const d = flightDistance(pts);
  const withDist = pts.map(p => ({ ...p, recordedAt: p.receivedAt, distanceFromStartM: d.bySeq.get(p.seq) }));
  const whole = Geo.summaryBetween(withDist, 1, 10);
  assert.equal(whole.flownM, 330);
  const part = Geo.summaryUpTo(withDist, 4);       // start -> 4th point
  assert.equal(part.flownM, 110);
});

test('through the API: zig-zag flight, distances, then silence starts a new flight', async () => {
  const now = clock('2026-12-01T10:00:00Z');
  const srv = await startServer({ now });
  try {
    for (const [i, [e, n]] of ZIGZAG.entries()) {
      const { lat, lon } = offset(e, n);
      const r = await srv.post('/api/data', { json: { TrackerId: 'ZIG', Latitude: lat, Longitude: lon, TotalAcres: i * 0.25 } });
      assert.equal(r.status, 200);
      now.add(10000);
    }
    let d = (await srv.get('/api/data/ZIG')).body;
    assert.equal(d.sessions.length, 1);
    assert.equal(d.session.status, 'live');
    assert.equal(d.session.distance.flownM, 330);
    assert.equal(d.session.distance.areaBox.widthM, 80);
    assert.equal(d.session.distance.areaBox.heightM, 90);
    assert.equal(d.session.pointCount, 10);
    assert.equal(d.session.headingDeg, 0);              // last move was north
    assert.ok(d.session.current && !d.session.end);
    assert.equal(d.points[9].distanceFromStartM, 330);
    assert.equal(d.points[3].distanceFromStartM, 110);

    // 301 s of silence after the last point (offline after max(300 s, 3 x 10 s)).
    now.add(301000 - 10000);
    d = (await srv.get('/api/data/ZIG')).body;
    assert.equal(d.session.status, 'ended');
    assert.ok(d.session.end && !d.session.current);

    await srv.post('/api/data', { json: { TrackerId: 'ZIG', ...offset(0, 0) } });
    d = (await srv.get('/api/data/ZIG')).body;
    assert.equal(d.sessions.length, 2);
    assert.equal(d.sessions[0].status, 'ended');
    assert.equal(d.sessions[1].status, 'live');
    assert.equal(d.sessions[1].number, 2);
    assert.equal(d.latest.distanceFromStartM, 0);
  } finally {
    await srv.close(); await srv.drop();
  }
});

test('GPS jump through the API is marked gpsJump', async () => {
  const now = clock('2026-12-01T11:00:00Z');
  const srv = await startServer({ now });
  try {
    for (const [e, n] of [[0, 0], [10, 0], [2000, 0], [11, 0], [20, 0]]) {
      await srv.post('/api/data', { json: { TrackerId: 'JUMP', ...offset(e, n) } });
      now.add(10000);
    }
    const d = (await srv.get('/api/data/JUMP')).body;
    assert.equal(d.points[2].gpsJump, true);
    assert.equal(d.points.filter(p => p.gpsJump).length, 1);
    assert.equal(d.session.distance.ignoredJumps, 1);
  } finally {
    await srv.close(); await srv.drop();
  }
});
