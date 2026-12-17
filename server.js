// Drone Tag server. Everything is stored in MongoDB (Atlas), nothing on disk,
// so a restart, deploy or sleep on Render loses nothing.
//
// Settings come only from environment variables (see .env.example).

const { Store } = require('./src/store');
const { createApp } = require('./src/app');

// Local development: read .env if there is one (Render sets the variables itself).
try { process.loadEnvFile(); } catch (err) { /* no .env file */ }

const numberEnv = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

// A readable reason for a failed database connection, with a hint what to fix.
// Anything that looks like a connection string is hidden, so the password never reaches the log.
function explainDbError(err) {
  const msg = String(err && err.message || err).replace(/mongodb(\+srv)?:\/\/\S+/gi, 'mongodb://<hidden>');
  let hint = 'Check MONGODB_URI, the database user and Atlas Network Access.';
  if (/auth|credential|password/i.test(msg)) {
    hint = 'Wrong user name or password in MONGODB_URI (Atlas → Database Access). If the password has special characters such as @ : / ? # %, URL-encode them or choose a password with letters and digits only.';
  } else if (err && (err.name === 'MongoParseError' || /invalid scheme|URI/i.test(msg))) {
    hint = 'MONGODB_URI is not a valid connection string. It must start with mongodb+srv:// and have no spaces or quotes around it.';
  } else if (/ENOTFOUND|querySrv|ENODATA/i.test(msg)) {
    hint = 'The cluster address in MONGODB_URI was not found. Copy the string again from Atlas → Connect → Drivers.';
  } else if (err && err.name === 'MongoServerSelectionError' || /timed out|ECONNREFUSED|ssl|tls/i.test(msg)) {
    hint = 'The server could not reach Atlas. In Atlas → Network Access add 0.0.0.0/0 (allow access from anywhere) and wait until it is Active.';
  }
  return `${err && err.name ? err.name + ': ' : ''}${msg.slice(0, 300)}\n  → ${hint}`;
}

// Starts the server. Returns { server, store, close() }.
async function start({
  uri = process.env.MONGODB_URI,
  dbName = process.env.MONGODB_DB || 'drone_tag',
  port = numberEnv('PORT', 3000),
  now,
  quiet = false,
} = {}) {
  if (!uri) throw new Error('MONGODB_URI is not set. Put your MongoDB Atlas connection string in .env (locally) or in Render → Environment.');

  const defaultIntervalMs = Math.min(300000, Math.max(1000, Math.round(numberEnv('DEFAULT_INTERVAL_MS', 10000))));
  const store = new Store({ uri, dbName, defaultIntervalMs });
  try {
    await store.connect();
  } catch (err) {
    await store.close().catch(() => {});
    throw new Error(`Cannot reach the MongoDB database: ${explainDbError(err)}`);
  }

  const sessionSecret = process.env.SESSION_SECRET || await store.sessionSecret();
  const app = createApp({
    store,
    sessionSecret,
    offlineAfterSeconds: numberEnv('OFFLINE_AFTER_SECONDS', 300),
    allowReset: String(process.env.ALLOW_RESET).toLowerCase() === 'true',
    adminPassword: process.env.ADMIN_PASSWORD || undefined,
    ...(now ? { now } : {}),
  });

  const server = await new Promise((resolve, reject) => {
    const s = app.listen(port, () => resolve(s));
    s.once('error', reject);
  });
  if (!quiet) console.log(`Drone Tag running on port ${server.address().port} (database "${dbName}")`);

  const close = async () => {
    await new Promise(resolve => server.close(() => resolve()));
    await store.close();
  };
  return { server, store, app, close };
}

if (require.main === module) {
  start().then(({ close }) => {
    const stop = () => close().finally(() => process.exit(0));
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
  }).catch(err => {
    console.error(`Drone Tag did not start: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { start };
