// What the pages load: light replies for the live map, and points kept in memory.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, stopMongo, clock, offset } = require('./helpers');

let srv;
const now = clock('2026-12-01T10:00:00Z');
const send = async (TrackerId, east, extra = {}) => {
  const r = await srv.post('/api/data', { json: { TrackerId, ...offset(east, 0), ...extra } });
  assert.equal(r.status, 200);
  now.add(10000);
};
const read = async (id, query = '') => (await srv.get(`/api/data/${id}${query}`)).body;

test.before(async () => { srv = await startServer({ now }); });
test.after(async () => { await srv.close(); await srv.drop(); await stopMongo(); });

test('/api/live gives one latest position per drone and no history', async () => {
  for (let i = 0; i < 40; i++) await send('Live-A', i * 10, { FlightId: 1, BatteryHealth: 90 - i });
  await send('Live-B', 500, { FlightId: 4 });
  const { body } = await srv.get('/api/live');
  assert.deepEqual(body.drones.map(d => d.trackerId), ['Live-A', 'Live-B']);
  assert.equal(body.points, undefined);
  const full = await read('live-a');
  const a = body.drones[0];
  assert.equal(a.lon, full.latest.lon);
  assert.equal(a.batteryHealth, 51);
  assert.equal(a.status, 'live');
  assert.equal(a.headingDeg, full.session.headingDeg);
  assert.equal(a.lastSeenAt, full.session.lastSeenAt);
  assert.deepEqual((await srv.get('/api/trackers')).body.trackers, ['Live-A', 'Live-B']);

  now.add(301000);
  assert.equal((await srv.get('/api/live')).body.drones[1].status, 'ended');
});

test('points already read are not read from the database again', async () => {
  for (let i = 0; i < 120; i++) await send('Mem', i * 10, { FlightId: 1 });
  await read('Mem');
  const asked = [];
  const find = srv.store.points.find;
  srv.store.points.find = function (filter, ...rest) { asked.push(filter); return find.call(this, filter, ...rest); };
  try {
    await send('Mem', 2000, { FlightId: 2 });
    const d = await read('Mem');
    assert.equal(d.pointCount, 121);
    assert.deepEqual(d.sessions.map(s => s.pointCount), [120, 1]);
    assert.equal(asked.length, 1);
    assert.ok(asked[0].seq.$gt > 0);                    // only the newest points were asked for
  } finally {
    delete srv.store.points.find;
  }
  // The memory gives the same reply as a fresh read.
  const cached = await read('Mem');
  srv.store.cache.clear();
  assert.deepEqual(await read('Mem'), cached);
});

test('a point stored late, and points deleted in the database, are noticed', async () => {
  for (let i = 0; i < 4; i++) await send('Late', i * 10, { FlightId: 1 });
  const all = await srv.store.points.find({ trackerKey: 'late' }).sort({ seq: 1 }).toArray();
  await srv.store.points.deleteOne({ _id: all[2]._id });
  assert.deepEqual((await read('Late')).points.map(p => p.seq), [0, 1, 3].map(i => all[i].seq));
  await srv.store.points.insertOne(all[2]);             // a lower seq arrives after a higher one
  assert.deepEqual((await read('Late')).points.map(p => p.seq), all.map(p => p.seq));
  await srv.store.points.deleteMany({ trackerKey: 'late', seq: { $lte: all[1].seq } });
  assert.equal((await read('Late')).pointCount, 2);
  await srv.store.points.deleteMany({ trackerKey: 'late' });
  assert.equal((await srv.get('/api/data/Late')).status, 404);
});

test('memory limit: the drone looked at longest ago is dropped, the data stays right', async () => {
  await send('Old', 0);
  await read('Old');
  await read('Mem');
  const big = srv.store.cache.get('mem');
  srv.store.cache.set('mem', Object.assign(big.slice(), { length: 100000 }));
  await read('Live-A');
  assert.equal(srv.store.cache.has('old'), false);
  srv.store.cache.delete('mem');
  assert.equal((await read('Old')).pointCount, 1);
});
