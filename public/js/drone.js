// Drone dashboard: one drone's flights, path, measuring tool and GPS table.
(function () {
  const { el, fmtIST, fmtTimeIST, fmtShortIST, batteryLabel, dash, fmtIndian, fmtM, arrowIcon, pin, getJSON, addBaseLayers, saved } = window.DT;
  const Geo = window.DTGeo;
  const POLL_MS = 5000;
  const SAVE_EVERY_MS = 30000;            // how often a live flight is written to the browser's copy
  const MIN_PICK = 3;
  const MAX_PICK = 8;
  const $ = id => document.getElementById(id);

  const state = {
    trackerId: new URLSearchParams(location.search).get('tracker') || '',
    data: null,             // last reply: sessions (list of flights), session (the one on the page)
    points: [],             // the points of that flight, oldest first
    flight: '',             // chosen flight: '' = latest, else session id
    ticket: 0,              // goes up when another drone or flight is chosen; older replies are ignored
    loading: 0,             // ticket of the request under way
    shownKey: '',           // which flight the map was last fitted to
    measuring: false,       // measuring tool switched on
    picked: [],             // seqs of the points picked for measuring, in click order
    note: '',               // short message in the measuring bar (e.g. "at most 8")
  };

  const map = L.map('flightMap').setView([22.5, 78.9], 5);
  addBaseLayers(map);
  const pathLayer = L.layerGroup().addTo(map);
  const boxLayer = L.layerGroup().addTo(map);
  const measureLayer = L.layerGroup().addTo(map);
  const pointMarkers = new Map();         // seq -> circle marker

  // ------------------------------------------------------------ data helpers
  const currentSession = () => (state.data && state.data.session) || null;
  const flightPoints = s => (s ? state.points : []);
  function lastGood(fp) {
    for (let i = fp.length - 1; i >= 0; i--) if (!fp[i].gpsJump) return fp[i];
    return fp[fp.length - 1];
  }

  // ------------------------------------------------------------ point details
  function pointPopup(p) {
    return el('div', { class: 'popup' },
      el('div', { class: 'title' }, fmtIST(p.recordedAt || p.receivedAt)),
      p.timeSource === 'server' ? el('div', { class: 'row small muted' }, '(time when received)') : null,
      el('div', { class: 'row small' }, `${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}`),
      el('div', { class: 'row small' }, 'Altitude: ', dash(p.altitude)),
      el('div', { class: 'row small' }, 'From start: ', fmtM(p.distanceFromStartM)),
      el('div', { class: 'row small' }, 'Flight ID: ', dash(p.flightId)),
      el('div', { class: 'row small' }, 'Battery: ', dash(p.batteryHealth), ' ', batteryLabel(p.batteryStatus)),
      p.gpsJump ? el('div', { class: 'row small' }, el('span', { class: 'label' }, 'Bad GPS fix (not counted)')) : null);
  }
  function openPointPopup(p) {
    L.popup({ maxWidth: 240, offset: [0, -2] }).setLatLng([p.lat, p.lon]).setContent(pointPopup(p)).openOn(map);
  }

  // ------------------------------------------------------------ path
  function drawPath(fit) {
    pathLayer.clearLayers();
    pointMarkers.clear();
    const s = currentSession();
    const fp = flightPoints(s);
    if (!fp.length) { drawAreaBox(); drawMeasure(); return; }
    const good = fp.filter(p => !p.gpsJump);
    L.polyline(good.map(p => [p.lat, p.lon]), { color: '#138a4b', weight: 4, opacity: .85, interactive: false }).addTo(pathLayer);

    const first = fp[0];
    const last = lastGood(fp);
    L.marker([first.lat, first.lon], { icon: pin('#138a4b'), title: 'Start', interactive: false }).addTo(pathLayer);
    if (s.status === 'live') {
      L.marker([last.lat, last.lon], { icon: arrowIcon(s.headingDeg), title: 'Now', interactive: false }).addTo(pathLayer);
    } else {
      L.marker([last.lat, last.lon], { icon: pin('#c9372c'), title: 'End', interactive: false }).addTo(pathLayer);
    }

    // The points go on top of the pins so every one of them can be clicked.
    for (const p of fp) {
      const m = L.circleMarker([p.lat, p.lon], p.gpsJump
        ? { radius: 5, color: '#fff', weight: 1, fillColor: '#9aa1a9', fillOpacity: 1 }
        : { radius: 6, color: '#0d6b39', weight: 2, fillColor: '#ffffff', fillOpacity: 1 });
      m.on('click', e => {
        L.DomEvent.stopPropagation(e);
        if (state.measuring) togglePick(p);
        else openPointPopup(p);
      });
      m.addTo(pathLayer);
      pointMarkers.set(p.seq, m);
    }
    if (fit) map.fitBounds(good.map(p => [p.lat, p.lon]), { padding: [30, 30], maxZoom: 18 });
    drawAreaBox();
    drawMeasure();
  }

  // ------------------------------------------------------------ area box
  function drawAreaBox() {
    const s = currentSession();
    boxLayer.clearLayers();
    if (s && s.distance && $('showArea').checked) {
      const b = s.distance.areaBox;
      L.rectangle([[b.south, b.west], [b.north, b.east]], { color: '#138a4b', weight: 2, dashArray: '6 6', fill: false, interactive: false }).addTo(boxLayer);
    }
  }

  // ------------------------------------------------------------ measuring (3 to 8 points)
  function usablePoints() {
    return flightPoints(currentSession()).filter(p => !p.gpsJump);
  }
  function pickedPoints() {
    const bySeq = new Map(usablePoints().map(p => [p.seq, p]));
    return state.picked.map(seq => bySeq.get(seq)).filter(Boolean);
  }

  function togglePick(p) {
    if (p.gpsJump) { state.note = 'That point is a bad GPS fix and cannot be used.'; drawMeasure(); return; }
    const i = state.picked.indexOf(p.seq);
    if (i >= 0) {
      state.picked.splice(i, 1);
      state.note = '';
    } else if (state.picked.length >= MAX_PICK) {
      state.note = `At most ${MAX_PICK} points. Click a numbered point to remove it first.`;
    } else {
      state.picked.push(p.seq);
      state.note = '';
    }
    drawMeasure();
    drawTableMarks();
  }

  function setMeasuring(on) {
    state.measuring = on;
    state.note = '';
    if (!on) state.picked = [];
    map.closePopup();
    $('measureBtn').setAttribute('aria-pressed', String(on));
    $('measureBtn').textContent = on ? 'Measuring…' : 'Measure distance & area';
    $('measureBar').classList.toggle('show', on);
    map.getContainer().classList.toggle('measuring', on);
    $('mapHint').textContent = on
      ? `Click ${MIN_PICK} to ${MAX_PICK} points on the path, in any order.`
      : 'Click a point on the path to see its details.';
    drawMeasure();
    drawTableMarks();
  }

  const numberIcon = n => L.divIcon({
    className: 'pick-icon', iconSize: [24, 24], iconAnchor: [12, 12],
    html: `<span>${Number(n)}</span>`,
  });

  function resultTile(name, value, sub) {
    return el('div', { class: 'mres' }, el('div', { class: 'name' }, name), el('div', { class: 'value' }, value), sub ? el('div', { class: 'sub' }, sub) : null);
  }

  function drawMeasure() {
    measureLayer.clearLayers();
    if (!state.measuring) return;

    const usable = usablePoints();
    // Drop picks that are no longer in this flight (another flight was chosen).
    const pts = pickedPoints();
    state.picked = pts.map(p => p.seq);
    const n = pts.length;
    const maxHere = Math.min(MAX_PICK, usable.length);

    let text;
    if (usable.length < MIN_PICK) {
      text = `This flight has only ${usable.length} usable point${usable.length === 1 ? '' : 's'}. At least ${MIN_PICK} are needed to measure.`;
    } else if (n < MIN_PICK) {
      text = `${n} of ${MIN_PICK}–${maxHere} points picked. Pick ${MIN_PICK - n} more to see the distance and area.`;
    } else {
      text = `${n} points picked (up to ${maxHere}).`;
    }
    $('measureText').textContent = state.note ? `${text} ${state.note}` : text;
    $('measureUndo').disabled = n === 0;
    $('measureClear').disabled = n === 0;

    // The shape joins the points around their middle, so the click order does
    // not matter: the same points always give the same shape and numbers.
    const shape = Geo.orderAround(pts);
    const latlngs = shape.map(p => [p.lat, p.lon]);
    if (n >= MIN_PICK) {
      L.polygon(latlngs, { color: '#f08a12', weight: 3, fillColor: '#f08a12', fillOpacity: .2, interactive: false }).addTo(measureLayer);
    } else if (n === 2) {
      L.polyline(latlngs, { color: '#f08a12', weight: 3, dashArray: '6 6', interactive: false }).addTo(measureLayer);
    }
    shape.forEach((p, i) => {
      const m = L.marker([p.lat, p.lon], { icon: numberIcon(i + 1), title: `Point ${i + 1} (click to remove)`, zIndexOffset: 1000 });
      m.on('click', e => { L.DomEvent.stopPropagation(e); togglePick(p); });
      m.addTo(measureLayer);
    });

    // The three result boxes are always shown while measuring (with "–" until
    // 3 points are picked), so the map does not jump down between clicks.
    if (n < MIN_PICK) {
      const waiting = `Pick at least ${MIN_PICK} points`;
      $('measureResults').replaceChildren(
        resultTile('Area', '–', waiting),
        resultTile('Around the area', '–', waiting),
        resultTile('Flown between these points', '–', waiting));
      return;
    }
    const areaM2 = Geo.polygonAreaM2(shape);
    const acres = areaM2 / Geo.M2_PER_ACRE;
    const around = Geo.pathLengthM(shape, true);
    // What the drone really flew from the earliest to the latest picked point (by time).
    const byTime = pts.slice().sort((a, b) => a.seq - b.seq);
    const first = byTime[0];
    const last = byTime[byTime.length - 1];
    const flown = last.distanceFromStartM - first.distanceFromStartM;
    $('measureResults').replaceChildren(
      resultTile('Area', `${fmtIndian(Math.round(acres * 100) / 100)} acres`,
        `${fmtIndian(Math.round(areaM2 / 100) / 100)} hectares · ${fmtIndian(Math.round(areaM2))} m²`),
      resultTile('Around the area', fmtM(around), `Edge of the shape, ${n} sides`),
      resultTile('Flown between these points', fmtM(flown),
        `${fmtTimeIST(first.recordedAt || first.receivedAt)} → ${fmtTimeIST(last.recordedAt || last.receivedAt)}`));
  }

  // ------------------------------------------------------------ chips and table
  function drawChips() {
    const d = state.data;
    const s = currentSession();
    const fp = flightPoints(s);
    const chip = (name, value) => el('span', { class: 'chip' }, name, ' ', el('b', {}, value));
    $('chips').replaceChildren(
      chip('Flights', (d.sessions || []).length),
      s ? chip('Flight ID', dash(s.flightId)) : null,
      chip('Positions in this flight', fp.length),
      chip('Sends every', `${Math.round(d.intervalMs / 100) / 10} s`),
      s ? chip('Started', fmtIST(s.startedAt)) : null,
      s ? chip('Last seen', fmtIST(s.lastSeenAt)) : null,
      s ? el('span', { class: `label ${s.status === 'live' ? 'live' : 'ended'}` }, s.status === 'live' ? 'Live' : 'Ended') : null);
  }

  function drawTable() {
    const fp = flightPoints(currentSession());
    const rows = fp.slice().reverse().map(p => el('tr', {
      class: 'clickable', 'data-seq': p.seq,
      onclick: () => {
        if (state.measuring) { togglePick(p); return; }
        map.setView([p.lat, p.lon], Math.max(map.getZoom(), 17));
        openPointPopup(p);
      },
    },
    el('td', {}, p.lat.toFixed(6)),
    el('td', {}, p.lon.toFixed(6)),
    el('td', {}, dash(p.altitude)),
    el('td', {}, fmtIST(p.recordedAt || p.receivedAt), p.timeSource === 'server' ? ' (received)' : ''),
    el('td', {}, dash(p.flightId)),
    el('td', {}, dash(p.batteryHealth)),
    el('td', {}, p.flightAcres === null || p.flightAcres === undefined ? '–' : fmtIndian(p.flightAcres))));
    $('rows').replaceChildren(...(rows.length ? rows : [el('tr', {}, el('td', { colspan: 7, class: 'empty' }, 'No positions in this flight.'))]));
    drawTableMarks();
  }
  // Picked points are highlighted in the table too.
  function drawTableMarks() {
    const picked = new Set(state.measuring ? state.picked : []);
    for (const tr of $('rows').children) {
      tr.classList.toggle('picked', picked.has(Number(tr.getAttribute('data-seq'))));
    }
  }

  function drawFlightSelect() {
    const sessions = (state.data.sessions || []).slice().reverse();
    const sel = $('flight');
    const opts = [el('option', { value: '' }, 'Latest flight')];
    for (const s of sessions) {
      const start = fmtShortIST(s.startedAt);
      const last = fmtShortIST(s.lastSeenAt);
      // The day is repeated only when the flight ended on another day.
      const end = s.status === 'live' ? 'now (live)' : last.slice(0, 10) === start.slice(0, 10) ? last.slice(11) : last;
      const name = s.flightId === null ? 'No Flight ID' : `Flight ID ${s.flightId}`;
      opts.push(el('option', { value: s.id }, `${name} · ${start} → ${end}`));
    }
    sel.replaceChildren(...opts);
    sel.value = sessions.some(s => s.id === state.flight) ? state.flight : '';
  }

  function drawAll(fit) {
    drawFlightSelect();
    drawChips();
    drawPath(fit);
    drawTable();
  }

  // ------------------------------------------------------------ loading
  function signature(d) {
    const s = d.session;
    const newest = d.sessions[d.sessions.length - 1];
    return [d.intervalMs, s.id, s.status, s.pointCount, s.lastSeq, d.sessions.length, newest.id, newest.status].join('|');
  }

  async function loadTrackers() {
    const sel = $('tracker');
    let list = [];
    try {
      list = (await getJSON('/api/trackers')).trackers || [];
    } catch (err) { /* the chosen drone is still added below */ }
    if (!state.trackerId && list.length) {
      state.trackerId = list[list.length - 1];
      history.replaceState(null, '', `/drone?tracker=${encodeURIComponent(state.trackerId)}`);
    }
    if (state.trackerId && !list.some(id => id.toLowerCase() === state.trackerId.toLowerCase())) list.push(state.trackerId);
    sel.replaceChildren(...list.map(id => el('option', { value: id }, id)));
    const match = list.find(id => id.toLowerCase() === state.trackerId.toLowerCase());
    if (match) sel.value = match;
  }

  // Puts a flight (just loaded, or the browser's saved copy) on the page.
  function show(d, points) {
    state.data = d;
    state.points = points;
    state.sig = signature(d);
    if (state.flight && state.flight !== d.session.id) state.flight = '';   // that flight is gone: this is the latest
    const key = `${state.trackerId}|${d.session.id}`;
    const fit = key !== state.shownKey;
    state.shownKey = key;
    if (fit) state.picked = [];
    drawAll(fit);
  }

  function save() {
    state.savedAt = Date.now();
    const { sessions, session, intervalMs, offlineAfterMs } = state.data;
    saved.put(state.trackerId, '', { sessions, intervalMs, offlineAfterMs });
    saved.put(state.trackerId, session.id, { session, points: state.points });
  }

  // The first load asks for all points of the chosen flight, later ones only for newer points.
  async function load(ticket) {
    const url = `/api/flights/${encodeURIComponent(state.trackerId)}?flight=${encodeURIComponent(state.flight)}`;
    const known = state.points;
    let d = null;
    let points = null;
    if (state.data) {
      // Ask again for the newest point we have too: its bad-fix flag can change once the next one arrives.
      const since = known.length >= 2 ? known[known.length - 2].seq : 0;
      d = await getJSON(`${url}&since=${since}`);
      if (ticket !== state.ticket) return;
      const sameFlight = d.session.id === state.data.session.id;
      points = (sameFlight ? known.filter(p => p.seq <= since) : []).concat(d.points);
      // Points deleted on the server, or flights split differently: our copy is no use, load it all.
      if (points.length !== d.session.pointCount || d.offlineAfterMs !== state.data.offlineAfterMs) points = null;
    }
    if (!points) {
      d = await getJSON(url);
      if (ticket !== state.ticket) return;              // another drone or flight was chosen meanwhile
      points = d.points;
    }
    $('message').textContent = '';
    if (state.data && signature(d) === state.sig) return;
    const newFlight = !state.data || state.data.session.id !== d.session.id;
    show(d, points);
    if (newFlight || d.session.status !== 'live' || Date.now() - state.savedAt > SAVE_EVERY_MS) save();
  }

  // Loads the chosen flight unless that is already under way.
  async function refresh() {
    const ticket = state.ticket;
    if (!state.trackerId || state.loading === ticket) return;
    state.loading = ticket;
    try {
      await load(ticket);
    } catch (err) {
      if (ticket !== state.ticket) return;
      if (err.status === 404 && state.data) {           // this drone's data was deleted on the server
        await saved.remove(state.trackerId);
        location.reload();
        return;
      }
      showLoadError(err);
    } finally {
      if (state.loading === ticket) state.loading = 0;
    }
  }

  async function poll() {
    await refresh();
    setTimeout(poll, POLL_MS);
  }

  // Shows the chosen flight: the saved copy at once if there is one, then whatever is new.
  async function openFlight() {
    const ticket = ++state.ticket;
    const id = state.trackerId;
    $('exportCsv').href = `/api/export/${encodeURIComponent(id)}/csv`;
    state.data = null; state.points = []; state.savedAt = 0; state.picked = []; state.note = '';
    clearPage();
    $('message').textContent = 'Loading flight…';
    state.loading = ticket;                             // the 5-second refresh waits for the saved copy
    const list = await saved.get(id, '');
    const copy = list && await saved.get(id, state.flight || list.sessions[list.sessions.length - 1].id);
    if (ticket !== state.ticket) return;
    state.loading = 0;
    if (copy) {
      // It may have been live when it was saved.
      for (const f of [copy.session, ...list.sessions]) {
        if (f.status === 'live' && Date.parse(f.offlineAt) < Date.now()) { f.status = 'ended'; f.endedAt = f.lastSeenAt; }
      }
      show({ ...list, session: copy.session }, copy.points);
      $('message').textContent = 'Checking for new positions…';
    }
    await refresh();
  }

  // ------------------------------------------------------------ controls
  $('tracker').addEventListener('change', e => {
    state.trackerId = e.target.value;
    state.flight = ''; state.shownKey = '';
    $('flight').replaceChildren(el('option', { value: '' }, 'Latest flight'));
    history.replaceState(null, '', `/drone?tracker=${encodeURIComponent(state.trackerId)}`);
    openFlight();
  });
  $('flight').addEventListener('change', e => {
    state.flight = e.target.value;
    state.shownKey = '';
    openFlight();
  });
  $('showArea').addEventListener('change', drawAreaBox);
  $('measureBtn').addEventListener('click', () => setMeasuring(!state.measuring));
  $('measureDone').addEventListener('click', () => setMeasuring(false));
  $('measureClear').addEventListener('click', () => { state.picked = []; state.note = ''; drawMeasure(); drawTableMarks(); });
  $('measureUndo').addEventListener('click', () => { state.picked.pop(); state.note = ''; drawMeasure(); drawTableMarks(); });

  // Nothing of the previous flight stays on the page while the next one loads.
  function clearPage() {
    map.closePopup();
    pathLayer.clearLayers(); boxLayer.clearLayers(); measureLayer.clearLayers();
    $('chips').replaceChildren();
    $('rows').replaceChildren();
    drawMeasure();
  }

  function showLoadError(err) {
    $('message').textContent = err.status === 404
      ? `No data for drone "${state.trackerId}" yet.`
      : `Could not load data (${err.message}). Retrying…`;
  }

  (async function init() {
    // The drone is usually known from the address: its data need not wait for the drone list.
    const names = loadTrackers();
    if (!state.trackerId) await names;
    if (!state.trackerId) {
      $('message').textContent = 'No drone has sent data yet. Positions appear here as soon as a drone uploads.';
      $('exportCsv').style.display = 'none';
      setTimeout(() => location.reload(), 15000);
      return;
    }
    await openFlight();
    setTimeout(poll, POLL_MS);
  })();
})();
