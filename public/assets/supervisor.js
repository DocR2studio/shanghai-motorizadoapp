/* Panel de supervisor: toda la flota en vivo */
(() => {
  const $ = (s) => document.querySelector(s);
  const KEY = 'motorizadoapp:supervisor:pin';
  let pin = '', map = null, stream = null, fleet = { riders: [], orders: [] }, selected = null, fitted = false, clockSkew = 0;
  const markers = new Map(), trails = new Map();

  function showLogin(msg) {
    $('#login').hidden = false; $('#app').hidden = true;
    const e = $('#loginErr');
    if (msg) { e.innerHTML = msg; e.classList.add('show'); } else e.classList.remove('show');
  }
  function showApp() { $('#login').hidden = true; $('#app').hidden = false; initMap(); connect(); }

  $('#loginForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const p = $('#supPin').value.trim();
    try { await MA.api('/api/supervisor/fleet?pin=' + encodeURIComponent(p)); pin = p; try { sessionStorage.setItem(KEY, p); } catch (_) {} showApp(); }
    catch (err) { showLogin(err.status === 401 ? '<b>PIN incorrecto.</b> Usa el PIN de supervisor.' : 'No se pudo conectar con el servidor.'); }
  });
  $('#btnLogout').addEventListener('click', () => { try { sessionStorage.removeItem(KEY); } catch (_) {} if (stream) stream.close(); pin = ''; location.reload(); });

  function initMap() {
    if (map) { setTimeout(() => map.invalidateSize(), 100); return; }
    map = MA.makeMap('map', { zoomControl: true });
    MA.storeMarker(map);
  }
  function setConn(s) {
    $('#conn').className = 'pill ' + (s === 'live' ? 'on' : s === 'retry' ? 'warn' : '');
    $('#connText').textContent = s === 'live' ? 'En vivo' : s === 'retry' ? 'Reconectando' : 'Conectando';
  }
  function connect() {
    if (stream) stream.close();
    stream = MA.liveStream('/api/supervisor/stream?pin=' + encodeURIComponent(pin), ['fleet'], apply,
      (s) => { setConn(s); },
      () => MA.api('/api/supervisor/fleet?pin=' + encodeURIComponent(pin)).catch((err) => { if (err.status === 401) { try { sessionStorage.removeItem(KEY); } catch (_) {} location.reload(); } throw err; }), 2500);
  }
  function apply(d) {
    if (!d || !d.ok) return;
    fleet = { riders: d.riders || [], orders: d.orders || [] };
    if (d.serverTime) clockSkew = d.serverTime - Date.now();
    renderMap(); renderRiders(); renderOrders();
  }

  function renderMap() {
    const seen = new Set(); const pts = [];
    for (const r of fleet.riders) {
      if (!r.last) continue;
      seen.add(r.id);
      const info = MA.st(r.status); const ll = [r.last.lat, r.last.lng];
      const label = (r.name || 'Motorizado') + ' · ' + r.id;
      const icon = MA.motoIcon(info.color, label, r.last.heading, r.status !== 'entregado');
      let m = markers.get(r.id);
      if (!m) { m = L.marker(ll, { icon, zIndexOffset: 500 }).addTo(map); m.on('click', () => select(r.id)); markers.set(r.id, m); }
      else { MA.glide(m, ll, 1200); m.setIcon(icon); }
      let t = trails.get(r.id);
      const latlngs = (r.trail || []).map((p) => [p.lat, p.lng]);
      if (!t) { t = L.polyline(latlngs, { color: info.color, weight: 3, opacity: .7 }).addTo(map); trails.set(r.id, t); }
      else { t.setLatLngs(latlngs); t.setStyle({ color: info.color }); }
      pts.push(ll);
    }
    for (const [id, m] of markers) if (!seen.has(id)) { map.removeLayer(m); markers.delete(id); const t = trails.get(id); if (t) { map.removeLayer(t); trails.delete(id); } }
    if (!fitted && pts.length) { fitted = true; map.fitBounds(L.latLngBounds([MA.STORE, ...pts]).pad(0.25), { maxZoom: 17 }); }
  }

  function orderOf(id) { return fleet.orders.find((o) => o.id.toLowerCase() === String(id).toLowerCase()); }
  function detailOf(r) {
    const o = orderOf(r.id);
    const parts = [];
    if (r.orderDetail) parts.push(r.orderDetail);
    if (o) {
      const items = (o.items || []).map((i) => (i.qty > 1 ? i.qty + ' ' : '') + i.name).join(', ');
      if (items && !r.orderDetail) parts.push(items);
      if (o.address && !(r.orderDetail || '').includes(o.address)) parts.push(o.address);
    }
    if (r.destination) parts.push(r.destination);
    return parts.join(' · ');
  }
  function isTestId(id) { const o = orderOf(id); return /^PRUEBA/i.test(id) || !!(o && o.isTest); }

  function renderRiders() {
    const list = fleet.riders;
    $('#ridersCount').textContent = String(list.length);
    if (!list.length) { $('#ridersList').innerHTML = '<div class="empty">Todavía no hay motorizados activos. Cuando un motorizado active su GPS o tome un pedido, aparecerá aquí.</div>'; return; }
    $('#ridersList').innerHTML = list.map((r) => {
      const info = MA.st(r.status); const det = detailOf(r);
      const v = r.last ? MA.kmh(r.last.speed) : null;
      const stale = Date.now() + clockSkew - r.updatedAt > 60000;
      return '<div class="rider' + (selected === r.id ? ' sel' : '') + (stale ? ' stale' : '') + '" data-rid="' + MA.esc(r.id) + '" style="--c:' + info.color + '">' +
        '<div class="av">' + MA.MOTO_SVG + '</div>' +
        '<div><div class="nm">' + MA.esc(r.name || 'Motorizado') + '<span class="code">' + MA.esc(r.id) + '</span>' + (isTestId(r.id) ? '<span class="tag-test">Prueba</span>' : '') + '</div>' +
        '<div class="det' + (det ? '' : ' empty') + '">' + MA.esc(det || 'Sin detalle del pedido') + '</div>' +
        '<div class="meta"><span>' + (v === null ? '— km/h' : Math.round(v) + ' km/h') + '</span><span>' + (r.last && r.last.accuracy !== null ? '±' + r.last.accuracy + ' m' : 'sin GPS') + '</span><span>' + (r.last ? MA.ago(r.last.t, Date.now() + clockSkew) : 'sin señal') + (r.last && r.last.sim ? ' · simulación' : '') + '</span></div></div>' +
        '<div class="st">' + info.label + '</div>' +
        '<div class="acts"><a href="/mapa?id=' + encodeURIComponent(r.id) + '" target="_blank" rel="noopener">Abrir seguimiento</a><button type="button" data-copy="' + MA.esc(r.id) + '">Copiar enlace</button></div>' +
        '</div>';
    }).join('');
  }
  function renderOrders() {
    const list = fleet.orders.filter((o) => o.status !== 'cancelado');
    $('#ordersCount').textContent = String(list.length);
    if (!list.length) { $('#ordersList').innerHTML = '<div class="empty">No hay pedidos. Crea uno de prueba arriba o espera un pedido de Shanghai Express.</div>'; return; }
    $('#ordersList').innerHTML = list.map((o) => {
      const info = MA.st(o.status);
      const items = (o.items || []).map((i) => (i.qty > 1 ? i.qty + ' ' : '') + i.name).join(', ');
      const hasRider = fleet.riders.some((r) => r.id.toLowerCase() === o.id.toLowerCase());
      return '<div class="rider' + (selected === o.id ? ' sel' : '') + '" data-oid="' + MA.esc(o.id) + '" style="--c:' + info.color + '">' +
        '<div class="av" style="border-radius:12px"><svg viewBox="0 0 24 24" style="width:20px;height:20px;fill:none;stroke:' + info.color + ';stroke-width:1.8"><path d="M6 3h12v18l-3-2-3 2-3-2-3 2Z"/><path d="M9 8h6M9 12h6"/></svg></div>' +
        '<div><div class="nm"><span class="code">' + MA.esc(o.id) + '</span>' + (o.isTest ? '<span class="tag-test">Prueba</span>' : '') + (o.customerName ? '<span style="font-weight:600">' + MA.esc(o.customerName) + '</span>' : '') + '</div>' +
        '<div class="det' + (items ? '' : ' empty') + '">' + MA.esc(items || 'Sin detalle') + '</div>' +
        '<div class="meta">' + (o.address ? '<span>' + MA.esc(o.address) + '</span>' : '') + (o.total !== null && o.total !== undefined ? '<span>S/ ' + Number(o.total).toFixed(2) + '</span>' : '') + '<span>' + (o.riderName ? 'Lleva: ' + MA.esc(o.riderName) : 'Sin motorizado') + '</span><span>' + MA.ago(o.createdAt, Date.now() + clockSkew) + '</span></div></div>' +
        '<div class="st">' + info.label + '</div>' +
        '<div class="acts">' + (hasRider ? '<a href="/mapa?id=' + encodeURIComponent(o.id) + '" target="_blank" rel="noopener">Abrir seguimiento</a>' : '') + '<button type="button" data-copy="' + MA.esc(o.id) + '">Copiar enlace</button></div>' +
        '</div>';
    }).join('');
  }
  function select(id) {
    selected = selected === id ? null : id;
    renderRiders(); renderOrders();
    const r = fleet.riders.find((x) => x.id === id);
    if (selected && r && r.last) map.setView([r.last.lat, r.last.lng], Math.max(map.getZoom(), 16), { animate: true });
  }
  document.addEventListener('click', async (e) => {
    const c = e.target.closest('[data-copy]');
    if (c) { e.stopPropagation(); const ok = await MA.copyText(location.origin + '/mapa?id=' + encodeURIComponent(c.dataset.copy)); MA.toast(ok ? 'Enlace copiado' : 'No se pudo copiar'); return; }
    if (e.target.closest('a')) return;
    const row = e.target.closest('.rider[data-rid], .rider[data-oid]');
    if (row) select(row.dataset.rid || row.dataset.oid);
  });

  $('#testForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const items = $('#tItems').value.split(',').map((s) => s.trim()).filter(Boolean).map((s) => { const m = s.match(/^(\d+)\s+(.+)$/); return m ? { name: m[2], qty: Number(m[1]) } : { name: s, qty: 1 }; });
    try {
      const r = await MA.postJson('/api/orders', { items, customerName: $('#tCustomer').value.trim(), address: $('#tAddress').value.trim(), isTest: true, pin, source: 'supervisor' });
      MA.toast('Pedido de prueba ' + r.id + ' creado');
    } catch (err) { MA.toast(err.status === 401 ? 'PIN incorrecto' : 'No se pudo crear el pedido'); }
  });
  $('#btnClean').addEventListener('click', async () => {
    if (!confirm('Se borrarán solo los pedidos marcados como PRUEBA. ¿Continuar?')) return;
    try { const r = await MA.api('/api/orders/tests?pin=' + encodeURIComponent(pin), { method: 'DELETE' }); MA.toast(r.removed.length ? 'Pruebas eliminadas: ' + r.removed.join(', ') : 'No había pedidos de prueba'); }
    catch (err) { MA.toast(err.status === 401 ? 'PIN incorrecto' : 'No se pudo limpiar'); }
  });

  setInterval(() => { if (!$('#app').hidden) renderRiders(); }, 5000);

  (async () => {
    let saved = ''; try { saved = sessionStorage.getItem(KEY) || ''; } catch (_) {}
    if (saved) { try { await MA.api('/api/supervisor/fleet?pin=' + encodeURIComponent(saved)); pin = saved; showApp(); return; } catch (_) {} }
    showLogin();
  })();
})();
