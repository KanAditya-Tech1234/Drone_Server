// The Express app: device API, login, the two pages and the CSV export.

const path = require('path');
const express = require('express');
const multer = require('multer');
const { createAuth } = require('./auth');
const { createAdmin } = require('./admin');
const { readReport, hasCoordinates } = require('./fields');
const { buildSessions, splitFlights, summarize, describe } = require('./sessions');
const { pointsToCsv, toIST } = require('./csv');

// Big enough that an old camera upload is read and thrown away instead of refused.
const MAX_BODY_BYTES = 15 * 1024 * 1024;
const MAX_JSON_BYTES = 1024 * 1024;
const MIN_INTERVAL_MS = 1000;
const MAX_INTERVAL_MS = 300000;
const ROOT = path.join(__dirname, '..');

const CSP = [
  "default-src 'self'",
  "script-src 'self' https://unpkg.com",
  "style-src 'self' 'unsafe-inline' https://unpkg.com",
  "img-src 'self' data: https://*.tile.openstreetmap.org https://tile.openstreetmap.org https://server.arcgisonline.com https://unpkg.com",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

// Express 4 does not catch errors thrown by async handlers by itself.
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const fail = (res, code, message, extra = {}) => res.status(code).json({ status: 'error', message, ...extra });

// Images are not stored. A file inside form-data (older firmware) is read and
// dropped as it streams in, never kept in memory; the text fields are still used.
const discardFiles = {
  _handleFile(req, file, cb) {
    file.stream.on('error', cb);
    file.stream.on('end', () => cb(null, {}));
    file.stream.resume();
  },
  _removeFile(req, file, cb) { cb(null); },
};

function createApp({ store, sessionSecret, offlineAfterSeconds = 300, allowReset = false, adminPassword, now = Date.now, startedAt = new Date().toISOString() }) {
  const app = express();
  const auth = createAuth({ secret: sessionSecret, now });
  app.disable('x-powered-by');
  app.set('trust proxy', 1);              // Render sits behind a proxy (https, client IP)
  app.set('query parser', 'simple');

  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': CSP,
    });
    next();
  });

  const offlineAfterMs = () => Math.max(Math.max(10, offlineAfterSeconds) * 1000, 3 * store.intervalMs);
  const sessionsOf = (points, distanceBySeq, jumpSeqs, sessionBySeq) =>
    buildSessions(points, { now: now(), offlineAfterMs: offlineAfterMs(), distanceBySeq, jumpSeqs, sessionBySeq });

  // ------------------------------------------------------------------
  // Pages
  // ------------------------------------------------------------------
  const page = name => (req, res) => res.set('Cache-Control', 'no-store').sendFile(path.join(ROOT, 'views', name));
  app.get('/login', page('login.html'));
  app.get('/', auth.requirePage, page('map.html'));
  app.get('/drone', auth.requirePage, page('drone.html'));
  const admin = createAdmin({ store, secret: sessionSecret, page, now, startPassword: adminPassword });
  app.post('/auth/login', wrap(async (req, res) => {
    auth.login(req, res, await admin.recordLogin(req));
  }));
  app.post('/auth/logout', wrap(async (req, res) => {
    await admin.recordLogout(auth.session(req));
    auth.logout(req, res);
  }));
  app.use('/admin', admin.router);
  // The open pages ask /api for news every few seconds: that shows who is still there.
  app.use('/api', (req, res, next) => { admin.recordSeen(auth.session(req)); next(); });
  app.use(express.static(path.join(ROOT, 'public'), { index: false, maxAge: 0 }));

  // ------------------------------------------------------------------
  // GET /health
  // ------------------------------------------------------------------
  app.get('/health', wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await store.ping();
      const storageUsedMB = await store.storageUsedMB();
      res.json({
        status: 'ok', success: true, message: 'Drone Tag API is running',
        startedAt, serverTime: new Date(now()).toISOString(), database: 'connected', storageUsedMB,
      });
    } catch (err) {
      res.status(503).json({
        status: 'error', success: false, message: 'database not reachable',
        startedAt, serverTime: new Date(now()).toISOString(), database: 'disconnected',
      });
    }
  }));

  // ------------------------------------------------------------------
  // POST /api/data
  // ------------------------------------------------------------------
  const formUpload = multer({
    storage: discardFiles,
    limits: { fileSize: MAX_BODY_BYTES, files: 5, fields: 50, fieldSize: 64 * 1024 },
  });
  function readBody(req, res, next) {
    if (req.is('multipart/form-data')) return formUpload.any()(req, res, next);
    return express.raw({ type: () => true, limit: MAX_BODY_BYTES })(req, res, next);
  }

  async function handleSetting(data, res) {
    if (data.action !== undefined) {
      if (data.action !== 'reset') return fail(res, 400, 'unknown action (only "reset" is supported)');
      if (!allowReset) return fail(res, 403, 'reset is turned off on this server (set ALLOW_RESET=true to allow it)');
      await store.reset();
      return res.json({ status: 'ok', message: 'cleared', intervalMs: store.intervalMs });
    }
    const intervalMs = Number(data.intervalMs);
    if (!Number.isInteger(intervalMs) || intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS) {
      return fail(res, 400, `intervalMs must be a whole number between ${MIN_INTERVAL_MS} and ${MAX_INTERVAL_MS}`);
    }
    await store.setInterval(intervalMs);
    return res.json({ status: 'ok', message: 'delay updated', intervalMs });
  }

  async function save(res, data) {
    const { errors, report } = readReport(data);
    if (errors.length) return fail(res, 400, errors.join('; '));
    const receivedAt = new Date(now()).toISOString();
    await store.storeReport(report, receivedAt);
    console.log(`[${receivedAt}] ${report.trackerId} -> ${report.lat}, ${report.lon}`);
    return res.json({ status: 'ok', intervalMs: store.intervalMs });
  }

  app.post('/api/data', readBody, wrap(async (req, res) => {
    // ---- B) form-data (a file in it is ignored) ----
    if (req.is('multipart/form-data')) {
      const fields = req.body || {};
      if (!hasCoordinates(fields) && (fields.intervalMs !== undefined || fields.action !== undefined)) {
        return handleSetting(fields, res);
      }
      return save(res, fields);
    }

    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

    // ---- A) JSON ---- (worked out from the body: a modem may send a wrong Content-Type)
    const looksLikeJson = /^\s*[{[]/.test(body.toString('utf8', 0, 16));
    if (body.length && (looksLikeJson || req.is('application/json'))) {
      if (body.length > MAX_JSON_BYTES) return fail(res, 413, 'JSON body too large (max 1 MB)');
      let data;
      try {
        data = JSON.parse(body.toString('utf8'));
      } catch (err) {
        return fail(res, 400, 'invalid JSON');
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) return fail(res, 400, 'JSON body must be an object');
      if (!hasCoordinates(data) && (data.intervalMs !== undefined || data.action !== undefined)) {
        return handleSetting(data, res);
      }
      return save(res, data);
    }

    // ---- Older camera firmware: position in the URL, the body (an image) is ignored ----
    if (hasCoordinates(req.query)) return save(res, req.query);
    return fail(res, 400, body.length
      ? 'send the position as JSON or form-data (images are not stored)'
      : 'empty body — send the position as JSON or form-data');
  }));

  // ------------------------------------------------------------------
  // GET /api/trackers (drone names) and GET /api/live (for the live map:
  // each drone's latest position only, no history)
  // ------------------------------------------------------------------
  app.get('/api/trackers', wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store').json({ status: 'ok', trackers: await store.trackerList() });
  }));

  app.get('/api/live', wrap(async (req, res) => {
    const trackers = await store.trackerList();
    const drones = await Promise.all(trackers.map(async trackerId => {
      const points = await store.latestPoints(trackerId.toLowerCase());
      const flight = sessionsOf(points).pop();
      if (!flight) return null;
      const last = points.find(p => p.seq === flight.lastSeq);
      return {
        trackerId, status: flight.status, lastSeenAt: flight.lastSeenAt,
        lat: last.lat, lon: last.lon, headingDeg: flight.headingDeg,
        batteryHealth: last.batteryHealth, batteryStatus: last.batteryStatus,
      };
    }));
    res.set('Cache-Control', 'no-store').json({
      status: 'ok', serverTime: new Date(now()).toISOString(), drones: drones.filter(Boolean),
    });
  }));

  // ------------------------------------------------------------------
  // GET /api/flights/<TrackerId>?flight=<id>  (for the dashboard): the list of
  // flights and the points of ONE of them (the latest if flight is left out or unknown)
  // ------------------------------------------------------------------
  app.get('/api/flights/:trackerId', wrap(async (req, res) => {
    const trackerKey = req.params.trackerId.toLowerCase();
    const drone = await store.droneIndex(trackerKey);
    if (!drone.index.length) return fail(res, 404, `no data for tracker "${req.params.trackerId}"`);

    const time = { now: now(), offlineAfterMs: offlineAfterMs() };
    const flights = splitFlights(drone.index, time.offlineAfterMs);
    const sessions = flights.map((f, i, all) => summarize(f, i, all, time));
    const asked = sessions.findIndex(s => s.id === req.query.flight);
    const i = asked >= 0 ? asked : sessions.length - 1;

    const points = await store.pointsAt(trackerKey, drone, flights[i].points.map(p => p.seq));
    if (!points.length) return fail(res, 404, 'this flight was deleted');
    const distanceBySeq = new Map();
    const jumpSeqs = new Set();
    const session = describe(sessions[i], points, { distanceBySeq, jumpSeqs });
    const since = Number(req.query.since) || 0;
    res.set('Cache-Control', 'no-store').json({
      status: 'ok', intervalMs: store.intervalMs, offlineAfterMs: time.offlineAfterMs, sessions, session,
      points: points.filter(p => p.seq > since).map(p => ({
        ...p, distanceFromStartM: distanceBySeq.get(p.seq), ...(jumpSeqs.has(p.seq) ? { gpsJump: true } : {}),
      })),
    });
  }));

  // ------------------------------------------------------------------
  // GET /api/data/<TrackerId>  and  GET /api/data
  // ------------------------------------------------------------------
  app.get('/api/data/:trackerId?', wrap(async (req, res) => {
    const trackerId = req.params.trackerId;
    const trackerKey = trackerId === undefined ? null : String(trackerId).toLowerCase();

    const [allPoints, trackers, seq] = await Promise.all([
      trackerKey === null ? store.allPoints() : store.pointsOf(trackerKey), store.trackerList(), store.currentSeq(),
    ]);
    if (trackerKey !== null && !allPoints.length) {
      return fail(res, 404, `no data for tracker "${trackerId}"`, { trackers });
    }

    const distanceBySeq = new Map();
    const jumpSeqs = new Set();
    const sessionBySeq = new Map();
    const extra = { offlineAfterMs: offlineAfterMs(), defaultIntervalMs: store.defaultIntervalMs };
    if (trackerKey !== null) {
      extra.sessions = sessionsOf(allPoints, distanceBySeq, jumpSeqs, sessionBySeq);
      extra.session = extra.sessions[extra.sessions.length - 1] || null;
    } else {
      const byTracker = new Map();
      for (const p of allPoints) {
        const k = String(p.trackerId).toLowerCase();
        if (!byTracker.has(k)) byTracker.set(k, []);
        byTracker.get(k).push(p);
      }
      extra.trackerStatus = trackers.map(id => {
        const list = sessionsOf(byTracker.get(id.toLowerCase()) || [], distanceBySeq, jumpSeqs, sessionBySeq);
        return { trackerId: id, intervalMs: store.intervalMs, session: list[list.length - 1] || null };
      });
    }

    const out = p => {
      const o = { ...p };
      if (distanceBySeq.has(p.seq)) o.distanceFromStartM = distanceBySeq.get(p.seq);
      if (jumpSeqs.has(p.seq)) o.gpsJump = true;
      if (sessionBySeq.has(p.seq)) o.sessionId = sessionBySeq.get(p.seq);
      return o;
    };

    const since = req.query.since === undefined || req.query.since === '' ? NaN : Number(req.query.since);
    const points = Number.isFinite(since) ? allPoints.filter(p => p.seq > since) : allPoints;
    const latest = allPoints[allPoints.length - 1] || null;

    res.set('Cache-Control', 'no-store').json({
      status: 'ok',
      trackerId: trackerKey === null ? null : trackers.find(id => id.toLowerCase() === trackerKey) ?? trackerId,
      trackers,
      intervalMs: store.intervalMs,
      serverTime: new Date(now()).toISOString(),
      seq,
      pointCount: allPoints.length,
      ...extra,
      latest: latest && out(latest),
      points: points.map(out),
    });
  }));

  // ------------------------------------------------------------------
  // GET /api/export/<TrackerId>/csv  (login needed)
  // ------------------------------------------------------------------
  app.get('/api/export/:trackerId/csv', auth.requireApi, wrap(async (req, res) => {
    const trackerId = req.params.trackerId;
    const points = await store.pointsOf(trackerId.toLowerCase());
    if (!points.length) return fail(res, 404, `no data for tracker "${trackerId}"`);
    const distanceBySeq = new Map();
    sessionsOf(points, distanceBySeq, null);
    const rows = points.map(p => ({ ...p, distanceFromStartM: distanceBySeq.get(p.seq) }));
    const csv = pointsToCsv(rows);
    const safe = trackerId.replace(/[^A-Za-z0-9._-]/g, '_');
    const day = toIST(new Date(now()).toISOString()).slice(0, 10);
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="drone_${safe}_${day}.csv"`,
      'Cache-Control': 'no-store',
    });
    res.send(csv);
  }));

  // ------------------------------------------------------------------
  // Not found and errors: JSON, never a stack trace
  // ------------------------------------------------------------------
  app.use('/api', (req, res) => fail(res, 404, `unknown API route ${req.method} ${req.path}`));
  app.use((req, res) => {
    if (req.accepts(['html', 'json']) === 'html') return res.status(404).type('text').send('Not found');
    fail(res, 404, 'not found');
  });
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return res.destroy();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') return fail(res, 413, 'file too large (max 15 MB)');
      return fail(res, 400, `form-data error: ${err.message}`);
    }
    if (err.type === 'entity.too.large') return fail(res, 413, 'body too large (max 1 MB for JSON)');
    if (err.type === 'request.aborted') return;
    if (err.status && err.status < 500) return fail(res, err.status, 'bad request');
    console.error('Error:', err.message);
    fail(res, 500, 'server error');
  });

  return app;
}

module.exports = { createApp };
