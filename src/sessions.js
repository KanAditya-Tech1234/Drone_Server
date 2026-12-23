// Flights (sessions): splits one drone's GPS points into flights and decides
// whether the latest flight is still live.
//
// The FlightId sent by the drone decides: all points of one drone with the same
// FlightId are one flight, even after a long silence or when a late point
// arrives after the next flight has begun.
//
// A point without a FlightId joins the flight in progress; after a silence of
// more than `offlineAfterMs` it starts a new flight (flightId null).
//
// A drone sends no "power off" message, so the latest flight counts as ended
// once nothing has arrived for `offlineAfterMs` (several upload intervals, so
// one missed upload does not end a flight).

const { flightDistance } = require('./distance');

function validFix(p) {
  return p && Number.isFinite(p.lat) && Number.isFinite(p.lon) &&
    p.lat >= -90 && p.lat <= 90 && p.lon >= -180 && p.lon <= 180 && !(p.lat === 0 && p.lon === 0) &&
    Number.isFinite(Date.parse(p.receivedAt));
}

// Compass bearing in degrees (0 = north, clockwise) from a to b.
function bearing(a, b) {
  const rad = Math.PI / 180;
  const y = Math.sin((b.lon - a.lon) * rad) * Math.cos(b.lat * rad);
  const x = Math.cos(a.lat * rad) * Math.sin(b.lat * rad) -
    Math.sin(a.lat * rad) * Math.cos(b.lat * rad) * Math.cos((b.lon - a.lon) * rad);
  return (Math.atan2(y, x) / rad + 360) % 360;
}

// Direction of travel from the last two different positions, or null.
function headingFromPath(points) {
  const last = points[points.length - 1];
  for (let i = points.length - 2; i >= 0; i--) {
    if (points[i].lat !== last.lat || points[i].lon !== last.lon) return Math.round(bearing(points[i], last)) % 360;
  }
  return null;
}

const position = p => ({ lat: p.lat, lon: p.lon, receivedAt: p.receivedAt, seq: p.seq });

// Splits points (oldest first; seq, flightId and receivedAt are enough) into
// flights { flightId, points }, the one heard from last at the end.
function splitFlights(points, offlineAfterMs) {
  const groups = [];                 // { flightId, points }
  const byFlightId = new Map();
  let current = null;
  let lastTime = -Infinity;
  for (const p of points) {
    const t = Date.parse(p.receivedAt);
    const flightId = p.flightId ?? null;
    if (flightId !== null) current = byFlightId.get(flightId) || null;
    else if (t - lastTime > offlineAfterMs) current = null;
    if (!current) {
      current = { flightId, points: [] };
      groups.push(current);
      if (flightId !== null) byFlightId.set(flightId, current);
    }
    current.points.push(p);
    lastTime = Math.max(lastTime, t);
  }
  const lastSeqOf = g => g.points[g.points.length - 1].seq;
  groups.sort((a, b) => lastSeqOf(a) - lastSeqOf(b));
  return groups;
}

// What the list of flights shows; needs no positions.
function summarize({ flightId, points }, i, all, { now, offlineAfterMs }) {
  const first = points[0];
  const last = points[points.length - 1];
  const lastSeenMs = Date.parse(last.receivedAt);
  const live = i === all.length - 1 && now - lastSeenMs <= offlineAfterMs;
  return {
    id: String(first.seq),
    flightId,
    number: i + 1,
    status: live ? 'live' : 'ended',
    startedAt: first.receivedAt,
    lastSeenAt: last.receivedAt,
    endedAt: live ? null : last.receivedAt,
    offlineAt: live ? new Date(lastSeenMs + offlineAfterMs).toISOString() : null,
    pointCount: points.length,
    firstSeq: first.seq,
    lastSeq: last.seq,
  };
}

// Adds what is worked out from the flight's positions to its summary.
function describe(summary, points, { distanceBySeq = null, jumpSeqs = null, sessionBySeq = null } = {}) {
  const last = points[points.length - 1];
  const live = summary.status === 'live';
  const distance = flightDistance(points);
  if (distanceBySeq) distance.bySeq.forEach((m, seq) => distanceBySeq.set(seq, m));
  if (jumpSeqs) distance.jumpSeqs.forEach(seq => jumpSeqs.add(seq));
  if (sessionBySeq) points.forEach(p => sessionBySeq.set(p.seq, summary.id));
  return {
    ...summary,
    start: position(points[0]),
    current: live ? position(last) : null,
    end: live ? null : position(last),
    headingDeg: headingFromPath(points),
    distance: distance.summary,
  };
}

// points: one drone's points, oldest first.
// Returns the flights without their points, the one heard from last at the end. If `distanceBySeq`
// (a Map) is given it receives each point's distance from the start of its
// flight; `jumpSeqs` (a Set) receives the seqs of skipped bad GPS fixes;
// `sessionBySeq` (a Map) receives the id of the flight each point belongs to.
function buildSessions(points, { now = Date.now(), offlineAfterMs, ...collect }) {
  return splitFlights(points.filter(validFix), offlineAfterMs)
    .map((flight, i, all) => describe(summarize(flight, i, all, { now, offlineAfterMs }), flight.points, collect));
}

module.exports = { buildSessions, splitFlights, summarize, describe, validFix, bearing };
