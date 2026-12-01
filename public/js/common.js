// Helpers shared by the pages. Values from the API are only ever put on the
// page with textContent / attributes (never innerHTML), so they cannot inject HTML.
(function () {
  // el('div', { class: 'x', onclick: fn }, 'text', otherNode, ...)
  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (k === 'class') node.className = v;
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat()) {
      if (c === undefined || c === null || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  const IST = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  function parts(iso) {
    const d = new Date(iso);
    if (!iso || Number.isNaN(d.getTime())) return null;
    const p = Object.fromEntries(IST.formatToParts(d).map(x => [x.type, x.value]));
    if (p.hour === '24') p.hour = '00';
    return p;
  }
  // "30-11-2026 10:00:00 IST"
  function fmtIST(iso) {
    const p = parts(iso);
    return p ? `${p.day}-${p.month}-${p.year} ${p.hour}:${p.minute}:${p.second} IST` : '–';
  }
  // "10:00:00 IST"
  function fmtTimeIST(iso) {
    const p = parts(iso);
    return p ? `${p.hour}:${p.minute}:${p.second} IST` : '–';
  }
  // "30-11-2026 10:00"
  function fmtShortIST(iso) {
    const p = parts(iso);
    return p ? `${p.day}-${p.month}-${p.year} ${p.hour}:${p.minute}` : '–';
  }

  function batteryClass(status) {
    const s = String(status || '').trim().toUpperCase();
    if (['GOOD', 'OK', 'NORMAL', 'FULL'].includes(s)) return 'good';
    if (['LOW', 'WARNING', 'CHARGING'].includes(s)) return 'warn';
    if (['CRITICAL', 'EMPTY', 'ERROR'].includes(s)) return 'bad';
    return '';
  }
  function batteryLabel(status) {
    if (status === null || status === undefined || status === '') return document.createTextNode('–');
    return el('span', { class: `label ${batteryClass(status)}` }, status);
  }

  const dash = v => (v === null || v === undefined || v === '' ? '–' : v);
  const INDIAN = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 4 });
  const fmtIndian = n => (Number.isFinite(n) ? INDIAN.format(n) : '–');

  function fmtM(m) {
    if (!Number.isFinite(m)) return '–';
    if (Math.abs(m) >= 1000) return `${(m / 1000).toLocaleString('en-IN', { maximumFractionDigits: 2 })} km`;
    return `${m.toLocaleString('en-IN', { maximumFractionDigits: 1 })} m`;
  }
  function fmtDuration(sec) {
    if (!Number.isFinite(sec)) return '–';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h) return `${h} h ${m} min`;
    if (m) return `${m} min ${s} s`;
    return `${s} s`;
  }

  // Arrow marker pointing in `heading` degrees (0 = north). Only numbers go into the HTML.
  function arrowIcon(heading, color) {
    const deg = Number.isFinite(heading) ? Math.round(heading) : 0;
    const fill = /^#[0-9a-f]{3,6}$/i.test(color || '') ? color : '#138a4b';
    return L.divIcon({
      className: 'drone-arrow',
      iconSize: [30, 30],
      iconAnchor: [15, 15],
      popupAnchor: [0, -12],
      html: `<svg viewBox="0 0 30 30" style="transform: rotate(${deg}deg)"><path d="M15 2 L26 27 L15 21 L4 27 Z" fill="${fill}" stroke="#fff" stroke-width="2" stroke-linejoin="round"/></svg>`,
    });
  }

  function pin(color) {
    return L.divIcon({
      className: 'drone-arrow',
      iconSize: [26, 34],
      iconAnchor: [13, 33],
      popupAnchor: [0, -30],
      html: `<svg viewBox="0 0 26 34" style="width:26px;height:34px"><path d="M13 1 C6 1 1 6.5 1 13 C1 22 13 33 13 33 C13 33 25 22 25 13 C25 6.5 20 1 13 1 Z" fill="${color}" stroke="#fff" stroke-width="2"/><circle cx="13" cy="13" r="4.5" fill="#fff"/></svg>`,
    });
  }

  async function getJSON(url) {
    const res = await fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(body.message || `HTTP ${res.status}`); e.status = res.status; e.body = body; throw e; }
    return body;
  }

  function tiles() {
    return {
      url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      options: { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' },
    };
  }

  document.addEventListener('DOMContentLoaded', () => {
    const out = document.getElementById('logout');
    if (out) {
      out.addEventListener('click', async () => {
        await fetch('/auth/logout', { method: 'POST' }).catch(() => {});
        location.href = '/login';
      });
    }
  });

  window.DT = { el, fmtIST, fmtTimeIST, fmtShortIST, batteryClass, batteryLabel, dash, fmtIndian, fmtM, fmtDuration, arrowIcon, pin, getJSON, tiles };
})();
