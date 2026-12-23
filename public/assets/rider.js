/* Consola de Motorizado · Chifa Shanghai */
(() => {
  const $ = (s) => document.querySelector(s);
  const STORAGE_KEY = 'motorizadoapp:rider:session:v4';

  let session = null; // { token, rider: { id, name, plate, phone } }
  let orders = [];
  let knownPendingIds = null;
  let clockSkew = 0;
  let chatOpenOrderId = null;
  let chatRenderedOrderId = null;
  let chatLastRenderedCount = -1;
  const chatReadCounts = new Map();
  const seenClientMsgCounts = new Map();
  let stream = null;
  let map = null, marker = null, trailLine = null, trailPts = [];
  let watchId = null, heartbeatTimer = null, wakeLock = null;
  let gpsStarting = false, gpsActive = false, lastFix = null, lastSentAt = 0;

  // ---------- Helpers de estado y color dinamico ----------
  function getActiveOrder() {
    if (!session) return null;
    const rid = session.rider.id;
    const rname = (session.rider.name || '').toLowerCase();
    return orders.find((o) =>
      ['accepted', 'en_route', 'arrived'].includes(o.status) &&
      ((o.assignedRiderId && o.assignedRiderId === rid) || (!o.assignedRiderId && (o.assignedRiderName || '').toLowerCase() === rname))
    ) || null;
  }

  function currentRiderVisualState() {
    if (!gpsActive || !lastFix) return MA.RIDER_STATE.offline;
    const active = getActiveOrder();
    if (active && MA.RIDER_STATE[active.status]) return MA.RIDER_STATE[active.status];
    return MA.RIDER_STATE.available;
  }

  function authHeaders() {
    return session && session.token ? { Authorization: 'Bearer ' + session.token } : {};
  }

  function saveSession(s) {
    session = s;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); } catch (_) {}
  }

  function clearSession() {
    session = null;
    try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
  }

  function showLogin(msg) {
    stopGps(false);
    if (stream) { stream.close(); stream = null; }
    $('#loginView').hidden = false;
    $('#appView').hidden = true;
    const err = $('#loginErr');
    if (msg) { err.textContent = msg; err.classList.add('show'); }
    else err.classList.remove('show');
    loadPublicNames();
  }

  function showApp() {
    $('#loginView').hidden = true;
    $('#appView').hidden = false;
    $('#riderNameTop').textContent = session.rider.name;
    initMap();
    setupNotifBtn();
    renderAll();
    connectOrders();
  }

  // ---------- Nombres publicos en login (sin PINs) ----------
  async function loadPublicNames() {
    try {
      const d = await MA.api('/api/rider/names');
      const names = d.names || [];
      const dl = $('#riderNamesList');
      dl.innerHTML = names.map((n) => '<option value="' + MA.esc(n) + '">').join('');
      const chips = $('#nameChips');
      if (names.length) {
        chips.hidden = false;
        chips.innerHTML = names.map((n) => '<button type="button" class="name-chip" data-pick="' + MA.esc(n) + '">' + MA.esc(n) + '</button>').join('');
      } else {
        chips.hidden = true;
        chips.innerHTML = '';
      }
    } catch (_) {}
  }

  $('#nameChips').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-pick]');
    if (!b) return;
    $('#loginName').value = b.dataset.pick;
    $('#loginPin').focus();
  });

  // ---------- Login / Logout ----------
  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    MA.unlockAudio();
    const name = $('#loginName').value.trim();
    const pin = $('#loginPin').value.trim();
    const btn = $('#btnLoginSubmit');
    btn.disabled = true;
    $('#loginErr').classList.remove('show');
    try {
      const d = await MA.postJson('/api/rider/login', { name, pin });
      saveSession({ token: d.token, rider: d.rider });
      $('#loginPin').value = '';
      showApp();
      MA.toast('Bienvenido, ' + d.rider.name + '. Activa tu GPS para comenzar.');
    } catch (err) {
      showLogin(err.message || 'Nombre o PIN incorrecto');
    } finally {
      btn.disabled = false;
    }
  });

  $('#btnLogout').addEventListener('click', async () => {
    const tok = session && session.token;
    stopGps(true);
    if (tok) {
      try { await MA.postJson('/api/rider/logout', {}, { Authorization: 'Bearer ' + tok }); } catch (_) {}
    }
    clearSession();
    showLogin('');
  });

  // ---------- Notificaciones del navegador ----------
  function setupNotifBtn() {
    const btn = $('#btnNotif');
    if ('Notification' in window && Notification.permission === 'default') {
      btn.hidden = false;
    } else {
      btn.hidden = true;
    }
  }
  $('#btnNotif').addEventListener('click', async () => {
    MA.unlockAudio();
    try {
      const perm = await Notification.requestPermission();
      if (perm === 'granted') {
        $('#btnNotif').hidden = true;
        MA.toast('Notificaciones activadas');
      }
    } catch (_) {}
  });

  function triggerNewOrderAlert(order) {
    MA.playAlertSound();
    const items = (order.items || []).map((i) => (i.qty > 1 ? i.qty + ' ' : '') + i.name).join(', ') || 'Pedido nuevo';
    $('#pushTitle').textContent = order.id + ' · ' + (order.customerName || 'Cliente') + (order.total != null ? ' · ' + MA.money(order.total) : '');
    $('#pushSub').textContent = [items, order.address].filter(Boolean).join(' · ');
    $('#pushBanner').classList.add('show');
    try {
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification('Nuevo pedido ' + order.id + ' · Chifa Shanghai', {
          body: [order.customerName, order.address, items].filter(Boolean).join(' · '),
          icon: '/assets/logo-delivery.png',
          tag: 'order-' + order.id,
        });
      }
    } catch (_) {}
  }

  $('#btnDismissPush').addEventListener('click', () => {
    $('#pushBanner').classList.remove('show');
  });

  // ---------- Mapa Leaflet ----------
  function initMap() {
    if (map) { setTimeout(() => map.invalidateSize(), 150); return; }
    map = MA.makeMap('map', { zoomControl: true });
    MA.storeMarker(map);
    setTimeout(() => map.invalidateSize(), 250);
  }

  function updateMapMarker() {
    if (!map || !lastFix) return;
    const st = currentRiderVisualState();
    const ll = [lastFix.lat, lastFix.lng];
    const active = getActiveOrder();
    const label = session.rider.name + (active ? ' · ' + active.id : '');
    const icon = MA.motoIcon(st.color, label, lastFix.heading, gpsActive);
    if (!marker) {
      marker = L.marker(ll, { icon, zIndexOffset: 500 }).addTo(map);
      map.setView(ll, 16);
    } else {
      MA.glide(marker, ll, 900);
      marker.setIcon(icon);
    }
    if (!trailLine) {
      trailLine = L.polyline(trailPts, { color: st.color, weight: 4, opacity: 0.78 }).addTo(map);
    } else {
      trailLine.setLatLngs(trailPts);
      trailLine.setStyle({ color: st.color });
    }
  }

  $('#btnCenterMap').addEventListener('click', () => {
    if (!map) return;
    if (lastFix) map.setView([lastFix.lat, lastFix.lng], 16);
    else map.setView(MA.STORE, 16);
  });

  // ---------- Wake Lock ----------
  async function requestWake() {
    try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (_) {}
  }
  function releaseWake() {
    try { if (wakeLock) { wakeLock.release(); wakeLock = null; } } catch (_) {}
  }

  // ---------- GPS Obligatorio ----------
  async function sendFix(fix) {
    if (!session || !fix) return;
    const active = getActiveOrder();
    try {
      await MA.postJson('/api/rider/location', {
        id: active ? active.id : undefined,
        lat: fix.lat,
        lng: fix.lng,
        accuracy: fix.accuracy,
        speed: fix.speed,
        heading: fix.heading,
      }, authHeaders());
      lastSentAt = Date.now();
      renderGpsUi();
    } catch (err) {
      if (err.status === 401) {
        clearSession();
        showLogin('Tu sesion expiro. Vuelve a iniciar sesion.');
      }
    }
  }

  function startGps() {
    MA.unlockAudio();
    if (!('geolocation' in navigator)) {
      showGpsError('Tu navegador no soporta geolocalizacion GPS.');
      return;
    }
    if (watchId !== null) return;
    gpsStarting = true;
    $('#gpsErr').classList.remove('show');
    $('#btnStartGps').disabled = true;
    $('#btnStartGps').textContent = 'Obteniendo senal GPS...';
    requestWake();

    watchId = navigator.geolocation.watchPosition(
      (pos) => {
        gpsStarting = false;
        gpsActive = true;
        const c = pos.coords;
        lastFix = {
          lat: c.latitude,
          lng: c.longitude,
          accuracy: isFinite(c.accuracy) ? Math.round(c.accuracy) : null,
          speed: isFinite(c.speed) && c.speed >= 0 ? c.speed : null,
          heading: isFinite(c.heading) && c.heading >= 0 ? Math.round(c.heading) : null,
          t: Date.now(),
        };
        const prev = trailPts[trailPts.length - 1];
        if (!prev || Math.abs(prev[0] - lastFix.lat) > 0.00002 || Math.abs(prev[1] - lastFix.lng) > 0.00002) {
          trailPts.push([lastFix.lat, lastFix.lng]);
          if (trailPts.length > 80) trailPts.shift();
        }
        sendFix(lastFix);
        renderAll();
      },
      (err) => {
        gpsStarting = false;
        gpsActive = false;
        if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
        clearInterval(heartbeatTimer); heartbeatTimer = null;
        releaseWake();
        let msg = 'No se pudo obtener tu ubicacion GPS.';
        if (err.code === 1) msg = 'Permiso de ubicacion denegado. Habilita el GPS en los ajustes del navegador para trabajar.';
        else if (err.code === 2) msg = 'Senal GPS no disponible. Sal a un area abierta o activa la ubicacion del telefono.';
        else if (err.code === 3) msg = 'Tiempo de espera agotado al buscar GPS. Intenta nuevamente.';
        showGpsError(msg);
        if (session) MA.postJson('/api/rider/gps', { active: false }, authHeaders()).catch(() => {});
        renderAll();
      },
      { enableHighAccuracy: true, maximumAge: 3000, timeout: 15000 }
    );

    // Heartbeat cada 15s para mantener el GPS vivo aunque el motorizado este esperando quieto
    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (gpsActive && lastFix) sendFix(lastFix);
    }, 15000);
  }

  function stopGps(notifyServer) {
    gpsStarting = false;
    gpsActive = false;
    if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
    clearInterval(heartbeatTimer); heartbeatTimer = null;
    releaseWake();
    if (notifyServer && session) {
      MA.postJson('/api/rider/gps', { active: false }, authHeaders()).catch(() => {});
    }
    renderAll();
  }

  function showGpsError(msg) {
    const e = $('#gpsErr');
    e.textContent = msg;
    e.classList.add('show');
    $('#btnStartGps').disabled = false;
    $('#btnStartGps').innerHTML = '<svg class="ic" viewBox="0 0 24 24"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg> Activar GPS para trabajar';
  }

  $('#btnStartGps').addEventListener('click', startGps);
  $('#btnStopGps').addEventListener('click', () => {
    stopGps(true);
    MA.toast('GPS apagado. Activalo nuevamente para aceptar pedidos.');
  });

  // ---------- Conexion en vivo (SSE + polling 2s) ----------
  function setConn(s) {
    const pill = $('#connPill');
    pill.className = 'pill ' + (s === 'live' ? 'on' : s === 'retry' ? 'warn' : '');
    $('#connText').textContent = s === 'live' ? 'En linea' : s === 'retry' ? 'Reconectando' : 'Conectando';
  }

  function connectOrders() {
    if (stream) stream.close();
    knownPendingIds = null;
    stream = MA.liveStream(
      '/api/orders/stream',
      ['orders'],
      (d) => {
        if (!d || !Array.isArray(d.orders)) return;
        if (d.serverTime) clockSkew = d.serverTime - Date.now();
        const incoming = d.orders.filter((o) => o.status === 'pendiente');
        if (knownPendingIds !== null) {
          for (const o of incoming) {
            if (!knownPendingIds.has(o.id)) triggerNewOrderAlert(o);
          }
        }
        knownPendingIds = new Set(incoming.map((o) => o.id));
        orders = d.orders;
        const active = getActiveOrder();
        if (active) {
          const clientMsgs = (active.messages || []).filter((m) => m.sender === 'client').length;
          const prevSeen = seenClientMsgCounts.has(active.id) ? seenClientMsgCounts.get(active.id) : clientMsgs;
          if (clientMsgs > prevSeen) {
            MA.playChatSound();
            if (chatOpenOrderId !== active.id) MA.toast('Nuevo mensaje del cliente en ' + active.id);
          }
          seenClientMsgCounts.set(active.id, clientMsgs);
          if (chatOpenOrderId === active.id) chatReadCounts.set(active.id, clientMsgs);
        }
        renderAll();
      },
      setConn,
      () => MA.api('/api/orders'),
      2000
    );
  }

  // ---------- Render UI ----------
  function renderGpsUi() {
    const st = currentRiderVisualState();
    const pill = $('#riderStatePill');
    pill.style.setProperty('--c', st.color);
    $('#riderStateText').textContent = st.label;

    const ready = gpsActive && !!lastFix;
    $('#gpsGate').hidden = ready;
    $('#gpsBar').hidden = !ready;

    if (!ready) {
      if (!gpsStarting) {
        $('#btnStartGps').disabled = false;
        $('#btnStartGps').innerHTML = '<svg class="ic" viewBox="0 0 24 24"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg> Activar GPS para trabajar';
      }
    } else {
      const bar = $('#gpsBar');
      bar.style.setProperty('--c', st.color);
      $('#gpsBarTitle').textContent = 'GPS activo · ' + st.label;
      const parts = [];
      if (lastFix.accuracy != null) parts.push('Precision ±' + lastFix.accuracy + ' m');
      const sp = MA.kmh(lastFix.speed);
      if (sp != null) parts.push(Math.round(sp) + ' km/h');
      if (lastSentAt) parts.push('Enviado ' + MA.ago(lastSentAt));
      $('#gpsBarMeta').textContent = parts.join(' · ') || 'Transmitiendo en vivo';
    }
    updateMapMarker();
  }

  function renderRiderChat(o) {
    const cbox = $('#riderChatBox');
    if (!o || chatOpenOrderId !== o.id) {
      cbox.hidden = true;
      if (chatRenderedOrderId !== null) {
        cbox.innerHTML = '';
        chatRenderedOrderId = null;
        chatLastRenderedCount = -1;
      }
      return;
    }
    cbox.hidden = false;
    const msgs = Array.isArray(o.messages) ? o.messages : [];
    const clientMsgs = msgs.filter((m) => m.sender === 'client').length;
    chatReadCounts.set(o.id, clientMsgs);

    if (chatRenderedOrderId !== o.id) {
      chatRenderedOrderId = o.id;
      chatLastRenderedCount = -1;
      cbox.innerHTML =
        '<div class="chat-panel">' +
          '<div class="chat-head">' +
            '<strong>' + MA.CHAT_SVG + ' Chat con ' + MA.esc(o.customerName || 'Cliente') + ' · ' + MA.esc(o.id) + '</strong>' +
            '<button class="btn sm ghost" type="button" id="btnCloseRiderChat">Ocultar</button>' +
          '</div>' +
          '<div class="chat-msgs" id="riderChatMsgs"></div>' +
          '<form class="chat-form" id="riderChatForm" autocomplete="off">' +
            '<input id="riderChatInput" placeholder="Escribe al cliente..." maxlength="400" required>' +
            '<button class="btn sm primary" type="submit" id="btnSendRiderChat">Enviar</button>' +
          '</form>' +
        '</div>';
    }

    if (chatLastRenderedCount !== msgs.length) {
      chatLastRenderedCount = msgs.length;
      const listEl = $('#riderChatMsgs');
      if (listEl) {
        listEl.innerHTML = msgs.length
          ? msgs.map((m) =>
              '<div class="chat-bubble ' + (m.sender === 'rider' ? 'me' : 'them') + '">' +
                '<div class="cb-meta">' + MA.esc(m.senderName || (m.sender === 'rider' ? 'Tu' : 'Cliente')) + ' · ' + MA.esc(MA.fmtTime(m.at)) + '</div>' +
                '<div class="cb-txt">' + MA.esc(m.text) + '</div>' +
              '</div>'
            ).join('')
          : '<div class="chat-empty">Aun no hay mensajes. Escribe al cliente si necesitas coordinar la entrega.</div>';
        listEl.scrollTop = listEl.scrollHeight;
      }
    }
  }

  function renderActiveOrder() {
    const box = $('#activeOrderBox');
    const o = getActiveOrder();
    if (!o) { box.hidden = true; box.innerHTML = ''; renderRiderChat(null); return; }
    box.hidden = false;

    const now = Date.now() + clockSkew;
    const stInfo = MA.st(o.status);
    const stepDef = MA.STEPS.find((s) => s.key === o.status);
    const nextStep = stepDef && stepDef.nextKey ? MA.STEPS.find((s) => s.key === stepDef.nextKey) : null;
    const ready = gpsActive && !!lastFix;
    const items = (o.items || []).map((i) => (i.qty > 1 ? i.qty + ' ' : '') + i.name).join(', ') || 'Pedido sin detalle';

    const msgs = Array.isArray(o.messages) ? o.messages : [];
    const clientMsgs = msgs.filter((m) => m.sender === 'client').length;
    const readCnt = chatReadCounts.get(o.id) || 0;
    const unread = chatOpenOrderId === o.id ? 0 : Math.max(0, clientMsgs - readCnt);
    const chatOpen = chatOpenOrderId === o.id;

    const lightText = nextStep && (nextStep.key === 'en_route' || nextStep.key === 'arrived');
    const btnHtml = nextStep
      ? '<button class="btn lg step-btn' + (lightText ? ' light-text' : '') + '" style="--sc:' + nextStep.color + '" data-next="' + MA.esc(o.id) + '" data-status="' + nextStep.key + '"' + (ready ? '' : ' disabled') + '>' +
          MA.esc(ready ? stepDef.nextBtn : 'Activa tu GPS para continuar') +
        '</button>'
      : '';
    const chatBtnHtml =
      '<button class="btn lg ' + (chatOpen ? 'gold' : 'ghost') + ' chat-toggle-btn" type="button" data-toggle-chat="' + MA.esc(o.id) + '">' +
        MA.CHAT_SVG + (chatOpen ? ' Ocultar chat' : ' Chat con cliente') +
        (unread > 0 ? '<span class="chat-badge">' + unread + '</span>' : (msgs.length > 0 ? '<span class="chat-count">' + msgs.length + '</span>' : '')) +
      '</button>';

    box.innerHTML =
      '<div class="sec-head"><h2><svg class="ic" viewBox="0 0 24 24"><path d="M5 12h14M13 5l7 7-7 7"/></svg>Pedido en curso</h2></div>' +
      '<article class="order-card active-order" style="--c:' + stInfo.color + '">' +
        '<div class="oc-top">' +
          '<span class="oc-code">' + MA.esc(o.id) + '</span>' +
          (o.isTest ? '<span class="tag-test">Prueba</span>' : '') +
          '<span class="oc-badge" style="--c:' + stInfo.color + '"><i></i>' + MA.esc(stInfo.label) + '</span>' +
          '<span class="oc-time">' + MA.ago(o.createdAt, now) + '</span>' +
        '</div>' +
        '<div class="oc-items">' + MA.esc(items) + '</div>' +
        '<div class="oc-meta">' +
          (o.address ? '<span class="addr">' + MA.esc(o.address) + '</span>' : '') +
          '<span>' + MA.esc([o.customerName || 'Cliente', o.total != null ? MA.money(o.total) : '', o.payment].filter(Boolean).join(' · ')) + '</span>' +
          (o.phone ? '<a href="tel:' + MA.esc(o.phone) + '">Llamar: ' + MA.esc(o.phone) + '</a>' : '') +
          (o.notes ? '<span>Nota: ' + MA.esc(o.notes) + '</span>' : '') +
        '</div>' +
        MA.renderTimers(o.timestamps, o.status, now) +
        MA.renderTimeline(o.timestamps, o.status) +
        '<div class="oc-actions">' + btnHtml + chatBtnHtml + '</div>' +
      '</article>';
    renderRiderChat(o);
  }

  function renderIncomingOrders() {
    const list = $('#incomingOrders');
    const pending = orders.filter((o) => o.status === 'pendiente');
    $('#incomingCount').textContent = pending.length + (pending.length === 1 ? ' pendiente' : ' pendientes');

    const hasActive = !!getActiveOrder();
    const ready = gpsActive && !!lastFix;

    if (!pending.length) {
      list.innerHTML = '<div class="empty">No hay pedidos entrantes en este momento. Cuando llegue uno, aparecera aqui con alerta.</div>';
      return;
    }

    list.innerHTML = pending.map((o) => {
      const items = (o.items || []).map((i) => (i.qty > 1 ? i.qty + ' ' : '') + i.name).join(', ') || 'Pedido sin detalle';
      let btnText = 'Aceptar pedido';
      let btnClass = 'btn lg primary';
      let disabled = '';
      if (!ready) {
        btnText = 'Activa tu GPS para aceptar';
        btnClass = 'btn lg ghost';
      } else if (hasActive) {
        btnText = 'Finaliza tu pedido actual primero';
        btnClass = 'btn lg ghost';
        disabled = ' disabled';
      }
      return '<article class="order-card incoming">' +
        '<div class="oc-top">' +
          '<span class="oc-code">' + MA.esc(o.id) + '</span>' +
          (o.isTest ? '<span class="tag-test">Prueba</span>' : '') +
          '<span class="oc-badge" style="--c:#d9a93a"><i></i>Pendiente</span>' +
          '<span class="oc-time">' + MA.ago(o.createdAt) + '</span>' +
        '</div>' +
        '<div class="oc-items">' + MA.esc(items) + '</div>' +
        '<div class="oc-meta">' +
          (o.address ? '<span class="addr">' + MA.esc(o.address) + '</span>' : '') +
          '<span>' + MA.esc([o.customerName || 'Cliente', o.total != null ? MA.money(o.total) : '', o.payment].filter(Boolean).join(' · ')) + '</span>' +
          (o.phone ? '<span>Tel: ' + MA.esc(o.phone) + '</span>' : '') +
          (o.notes ? '<span>Nota: ' + MA.esc(o.notes) + '</span>' : '') +
        '</div>' +
        MA.renderTimers(o.timestamps, o.status, Date.now() + clockSkew) +
        '<div class="oc-actions">' +
          '<button class="' + btnClass + '" data-claim="' + MA.esc(o.id) + '"' + disabled + '>' +
            '<svg class="ic" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>' +
            MA.esc(btnText) +
          '</button>' +
        '</div>' +
      '</article>';
    }).join('');
  }

  function renderAll() {
    if (!session) return;
    renderGpsUi();
    renderActiveOrder();
    renderIncomingOrders();
  }

  // ---------- Acciones sobre pedidos ----------
  $('#incomingOrders').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-claim]');
    if (!btn) return;
    MA.unlockAudio();
    if (!gpsActive || !lastFix) {
      MA.toast('Primero activa tu GPS en vivo para aceptar pedidos.');
      $('#gpsGate').scrollIntoView({ behavior: 'smooth', block: 'center' });
      startGps();
      return;
    }
    const id = btn.dataset.claim;
    btn.disabled = true;
    try {
      await MA.postJson('/api/orders/' + encodeURIComponent(id) + '/claim', {}, authHeaders());
      $('#pushBanner').classList.remove('show');
      MA.toast('Pedido ' + id + ' aceptado.');
      if (stream) stream.refresh();
    } catch (err) {
      if (err.status === 401) { clearSession(); showLogin('Tu sesion expiro. Vuelve a iniciar sesion.'); return; }
      MA.toast(err.message || 'No se pudo aceptar el pedido');
      btn.disabled = false;
    }
  });

  $('#activeOrderBox').addEventListener('click', async (e) => {
    const chatBtn = e.target.closest('button[data-toggle-chat]');
    if (chatBtn) {
      MA.unlockAudio();
      const id = chatBtn.dataset.toggleChat;
      chatOpenOrderId = chatOpenOrderId === id ? null : id;
      renderActiveOrder();
      if (chatOpenOrderId === id) {
        const inp = $('#riderChatInput');
        if (inp) inp.focus();
      }
      return;
    }
    const btn = e.target.closest('button[data-next]');
    if (!btn) return;
    MA.unlockAudio();
    if (!gpsActive || !lastFix) {
      MA.toast('Activa tu GPS en vivo para actualizar el estado.');
      $('#gpsGate').scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    const id = btn.dataset.next;
    const nextStatus = btn.dataset.status;
    btn.disabled = true;
    try {
      await MA.postJson('/api/orders/' + encodeURIComponent(id) + '/status', { status: nextStatus }, authHeaders());
      const lbl = MA.st(nextStatus).label;
      MA.toast(nextStatus === 'completed' ? 'Pedido ' + id + ' finalizado. Quedas disponible.' : 'Estado actualizado: ' + lbl);
      if (stream) stream.refresh();
    } catch (err) {
      if (err.status === 401) { clearSession(); showLogin('Tu sesion expiro. Vuelve a iniciar sesion.'); return; }
      MA.toast(err.message || 'No se pudo actualizar el estado');
      btn.disabled = false;
    }
  });

  // ---------- Arranque ----------
  async function boot() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (_) {}
    if (saved && saved.token) {
      try {
        const me = await MA.api('/api/rider/me', { headers: { Authorization: 'Bearer ' + saved.token } });
        saveSession({ token: saved.token, rider: me.rider });
        showApp();
        return;
      } catch (_) {
        clearSession();
      }
    }
    showLogin('');
  }

  $('#riderChatBox').addEventListener('click', (e) => {
    if (e.target.closest('#btnCloseRiderChat')) {
      chatOpenOrderId = null;
      renderActiveOrder();
    }
  });

  $('#riderChatBox').addEventListener('submit', async (e) => {
    const form = e.target.closest('#riderChatForm');
    if (!form || !chatOpenOrderId) return;
    e.preventDefault();
    const inp = $('#riderChatInput');
    const btn = $('#btnSendRiderChat');
    const text = (inp && inp.value || '').trim();
    if (!text) return;
    if (btn) btn.disabled = true;
    try {
      const res = await MA.postJson('/api/orders/' + encodeURIComponent(chatOpenOrderId) + '/messages', { text }, authHeaders());
      if (inp) inp.value = '';
      const active = getActiveOrder();
      if (active && res && Array.isArray(res.messages)) {
        active.messages = res.messages;
        renderRiderChat(active);
      }
      if (stream) stream.refresh();
    } catch (err) {
      MA.toast(err.message || 'No se pudo enviar el mensaje');
    } finally {
      if (btn) btn.disabled = false;
      if (inp) inp.focus();
    }
  });

  setInterval(() => { if (session) MA.tickTimers(document, clockSkew); }, 1000);
  setInterval(() => { if (session && gpsActive && lastSentAt) renderGpsUi(); }, 5000);
  window.addEventListener('pagehide', () => releaseWake());
  if (window.L) boot(); else window.addEventListener('load', boot);
})();
