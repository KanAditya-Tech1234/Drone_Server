# Drone Tag (MongoDB edition)

Drones send their GPS positions to one API. Everything is stored in a free **MongoDB Atlas** cluster
and shown on a **Live map** and a **Drone dashboard** (street map or satellite view). It runs on a free
**Render** web service.

**Nothing is stored on the server's disk.** Render's free disk is wiped on every restart, deploy and sleep.
Every position and every setting lives in MongoDB, so a restart loses nothing. Images are not stored.

- Node.js 22, Express 4, the official `mongodb` driver, `multer` (reads form-data)
- Plain HTML/CSS/JS pages, Leaflet 1.9.4 with OpenStreetMap street tiles and Esri World Imagery satellite tiles

## Files

| Path | What it is |
|---|---|
| `server.js` | Start-up: reads the environment, connects to MongoDB, starts Express |
| `src/app.js` | Routes: device API, login, pages, CSV export, health |
| `src/store.js` | Everything that reads or writes MongoDB |
| `src/fields.js` | Reads and checks the fields of an upload |
| `src/sessions.js`, `src/distance.js`, `src/time.js` | Flights, distance flown, IST timestamps |
| `public/js/geo.js` | Distance and area math shared by the server and the dashboard |
| `views/`, `public/` | Login page, Live map, Drone dashboard |
| `test/` | Automated tests (`npm test`, in-memory MongoDB) |
| `tools/simulate.js` | Sends a test flight |
| `postman/` | Postman collection |

## 1. Create the free database (MongoDB Atlas)

1. Sign up at <https://www.mongodb.com/cloud/atlas> and create a project.
2. **Create a cluster** → choose **M0 (Free)**, any region near you (e.g. Mumbai) → Create.
3. **Database Access** → *Add New Database User* → password authentication. Pick a user name and a
   strong password (letters and digits only is easiest, otherwise URL-encode it). Role: *Read and write to any database*.
4. **Network Access** → *Add IP Address* → **Allow access from anywhere (`0.0.0.0/0`)**. Render's IP
   addresses change, so a fixed list does not work.
5. **Connect** → *Drivers* → copy the `mongodb+srv://...` string and put your password in it.

Keep this string secret. Put it only in your local `.env` file and in Render's Environment settings,
never in the code, in GitHub or in a chat.

### Space on the free cluster

The M0 cluster holds **512 MB**, which is plenty for positions (well under 1 KB each). `GET /health` shows `storageUsedMB`.

## 2. Run it on your computer

```powershell
copy .env.example .env      # then edit .env and paste your MONGODB_URI
npm install
npm start                   # http://localhost:3000
```

Send a test flight (in a second terminal):

```powershell
node tools/simulate.js http://localhost:3000 SIM-01 2
```

Run the tests (they use a temporary in-memory MongoDB, or `MONGODB_URI_TEST` if set):

```powershell
npm test
```

## 3. Put it on Render (free)

1. Push this folder to a GitHub repository (`.env` and `node_modules/` are ignored by `.gitignore`).
2. On <https://render.com>: **New → Web Service** → connect the repository.
   (Or **New → Blueprint**, which reads `render.yaml`.)
3. Settings:
   - Runtime: **Node**, Instance type: **Free**
   - Build command: `npm install`
   - Start command: `npm start`
   - Health check path: `/health`
4. **Environment** → add the variables:

| Variable | Value |
|---|---|
| `MONGODB_URI` | your `mongodb+srv://...` string (**required**) |
| `MONGODB_DB` | `drone_tag` |
| `SESSION_SECRET` | any long random text |
| `NODE_VERSION` | `22` |
| `DEFAULT_INTERVAL_MS` | `10000` |
| `OFFLINE_AFTER_SECONDS` | `300` |
| `MAX_DRONE_SPEED_MPS` | `50` |
| `ALLOW_RESET` | `false` |
| `MONGOMS_DISABLE_POSTINSTALL` | `1` (skips the test database download) |

`PORT` is set by Render itself. If `MONGODB_URI` is missing or the database cannot be reached, the
server stops at once with a clear message in the Render log.

A free Render service sleeps after 15 minutes without requests; the first request then takes about a
minute. No data is lost, because it is all in MongoDB.

## Login

The login page has one button, **Log in**. It sets a signed, HttpOnly cookie that the Live map, the Drone
dashboard and the CSV export need. It is a browser-session cookie: **closing the browser logs you out**, and the
next visit asks to log in again. A login also ends after 12 hours if the browser is left open.

**This login is only a door, not security.** Anyone who opens the site can press the button. The device
API (`POST /api/data`, `GET /api/data/...`) and `/health` need no login at all, exactly like the old server,
so the drones need no change. Because of that, `{"action":"reset"}` (delete everything) only works when
`ALLOW_RESET=true`.

## API

### `POST /api/data`

One endpoint, two kinds of body (worked out from the body itself):

**A) JSON position**

