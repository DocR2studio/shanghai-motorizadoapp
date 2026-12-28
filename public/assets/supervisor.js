/* Consola de Supervisor · Chifa Shanghai */
(() => {
  const $ = (s) => document.querySelector(s);
  const KEY = 'motorizadoapp:supervisor:pin:v4';

  let pin = '';
  let map = null;
  let stream = null;
  let fleet = { riders: [], orders: [] };
  let activeTab = 'orders';
  let fitted = false;
  let clockSkew = 0;
  const markers = new Map();
  const trails = new Map();
  const openChats = new Set();
  let editingRiderId = null;

  function supHeaders() {
    return { 'X-Supervisor-Pin': pin };
  }

  function showLogin(msg) {
    $('#login').hidden = false;
    $('#app').hidden = true;
    const e = $('#loginErr');
    if (msg) { e.textContent = msg; e.classList.add('show'); }
    else e.classList.remove('show');
  }

  function showApp() {
    $('#login').hidden = true;
    $('#app').hidden = false;
    initMap();
    applyTabLayout();
    connect();
    loadClientes();
    loadPushStatus();
  }

  // ---------- Login / Logout ----------
  $('#loginForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const p = $('#supPin').value.trim();
    if (!p) return;
    try {
      await MA.api('/api/supervisor/fleet', { headers: { 'X-Supervisor-Pin': p } });
      pin = p;
      try { sessionStorage.setItem(KEY, p); } catch (_) {}
      $('#supPin').value = '';
      showApp();
    } catch (err) {
      showLogin(err.status === 401 ? 'PIN de supervisor incorrecto.' : 'No se pudo conectar con el servidor.');
    }
  });

  $('#btnLogout').addEventListener('click', () => {
    // Cierre explicito: desvincula este equipo de las notificaciones de supervisor (solo dentro del APK).
    try { if (window.ShanghaiPush && typeof window.ShanghaiPush.logout === 'function') window.ShanghaiPush.logout(); } catch (_) {}
    try { sessionStorage.removeItem(KEY); } catch (_) {}
    if (stream) { stream.close(); stream = null; }
    pin = '';
    showLogin('');
  });

  // ---------- Pestanas ----------
  function applyTabLayout() {
    const isDesktop = window.innerWidth >= 900;
    document.querySelectorAll('.sup-tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === activeTab);
    });
    if (isDesktop) {
      $('#paneMap').hidden = false;
      $('#paneSide').hidden = false;
      const sideTab = activeTab === 'map' ? 'orders' : activeTab;
      $('#secOrders').hidden = sideTab !== 'orders';
      $('#secRiders').hidden = sideTab !== 'riders';
      $('#secClientes').hidden = sideTab !== 'clientes';
      $('#secNotificaciones').hidden = sideTab !== 'notificaciones';
    } else {
      $('#paneMap').hidden = activeTab !== 'map';
      $('#paneSide').hidden = activeTab === 'map';
      $('#secOrders').hidden = activeTab !== 'orders';
      $('#secRiders').hidden = activeTab !== 'riders';
      $('#secClientes').hidden = activeTab !== 'clientes';
      $('#secNotificaciones').hidden = activeTab !== 'notificaciones';
    }
    if (map && !$('#paneMap').hidden) setTimeout(() => map.invalidateSize(), 120);
  }

  document.querySelector('.sup-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('.sup-tab');
    if (!b) return;
    activeTab = b.dataset.tab;
    applyTabLayout();
    if (activeTab === 'notificaciones') loadPushStatus();
  });
  window.addEventListener('resize', applyTabLayout);

  // ---------- Mapa ----------
  function initMap() {
    if (map) { setTimeout(() => map.invalidateSize(), 120); return; }
    map = MA.makeMap('map', { zoomControl: true });
    MA.storeMarker(map);
    setTimeout(() => map.invalidateSize(), 250);
  }

  function renderMap() {
    if (!map) return;
    const seen = new Set();
    const pts = [];
    for (const r of fleet.riders) {
      if (!r.last) continue;
      seen.add(r.id);
      const ll = [r.last.lat, r.last.lng];
      const color = r.color || '#6b7280';
      const label = r.name + (r.currentOrder ? ' · ' + r.currentOrder.id : '');
      const icon = MA.motoIcon(color, label, r.last.heading, r.gpsActive);
      let m = markers.get(r.id);
      if (!m) {
        m = L.marker(ll, { icon, zIndexOffset: 500 }).addTo(map);
        m.bindTooltip(r.name + ' · ' + r.stateLabel, { direction: 'top', offset: [0, -24] });
        markers.set(r.id, m);
      } else {
        MA.glide(m, ll, 1000);
        m.setIcon(icon);
        m.setTooltipContent(r.name + ' · ' + r.stateLabel + (r.currentOrder ? ' (' + r.currentOrder.id + ')' : ''));
      }
      let t = trails.get(r.id);
      const latlngs = (r.trail || []).map((p) => [p.lat, p.lng]);
      if (!t) {
        t = L.polyline(latlngs, { color, weight: 3.5, opacity: 0.72 }).addTo(map);
        trails.set(r.id, t);
      } else {
        t.setLatLngs(latlngs);
        t.setStyle({ color });
      }
      pts.push(ll);
    }
    for (const [id, m] of markers) {
      if (!seen.has(id)) {
        map.removeLayer(m);
        markers.delete(id);
        const t = trails.get(id);
        if (t) { map.removeLayer(t); trails.delete(id); }
      }
    }
    if (!fitted && pts.length) {
      fitted = true;
      map.fitBounds(L.latLngBounds([MA.STORE, ...pts]).pad(0.25), { maxZoom: 17 });
    }
  }

  // ---------- Conexion SSE + Polling 2s ----------
  function setConn(s) {
    $('#conn').className = 'pill ' + (s === 'live' ? 'on' : s === 'retry' ? 'warn' : '');
    $('#connText').textContent = s === 'live' ? 'En vivo' : s === 'retry' ? 'Reconectando' : 'Conectando';
  }

  function connect() {
    if (stream) stream.close();
    stream = MA.liveStream(
      '/api/supervisor/stream?pin=' + encodeURIComponent(pin),
      ['fleet'],
      apply,
      setConn,
      () => MA.api('/api/supervisor/fleet', { headers: supHeaders() }).catch((err) => {
        if (err.status === 401) {
          try { sessionStorage.removeItem(KEY); } catch (_) {}
          showLogin('Sesion de supervisor invalida.');
        }
        throw err;
      }),
      2000
    );
  }

  function apply(d) {
    if (!d || !d.ok) return;
    fleet = { riders: d.riders || [], orders: d.orders || [] };
    if (d.serverTime) clockSkew = d.serverTime - Date.now();
    renderHeader();
    renderMap();
    renderOrders();
    if (!editingRiderId) renderRiders();
  }

  function renderHeader() {
    const online = fleet.riders.filter((r) => r.gpsActive).length;
    const pending = fleet.orders.filter((o) => o.status === 'pendiente').length;
    $('#kpiOnline').className = 'pill ' + (online > 0 ? 'on' : '');
    $('#kpiOnlineTxt').textContent = online + ' GPS';
    $('#tabOrdersCnt').textContent = fleet.orders.length;
    $('#tabRidersCnt').textContent = fleet.riders.length;
    $('#ordersPendingBadge').textContent = pending + (pending === 1 ? ' pendiente' : ' pendientes');
    $('#ridersSummaryBadge').textContent = online + ' con GPS / ' + fleet.riders.length + ' total';
  }

  // ---------- Render Pedidos ----------
  function renderOrders() {
    const el = $('#ordersList');
    if (!fleet.orders.length) {
      el.innerHTML = '<div class="empty">No hay pedidos todavía. Los pedidos de Shanghai Express o los agregados aquí aparecerán en vivo.</div>';
      return;
    }
    const now = Date.now() + clockSkew;
    el.innerHTML = fleet.orders.map((o) => {
      const info = MA.st(o.status);
      const items = (o.items || []).map((i) => (i.qty > 1 ? i.qty + ' ' : '') + i.name).join(', ') || 'Sin detalle';
      const assigned = o.assignedRiderName || o.riderName || '';
      const riderObj = fleet.riders.find((r) => (o.assignedRiderId && r.id === o.assignedRiderId) || (assigned && r.name.toLowerCase() === assigned.toLowerCase()));
      const riderColor = riderObj ? riderObj.color : info.color;

      return '<article class="order-card" style="--c:' + info.color + '">' +
        '<div class="oc-top">' +
          '<span class="oc-code">' + MA.esc(o.id) + '</span>' +
          (o.isTest ? '<span class="tag-test">Prueba</span>' : '') +
          '<span class="oc-badge" style="--c:' + info.color + '"><i></i>' + MA.esc(MA.orderStatusLabel(o.status, assigned)) + '</span>' +
          '<span class="oc-time">' + MA.ago(o.createdAt, now) + '</span>' +
        '</div>' +
        '<div class="oc-items">' + MA.esc(items) + '</div>' +
        '<div class="oc-meta">' +
          (o.address ? '<span class="addr">' + MA.esc(o.address) + '</span>' : '') +
          '<span>' + MA.esc([o.customerName || 'Cliente', o.phone || '', o.total != null ? MA.money(o.total) : '', o.payment || ''].filter(Boolean).join(' · ')) + '</span>' +
        '</div>' +
        (assigned
          ? '<div class="oc-rider" style="--rc:' + riderColor + '"><i></i>Motorizado: ' + MA.esc(assigned) + (o.timestamps && o.timestamps.acceptedAt ? ' · ' + MA.fmtTime(o.timestamps.acceptedAt) : '') + '</div>'
          : '<div class="oc-rider" style="--rc:#6b7280"><i></i>Sin motorizado asignado</div>') +
        MA.renderTimers(o.timestamps, o.status, now) +
        MA.renderTimeline(o.timestamps, o.status) +
        '<div class="oc-actions">' +
          '<a class="btn sm gold" href="/mapa?id=' + encodeURIComponent(o.id) + '" target="_blank" rel="noopener">Abrir mapa</a>' +
          ((o.messages && o.messages.length)
            ? '<button class="btn sm ghost" type="button" data-sup-chat="' + MA.esc(o.id) + '">' + MA.CHAT_SVG + ' Chat (' + o.messages.length + ')</button>'
            : '') +
        '</div>' +
        ((o.messages && o.messages.length && openChats.has(o.id))
          ? '<div class="sup-chat-log">' +
              '<div class="sup-chat-title">Conversacion cliente - motorizado (solo lectura)</div>' +
              o.messages.map((m) =>
                '<div class="sup-chat-row ' + (m.sender === 'rider' ? 'from-rider' : 'from-client') + '">' +
                  '<span class="scr-who">' + MA.esc((m.sender === 'rider' ? 'Motorizado' : 'Cliente') + ' · ' + (m.senderName || '')) + '</span>' +
                  '<span class="scr-time">' + MA.esc(MA.fmtTime(m.at)) + '</span>' +
                  '<div class="scr-txt">' + MA.esc(m.text) + '</div>' +
                '</div>'
              ).join('') +
            '</div>'
          : '') +
      '</article>';
    }).join('');
  }

  // ---------- Render Motorizados ----------
  function renderRiders() {
    const el = $('#ridersList');
    if (!fleet.riders.length) {
      el.innerHTML = '<div class="empty">Aun no hay motorizados creados. Crea el primer perfil arriba con su Nombre y PIN.</div>';
      return;
    }
    const now = Date.now() + clockSkew;
    el.innerHTML = fleet.riders.map((r) => {
      const color = r.color || '#6b7280';
      const gpsInfo = r.gpsActive && r.last
        ? 'GPS activo' + (r.last.accuracy != null ? ' · ±' + r.last.accuracy + ' m' : '') + (r.lastGpsAt ? ' · ' + MA.ago(r.lastGpsAt, now) : '')
        : 'GPS apagado / sin senal';
      const phoneText = r.phone ? ('Tel: ' + r.phone) : 'Sin telefono (agregalo para Llamar en Express)';
      const extra = [r.plate ? ('Moto: ' + r.plate) : '', phoneText].filter(Boolean).join(' · ');
      const curOrderHtml = r.currentOrder
        ? '<div class="rc-order">Pedido en curso: <strong>' + MA.esc(r.currentOrder.id) + '</strong> · ' + MA.esc(MA.st(r.currentOrder.status).label) + (r.currentOrder.address ? ' · ' + MA.esc(r.currentOrder.address) : '') + '</div>'
        : '';
      const isEditing = editingRiderId === r.id;
      const editFormHtml = isEditing
        ? '<form class="rider-edit-form grid2" data-save-rider="' + MA.esc(r.id) + '" autocomplete="off">' +
            '<label class="f">Telefono<input name="phone" type="tel" inputmode="tel" value="' + MA.esc(r.phone || '') + '" placeholder="Ej. 987654321" maxlength="20"></label>' +
            '<label class="f">Moto / Placa<input name="plate" value="' + MA.esc(r.plate || '') + '" placeholder="Opcional" maxlength="24"></label>' +
            '<label class="f">Nuevo PIN (opcional)<input name="pin" inputmode="numeric" placeholder="Dejar vacio para mantener" maxlength="20"></label>' +
            '<div class="row-btns" style="align-items:flex-end">' +
              '<button class="btn sm primary" type="submit">Guardar</button>' +
              '<button class="btn sm ghost" type="button" data-cancel-edit="1">Cancelar</button>' +
            '</div>' +
          '</form>'
        : '';

      return '<article class="rider-card" style="--c:' + color + '">' +
        '<div class="rc-head">' +
          '<div class="rc-av">' + MA.MOTO_SVG + '</div>' +
          '<div class="rc-info">' +
            '<div class="rc-name">' +
              MA.esc(r.name) +
              '<span class="oc-badge" style="--c:' + color + '"><i></i>' + MA.esc(r.stateLabel || 'Sin GPS') + '</span>' +
            '</div>' +
            '<div class="rc-sub">' + MA.esc(gpsInfo) + ' · ' + MA.esc(extra) + '</div>' +
          '</div>' +
        '</div>' +
        curOrderHtml +
        '<div class="rc-acts">' +
          (r.pin ? '<span class="rc-pin">PIN: ' + MA.esc(r.pin) + '</span>' : '') +
          (r.pin ? '<button class="btn sm ghost" type="button" data-copy-pin="' + MA.esc(r.pin) + '">Copiar PIN</button>' : '') +
          (r.isProfile ? '<button class="btn sm ghost" type="button" data-edit-rider="' + MA.esc(r.id) + '">' + (isEditing ? 'Editando' : 'Editar datos') + '</button>' : '') +
          (r.last ? '<button class="btn sm gold" type="button" data-focus="' + MA.esc(r.id) + '">Ver en mapa</button>' : '') +
          (r.isProfile ? '<button class="btn sm danger" type="button" data-del-rider="' + MA.esc(r.id) + '" data-rider-name="' + MA.esc(r.name) + '">Eliminar</button>' : '') +
        '</div>' +
        editFormHtml +
      '</article>';
    }).join('');
  }

  // ---------- Acciones: Crear/Eliminar Motorizado ----------
  $('#riderForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const errBox = $('#riderFormErr');
    errBox.classList.remove('show');
    const name = $('#rName').value.trim();
    const riderPin = $('#rPin').value.trim();
    const phone = $('#rPhone').value.trim();
    const plate = $('#rPlate').value.trim();
    const btn = $('#btnCreateRider');
    btn.disabled = true;
    try {
      await MA.postJson('/api/supervisor/riders', { name, pin: riderPin, phone, plate }, supHeaders());
      $('#rName').value = '';
      $('#rPin').value = '';
      $('#rPhone').value = '';
      $('#rPlate').value = '';
      MA.toast('Motorizado ' + name + ' creado');
      if (stream) stream.refresh();
    } catch (err) {
      errBox.textContent = err.message || 'No se pudo crear el motorizado';
      errBox.classList.add('show');
    } finally {
      btn.disabled = false;
    }
  });

  $('#ordersList').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-sup-chat]');
    if (!btn) return;
    const id = btn.dataset.supChat;
    if (openChats.has(id)) openChats.delete(id);
    else openChats.add(id);
    renderOrders();
  });

  $('#ridersList').addEventListener('submit', async (e) => {
    const form = e.target.closest('form[data-save-rider]');
    if (!form) return;
    e.preventDefault();
    const id = form.dataset.saveRider;
    const fd = new FormData(form);
    const body = {
      phone: String(fd.get('phone') || '').trim(),
      plate: String(fd.get('plate') || '').trim(),
    };
    const nextPin = String(fd.get('pin') || '').trim();
    if (nextPin) body.pin = nextPin;
    try {
      await MA.patchJson('/api/supervisor/riders/' + encodeURIComponent(id), body, supHeaders());
      editingRiderId = null;
      MA.toast('Datos del motorizado actualizados');
      if (stream) stream.refresh();
    } catch (err) {
      MA.toast(err.message || 'No se pudieron actualizar los datos');
    }
  });

  $('#ridersList').addEventListener('click', async (e) => {
    const editBtn = e.target.closest('button[data-edit-rider]');
    if (editBtn) {
      editingRiderId = editingRiderId === editBtn.dataset.editRider ? null : editBtn.dataset.editRider;
      renderRiders();
      return;
    }
    if (e.target.closest('button[data-cancel-edit]')) {
      editingRiderId = null;
      renderRiders();
      return;
    }
    const cp = e.target.closest('button[data-copy-pin]');
    if (cp) {
      const ok = await MA.copyText(cp.dataset.copyPin);
      MA.toast(ok ? 'PIN copiado' : 'No se pudo copiar');
      return;
    }
    const foc = e.target.closest('button[data-focus]');
    if (foc) {
      const r = fleet.riders.find((x) => x.id === foc.dataset.focus);
      if (r && r.last && map) {
        if (window.innerWidth < 900) { activeTab = 'map'; applyTabLayout(); }
        setTimeout(() => map.setView([r.last.lat, r.last.lng], 17), 160);
      }
      return;
    }
    const del = e.target.closest('button[data-del-rider]');
    if (del) {
      const id = del.dataset.delRider;
      const nm = del.dataset.riderName || 'este motorizado';
      if (!confirm('Eliminar el perfil de ' + nm + '?')) return;
      del.disabled = true;
      try {
        await MA.api('/api/supervisor/riders/' + encodeURIComponent(id), { method: 'DELETE', headers: supHeaders() });
        MA.toast('Perfil eliminado');
        if (stream) stream.refresh();
      } catch (err) {
        MA.toast(err.message || 'No se pudo eliminar');
        del.disabled = false;
      }
    }
  });

  // ---------- Agregar pedido real desde Supervisor ----------
  function showOrderFormMsg(text, ok) {
    const el = $('#orderFormMsg');
    if (!el) return;
    el.hidden = !text;
    el.textContent = text || '';
    el.classList.toggle('ok', !!ok);
    el.classList.toggle('bad', !ok && !!text);
  }

  if ($('#orderForm')) {
    $('#orderForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const customerName = $('#oCustomer').value.trim();
      const phone = $('#oPhone').value.trim();
      const address = $('#oAddress').value.trim();
      const items = $('#oItems').value.trim();
      if (!customerName || !phone || !address || !items) {
        showOrderFormMsg('Completa cliente, teléfono, dirección y detalle del pedido.', false);
        return;
      }
      const btn = $('#btnCreateOrder');
      if (btn) btn.disabled = true;
      showOrderFormMsg('', false);
      try {
        const d = await MA.postJson('/api/supervisor/orders', {
          customerName, phone, address, items,
        }, supHeaders());
        $('#oCustomer').value = '';
        $('#oPhone').value = '';
        $('#oAddress').value = '';
        $('#oItems').value = '';
        showOrderFormMsg('Pedido ' + d.id + ' creado.', true);
        MA.toast('Pedido ' + d.id + ' creado');
        if (stream) stream.refresh();
      } catch (err) {
        showOrderFormMsg(err.message || 'No se pudo crear el pedido.', false);
        MA.toast(err.message || 'No se pudo crear el pedido');
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  }


  // ---------- Clientes: registro y verificacion ----------
  let clientes = { pending: [], customers: [] };
  let clientesTimer = null;
  const cliEsc = (s) => MA.esc(String(s == null ? '' : s));
  function hora12(ts) {
    try { return new Date(ts).toLocaleString('es-PE', { timeZone: 'America/Lima', day: '2-digit', month: '2-digit', hour: 'numeric', minute: '2-digit', hour12: true }); } catch (_) { return ''; }
  }
  function horaSolo(ts) {
    try { return new Date(ts).toLocaleTimeString('es-PE', { timeZone: 'America/Lima', hour: 'numeric', minute: '2-digit', hour12: true }); } catch (_) { return ''; }
  }
  function renderClientes() {
    const pend = $('#cliPending'), list = $('#cliApproved');
    if (!pend || !list) return;
    const cnt = $('#tabClientesCnt'); if (cnt) cnt.textContent = String(clientes.pending.filter((r) => !r.expired && !r.locked).length);
    const badge = $('#cliPendingBadge'); if (badge) badge.textContent = clientes.pending.length + (clientes.pending.length === 1 ? ' solicitud' : ' solicitudes');
    const badge2 = $('#cliApprovedBadge'); if (badge2) badge2.textContent = clientes.customers.length + (clientes.customers.length === 1 ? ' cliente' : ' clientes');
    // No repintar mientras el supervisor selecciona texto de un mensaje
    const ae = document.activeElement;
    if (ae && ae.classList && ae.classList.contains('cli-msg') && pend.contains(ae)) return;
    pend.innerHTML = clientes.pending.length ? clientes.pending.map((r) => {
      const estado = r.locked ? '<span class="cli-expired">Bloqueada por intentos fallidos</span>' : r.expired ? '<span class="cli-expired">Código vencido</span>' : 'Vence ' + cliEsc(horaSolo(r.expiresAt));
      return '<article class="cli-card" data-req="' + cliEsc(r.id) + '">' +
        '<div class="cli-top"><div><div class="cli-name">' + cliEsc(r.name) + '</div><div class="cli-sub">+51 ' + cliEsc(r.phone) + ' · ' + cliEsc(hora12(r.createdAt)) + (r.returning ? ' · Cliente registrado, nuevo equipo' : '') + '</div></div><span class="cli-ref">' + cliEsc(r.userLabel) + '</span></div>' +
        '<div class="cli-code"><small>Código de verificación</small><b>' + cliEsc(r.code) + '</b></div>' +
        '<textarea class="cli-msg" readonly aria-label="Mensaje para el cliente">' + cliEsc(r.message) + '</textarea>' +
        '<div class="cli-meta">' + estado + (r.attempts ? ' · Intentos fallidos: ' + Number(r.attempts) : '') + '</div>' +
        '<div class="cli-acts">' +
          '<button class="btn gold sm" type="button" data-cli="copy"><svg class="ic" viewBox="0 0 24 24"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>Copiar mensaje</button>' +
          '<a class="btn ghost sm" href="' + cliEsc(r.waCustomerUrl) + '" target="_blank" rel="noopener">Enviar por WhatsApp</a>' +
          '<button class="btn danger sm" type="button" data-cli="reject">Rechazar</button>' +
        '</div></article>';
    }).join('') : '<div class="empty">No hay solicitudes de registro pendientes.</div>';
    list.innerHTML = clientes.customers.length ? clientes.customers.map((c) =>
      '<article class="cli-card approved" data-cli-id="' + cliEsc(c.id) + '">' +
      '<div class="cli-top"><div><div class="cli-name">' + cliEsc(c.name) + '</div><div class="cli-sub">+51 ' + cliEsc(c.phone) + ' · Registrado ' + cliEsc(hora12(c.createdAt)) + '</div></div><span class="cli-ref">' + cliEsc(c.userLabel) + '</span></div>' +
      '<div class="cli-acts"><button class="btn danger sm" type="button" data-cli="remove">Eliminar cliente</button></div></article>').join('') : '<div class="empty">Todavía no hay clientes verificados.</div>';
  }
  async function loadClientes() {
    if (!pin) return;
    try {
      const d = await MA.api('/api/supervisor/customers', { headers: supHeaders() });
      clientes = { pending: d.pending || [], customers: d.customers || [] };
      renderClientes();
    } catch (_) {}
  }
  async function copyText(text, el) {
    try { await navigator.clipboard.writeText(text); return true; } catch (_) {}
    try { el.focus(); el.select(); return document.execCommand('copy'); } catch (_) { return false; }
  }
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-cli]');
    if (!b) return;
    const act = b.dataset.cli;
    try {
      if (act === 'copy') {
        const card = b.closest('.cli-card'); const ta = card.querySelector('.cli-msg');
        const okr = await copyText(ta.value, ta);
        MA.toast(okr ? 'Mensaje copiado' : 'No se pudo copiar. Mantén pulsado el mensaje para copiarlo.');
      } else if (act === 'reject') {
        const id = b.closest('.cli-card').dataset.req;
        if (!confirm('¿Rechazar esta solicitud de registro?')) return;
        await MA.api('/api/supervisor/customers/requests/' + encodeURIComponent(id) + '/reject', { method: 'POST', headers: supHeaders() });
        MA.toast('Solicitud rechazada'); await loadClientes();
      } else if (act === 'remove') {
        const id = b.closest('.cli-card').dataset.cliId;
        if (!confirm('¿Eliminar este cliente? Se cerrará su sesión y deberá verificarse de nuevo.')) return;
        await MA.api('/api/supervisor/customers/' + encodeURIComponent(id), { method: 'DELETE', headers: supHeaders() });
        MA.toast('Cliente eliminado'); await loadClientes();
      }
    } catch (err) { MA.toast(err.message || 'No se pudo completar la acción'); }
  });


  // ---------- Notificaciones Push (Firebase) ----------
  let pushState = { configured: false, counts: { all: 0, chifa: 0, motorizado: 0, supervisor: 0 }, history: [] };
  const AUD_LABELS = { all: 'todos los dispositivos', chifa: 'clientes de Chifa Shanghai', motorizado: 'motorizados', supervisor: 'supervisor' };
  let pushBusy = false;

  function selectedAudience() {
    const el = document.querySelector('input[name="pushAudience"]:checked');
    return el ? el.value : 'all';
  }

  function showPushFeedback(msg, isOk) {
    const el = $('#pushFeedback');
    if (!el) return;
    if (!msg) { el.textContent = ''; el.classList.remove('show', 'ok'); return; }
    el.textContent = msg;
    el.classList.add('show');
    el.classList.toggle('ok', !!isOk);
  }

  function renderPush() {
    const pill = $('#pushStatusPill');
    const warn = $('#pushUnconfigured');
    const btn = $('#btnPushPrepare');
    const cnt = pushState.counts || { all: 0, chifa: 0, motorizado: 0, supervisor: 0 };
    if (pill) {
      pill.textContent = pushState.configured ? 'Firebase activo' : 'Sin configurar';
      pill.classList.toggle('push-ok', !!pushState.configured);
      pill.classList.toggle('push-off', !pushState.configured);
    }
    if (warn) warn.hidden = !!pushState.configured;
    if (btn) btn.disabled = !pushState.configured || pushBusy;
    if ($('#tabPushCnt')) $('#tabPushCnt').textContent = String(cnt.all || 0);
    if ($('#pushCntAll')) $('#pushCntAll').textContent = String(cnt.all || 0);
    if ($('#pushCntChifa')) $('#pushCntChifa').textContent = String(cnt.chifa || 0);
    if ($('#pushCntMoto')) $('#pushCntMoto').textContent = String(cnt.motorizado || 0);
    if ($('#pushCntSup')) $('#pushCntSup').textContent = String(cnt.supervisor || 0);

    const hist = pushState.history || [];
    if ($('#pushHistBadge')) $('#pushHistBadge').textContent = hist.length + (hist.length === 1 ? ' envío' : ' envíos');
    const list = $('#pushHistory');
    if (list) {
      list.innerHTML = hist.length ? hist.map((h) =>
        '<article class="push-hist-item">' +
          '<div class="push-hist-top"><strong>' + cliEsc(h.title) + '</strong><span>' + cliEsc(hora12(h.at)) + '</span></div>' +
          '<p>' + cliEsc(h.body) + '</p>' +
          '<div class="push-hist-meta">Audiencia: ' + cliEsc(AUD_LABELS[h.audience] || h.audience) + ' · Enviados: ' + Number(h.sent || 0) + '/' + Number(h.targeted || 0) + '</div>' +
        '</article>'
      ).join('') : '<div class="empty">Todavía no se han enviado notificaciones masivas.</div>';
    }
  }

  async function loadPushStatus() {
    if (!pin) return;
    try {
      const d = await MA.api('/api/supervisor/push/status', { headers: supHeaders() });
      pushState = {
        configured: !!d.configured,
        counts: d.counts || { all: 0, chifa: 0, motorizado: 0, supervisor: 0 },
        history: d.history || [],
      };
      renderPush();
    } catch (_) {}
  }

  if ($('#pushTitle')) {
    $('#pushTitle').addEventListener('input', () => {
      if ($('#pushTitleLen')) $('#pushTitleLen').textContent = $('#pushTitle').value.length + '/80';
    });
  }
  if ($('#pushBody')) {
    $('#pushBody').addEventListener('input', () => {
      if ($('#pushBodyLen')) $('#pushBodyLen').textContent = $('#pushBody').value.length + '/300';
    });
  }
  if ($('#btnPushRefresh')) {
    $('#btnPushRefresh').addEventListener('click', () => { loadPushStatus(); MA.toast('Dispositivos actualizados'); });
  }
  if ($('#pushForm')) {
    $('#pushForm').addEventListener('submit', (ev) => {
      ev.preventDefault();
      showPushFeedback('', false);
      if (!pushState.configured) {
        showPushFeedback('Push todavía no está configurado en el servidor.', false);
        return;
      }
      const title = $('#pushTitle').value.trim();
      const body = $('#pushBody').value.trim();
      if (!title || !body) {
        showPushFeedback('Completa el título y el mensaje.', false);
        return;
      }
      const aud = selectedAudience();
      const n = (pushState.counts && pushState.counts[aud]) || 0;
      $('#pushConfirmText').textContent = 'Se enviará "' + title + '" a ' + n + (n === 1 ? ' dispositivo' : ' dispositivos') + ' (' + (AUD_LABELS[aud] || aud) + '). ¿Confirmas el envío?';
      $('#pushConfirmBox').hidden = false;
      $('#pushSubmitRow').hidden = true;
    });
  }
  if ($('#btnPushCancel')) {
    $('#btnPushCancel').addEventListener('click', () => {
      $('#pushConfirmBox').hidden = true;
      $('#pushSubmitRow').hidden = false;
    });
  }
  if ($('#btnPushConfirmSend')) {
    $('#btnPushConfirmSend').addEventListener('click', async () => {
      if (pushBusy) return;
      const title = $('#pushTitle').value.trim();
      const body = $('#pushBody').value.trim();
      const audience = selectedAudience();
      pushBusy = true;
      $('#btnPushConfirmSend').disabled = true;
      showPushFeedback('', false);
      try {
        const d = await MA.postJson('/api/supervisor/push/broadcast', { title, body, audience }, supHeaders());
        $('#pushTitle').value = '';
        $('#pushBody').value = '';
        if ($('#pushTitleLen')) $('#pushTitleLen').textContent = '0/80';
        if ($('#pushBodyLen')) $('#pushBodyLen').textContent = '0/300';
        $('#pushConfirmBox').hidden = true;
        $('#pushSubmitRow').hidden = false;
        showPushFeedback('Notificación enviada a ' + d.sent + ' de ' + d.targeted + ' dispositivos.', true);
        MA.toast('Notificación enviada');
        await loadPushStatus();
      } catch (err) {
        $('#pushConfirmBox').hidden = true;
        $('#pushSubmitRow').hidden = false;
        showPushFeedback(err.message || 'No se pudo enviar la notificación.', false);
      } finally {
        pushBusy = false;
        $('#btnPushConfirmSend').disabled = false;
        renderPush();
      }
    });
  }

  // ---------- Arranque ----------
  async function boot() {
    let saved = '';
    try { saved = sessionStorage.getItem(KEY) || ''; } catch (_) {}
    if (saved) {
      try {
        await MA.api('/api/supervisor/fleet', { headers: { 'X-Supervisor-Pin': saved } });
        pin = saved;
        showApp();
        return;
      } catch (_) {
        try { sessionStorage.removeItem(KEY); } catch (_) {}
      }
    }
    showLogin('');
  }

  setInterval(() => { if (pin) MA.tickTimers(document, clockSkew); }, 1000);
  setInterval(loadClientes, 5000);

  if (window.L) boot(); else window.addEventListener('load', boot);
})();
