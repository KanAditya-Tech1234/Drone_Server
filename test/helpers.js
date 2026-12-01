// Test helpers: an in-memory MongoDB (or MONGODB_URI_TEST) and a server on a free port.
const { MongoMemoryServer } = require('mongodb-memory-server');
const { start } = require('../server');

let mongo = null;
let dbCounter = 0;

async function mongoUri() {
  if (process.env.MONGODB_URI_TEST) return process.env.MONGODB_URI_TEST;
  if (!mongo) mongo = await MongoMemoryServer.create();
  return mongo.getUri();
}

// A fake clock the tests can move forward.
function clock(startIso = new Date().toISOString()) {
  let t = Date.parse(startIso);
  const now = () => t;
  now.set = iso => { t = Date.parse(iso); };
  now.add = ms => { t += ms; };
  return now;
}

// Starts a server with its own empty database. Returns helpers to call it.
async function startServer({ dbName = `drone_tag_test_${process.pid}_${++dbCounter}`, now, env = {} } = {}) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  const uri = await mongoUri();
  const s = await start({ uri, dbName, port: 0, now, quiet: true });
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const base = `http://127.0.0.1:${s.server.address().port}`;

  const call = async (method, url, { json, body, headers = {} } = {}) => {
    const init = { method, headers: { ...headers }, redirect: 'manual' };
    if (json !== undefined) { init.body = JSON.stringify(json); init.headers['Content-Type'] = 'application/json'; }
    else if (body !== undefined) init.body = body;
    const res = await fetch(base + url, init);
    const type = res.headers.get('content-type') || '';
    const data = type.includes('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, body: data };
  };

  return {
    ...s, base, dbName, uri,
    get: (url, o) => call('GET', url, o),
    post: (url, o) => call('POST', url, o),
    close: async () => { s.server.closeAllConnections(); await s.close(); },
    // Drops this test's database.
    drop: async () => {
      const { MongoClient } = require('mongodb');
      const c = new MongoClient(uri);
      await c.connect();
      await c.db(dbName).dropDatabase();
      await c.close();
    },
  };
}

async function stopMongo() {
  if (mongo) { await mongo.stop(); mongo = null; }
}

// Tiny valid-looking image files (only the first bytes matter for type detection).
const IMAGES = {
  jpeg: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]),
  png: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(60, 2)]),
  gif: Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(60, 3)]),
  webp: Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(60, 4)]),
  bmp: Buffer.concat([Buffer.from('BM'), Buffer.alloc(60, 5)]),
  tiff: Buffer.concat([Buffer.from('II*\0'), Buffer.alloc(60, 6)]),
  heic: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(60, 7)]),
  avif: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypavif'), Buffer.alloc(60, 8)]),
  svg: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
};

// Metres east/north of a base point -> { lat, lon }.
function offset(east, north, base = { lat: 23.0225, lon: 72.5714 }) {
  const R = 6371008.8;
  return {
    lat: base.lat + (north / R) * 180 / Math.PI,
    lon: base.lon + (east / (R * Math.cos(base.lat * Math.PI / 180))) * 180 / Math.PI,
  };
}

const ZIGZAG = [[0, 0], [40, 0], [80, 0], [80, 30], [40, 30], [0, 30], [0, 60], [40, 60], [80, 60], [80, 90]];

module.exports = { startServer, stopMongo, clock, IMAGES, offset, ZIGZAG };
