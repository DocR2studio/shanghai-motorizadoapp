/* Utilidades compartidas de motorizadoapp */
(function () {
  const STORE = [-13.6349, -72.8803];

  const RIDER_STATE = {
    offline:   { label: 'Sin GPS',       color: '#6b7280' },
    available: { label: 'Disponible',    color: '#22c55e' },
    accepted:  { label: 'Aceptado',      color: '#f59e0b' },
    en_route:  { label: 'En camino',     color: '#3b82f6' },
    arrived:   { label: 'En el destino', color: '#a855f7' },
  };

  const ORDER_STATUS = {
    pendiente:  { label: 'Pendiente',              color: '#d9a93a' },
    accepted:   { label: 'Aceptado',               color: '#f59e0b' },
    en_route:   { label: 'En camino',              color: '#3b82f6' },
    arrived:    { label: 'En el destino',          color: '#a855f7' },
    completed:  { label: 'Cancelado / Entregado',  color: '#22c55e' },
    cancelado:  { label: 'Cancelado',              color: '#6b7280' },
    // Compatibilidad legacy (/mapa)
    disponible: { label: 'Disponible',             color: '#22c55e' },
    recogiendo: { label: 'Aceptado',               color: '#f59e0b' },
    en_camino:  { label: 'En camino',              color: '#3b82f6' },
    llegando:   { label: 'En el destino',          color: '#a855f7' },
    entregado:  { label: 'Cancelado / Entregado',  color: '#22c55e' },
  };

  const STEPS = [
    { key: 'accepted',  tsKey: 'acceptedAt',  short: 'Aceptado',              nextBtn: 'Marcar: En camino a dejarlo',   nextKey: 'en_route',  color: '#f59e0b' },
    { key: 'en_route',  tsKey: 'enRouteAt',   short: 'En camino',             nextBtn: 'Marcar: En el destino',         nextKey: 'arrived',   color: '#3b82f6' },
    { key: 'arrived',   tsKey: 'arrivedAt',   short: 'En el destino',         nextBtn: 'Marcar: Cancelado / Entregado', nextKey: 'completed', color: '#a855f7' },
    { key: 'completed', tsKey: 'completedAt', short: 'Cancelado / Entregado', nextBtn: null,                            nextKey: null,        color: '#22c55e' },
  ];

  const MOTO_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.5 18.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm13 0a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M5.5 15.5h4l2.2-4.2H8.4M9.5 15.5l3.3-5.8h2.6l1.6 3.1 1.5 2.7M14.2 7.2h2.6M11.7 11.3h4.2l1.6-1.9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const STORE_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 10.5 5.5 5h13L20 10.5M4 10.5c0 1.4 1.1 2.5 2.5 2.5S9 11.9 9 10.5c0 1.4 1.1 2.5 2.5 2.5s2.5-1.1 2.5-2.5c0 1.4 1.1 2.5 2.5 2.5s2.5-1.1 2.5-2.5M5.5 13v6h13v-6M10 19v-3.5h4V19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  const st = (s) => ORDER_STATUS[s] || RIDER_STATE[s] || RIDER_STATE.offline;
  const riderSt = (s) => RIDER_STATE[s] || RIDER_STATE.offline;
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const kmh = (mps) => (mps === null || mps === undefined || !isFinite(mps) ? null : Math.max(0, mps * 3.6));

  function fmtTime(ts) {
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleTimeString('es-PE', { hour: 'numeric', minute: '2-digit', hour12: true });
    } catch (_) {
      const d = new Date(ts);
      const h = d.getHours();
      return (h % 12 || 12) + ':' + String(d.getMinutes()).padStart(2, '0') + ' ' + (h < 12 ? 'a. m.' : 'p. m.');
    }
  }

  function ago(ts, now) {
    if (!ts) return 'sin senal';
    const s = Math.max(0, Math.round(((now || Date.now()) - ts) / 1000));
    if (s < 3) return 'ahora mismo';
    if (s < 60) return 'hace ' + s + ' s';
    const m = Math.floor(s / 60);
    if (m < 60) return 'hace ' + m + ' min';
    return 'hace ' + Math.floor(m / 60) + ' h';
  }

  function money(n) {
    if (n === null || n === undefined || !isFinite(Number(n))) return '';
    return 'S/ ' + Number(n).toFixed(2);
  }

  function toast(msg) {
    let t = document.getElementById('toast');
    if (!t) { t = document.createElement('div'); t.id = 'toast'; t.className = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
    t.textContent = msg; t.classList.add('show');
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 3000);
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (_) {}
    try { const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.appendChild(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove(); return ok; } catch (_) { return false; }
  }

  // Sonido suave de notificacion con Web Audio API (sin archivos externos)
  let audioCtx = null;
  function unlockAudio() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch (_) {}
  }
  function playAlertSound() {
    try {
      unlockAudio();
      if (!audioCtx) return;
      const now = audioCtx.currentTime;
      const notes = [659.25, 880]; // Mi5 -> La5 suave
      notes.forEach((freq, idx) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + idx * 0.14);
        gain.gain.setValueAtTime(0.0001, now + idx * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.14, now + idx * 0.14 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.14 + 0.24);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(now + idx * 0.14);
        osc.stop(now + idx * 0.14 + 0.26);
      });
    } catch (_) {}
    try { if (navigator.vibrate) navigator.vibrate([200, 100, 200]); } catch (_) {}
  }

  function makeMap(el, opts) {
    const map = L.map(el, Object.assign({ zoomControl: true, attributionControl: true }, opts || {})).setView(STORE, 16);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, className: 'tiles-dark', attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(map);
    return map;
  }

  function storeMarker(map) {
    const icon = L.divIcon({ className: 'place-marker', html: '<div class="place" style="color:#f3d98a">' + STORE_SVG + '</div>', iconSize: [38, 38], iconAnchor: [19, 36] });
    return L.marker(STORE, { icon, zIndexOffset: -100 }).addTo(map).bindTooltip('Chifa Shanghai · Av. Nunez 203', { direction: 'top', offset: [0, -34] });
  }

  function motoIcon(color, label, heading, pulse) {
    const arrow = heading !== null && heading !== undefined ? '<span class="arrow" style="transform:rotate(' + heading + 'deg)"></span>' : '';
    const lab = label ? '<span class="mlabel">' + esc(label) + '</span>' : '';
    const html = '<div class="moto' + (pulse ? ' pulse' : '') + '" style="--c:' + color + '"><span class="ring"></span><span class="dot">' + MOTO_SVG + '</span>' + arrow + lab + '</div>';
    return L.divIcon({ className: 'moto-marker', html, iconSize: [44, 44], iconAnchor: [22, 22] });
  }

  function glide(marker, to, ms) {
    const from = marker.getLatLng();
    if (!from || (Math.abs(from.lat - to[0]) < 1e-6 && Math.abs(from.lng - to[1]) < 1e-6)) { marker.setLatLng(to); return; }
    if (marker._anim) cancelAnimationFrame(marker._anim);
    const start = performance.now(), dur = ms || 900;
    function step(now) {
      const k = Math.min(1, (now - start) / dur), e = 1 - Math.pow(1 - k, 3);
      marker.setLatLng([from.lat + (to[0] - from.lat) * e, from.lng + (to[1] - from.lng) * e]);
      if (k < 1) marker._anim = requestAnimationFrame(step);
    }
    marker._anim = requestAnimationFrame(step);
  }

  async function api(url, opts) {
    const r = await fetch(url, Object.assign({ cache: 'no-store' }, opts || {}));
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(d.error || 'Error HTTP ' + r.status);
      err.status = r.status;
      err.code = d.code || null;
      err.data = d;
      throw err;
    }
    return d;
  }

  function postJson(url, body, headers) {
    return api(url, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
      body: JSON.stringify(body || {}),
    });
  }

  // SSE + polling simultaneo cada pollMs (2s por defecto) para sincronizacion infalible
  function liveStream(streamUrl, events, onData, onState, pollFn, pollMs) {
    let es = null, poll = null, closed = false, sseLive = false;
    function runPoll() {
      if (closed || !pollFn) return;
      pollFn().then((d) => {
        if (!closed && d) {
          onData(d);
          if (!sseLive && onState) onState('live');
        }
      }).catch(() => {
        if (!closed && !sseLive && onState) onState('retry');
      });
    }
    if (pollFn) {
      runPoll();
      poll = setInterval(runPoll, pollMs || 2000);
    }
    try {
      es = new EventSource(streamUrl);
      es.onopen = () => { sseLive = true; if (onState) onState('live'); };
      es.onerror = () => { sseLive = false; if (onState) onState('retry'); };
      events.forEach((ev) => es.addEventListener(ev, (e) => {
        if (closed) return;
        sseLive = true;
        if (onState) onState('live');
        try { onData(JSON.parse(e.data)); } catch (_) {}
      }));
    } catch (_) {}
    return {
      close() { closed = true; if (es) es.close(); if (poll) clearInterval(poll); },
      refresh() { runPoll(); },
    };
  }

  function renderTimeline(timestamps, currentStatus) {
    const ts = timestamps || {};
    const curIdx = STEPS.findIndex((s) => s.key === currentStatus);
    return '<div class="timeline">' + STEPS.map((step, idx) => {
      const done = curIdx >= idx && curIdx !== -1;
      const active = curIdx === idx;
      const timeStr = fmtTime(ts[step.tsKey]);
      return '<div class="tl-step' + (done ? ' done' : '') + (active ? ' active' : '') + '" style="--sc:' + step.color + '">' +
        '<span class="tl-dot"></span>' +
        '<span class="tl-label">' + esc(step.short) + '</span>' +
        '<span class="tl-time">' + (timeStr ? esc(timeStr) : '--:--') + '</span>' +
      '</div>';
    }).join('') + '</div>';
  }


  const CHAT_SVG = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 11a8.5 8.5 0 0 1-8.5 8.5H4l-2 2V11a8.5 8.5 0 1 1 19 0Z"/><path d="M8 10h8M8 14h5"/></svg>';

  function playChatSound() {
    try {
      unlockAudio();
      if (!audioCtx) return;
      const now = audioCtx.currentTime;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(784, now);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.11, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.2);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.22);
    } catch (_) {}
    try { if (navigator.vibrate) navigator.vibrate([80]); } catch (_) {}
  }

  function patchJson(url, body, headers) {
    return api(url, {
      method: 'PATCH',
      headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
      body: JSON.stringify(body || {}),
    });
  }

  function fmtDuration(ms) {
    if (ms === null || ms === undefined || !isFinite(ms) || ms < 0) return '00:00';
    const totalSec = Math.floor(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? (h + ':' + pad(m) + ':' + pad(s)) : (pad(m) + ':' + pad(s));
  }

  function computeStageTimers(timestamps, status, nowMs) {
    const ts = timestamps || {};
    const now = nowMs || Date.now();
    const createdAt = ts.createdAt ? Number(ts.createdAt) : null;
    const acceptedAt = ts.acceptedAt ? Number(ts.acceptedAt) : null;
    const enRouteAt = ts.enRouteAt ? Number(ts.enRouteAt) : null;
    const arrivedAt = ts.arrivedAt ? Number(ts.arrivedAt) : null;
    const completedAt = ts.completedAt ? Number(ts.completedAt) : null;
    const isFinished = status === 'completed' || status === 'cancelado';

    function stage(key, label, start, end, activeStatus) {
      if (!start) return { key, label, state: 'idle', start: null, end: null, ms: 0 };
      if (end) return { key, label, state: 'done', start, end, ms: Math.max(0, end - start) };
      if (status === activeStatus && !isFinished) return { key, label, state: 'running', start, end: null, ms: Math.max(0, now - start) };
      if (isFinished && completedAt) return { key, label, state: 'done', start, end: completedAt, ms: Math.max(0, completedAt - start) };
      return { key, label, state: 'running', start, end: null, ms: Math.max(0, now - start) };
    }

    const stages = [
      stage('elaborando', 'Elaborando', createdAt, acceptedAt, 'pendiente'),
      stage('recibido',   'Recibido',   acceptedAt, enRouteAt, 'accepted'),
      stage('llevando',   'Llevando',   enRouteAt,  arrivedAt, 'en_route'),
      stage('espera',     'En espera',  arrivedAt,  completedAt, 'arrived'),
    ];
    const total = createdAt
      ? (completedAt
          ? { key: 'total', label: 'Total', state: 'done', start: createdAt, end: completedAt, ms: Math.max(0, completedAt - createdAt) }
          : { key: 'total', label: 'Total', state: isFinished ? 'done' : 'running', start: createdAt, end: null, ms: Math.max(0, now - createdAt) })
      : { key: 'total', label: 'Total', state: 'idle', start: null, end: null, ms: 0 };

    return { stages, total };
  }

  function renderTimers(timestamps, status, nowMs) {
    const t = computeStageTimers(timestamps, status, nowMs);
    const cell = (item, extraCls) =>
      '<div class="tm-cell ' + item.state + (extraCls ? ' ' + extraCls : '') + '">' +
        '<span class="tm-lbl">' + esc(item.label) + '</span>' +
        '<span class="tm-val" data-tm-state="' + item.state + '" data-tm-start="' + (item.start || '') + '" data-tm-end="' + (item.end || '') + '">' +
          (item.state === 'idle' ? '00:00' : fmtDuration(item.ms)) +
        '</span>' +
      '</div>';
    return '<div class="timers-box">' +
      t.stages.map((s) => cell(s, '')).join('') +
      cell(t.total, 'tm-total') +
    '</div>';
  }

  function tickTimers(root, clockSkewMs) {
    const now = Date.now() + (clockSkewMs || 0);
    const nodes = (root || document).querySelectorAll('.tm-val[data-tm-state="running"]');
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      const start = Number(el.getAttribute('data-tm-start'));
      if (start) el.textContent = fmtDuration(Math.max(0, now - start));
    }
  }

  window.MA = {
    STORE, RIDER_STATE, ORDER_STATUS, STEPS, MOTO_SVG, STORE_SVG, CHAT_SVG,
    st, riderSt, esc, kmh, ago, fmtTime, money, toast, copyText,
    unlockAudio, playAlertSound, playChatSound, makeMap, storeMarker, motoIcon, glide,
    api, postJson, patchJson, liveStream, renderTimeline,
    fmtDuration, computeStageTimers, renderTimers, tickTimers,
  };
})();
