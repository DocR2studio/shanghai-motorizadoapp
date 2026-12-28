#!/usr/bin/env node
// motorizadoapp — servidor de seguimiento GPS y despacho en vivo para Chifa Shanghai.
// Node.js puro, sin dependencias externas. Uso: node server.js (PORT=3456 por defecto)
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
  console.error('Faltan las variables de entorno RIDER_PIN y SUPERVISOR_PIN. Definelas antes de iniciar el servidor.');
  process.exit(1);
}

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'sessions.json');
const ORDERS_FILE = process.env.ORDERS_FILE || path.join(__dirname, 'data', 'orders.json');
const RIDERS_FILE = process.env.RIDERS_FILE || path.join(__dirname, 'data', 'riders.json');

const TRAIL_MAX = 80;
const MAX_MESSAGES_PER_ORDER = 100;
const MAX_SESSIONS = 500;
const STALE_MS = 24 * 60 * 60 * 1000;
const GPS_FRESH_MS = 90 * 1000; // 90s sin latido => GPS se considera inactivo
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

// Estados canonicos de 4 pasos + colores dinamicos de motorizado
const STEP_ORDER = ['accepted', 'en_route', 'arrived', 'completed'];
const ORDER_STATUSES = ['pendiente', 'accepted', 'en_route', 'arrived', 'completed', 'cancelado'];
const STEP_TO_EXPRESS = {
  pendiente: 'disponible',
  accepted: 'recogiendo',
  en_route: 'en_camino',
  arrived: 'llegando',
  completed: 'entregado',
  available: 'disponible',
  offline: 'disponible',
};
const LEGACY_TO_STEP = {
  tomado: 'accepted',
  recogiendo: 'accepted',
  picking_up: 'accepted',
  accepted: 'accepted',
  en_camino: 'en_route',
  en_route: 'en_route',
  llegando: 'arrived',
  arrived: 'arrived',
  entregado: 'completed',
  completed: 'completed',
};
const RIDER_STATES = {
  offline: { label: 'Sin GPS', color: '#6b7280' },
  available: { label: 'Disponible', color: '#22c55e' },
  accepted: { label: 'Aceptado', color: '#f59e0b' },
  en_route: { label: 'En camino', color: '#3b82f6' },
  arrived: { label: 'En el destino', color: '#a855f7' },
};

const sessions = new Map(); // orderId -> { id, name, status (express), stepStatus, last, trail, orderDetail, destination, createdAt, updatedAt }
const riderProfiles = new Map(); // profileId -> { id, name, pin, phone, plate, active, createdAt }
const riderTokens = new Map(); // token -> { token, riderId, name, plate, phone, isProfile, createdAt, lastSeenAt }
const riderLive = new Map(); // riderId -> { riderId, name, plate, phone, isProfile, gpsActive, last, trail, currentOrderId, updatedAt, lastGpsAt }

const subscribers = new Map(); // orderId -> Set<res>
const supervisors = new Set(); // Set<res>
const orderSubs = new Set(); // Set<res>
const orders = new Map(); // orderId -> pedido
let orderSeq = 100;
let testSeq = 0;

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
  }, 1000);
}

let saveOrdersTimer = null;
function loadOrders() {
  try {
    const raw = JSON.parse(fs.readFileSync(ORDERS_FILE, 'utf8'));
    for (const o of raw.orders || []) {
      if (!o || !o.id) continue;
      if (LEGACY_TO_STEP[o.status]) o.status = LEGACY_TO_STEP[o.status];
      if (!o.timestamps) {
        o.timestamps = {
          createdAt: o.createdAt || Date.now(),
          acceptedAt: o.claimedAt || null,
          enRouteAt: null,
          arrivedAt: null,
          completedAt: null,
        };
      }
      if (!o.assignedRiderName && o.riderName) o.assignedRiderName = o.riderName;
      if (!Array.isArray(o.messages)) o.messages = [];
      o.createdAt = Number(o.createdAt) || Number(o.timestamps.createdAt) || Date.now();
      o.timestamps = {
        createdAt: Number(o.timestamps.createdAt) || o.createdAt,
        acceptedAt: o.timestamps.acceptedAt ? Number(o.timestamps.acceptedAt) : null,
        enRouteAt: o.timestamps.enRouteAt ? Number(o.timestamps.enRouteAt) : null,
        arrivedAt: o.timestamps.arrivedAt ? Number(o.timestamps.arrivedAt) : null,
        completedAt: o.timestamps.completedAt ? Number(o.timestamps.completedAt) : null,
      };
      orders.set(o.id, o);
    }
    orderSeq = Math.max(orderSeq, Number(raw.orderSeq) || 100);
    testSeq = Math.max(testSeq, Number(raw.testSeq) || 0);
  } catch (_) {}
}
function scheduleSaveOrders() {
  if (saveOrdersTimer) return;
  saveOrdersTimer = setTimeout(() => {
    saveOrdersTimer = null;
    try {
      fs.mkdirSync(path.dirname(ORDERS_FILE), { recursive: true });
      fs.writeFileSync(ORDERS_FILE + '.tmp', JSON.stringify({ orderSeq, testSeq, orders: [...orders.values()] }));
      fs.renameSync(ORDERS_FILE + '.tmp', ORDERS_FILE);
    } catch (_) {}
  }, 600);
}

