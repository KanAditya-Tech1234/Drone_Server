// CSV export of one drone's points (times in IST).

const IST = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

// ISO time -> "30-10-2026 15:42:07" (IST)
function toIST(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = Object.fromEntries(IST.formatToParts(d).map(x => [x.type, x.value]));
  return `${p.day}-${p.month}-${p.year} ${p.hour === '24' ? '00' : p.hour}:${p.minute}:${p.second}`;
}

// Every cell quoted. Text a spreadsheet would run as a formula (= + - @) gets a
// leading '; real numbers (e.g. -5 battery health) cannot be formulas and stay as they are.
function cell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  if (typeof value !== 'number' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

const HEADER = ['tracker_id', 'date_time_ist', 'latitude', 'longitude', 'altitude', 'device_timestamp',
  'photo_id', 'photo_url', 'distance_from_start_m', 'flight_id', 'battery_health', 'battery_status',
  'flight_acres', 'session_acres', 'total_acres'];

function pointsToCsv(points, photoUrlFor) {
  const rows = points.map(p => [
    p.trackerId, toIST(p.recordedAt || p.receivedAt), p.lat, p.lon, p.altitude ?? '', p.timestamp ?? '',
    p.photoId ?? '', p.photoId ? photoUrlFor(p) : '',
    p.distanceFromStartM ?? '',
    p.flightId ?? '', p.batteryHealth ?? '', p.batteryStatus ?? '',
    p.flightAcres ?? '', p.sessionAcres ?? '', p.totalAcres ?? '',
  ]);
  return '﻿' + [HEADER, ...rows].map(r => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

module.exports = { pointsToCsv, toIST, cell };
