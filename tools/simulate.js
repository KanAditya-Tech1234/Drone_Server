#!/usr/bin/env node
// Sends a 10-point zig-zag flight to a Drone Tag server, then prints what the
// server worked out (distance flown should be 330 m, area box 80 m x 90 m).
//
//   node tools/simulate.js <baseUrl> <trackerId> <intervalSeconds>
//   node tools/simulate.js http://localhost:3000 SIM-01 2

const [baseArg, trackerArg, intervalArg] = process.argv.slice(2);
const base = (baseArg || 'http://localhost:3000').replace(/\/+$/, '');
const trackerId = trackerArg || 'SIM-01';
const intervalSec = Number(intervalArg) > 0 ? Number(intervalArg) : 2;

const START = { lat: 23.0225, lon: 72.5714 };
const ZIGZAG = [[0, 0], [40, 0], [80, 0], [80, 30], [40, 30], [0, 30], [0, 60], [40, 60], [80, 60], [80, 90]];
const R = 6371008.8;
const toLatLon = ([east, north]) => ({
  lat: START.lat + (north / R) * 180 / Math.PI,
  lon: START.lon + (east / (R * Math.cos(START.lat * Math.PI / 180))) * 180 / Math.PI,
});

// "YYYY-MM-DD HH:MM:SS" in IST, as the drones send it.
function istNow() {
  const d = new Date(Date.now() + 330 * 60000);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const flightId = Math.floor(Date.now() / 1000) % 100000;
  console.log(`Sending ${ZIGZAG.length} points for ${trackerId} to ${base} every ${intervalSec} s (FlightId ${flightId})`);
  for (let i = 0; i < ZIGZAG.length; i++) {
    const { lat, lon } = toLatLon(ZIGZAG[i]);
    const body = {
      TrackerId: trackerId,
      Latitude: lat.toFixed(7),
      Longitude: lon.toFixed(7),
      Altitude: String(15 + i),
      Timestamp: istNow(),
      FlightId: flightId,
      BatteryHealth: Math.round(98 - (18 * i) / (ZIGZAG.length - 1)),   // 98 -> 80
      BatteryStatus: i < 7 ? 'GOOD' : 'LOW',
      FlightAcres: +(0.25 * i).toFixed(2),
      SessionAcres: +(5 + 0.25 * i).toFixed(2),
      TotalAcres: +(150 + 0.25 * i).toFixed(2),
    };
    const res = await fetch(`${base}/api/data`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const reply = await res.json().catch(() => ({}));
    console.log(`  ${i + 1}/${ZIGZAG.length}  ${ZIGZAG[i][0]} m east, ${ZIGZAG[i][1]} m north -> ${res.status} ${JSON.stringify(reply)}`);
    if (!res.ok) process.exit(1);
    if (i < ZIGZAG.length - 1) await sleep(intervalSec * 1000);
  }

  const res = await fetch(`${base}/api/data/${encodeURIComponent(trackerId)}`);
  const data = await res.json();
  const s = data.session;
  const d = s && s.distance;
  console.log('\nServer calculated for the latest flight:');
  console.log(`  flight number      ${s.number} (${s.status}), ${s.pointCount} points`);
  console.log(`  distance flown     ${d.flownM} m   (expected 330 m)`);
  console.log(`  straight line      ${d.straightLineM} m`);
  console.log(`  start-end box      ${d.startEndBox.eastWestM} m x ${d.startEndBox.northSouthM} m`);
  console.log(`  area box           ${d.areaBox.widthM} m x ${d.areaBox.heightM} m   (expected 80 m x 90 m)`);
  console.log(`  heading            ${s.headingDeg}°`);
  console.log(`  latest battery     ${data.latest.batteryHealth} ${data.latest.batteryStatus}, total acres ${data.latest.totalAcres}`);
  console.log(`\nOpen ${base}/drone?tracker=${encodeURIComponent(trackerId)} to see it.`);
})().catch(err => { console.error(err.message); process.exit(1); });