```json
{ "TrackerId": "DRONE-01", "Latitude": "23.057984", "Longitude": "72.521018", "Altitude": "15",
  "Timestamp": "2026-11-20 10:00:00", "FlightId": 12, "BatteryHealth": 96, "BatteryStatus": "GOOD",
  "FlightAcres": 2.5, "SessionAcres": 7.25, "TotalAcres": 152.75 }
```

**B) form-data**: the same fields as text.

**Images are not stored.** Older firmware that still sends a photo keeps working: a file inside form-data
is ignored, and a photo sent as the raw body with the position in the URL
(`?trackerId=...&lat=...&lon=...`) stores only the position.

| Field | Also accepted as | Rule |
|---|---|---|
| `TrackerId` | `trackerId`, `trackerID`, `id` | default `UNKNOWN`; upper/lower case ignored |
| `Latitude` | `latitude`, `lat` | -90..90; required |
| `Longitude` | `longitude`, `lon`, `lng` | -180..180; `0,0` = no GPS fix |
| `Altitude` | `altitude`, `alt` | `"15"` is stored as `"15m"` |
| `Timestamp` | `timestamp`, `ts`, `time` | `YYYY-MM-DD HH:MM:SS` in IST, ISO 8601, or Unix s/ms |
| `FlightId` | `flight_id`, `flightid`, `flight` | any whole number |
| `BatteryHealth` | `battery_health`, `batthealth` | any whole number |
| `BatteryStatus` | `battery_status`, `battstatus` | text up to 40 characters |
| `FlightAcres`, `SessionAcres`, `TotalAcres` | `flight_acres`, ... | any number, decimals allowed |

Reply: `{"status":"ok","intervalMs":10000}`. `intervalMs` is the delay the drone
waits before its next upload. Errors: `400 {"status":"error","message":"..."}` and nothing is stored.

Settings through the same endpoint: `{"intervalMs": 10000}` (1000..300000) and `{"action":"reset"}`
(only with `ALLOW_RESET=true`).

### `GET /api/data/<TrackerId>` and `GET /api/data`

- `GET /api/data/<TrackerId>`: that drone's flights (`sessions`, `session`; each with its `flightId`) and points
  (each with the `sessionId` of its flight).
- `?since=<seq>`: only newer points.
- `GET /api/data`: every point of every drone, with `trackerStatus`. Slow with much data; the pages do not use it.
- `GET /api/live`: each drone's latest position, status and battery, for the Live map.
- `GET /api/trackers`: the drone names.
- `GET /api/flights/<TrackerId>?flight=<id>`: the list of a drone's flights and the points of one of them (default:
  the latest), for the dashboard. `&since=<seq>`: only newer points.

**What the pages load**: the Live map loads only the latest positions. The dashboard loads only the chosen flight, and
keeps it in the browser (IndexedDB): coming back shows it at once and fetches only newer points. *Log out* deletes that
copy. The server also keeps points it has read in memory, up to 100,000, and then reads only new ones from MongoDB.

### `GET /health`

`{"status":"ok","success":true,"message":"Drone Tag API is running","startedAt":"...","serverTime":"...","database":"connected","storageUsedMB":12.3}`

### `GET /api/export/<TrackerId>/csv` (login needed)

All of a drone's points as CSV (UTF-8 with BOM, times in IST, formula-safe cells).

## Flights and distance

- **The `FlightId` decides the flight**: all points of a drone with the same `FlightId` are one flight, even after a
  long silence, so a drone must send a new `FlightId` for every flight.
- A point without a `FlightId` joins the flight in progress, or starts a new one after a silence (below).
- The latest flight shows as ended when nothing has arrived for `max(OFFLINE_AFTER_SECONDS, 3 × interval)`.
- Distance flown is the sum of the hops between positions. Moves under 3 m (GPS jitter) are not counted.
  A single fix that is faster than `MAX_DRONE_SPEED_MPS` out and back, landing within 20% of where it
  started, is a GPS jump: skipped and marked `gpsJump: true`.
- **Measuring on the dashboard**: press *Measure distance & area* and click 3 to 8 points of the flight,
  in any order. The points are joined around their middle (clockwise from north), so the same points
  always give the same shape, whatever order they were clicked in. The page shows the area inside them
  (acres, hectares, m²; shoelace formula on the points converted to metres), the distance around the
  shape, and how far the drone flew between the earliest and the latest picked point.
- The zig-zag test flight (0,0 → 40,0 → 80,0 → 80,30 → 40,30 → 0,30 → 0,60 → 40,60 → 80,60 → 80,90 metres)
  gives **330 m flown** and an **80 m × 90 m** area box.

## Postman

Import `postman/Drone-Tag-MongoDB.postman_collection.json`. Set the collection variable `baseUrl` to
`http://localhost:3000` or your Render address (`https://<name>.onrender.com`).

1. **Health**: should say `"database":"connected"`.
2. **A) JSON position**: Send. Reply `{"status":"ok","intervalMs":10000}`.
3. **B) form-data position**: Send. Same reply.
4. **GET One drone**: shows the stored points with all fields.
