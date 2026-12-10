// Live map: every drone's latest position, refreshed every 5 seconds.
(function () {
  const { el, fmtIST, batteryLabel, dash, arrowIcon, getJSON, addBaseLayers, ENDED_COLOR } = window.DT;
  const REFRESH_MS = 5000;

  const map = L.map('liveMap', { zoomControl: true }).setView([22.5, 78.9], 5);
  addBaseLayers(map);

  const markers = new Map();          // lower-case tracker ID -> { marker, live }
  const canHover = window.matchMedia('(hover: hover)').matches;
  const listEl = document.getElementById('droneList');
  const statusEl = document.getElementById('status');
  let fitted = false;

  const dashboardUrl = id => `/drone?tracker=${encodeURIComponent(id)}`;

  function popupContent(info) {
    const { trackerId, session, point } = info;
    return el('div', { class: 'popup' },
      el('div', { class: 'title' }, trackerId),
      el('div', { class: 'row' }, session.status === 'live'
        ? el('span', { class: 'label live' }, 'Live') : el('span', { class: 'label ended' }, 'Ended')),
      el('div', { class: 'row small' }, 'Last: ', fmtIST(session.lastSeenAt)),
      el('div', { class: 'row small' }, 'Battery: ', dash(point && point.batteryHealth), ' ',
        batteryLabel(point && point.batteryStatus)),
      el('div', { class: 'actions' }, el('a', { class: 'btn small primary', href: dashboardUrl(trackerId) }, 'Open dashboard')));
  }

  function draw(data) {
    const latestPoint = new Map();
    for (const p of data.points || []) latestPoint.set(String(p.trackerId).toLowerCase(), p);

    const seen = new Set();
    const rows = [];
    const bounds = [];
    for (const ts of data.trackerStatus || []) {
      const s = ts.session;
      if (!s) continue;
      const key = ts.trackerId.toLowerCase();
      const pos = s.current || s.end;
      const live = s.status === 'live';
      const info = { trackerId: ts.trackerId, session: s, point: latestPoint.get(key) };
      seen.add(key);
      bounds.push([pos.lat, pos.lon]);

      let entry = markers.get(key);
      if (entry && entry.live !== live) { entry.marker.remove(); markers.delete(key); entry = null; }
      if (!entry) {
        const marker = live
          ? L.marker([pos.lat, pos.lon], { icon: arrowIcon(s.headingDeg), title: ts.trackerId })
          : L.circleMarker([pos.lat, pos.lon], { radius: 10, color: '#fff', weight: 3, fillColor: ENDED_COLOR, fillOpacity: 1, className: 'ended-dot' });
        marker.bindPopup('', { autoPan: false, closeButton: !canHover });
        if (canHover) {
          marker.on('mouseover', () => marker.openPopup());
          marker.on('click', () => { location.href = dashboardUrl(ts.trackerId); });
        }
        marker.addTo(map);
        entry = { marker, live };
        markers.set(key, entry);
      } else {
        entry.marker.setLatLng([pos.lat, pos.lon]);
        if (live) entry.marker.setIcon(arrowIcon(s.headingDeg));
      }
      entry.marker.setPopupContent(popupContent(info));

      rows.push(el('li', {},
        el('button', { type: 'button', onclick: () => { map.setView([pos.lat, pos.lon], Math.max(map.getZoom(), 16)); entry.marker.openPopup(); } },
          el('span', { class: 'id' }, ts.trackerId),
          live ? el('span', { class: 'label live' }, 'Live') : el('span', { class: 'label ended' }, 'Ended'),
          el('span', { class: 'seen' }, 'Last seen ', fmtIST(s.lastSeenAt)))));
    }
    for (const [key, entry] of markers) {
      if (!seen.has(key)) { entry.marker.remove(); markers.delete(key); }
    }
    listEl.replaceChildren(...(rows.length ? rows : [el('li', { class: 'empty' }, 'No drone has sent a position yet.')]));

    if (!fitted && bounds.length) {
      map.fitBounds(bounds, { padding: [40, 40], maxZoom: 16 });
      fitted = true;
    }
    statusEl.textContent = `Updated ${fmtIST(data.serverTime)} · refreshes every 5 s`;
  }

  async function refresh() {
    try {
      draw(await getJSON('/api/data'));
    } catch (err) {
      statusEl.textContent = `Could not load data (${err.message}). Retrying…`;
    } finally {
      setTimeout(refresh, REFRESH_MS);
    }
  }
  refresh();
})();
