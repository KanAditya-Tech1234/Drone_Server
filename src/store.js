// Everything the server keeps lives in MongoDB, nothing on the server's disk:
//   points      one document per GPS position
//   images      GridFS bucket (images.files + images.chunks) with the photos
//   trackers    one document per drone (lower-case ID), for the drone list
//   counters    { _id: "seq", value } - the increasing seq number
//   settings    { _id: "interval", intervalMs }, { _id: "sessionSecret", value }

const crypto = require('crypto');
const { MongoClient, GridFSBucket, ObjectId } = require('mongodb');
const { recordedTime } = require('./time');

const POINT_FIELDS = {
  _id: 0, trackerId: 1, lat: 1, lon: 1, altitude: 1, timestamp: 1, recordedAt: 1, timeSource: 1,
  receivedAt: 1, maplink: 1, seq: 1, photoId: 1,
  flightId: 1, batteryHealth: 1, batteryStatus: 1, flightAcres: 1, sessionAcres: 1, totalAcres: 1,
};

class Store {
  constructor({ uri, dbName = 'drone_tag', maxImages = 2000, defaultIntervalMs = 10000 }) {
    this.uri = uri;
    this.dbName = dbName;
    this.maxImages = maxImages;
    this.defaultIntervalMs = defaultIntervalMs;
    this.intervalMs = defaultIntervalMs;
  }

  async connect() {
    this.client = new MongoClient(this.uri, { serverSelectionTimeoutMS: 15000, appName: 'drone-tag' });
    await this.client.connect();
    this.db = this.client.db(this.dbName);
    await this.db.command({ ping: 1 });
    this.points = this.db.collection('points');
    this.trackers = this.db.collection('trackers');
    this.counters = this.db.collection('counters');
    this.settings = this.db.collection('settings');
    this.bucket = new GridFSBucket(this.db, { bucketName: 'images' });
    this.files = this.db.collection('images.files');

    await Promise.all([
      this.points.createIndex({ trackerKey: 1, seq: 1 }),
      this.points.createIndex({ seq: 1 }),
      this.points.createIndex({ photoId: 1 }, { sparse: true }),
      this.files.createIndex({ 'metadata.trackerKey': 1, uploadDate: 1 }),
      this.files.createIndex({ uploadDate: 1 }),
      this.db.collection('images.chunks').createIndex({ files_id: 1, n: 1 }, { unique: true }),
    ]);
    const s = await this.settings.findOne({ _id: 'interval' });
    if (s && Number.isFinite(s.intervalMs)) this.intervalMs = s.intervalMs;
    return this;
  }

  async close() {
    if (this.client) await this.client.close();
  }

  async ping() {
    await this.db.command({ ping: 1 });
  }

  async storageUsedMB() {
    const s = await this.db.stats();
    return Math.round(((s.dataSize || 0) + (s.indexSize || 0)) / 1048576 * 10) / 10;
  }

  // Reserves `count` seq numbers at once (atomic, so two requests never share one).
  // Returns the first of them.
  async nextSeq(count = 1) {
    const doc = await this.counters.findOneAndUpdate(
      { _id: 'seq' }, { $inc: { value: count } }, { upsert: true, returnDocument: 'after' });
    return doc.value - count + 1;
  }

  async currentSeq() {
    const doc = await this.counters.findOne({ _id: 'seq' });
    return doc ? doc.value : 0;
  }

  // The signing key for login cookies when SESSION_SECRET is not set: made
  // once and kept in the database, so logins survive a restart.
  async sessionSecret() {
    const fresh = crypto.randomBytes(32).toString('hex');
    const doc = await this.settings.findOneAndUpdate(
      { _id: 'sessionSecret' }, { $setOnInsert: { value: fresh } }, { upsert: true, returnDocument: 'after' });
    return doc.value;
  }

  async setInterval(intervalMs) {
    await this.settings.updateOne({ _id: 'interval' }, { $set: { intervalMs } }, { upsert: true });
    this.intervalMs = intervalMs;
  }

