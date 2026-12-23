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
    return el('div', { class: 'popup' },
      el('div', { class: 'title' }, info.trackerId),
      el('div', { class: 'row' }, info.status === 'live'
        ? el('span', { class: 'label live' }, 'Live') : el('span', { class: 'label ended' }, 'Ended')),
      el('div', { class: 'row small' }, 'Last: ', fmtIST(info.lastSeenAt)),
      el('div', { class: 'row small' }, 'Battery: ', dash(info.batteryHealth), ' ',
        batteryLabel(info.batteryStatus)),
      el('div', { class: 'actions' }, el('a', { class: 'btn small primary', href: dashboardUrl(info.trackerId) }, 'Open dashboard')));
  }

  function draw(data) {
    const seen = new Set();
    const rows = [];
    const bounds = [];
    for (const info of data.drones || []) {
      const key = info.trackerId.toLowerCase();
      const live = info.status === 'live';
      seen.add(key);
      bounds.push([info.lat, info.lon]);

      let entry = markers.get(key);
      if (entry && entry.live !== live) { entry.marker.remove(); markers.delete(key); entry = null; }
      if (!entry) {
        const marker = live
          ? L.marker([info.lat, info.lon], { icon: arrowIcon(info.headingDeg), title: info.trackerId })
          : L.circleMarker([info.lat, info.lon], { radius: 10, color: '#fff', weight: 3, fillColor: ENDED_COLOR, fillOpacity: 1, className: 'ended-dot' });
        marker.bindPopup('', { autoPan: false, closeButton: !canHover });
        if (canHover) {
          marker.on('mouseover', () => marker.openPopup());
          marker.on('click', () => { location.href = dashboardUrl(info.trackerId); });
        }
        marker.addTo(map);
        entry = { marker, live };
        markers.set(key, entry);
      } else {
        entry.marker.setLatLng([info.lat, info.lon]);
        if (live) entry.marker.setIcon(arrowIcon(info.headingDeg));
      }
      entry.marker.setPopupContent(popupContent(info));

      rows.push(el('li', {},
        el('button', { type: 'button', onclick: () => { map.setView([info.lat, info.lon], Math.max(map.getZoom(), 16)); entry.marker.openPopup(); } },
          el('span', { class: 'id' }, info.trackerId),
          live ? el('span', { class: 'label live' }, 'Live') : el('span', { class: 'label ended' }, 'Ended'),
          el('span', { class: 'seen' }, 'Last seen ', fmtIST(info.lastSeenAt)))));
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
      draw(await getJSON('/api/live'));
    } catch (err) {
      statusEl.textContent = `Could not load data (${err.message}). Retrying…`;
    } finally {
      setTimeout(refresh, REFRESH_MS);
    }
  }
  refresh();
})();
