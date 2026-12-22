/* Utilidades compartidas de motorizadoapp */
(function () {
  const STORE = [-13.6349, -72.8803];
  const STATUS = {
    disponible: { label: 'Disponible', color: '#9a9186' },
    pendiente: { label: 'Pendiente', color: '#c9a24a' },
    tomado: { label: 'Tomado', color: '#7fa7d9' },
    recogiendo: { label: 'Recogiendo', color: '#e0a93b' },
    en_camino: { label: 'En camino', color: '#d8383f' },
    llegando: { label: 'Llegando', color: '#f3d98a' },
    entregado: { label: 'Entregado', color: '#3fae7a' },
    cancelado: { label: 'Cancelado', color: '#6b635b' },
  };
  const MOTO_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.5 18.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm13 0a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M5.5 15.5h4l2.2-4.2H8.4M9.5 15.5l3.3-5.8h2.6l1.6 3.1 1.5 2.7M14.2 7.2h2.6M11.7 11.3h4.2l1.6-1.9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const STORE_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 10.5 5.5 5h13L20 10.5M4 10.5c0 1.4 1.1 2.5 2.5 2.5S9 11.9 9 10.5c0 1.4 1.1 2.5 2.5 2.5s2.5-1.1 2.5-2.5c0 1.4 1.1 2.5 2.5 2.5s2.5-1.1 2.5-2.5M5.5 13v6h13v-6M10 19v-3.5h4V19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const st = (s) => STATUS[s] || STATUS.disponible;
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const kmh = (mps) => (mps === null || mps === undefined || !isFinite(mps) ? null : Math.max(0, mps * 3.6));
  function ago(ts, now) {
    if (!ts) return 'sin señal';
    const s = Math.max(0, Math.round(((now || Date.now()) - ts) / 1000));
    if (s < 3) return 'ahora mismo';
    if (s < 60) return 'hace ' + s + ' s';
    const m = Math.floor(s / 60);
    if (m < 60) return 'hace ' + m + ' min';
    return 'hace ' + Math.floor(m / 60) + ' h';
  }
  function toast(msg) {
    let t = document.getElementById('toast');
    if (!t) { t = document.createElement('div'); t.id = 'toast'; t.className = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
    t.textContent = msg; t.classList.add('show');
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 2600);
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (_) {}
    try { const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.appendChild(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove(); return ok; } catch (_) { return false; }
  }
  function makeMap(el, opts) {
    const map = L.map(el, Object.assign({ zoomControl: true, attributionControl: true }, opts || {})).setView(STORE, 16);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, className: 'tiles-dark', attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(map);
    return map;
  }
  function storeMarker(map) {
    const icon = L.divIcon({ className: 'place-marker', html: '<div class="place" style="color:#f3d98a">' + STORE_SVG + '</div>', iconSize: [38, 38], iconAnchor: [19, 36] });
    return L.marker(STORE, { icon, zIndexOffset: -100 }).addTo(map).bindTooltip('Chifa Shanghai · Av. Núñez 203', { direction: 'top', offset: [0, -34] });
  }
  function motoIcon(color, label, heading, pulse) {
    const arrow = heading !== null && heading !== undefined ? '<span class="arrow" style="transform:rotate(' + heading + 'deg)"></span>' : '';
    const lab = label ? '<span class="mlabel">' + esc(label) + '</span>' : '';
    return L.divIcon({ className: 'moto-marker', html: '<div class="moto' + (pulse ? ' pulse' : '') + '" style="--c:' + color + ';color:' + color + '">' + arrow + MOTO_SVG + lab + '</div>', iconSize: [46, 46], iconAnchor: [23, 23] });
  }
  // Movimiento suave: interpola la posición del marcador entre la anterior y la nueva.
  function glide(marker, to, ms) {
    if (!marker) return;
    const from = marker.getLatLng();
    if (!from || (Math.abs(from.lat - to[0]) < 1e-7 && Math.abs(from.lng - to[1]) < 1e-7)) { marker.setLatLng(to); return; }
    if (marker._glide) cancelAnimationFrame(marker._glide);
    const start = performance.now(); const dur = ms || 1100;
    const step = (now) => {
      const k = Math.min(1, (now - start) / dur); const e = 1 - Math.pow(1 - k, 3);
      marker.setLatLng([from.lat + (to[0] - from.lat) * e, from.lng + (to[1] - from.lng) * e]);
      if (k < 1) marker._glide = requestAnimationFrame(step);
    };
    marker._glide = requestAnimationFrame(step);
  }
  function api(path, opts) {
    return fetch(path, Object.assign({ cache: 'no-store' }, opts || {})).then(async (r) => {
      let data = null; try { data = await r.json(); } catch (_) {}
      if (!r.ok) { const err = new Error((data && data.error) || ('HTTP ' + r.status)); err.status = r.status; err.data = data; throw err; }
      return data;
    });
  }
  function postJson(path, body) { return api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
  // SSE con reconexión y polling de respaldo.
  function liveStream(url, events, onData, onState, pollFn, pollMs) {
    let es = null, poll = null, closed = false, retry = null, watchdog = null, lastMsg = Date.now();
    const startPoll = () => { if (poll || !pollFn) return; poll = setInterval(() => pollFn().then(onData).catch(() => {}), pollMs || 2000); if (pollFn) pollFn().then(onData).catch(() => {}); };
    const stopPoll = () => { if (poll) { clearInterval(poll); poll = null; } };
    const connect = () => {
      if (closed) return;
      try { es = new EventSource(url); } catch (_) { startPoll(); return; }
      es.onopen = () => { stopPoll(); onState && onState('live'); };
      events.forEach((ev) => es.addEventListener(ev, (e) => { lastMsg = Date.now(); stopPoll(); onState && onState('live'); try { onData(JSON.parse(e.data)); } catch (_) {} }));
      es.onerror = () => {
        onState && onState('retry');
        if (es && es.readyState === EventSource.CLOSED) { es.close(); es = null; startPoll(); clearTimeout(retry); retry = setTimeout(connect, 4000); }
        else startPoll();
      };
    };
    startPoll(); // arranca con polling; se detiene apenas el stream SSE entrega su primer evento
    connect();
    // Si el stream queda abierto pero no entrega datos (túnel o proxy que retiene), se usa polling.
    watchdog = setInterval(() => { if (!closed && Date.now() - lastMsg > 8000) startPoll(); }, 3000);
    return { close() { clearInterval(watchdog); closed = true; stopPoll(); clearTimeout(retry); if (es) es.close(); } };
  }
  window.MA = { STORE, STATUS, st, esc, kmh, ago, toast, copyText, makeMap, storeMarker, motoIcon, glide, api, postJson, liveStream, MOTO_SVG, STORE_SVG };
})();
