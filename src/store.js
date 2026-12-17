// Everything the server keeps lives in MongoDB, nothing on the server's disk:
//   points      one document per GPS position
//   trackers    one document per drone (lower-case ID), for the drone list
//   counters    { _id: "seq", value } - the increasing seq number
//   settings    { _id: "interval", intervalMs }, { _id: "sessionSecret", value },
//               { _id: "admin", salt, hash } - the admin password, once changed
//   logins      one document per login to the site; deleted after 90 days

const crypto = require('crypto');
const { MongoClient } = require('mongodb');
const { recordedTime } = require('./time');

const LOGIN_DAYS = 90;
const ADMIN_USER = 'admin';                  // "user" of the admin's own logins, kept apart from the visitors
const VISITORS = { user: { $ne: ADMIN_USER } };

const POINT_FIELDS = {
  _id: 0, trackerId: 1, lat: 1, lon: 1, altitude: 1, timestamp: 1, recordedAt: 1, timeSource: 1,
  receivedAt: 1, maplink: 1, seq: 1,
  flightId: 1, batteryHealth: 1, batteryStatus: 1, flightAcres: 1, sessionAcres: 1, totalAcres: 1,
};

class Store {
  constructor({ uri, dbName = 'drone_tag', defaultIntervalMs = 10000 }) {
    this.uri = uri;
    this.dbName = dbName;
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
    this.logins = this.db.collection('logins');

    await Promise.all([
      this.points.createIndex({ trackerKey: 1, seq: 1 }),
      this.points.createIndex({ seq: 1 }),
      this.logins.createIndex({ user: 1, at: -1 }),
      this.logins.createIndex({ at: 1 }, { expireAfterSeconds: LOGIN_DAYS * 86400 }),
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

  // report: cleaned values from fields.readReport() (always with a GPS fix).
  async storeReport(report, receivedAt) {
    const { hasFix, trackerKey, trackerId, ...values } = report;
    const time = recordedTime(values.timestamp, receivedAt);
    const seq = await this.nextSeq(1);
    await this.trackers.updateOne(
      { _id: trackerKey }, { $setOnInsert: { trackerId, firstSeenAt: receivedAt } }, { upsert: true });
    await this.points.insertOne({
      trackerId, trackerKey,
      ...values,
      receivedAt, ...time,
      maplink: `https://maps.google.com/?q=${values.lat},${values.lon}`,
      seq,
    });
    return { trackerId, seq };
  }

  async trackerList() {
    const list = await this.trackers.find({}).sort({ firstSeenAt: 1, _id: 1 }).toArray();
    return list.map(t => t.trackerId);
  }

  async trackerIdFor(trackerKey) {
    const t = await this.trackers.findOne({ _id: trackerKey });
    return t ? t.trackerId : null;
  }

  // Points oldest first; trackerKey null = every drone.
  async pointsOf(trackerKey) {
    const filter = trackerKey === null ? {} : { trackerKey };
    const sort = trackerKey === null ? { seq: 1 } : { trackerKey: 1, seq: 1 };
    return this.points.find(filter, { projection: POINT_FIELDS }).sort(sort).toArray();
  }

  async hasAny(trackerKey) {
    return !!(await this.points.findOne({ trackerKey }, { projection: { _id: 1 } }));
  }

  // login: { _id: login id, user: id of address + device, at, seenAt, ip, browser, system }
  async addLogin(login) {
    await this.logins.insertOne(login);
  }

  async loginSeen(id, at) {
    await this.logins.updateOne({ _id: id }, { $max: { seenAt: at } });
  }

  async endLogin(id, at) {
    await this.logins.updateOne({ _id: id, outAt: { $exists: false } }, { $set: { outAt: at }, $max: { seenAt: at } });
  }

  // Newest logins first, of one user or (user = null) of all visitors.
  async loginHistory(user, limit) {
    return this.logins.find(user === null ? VISITORS : { user }).sort({ at: -1 }).limit(limit).toArray();
  }

  // One row per user, last login first, with totals.
  async loginUsers(nowMs) {
    const since = days => ({ ...VISITORS, at: { $gte: new Date(nowMs - days * 86400000) } });
    const [users, lastDay, lastWeek] = await Promise.all([
      this.logins.aggregate([
        { $match: VISITORS },
        { $group: {
          _id: '$user', ip: { $first: '$ip' }, browser: { $first: '$browser' }, system: { $first: '$system' },
          logins: { $sum: 1 }, firstAt: { $min: '$at' }, lastAt: { $max: '$at' },
        } },
        { $sort: { lastAt: -1 } },
        { $project: { _id: 0, user: '$_id', ip: 1, browser: 1, system: 1, logins: 1, firstAt: 1, lastAt: 1 } },
      ]).toArray(),
      this.logins.countDocuments(since(1)),
      this.logins.countDocuments(since(7)),
    ]);
    const logins = users.reduce((n, u) => n + u.logins, 0);
    return { totals: { users: users.length, logins, lastDay, lastWeek }, users, keptDays: LOGIN_DAYS };
  }

  // { salt, hash } or null while the start password is still in use.
  async adminPassword() {
    return this.settings.findOne({ _id: 'admin' });
  }

  async setAdminPassword({ salt, hash }) {
    await this.settings.updateOne({ _id: 'admin' }, { $set: { salt, hash } }, { upsert: true });
  }

  // Deletes every point (counters, settings and logins are kept).
  async reset() {
    await this.points.deleteMany({});
    await this.trackers.deleteMany({});
  }
}

module.exports = { Store, ADMIN_USER };
