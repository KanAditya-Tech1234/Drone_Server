// Reading and checking the fields of one upload (JSON body, form-data fields
// or URL query). Nothing here touches the database: every field is checked
// first, so a refused request stores nothing.

// Plain query/form values can arrive as arrays when a key is repeated: use the last.
const scalar = v => (Array.isArray(v) ? v[v.length - 1] : v);

// Picks a value using any of the accepted key spellings (exact match).
function pick(data, ...keys) {
  for (const k of keys) {
    const v = scalar(data[k]);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

// The six newer fields are matched ignoring case, spaces, "_" and "-".
const NEW_FIELDS = {
  flightid: 'flightId', flight: 'flightId',
  batteryhealth: 'batteryHealth', batthealth: 'batteryHealth',
  batterystatus: 'batteryStatus', battstatus: 'batteryStatus',
  flightacres: 'flightAcres',
  sessionacres: 'sessionAcres',
  totalacres: 'totalAcres',
};
const LABEL = {
  flightId: 'FlightId', batteryHealth: 'BatteryHealth', batteryStatus: 'BatteryStatus',
  flightAcres: 'FlightAcres', sessionAcres: 'SessionAcres', totalAcres: 'TotalAcres',
};
const norm = key => String(key).toLowerCase().replace(/[\s_-]/g, '');

// A number, or a number written as text ("12.5"). Anything else: NaN.
function toNumber(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return NaN;
}

// FlightId, BatteryHealth (whole numbers), BatteryStatus (text <= 40 chars),
// FlightAcres, SessionAcres, TotalAcres (any number). Missing or empty = null.
function readExtraFields(data) {
  const raw = {};
  for (const [key, value] of Object.entries(data || {})) {
    const field = NEW_FIELDS[norm(key)];
    if (field) raw[field] = scalar(value);
  }
  const errors = [];
  const values = {};
  const empty = v => v === undefined || v === null || v === '';

  for (const field of ['flightId', 'batteryHealth']) {
    const v = raw[field];
    if (empty(v)) { values[field] = null; continue; }
    const n = toNumber(v);
    if (!Number.isSafeInteger(n)) errors.push(`${LABEL[field]} must be a whole number`);
    else values[field] = n;
  }

  const status = raw.batteryStatus;
  if (empty(status)) values.batteryStatus = null;
  else if ((typeof status === 'string' || typeof status === 'number') && String(status).trim().length <= 40) {
    values.batteryStatus = String(status).trim() || null;
  } else {
    errors.push('BatteryStatus must be text up to 40 characters (e.g. "GOOD", "LOW")');
  }

  for (const field of ['flightAcres', 'sessionAcres', 'totalAcres']) {
    const v = raw[field];
    if (empty(v)) { values[field] = null; continue; }
    const n = toNumber(v);
    if (!Number.isFinite(n)) errors.push(`${LABEL[field]} must be a number (decimals allowed, e.g. 3.75)`);
    else values[field] = n;
  }
  return { errors, values };
}

function formatAltitude(alt) {
  if (alt === undefined || alt === null || alt === '') return null;
  const s = String(alt).trim();
  return /^-?\d+(\.\d+)?$/.test(s) ? `${s}m` : s;
}

// Reads one report. Returns { errors: [...], report } where report holds the
// cleaned values; hasFix says whether the coordinates can go on the map.
function readReport(data, { hasImage }) {
  const trackerId = String(pick(data, 'TrackerId', 'trackerId', 'trackerID', 'id') ?? 'UNKNOWN').trim().slice(0, 100) || 'UNKNOWN';
  const lat = toNumber(pick(data, 'Latitude', 'latitude', 'lat'));
  const lon = toNumber(pick(data, 'Longitude', 'longitude', 'lon', 'lng'));
  const hasFix = Number.isFinite(lat) && Number.isFinite(lon) && !(lat === 0 && lon === 0) &&
    lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
  const ts = pick(data, 'Timestamp', 'timestamp', 'ts', 'time');
  const extra = readExtraFields(data);

  const errors = [];
  if (!hasImage && !hasFix) errors.push('invalid or missing coordinates (Latitude/Longitude)');
  errors.push(...extra.errors);

  return {
    errors,
    report: {
      trackerId,
      trackerKey: trackerId.toLowerCase(),
      hasFix,
      lat: hasFix ? lat : null,
      lon: hasFix ? lon : null,
      altitude: formatAltitude(pick(data, 'Altitude', 'altitude', 'alt')),
      timestamp: ts === undefined ? null : String(ts).slice(0, 64),
      ...extra.values,
    },
  };
}

function hasCoordinates(data) {
  return pick(data, 'Latitude', 'latitude', 'lat') !== undefined ||
    pick(data, 'Longitude', 'longitude', 'lon', 'lng') !== undefined;
}

module.exports = { pick, readReport, readExtraFields, hasCoordinates, formatAltitude, toNumber };
