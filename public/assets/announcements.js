/* Avisos del supervisor dentro de las paginas web de Shanghai.
   Mismo diseno que el banner nativo aprobado de los APK (tarjeta clara, logo redondo, linea de tiempo).
   Dentro del APK no se muestra nada: alli el banner nativo ya llega por Firebase.
   Configuracion en la etiqueta <script>: data-audience="chifa|motorizado", data-logo="ruta/al/logo". */
(function () {
  'use strict';
  if (window.__shWebAnnouncements) return;
  window.__shWebAnnouncements = true;

  var script = document.currentScript;
  var audience = (script && script.getAttribute('data-audience')) || 'chifa';
  if (audience !== 'chifa' && audience !== 'motorizado') audience = 'chifa';
  var logoSrc = (script && script.getAttribute('data-logo')) || '';
  var API = 'https://shanghai-motorizadoapp.onrender.com/api/push/announcements?audience=' + audience;

  // ---- No duplicar dentro del APK (WebView) ----
  function inApk() {
    try {
      if (/ShanghaiApp\//i.test(navigator.userAgent || '')) return true;
      if (window.__shBridgeInstalled || window.__SH_APP_ROLE) return true;
      if (window.ShanghaiPush || window.ShanghaiNotify || window.ShanghaiBars || window.ShanghaiRiderApp) return true;
    } catch (e) {}
    return false;
  }
  if (inApk()) return;

  var POLL_MS = 13000;
  var WINDOW_MS = 10 * 60 * 1000;
  var VISIBLE_MS = 6500;
  var SEEN_KEY = 'shanghai:seen-announcements:v1';
  var SEEN_TTL = 24 * 60 * 60 * 1000;

  var chifa = audience === 'chifa';
  var accent = chifa ? '#C8101A' : '#0B6B4A';
  var label = chifa ? 'CHIFA SHANGHAI' : 'SHANGHAI EXPRESS';
  var fallbackName = chifa ? 'Chifa Shanghai' : 'Shanghai Express';

  var queue = [];
  var queued = {};
  var current = null;
  var pollTimer = null;
  var fetching = false;

  // ---- avisos ya vistos (no repetir al recargar) ----
  function readSeen() {
    var out = {};
    try {
      var raw = JSON.parse(localStorage.getItem(SEEN_KEY) || '{}');
      var now = Date.now();
      if (raw && typeof raw === 'object') {
        Object.keys(raw).forEach(function (k) {
          var t = Number(raw[k]);
          if (isFinite(t) && now - t < SEEN_TTL) out[k] = t;
        });
      }
    } catch (e) {}
    return out;
  }
  function markSeen(id) {
    var seen = readSeen();
    seen[id] = Date.now();
    var keys = Object.keys(seen);
    if (keys.length > 60) {
      keys.sort(function (a, b) { return seen[a] - seen[b]; });
      keys.slice(0, keys.length - 60).forEach(function (k) { delete seen[k]; });
    }
    try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen)); } catch (e) {}
  }

  // ---- estilos ----
  function injectStyles() {
    if (document.getElementById('sh-ann-style')) return;
    var css =
      '#sh-ann-host{position:fixed!important;top:0;left:0;right:0;z-index:2147483000!important;display:flex;justify-content:center;pointer-events:none;' +
      'padding:calc(10px + env(safe-area-inset-top,0px)) 12px 0;margin:0;background:none!important;border:0!important;box-shadow:none!important}' +
      '#sh-ann-host *{box-sizing:border-box}' +
      '.sh-ann-card{pointer-events:auto;position:relative;width:100%;max-width:520px;background:#FFFDF9;color:#1D1A17;border:1px solid rgba(0,0,0,.08);' +
      'border-radius:20px;box-shadow:0 14px 34px rgba(0,0,0,.22),0 3px 8px rgba(0,0,0,.10);overflow:hidden;touch-action:pan-y;cursor:grab;' +
      'font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased;' +
      'opacity:0;transform:translateY(-160px);transition:transform .32s cubic-bezier(.2,.8,.2,1),opacity .32s ease;will-change:transform,opacity;-webkit-tap-highlight-color:transparent;user-select:none;-webkit-user-select:none}' +
      '.sh-ann-card.sh-in{opacity:1;transform:translateY(0)}' +
      '.sh-ann-card.sh-drag{transition:none;cursor:grabbing}' +
      '.sh-ann-row{display:flex;align-items:center;padding:12px 14px 13px}' +
      '.sh-ann-logo{flex:0 0 44px;width:44px;height:44px;border-radius:50%;overflow:hidden;margin-right:12px;background:' + (chifa ? '#D90009' : '#0B6B4A') + ';box-shadow:0 0 0 1px rgba(0,0,0,.06)}' +
      '.sh-ann-logo img{display:block;width:100%;height:100%;object-fit:cover;border-radius:50%}' +
      '.sh-ann-texts{flex:1 1 auto;min-width:0;padding-right:22px}' +
      '.sh-ann-meta{display:flex;align-items:center;line-height:1.2}' +
      '.sh-ann-dot{flex:0 0 6px;width:6px;height:6px;border-radius:50%;background:' + accent + ';margin-right:6px}' +
      '.sh-ann-label{font-size:10.5px;font-weight:600;letter-spacing:.10em;color:' + accent + ';text-transform:uppercase;white-space:nowrap}' +
      '.sh-ann-when{font-size:11px;color:#8A8178;white-space:nowrap}' +
      '.sh-ann-title{margin:3px 0 0;font-size:15.5px;font-weight:600;line-height:1.25;color:#1D1A17;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}' +
      '.sh-ann-body{margin:2px 0 0;font-size:13.5px;font-weight:400;line-height:1.38;color:#5B554E;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}' +
      '.sh-ann-close{position:absolute;top:8px;right:8px;width:28px;height:28px;border:0;border-radius:50%;background:transparent;color:#8A8178;display:flex;align-items:center;justify-content:center;padding:0;cursor:pointer;transition:background .15s ease,color .15s ease}' +
      '.sh-ann-close:hover,.sh-ann-close:focus-visible{background:rgba(0,0,0,.06);color:#1D1A17;outline:none}' +
      '.sh-ann-close svg{width:14px;height:14px;display:block}' +
      '.sh-ann-track{height:2.5px;margin:0 18px 7px;background:rgba(0,0,0,.06);border-radius:2px;overflow:hidden}' +
      '.sh-ann-bar{height:100%;width:100%;background:' + accent + ';opacity:.8;transform-origin:left center;transform:scaleX(1);border-radius:2px}' +
      '@media (prefers-reduced-motion:reduce){.sh-ann-card{transition-duration:.01s}}';
    var st = document.createElement('style');
    st.id = 'sh-ann-style';
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  }

  function host() {
    var h = document.getElementById('sh-ann-host');
    if (!h) {
      h = document.createElement('div');
      h.id = 'sh-ann-host';
      document.body.appendChild(h);
    }
    return h;
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function whenText(at) {
    var mins = Math.floor((Date.now() - at) / 60000);
    if (!isFinite(mins) || mins < 1) return 'ahora';
    return 'hace ' + mins + ' min';
  }

  function buildCard(item) {
    var card = el('div', 'sh-ann-card');
    card.setAttribute('role', 'status');
    card.setAttribute('aria-live', 'polite');

    var row = el('div', 'sh-ann-row');
    var logo = el('div', 'sh-ann-logo');
    if (logoSrc) {
      var img = document.createElement('img');
      img.src = logoSrc;
      img.alt = '';
      img.decoding = 'async';
      img.draggable = false;
      logo.appendChild(img);
    }
    row.appendChild(logo);

    var texts = el('div', 'sh-ann-texts');
    var meta = el('div', 'sh-ann-meta');
    meta.appendChild(el('span', 'sh-ann-dot'));
    meta.appendChild(el('span', 'sh-ann-label', label));
    meta.appendChild(el('span', 'sh-ann-when', '\u00a0\u00b7\u00a0' + whenText(item.at)));
    texts.appendChild(meta);
    texts.appendChild(el('div', 'sh-ann-title', (item.title || '').trim() || fallbackName));
    var body = (item.body || '').trim();
    if (body) texts.appendChild(el('div', 'sh-ann-body', body));
    row.appendChild(texts);
    card.appendChild(row);

    var close = el('button', 'sh-ann-close');
    close.type = 'button';
    close.setAttribute('aria-label', 'Cerrar aviso');
    close.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    close.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
    close.addEventListener('click', function (e) {
      e.stopPropagation();
      if (current && current.card === card) dismiss(0);
    });
    card.appendChild(close);

    var track = el('div', 'sh-ann-track');
    var bar = el('div', 'sh-ann-bar');
    track.appendChild(bar);
    card.appendChild(track);
    card._bar = bar;
    return card;
  }

  // ---- tiempo visible y linea restante ----
  function startTimer(state, ms) {
    stopTimer(state);
    state.remaining = ms;
    state.startedAt = Date.now();
    state.hideTimer = setTimeout(function () { if (current === state) dismiss(0); }, ms);
    var bar = state.card._bar;
    var total = VISIBLE_MS;
    var from = Math.max(0, Math.min(1, ms / total));
    bar.style.transition = 'none';
    bar.style.transform = 'scaleX(' + from + ')';
    void bar.offsetWidth;
    bar.style.transition = 'transform ' + ms + 'ms linear';
    bar.style.transform = 'scaleX(0)';
  }
  function stopTimer(state) {
    if (state.hideTimer) { clearTimeout(state.hideTimer); state.hideTimer = null; }
  }
  function pauseTimer(state) {
    if (!state.hideTimer) return;
    stopTimer(state);
    state.remaining = Math.max(800, state.remaining - (Date.now() - state.startedAt));
    var bar = state.card._bar;
    var cs = getComputedStyle(bar).transform;
    bar.style.transition = 'none';
    bar.style.transform = cs && cs !== 'none' ? cs : 'scaleX(0)';
  }

  function showNext() {
    if (current || !queue.length) return;
    if (!document.body) { document.addEventListener('DOMContentLoaded', showNext, { once: true }); return; }
    injectStyles();
    var item = queue.shift();
    delete queued[item.id];
    if (Date.now() - item.at > WINDOW_MS) { showNext(); return; }
    markSeen(item.id);
    var card = buildCard(item);
    host().appendChild(card);
    var state = { card: card, item: item, hideTimer: null, remaining: VISIBLE_MS, startedAt: 0, closing: false };
    current = state;
    attachSwipe(state);
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { if (current === state) card.classList.add('sh-in'); });
    });
    startTimer(state, VISIBLE_MS);
  }

  function dismiss(direction) {
    var state = current;
    if (!state || state.closing) return;
    state.closing = true;
    stopTimer(state);
    var card = state.card;
    card.classList.remove('sh-drag');
    card.style.transition = 'transform .26s cubic-bezier(.2,.8,.2,1), opacity .26s ease';
    if (direction === 0) {
      card.style.transform = 'translateY(' + (-(card.offsetHeight + 60)) + 'px)';
    } else {
      card.style.transform = 'translateX(' + (direction * (card.offsetWidth + 60)) + 'px)';
    }
    card.style.opacity = '0';
    var done = false;
    function remove() {
      if (done) return;
      done = true;
      try { if (card.parentNode) card.parentNode.removeChild(card); } catch (e) {}
      if (current === state) current = null;
      setTimeout(showNext, 180);
    }
    card.addEventListener('transitionend', remove, { once: true });
    setTimeout(remove, 600);
  }

  function attachSwipe(state) {
    var card = state.card;
    var downX = 0, downY = 0, startTx = 0, dragging = false, decided = false, active = false;
    var lastX = 0, lastT = 0, vx = 0, pid = null;

    card.addEventListener('pointerdown', function (e) {
      if (state.closing || (e.button != null && e.button !== 0)) return;
      active = true; dragging = false; decided = false; pid = e.pointerId;
      downX = lastX = e.clientX; downY = e.clientY; startTx = 0;
      lastT = Date.now(); vx = 0;
    });
    card.addEventListener('pointermove', function (e) {
      if (!active || state.closing || e.pointerId !== pid) return;
      var dx = e.clientX - downX, dy = e.clientY - downY;
      if (!decided && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
        decided = true;
        dragging = Math.abs(dx) > Math.abs(dy);
        if (dragging) {
          card.classList.add('sh-drag');
          pauseTimer(state);
          try { card.setPointerCapture(pid); } catch (err) {}
        } else {
          active = false;
        }
      }
      if (dragging) {
        var now = Date.now();
        if (now > lastT) vx = (e.clientX - lastX) / (now - lastT) * 1000;
        lastX = e.clientX; lastT = now;
        var tx = startTx + dx;
        card.style.transform = 'translateX(' + tx + 'px)';
        card.style.opacity = String(Math.max(0.25, 1 - Math.abs(tx) / Math.max(1, card.offsetWidth)));
        if (e.cancelable) e.preventDefault();
      }
    });
    function end(e) {
      if (!active || e.pointerId !== pid) return;
      active = false;
      if (state.closing) return;
      if (dragging) {
        var tx = e.clientX - downX;
        if (e.type === 'pointercancel') tx = parseFloat((card.style.transform.match(/-?[\d.]+/) || [0])[0]) || 0;
        var far = Math.abs(tx) > card.offsetWidth * 0.30;
        var fling = Math.abs(vx) > 900 && Math.abs(tx) > 8 && (vx > 0) === (tx > 0);
        if (e.type !== 'pointercancel' && (far || fling)) {
          dismiss((tx !== 0 ? tx : vx) >= 0 ? 1 : -1);
          return;
        }
        // Volver a su sitio y reiniciar el tiempo visible.
        card.classList.remove('sh-drag');
        card.style.transition = '';
        card.style.transform = '';
        card.style.opacity = '';
        card.classList.add('sh-in');
      }
      dragging = false;
      startTimer(state, VISIBLE_MS);
    }
    card.addEventListener('pointerup', end);
    card.addEventListener('pointercancel', end);
  }

  // ---- consulta al servidor ----
  function accept(list) {
    if (!Array.isArray(list)) return;
    var seen = readSeen();
    var now = Date.now();
    list.slice().sort(function (a, b) { return Number(a.at) - Number(b.at); }).forEach(function (a) {
      if (!a || typeof a !== 'object') return;
      var id = String(a.id != null ? a.id : a.at);
      var at = Number(a.at);
      if (!id || !isFinite(at)) return;
      if (now - at > WINDOW_MS || at - now > 2 * 60 * 1000) return;
      if (a.audience && a.audience !== 'all' && a.audience !== audience) return;
      if (seen[id] || queued[id] || (current && current.item.id === id)) return;
      queued[id] = true;
      queue.push({ id: id, at: at, audience: a.audience || 'all', title: String(a.title || ''), body: String(a.body || '') });
    });
    while (queue.length > 5) { var drop = queue.shift(); delete queued[drop.id]; }
    showNext();
  }

  function riderToken() {
    if (audience !== 'motorizado') return '';
    try {
      var saved = JSON.parse(localStorage.getItem('motorizadoapp:rider:session:v4') || 'null');
      return saved && typeof saved.token === 'string' ? saved.token : '';
    } catch (e) { return ''; }
  }

  var knownRiderToken = riderToken();

  function clearPrivateNotices() {
    var keep = queue.filter(function (item) { return item.audience === 'all'; });
    queue = keep;
    queued = {};
    queue.forEach(function (item) { queued[item.id] = true; });
    if (current && current.item.audience !== 'all') {
      stopTimer(current);
      try { if (current.card.parentNode) current.card.parentNode.removeChild(current.card); } catch (e) {}
      current = null;
    }
  }

  function syncRiderSession() {
    if (audience !== 'motorizado') return false;
    var token = riderToken();
    if (token === knownRiderToken) return false;
    knownRiderToken = token;
    clearPrivateNotices();
    return true;
  }

  function poll() {
    syncRiderSession();
    if (fetching || document.visibilityState === 'hidden') return;
    if (inApk()) { stopPolling(); return; }
    fetching = true;
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var to = ctrl ? setTimeout(function () { ctrl.abort(); }, 20000) : null;
    var headers = {};
    var usedToken = riderToken();
    if (usedToken) headers.Authorization = 'Bearer ' + usedToken;
    fetch(API, { method: 'GET', cache: 'no-store', credentials: 'omit', headers: headers, signal: ctrl ? ctrl.signal : undefined })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        syncRiderSession();
        if (audience === 'motorizado' && usedToken !== riderToken()) return;
        if (j && j.ok) accept(j.announcements);
      })
      .catch(function () {})
      .then(function () {
        fetching = false;
        if (to) clearTimeout(to);
        if (audience === 'motorizado' && usedToken !== riderToken()) poll();
      });
  }

  function startPolling() {
    stopPolling();
    poll();
    pollTimer = setInterval(poll, POLL_MS);
  }
  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') startPolling();
    else stopPolling();
  });
  window.addEventListener('pageshow', function (e) { if (e.persisted) startPolling(); });

  function boot() {
    // El puente del APK se inyecta al terminar de cargar; se revisa otra vez por si acaso.
    if (inApk()) return;
    if (document.visibilityState !== 'hidden') startPolling();
  }
  if (audience === 'motorizado') {
    var refreshRiderSession = function () {
      if (syncRiderSession()) poll();
    };
    window.addEventListener('shanghai:rider-session', refreshRiderSession);
    window.addEventListener('storage', function (e) {
      if (!e.key || e.key === 'motorizadoapp:rider:session:v4') refreshRiderSession();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
