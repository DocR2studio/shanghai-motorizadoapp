/* Mapa de seguimiento en vivo (cliente / local) */
(() => {
  const $ = (s) => document.querySelector(s);
  const q = new URLSearchParams(location.search);
  let id = q.get('id');
  if (!id) { const m = location.pathname.match(/\/mapa\/([^/]+)/); if (m) id = decodeURIComponent(m[1]); }
  id = (id || 'SH-01').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'SH-01';
  $('#orderId').textContent = id;
  if (/^PRUEBA/i.test(id)) $('#testTag').innerHTML = ' <span class="tag-test">Prueba</span>';
  const ORDER = ['recogiendo', 'en_camino', 'llegando', 'entregado'];
  let map, moto = null, line = null, acc = null, data = null, follow = true, clockSkew = 0;

  function boot() {
    map = MA.makeMap('map', { zoomControl: false });
    MA.storeMarker(map);
    line = L.polyline([], { color: '#d9a93a', weight: 4, opacity: .85 }).addTo(map);
    map.on('dragstart', () => { follow = false; });
    L.control.zoom({ position: 'bottomright' }).addTo(map);
    const recenter = L.control({ position: 'topright' });
    recenter.onAdd = () => { const b = L.DomUtil.create('button', 'btn'); b.type = 'button'; b.title = 'Centrar en el motorizado'; b.style.cssText = 'padding:8px;background:#1e1b19;border:1px solid #332e29'; b.innerHTML = '<svg class="ic" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/><circle cx="12" cy="12" r="7"/></svg>'; L.DomEvent.on(b, 'click', (e) => { L.DomEvent.stop(e); follow = true; if (data && data.last) map.panTo([data.last.lat, data.last.lng]); else map.setView(MA.STORE, 16); }); return b; };
    recenter.addTo(map);
    $('#avatar').innerHTML = MA.MOTO_SVG;
    connect();
    setInterval(renderAge, 1000);
    setTimeout(() => map.invalidateSize(), 300);
  }
  function setConn(state) {
    const c = $('#conn');
    c.className = 'pill ' + (state === 'live' ? 'on' : state === 'retry' ? 'warn' : '');
    $('#connText').textContent = state === 'live' ? 'En vivo' : state === 'retry' ? 'Reconectando' : 'Conectando';
  }
  function connect() {
    MA.liveStream('/api/rider/stream?id=' + encodeURIComponent(id), ['snapshot', 'update', 'deleted'], (d) => {
      if (d && d.deleted) { data = { found: false, id }; render(); return; }
      apply(d);
    }, setConn, () => MA.api('/api/rider/live?id=' + encodeURIComponent(id)), 2000);
  }
  function apply(d) { if (!d) return; data = d; if (d.serverTime) clockSkew = d.serverTime - Date.now(); render(); }
  function renderAge() {
    if (data && data.last) $('#mAgo').textContent = MA.ago(data.last.t, Date.now() + clockSkew);
  }
  function render() {
    const d = data || {};
    const found = !!d.found;
    const status = d.status || 'disponible';
    const info = MA.st(status);
    $('#riderName').textContent = found ? (d.name || 'Motorizado') : 'Motorizado';
    const badge = $('#statusBadge');
    if (!found) { badge.textContent = 'Sin señal'; badge.style.setProperty('--c', '#9a9186'); $('#avatar').style.setProperty('--c', '#9a9186'); }
    else { badge.textContent = info.label; badge.style.setProperty('--c', info.color); $('#avatar').style.setProperty('--c', info.color); }
    const idx = ORDER.indexOf(status);
    [...$('#steps').children].forEach((s, i) => s.classList.toggle('on', idx >= 0 && i <= idx));
    const det = [d.orderDetail, d.destination].filter(Boolean).join(' · ');
    $('#detailRow').hidden = !det; $('#detailText').textContent = det;
    const waiting = $('#waiting');
    if (!found || !d.last) {
      waiting.classList.remove('hide');
      waiting.textContent = found ? 'El motorizado aún no activó su GPS…' : 'Esperando la señal GPS del motorizado…';
      $('#mSpeed').textContent = '—'; $('#mAcc').textContent = '—'; $('#mAgo').textContent = '—';
      if (moto) { map.removeLayer(moto); moto = null; }
      line.setLatLngs([]); if (acc) { map.removeLayer(acc); acc = null; }
      return;
    }
    waiting.classList.add('hide');
    const p = d.last, ll = [p.lat, p.lng];
    const icon = MA.motoIcon(info.color, null, p.heading, status !== 'entregado');
    if (!moto) moto = L.marker(ll, { icon, zIndexOffset: 500 }).addTo(map);
    else { MA.glide(moto, ll, 1200); moto.setIcon(icon); }
    if (p.accuracy) {
      if (!acc) acc = L.circle(ll, { radius: p.accuracy, color: info.color, weight: 1, opacity: .5, fillOpacity: .08 }).addTo(map);
      else { acc.setLatLng(ll); acc.setRadius(p.accuracy); }
    }
    line.setLatLngs((d.trail || []).map((t) => [t.lat, t.lng]));
    const v = MA.kmh(p.speed);
    $('#mSpeed').textContent = v === null ? '0 km/h' : Math.round(v) + ' km/h';
    $('#mAcc').textContent = p.accuracy !== null && p.accuracy !== undefined ? '±' + p.accuracy + ' m' : '—';
    renderAge();
    if (follow) map.panTo(ll, { animate: true, duration: .9 });
  }
  if (window.L && window.MA) boot(); else window.addEventListener('load', boot);
})();
