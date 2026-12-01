# Drone Tag (MongoDB edition)

Drones (GPS tags and camera boards) send positions and photos to one API. Everything is stored in a free
**MongoDB Atlas** cluster and shown on a **Live map** and a **Drone dashboard**. It runs on a free
**Render** web service.

**Nothing is stored on the server's disk.** Render's free disk is wiped on every restart, deploy and sleep.
Every position, every image (GridFS) and every setting lives in MongoDB, so a restart loses nothing.

- Node.js 22, Express 4, the official `mongodb` driver, `multer` (memory storage)
- Plain HTML/CSS/JS pages, Leaflet 1.9.4 with OpenStreetMap tiles
- Images are stored in MongoDB GridFS (bucket `images`)

## Files

| Path | What it is |
|---|---|
| `server.js` | Start-up: reads the environment, connects to MongoDB, starts Express |
| `src/app.js` | Routes: device API, login, pages, CSV export, health |
| `src/store.js` | Everything that reads or writes MongoDB |
| `src/fields.js` | Reads and checks the fields of an upload |
| `src/images.js` | Image type from the file's first bytes (SVG refused) |
| `src/sessions.js`, `src/distance.js`, `src/time.js` | Flights, distance flown, IST timestamps |
| `public/js/geo.js` | Distance math shared by the server and the dashboard |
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

The M0 cluster holds **512 MB**. Images use most of it. `GET /health` shows `storageUsedMB`.
At most `MAX_IMAGES` images are kept (default 2000); when a new image would go over, the oldest are
deleted first (their positions stay). Lower `MAX_IMAGES` if your photos are large.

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
| `MAX_IMAGES` | `2000` |
| `ALLOW_RESET` | `false` |
| `MONGOMS_DISABLE_POSTINSTALL` | `1` (skips the test database download) |

`PORT` is set by Render itself. If `MONGODB_URI` is missing or the database cannot be reached, the
server stops at once with a clear message in the Render log.

A free Render service sleeps after 15 minutes without requests; the first request then takes about a
minute. No data is lost, because it is all in MongoDB.

## Login

The login page has one button, **Log in**. It sets a signed, HttpOnly cookie valid for 7 days; the Live map,
the Drone dashboard and the CSV export need it.

**This login is only a door, not security.** Anyone who opens the site can press the button. The device
API (`POST /api/data`, `GET /api/data/...`) and `/health` need no login at all, exactly like the old server,
so the drones need no change. Because of that, `{"action":"reset"}` (delete everything) only works when
`ALLOW_RESET=true`.

## API

### `POST /api/data`

One endpoint, three kinds of body (worked out from the body itself):

**A) JSON position**

```json
{ "TrackerId": "DRONE-01", "Latitude": "23.057984", "Longitude": "72.521018", "Altitude": "15",
  "Timestamp": "2026-11-20 10:00:00", "FlightId": 12, "BatteryHealth": 96, "BatteryStatus": "GOOD",
  "FlightAcres": 2.5, "SessionAcres": 7.25, "TotalAcres": 152.75 }
```

**B) form-data**: the same fields as text, plus an optional file field `image`.

**C) raw image file** as the body, details in the URL:
`POST /api/data?trackerId=CAM-01&lat=23.0583&lon=72.5214&alt=20&ts=2026-10-27%2010:00:20&filename=photo.jpg&FlightId=12&BatteryHealth=94&BatteryStatus=GOOD&FlightAcres=2.5&SessionAcres=7.25&TotalAcres=152.75`

| Field | Also accepted as | Rule |
|---|---|---|
| `TrackerId` | `trackerId`, `trackerID`, `id` | default `UNKNOWN`; upper/lower case ignored |
| `Latitude` | `latitude`, `lat` | -90..90; required unless an image is sent |
| `Longitude` | `longitude`, `lon`, `lng` | -180..180; `0,0` = no GPS fix |
| `Altitude` | `altitude`, `alt` | `"15"` is stored as `"15m"` |
| `Timestamp` | `timestamp`, `ts`, `time` | `YYYY-MM-DD HH:MM:SS` in IST, ISO 8601, or Unix s/ms |
| `FlightId` | `flight_id`, `flightid`, `flight` | any whole number |
| `BatteryHealth` | `battery_health`, `batthealth` | any whole number |
| `BatteryStatus` | `battery_status`, `battstatus` | text up to 40 characters |
| `FlightAcres`, `SessionAcres`, `TotalAcres` | `flight_acres`, ... | any number, decimals allowed |
| `image` | form-data file / raw body | any image type, max 15 MB, SVG refused |

Reply: `{"status":"ok","intervalMs":10000,"photoId":"<id or null>"}`. `intervalMs` is the delay the drone
waits before its next upload. Errors: `400 {"status":"error","message":"..."}` and nothing is stored.

Settings through the same endpoint: `{"intervalMs": 10000}` (1000..300000) and `{"action":"reset"}`
(only with `ALLOW_RESET=true`).

### `GET /api/data/<TrackerId>` and `GET /api/data`

- `GET /api/data/<TrackerId>`: that drone's flights (`sessions`, `session`), points and images.
- `?since=<seq>`: only newer points. `?photo=<photoId>`: the image as uploaded. `?photo=latest`: the newest image.
- `GET /api/data`: every drone, with `trackerStatus` (each drone's latest flight), for the Live map.

### `GET /health`

`{"status":"ok","success":true,"message":"Drone Tag API is running","startedAt":"...","serverTime":"...","database":"connected","storageUsedMB":12.3}`

### `GET /api/export/<TrackerId>/csv` (login needed)

All of a drone's points as CSV (UTF-8 with BOM, times in IST, formula-safe cells).

## Flights and distance

- A flight ends when nothing has arrived for `max(OFFLINE_AFTER_SECONDS, 3 × interval)`; the next point starts a new flight.
- Distance flown is the sum of the hops between positions. Moves under 3 m (GPS jitter) are not counted.
  A single fix that is faster than `MAX_DRONE_SPEED_MPS` out and back, landing within 20% of where it
  started, is a GPS jump: skipped and marked `gpsJump: true`.
- The zig-zag test flight (0,0 → 40,0 → 80,0 → 80,30 → 40,30 → 0,30 → 0,60 → 40,60 → 80,60 → 80,90 metres)
  gives **330 m flown** and an **80 m × 90 m** area box.

## Postman

Import `postman/Drone-Tag-MongoDB.postman_collection.json`. Set the collection variable `baseUrl` to
`http://localhost:3000` or your Render address (`https://<name>.onrender.com`).

1. **Health**: should say `"database":"connected"`.
2. **A) JSON position**: Send. Reply `{"status":"ok","intervalMs":10000,"photoId":null}`.
3. **B) form-data with image**: Body tab → choose a file for the `image` row → Send. Reply has a `photoId`.
4. **C) raw image body**: Body tab → *binary* → select an image file → Send.
5. **GET One drone**: shows the stored points with all fields; **Newest image** shows the photo.