// Perfiles de motorizados: almacenamiento durable (repo privado GitHub) o archivo local solo en pruebas.
let riderStore = null;
function getRiderStore() {
  if (!riderStore) riderStore = require('./customers').createRiderStore({ env: process.env, baseDir: __dirname, customersStore: customers.store });
  return riderStore;
}
let ridersLoaded = false;
let riderChain = Promise.resolve();
function riderStoreKind() { return getRiderStore().kind; }
async function loadRiders() {
  try {
    const raw = await getRiderStore().load();
    if (raw !== undefined) {
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.riders)) throw new Error('Formato inesperado en los perfiles guardados');
      riderProfiles.clear();
      for (const r of raw.riders) if (r && r.id && r.name && r.pin) riderProfiles.set(r.id, r);
    }
    ridersLoaded = true;
    console.log('[motorizados] almacenamiento: ' + getRiderStore().kind + ' · perfiles: ' + riderProfiles.size);
  } catch (e) {
    // Una carga fallida nunca escribe ni borra lo guardado.
    ridersLoaded = false;
    console.error('[motorizados] no se pudieron cargar los perfiles; no se guardara nada hasta lograr cargarlos');
  }
  return ridersLoaded;
}
function snapshotRiders() { return new Map([...riderProfiles].map(([k, v]) => [k, Object.assign({}, v)])); }
function restoreRiders(before) { riderProfiles.clear(); for (const [k, v] of before) riderProfiles.set(k, v); }
// Guarda los perfiles actuales. Si falla, restaura el estado anterior en memoria y lanza error.
async function persistRiders(before) {
  if (!ridersLoaded) {
    restoreRiders(before);
    await loadRiders();
    throw new Error('No se pudo acceder al almacenamiento de motorizados; intenta de nuevo');
  }
  const run = riderChain.then(() => getRiderStore().save({ riders: [...riderProfiles.values()] }));
  riderChain = run.catch(() => {});
  try { await run; }
  catch (e) { restoreRiders(before); throw e; }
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
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With, X-Supervisor-Pin, X-Rider-Token, X-Rider-Pin, X-Request-Secret',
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
    req.on('data', (c) => { size += c.length; if (size > 64 * 1024) { reject(new Error('too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(new Error('bad_json')); } });
    req.on('error', reject);
  });
}
function safeEq(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function masterRiderPinOk(pin) { return pin !== undefined && pin !== null && String(pin).trim() !== '' && safeEq(String(pin).trim(), RIDER_PIN); }
function supPinOk(pin) { return pin !== undefined && pin !== null && String(pin).trim() !== '' && safeEq(String(pin).trim(), SUPERVISOR_PIN); }
function getSupPin(req, url, body) {
  if (body && body.pin !== undefined && body.pin !== null && String(body.pin).trim()) return String(body.pin).trim();
  const h = req.headers['x-supervisor-pin'];
  if (h) return String(h).trim();
  const q = url.searchParams.get('pin');
  if (q) return String(q).trim();
  return '';
}
function num(v) { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; }
function cleanText(v, max) { if (typeof v !== 'string' && typeof v !== 'number') return ''; return String(v).replace(/[<>]/g, '').trim().slice(0, max); }
function cleanName(v, fallback) { const s = cleanText(v, 40); return s || (fallback || ''); }
function cleanDetail(v, fallback) { if (v === undefined) return fallback || ''; return cleanText(v, 160) || (fallback || ''); }
function normalizeId(v) { if (typeof v !== 'string') return null; const s = v.trim().replace(/^#+/, ''); return ID_RE.test(s) ? s : null; }
function slugify(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'rider'; }

function findSession(id) { if (!id) return null; for (const [k, s] of sessions) if (k.toLowerCase() === String(id).toLowerCase()) return s; return null; }
function findOrder(id) { if (!id) return null; for (const [k, o] of orders) if (k.toLowerCase() === String(id).toLowerCase()) return o; return null; }
function findProfileByName(name) {
  const target = cleanName(name, '').toLowerCase();
  if (!target) return null;
  for (const p of riderProfiles.values()) if (p.name.toLowerCase() === target) return p;
  return null;
}

function getOrCreateLive(info) {
  let live = riderLive.get(info.riderId);
  const now = Date.now();
  if (!live) {
    live = {
      riderId: info.riderId,
      name: info.name,
      plate: info.plate || '',
      phone: info.phone || '',
      isProfile: !!info.isProfile,
      gpsActive: false,
      last: null,
      trail: [],
      currentOrderId: null,
      updatedAt: now,
      lastGpsAt: 0,
    };
    riderLive.set(info.riderId, live);
  } else {
    live.name = info.name || live.name;
    if (info.plate !== undefined) live.plate = info.plate;
    if (info.phone !== undefined) live.phone = info.phone;
  }
  return live;
}

function activeOrderForRider(riderId, riderName) {
  let found = null;
  for (const o of orders.values()) {
    if (!['accepted', 'en_route', 'arrived'].includes(o.status)) continue;
    const matchId = riderId && o.assignedRiderId && o.assignedRiderId === riderId;
    const matchName = !o.assignedRiderId && riderName && o.assignedRiderName && o.assignedRiderName.toLowerCase() === riderName.toLowerCase();
    if (matchId || matchName) {
      if (!found || o.updatedAt > found.updatedAt) found = o;
    }
  }
  return found;
}

function isGpsLive(live, now) {
  const t = now || Date.now();
  return !!(live && live.gpsActive && live.last && live.lastGpsAt && (t - live.lastGpsAt) <= GPS_FRESH_MS);
}

function computeRiderState(live, currentOrder, now) {
  const gpsOn = isGpsLive(live, now);
  if (!gpsOn) return { state: 'offline', ...RIDER_STATES.offline, gpsActive: false };
  if (currentOrder && ['accepted', 'en_route', 'arrived'].includes(currentOrder.status)) {
    const info = RIDER_STATES[currentOrder.status] || RIDER_STATES.available;
    return { state: currentOrder.status, ...info, gpsActive: true };
  }
  return { state: 'available', ...RIDER_STATES.available, gpsActive: true };
}

function extractToken(req, url, body) {
  const auth = req.headers['authorization'];
  if (auth && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  if (req.headers['x-rider-token']) return String(req.headers['x-rider-token']).trim();
  if (body && typeof body.token === 'string' && body.token.trim()) return body.token.trim();
  const q = url.searchParams.get('token');
  if (q) return q.trim();
  return '';
}

function authRider(req, url, body) {
  const token = extractToken(req, url, body);
  if (token) {
    const sess = riderTokens.get(token);
    if (!sess) return null;
    if (sess.isProfile && !riderProfiles.has(sess.riderId)) {
      riderTokens.delete(token);
      return null;
    }
    sess.lastSeenAt = Date.now();
    return sess;
  }
  // Fallback por nombre + PIN o PIN maestro (compatibilidad con llamadas directas)
  const pin = body && body.pin !== undefined ? String(body.pin).trim() : (url.searchParams.get('pin') || req.headers['x-rider-pin'] || '');
  if (!pin) return null;
  const name = cleanName(body && (body.riderName || body.name), '');
  if (name) {
    const prof = findProfileByName(name);
    if (prof && prof.active !== false && (safeEq(pin, prof.pin) || masterRiderPinOk(pin))) {
      return { riderId: prof.id, name: prof.name, plate: prof.plate || '', phone: prof.phone || '', isProfile: true };
    }
  }
  if (masterRiderPinOk(pin)) {
    const fallbackName = name || 'Motorizado';
    return { riderId: 'master-' + slugify(fallbackName), name: fallbackName, plate: '', phone: '', isProfile: false };
  }
  return null;
}

// ---------- vistas y SSE ----------
function sseSend(res, event, data) {
  try { res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'); } catch (_) {}
}

function formatPublicPoint(p) {
  if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lng)) return null;
  const acc = p.accuracy !== undefined ? p.accuracy : (p.acc !== undefined ? p.acc : null);
  const spd = p.speed !== undefined ? p.speed : (p.spd !== undefined ? p.spd : null);
  return {
    lat: p.lat,
    lng: p.lng,
    acc,
    spd,
    accuracy: acc,
    speed: spd,
    heading: p.heading !== undefined ? p.heading : null,
    t: p.t || Date.now(),
  };
}

function resolveRiderProfile(o) {
  if (!o) return null;
  if (o.assignedRiderId && riderProfiles.has(o.assignedRiderId)) {
    return riderProfiles.get(o.assignedRiderId);
  }
  const rName = o.assignedRiderName || o.riderName || '';
  if (rName) return findProfileByName(rName);
  return null;
}

function normalizeTimestamps(o) {
  const createdAt = Number((o && o.timestamps && o.timestamps.createdAt) || (o && o.createdAt)) || Date.now();
  const ts = (o && o.timestamps) || {};
  return {
    createdAt,
    acceptedAt: ts.acceptedAt ? Number(ts.acceptedAt) : (o && o.claimedAt ? Number(o.claimedAt) : null),
    enRouteAt: ts.enRouteAt ? Number(ts.enRouteAt) : null,
    arrivedAt: ts.arrivedAt ? Number(ts.arrivedAt) : null,
    completedAt: ts.completedAt ? Number(ts.completedAt) : null,
  };
}

function orderMessagesList(o) {
  return Array.isArray(o && o.messages) ? o.messages : [];
}

// ---------- Senalizacion ligera en memoria para llamadas de voz WebRTC ----------
const orderCalls = new Map(); // orderId -> { seq, state, callId, caller, callerName, startedAt, connectedAt, updatedAt, signals }
const CALL_RING_TIMEOUT_MS = 60 * 1000;
const MAX_CALL_SIGNALS = 120;

function getOrderCall(orderId) {
  let c = orderCalls.get(orderId);
  const now = Date.now();
  if (!c) {
    c = { seq: 0, state: 'idle', callId: null, caller: null, callerName: '', startedAt: null, connectedAt: null, updatedAt: 0, signals: [] };
    orderCalls.set(orderId, c);
  } else if (c.state === 'ringing' && c.updatedAt && (now - c.updatedAt) > CALL_RING_TIMEOUT_MS) {
    c.state = 'idle';
    c.connectedAt = null;
  }
  return c;
}

function callSummary(orderId) {
  const c = orderCalls.get(orderId);
  if (!c) return { state: 'idle', callId: null, caller: null, callerName: '', startedAt: null, seq: 0 };
  const now = Date.now();
  if (c.state === 'ringing' && c.updatedAt && (now - c.updatedAt) > CALL_RING_TIMEOUT_MS) {
    c.state = 'idle';
    c.connectedAt = null;
  }
  return {
    state: c.state,
    callId: c.callId,
    caller: c.caller,
    callerName: c.callerName || '',
    startedAt: c.startedAt,
    connectedAt: c.connectedAt,
    seq: c.seq,
  };
}

function broadcastCallSignal(orderId, payload) {
  if (subscribers.has(orderId)) {
    for (const clientRes of subscribers.get(orderId)) sseSend(clientRes, 'call', payload);
  }
  for (const res of orderSubs) sseSend(res, 'call', payload);
}

function publicLiveView(id) {
  const normId = normalizeId(id);
  const o = normId ? findOrder(normId) : null;
  const s = normId ? findSession(normId) : null;
  const now = Date.now();

  if (o) {
    const assigned = !!(o.assignedRiderId || o.assignedRiderName || o.riderName);
    const prof = assigned ? resolveRiderProfile(o) : null;
    const live = assigned && o.assignedRiderId ? riderLive.get(o.assignedRiderId) : null;
    const riderName = assigned ? (o.assignedRiderName || o.riderName || (prof && prof.name) || (live && live.name) || null) : null;
    const riderPlate = assigned ? String((prof && prof.plate) || (live && live.plate) || '') : '';
    const riderPhone = assigned ? String((prof && prof.phone) || (live && live.phone) || '') : '';
    const stepStatus = o.status || 'pendiente';
    const expressStatus = stepStatus === 'pendiente' ? 'pendiente' : (STEP_TO_EXPRESS[stepStatus] || 'recogiendo');
    const rawLast = assigned ? ((live && live.last) || (s && s.last) || null) : null;
    const rawTrail = assigned
      ? ((s && Array.isArray(s.trail) && s.trail.length) ? s.trail : (live && live.last ? [live.last] : []))
      : [];
    const timestamps = normalizeTimestamps(o);
    const messages = orderMessagesList(o);
    return {
      ok: true,
      found: true,
      id: o.id,
      orderStatus: stepStatus,
      stepStatus,
      status: expressStatus,
      assigned,
      riderName,
      name: riderName,
      riderPlate,
      riderPhone,
      gpsActive: assigned ? isGpsLive(live, now) : false,
      color: (RIDER_STATES[stepStatus] && RIDER_STATES[stepStatus].color) || (assigned ? '#22c55e' : '#94a3b8'),
      createdAt: timestamps.createdAt,
      timestamps,
      messages,
      messageCount: messages.length,
      activeCall: callSummary(o.id),
      last: formatPublicPoint(rawLast),
      trail: rawTrail.map(formatPublicPoint).filter(Boolean),
      orderDetail: itemsSummary(o.items),
      destination: o.address || '',
      total: o.total,
      payment: o.payment || '',
      updatedAt: Math.max(o.updatedAt || 0, (s && s.updatedAt) || 0, (live && live.updatedAt) || 0),
      serverTime: now,
    };
  }

  if (s) {
    const stepStatus = s.stepStatus || LEGACY_TO_STEP[s.status] || 'available';
    const prof = s.name ? findProfileByName(s.name) : null;
    return {
      ok: true,
      found: true,
      id: s.id,
      orderStatus: stepStatus,
      stepStatus,
      status: s.status,
      assigned: true,
      riderName: s.name || null,
      name: s.name || null,
      riderPlate: prof ? String(prof.plate || '') : '',
      riderPhone: prof ? String(prof.phone || '') : '',
      gpsActive: !!(s.last && (now - (s.updatedAt || 0)) <= GPS_FRESH_MS),
      color: (RIDER_STATES[stepStatus] && RIDER_STATES[stepStatus].color) || '#22c55e',
      timestamps: null,
      last: formatPublicPoint(s.last),
      trail: (s.trail || []).map(formatPublicPoint).filter(Boolean),
      orderDetail: s.orderDetail || '',
      destination: s.destination || '',
      updatedAt: s.updatedAt,
      serverTime: now,
    };
  }

  return {
    ok: true,
    found: false,
    id: normId || id || null,
    orderStatus: null,
    stepStatus: null,
    status: null,
    assigned: false,
    riderName: null,
    name: null,
    riderPlate: '',
    riderPhone: '',
    gpsActive: false,
    timestamps: null,
    last: null,
    trail: [],
    serverTime: now,
  };
}

function publicView(s) {
  if (!s) return publicLiveView(null);
  return publicLiveView(s.id);
}

function orderView(o) {
  const s = findSession(o.id);
  const assigned = !!(o.assignedRiderId || o.assignedRiderName || o.riderName);
  const prof = assigned ? resolveRiderProfile(o) : null;
  const live = o.assignedRiderId ? riderLive.get(o.assignedRiderId) : null;
  const now = Date.now();
  const riderGpsOn = isGpsLive(live, now);
  const riderPlate = assigned ? String((prof && prof.plate) || (live && live.plate) || '') : '';
  const riderPhone = assigned ? String((prof && prof.phone) || (live && live.phone) || '') : '';
  return {
    ...o,
    orderStatus: o.status,
    stepStatus: o.status,
    assigned,
    riderName: o.assignedRiderName || o.riderName || '',
    assignedRiderName: o.assignedRiderName || o.riderName || '',
    assignedRiderId: o.assignedRiderId || '',
    riderPlate,
    riderPhone,
    isTest: isTestOrder(o),
    createdAt: normalizeTimestamps(o).createdAt,
    timestamps: normalizeTimestamps(o),
    messages: orderMessagesList(o),
    messageCount: orderMessagesList(o).length,
    activeCall: callSummary(o.id),
    rider: live
      ? { id: live.riderId, name: live.name, plate: riderPlate, phone: riderPhone, gpsActive: riderGpsOn, last: formatPublicPoint(live.last), updatedAt: live.updatedAt }
      : (s ? { name: s.name, plate: riderPlate, phone: riderPhone, status: s.status, last: formatPublicPoint(s.last), updatedAt: s.updatedAt } : null),
  };
}

function ordersList() {
  return [...orders.values()]
    .filter((o) => o.status !== 'cancelado')
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 200)
    .map(orderView);
}

function supervisorRidersView(includePins) {
  const now = Date.now();
  const out = [];
  const seenIds = new Set();

  // 1. Todos los perfiles creados por el supervisor
  for (const p of riderProfiles.values()) {
    seenIds.add(p.id);
    const live = riderLive.get(p.id) || null;
    const curOrder = activeOrderForRider(p.id, p.name);
    const st = computeRiderState(live, curOrder, now);
    const entry = {
      id: p.id,
      name: p.name,
      phone: p.phone || '',
      plate: p.plate || '',
      active: p.active !== false,
      isProfile: true,
      createdAt: p.createdAt,
      state: st.state,
      stateLabel: st.label,
      color: st.color,
      gpsActive: st.gpsActive,
      last: live ? live.last : null,
      trail: live ? live.trail : [],
      updatedAt: live ? live.updatedAt : p.createdAt,
      lastGpsAt: live ? live.lastGpsAt : 0,
      ageSec: live && live.lastGpsAt ? Math.max(0, Math.round((now - live.lastGpsAt) / 1000)) : null,
      currentOrder: curOrder ? { id: curOrder.id, status: curOrder.status, customerName: curOrder.customerName, address: curOrder.address } : null,
    };
    if (includePins) entry.pin = p.pin;
    out.push(entry);
  }

  // 2. Motorizados efimeros conectados con PIN maestro (si existen)
  for (const live of riderLive.values()) {
    if (seenIds.has(live.riderId)) continue;
    const curOrder = activeOrderForRider(live.riderId, live.name);
    const st = computeRiderState(live, curOrder, now);
    out.push({
      id: live.riderId,
      name: live.name,
      phone: live.phone || '',
      plate: live.plate || '',
      active: true,
      isProfile: false,
      createdAt: live.updatedAt,
      state: st.state,
      stateLabel: st.label,
      color: st.color,
      gpsActive: st.gpsActive,
      last: live.last,
      trail: live.trail,
      updatedAt: live.updatedAt,
      lastGpsAt: live.lastGpsAt,
      ageSec: live.lastGpsAt ? Math.max(0, Math.round((now - live.lastGpsAt) / 1000)) : null,
      currentOrder: curOrder ? { id: curOrder.id, status: curOrder.status, customerName: curOrder.customerName, address: curOrder.address } : null,
    });
  }

  // Orden: primero con GPS activo, luego por nombre
  out.sort((a, b) => (b.gpsActive ? 1 : 0) - (a.gpsActive ? 1 : 0) || a.name.localeCompare(b.name));
  return out;
}

function fleetView() {
  const now = Date.now();
  const riders = supervisorRidersView(true);
  const allOrders = ordersList();
  return {
    ok: true,
    count: riders.length,
    onlineCount: riders.filter((r) => r.gpsActive).length,
    riders,
    orders: allOrders,
    serverTime: now,
  };
}

function broadcast(s) {
  const set = subscribers.get(s.id);
  if (!set) return;
  const payload = publicView(s);
  for (const res of set) sseSend(res, 'update', payload);
}
function broadcastDeleted(id) {
  broadcastFleet();
  const set = subscribers.get(id);
  if (!set) return;
  for (const res of set) sseSend(res, 'deleted', { ok: true, id, deleted: true });
}
function broadcastFleet() {
  if (!supervisors.size) return;
  const payload = fleetView();
  for (const res of supervisors) sseSend(res, 'fleet', payload);
}
function broadcastOrders() {
  if (!orderSubs.size) return;
  const payload = { ok: true, orders: ordersList(), serverTime: Date.now() };
  for (const res of orderSubs) sseSend(res, 'orders', payload);
}

// ---------- estaticos ----------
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
    const cache = ext === '.html' ? 'no-cache, no-store, must-revalidate' : 'public, max-age=3600';
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': cache });
    if (method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

// ---------- helpers de pedidos ----------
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
function itemsSummary(items) { return (items || []).map((i) => (i.qty > 1 ? i.qty + ' ' : '') + i.name).join(', ').slice(0, 140); }
function isTestOrder(o) { return !!o && (o.isTest === true || /^PRUEBA-/i.test(o.id || '')); }
function nextOrderId(isTest) {
  if (isTest) { do { testSeq++; } while (orders.has('PRUEBA-' + String(testSeq).padStart(2, '0'))); return 'PRUEBA-' + String(testSeq).padStart(2, '0'); }
  do { orderSeq++; } while (orders.has('SH-' + orderSeq));
  return 'SH-' + orderSeq;
}

function syncOrderSession(o, live) {
  if (!o) return null;
  const now = Date.now();
  let s = sessions.get(o.id) || findSession(o.id);
  if (!s) {
    prune();
    s = {
      id: o.id,
      name: o.assignedRiderName || (live && live.name) || 'Motorizado',
      status: STEP_TO_EXPRESS[o.status] || 'disponible',
      stepStatus: o.status,
      orderDetail: itemsSummary(o.items),
      destination: o.address || '',
      last: live && live.last ? live.last : null,
      trail: live && live.last ? [live.last] : [],
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
    sessions.set(o.id, s);
  } else {
    s.name = o.assignedRiderName || (live && live.name) || s.name;
    s.status = STEP_TO_EXPRESS[o.status] || s.status;
    s.stepStatus = o.status;
    s.orderDetail = itemsSummary(o.items) || s.orderDetail;
    s.destination = o.address || s.destination;
    if (live && live.last) {
      s.last = live.last;
      const prev = s.trail[s.trail.length - 1];
      if (!prev || Math.abs(prev.lat - live.last.lat) > 0.00002 || Math.abs(prev.lng - live.last.lng) > 0.00002) {
        s.trail.push(live.last);
        if (s.trail.length > TRAIL_MAX) s.trail.splice(0, s.trail.length - TRAIL_MAX);
      }
    }
    s.updatedAt = now;
  }
  scheduleSave();
  broadcast(s);
  return s;
}

  let push = null;
  const customers = require('./customers').createCustomers({
    env: process.env,
    baseDir: __dirname,
    sendJson,
    readJson,
    supPinOk,
    getSupPin,
    onNewRequest: (r) => push && push.notifyNewCustomerRequest(r),
  });
  push = require('./push').createPush({
    env: process.env,
    baseDir: __dirname,
    customersStore: customers.store,
    verifyCustomerToken: customers.verifySessionToken,
    // Push: solo token de sesion de motorizado (sin fallback por PIN).
    verifyRiderToken: (token) => {
      if (!token || typeof token !== 'string') return null;
      const sess = riderTokens.get(token);
      if (!sess) return null;
      if (sess.isProfile && ridersLoaded && !riderProfiles.has(sess.riderId)) return null;
      return sess;
    },
    riderProfileState: (riderId) => {
      if (!ridersLoaded) return 'unknown';
      return riderProfiles.has(riderId) ? 'ok' : 'deleted';
    },
    supPinOk,
    getSupPin,
    sendJson,
    readJson,
  });

// ---------- rutas API ----------
async function handleApi(req, res, url, pathname) {
  if (pathname.startsWith('/api/customers/') || pathname.startsWith('/api/supervisor/customers')) {
    const handled = await customers.handle(req, res, url, pathname);
    if (handled !== false) return handled;
  }
  if (pathname.startsWith('/api/push/') || pathname.startsWith('/api/supervisor/push/')) {
    const handled = await push.handle(req, res, url, pathname);
    if (handled !== false) return handled;
  }
  if (pathname === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
    return sendJson(res, 200, {
      ok: true,
      riders: riderProfiles.size,
      onlineRiders: [...riderLive.values()].filter((l) => isGpsLive(l)).length,
      orders: orders.size,
      sessions: sessions.size,
      customerStorage: customers.storeKind(),
      riderStorage: riderStoreKind(),
      riderProfilesLoaded: ridersLoaded,
      pushConfigured: push.isConfigured(),
      pushStorage: push.storeKind(),
      time: new Date().toISOString(),
    });
  }

  // ---- Nombres publicos de motorizados para autocompletar login (sin PINs) ----
  if (pathname === '/api/rider/names' && req.method === 'GET') {
    const names = [...riderProfiles.values()].filter((p) => p.active !== false).map((p) => p.name).sort((a, b) => a.localeCompare(b));
    return sendJson(res, 200, { ok: true, names });
  }

  // ---- Login / Logout / Me del Motorizado ----
  if (pathname === '/api/rider/login' && req.method === 'POST') {
    let b; try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'JSON invalido' }); }
    const name = cleanName(b.name, '');
    const pin = String(b.pin === undefined || b.pin === null ? '' : b.pin).trim();
    if (!name) return sendJson(res, 400, { ok: false, error: 'Ingresa tu nombre de motorizado' });
    if (!pin) return sendJson(res, 400, { ok: false, error: 'Ingresa tu PIN' });

    const prof = findProfileByName(name);
    let identity = null;
    if (prof) {
      if (prof.active === false) return sendJson(res, 403, { ok: false, error: 'Este perfil de motorizado esta desactivado' });
      if (safeEq(pin, prof.pin) || masterRiderPinOk(pin)) {
        identity = { riderId: prof.id, name: prof.name, plate: prof.plate || '', phone: prof.phone || '', isProfile: true };
      } else {
        return sendJson(res, 401, { ok: false, error: 'Nombre o PIN incorrecto' });
      }
    } else if (masterRiderPinOk(pin)) {
      identity = { riderId: 'master-' + slugify(name), name, plate: '', phone: '', isProfile: false };
    } else {
      return sendJson(res, 401, { ok: false, error: 'Nombre o PIN incorrecto. Pide tu perfil al supervisor.' });
    }

    const token = crypto.randomBytes(24).toString('hex');
    const now = Date.now();
    riderTokens.set(token, { token, ...identity, createdAt: now, lastSeenAt: now });
    const live = getOrCreateLive(identity);
    const curOrder = activeOrderForRider(identity.riderId, identity.name);
    const st = computeRiderState(live, curOrder, now);
    broadcastFleet();
    return sendJson(res, 200, {
      ok: true,
      token,
      rider: {
        id: identity.riderId,
        name: identity.name,
        plate: identity.plate,
        phone: identity.phone,
        state: st.state,
        stateLabel: st.label,
        color: st.color,
        gpsActive: st.gpsActive,
      },
    });
  }

  if (pathname === '/api/rider/logout' && req.method === 'POST') {
    let b = {}; try { b = await readJson(req); } catch (_) {}
    const token = extractToken(req, url, b);
    const sess = token ? riderTokens.get(token) : null;
    if (token) riderTokens.delete(token);
    if (token && push) push.forgetRiderToken(token).catch(() => {});
    if (sess) {
      const live = riderLive.get(sess.riderId);
      if (live) { live.gpsActive = false; live.updatedAt = Date.now(); }
      broadcastFleet();
    }
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/rider/me' && req.method === 'GET') {
    const rider = authRider(req, url, null);
    if (!rider) return sendJson(res, 401, { ok: false, error: 'Sesion invalida o expirada' });
    const live = getOrCreateLive(rider);
    const curOrder = activeOrderForRider(rider.riderId, rider.name);
    const st = computeRiderState(live, curOrder, Date.now());
    return sendJson(res, 200, {
      ok: true,
      rider: {
        id: rider.riderId,
        name: rider.name,
        plate: rider.plate || '',
        phone: rider.phone || '',
        state: st.state,
        stateLabel: st.label,
        color: st.color,
        gpsActive: st.gpsActive,
        last: live.last,
      },
      activeOrder: curOrder ? orderView(curOrder) : null,
      serverTime: Date.now(),
    });
  }

  // ---- GPS encendido/apagado del Motorizado ----
  if (pathname === '/api/rider/gps' && req.method === 'POST') {
    let b; try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'JSON invalido' }); }
    const rider = authRider(req, url, b);
    if (!rider) return sendJson(res, 401, { ok: false, error: 'Sesion invalida. Inicia sesion nuevamente.' });
    const live = getOrCreateLive(rider);
    const now = Date.now();
    if (b.active === false) {
      live.gpsActive = false;
      live.updatedAt = now;
    } else if (b.active === true && live.last) {
      live.gpsActive = true;
      live.lastGpsAt = now;
      live.updatedAt = now;
    }
    const curOrder = activeOrderForRider(rider.riderId, rider.name);
    const st = computeRiderState(live, curOrder, now);
    broadcastFleet();
    broadcastOrders();
    return sendJson(res, 200, { ok: true, gpsActive: st.gpsActive, state: st.state, stateLabel: st.label, color: st.color });
  }

  // ---- Ubicacion GPS del Motorizado ----
  if (pathname === '/api/rider/location' && req.method === 'POST') {
    let b; try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'JSON invalido' }); }
    const rider = authRider(req, url, b);
    if (!rider) return sendJson(res, 401, { ok: false, error: 'Sesion invalida o PIN incorrecto' });
    const lat = num(b.lat), lng = num(b.lng);
    if (lat === null || lng === null || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return sendJson(res, 400, { ok: false, error: 'Coordenadas invalidas' });
    }
    const now = Date.now();
    const acc = num(b.accuracy), spd = num(b.speed), hdg = num(b.heading);
    const point = {
      lat: +lat.toFixed(6),
      lng: +lng.toFixed(6),
      accuracy: acc !== null && acc >= 0 ? Math.round(acc) : null,
      speed: spd !== null && spd >= 0 ? +spd.toFixed(2) : null,
      heading: hdg !== null && hdg >= 0 ? Math.round(hdg) % 360 : null,
      t: now,
      sim: b.sim === true,
    };

    const live = getOrCreateLive(rider);
    live.gpsActive = true;
    live.last = point;
    live.lastGpsAt = now;
    live.updatedAt = now;
    const prev = live.trail[live.trail.length - 1];
    if (!prev || Math.abs(prev.lat - point.lat) > 0.00002 || Math.abs(prev.lng - point.lng) > 0.00002) {
      live.trail.push(point);
      if (live.trail.length > TRAIL_MAX) live.trail.splice(0, live.trail.length - TRAIL_MAX);
    }

    // Sincronizar con el pedido activo (para Express y /mapa?id=...)
    const curOrder = activeOrderForRider(rider.riderId, rider.name) || (b.id ? findOrder(normalizeId(b.id)) : null);
    if (curOrder) {
      live.currentOrderId = curOrder.id;
      syncOrderSession(curOrder, live);
    } else if (b.id) {
      // Compatibilidad legacy si alguien envia id libre sin pedido
      const legacyId = normalizeId(b.id);
      if (legacyId) {
        let s = sessions.get(legacyId) || findSession(legacyId);
        if (!s) {
          prune();
          s = { id: legacyId, name: rider.name, status: 'disponible', stepStatus: 'available', orderDetail: '', destination: '', last: point, trail: [point], createdAt: now, updatedAt: now };
          sessions.set(legacyId, s);
        } else {
          s.last = point; s.name = rider.name; s.updatedAt = now;
          const sp = s.trail[s.trail.length - 1];
          if (!sp || Math.abs(sp.lat - point.lat) > 0.00002 || Math.abs(sp.lng - point.lng) > 0.00002) {
            s.trail.push(point);
            if (s.trail.length > TRAIL_MAX) s.trail.splice(0, s.trail.length - TRAIL_MAX);
          }
        }
        scheduleSave();
        broadcast(s);
      }
    }

    const st = computeRiderState(live, curOrder, now);
    broadcastFleet();
    return sendJson(res, 200, {
      ok: true,
      riderId: rider.riderId,
      orderId: curOrder ? curOrder.id : null,
      gpsActive: true,
      state: st.state,
      stateLabel: st.label,
      color: st.color,
      receivedAt: now,
      trailLength: live.trail.length,
    });
  }

  // ---- Tracking publico por pedido (Express y /mapa?id=...) ----
  if (pathname === '/api/rider/live' && req.method === 'GET') {
    const id = normalizeId(url.searchParams.get('id') || 'SH-01');
    if (!id) return sendJson(res, 400, { ok: false, error: 'Codigo invalido' });
    return sendJson(res, 200, publicLiveView(id));
  }

  if (pathname === '/api/rider/stream' && req.method === 'GET') {
    const id = normalizeId(url.searchParams.get('id') || 'SH-01');
    if (!id) return sendJson(res, 400, { ok: false, error: 'Codigo invalido' });
    const o = findOrder(id);
    const s = findSession(id);
    const key = (o && o.id) || (s && s.id) || id;
    res.writeHead(200, {
      ...CORS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n:' + ' '.repeat(2048) + '\n\n');
    sseSend(res, 'snapshot', publicLiveView(key));
    if (!subscribers.has(key)) subscribers.set(key, new Set());
    subscribers.get(key).add(res);
    const hb = setInterval(() => { try { res.write(': ping ' + Date.now() + '\n\n'); } catch (_) {} }, 15000);
    req.on('close', () => { clearInterval(hb); const set = subscribers.get(key); if (set) { set.delete(res); if (!set.size) subscribers.delete(key); } });
    return;
  }

  // ---- Supervisor: flota y SSE ----
  if (pathname === '/api/supervisor/fleet' && req.method === 'GET') {
    if (!supPinOk(getSupPin(req, url, null))) return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
    prune();
    return sendJson(res, 200, fleetView());
  }

  if (pathname === '/api/supervisor/stream' && req.method === 'GET') {
    if (!supPinOk(getSupPin(req, url, null))) return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
    res.writeHead(200, {
      ...CORS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n:' + ' '.repeat(2048) + '\n\n');
    sseSend(res, 'fleet', fleetView());
    supervisors.add(res);
    const hb = setInterval(() => { try { res.write(': ping ' + Date.now() + '\n\n'); } catch (_) {} }, 15000);
    req.on('close', () => { clearInterval(hb); supervisors.delete(res); });
    return;
  }

  // ---- Supervisor: CRUD de perfiles de motorizados ----
  if (pathname === '/api/supervisor/riders' && req.method === 'GET') {
    if (!supPinOk(getSupPin(req, url, null))) return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
    return sendJson(res, 200, { ok: true, riders: supervisorRidersView(true), serverTime: Date.now() });
  }

  if (pathname === '/api/supervisor/riders' && req.method === 'POST') {
    let b; try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'JSON invalido' }); }
    const supPin = req.headers['x-supervisor-pin'] || url.searchParams.get('pin') || b.supervisorPin || ((b.riderPin || b.pinCode) ? b.pin : '');
    if (!supPinOk(supPin)) return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
    const name = cleanName(b.name, '');
    const riderPin = cleanText(b.riderPin !== undefined ? b.riderPin : (b.pinCode !== undefined ? b.pinCode : b.pin), 20);
    if (!name) return sendJson(res, 400, { ok: false, error: 'Ingresa el nombre del motorizado' });
    if (!riderPin || riderPin.length < 3) return sendJson(res, 400, { ok: false, error: 'Ingresa un PIN de al menos 3 caracteres para el motorizado' });
    if (findProfileByName(name)) return sendJson(res, 409, { ok: false, error: 'Ya existe un motorizado con ese nombre' });

    const id = 'RDR-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    const profile = {
      id,
      name,
      pin: riderPin,
      phone: cleanText(b.phone, 24),
      plate: cleanText(b.plate, 24),
      active: true,
      createdAt: Date.now(),
    };
    const before = snapshotRiders();
    riderProfiles.set(id, profile);
    try { await persistRiders(before); } catch (e) { return sendJson(res, 503, { ok: false, error: 'No se pudo guardar el motorizado. Intenta de nuevo.' }); }
    broadcastFleet();
    return sendJson(res, 201, { ok: true, rider: profile });
  }

  const delRiderMatch = pathname.match(/^\/api\/supervisor\/riders\/([^/]+)$/);
  if (delRiderMatch && req.method === 'DELETE') {
    if (!supPinOk(getSupPin(req, url, null))) return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
    const id = decodeURIComponent(delRiderMatch[1]);
    const beforeDel = snapshotRiders();
    const existed = riderProfiles.delete(id);
    if (!existed) return sendJson(res, 404, { ok: false, error: 'Motorizado no encontrado' });
    try { await persistRiders(beforeDel); } catch (e) { riderProfiles.set(id, beforeDel.get(id)); return sendJson(res, 503, { ok: false, error: 'No se pudo eliminar el motorizado. Intenta de nuevo.' }); }
    for (const [tok, s] of riderTokens) if (s.riderId === id) riderTokens.delete(tok);
    if (push) push.forgetRiderId(id).catch(() => {});
    riderLive.delete(id);
    broadcastFleet();
    return sendJson(res, 200, { ok: true, id, deleted: true });
  }

  if (delRiderMatch && req.method === 'PATCH') {
    let b; try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'JSON invalido' }); }
    const supPin = req.headers['x-supervisor-pin'] || url.searchParams.get('pin') || b.supervisorPin || '';
    if (!supPinOk(supPin)) return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
    const id = decodeURIComponent(delRiderMatch[1]);
    const p = riderProfiles.get(id);
    if (!p) return sendJson(res, 404, { ok: false, error: 'Motorizado no encontrado' });
    const beforeEdit = snapshotRiders();

    if (b.name !== undefined) {
      const nextName = cleanName(b.name, '');
      if (!nextName) return sendJson(res, 400, { ok: false, error: 'Nombre invalido' });
      const dup = findProfileByName(nextName);
      if (dup && dup.id !== id) return sendJson(res, 409, { ok: false, error: 'Ya existe otro motorizado con ese nombre' });
      p.name = nextName;
    }
    if (b.phone !== undefined) p.phone = cleanText(b.phone, 24);
    if (b.plate !== undefined) p.plate = cleanText(b.plate, 24);
    if (b.pin !== undefined && String(b.pin).trim() !== '') {
      const nextPin = cleanText(b.pin, 20);
      if (nextPin.length < 3) { restoreRiders(beforeEdit); return sendJson(res, 400, { ok: false, error: 'El PIN debe tener al menos 3 caracteres' }); }
      p.pin = nextPin;
    }

    const live = riderLive.get(id);
    if (live) { live.name = p.name; live.phone = p.phone; live.plate = p.plate; }
    for (const tok of riderTokens.values()) {
      if (tok.riderId === id) { tok.name = p.name; tok.phone = p.phone; tok.plate = p.plate; }
    }
    try { await persistRiders(beforeEdit); } catch (e) {
      const live0 = riderLive.get(id); const p0 = riderProfiles.get(id);
      if (live0 && p0) { live0.name = p0.name; live0.phone = p0.phone; live0.plate = p0.plate; }
      for (const tok of riderTokens.values()) if (tok.riderId === id && p0) { tok.name = p0.name; tok.phone = p0.phone; tok.plate = p0.plate; }
      return sendJson(res, 503, { ok: false, error: 'No se pudo guardar el cambio del motorizado. Intenta de nuevo.' });
    }
    broadcastFleet();
    broadcastOrders();
    // Notify any active order subscriber so Express receives updated riderPhone/riderPlate immediately
    for (const o of orders.values()) {
      if (o.assignedRiderId === id && subscribers.has(o.id)) {
        const view = publicLiveView(o.id);
        for (const clientRes of subscribers.get(o.id)) sseSend(clientRes, 'update', view);
      }
    }
    return sendJson(res, 200, { ok: true, rider: p, serverTime: Date.now() });
  }

  // ---- Pedidos: crear, listar, ver, SSE ----
  async function createStoredOrder(b, opts) {
    opts = opts || {};
    const givenId = typeof b.id === 'string' && b.id.trim() ? normalizeId(b.id) : null;
    if (typeof b.id === 'string' && b.id.trim() && !givenId) return { error: 'Codigo invalido', status: 400 };
    const isTest = !opts.forceReal && (b.isTest === true || b.isTest === 'true' || (givenId && /^PRUEBA-/i.test(givenId)));
    let id = givenId;
    if (id && findOrder(id)) return { error: 'Ya existe un pedido con ese codigo', status: 409 };
    if (!id) id = nextOrderId(isTest);
    const items = cleanItems(b.items);
    const total = num(b.total);
    const now = Date.now();
    const o = {
      id,
      items,
      total: total !== null && total >= 0 ? +total.toFixed(2) : null,
      customerId: opts.customerId || '',
      customerName: cleanText(b.customerName, 60),
      address: cleanText(b.address, 160),
      notes: cleanText(b.notes, 200),
      phone: cleanText(b.phone, 24),
      payment: cleanText(b.payment, 30),
      isTest: !!isTest,
      source: cleanText(opts.source || b.source, 30) || 'web',
      status: 'pendiente',
      assignedRiderId: '',
      assignedRiderName: '',
      riderName: '',
      claimedAt: null,
      timestamps: {
        createdAt: now,
        acceptedAt: null,
        enRouteAt: null,
        arrivedAt: null,
        completedAt: null,
      },
      createdAt: now,
      updatedAt: now,
    };
    if (orders.size > 2000) {
      const old = [...orders.values()].filter((x) => x.status === 'completed').sort((a, c) => a.updatedAt - c.updatedAt)[0];
      if (old) orders.delete(old.id);
    }
    orders.set(id, o);
    scheduleSaveOrders();
    broadcastOrders();
    broadcastFleet();
    if (subscribers.has(id)) {
      const view = publicLiveView(id);
      for (const clientRes of subscribers.get(id)) sseSend(clientRes, 'update', view);
    }
    if (push) push.notifyNewOrder(o).catch(() => {});
    return { id, order: o, now };
  }

  // Pedido real creado por el supervisor. Mismo camino que un pedido de Shanghai Express.
  if (pathname === '/api/supervisor/orders' && req.method === 'POST') {
    let b; try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'JSON inválido' }); }
    if (!supPinOk(getSupPin(req, url, b))) return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
    const customerName = cleanText(b.customerName, 60);
    const phone = cleanText(b.phone, 24);
    const address = cleanText(b.address, 160);
    const itemsText = typeof b.items === 'string' ? b.items.trim() : '';
    if (!customerName || !phone || !address || !itemsText) {
      return sendJson(res, 400, { ok: false, error: 'Completa cliente, teléfono, dirección y detalle del pedido.' });
    }
    const created = await createStoredOrder({
      customerName,
      phone,
      address,
      items: itemsText,
      notes: b.notes,
      payment: b.payment,
    }, { forceReal: true, source: 'supervisor' });
    if (created.error) return sendJson(res, created.status || 400, { ok: false, error: created.error });
    return sendJson(res, 201, { ok: true, id: created.id, order: orderView(created.order), serverTime: created.now });
  }

  if (pathname === '/api/orders' && req.method === 'POST') {
    let b; try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'JSON invalido' }); }
    const isSup = supPinOk(getSupPin(req, url, b));
    const isRider = !!authRider(req, url, b);
    const isStaff = isSup || isRider;
    const givenId = typeof b.id === 'string' && b.id.trim() ? normalizeId(b.id) : null;
    const isTest = b.isTest === true || b.isTest === 'true' || (givenId && /^PRUEBA-/i.test(givenId));
    if (isTest && !isStaff) return sendJson(res, 401, { ok: false, error: 'Los pedidos de prueba requieren PIN' });
    const authHdr = req.headers['authorization'] || '';
    const bearerTok = /^Bearer\s+/i.test(authHdr) ? authHdr.replace(/^Bearer\s+/i, '').trim() : '';
    const verifiedCustomer = bearerTok ? await customers.verifySessionToken(bearerTok) : null;
    const created = await createStoredOrder(b, { customerId: verifiedCustomer ? verifiedCustomer.id : '' });
    if (created.error) return sendJson(res, created.status || 400, { ok: false, error: created.error });
    return sendJson(res, 201, { ok: true, id: created.id, order: orderView(created.order), serverTime: created.now });
  }

  if (pathname === '/api/orders' && req.method === 'GET') {
    const id = url.searchParams.get('id');
    if (id) {
      const o = findOrder(normalizeId(id));
      if (!o) return sendJson(res, 404, { ok: false, error: 'Pedido no encontrado' });
      return sendJson(res, 200, { ok: true, order: orderView(o) });
    }
    const list = ordersList();
    return sendJson(res, 200, { ok: true, count: list.length, orders: list, serverTime: Date.now() });
  }

  if (pathname === '/api/orders/stream' && req.method === 'GET') {
    res.writeHead(200, {
      ...CORS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n:' + ' '.repeat(2048) + '\n\n');
    sseSend(res, 'orders', { ok: true, orders: ordersList(), serverTime: Date.now() });
    orderSubs.add(res);
    const hb = setInterval(() => { try { res.write(': ping ' + Date.now() + '\n\n'); } catch (_) {} }, 15000);
    req.on('close', () => { clearInterval(hb); orderSubs.delete(res); });
    return;
  }

  // ---- Limpieza de pedidos de prueba (SOLO isTest === true o PRUEBA-*) ----
  if (pathname === '/api/orders/tests' && req.method === 'DELETE') {
    if (!supPinOk(getSupPin(req, url, null))) return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
    const removed = [];
    for (const [k, o] of orders) {
      if (o.isTest === true || /^PRUEBA-/i.test(o.id)) {
        orders.delete(k); orderCalls.delete(o.id);
        removed.push(o.id);
      }
    }
    const removedSessions = [];
    for (const id of removed) {
      const s = findSession(id);
      if (s) { sessions.delete(s.id); broadcastDeleted(s.id); removedSessions.push(s.id); }
      for (const live of riderLive.values()) if (live.currentOrderId === id) live.currentOrderId = null;
    }
    scheduleSaveOrders();
    scheduleSave();
    broadcastOrders();
    broadcastFleet();
    return sendJson(res, 200, { ok: true, removed, removedSessions });
  }

  // ---- Aceptar pedido (Paso 1: accepted) ----
  const claimMatch = pathname.match(/^\/api\/orders\/([^/]+)\/claim$/);
  if (claimMatch && req.method === 'POST') {
    let b = {}; try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'JSON invalido' }); }
    const rider = authRider(req, url, b);
    if (!rider) return sendJson(res, 401, { ok: false, error: 'Inicia sesion como motorizado para aceptar pedidos.' });
    const o = findOrder(normalizeId(decodeURIComponent(claimMatch[1])));
    if (!o) return sendJson(res, 404, { ok: false, error: 'Pedido no encontrado' });

    const live = getOrCreateLive(rider);
    const now = Date.now();
    if (!isGpsLive(live, now)) {
      return sendJson(res, 400, { ok: false, code: 'GPS_REQUIRED', error: 'Debes activar tu GPS en vivo para aceptar pedidos.' });
    }
    if (o.status !== 'pendiente' && o.assignedRiderId !== rider.riderId) {
      return sendJson(res, 409, { ok: false, error: 'Este pedido ya fue aceptado por ' + (o.assignedRiderName || 'otro motorizado') });
    }
    const otherActive = activeOrderForRider(rider.riderId, rider.name);
    if (otherActive && otherActive.id !== o.id) {
      return sendJson(res, 409, { ok: false, error: 'Ya tienes el pedido ' + otherActive.id + ' en curso. Finalizalo antes de aceptar otro.' });
    }

    o.status = 'accepted';
    o.assignedRiderId = rider.riderId;
    o.assignedRiderName = rider.name;
    o.riderName = rider.name;
    o.claimedAt = o.claimedAt || now;
    o.timestamps = o.timestamps || { createdAt: o.createdAt, acceptedAt: null, enRouteAt: null, arrivedAt: null, completedAt: null };
    o.timestamps.acceptedAt = o.timestamps.acceptedAt || now;
    o.updatedAt = now;
    live.currentOrderId = o.id;
    live.updatedAt = now;

    syncOrderSession(o, live);
    scheduleSaveOrders();
    broadcastOrders();
    broadcastFleet();
    push.notifyOrderStatus(o).catch(() => {});
    return sendJson(res, 200, { ok: true, order: orderView(o) });
  }

  // ---- Avanzar estado del pedido (Pasos 1->2->3->4) ----
  const statusMatch = pathname.match(/^\/api\/orders\/([^/]+)\/status$/);
  if (statusMatch && req.method === 'POST') {
    let b; try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'JSON invalido' }); }
    const isSup = supPinOk(getSupPin(req, url, b));
    const rider = isSup ? null : authRider(req, url, b);
    if (!isSup && !rider) return sendJson(res, 401, { ok: false, error: 'Sesion invalida. Inicia sesion nuevamente.' });

    const o = findOrder(normalizeId(decodeURIComponent(statusMatch[1])));
    if (!o) return sendJson(res, 404, { ok: false, error: 'Pedido no encontrado' });

    const rawNext = String(b.status || '').trim();
    const nextStatus = LEGACY_TO_STEP[rawNext] || rawNext;
    if (!STEP_ORDER.includes(nextStatus)) {
      return sendJson(res, 400, { ok: false, error: 'Estado invalido', allowed: STEP_ORDER });
    }

    const now = Date.now();
    let live = null;
    if (rider) {
      live = getOrCreateLive(rider);
      if (!isGpsLive(live, now)) {
        return sendJson(res, 400, { ok: false, code: 'GPS_REQUIRED', error: 'Activa tu GPS en vivo para actualizar el estado del pedido.' });
      }
      if (o.assignedRiderId && o.assignedRiderId !== rider.riderId) {
        return sendJson(res, 403, { ok: false, error: 'Este pedido pertenece a ' + (o.assignedRiderName || 'otro motorizado') });
      }
      if (!o.assignedRiderId) {
        o.assignedRiderId = rider.riderId;
        o.assignedRiderName = rider.name;
        o.riderName = rider.name;
      }
    } else if (o.assignedRiderId) {
      live = riderLive.get(o.assignedRiderId) || null;
    }

    const curIdx = STEP_ORDER.indexOf(o.status);
    const nextIdx = STEP_ORDER.indexOf(nextStatus);
    if (curIdx >= 0 && nextIdx < curIdx) {
      return sendJson(res, 400, { ok: false, error: 'No se puede retroceder el estado del pedido' });
    }

    o.status = nextStatus;
    o.timestamps = o.timestamps || { createdAt: o.createdAt, acceptedAt: null, enRouteAt: null, arrivedAt: null, completedAt: null };
    if (nextStatus === 'accepted') o.timestamps.acceptedAt = o.timestamps.acceptedAt || now;
    if (nextStatus === 'en_route') { o.timestamps.acceptedAt = o.timestamps.acceptedAt || now; o.timestamps.enRouteAt = o.timestamps.enRouteAt || now; }
    if (nextStatus === 'arrived') { o.timestamps.acceptedAt = o.timestamps.acceptedAt || now; o.timestamps.enRouteAt = o.timestamps.enRouteAt || now; o.timestamps.arrivedAt = o.timestamps.arrivedAt || now; }
    if (nextStatus === 'completed') {
      o.timestamps.acceptedAt = o.timestamps.acceptedAt || now;
      o.timestamps.enRouteAt = o.timestamps.enRouteAt || now;
      o.timestamps.arrivedAt = o.timestamps.arrivedAt || now;
      o.timestamps.completedAt = now;
      if (live && live.currentOrderId === o.id) live.currentOrderId = null;
    } else if (live) {
      live.currentOrderId = o.id;
    }
    o.updatedAt = now;

    syncOrderSession(o, live);
    scheduleSaveOrders();
    broadcastOrders();
    broadcastFleet();
    push.notifyOrderStatus(o).catch(() => {});
    return sendJson(res, 200, { ok: true, order: orderView(o) });
  }

  // ---- Chat en vivo por pedido: GET / POST /api/orders/:id/messages ----
  const msgMatch = pathname.match(/^\/api\/orders\/([^/]+)\/messages$/);
  if (msgMatch && req.method === 'GET') {
    const o = findOrder(normalizeId(decodeURIComponent(msgMatch[1])));
    if (!o) return sendJson(res, 404, { ok: false, error: 'Pedido no encontrado' });
    return sendJson(res, 200, { ok: true, orderId: o.id, messages: orderMessagesList(o), serverTime: Date.now() });
  }
  if (msgMatch && req.method === 'POST') {
    const o = findOrder(normalizeId(decodeURIComponent(msgMatch[1])));
    if (!o) return sendJson(res, 404, { ok: false, error: 'Pedido no encontrado' });
    let b = {}; try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'JSON invalido' }); }
    const text = cleanText(b.text, 400);
    if (!text) return sendJson(res, 400, { ok: false, error: 'Escribe un mensaje' });

    const rider = authRider(req, url, b);
    let sender = 'client';
    let senderName = cleanName(b.senderName, o.customerName || 'Cliente');
    if (rider) {
      sender = 'rider';
      senderName = rider.name;
    }

    const now = Date.now();
    const msg = {
      id: 'MSG-' + crypto.randomBytes(4).toString('hex'),
      sender,
      senderName,
      text,
      at: now,
    };
    if (!Array.isArray(o.messages)) o.messages = [];
    o.messages.push(msg);
    if (o.messages.length > MAX_MESSAGES_PER_ORDER) {
      o.messages = o.messages.slice(-MAX_MESSAGES_PER_ORDER);
    }
    o.updatedAt = now;
    scheduleSaveOrders();

    // Emitir por SSE al cliente (canal del pedido), motorizados y supervisor
    if (subscribers.has(o.id)) {
      const view = publicLiveView(o.id);
      const msgPayload = { ok: true, orderId: o.id, message: msg, messages: o.messages, serverTime: now };
      for (const clientRes of subscribers.get(o.id)) {
        sseSend(clientRes, 'message', msgPayload);
        sseSend(clientRes, 'update', view);
      }
    }
    broadcastOrders();
    broadcastFleet();
    push.notifyOrderMessage(o, msg).catch(() => {});
    return sendJson(res, 201, { ok: true, orderId: o.id, message: msg, messages: o.messages, serverTime: now });
  }

  // ---- Senalizacion de llamada de voz WebRTC por pedido: GET / POST /api/orders/:id/call ----
  const callMatch = pathname.match(/^\/api\/orders\/([^/]+)\/call$/);
  if (callMatch && req.method === 'GET') {
    const o = findOrder(normalizeId(decodeURIComponent(callMatch[1])));
    if (!o) return sendJson(res, 404, { ok: false, error: 'Pedido no encontrado' });
    const c = getOrderCall(o.id);
    const since = Math.max(0, Number(url.searchParams.get('since') || 0) || 0);
    const forSide = (url.searchParams.get('for') || '').trim().toLowerCase();
    const signals = c.signals.filter((s) => s.seq > since && (!forSide || s.from !== forSide));
    return sendJson(res, 200, {
      ok: true,
      orderId: o.id,
      state: c.state,
      callId: c.callId,
      caller: c.caller,
      callerName: c.callerName || '',
      startedAt: c.startedAt,
      connectedAt: c.connectedAt,
      seq: c.seq,
      signals,
      serverTime: Date.now(),
    });
  }
  if (callMatch && req.method === 'POST') {
    const o = findOrder(normalizeId(decodeURIComponent(callMatch[1])));
    if (!o) return sendJson(res, 404, { ok: false, error: 'Pedido no encontrado' });
    let b = {}; try { b = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: 'JSON invalido' }); }
    const action = String(b.action || '').trim().toLowerCase();
    if (!['offer', 'answer', 'ice', 'hangup', 'reject'].includes(action)) {
      return sendJson(res, 400, { ok: false, error: 'Accion de llamada invalida' });
    }
    const rider = authRider(req, url, b);
    let from = b.from === 'rider' ? 'rider' : 'client';
    let callerName = cleanName(b.callerName, from === 'rider' ? (o.assignedRiderName || o.riderName || 'Motorizado') : (o.customerName || 'Cliente'));
    if (rider) {
      from = 'rider';
      callerName = rider.name;
    }
    const c = getOrderCall(o.id);
    const now = Date.now();
    if (action === 'offer') {
      c.callId = cleanText(b.callId, 40) || ('CALL-' + crypto.randomBytes(4).toString('hex'));
      c.state = 'ringing';
      c.caller = from;
      c.callerName = callerName;
      c.startedAt = now;
      c.connectedAt = null;
      // Mantener solo senales recientes si hubo una llamada anterior
      if (c.signals.length > 20) c.signals = c.signals.slice(-20);
    } else if (action === 'answer') {
      if (b.callId) c.callId = cleanText(b.callId, 40);
      c.state = 'active';
      c.connectedAt = now;
    } else if (action === 'hangup' || action === 'reject') {
      c.state = 'idle';
      c.connectedAt = null;
    }
    c.updatedAt = now;
    const sig = {
      seq: ++c.seq,
      callId: c.callId,
      action,
      from,
      callerName,
      sdp: b.sdp && typeof b.sdp === 'object' ? b.sdp : null,
      candidate: b.candidate && typeof b.candidate === 'object' ? b.candidate : null,
      at: now,
    };
    c.signals.push(sig);
    if (c.signals.length > MAX_CALL_SIGNALS) {
      c.signals = c.signals.slice(-MAX_CALL_SIGNALS);
    }
    if (action === 'offer' && c.state === 'ringing') push.notifyOrderCall(o, c).catch(() => {});
    broadcastCallSignal(o.id, {
      ok: true,
      orderId: o.id,
      state: c.state,
      callId: c.callId,
      caller: c.caller,
      callerName: c.callerName,
      seq: c.seq,
      signal: sig,
      serverTime: now,
    });
    return sendJson(res, 200, {
      ok: true,
      orderId: o.id,
      callId: c.callId,
      state: c.state,
      seq: c.seq,
      serverTime: now,
    });
  }

  // ---- Ver pedido individual: GET /api/orders/:id ----
  const oneOrderMatch = pathname.match(/^\/api\/orders\/([^/]+)$/);
  if (oneOrderMatch && req.method === 'GET') {
    const o = findOrder(normalizeId(decodeURIComponent(oneOrderMatch[1])));
    if (!o) return sendJson(res, 404, { ok: false, error: 'Pedido no encontrado' });
    return sendJson(res, 200, { ok: true, order: orderView(o), serverTime: Date.now() });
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
    try { return await handleApi(req, res, url, pathname); } catch (e) { console.error('[api error]', e); return sendJson(res, 500, { ok: false, error: 'Error interno' }); }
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
Promise.allSettled([loadRiders(), push.load()]).finally(() => server.listen(PORT, HOST, () => {
  console.log('[motorizadoapp] escuchando en http://' + HOST + ':' + PORT + '  (panel: /  supervisor: /supervisor  mapa: /mapa?id=SH-101)');
}));
function shutdown() { try { if (push) push.flush(); } catch (_) {} server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
