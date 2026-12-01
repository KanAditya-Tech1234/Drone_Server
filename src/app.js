// The Express app: device API, login, the two pages and the CSV export.

const path = require('path');
const express = require('express');
const multer = require('multer');
const { createAuth } = require('./auth');
const { readReport, hasCoordinates } = require('./fields');
const { sniffImageType, resolveImageType } = require('./images');
const { buildSessions } = require('./sessions');
const { pointsToCsv, toIST } = require('./csv');

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_JSON_BYTES = 1024 * 1024;
const MIN_INTERVAL_MS = 1000;
const MAX_INTERVAL_MS = 300000;
const ROOT = path.join(__dirname, '..');

const CSP = [
  "default-src 'self'",
  "script-src 'self' https://unpkg.com",
  "style-src 'self' 'unsafe-inline' https://unpkg.com",
  "img-src 'self' data: blob: https://*.tile.openstreetmap.org https://tile.openstreetmap.org https://unpkg.com",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

// Express 4 does not catch errors thrown by async handlers by itself.
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const photoUrl = (trackerId, id) => `/api/data/${encodeURIComponent(trackerId)}?photo=${encodeURIComponent(id)}`;
const fail = (res, code, message, extra = {}) => res.status(code).json({ status: 'error', message, ...extra });

function createApp({ store, sessionSecret, offlineAfterSeconds = 300, allowReset = false, now = Date.now, startedAt = new Date().toISOString() }) {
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
  const sessionsOf = (points, distanceBySeq, jumpSeqs) =>
    buildSessions(points, { now: now(), offlineAfterMs: offlineAfterMs(), distanceBySeq, jumpSeqs });

  // ------------------------------------------------------------------
  // Pages
  // ------------------------------------------------------------------
  const page = name => (req, res) => res.set('Cache-Control', 'no-store').sendFile(path.join(ROOT, 'views', name));
  app.get('/login', page('login.html'));
  app.get('/', auth.requirePage, page('map.html'));
  app.get('/drone', auth.requirePage, page('drone.html'));
  app.post('/auth/login', auth.login);
  app.post('/auth/logout', auth.logout);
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
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_IMAGE_BYTES, files: 1, fields: 50, fieldSize: 64 * 1024 },
  });
  function readBody(req, res, next) {
    if (req.is('multipart/form-data')) return formUpload.any()(req, res, next);
    return express.raw({ type: () => true, limit: MAX_IMAGE_BYTES })(req, res, next);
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

  async function save(res, data, image) {
    const { errors, report } = readReport(data, { hasImage: !!image });
    if (errors.length) return fail(res, 400, errors.join('; '));
    const receivedAt = new Date(now()).toISOString();
    const result = await store.storeReport(report, image, receivedAt);
    console.log(`[${receivedAt}] ${report.trackerId}` +
      (report.hasFix ? ` -> ${report.lat}, ${report.lon}` : ' (no GPS fix)') +
      (image ? ` + ${image.mime} ${Math.round(image.buffer.length / 1024)} KB` : ''));
    return res.json({ status: 'ok', intervalMs: store.intervalMs, photoId: result.photoId });
  }

  app.post('/api/data', readBody, wrap(async (req, res) => {
    // ---- B) form-data ----
    if (req.is('multipart/form-data')) {
      const fields = req.body || {};
      const file = (req.files || [])[0];
      if (!file && !hasCoordinates(fields) && (fields.intervalMs !== undefined || fields.action !== undefined)) {
        return handleSetting(fields, res);
      }
      let image = null;
      if (file) {
        const mime = resolveImageType(file.buffer, file.mimetype, file.originalname);
        if (!mime) return fail(res, 400, `"${String(file.originalname).slice(0, 100)}" is not an image file (SVG is not accepted)`);
        image = { buffer: file.buffer, mime, originalName: file.originalname || null };
      }
      return save(res, fields, image);
    }

    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (body.length === 0) return fail(res, 400, 'empty body — send JSON, form-data or an image file');

    // ---- A) JSON ---- (worked out from the body: a modem may send a wrong Content-Type)
    const isImageBytes = !!sniffImageType(body);
    const looksLikeJson = /^\s*[{[]/.test(body.toString('utf8', 0, 16));
    if (!isImageBytes && (looksLikeJson || req.is('application/json'))) {
      if (body.length > MAX_JSON_BYTES) return fail(res, 413, 'JSON body too large (max 1 MB)');
      let data;
      try {
        data = JSON.parse(body.toString('utf8'));
      } catch (err) {
        return fail(res, 400, 'invalid JSON');
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) return fail(res, 400, 'JSON body must be an object');
      if (data.Image !== undefined || data.image !== undefined) {
        return fail(res, 400, 'images are not accepted inside JSON — send the image file as form-data or as the raw request body');
      }
      if (!hasCoordinates(data) && (data.intervalMs !== undefined || data.action !== undefined)) {
        return handleSetting(data, res);
      }
      return save(res, data, null);
    }

    // ---- C) raw image file, details in the URL ----
    const mime = resolveImageType(body, req.get('Content-Type'), req.query.filename);
    if (!mime) return fail(res, 400, 'body is not an image — send JSON, form-data, or an image file with Content-Type image/...');
    const originalName = req.query.filename ? String(req.query.filename).slice(0, 200) : null;
    return save(res, req.query, { buffer: body, mime, originalName });
  }));

  // ------------------------------------------------------------------
  // GET /api/data/<TrackerId>  and  GET /api/data
  // ------------------------------------------------------------------
  async function sendPhoto(req, res, trackerKey, trackerId) {
    const id = String(req.query.photo);
    const file = await store.findPhoto(trackerKey, id);
    if (!file) {
      return fail(res, 404, trackerId === undefined
        ? 'image not found (it may have been deleted)'
        : `image not found for tracker "${trackerId}"`);
    }
    const name = String((file.metadata && file.metadata.originalName) || file.filename || 'image').replace(/[^\w.\- ]/g, '_');
    res.set({
      'Content-Type': (file.metadata && file.metadata.mime) || 'application/octet-stream',
      'Content-Length': String(file.length),
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `inline; filename="${name}"`,
      'Cache-Control': id === 'latest' ? 'no-store' : 'public, max-age=86400',
    });
    const stream = store.openPhoto(file);
    stream.on('error', () => { if (!res.headersSent) fail(res, 404, 'image data missing'); else res.destroy(); });
    stream.pipe(res);
  }

  app.get('/api/data/:trackerId?', wrap(async (req, res) => {
    const trackerId = req.params.trackerId;
    const trackerKey = trackerId === undefined ? null : String(trackerId).toLowerCase();

    if (trackerKey !== null && !(await store.hasAny(trackerKey))) {
      return fail(res, 404, `no data for tracker "${trackerId}"`, { trackers: await store.trackerList() });
    }
    if (req.query.photo !== undefined) return sendPhoto(req, res, trackerKey, trackerId);

    const [allPoints, photos, trackers, seq] = await Promise.all([
      store.pointsOf(trackerKey), store.photosOf(trackerKey), store.trackerList(), store.currentSeq(),
    ]);

    const distanceBySeq = new Map();
    const jumpSeqs = new Set();
    const extra = { offlineAfterMs: offlineAfterMs(), defaultIntervalMs: store.defaultIntervalMs };
    if (trackerKey !== null) {
      extra.sessions = sessionsOf(allPoints, distanceBySeq, jumpSeqs);
      extra.session = extra.sessions[extra.sessions.length - 1] || null;
    } else {
      const byTracker = new Map();
      for (const p of allPoints) {
        const k = String(p.trackerId).toLowerCase();
        if (!byTracker.has(k)) byTracker.set(k, []);
        byTracker.get(k).push(p);
      }
      extra.trackerStatus = trackers.map(id => {
        const list = sessionsOf(byTracker.get(id.toLowerCase()) || [], distanceBySeq, jumpSeqs);
        return { trackerId: id, intervalMs: store.intervalMs, session: list[list.length - 1] || null };
      });
    }

    const out = p => {
      const o = { ...p };
      if (p.photoId) o.photoUrl = photoUrl(p.trackerId, p.photoId);
      else delete o.photoId;
      if (distanceBySeq.has(p.seq)) o.distanceFromStartM = distanceBySeq.get(p.seq);
      if (jumpSeqs.has(p.seq)) o.gpsJump = true;
      return o;
    };
    const photoOut = p => ({ ...p, url: photoUrl(p.trackerId, p.id) });

    const since = req.query.since === undefined || req.query.since === '' ? NaN : Number(req.query.since);
    const points = Number.isFinite(since) ? allPoints.filter(p => p.seq > since) : allPoints;
    const latest = allPoints[allPoints.length - 1] || null;
    const latestPhoto = photos[photos.length - 1] || null;

    res.set('Cache-Control', 'no-store').json({
      status: 'ok',
      trackerId: trackerKey === null ? null : await store.trackerIdFor(trackerKey),
      trackers,
      intervalMs: store.intervalMs,
      serverTime: new Date(now()).toISOString(),
      seq,
      pointCount: allPoints.length,
      photoCount: photos.length,
      ...extra,
      latest: latest && out(latest),
      latestPhoto: latestPhoto && photoOut(latestPhoto),
      points: points.map(out),
      photos: photos.map(photoOut),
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
    const base = `${req.protocol}://${req.get('host')}`;
    const csv = pointsToCsv(rows, p => base + photoUrl(p.trackerId, p.photoId));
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
      if (err.code === 'LIMIT_FILE_SIZE') return fail(res, 413, 'image too large (max 15 MB)');
      return fail(res, 400, `form-data error: ${err.message}`);
    }
    if (err.type === 'entity.too.large') return fail(res, 413, 'body too large (max 15 MB for an image, 1 MB for JSON)');
    if (err.type === 'request.aborted') return;
    if (err.status && err.status < 500) return fail(res, err.status, 'bad request');
    console.error('Error:', err.message);
    fail(res, 500, 'server error');
  });

  return app;
}

module.exports = { createApp };