  // report: cleaned values from fields.readReport(). image: { buffer, mime, originalName } or null.
  async storeReport(report, image, receivedAt) {
    const { hasFix, trackerKey, trackerId, ...values } = report;
    const time = recordedTime(values.timestamp, receivedAt);
    const firstSeq = await this.nextSeq((image ? 1 : 0) + (hasFix ? 1 : 0));
    let seq = firstSeq;

    await this.trackers.updateOne(
      { _id: trackerKey }, { $setOnInsert: { trackerId, firstSeenAt: receivedAt } }, { upsert: true });

    let photoId = null;
    if (image) {
      const metadata = {
        trackerId, trackerKey,
        originalName: image.originalName || null,
        mime: image.mime,
        ...values,
        receivedAt, ...time,
        seq: seq++,
      };
      const upload = this.bucket.openUploadStream(image.originalName || 'image', { metadata });
      await new Promise((resolve, reject) => {
        upload.once('finish', resolve);
        upload.once('error', reject);
        upload.end(image.buffer);
      });
      photoId = upload.id.toHexString();
    }

    if (hasFix) {
      const point = {
        trackerId, trackerKey,
        ...values,
        receivedAt, ...time,
        maplink: `https://maps.google.com/?q=${values.lat},${values.lon}`,
        seq: seq++,
      };
      if (photoId) point.photoId = photoId;
      try {
        await this.points.insertOne(point);
      } catch (err) {
        if (photoId) await this.bucket.delete(new ObjectId(photoId)).catch(() => {});
        throw err;
      }
    }

    if (photoId) await this.pruneImages();
    return { photoId, trackerId };
  }

  // Keeps at most maxImages images: the oldest are deleted first.
  async pruneImages() {
    const count = await this.files.estimatedDocumentCount();
    if (count <= this.maxImages) return 0;
    const old = await this.files.find({}, { projection: { _id: 1 } })
      .sort({ uploadDate: 1 }).limit(count - this.maxImages).toArray();
    for (const f of old) await this.bucket.delete(f._id).catch(() => {});
    const ids = old.map(f => f._id.toHexString());
    await this.points.updateMany({ photoId: { $in: ids } }, { $unset: { photoId: '' } });
    return old.length;
  }

  async trackerList() {
    const list = await this.trackers.find({}).sort({ firstSeenAt: 1, _id: 1 }).toArray();
    return list.map(t => t.trackerId);
  }

  async trackerIdFor(trackerKey) {
    const t = await this.trackers.findOne({ _id: trackerKey });
    return t ? t.trackerId : null;
  }

  // Points oldest first; trackerKey null = every drone. Image bytes are never loaded here.
  async pointsOf(trackerKey) {
    const filter = trackerKey === null ? {} : { trackerKey };
    const sort = trackerKey === null ? { seq: 1 } : { trackerKey: 1, seq: 1 };
    return this.points.find(filter, { projection: POINT_FIELDS }).sort(sort).toArray();
  }

  // Image info (not the bytes), oldest first.
  async photosOf(trackerKey) {
    const filter = trackerKey === null ? {} : { 'metadata.trackerKey': trackerKey };
    const files = await this.files.find(filter, { projection: { metadata: 1, length: 1, uploadDate: 1 } })
      .sort({ uploadDate: 1, _id: 1 }).toArray();
    return files.map(photoInfo);
  }

  // One image file document, or null. trackerKey null = any drone. id "latest" = newest.
  async findPhoto(trackerKey, id) {
    const filter = trackerKey === null ? {} : { 'metadata.trackerKey': trackerKey };
    if (id === 'latest') {
      return this.files.find(filter).sort({ uploadDate: -1, _id: -1 }).limit(1).next();
    }
    if (!/^[0-9a-f]{24}$/i.test(id)) return null;
    return this.files.findOne({ ...filter, _id: new ObjectId(id) });
  }

  openPhoto(file) {
    return this.bucket.openDownloadStream(file._id);
  }

  async hasAny(trackerKey) {
    const [p, f] = await Promise.all([
      this.points.findOne({ trackerKey }, { projection: { _id: 1 } }),
      this.files.findOne({ 'metadata.trackerKey': trackerKey }, { projection: { _id: 1 } }),
    ]);
    return !!(p || f);
  }

  // Deletes every point and image (counters and settings are kept).
  async reset() {
    await this.points.deleteMany({});
    await this.trackers.deleteMany({});
    await this.files.deleteMany({});
    await this.db.collection('images.chunks').deleteMany({});
  }
}

function photoInfo(f) {
  const m = f.metadata || {};
  return {
    id: f._id.toHexString(),
    trackerId: m.trackerId,
    originalName: m.originalName ?? null,
    lat: m.lat ?? null,
    lon: m.lon ?? null,
    altitude: m.altitude ?? null,
    timestamp: m.timestamp ?? null,
    recordedAt: m.recordedAt,
    receivedAt: m.receivedAt,
    timeSource: m.timeSource,
    size: f.length,
    mime: m.mime,
    seq: m.seq,
    flightId: m.flightId ?? null,
    batteryHealth: m.batteryHealth ?? null,
    batteryStatus: m.batteryStatus ?? null,
    flightAcres: m.flightAcres ?? null,
    sessionAcres: m.sessionAcres ?? null,
    totalAcres: m.totalAcres ?? null,
  };
}

module.exports = { Store, photoInfo };
