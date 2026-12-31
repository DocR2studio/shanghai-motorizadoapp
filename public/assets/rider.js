/* Consola de Motorizado · Chifa Shanghai */
(() => {
  const $ = (s) => document.querySelector(s);
  const STORAGE_KEY = 'motorizadoapp:rider:session:v4';
  const RTC_CONFIG = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
    ],
  };

  let session = null; // { token, rider: { id, name, plate, phone } }
  let orders = [];
  let knownPendingIds = null;
  let clockSkew = 0;

  // Estado de chat (siempre visible en pedido activo, sin perder foco en polls)
  let chatRenderedOrderId = null;
  let chatLastRenderedCount = -1;
  const seenClientMsgCounts = new Map();

  // Estado de llamada WebRTC in-page
  let callModalOrderId = null;
  let callState = 'idle'; // 'idle' | 'calling' | 'incoming' | 'connecting' | 'connected'
  let callId = null;
  let callPeerName = '';
  let callPeerPhone = '';
  let callOrderId = null;
  let callConnectedAt = null;
  let callError = '';
  let callMuted = false;
  let callSeq = 0;
  let callPollTimer = null;
  let callRingTimer = null;
  let callClockTimer = null;
  let pendingOfferSdp = null;
  let pendingIceQueue = [];
  let pc = null;
  let localStream = null;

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
    try { window.dispatchEvent(new Event('shanghai:rider-session')); } catch (_) {}
  }

  function clearSession() {
    session = null;
    try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
    try { window.dispatchEvent(new Event('shanghai:rider-session')); } catch (_) {}
  }

  function showLogin(msg) {
    stopGps(false);
    cleanupCall(false);
    stopCallPolling();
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
    ensureCallModal();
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
    // Cierre explicito: desvincula este equipo de las notificaciones de motorizado (solo dentro del APK).
    try { if (window.ShanghaiPush && typeof window.ShanghaiPush.logout === 'function') window.ShanghaiPush.logout(); } catch (_) {}
    stopGps(true);
    cleanupCall(true);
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
    MA.toast('GPS apagado. Activalo nuevamente para aceptar carreras.');
  });

  // ---------- Llamada de voz in-page (WebRTC + respaldo telefonico) ----------
  function ensureCallModal() {
    let m = $('#riderCallModal');
    if (m) return m;
    m = document.createElement('div');
    m.id = 'riderCallModal';
    m.className = 'call-modal';
    m.hidden = true;
    m.innerHTML =
      '<div class="call-backdrop" data-close-call="1"></div>' +
      '<div class="call-sheet" role="dialog" aria-modal="true" aria-label="Llamada con cliente">' +
        '<div class="call-head">' +
          '<div><strong id="rcallTitle">Llamada con cliente</strong><small id="rcallSub">Llamada directa dentro de la app</small></div>' +
          '<button type="button" class="call-x" data-close-call="1" aria-label="Cerrar"><svg class="ic" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg></button>' +
        '</div>' +
        '<div class="call-body" id="rcallBody"></div>' +
        '<audio id="riderRemoteAudio" autoplay playsinline></audio>' +
      '</div>';
    document.body.appendChild(m);
    m.addEventListener('click', (e) => {
      if (e.target.closest('[data-close-call]') && callState === 'idle') closeCallModal();
      else if (e.target.closest('#btnRcallStart')) startOutgoingCall();
      else if (e.target.closest('#btnRcallAnswer')) answerIncomingCall();
      else if (e.target.closest('#btnRcallReject')) rejectIncomingCall();
      else if (e.target.closest('#btnRcallHangup')) hangupCall();
      else if (e.target.closest('#btnRcallMute')) toggleMute();
    });
    return m;
  }

  function openCallModal(order) {
    if (!order) return;
    ensureCallModal();
    callModalOrderId = order.id;
    callOrderId = order.id;
    callPeerName = order.customerName || 'Cliente';
    callPeerPhone = order.phone || '';
    callError = '';
    const m = $('#riderCallModal');
    m.hidden = false;
    document.body.classList.add('call-open');
    renderCallModal();
  }

  function closeCallModal() {
    const m = $('#riderCallModal');
    if (m) m.hidden = true;
    document.body.classList.remove('call-open');
  }

  function startRingingSound() {
    stopRingingSound();
    MA.playRingtone();
    callRingTimer = setInterval(() => {
      if (callState === 'incoming') MA.playRingtone();
      else stopRingingSound();
    }, 2400);
  }

  function stopRingingSound() {
    if (callRingTimer) { clearInterval(callRingTimer); callRingTimer = null; }
  }

  function startCallClock() {
    if (callClockTimer) clearInterval(callClockTimer);
    callClockTimer = setInterval(() => {
      const el = $('#rcallTimer');
      if (el && callConnectedAt && callState === 'connected') {
        el.textContent = MA.fmtDuration(Date.now() - callConnectedAt);
      }
    }, 1000);
  }

  function stopCallClock() {
    if (callClockTimer) { clearInterval(callClockTimer); callClockTimer = null; }
  }

  function renderCallModal() {
    const title = $('#rcallTitle');
    const sub = $('#rcallSub');
    const body = $('#rcallBody');
    if (!body) return;
    if (title) title.textContent = 'Llamar a ' + (callPeerName || 'Cliente');
    if (sub) sub.textContent = callOrderId ? ('Pedido ' + callOrderId + ' · Voz en vivo') : 'Llamada en vivo';

    const tel = MA.normalizeTelHref(callPeerPhone);
    const wa = MA.normalizePeruWhatsApp(callPeerPhone);
    const fallbackHtml = (tel || wa)
      ? '<div class="call-fallback">' +
          '<small>Respaldo rapido si no hay microfono:</small>' +
          '<div class="call-fb-row">' +
            (tel ? '<a class="btn sm ghost" href="tel:' + MA.esc(tel) + '">' + MA.PHONE_SVG + ' Llamada normal (' + MA.esc(callPeerPhone) + ')</a>' : '') +
            (wa ? '<a class="btn sm ghost" href="https://wa.me/' + MA.esc(wa) + '" target="_blank" rel="noopener">WhatsApp</a>' : '') +
          '</div>' +
        '</div>'
      : '';

    const errHtml = callError ? '<div class="err show" style="margin-bottom:10px">' + MA.esc(callError) + '</div>' : '';

    if (callState === 'incoming') {
      body.innerHTML = errHtml +
        '<div class="call-status-box ringing">' +
          '<div class="call-pulse">' + MA.PHONE_SVG + '</div>' +
          '<strong>Llamada entrante de ' + MA.esc(callPeerName || 'Cliente') + '</strong>' +
          '<span>Contesta para hablar por voz aqui mismo</span>' +
        '</div>' +
        '<div class="call-btns">' +
          '<button type="button" class="btn lg call-answer" id="btnRcallAnswer">' + MA.PHONE_SVG + ' Contestar</button>' +
          '<button type="button" class="btn lg call-hangup" id="btnRcallReject">' + MA.HANGUP_SVG + ' Rechazar</button>' +
        '</div>' + fallbackHtml;
      return;
    }

    if (callState === 'calling' || callState === 'connecting') {
      body.innerHTML = errHtml +
        '<div class="call-status-box ringing">' +
          '<div class="call-pulse">' + MA.PHONE_SVG + '</div>' +
          '<strong>' + (callState === 'calling' ? ('Llamando a ' + MA.esc(callPeerName || 'Cliente') + '...') : 'Conectando audio...') + '</strong>' +
          '<span>Esperando que el cliente conteste en su pantalla</span>' +
        '</div>' +
        '<div class="call-btns">' +
          '<button type="button" class="btn lg call-hangup" id="btnRcallHangup">' + MA.HANGUP_SVG + ' Colgar</button>' +
        '</div>' + fallbackHtml;
      return;
    }

    if (callState === 'connected') {
      const dur = callConnectedAt ? MA.fmtDuration(Date.now() - callConnectedAt) : '00:00';
      body.innerHTML = errHtml +
        '<div class="call-status-box live">' +
          '<div class="call-pulse live">' + MA.MIC_SVG + '</div>' +
          '<strong>Conectado con ' + MA.esc(callPeerName || 'Cliente') + '</strong>' +
          '<span>En llamada · <b id="rcallTimer">' + dur + '</b></span>' +
        '</div>' +
        '<div class="call-btns">' +
          '<button type="button" class="btn lg ' + (callMuted ? 'gold' : 'ghost') + '" id="btnRcallMute">' + (callMuted ? MA.MIC_OFF_SVG + ' Microfono silenciado' : MA.MIC_SVG + ' Silenciar microfono') + '</button>' +
          '<button type="button" class="btn lg call-hangup" id="btnRcallHangup">' + MA.HANGUP_SVG + ' Colgar</button>' +
        '</div>';
      return;
    }

    body.innerHTML = errHtml +
      '<div class="call-status-box">' +
        '<strong>Llamada de voz dentro de la misma pagina</strong>' +
        '<span>Habla directo con el cliente sin salir del panel ni gastar saldo.</span>' +
      '</div>' +
      '<div class="call-btns">' +
        '<button type="button" class="btn lg primary" id="btnRcallStart">' + MA.PHONE_SVG + ' Llamar por voz aqui</button>' +
      '</div>' + fallbackHtml;
  }

  async function postCallSignal(orderId, payload) {
    return MA.postJson('/api/orders/' + encodeURIComponent(orderId) + '/call', payload, authHeaders());
  }

  function createPeerConnection(orderId) {
    const conn = new RTCPeerConnection(RTC_CONFIG);
    conn.onicecandidate = (e) => {
      if (e.candidate && orderId) {
        postCallSignal(orderId, { action: 'ice', from: 'rider', callId, candidate: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate }).catch(() => {});
      }
    };
    conn.ontrack = (e) => {
      const audio = $('#riderRemoteAudio');
      if (audio && e.streams && e.streams[0]) {
        audio.srcObject = e.streams[0];
        audio.play().catch(() => {});
      }
    };
    conn.onconnectionstatechange = () => {
      if (!pc || pc !== conn) return;
      if (conn.connectionState === 'connected') {
        callState = 'connected';
        if (!callConnectedAt) callConnectedAt = Date.now();
        stopRingingSound();
        startCallClock();
        renderCallModal();
      } else if (conn.connectionState === 'failed' || conn.connectionState === 'disconnected' || conn.connectionState === 'closed') {
        if (callState === 'connected' || callState === 'connecting') {
          MA.toast('Llamada finalizada');
          cleanupCall(false);
        }
      }
    };
    return conn;
  }

  async function getMicStream() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Tu navegador no permite llamadas de voz aqui. Usa la llamada telefonica normal abajo.');
    }
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: false });
    } catch (err) {
      if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
        throw new Error('Permiso de microfono denegado. Habilitalo en el navegador o usa la llamada telefonica normal.');
      }
      throw new Error('No se pudo acceder al microfono. Verifica tu dispositivo o usa la llamada telefonica normal.');
    }
  }

  async function startOutgoingCall() {
    const active = getActiveOrder();
    if (!active) return;
    MA.unlockAudio();
    callError = '';
    callOrderId = active.id;
    callPeerName = active.customerName || 'Cliente';
    callPeerPhone = active.phone || '';
    callState = 'calling';
    callId = 'CALL-' + Math.random().toString(36).slice(2, 10);
    renderCallModal();
    adjustCallPolling(1000);
    try {
      localStream = await getMicStream();
      pc = createPeerConnection(callOrderId);
      localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const res = await postCallSignal(callOrderId, {
        action: 'offer',
        from: 'rider',
        callId,
        callerName: session.rider.name,
        sdp: { type: offer.type, sdp: offer.sdp },
      });
      if (res && res.seq) callSeq = Math.max(callSeq, res.seq);
    } catch (err) {
      callError = err.message || 'No se pudo iniciar la llamada.';
      cleanupCall(false);
      renderCallModal();
    }
  }

  async function answerIncomingCall() {
    if (!callOrderId || !pendingOfferSdp) return;
    MA.unlockAudio();
    stopRingingSound();
    callError = '';
    callState = 'connecting';
    renderCallModal();
    adjustCallPolling(1000);
    try {
      localStream = await getMicStream();
      pc = createPeerConnection(callOrderId);
      localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
      await pc.setRemoteDescription(new RTCSessionDescription(pendingOfferSdp));
      for (const cand of pendingIceQueue) {
        try { await pc.addIceCandidate(new RTCIceCandidate(cand)); } catch (_) {}
      }
      pendingIceQueue = [];
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      const res = await postCallSignal(callOrderId, {
        action: 'answer',
        from: 'rider',
        callId,
        callerName: session.rider.name,
        sdp: { type: answer.type, sdp: answer.sdp },
      });
      if (res && res.seq) callSeq = Math.max(callSeq, res.seq);
      callState = 'connected';
      callConnectedAt = Date.now();
      startCallClock();
      renderCallModal();
    } catch (err) {
      callError = err.message || 'No se pudo contestar la llamada.';
      cleanupCall(true);
      renderCallModal();
    }
  }

  function rejectIncomingCall() {
    const oid = callOrderId;
    const cid = callId;
    cleanupCall(false);
    closeCallModal();
    if (oid) postCallSignal(oid, { action: 'reject', from: 'rider', callId: cid }).catch(() => {});
  }

  function hangupCall() {
    const oid = callOrderId;
    const cid = callId;
    cleanupCall(false);
    renderCallModal();
    if (oid) postCallSignal(oid, { action: 'hangup', from: 'rider', callId: cid }).catch(() => {});
  }

  function toggleMute() {
    callMuted = !callMuted;
    if (localStream) localStream.getAudioTracks().forEach((t) => { t.enabled = !callMuted; });
    renderCallModal();
  }

  function cleanupCall(notifyServer) {
    stopRingingSound();
    stopCallClock();
    const oid = callOrderId;
    const cid = callId;
    const wasBusy = callState !== 'idle';
    if (pc) { try { pc.close(); } catch (_) {} pc = null; }
    if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
    const audio = $('#riderRemoteAudio');
    if (audio) audio.srcObject = null;
    callState = 'idle';
    callConnectedAt = null;
    callMuted = false;
    pendingOfferSdp = null;
    pendingIceQueue = [];
    if (notifyServer && wasBusy && oid) {
      postCallSignal(oid, { action: 'hangup', from: 'rider', callId: cid }).catch(() => {});
    }
    adjustCallPolling(2000);
  }

  async function handleIncomingCallSignal(sig, orderId) {
    if (!sig || sig.from === 'rider') return;
    if (sig.seq && sig.seq <= callSeq) return;
    if (sig.seq) callSeq = sig.seq;

    const active = getActiveOrder();
    if (!active || active.id !== orderId) return;

    if (sig.action === 'offer' && sig.sdp) {
      if (callState === 'connected' || callState === 'calling') return;
      callOrderId = active.id;
      callId = sig.callId || null;
      callPeerName = sig.callerName || active.customerName || 'Cliente';
      callPeerPhone = active.phone || '';
      pendingOfferSdp = sig.sdp;
      pendingIceQueue = [];
      callError = '';
      callState = 'incoming';
      ensureCallModal();
      $('#riderCallModal').hidden = false;
      document.body.classList.add('call-open');
      renderCallModal();
      startRingingSound();
      adjustCallPolling(1000);
    } else if (sig.action === 'answer' && sig.sdp && pc && callState === 'calling') {
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(sig.sdp));
        for (const cand of pendingIceQueue) {
          try { await pc.addIceCandidate(new RTCIceCandidate(cand)); } catch (_) {}
        }
        pendingIceQueue = [];
        callState = 'connected';
        callConnectedAt = Date.now();
        startCallClock();
        renderCallModal();
      } catch (_) {}
    } else if (sig.action === 'ice' && sig.candidate) {
      if (pc && pc.remoteDescription) {
        try { await pc.addIceCandidate(new RTCIceCandidate(sig.candidate)); } catch (_) {}
      } else {
        pendingIceQueue.push(sig.candidate);
      }
    } else if (sig.action === 'hangup' || sig.action === 'reject') {
      if (callState !== 'idle') {
        MA.toast(sig.action === 'reject' ? 'El cliente rechazo la llamada' : 'El cliente colgo la llamada');
        cleanupCall(false);
        renderCallModal();
      }
    }
  }

  async function pollCallSignals() {
    const active = getActiveOrder();
    if (!active) return;
    try {
      const d = await MA.api('/api/orders/' + encodeURIComponent(active.id) + '/call?since=' + callSeq + '&for=rider');
      if (d && Array.isArray(d.signals) && d.signals.length) {
        for (const sig of d.signals) await handleIncomingCallSignal(sig, active.id);
      }
    } catch (_) {}
  }

  function adjustCallPolling(ms) {
    if (callPollTimer) clearInterval(callPollTimer);
    if (!session) return;
    callPollTimer = setInterval(pollCallSignals, ms || 2000);
  }

  function stopCallPolling() {
    if (callPollTimer) { clearInterval(callPollTimer); callPollTimer = null; }
  }

  // ---------- Conexion en vivo (SSE + polling 2s) ----------
  function setConn(s) {
    const pill = $('#connPill');
    pill.className = 'pill ' + (s === 'live' ? 'on' : s === 'retry' ? 'warn' : '');
    $('#connText').textContent = s === 'live' ? 'En linea' : s === 'retry' ? 'Reconectando' : 'Conectando';
  }

  function connectOrders() {
    if (stream) stream.close();
    knownPendingIds = null;
    adjustCallPolling(2000);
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
          const clientList = (active.messages || []).filter((m) => m.sender === 'client');
          const clientMsgs = clientList.length;
          const prevSeen = seenClientMsgCounts.has(active.id) ? seenClientMsgCounts.get(active.id) : 0;
          if (clientMsgs > prevSeen) {
            const lastMsg = clientList[clientList.length - 1];
            MA.playChatSound();
            MA.toast('Mensaje de ' + (active.customerName || 'Cliente') + ': ' + (lastMsg ? lastMsg.text.slice(0, 60) : ''));
            const cbox = $('#riderChatBox');
            if (cbox) {
              cbox.classList.remove('chat-flash');
              void cbox.offsetWidth;
              cbox.classList.add('chat-flash');
            }
          }
          seenClientMsgCounts.set(active.id, clientMsgs);

          // Si el servidor reporta una llamada entrante sonando, disparar poll inmediato
          if (active.activeCall && active.activeCall.state === 'ringing' && active.activeCall.caller === 'client' && callState === 'idle') {
            pollCallSignals();
          }
        } else if (callState !== 'idle') {
          cleanupCall(false);
          closeCallModal();
        }
        renderAll();
      },
      setConn,
      () => MA.api('/api/orders'),
      2000,
      {
        call: (payload) => {
          if (payload && payload.orderId && payload.signal) {
            handleIncomingCallSignal(payload.signal, payload.orderId);
          }
        },
      }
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

  // Tarjeta de chat SIEMPRE VISIBLE debajo del pedido activo (sin perder foco del teclado en polls cada 2s)
  function renderRiderChat(o) {
    const cbox = $('#riderChatBox');
    if (!o) {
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
    const lastMsg = msgs.length ? msgs[msgs.length - 1] : null;

    if (chatRenderedOrderId !== o.id) {
      chatRenderedOrderId = o.id;
      chatLastRenderedCount = -1;
      cbox.innerHTML =
        '<div class="chat-panel chat-always-open">' +
          '<div class="chat-head">' +
            '<strong>' + MA.CHAT_SVG + ' Chat con cliente · ' + MA.esc(o.customerName || 'Cliente') + ' (' + MA.esc(o.id) + ')</strong>' +
            '<span class="chat-live-pill" id="riderChatCountPill">0 mensajes</span>' +
          '</div>' +
          '<div class="chat-preview" id="riderChatPreview" hidden></div>' +
          '<div class="chat-msgs" id="riderChatMsgs"></div>' +
          '<form class="chat-form" id="riderChatForm" autocomplete="off">' +
            '<input id="riderChatInput" placeholder="Escribe un mensaje al cliente..." maxlength="400" required>' +
            '<button class="btn sm primary" type="submit" id="btnSendRiderChat">Enviar</button>' +
          '</form>' +
        '</div>';
    }

    const pill = $('#riderChatCountPill');
    if (pill) {
      pill.textContent = msgs.length + (msgs.length === 1 ? ' mensaje' : ' mensajes');
      pill.classList.toggle('has-msg', msgs.length > 0);
    }

    const prevEl = $('#riderChatPreview');
    if (prevEl) {
      if (lastMsg && lastMsg.sender === 'client') {
        prevEl.hidden = false;
        prevEl.innerHTML = '<strong>Ultimo del cliente (' + MA.esc(MA.fmtTime(lastMsg.at)) + '):</strong> ' + MA.esc(lastMsg.text);
      } else {
        prevEl.hidden = true;
      }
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
          : '<div class="chat-empty">Aun no hay mensajes. Cuando el cliente escriba, aparecera aqui al instante con sonido.</div>';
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
    const statusText = MA.orderStatusLabel(o.status, session.rider.name);
    const stepDef = MA.STEPS.find((s) => s.key === o.status);
    const nextStep = stepDef && stepDef.nextKey ? MA.STEPS.find((s) => s.key === stepDef.nextKey) : null;
    const ready = gpsActive && !!lastFix;
    const items = (o.items || []).map((i) => (i.qty > 1 ? i.qty + ' ' : '') + i.name).join(', ') || 'Pedido sin detalle';

    const lightText = nextStep && (nextStep.key === 'en_route' || nextStep.key === 'arrived');
    const btnHtml = nextStep
      ? '<button class="btn lg step-btn' + (lightText ? ' light-text' : '') + '" style="--sc:' + nextStep.color + '" data-next="' + MA.esc(o.id) + '" data-status="' + nextStep.key + '"' + (ready ? '' : ' disabled') + '>' +
          MA.esc(ready ? stepDef.nextBtn : 'Activa tu GPS para continuar') +
        '</button>' +
        (stepDef.nextHint && ready ? '<div class="step-hint">' + MA.esc(stepDef.nextHint) + '</div>' : '')
      : '';

    const callBtnHtml =
      '<button class="btn lg gold" type="button" data-open-call="' + MA.esc(o.id) + '">' +
        MA.PHONE_SVG + ' Llamar cliente' +
      '</button>';

    box.innerHTML =
      '<div class="sec-head"><h2><svg class="ic" viewBox="0 0 24 24"><path d="M5 12h14M13 5l7 7-7 7"/></svg>Pedido en curso</h2></div>' +
      '<article class="order-card active-order" style="--c:' + stInfo.color + '">' +
        '<div class="oc-top">' +
          '<span class="oc-code">' + MA.esc(o.id) + '</span>' +
          (o.isTest ? '<span class="tag-test">Prueba</span>' : '') +
          '<span class="oc-badge" style="--c:' + stInfo.color + '"><i></i>' + MA.esc(statusText) + '</span>' +
          '<span class="oc-time">' + MA.ago(o.createdAt, now) + '</span>' +
        '</div>' +
        '<div class="oc-items">' + MA.esc(items) + '</div>' +
        '<div class="oc-meta">' +
          (o.address ? '<span class="addr">' + MA.esc(o.address) + '</span>' : '') +
          '<span>' + MA.esc([o.customerName || 'Cliente', o.total != null ? MA.money(o.total) : '', o.payment].filter(Boolean).join(' · ')) + '</span>' +
          (o.phone ? '<span>Tel: ' + MA.esc(o.phone) + '</span>' : '') +
          (o.notes ? '<span>Nota: ' + MA.esc(o.notes) + '</span>' : '') +
        '</div>' +
        MA.renderTimers(o.timestamps, o.status, now) +
        MA.renderTimeline(o.timestamps, o.status) +
        '<div class="oc-actions oc-actions-stack">' + btnHtml + callBtnHtml + '</div>' +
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
      let btnText = 'Aceptar carrera';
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
          '<span class="oc-badge" style="--c:#d9a93a"><i></i>Cocinando · Esperando motorizado</span>' +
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
      MA.toast('Primero activa tu GPS en vivo para aceptar carreras.');
      $('#gpsGate').scrollIntoView({ behavior: 'smooth', block: 'center' });
      startGps();
      return;
    }
    const id = btn.dataset.claim;
    btn.disabled = true;
    try {
      await MA.postJson('/api/orders/' + encodeURIComponent(id) + '/claim', {}, authHeaders());
      $('#pushBanner').classList.remove('show');
      MA.toast('Carrera aceptada (' + id + '). Marca Recogido — Llevando al salir de cocina.');
      if (stream) stream.refresh();
    } catch (err) {
      if (err.status === 401) { clearSession(); showLogin('Tu sesion expiro. Vuelve a iniciar sesion.'); return; }
      MA.toast(err.message || 'No se pudo aceptar la carrera');
      btn.disabled = false;
    }
  });

  $('#activeOrderBox').addEventListener('click', async (e) => {
    const callBtn = e.target.closest('button[data-open-call]');
    if (callBtn) {
      MA.unlockAudio();
      const active = getActiveOrder();
      if (active) openCallModal(active);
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
      MA.toast(nextStatus === 'completed' ? 'Pedido ' + id + ' entregado y cancelado. Quedas disponible.' : 'Estado actualizado: ' + lbl);
      if (stream) stream.refresh();
    } catch (err) {
      if (err.status === 401) { clearSession(); showLogin('Tu sesion expiro. Vuelve a iniciar sesion.'); return; }
      MA.toast(err.message || 'No se pudo actualizar el estado');
      btn.disabled = false;
    }
  });

  $('#riderChatBox').addEventListener('submit', async (e) => {
    const form = e.target.closest('#riderChatForm');
    const active = getActiveOrder();
    if (!form || !active) return;
    e.preventDefault();
    const inp = $('#riderChatInput');
    const btn = $('#btnSendRiderChat');
    const text = (inp && inp.value || '').trim();
    if (!text) return;
    if (btn) btn.disabled = true;
    try {
      const res = await MA.postJson('/api/orders/' + encodeURIComponent(active.id) + '/messages', { text }, authHeaders());
      if (inp) inp.value = '';
      if (res && Array.isArray(res.messages)) {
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

  setInterval(() => { if (session) MA.tickTimers(document, clockSkew); }, 1000);
  setInterval(() => { if (session && gpsActive && lastSentAt) renderGpsUi(); }, 5000);
  window.addEventListener('pagehide', () => releaseWake());
  if (window.L) boot(); else window.addEventListener('load', boot);
})();
