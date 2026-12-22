#!/usr/bin/env node
// motorizadoapp — servidor de seguimiento GPS en vivo para motorizados de Chifa Shanghai.
// Node.js puro, sin dependencias. Uso: node server.js  (PORT=3456 por defecto)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3456;
const HOST = process.env.HOST || '0.0.0.0';
const RIDER_PIN = String(process.env.RIDER_PIN || '').trim();
const SUPERVISOR_PIN = String(process.env.SUPERVISOR_PIN || '').trim();
if (!RIDER_PIN || !SUPERVISOR_PIN) {
  console.error('Faltan las variables de entorno RIDER_PIN y SUPERVISOR_PIN. Defínelas antes de iniciar el servidor.');
  process.exit(1);
}
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'sessions.json');
const ORDERS_FILE = process.env.ORDERS_FILE || path.join(__dirname, 'data', 'orders.json');
const ORDER_STATUSES = ['pendiente', 'tomado', 'recogiendo', 'en_camino', 'llegando', 'entregado', 'cancelado'];
const TRAIL_MAX = 80;
const MAX_SESSIONS = 500;
const STALE_MS = 24 * 60 * 60 * 1000;
const STATUSES = ['disponible', 'recogiendo', 'en_camino', 'llegando', 'entregado'];
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

const sessions = new Map(); // id -> { id, name, status, last, trail, createdAt, updatedAt }
const subscribers = new Map(); // id -> Set<res>
const supervisors = new Set(); // res de paneles de supervisor
const orderSubs = new Set(); // res suscritos a la cola de pedidos
const orders = new Map(); // orderId -> pedido
let orderSeq = 100; // SH-101, SH-102...
let testSeq = 0; // PRUEBA-01...

// ---------- persistencia ----------
let saveTimer = null;
function loadSessions() {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const now = Date.now();
    for (const s of raw) if (s && s.id && now - (s.updatedAt || 0) < STALE_MS) sessions.set(s.id, s);
  } catch (_) {}
}
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify([...sessions.values()]));
      fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
    } catch (_) {}
  }, 1500);
}
function loadOrders() {
  try {
    const raw = JSON.parse(fs.readFileSync(ORDERS_FILE, 'utf8'));
    for (const o of raw.orders || []) if (o && o.id) orders.set(o.id, o);
    orderSeq = Math.max(orderSeq, Number(raw.orderSeq) || 100);
    testSeq = Math.max(testSeq, Number(raw.testSeq) || 0);
  } catch (_) {}
}
let saveOrdersTimer = null;
function scheduleSaveOrders() {
  if (saveOrdersTimer) return;
  saveOrdersTimer = setTimeout(() => {
    saveOrdersTimer = null;
    try {
      fs.mkdirSync(path.dirname(ORDERS_FILE), { recursive: true });
      fs.writeFileSync(ORDERS_FILE + '.tmp', JSON.stringify({ orderSeq, testSeq, orders: [...orders.values()] }));
      fs.renameSync(ORDERS_FILE + '.tmp', ORDERS_FILE);
    } catch (_) {}
  }, 800);
}
function prune() {
  const now = Date.now();
  for (const [id, s] of sessions) if (now - s.updatedAt > STALE_MS) sessions.delete(id);
  if (sessions.size > MAX_SESSIONS) {
    const oldest = [...sessions.values()].sort((a, b) => a.updatedAt - b.updatedAt);
    for (const s of oldest.slice(0, sessions.size - MAX_SESSIONS)) sessions.delete(s.id);
  }
}

