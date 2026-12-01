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
  const store = new Store({ uri, dbName, maxImages: Math.round(numberEnv('MAX_IMAGES', 2000)), defaultIntervalMs });
  try {
    await store.connect();
  } catch (err) {
    await store.close().catch(() => {});
    // The driver's message never contains the password, but keep it short anyway.
    throw new Error(`Cannot reach the MongoDB database (${err.name}). Check MONGODB_URI, the database user and Atlas Network Access.`);
  }

  const sessionSecret = process.env.SESSION_SECRET || await store.sessionSecret();
  const app = createApp({
    store,
    sessionSecret,
    offlineAfterSeconds: numberEnv('OFFLINE_AFTER_SECONDS', 300),
    allowReset: String(process.env.ALLOW_RESET).toLowerCase() === 'true',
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
