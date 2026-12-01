// Drone dashboard: one drone's flights, path, distance tiles, GPS table and images.
(function () {
  const { el, fmtIST, fmtTimeIST, fmtShortIST, batteryLabel, dash, fmtIndian, fmtM, fmtDuration, arrowIcon, pin, getJSON, tiles } = window.DT;
  const Geo = window.DTGeo;
  const POLL_MS = 5000;
  const $ = id => document.getElementById(id);

  const state = {
    trackerId: new URLSearchParams(location.search).get('tracker') || '',
    data: null,             // last full reply (sessions, photos, ...)
    points: [],             // every point of this drone, oldest first
    flight: '',             // '' = latest flight, else session id
    rangeStart: null,       // seq, or null = flight start
    rangeEnd: null,         // seq, or null = no range
    shownKey: '',           // which flight the map was last fitted to
  };

  const map = L.map('flightMap').setView([22.5, 78.9], 5);
  const t = tiles();
  L.tileLayer(t.url, t.options).addTo(map);
  const pathLayer = L.layerGroup().addTo(map);
  const rangeLayer = L.layerGroup().addTo(map);
  const boxLayer = L.layerGroup().addTo(map);
  const pointMarkers = new Map();         // seq -> circle marker

  // ------------------------------------------------------------ data helpers
  function currentSession() {
    const sessions = (state.data && state.data.sessions) || [];
    if (!sessions.length) return null;
    return sessions.find(s => s.id === state.flight) || sessions[sessions.length - 1];
  }
  function flightPoints(s) {
    if (!s) return [];
    return state.points.filter(p => p.seq >= s.firstSeq && p.seq <= s.lastSeq);
  }
  function rangeActive() { return state.rangeEnd !== null; }
  function rangeSeqs(fp) {
    if (!rangeActive() || !fp.length) return null;
    let a = state.rangeStart === null ? fp[0].seq : state.rangeStart;
    let b = state.rangeEnd;
    if (a > b) [a, b] = [b, a];
    return [a, b];
  }

  // ------------------------------------------------------------ drawing
  function pointPopup(p, fp) {
    const s = currentSession();
    return el('div', { class: 'popup' },
      el('div', { class: 'title' }, fmtIST(p.recordedAt || p.receivedAt)),
      p.timeSource === 'server' ? el('div', { class: 'row small muted' }, '(time when received)') : null,
      el('div', { class: 'row small' }, `${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}`),
      el('div', { class: 'row small' }, 'Altitude: ', dash(p.altitude)),
      el('div', { class: 'row small' }, 'From start: ', fmtM(p.distanceFromStartM)),
      el('div', { class: 'row small' }, 'Flight ID: ', dash(p.flightId)),
      el('div', { class: 'row small' }, 'Battery: ', dash(p.batteryHealth), ' ', batteryLabel(p.batteryStatus)),
      p.gpsJump ? el('div', { class: 'row small' }, el('span', { class: 'label' }, 'Bad GPS fix (not counted)')) : null,
      p.photoUrl ? el('a', { href: p.photoUrl, target: '_blank', rel: 'noopener' }, el('img', { src: p.photoUrl, alt: 'Image sent with this point', loading: 'lazy' })) : null,
      p.gpsJump ? null : el('div', { class: 'actions' },
        el('button', { class: 'btn small', type: 'button', onclick: () => setStart(p, fp, s) }, 'Set as start')));
  }

  function setStart(p, fp) {
    state.rangeStart = p.seq;
    if (state.rangeEnd === null || state.rangeEnd === p.seq) state.rangeEnd = lastGood(fp).seq;
    map.closePopup();
    drawRange();
  }
  function lastGood(fp) {
    for (let i = fp.length - 1; i >= 0; i--) if (!fp[i].gpsJump) return fp[i];
    return fp[fp.length - 1];
  }

  function drawPath(fit) {
    pathLayer.clearLayers();
    pointMarkers.clear();
    const s = currentSession();
    const fp = flightPoints(s);
    if (!fp.length) { drawRange(); return; }
    const good = fp.filter(p => !p.gpsJump);
    L.polyline(good.map(p => [p.lat, p.lon]), { color: '#138a4b', weight: 4, opacity: .85 }).addTo(pathLayer);

    for (const p of fp) {
      const m = L.circleMarker([p.lat, p.lon], p.gpsJump
        ? { radius: 5, color: '#fff', weight: 1, fillColor: '#9aa1a9', fillOpacity: 1 }
        : { radius: 4, color: '#0d6b39', weight: 1, fillColor: '#ffffff', fillOpacity: 1 });
      m.bindPopup(() => pointPopup(p, fp), { maxWidth: 240 });
      m.on('click', () => {
        if (p.gpsJump) return;
        state.rangeEnd = p.seq;           // measure (start or chosen start) -> this point
        drawRange();
      });
      m.addTo(pathLayer);
      pointMarkers.set(p.seq, m);
    }

    const first = fp[0];
    const last = lastGood(fp);
    L.marker([first.lat, first.lon], { icon: pin('#138a4b'), title: 'Start' }).bindTooltip('Start').addTo(pathLayer);
    if (s.status === 'live') {
      L.marker([last.lat, last.lon], { icon: arrowIcon(s.headingDeg), title: 'Now' }).bindTooltip('Current position').addTo(pathLayer);
    } else {
      L.marker([last.lat, last.lon], { icon: pin('#c9372c'), title: 'End' }).bindTooltip('End').addTo(pathLayer);
    }
    if (fit) map.fitBounds(good.map(p => [p.lat, p.lon]), { padding: [30, 30], maxZoom: 18 });
    drawRange();
  }

  // Range highlight, tiles and boxes (no full redraw, so open popups stay open).
  function drawRange() {
    rangeLayer.clearLayers();
    const s = currentSession();
    const fp = flightPoints(s);
    const seqs = rangeSeqs(fp);
    let summary = s ? s.distance : null;
    let endPoint = fp.length ? fp[fp.length - 1] : null;

    if (seqs) {
      const sum = Geo.summaryBetween(fp, seqs[0], seqs[1]);
      if (sum) {
        summary = sum;
        endPoint = fp.find(p => p.seq === seqs[1]);
        const part = fp.filter(p => p.seq >= seqs[0] && p.seq <= seqs[1] && !p.gpsJump);
        L.polyline(part.map(p => [p.lat, p.lon]), { color: '#f08a12', weight: 7, opacity: .9 }).addTo(rangeLayer);
        const a = fp.find(p => p.seq === seqs[0]);
        L.circleMarker([a.lat, a.lon], { radius: 7, color: '#f08a12', weight: 3, fillColor: '#fff', fillOpacity: 1, interactive: false }).addTo(rangeLayer);
        L.circleMarker([endPoint.lat, endPoint.lon], { radius: 7, color: '#f08a12', weight: 3, fillColor: '#f08a12', fillOpacity: 1, interactive: false }).addTo(rangeLayer);
        $('rangeText').textContent = `Showing point ${sum.fromNumber} → point ${sum.toNumber} of this flight` +
          (state.rangeStart === null ? ' (flight start → chosen point)' : '');
        $('rangeBar').classList.add('show');
      } else {
        state.rangeStart = null; state.rangeEnd = null;
        $('rangeBar').classList.remove('show');
      }
    } else {
      $('rangeBar').classList.remove('show');
    }
    drawTiles(summary, fp, endPoint);
    drawBoxes(summary, fp, seqs);
  }

  function drawTiles(sum, fp, endPoint) {
    $('tFlown').textContent = sum ? fmtM(sum.flownM) : '–';
    $('tFlownSub').textContent = sum
      ? `${fmtDuration(sum.durationSec)} · avg ${sum.avgSpeedKmh === null || sum.avgSpeedKmh === undefined ? '–' : sum.avgSpeedKmh + ' km/h'}`
      : 'No positions in this flight';
    $('tStraight').textContent = sum ? fmtM(sum.straightLineM) : '–';
    $('tStraightSub').textContent = sum ? 'As the crow flies' : '';
    $('tBox').textContent = sum ? `${fmtM(sum.startEndBox.eastWestM)} × ${fmtM(sum.startEndBox.northSouthM)}` : '–';
    $('tBoxSub').textContent = sum ? `East–west × north–south · along the sides ${fmtM(sum.startEndBox.alongSidesM)}` : '';

    // Total acres: newest point (up to the range end) that has one.
    let src = null;
    if (endPoint) {
      for (let i = fp.length - 1; i >= 0; i--) {
        if (fp[i].seq <= endPoint.seq && fp[i].totalAcres !== null && fp[i].totalAcres !== undefined) { src = fp[i]; break; }
      }
    }
    $('tAcres').textContent = src ? fmtIndian(src.totalAcres) : '–';
    $('tAcresSub').textContent = src ? `Sent by the drone · ${fmtTimeIST(src.recordedAt || src.receivedAt)}` : 'Not sent by this drone yet';
  }

  function drawBoxes(sum, fp, seqs) {
    boxLayer.clearLayers();
    if (!sum || !fp.length) return;
    if ($('showArea').checked) {
      const b = sum.areaBox;
      L.rectangle([[b.south, b.west], [b.north, b.east]], { color: '#138a4b', weight: 2, dashArray: '6 6', fill: false, interactive: false }).addTo(boxLayer);
    }
    if ($('showStartEnd').checked) {
      const a = seqs ? fp.find(p => p.seq === seqs[0]) : fp[0];
      const b = seqs ? fp.find(p => p.seq === seqs[1]) : lastGood(fp);
      if (a && b) {
        L.rectangle([[a.lat, a.lon], [b.lat, b.lon]], { color: '#f08a12', weight: 2, dashArray: '6 6', fill: false, interactive: false }).addTo(boxLayer);
      }
    }
  }

  function drawChips() {
    const d = state.data;
    const s = currentSession();
    const fp = flightPoints(s);
    const chip = (name, value) => el('span', { class: 'chip' }, name, ' ', el('b', {}, value));
    $('chips').replaceChildren(
      chip('Flights', (d.sessions || []).length),
      chip('Positions in this flight', fp.length),
      chip('Images', d.photoCount),
      chip('Sends every', `${Math.round(d.intervalMs / 100) / 10} s`),
      s ? chip('Started', fmtIST(s.startedAt)) : null,
      s ? chip('Last seen', fmtIST(s.lastSeenAt)) : null,
      s ? el('span', { class: `label ${s.status === 'live' ? 'live' : ''}` }, s.status === 'live' ? 'Live' : 'Ended') : null);
  }

  function drawTable() {
    const fp = flightPoints(currentSession());
    const rows = fp.slice().reverse().map(p => el('tr', {
      style: 'cursor:pointer',
      onclick: () => {
        const m = pointMarkers.get(p.seq);
        if (m) { map.setView(m.getLatLng(), Math.max(map.getZoom(), 17)); m.openPopup(); }
      },
    },
    el('td', {}, p.lat.toFixed(6)),
    el('td', {}, p.lon.toFixed(6)),
    el('td', {}, dash(p.altitude)),
    el('td', {}, fmtIST(p.recordedAt || p.receivedAt), p.timeSource === 'server' ? ' (received)' : ''),
    el('td', {}, dash(p.flightId)),
    el('td', {}, dash(p.batteryHealth)),
    el('td', {}, batteryLabel(p.batteryStatus)),
    el('td', {}, p.flightAcres === null || p.flightAcres === undefined ? '–' : fmtIndian(p.flightAcres)),
    el('td', {}, p.sessionAcres === null || p.sessionAcres === undefined ? '–' : fmtIndian(p.sessionAcres))));
    $('rows').replaceChildren(...(rows.length ? rows : [el('tr', {}, el('td', { colspan: 9, class: 'empty' }, 'No positions in this flight.'))]));
  }

  function drawThumbs() {
    const photos = (state.data.photos || []).slice().reverse();
    $('thumbs').replaceChildren(...(photos.length ? photos.map(p => el('button', {
      class: 'thumb', type: 'button', title: p.originalName || 'Image',
      onclick: () => openViewer(p),
    }, el('img', { src: p.url, alt: `Image from ${p.trackerId}`, loading: 'lazy' }), el('span', {}, fmtIST(p.recordedAt || p.receivedAt))))
      : [el('p', { class: 'empty' }, 'No images from this drone yet.')]));
  }

  function openViewer(p) {
    $('viewerImg').src = p.url;
    $('viewerImg').alt = p.originalName || 'Drone image';
    $('viewerOpen').href = p.url;
    $('viewerText').textContent = `${fmtIST(p.recordedAt || p.receivedAt)}${p.lat !== null ? ` · ${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}` : ' · no GPS fix'}`;
    $('viewer').showModal();
  }
  $('viewerClose').addEventListener('click', () => $('viewer').close());
  $('viewer').addEventListener('click', e => { if (e.target === $('viewer')) $('viewer').close(); });

  function drawFlightSelect() {
    const sessions = (state.data.sessions || []).slice().reverse();
    const sel = $('flight');
    const opts = [el('option', { value: '' }, 'Latest flight')];
    for (const s of sessions) {
      const end = s.status === 'live' ? 'now (live)' : fmtShortIST(s.endedAt).slice(11);
      opts.push(el('option', { value: s.id }, `Flight ${s.number} · ${fmtShortIST(s.startedAt)} → ${end}`));
    }
    sel.replaceChildren(...opts);
    sel.value = sessions.some(s => s.id === state.flight) ? state.flight : '';
  }

  function drawAll(fit) {
    drawFlightSelect();
    drawChips();
    drawPath(fit);
    drawTable();
    drawThumbs();
  }

  // ------------------------------------------------------------ loading
  function signature(d) {
    const s = d.session;
    return [d.pointCount, d.photoCount, d.intervalMs, s && s.status, s && s.lastSeq, (d.sessions || []).length].join('|');
  }

  async function loadTrackers() {
    const sel = $('tracker');
    let list = [];
    try {
      list = (await getJSON('/api/data')).trackers || [];
    } catch (err) { /* shown below */ }
    if (!state.trackerId && list.length) {
      state.trackerId = list[list.length - 1];
      history.replaceState(null, '', `/drone?tracker=${encodeURIComponent(state.trackerId)}`);
    }
    if (state.trackerId && !list.some(id => id.toLowerCase() === state.trackerId.toLowerCase())) list.push(state.trackerId);
    sel.replaceChildren(...list.map(id => el('option', { value: id }, id)));
    const match = list.find(id => id.toLowerCase() === state.trackerId.toLowerCase());
    if (match) sel.value = match;
  }

  async function loadFull() {
    $('exportCsv').href = `/api/export/${encodeURIComponent(state.trackerId)}/csv`;
    const d = await getJSON(`/api/data/${encodeURIComponent(state.trackerId)}`);
    state.data = d;
    state.points = d.points;
    state.sig = signature(d);
    $('message').textContent = '';
    const key = `${state.trackerId}|${currentSession() ? currentSession().id : ''}`;
    drawAll(key !== state.shownKey);
    state.shownKey = key;
  }

  async function poll() {
    try {
      if (!state.trackerId) return;
      if (!state.data) { await loadFull(); return; }
      // Ask again for the newest point we have too: its bad-fix flag can change once the next one arrives.
      const known = state.points;
      const since = known.length >= 2 ? known[known.length - 2].seq : 0;
      const d = await getJSON(`/api/data/${encodeURIComponent(state.trackerId)}?since=${since}`);
      const sig = signature(d);
      if (sig === state.sig) return;
      state.points = known.filter(p => p.seq <= since).concat(d.points);
      state.data = { ...d, points: state.points };
      state.sig = sig;
      const s = currentSession();
      const key = `${state.trackerId}|${s ? s.id : ''}`;
      const fit = key !== state.shownKey;
      state.shownKey = key;
      if (fit) { state.rangeStart = null; state.rangeEnd = null; }
      drawAll(fit);
    } catch (err) {
      if (err.status !== 404) $('message').textContent = `Could not refresh (${err.message}). Retrying…`;
    } finally {
      setTimeout(poll, POLL_MS);
    }
  }

  // ------------------------------------------------------------ controls
  $('tracker').addEventListener('change', e => {
    state.trackerId = e.target.value;
    state.flight = ''; state.rangeStart = null; state.rangeEnd = null; state.shownKey = '';
    history.replaceState(null, '', `/drone?tracker=${encodeURIComponent(state.trackerId)}`);
    loadFull().catch(showLoadError);
  });
  $('flight').addEventListener('change', e => {
    state.flight = e.target.value;
    state.rangeStart = null; state.rangeEnd = null;
    const s = currentSession();
    state.shownKey = `${state.trackerId}|${s ? s.id : ''}`;
    drawChips(); drawPath(true); drawTable();
  });
  $('clearRange').addEventListener('click', () => { state.rangeStart = null; state.rangeEnd = null; drawRange(); });
  $('showArea').addEventListener('change', drawRange);
  $('showStartEnd').addEventListener('change', drawRange);

  function showLoadError(err) {
    $('message').textContent = err.status === 404
      ? `No data for drone "${state.trackerId}" yet.`
      : `Could not load data (${err.message}).`;
  }

  (async function init() {
    await loadTrackers();
    if (!state.trackerId) {
      $('message').textContent = 'No drone has sent data yet. Positions appear here as soon as a drone uploads.';
      $('exportCsv').style.display = 'none';
      setTimeout(() => location.reload(), 15000);
      return;
    }
    try { await loadFull(); } catch (err) { showLoadError(err); }
    setTimeout(poll, POLL_MS);
  })();
})();