// ---------- utilidades ----------
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
  'Access-Control-Max-Age': '86400',
};
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 16 * 1024) { reject(new Error('too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(new Error('bad_json')); } });
    req.on('error', reject);
  });
}
function safeEq(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function pinOk(pin) { return pin !== undefined && pin !== null && safeEq(pin, RIDER_PIN); }
function supPinOk(pin) { return pin !== undefined && pin !== null && pin !== '' && safeEq(pin, SUPERVISOR_PIN); }
function cleanDetail(v, fallback) { if (v === undefined) return fallback || ''; if (typeof v !== 'string') return fallback || ''; return v.replace(/[<>]/g, '').trim().slice(0, 120); }
function num(v) { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; }
function cleanName(v, fallback) { if (typeof v !== 'string') return fallback; const s = v.replace(/[<>]/g, '').trim().slice(0, 40); return s || fallback; }
function normalizeId(v) { if (typeof v !== 'string') return null; const s = v.trim(); return ID_RE.test(s) ? s : null; }
function findSession(id) { for (const [k, s] of sessions) if (k.toLowerCase() === id.toLowerCase()) return s; return null; }

function publicView(s) {
  if (!s) return { ok: true, found: false, id: null, last: null, trail: [], status: null, name: null };
  return {
    ok: true, found: true, id: s.id, name: s.name, status: s.status, last: s.last, trail: s.trail,
    orderDetail: s.orderDetail || '', destination: s.destination || '',
    updatedAt: s.updatedAt, serverTime: Date.now(),
  };
}
function fleetView() {
  const now = Date.now();
  const list = [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt).map((s) => ({
    id: s.id, name: s.name, status: s.status, orderDetail: s.orderDetail || '', destination: s.destination || '',
    last: s.last, trail: s.trail, updatedAt: s.updatedAt, createdAt: s.createdAt,
    ageSec: Math.round((now - s.updatedAt) / 1000),
  }));
  return { ok: true, count: list.length, riders: list, orders: ordersList(), serverTime: now };
}
function broadcastFleet() {
  if (!supervisors.size) return;
  const payload = fleetView();
  for (const res of supervisors) sseSend(res, 'fleet', payload);
}
function sseSend(res, event, data) {
  try { res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'); } catch (_) {}
}
function broadcast(s) {
  const set = subscribers.get(s.id);
  if (!set) return;
  const payload = publicView(s);
  for (const res of set) sseSend(res, 'update', payload);
}
// nota: el aviso a supervisores se hace en broadcastFleet()
function broadcastDeleted(id) {
  broadcastFleet();
  const set = subscribers.get(id);
  if (!set) return;
  for (const res of set) sseSend(res, 'deleted', { ok: true, id, deleted: true });
}

// ---------- estáticos ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};
function serveFile(res, rel, method) {
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('No encontrado'); }
    const ext = path.extname(file).toLowerCase();
    const cache = ext === '.html' ? 'no-cache' : 'public, max-age=3600';
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': cache });
    if (method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

// ---------- pedidos ----------
function cleanText(v, max) { if (typeof v !== 'string' && typeof v !== 'number') return ''; return String(v).replace(/[<>]/g, '').trim().slice(0, max); }
function cleanItems(v) {
  if (typeof v === 'string') return v.trim() ? [{ name: cleanText(v, 80), qty: 1, price: null }] : [];
  if (!Array.isArray(v)) return [];
  return v.slice(0, 40).map((it) => {
    if (typeof it === 'string') return { name: cleanText(it, 80), qty: 1, price: null };
    if (!it || typeof it !== 'object') return null;
    const qty = Math.max(1, Math.min(99, Math.round(num(it.qty) || 1)));
    const price = num(it.price);
    return { name: cleanText(it.name, 80) || 'Producto', qty, price: price !== null && price >= 0 ? +price.toFixed(2) : null };
  }).filter(Boolean);
}
function itemsSummary(items) { return items.map((i) => (i.qty > 1 ? i.qty + ' ' : '') + i.name).join(', ').slice(0, 120); }
function isTestOrder(o) { return !!o && (o.isTest === true || /^PRUEBA/i.test(o.id || '')); }
function nextOrderId(isTest) {
  if (isTest) { do { testSeq++; } while (orders.has('PRUEBA-' + String(testSeq).padStart(2, '0'))); return 'PRUEBA-' + String(testSeq).padStart(2, '0'); }
  do { orderSeq++; } while (orders.has('SH-' + orderSeq));
  return 'SH-' + orderSeq;
}
function orderView(o) {
  const rider = findSession(o.id);
  return { ...o, isTest: isTestOrder(o), rider: rider ? { name: rider.name, status: rider.status, last: rider.last, updatedAt: rider.updatedAt } : null };
}
function ordersList() {
  return [...orders.values()].filter((o) => o.status !== 'cancelado').sort((a, b) => b.createdAt - a.createdAt).slice(0, 200).map(orderView);
}
function broadcastOrders() {
  if (!orderSubs.size) return;
  const payload = { ok: true, orders: ordersList(), serverTime: Date.now() };
  for (const res of orderSubs) sseSend(res, 'orders', payload);
}
function findOrder(id) { if (!id) return null; for (const [k, o] of orders) if (k.toLowerCase() === String(id).toLowerCase()) return o; return null; }
function syncOrderFromRider(s) {
  const o = findOrder(s.id);
  if (!o || !['recogiendo', 'en_camino', 'llegando', 'entregado'].includes(s.status)) return;
  if (o.status !== s.status) { o.status = s.status; o.updatedAt = Date.now(); if (!o.riderName) o.riderName = s.name; scheduleSaveOrders(); broadcastOrders(); }
}

// ---------- rutas API ----------
async function handleApi(req, res, url, pathname) {
  if (pathname === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
    return sendJson(res, 200, { ok: true, riders: sessions.size, sessions: sessions.size, time: new Date().toISOString() });
  }
  if (pathname === '/api/rider/location' && req.method === 'POST') {
    let b; try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'JSON inválido' }); }
    if (!pinOk(b.pin)) return sendJson(res, 401, { ok: false, error: 'PIN incorrecto' });
    const id = normalizeId(b.id);
    if (!id) return sendJson(res, 400, { ok: false, error: 'Código inválido (letras, números, - o _)' });
    const lat = num(b.lat), lng = num(b.lng);
    if (lat === null || lng === null || lat < -90 || lat > 90 || lng < -180 || lng > 180) return sendJson(res, 400, { ok: false, error: 'Coordenadas inválidas' });
    const now = Date.now();
    let s = sessions.get(id) || findSession(id);
    if (!s) { prune(); s = { id, name: 'Motorizado', status: 'disponible', orderDetail: '', destination: '', last: null, trail: [], createdAt: now, updatedAt: now }; sessions.set(id, s); }
    const acc = num(b.accuracy), spd = num(b.speed), hdg = num(b.heading);
    const point = {
      lat: +lat.toFixed(6), lng: +lng.toFixed(6),
      accuracy: acc !== null && acc >= 0 ? Math.round(acc) : null,
      speed: spd !== null && spd >= 0 ? +spd.toFixed(2) : null,
      heading: hdg !== null && hdg >= 0 ? Math.round(hdg) % 360 : null,
      t: now, sim: b.sim === true,
    };
    s.last = point;
    s.name = cleanName(b.name, s.name || 'Motorizado');
    s.orderDetail = cleanDetail(b.orderDetail, s.orderDetail);
    s.destination = cleanDetail(b.destination, s.destination);
    if (typeof b.status === 'string' && STATUSES.includes(b.status)) s.status = b.status;
    const prev = s.trail[s.trail.length - 1];
    if (!prev || Math.abs(prev.lat - point.lat) > 0.00002 || Math.abs(prev.lng - point.lng) > 0.00002) {
      s.trail.push(point);
      if (s.trail.length > TRAIL_MAX) s.trail.splice(0, s.trail.length - TRAIL_MAX);
    }
    s.updatedAt = now;
    scheduleSave();
    syncOrderFromRider(s);
    broadcast(s);
    broadcastFleet();
    return sendJson(res, 200, { ok: true, id: s.id, status: s.status, receivedAt: now, trailLength: s.trail.length });
  }
  if (pathname === '/api/rider/status' && req.method === 'POST') {
    let b; try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'JSON inválido' }); }
    if (!pinOk(b.pin)) return sendJson(res, 401, { ok: false, error: 'PIN incorrecto' });
    const id = normalizeId(b.id);
    if (!id) return sendJson(res, 400, { ok: false, error: 'Código inválido' });
    if (!STATUSES.includes(b.status)) return sendJson(res, 400, { ok: false, error: 'Estado inválido', allowed: STATUSES });
    const now = Date.now();
    let s = sessions.get(id) || findSession(id);
    if (!s) { prune(); s = { id, name: 'Motorizado', status: b.status, orderDetail: '', destination: '', last: null, trail: [], createdAt: now, updatedAt: now }; sessions.set(id, s); }
    s.status = b.status;
    s.name = cleanName(b.name, s.name || 'Motorizado');
    s.orderDetail = cleanDetail(b.orderDetail, s.orderDetail);
    s.destination = cleanDetail(b.destination, s.destination);
    s.updatedAt = now;
    scheduleSave();
    syncOrderFromRider(s);
    broadcast(s);
    broadcastFleet();
    return sendJson(res, 200, { ok: true, id: s.id, status: s.status });
  }
  if (pathname === '/api/rider/live' && req.method === 'GET') {
    const id = normalizeId(url.searchParams.get('id') || 'SH-01');
    if (!id) return sendJson(res, 400, { ok: false, error: 'Código inválido' });
    const s = findSession(id);
    const view = publicView(s);
    if (!s) view.id = id;
    return sendJson(res, 200, view);
  }
  if (pathname === '/api/rider/stream' && req.method === 'GET') {
    const id = normalizeId(url.searchParams.get('id') || 'SH-01');
    if (!id) return sendJson(res, 400, { ok: false, error: 'Código inválido' });
    const s = findSession(id);
    const key = s ? s.id : id;
    res.writeHead(200, {
      ...CORS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n:' + ' '.repeat(2048) + '\n\n'); // relleno inicial para que proxies/túneles no retengan el stream
    const view = publicView(s); if (!s) view.id = id;
    sseSend(res, 'snapshot', view);
    if (!subscribers.has(key)) subscribers.set(key, new Set());
    subscribers.get(key).add(res);
    const hb = setInterval(() => { try { res.write(': ping ' + Date.now() + '\n\n'); } catch (_) {} }, 15000);
    req.on('close', () => { clearInterval(hb); const set = subscribers.get(key); if (set) { set.delete(res); if (!set.size) subscribers.delete(key); } });
    return;
  }
  if (pathname === '/api/rider/session' && req.method === 'DELETE') {
    const id = normalizeId(url.searchParams.get('id'));
    const pin = url.searchParams.get('pin') || req.headers['x-rider-pin'];
    if (!pinOk(pin)) return sendJson(res, 401, { ok: false, error: 'PIN incorrecto' });
    if (!id) return sendJson(res, 400, { ok: false, error: 'Código inválido' });
    const s = findSession(id);
    if (s) { sessions.delete(s.id); broadcastDeleted(s.id); scheduleSave(); }
    return sendJson(res, 200, { ok: true, id: s ? s.id : id, deleted: !!s });
  }
  if (pathname === '/api/supervisor/fleet' && req.method === 'GET') {
    const pin = url.searchParams.get('pin') || req.headers['x-supervisor-pin'];
    if (!supPinOk(pin)) return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
    prune();
    return sendJson(res, 200, fleetView());
  }
  if (pathname === '/api/supervisor/stream' && req.method === 'GET') {
    const pin = url.searchParams.get('pin') || req.headers['x-supervisor-pin'];
    if (!supPinOk(pin)) return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
    res.writeHead(200, {
      ...CORS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n:' + ' '.repeat(2048) + '\n\n'); // relleno inicial para que proxies/túneles no retengan el stream
    sseSend(res, 'fleet', fleetView());
    supervisors.add(res);
    const hb = setInterval(() => { try { res.write(': ping ' + Date.now() + '\n\n'); } catch (_) {} }, 15000);
    req.on('close', () => { clearInterval(hb); supervisors.delete(res); });
    return;
  }
  if (pathname === '/api/orders' && req.method === 'POST') {
    let b; try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'JSON inválido' }); }
    const givenId = typeof b.id === 'string' && b.id.trim() ? normalizeId(b.id) : null;
    if (typeof b.id === 'string' && b.id.trim() && !givenId) return sendJson(res, 400, { ok: false, error: 'Código inválido' });
    const staffPin = b.pin !== undefined ? b.pin : (url.searchParams.get('pin'));
    const isStaff = pinOk(staffPin) || supPinOk(staffPin);
    let isTest = b.isTest === true || b.isTest === 'true' || (givenId && /^PRUEBA/i.test(givenId));
    if (isTest && !isStaff) return sendJson(res, 401, { ok: false, error: 'Los pedidos de prueba requieren PIN' });
    let id = givenId;
    if (id && findOrder(id)) return sendJson(res, 409, { ok: false, error: 'Ya existe un pedido con ese código' });
    if (!id) id = nextOrderId(isTest);
    const items = cleanItems(b.items);
    const total = num(b.total);
    const now = Date.now();
    const o = {
      id, items, total: total !== null && total >= 0 ? +total.toFixed(2) : null,
      customerName: cleanText(b.customerName, 60), address: cleanText(b.address, 160), notes: cleanText(b.notes, 200),
      phone: cleanText(b.phone, 20), payment: cleanText(b.payment, 30),
      isTest: !!isTest, source: cleanText(b.source, 30) || 'web', status: 'pendiente', riderName: '',
      createdAt: now, updatedAt: now,
    };
    if (orders.size > 2000) { const old = [...orders.values()].filter((x) => x.status === 'entregado').sort((a, c) => a.updatedAt - c.updatedAt)[0]; if (old) orders.delete(old.id); }
    orders.set(id, o);
    scheduleSaveOrders();
    broadcastOrders();
    broadcastFleet();
    return sendJson(res, 201, { ok: true, id, order: orderView(o) });
  }
  if (pathname === '/api/orders' && req.method === 'GET') {
    const id = url.searchParams.get('id');
    if (id) { const o = findOrder(normalizeId(id)); if (!o) return sendJson(res, 404, { ok: false, error: 'Pedido no encontrado' }); return sendJson(res, 200, { ok: true, order: orderView(o) }); }
    const list = ordersList();
    return sendJson(res, 200, { ok: true, count: list.length, orders: list, serverTime: Date.now() });
  }
  if (pathname === '/api/orders/stream' && req.method === 'GET') {
    res.writeHead(200, { ...CORS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n:' + ' '.repeat(2048) + '\n\n'); // relleno inicial para que proxies/túneles no retengan el stream
    sseSend(res, 'orders', { ok: true, orders: ordersList(), serverTime: Date.now() });
    orderSubs.add(res);
    const hb = setInterval(() => { try { res.write(': ping ' + Date.now() + '\n\n'); } catch (_) {} }, 15000);
    req.on('close', () => { clearInterval(hb); orderSubs.delete(res); });
    return;
  }
  if (pathname === '/api/orders/assign' && req.method === 'POST') {
    let b; try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'JSON inválido' }); }
    if (!(pinOk(b.pin) || supPinOk(b.pin))) return sendJson(res, 401, { ok: false, error: 'PIN incorrecto' });
    const o = findOrder(normalizeId(b.orderId || b.id));
    if (!o) return sendJson(res, 404, { ok: false, error: 'Pedido no encontrado' });
    const st = typeof b.status === 'string' && ORDER_STATUSES.includes(b.status) ? b.status : 'tomado';
    o.status = st;
    o.riderName = cleanName(b.riderName || b.name, o.riderName || '');
    o.updatedAt = Date.now();
    scheduleSaveOrders();
    broadcastOrders();
    broadcastFleet();
    return sendJson(res, 200, { ok: true, order: orderView(o) });
  }
  if (pathname === '/api/orders/tests' && req.method === 'DELETE') {
    const pin = url.searchParams.get('pin') || req.headers['x-supervisor-pin'];
    if (!supPinOk(pin)) return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
    // Regla estricta: solo se borran pedidos marcados explícitamente como prueba (isTest === true o código PRUEBA-..).
    const removed = [];
    for (const [k, o] of orders) if (o.isTest === true || /^PRUEBA-/i.test(o.id)) { orders.delete(k); removed.push(o.id); }
    const removedSessions = [];
    for (const id of removed) { const s = findSession(id); if (s) { sessions.delete(s.id); broadcastDeleted(s.id); removedSessions.push(s.id); } }
    scheduleSaveOrders(); scheduleSave();
    broadcastOrders();
    broadcastFleet();
    return sendJson(res, 200, { ok: true, removed, removedSessions });
  }
  return sendJson(res, 404, { ok: false, error: 'Ruta no encontrada' });
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (_) { res.writeHead(400); return res.end(); }
  let pathname = url.pathname;
  try { pathname = decodeURIComponent(pathname); } catch (_) {}
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (pathname === '/health' || pathname.startsWith('/api/')) {
    try { return await handleApi(req, res, url, pathname); } catch (e) { return sendJson(res, 500, { ok: false, error: 'Error interno' }); }
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  if (pathname === '/' || pathname === '/index.html' || pathname === '/motorizado' || pathname === '/motorizado/') return serveFile(res, 'index.html', req.method);
  if (pathname === '/supervisor' || pathname === '/supervisor/' || pathname === '/supervisor.html') return serveFile(res, 'supervisor.html', req.method);
  if (pathname === '/mapa' || pathname === '/mapa/' || pathname === '/mapa.html' || /^\/mapa\/[^/]+$/.test(pathname)) return serveFile(res, 'mapa.html', req.method);
  return serveFile(res, pathname, req.method);
});
server.keepAliveTimeout = 65000;
server.headersTimeout = 70000;

loadSessions();
loadOrders();
server.listen(PORT, HOST, () => {
  console.log('[motorizadoapp] escuchando en http://' + HOST + ':' + PORT + '  (panel: /  mapa: /mapa?id=SH-01)');
});
function shutdown() { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
