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

test('/api/flights reads and sends one flight, with the same numbers as /api/data', async () => {
  for (const [FlightId, n] of [[1, 5], [2, 4], [undefined, 1], [3, 6], [1, 1]]) {
    for (let i = 0; i < n; i++) await send('One', FlightId === 3 && i === 2 ? 5000 : i * 10, { FlightId });
  }
  const flight = async query => (await srv.get(`/api/flights/one${query}`)).body;
  const read1 = [];
  const find = srv.store.points.find;
  srv.store.points.find = function (filter, options) { read1.push({ filter, options }); return find.call(this, filter, options); };
  let two;
  try {
    const list = (await flight('')).sessions;
    read1.length = 0;
    two = await flight(`?flight=${list.find(s => s.flightId === 2).id}`);
    const whole = read1.filter(r => r.options.projection.lat);
    assert.equal(whole.length, 1);                      // whole points: only those of the chosen flight
    assert.deepEqual([whole[0].filter.seq.$gte, whole[0].filter.seq.$lte], [two.session.firstSeq, two.session.lastSeq]);
  } finally {
    delete srv.store.points.find;
  }
  assert.equal(two.points.length, 5);                   // 4 and the one without a FlightId

  const all = await read('One');
  assert.deepEqual(all.sessions.map(s => [s.flightId, s.pointCount]), [[2, 5], [3, 6], [1, 6]]);
  for (const s of all.sessions) {
    const d = await flight(`?flight=${s.id}`);
    assert.deepEqual(d.session, s);
    assert.deepEqual(d.points, all.points.filter(p => p.sessionId === s.id).map(({ sessionId, ...p }) => p));
    assert.deepEqual(d.sessions.map(x => x.id), all.sessions.map(x => x.id));
  }
  assert.equal((await flight('?flight=3')).session.id, all.session.id);      // unknown flight: the latest
  assert.equal((await flight('')).session.flightId, 1);
  assert.equal((await flight(`?flight=${two.session.id}&since=${two.points[3].seq}`)).points.length, 1);
  assert.equal((await srv.get('/api/flights/nobody')).status, 404);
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
  const mem = srv.store.cache.get('mem');
  srv.store.cache.set('mem', { ...mem, index: Object.assign(mem.index.slice(), { length: 100000 }) });
  await read('Live-A');
  assert.equal(srv.store.cache.has('old'), false);
  srv.store.cache.delete('mem');
  assert.equal((await read('Old')).pointCount, 1);
});
