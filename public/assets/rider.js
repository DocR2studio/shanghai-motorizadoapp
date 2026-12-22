/* Panel del motorizado */
(() => {
  const $ = (s) => document.querySelector(s);
  const KEY = 'motorizadoapp:rider:v1';
  const el = {
    name: $('#riderName'), code: $('#code'), pin: $('#pin'), detail: $('#detail'),
    gps: $('#btnGps'), alert: $('#gpsAlert'), mGps: $('#mGps'), mAcc: $('#mAcc'), mPos: $('#mPos'), mSpeed: $('#mSpeed'), mSent: $('#mSent'),
    grid: $('#statusGrid'), copy: $('#btnCopy'), link: $('#mapLink'), sim: $('#btnSim'), simNote: $('#simNote'),
    orders: $('#ordersList'), ordersCount: $('#ordersCount'), srv: $('#srvPill'), srvText: $('#srvText'),
  };
  const RIDER_STATES = ['recogiendo', 'en_camino', 'llegando', 'entregado'];
  let status = 'disponible';
  let watchId = null, wakeLock = null, active = false, sim = false, simTimer = null, simIdx = 0;
  let lastSentAt = 0, lastFix = null, pendingSend = null, map, moto = null, trailLine = null, follow = true;
  const trail = [];

  // ---------- persistencia local ----------
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || '{}');
    if (s.name) el.name.value = s.name; if (s.code) el.code.value = s.code; if (s.pin) el.pin.value = s.pin; if (s.detail) el.detail.value = s.detail;
  } catch (_) {}
  const q = new URLSearchParams(location.search);
  if (q.get('id')) el.code.value = q.get('id');
  function saveLocal() { try { localStorage.setItem(KEY, JSON.stringify({ name: el.name.value, code: el.code.value, pin: el.pin.value, detail: el.detail.value })); } catch (_) {} }
  const code = () => (el.code.value.trim() || 'SH-01').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'SH-01';

  // ---------- mapa ----------
  function initMap() {
    map = MA.makeMap('map', { zoomControl: false });
    MA.storeMarker(map);
    trailLine = L.polyline([], { color: '#d9a93a', weight: 4, opacity: .85 }).addTo(map);
    map.on('dragstart', () => { follow = false; });
  }
  function showPosition(p) {
    const ll = [p.lat, p.lng];
    if (!moto) moto = L.marker(ll, { icon: MA.motoIcon(MA.st(status).color, null, p.heading, true), zIndexOffset: 500 }).addTo(map);
    else { MA.glide(moto, ll, 1000); moto.setIcon(MA.motoIcon(MA.st(status).color, null, p.heading, true)); }
    const prev = trail[trail.length - 1];
    if (!prev || Math.abs(prev[0] - p.lat) > 0.00002 || Math.abs(prev[1] - p.lng) > 0.00002) { trail.push(ll); if (trail.length > 80) trail.shift(); trailLine.setLatLngs(trail); }
    if (follow) map.panTo(ll, { animate: true, duration: .8 });
  }

  // ---------- estado ----------
  function renderStates() {
    el.grid.innerHTML = RIDER_STATES.map((s) => { const i = MA.st(s); return '<button type="button" data-st="' + s + '" class="' + (status === s ? 'sel' : '') + '" style="--c:' + i.color + '"><i></i>' + i.label + '</button>'; }).join('');
  }
  el.grid.addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-st]'); if (!b) return;
    status = b.dataset.st; renderStates();
    if (moto && lastFix) moto.setIcon(MA.motoIcon(MA.st(status).color, null, lastFix.heading, true));
    try {
      await MA.postJson('/api/rider/status', { id: code(), status, pin: el.pin.value.trim(), name: el.name.value.trim(), orderDetail: el.detail.value.trim() });
      MA.toast('Estado: ' + MA.st(status).label);
    } catch (err) { MA.toast(err.status === 401 ? 'PIN incorrecto' : 'No se pudo actualizar el estado'); }
  });

  // ---------- enlace ----------
  function mapUrl() { return location.origin + '/mapa?id=' + encodeURIComponent(code()); }
  function refreshLink() { el.link.textContent = mapUrl(); el.link.href = mapUrl(); }
  el.copy.addEventListener('click', async () => {
    const ok = await MA.copyText(mapUrl());
    MA.toast(ok ? 'Enlace copiado' : 'Copia el enlace que aparece abajo');
  });
  el.code.addEventListener('input', () => { refreshLink(); saveLocal(); });
  [el.name, el.pin, el.detail].forEach((i) => i.addEventListener('input', saveLocal));
  $('#btnRandom').addEventListener('click', () => {
    const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = '';
    const r = new Uint32Array(6); crypto.getRandomValues(r); for (let i = 0; i < 6; i++) s += abc[r[i] % abc.length];
    el.code.value = 'SH-' + s; refreshLink(); saveLocal(); MA.toast('Código privado generado');
  });

  // ---------- envío ----------
  function setSrv(state) {
    el.srv.className = 'pill ' + (state === 'ok' ? 'on' : state === 'err' ? 'err' : '');
    el.srvText.textContent = state === 'ok' ? 'En línea' : state === 'err' ? 'Sin conexión' : 'Servidor';
  }
  async function sendLocation(p, isSim) {
    lastFix = p;
    el.mPos.textContent = p.lat.toFixed(5) + ', ' + p.lng.toFixed(5);
    el.mAcc.textContent = p.accuracy !== null && p.accuracy !== undefined ? '±' + Math.round(p.accuracy) + ' m' : '—';
    const v = MA.kmh(p.speed);
    el.mSpeed.textContent = v === null ? '0 km/h' : Math.round(v) + ' km/h';
    showPosition(p);
    const now = Date.now();
    if (now - lastSentAt < 900) { clearTimeout(pendingSend); pendingSend = setTimeout(() => sendLocation(lastFix, isSim), 950); return; }
    lastSentAt = now;
    try {
      await MA.postJson('/api/rider/location', { id: code(), name: el.name.value.trim() || 'Motorizado 1', lat: p.lat, lng: p.lng, accuracy: p.accuracy, speed: p.speed, heading: p.heading, status, pin: el.pin.value.trim(), orderDetail: el.detail.value.trim(), sim: !!isSim });
      el.mSent.textContent = new Date().toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) + (isSim ? ' (simulación)' : '');
      setSrv('ok');
    } catch (err) {
      setSrv('err');
      if (err.status === 401) { showAlert('<b>PIN incorrecto.</b> Revisa el PIN del motorizado y vuelve a activar el GPS.'); stopAll(); }
      else el.mSent.textContent = 'No se pudo enviar, reintentando…';
    }
  }
  function showAlert(html) { el.alert.innerHTML = html; el.alert.classList.add('show'); }
  function hideAlert() { el.alert.classList.remove('show'); }

  // ---------- wake lock ----------
  async function requestWake() { try { if ('wakeLock' in navigator) { wakeLock = await navigator.wakeLock.request('screen'); } } catch (_) {} }
  function releaseWake() { try { wakeLock && wakeLock.release(); } catch (_) {} wakeLock = null; }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && active && !sim && !wakeLock) requestWake(); });

  // ---------- GPS ----------
  function gpsErrorText(err) {
    if (err && err.code === 1) return '<b>Permiso de ubicación bloqueado.</b> Para activarlo en Brave/Chrome: toca el icono del candado (o los tres puntos &gt; Configuración del sitio) junto a la dirección, entra en <b>Permisos &gt; Ubicación</b> y elige <b>Permitir</b>. Luego recarga la página. Revisa también que la ubicación del teléfono esté encendida.';
    if (err && err.code === 3) return '<b>El GPS tardó demasiado.</b> Sal a un lugar abierto o activa la ubicación de alta precisión e inténtalo de nuevo.';
    return '<b>No se pudo obtener la ubicación.</b> Revisa que la ubicación del teléfono esté encendida y que el navegador tenga permiso.';
  }
  function startGps() {
    hideAlert();
    if (!window.isSecureContext) { showAlert('<b>Se necesita HTTPS.</b> Abre esta página con el enlace https para que el navegador permita el GPS.'); return; }
    if (!('geolocation' in navigator)) { showAlert('<b>Este navegador no tiene GPS disponible.</b>'); return; }
    stopSim();
    active = true; setBtn(true); el.mGps.textContent = 'Buscando señal…';
    requestWake();
    watchId = navigator.geolocation.watchPosition((pos) => {
      const c = pos.coords;
      el.mGps.textContent = 'GPS activo';
      sendLocation({ lat: c.latitude, lng: c.longitude, accuracy: c.accuracy, speed: c.speed, heading: c.heading !== null && isFinite(c.heading) ? c.heading : null }, false);
    }, (err) => {
      el.mGps.textContent = err.code === 1 ? 'Permiso denegado' : 'Sin señal';
      showAlert(gpsErrorText(err));
      if (err.code === 1) stopAll();
    }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 });
  }
  function stopAll() {
    if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
    active = false; releaseWake(); setBtn(false);
    if (!sim) el.mGps.textContent = 'Apagado';
  }
  function setBtn(on) {
    el.gps.classList.toggle('stop', on);
    el.gps.querySelector('span').textContent = on ? 'Detener GPS' : 'Activar GPS en vivo';
  }
  el.gps.addEventListener('click', () => { if (active) { stopAll(); MA.toast('GPS detenido'); } else startGps(); });

  // ---------- simulación (prueba) ----------
  const SIM_ROUTE = [[-13.6349,-72.8803],[-13.6346,-72.8809],[-13.6342,-72.8815],[-13.6339,-72.8814],[-13.6344,-72.8817],[-13.6350,-72.8820],[-13.6355,-72.8811],[-13.6360,-72.8801],[-13.6364,-72.8792],[-13.6358,-72.8788],[-13.6351,-72.8783],[-13.6345,-72.8790],[-13.6342,-72.8797]];
  function startSim() {
    if (active) stopAll();
    sim = true; simIdx = 0; el.simNote.classList.add('show');
    el.sim.querySelector('span') ? null : null;
    el.sim.lastChild; el.mGps.textContent = 'Simulación (prueba)';
    el.sim.innerHTML = '<svg class="ic" viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>Detener simulación <span class="tag-test">Prueba</span>';
    const tick = () => {
      const a = SIM_ROUTE[simIdx % SIM_ROUTE.length], b = SIM_ROUTE[(simIdx + 1) % SIM_ROUTE.length];
      const hdg = (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI + 360) % 360;
      sendLocation({ lat: a[0], lng: a[1], accuracy: 8, speed: 5.5, heading: Math.round(hdg) }, true);
      simIdx++;
    };
    tick(); simTimer = setInterval(tick, 2500);
  }
  function stopSim() {
    if (!sim) return;
    sim = false; clearInterval(simTimer); simTimer = null; el.simNote.classList.remove('show');
    el.sim.innerHTML = '<svg class="ic" viewBox="0 0 24 24"><path d="M8 5v14l11-7Z"/></svg>Probar movimiento (simulación) <span class="tag-test">Prueba</span>';
    el.mGps.textContent = 'Apagado';
  }
  el.sim.addEventListener('click', () => { if (sim) { stopSim(); MA.toast('Simulación detenida'); } else { startSim(); MA.toast('Simulación de prueba iniciada'); } });

  // ---------- pedidos entrantes ----------
  let orders = [];
  function renderOrders() {
    const list = orders.filter((o) => o.status !== 'entregado');
    el.ordersCount.textContent = String(list.length);
    if (!list.length) { el.orders.innerHTML = '<p class="foot" style="text-align:left;margin:0">No hay pedidos pendientes. Cuando entre un pedido de Shanghai Express o una prueba del supervisor, aparecerá aquí.</p>'; return; }
    el.orders.innerHTML = list.map((o) => {
      const s = MA.st(o.status);
      const items = (o.items || []).map((i) => (i.qty > 1 ? i.qty + ' ' : '') + i.name).join(', ');
      const mine = o.id.toLowerCase() === code().toLowerCase();
      const taken = ['tomado', 'recogiendo', 'en_camino', 'llegando'].includes(o.status);
      return '<div class="rider" data-oid="' + MA.esc(o.id) + '" style="--c:' + s.color + ';cursor:default;grid-template-columns:1fr auto">' +
        '<div><div class="nm"><span class="code">' + MA.esc(o.id) + '</span>' + (o.isTest ? '<span class="tag-test">Prueba</span>' : '') + (o.customerName ? '<span style="font-weight:600">' + MA.esc(o.customerName) + '</span>' : '') + '</div>' +
        '<div class="det' + (items ? '' : ' empty') + '">' + MA.esc(items || 'Sin detalle') + '</div>' +
        (o.address ? '<div class="meta"><span>' + MA.esc(o.address) + '</span>' + (o.total !== null && o.total !== undefined ? '<span>S/ ' + Number(o.total).toFixed(2) + '</span>' : '') + '</div>' : '') +
        (o.riderName ? '<div class="meta"><span>Lleva: ' + MA.esc(o.riderName) + '</span></div>' : '') + '</div>' +
        '<div style="display:flex;flex-direction:column;align-items:flex-end;gap:8px"><span class="st">' + s.label + '</span>' +
        (mine ? '<span class="pill on" style="padding:3px 8px"><i></i>Tu pedido</span>' : '<button class="btn gold" type="button" data-take="' + MA.esc(o.id) + '" style="padding:8px 12px;font-size:13px">' + (taken ? 'Tomar igual' : 'Tomar pedido') + '</button>') + '</div></div>';
    }).join('');
  }
  el.orders.addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-take]'); if (!b) return;
    const o = orders.find((x) => x.id === b.dataset.take); if (!o) return;
    el.code.value = o.id;
    const items = (o.items || []).map((i) => (i.qty > 1 ? i.qty + ' ' : '') + i.name).join(', ');
    el.detail.value = [items, o.address].filter(Boolean).join(' · ').slice(0, 120);
    refreshLink(); saveLocal();
    status = 'recogiendo'; renderStates();
    try {
      await MA.postJson('/api/orders/assign', { orderId: o.id, riderName: el.name.value.trim() || 'Motorizado 1', status: 'tomado', pin: el.pin.value.trim() });
      await MA.postJson('/api/rider/status', { id: o.id, status: 'recogiendo', pin: el.pin.value.trim(), name: el.name.value.trim(), orderDetail: el.detail.value.trim() });
      MA.toast('Pedido ' + o.id + ' tomado. Activa el GPS para compartir tu ubicación.');
    } catch (err) { MA.toast(err.status === 401 ? 'PIN incorrecto' : 'No se pudo tomar el pedido'); }
    renderOrders();
    if (!active && !sim) el.gps.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  function loadOrders() { return MA.api('/api/orders').then((d) => { orders = d.orders || []; renderOrders(); setSrv('ok'); }).catch(() => setSrv('err')); }

  // ---------- arranque ----------
  function boot() {
    initMap(); renderStates(); refreshLink();
    loadOrders();
    MA.liveStream('/api/orders/stream', ['orders'], (d) => { orders = d.orders || []; renderOrders(); setSrv('ok'); }, (s) => { if (s === 'live') setSrv('ok'); }, loadOrders, 4000);
    setInterval(() => { if (lastSentAt && active) {} }, 5000);
  }
  if (window.L) boot(); else window.addEventListener('load', boot);
  window.addEventListener('pagehide', () => { releaseWake(); });
})();
