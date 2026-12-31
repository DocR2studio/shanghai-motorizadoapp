'use strict';
// Notificaciones Push via Firebase Cloud Messaging (HTTP v1) para los 3 APK de Shanghai.
// Sin dependencias externas: usa crypto nativo de Node para firmar el JWT OAuth2 (RS256).
// Almacena los tokens de dispositivos en push/devices.json dentro del repo privado (via GitDeployKeyStore)
// o en data/push-devices.json en desarrollo/pruebas.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { GitDeployKeyStore } = require('./customers');

const VALID_APPS = new Set(['chifa', 'motorizado', 'supervisor']);
const VALID_AUDIENCES = new Set(['all', 'chifa', 'motorizado', 'supervisor']);
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const MAX_DEVICES = 10000;
const ANNOUNCEMENT_WINDOW_MS = 10 * 60 * 1000;
const STATUS_LABELS = {
  pendiente: 'Cocinando',
  accepted: 'Cocinando · Carrera aceptada',
  en_route: 'Recogido · En camino',
  arrived: 'En el destino · En espera',
  completed: 'Entregado y cancelado',
  cancelado: 'Cancelado',
};

function emptyPushData() {
  return { version: 1, devices: {}, history: [] };
}

function normalizePushData(d) {
  if (!d || typeof d !== 'object') return emptyPushData();
  const devices = d.devices && typeof d.devices === 'object' ? d.devices : {};
  const history = Array.isArray(d.history) ? d.history.slice(-20) : [];
  return { version: 1, devices, history };
}

class PushFileStore {
  constructor(file) {
    this.file = file;
    this.kind = 'archivo-local';
  }
  async load() {
    try { return normalizePushData(JSON.parse(fs.readFileSync(this.file, 'utf8'))); }
    catch (e) { if (e.code === 'ENOENT') return emptyPushData(); throw e; }
  }
  async save(data) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(data, null, 1));
    fs.renameSync(this.file + '.tmp', this.file);
  }
}

class PushGitStore {
  constructor(gitStore, filePath) {
    this.git = gitStore;
    this.path = filePath;
    this.kind = 'github-privado-ssh';
  }
  async load() {
    const raw = await this.git.readJsonFile(this.path);
    return normalizePushData(raw);
  }
  async save(data) {
    return this.git.writeJsonFile(this.path, data, 'Actualizar dispositivos push Shanghai');
  }
}

function shaId(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 32);
}

function normPhone9(p) {
  const digits = String(p || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.length >= 9 ? digits.slice(-9) : digits;
}

function cleanStr(v, max) {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  return String(v).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function cut(t, max = 90) {
  const s = cleanStr(t, max + 10);
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function parseServiceAccount(env) {
  env = env || process.env;
  const raw = env.FIREBASE_SERVICE_ACCOUNT_JSON || env.FIREBASE_SERVICE_ACCOUNT || '';
  if (raw && String(raw).trim()) {
    let text = String(raw).trim();
    if (!text.startsWith('{')) {
      try { text = Buffer.from(text.replace(/\s+/g, ''), 'base64').toString('utf8'); } catch (_) {}
    }
    try {
      const obj = JSON.parse(text);
      if (obj && obj.project_id && obj.client_email && obj.private_key) {
        return {
          projectId: String(obj.project_id).trim(),
          clientEmail: String(obj.client_email).trim(),
          privateKey: String(obj.private_key).replace(/\\n/g, '\n'),
        };
      }
    } catch (_) {
      return null;
    }
  }
  if (env.FIREBASE_PROJECT_ID && env.FIREBASE_CLIENT_EMAIL && env.FIREBASE_PRIVATE_KEY) {
    return {
      projectId: String(env.FIREBASE_PROJECT_ID).trim(),
      clientEmail: String(env.FIREBASE_CLIENT_EMAIL).trim(),
      privateKey: String(env.FIREBASE_PRIVATE_KEY).replace(/\\n/g, '\n'),
    };
  }
  return null;
}

function base64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function createSignedJwt(sa, nowSec) {
  const iat = nowSec || Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({
    iss: sa.clientEmail,
    scope: FCM_SCOPE,
    aud: TOKEN_URI,
    iat,
    exp: iat + 3600,
  }));
  const signingInput = header + '.' + payload;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const sig = signer.sign(sa.privateKey);
  return signingInput + '.' + base64url(sig);
}

function createPush({
  env,
  baseDir,
  customersStore,
  verifyCustomerToken,
  verifyRiderToken,
  riderProfileState,
  supPinOk,
  getSupPin,
  sendJson,
  readJson,
  fetchImpl,
  rateLimitMs,
  maxPerHour,
  persistDebounceMs,
  registerLimit,
  pinFailLimit,
}) {
  env = env || process.env;
  const doFetch = fetchImpl || globalThis.fetch;
  const minIntervalMs = Number.isFinite(rateLimitMs) ? rateLimitMs : 15000;
  const hourlyLimit = Number.isFinite(maxPerHour) ? maxPerHour : 20;
  const debounceMs = Number.isFinite(persistDebounceMs) ? persistDebounceMs : 8000;
  const regLimit = Number.isFinite(registerLimit) ? registerLimit : 40; // por IP cada 10 min
  const pinFailMax = Number.isFinite(pinFailLimit) ? pinFailLimit : 8; // PIN fallidos por IP cada 15 min
  const REG_WINDOW_MS = 10 * 60 * 1000;
  const PIN_WINDOW_MS = 15 * 60 * 1000;

  let store;
  if (customersStore instanceof GitDeployKeyStore) {
    store = new PushGitStore(customersStore, env.PUSH_GITHUB_PATH || 'push/devices.json');
  } else {
    store = new PushFileStore(env.PUSH_DEVICES_FILE || path.join(baseDir, 'data', 'push-devices.json'));
  }

  let data = emptyPushData();
  let loaded = false;
  let saveChain = Promise.resolve();
  let cachedToken = null;
  let cachedTokenExp = 0;
  let broadcastTimes = [];

  async function ensureLoaded() {
    if (loaded) return data;
    try {
      data = normalizePushData(await store.load());
    } catch (e) {
      console.error('[push] error al cargar dispositivos:', e.message);
      data = emptyPushData();
    }
    loaded = true;
    return data;
  }

  let persistTimer = null;
  let persistPending = false;

  function writeSnapshot() {
    const snap = JSON.parse(JSON.stringify(data));
    saveChain = saveChain.then(() => store.save(snap)).catch((e) => {
      console.error('[push] error al guardar dispositivos:', e.message);
    });
    return saveChain;
  }

  // Agrupa varias escrituras seguidas en una sola (menos commits en GitHub).
  function schedulePersist() {
    persistPending = true;
    if (debounceMs <= 0) return flushPersist();
    if (!persistTimer) {
      persistTimer = setTimeout(() => { persistTimer = null; flushPersist(); }, debounceMs);
      if (persistTimer && typeof persistTimer.unref === 'function') persistTimer.unref();
    }
    return saveChain;
  }

  function flushPersist() {
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    if (!persistPending) return saveChain;
    persistPending = false;
    return writeSnapshot();
  }

  // ---- limites por IP ----
  const ipHits = new Map(); // ip -> [timestamps]
  const pinFails = new Map(); // ip -> [timestamps]
  function clientIp(req) {
    const h = req.headers || {};
    // Render esta detras de Cloudflare: CF-Connecting-IP / True-Client-IP traen la IP real del cliente.
    const cf = String(h['cf-connecting-ip'] || h['true-client-ip'] || '').trim();
    if (cf) return cf;
    // Igual que customers.js en produccion: la primera entrada de X-Forwarded-For (la ultima es un proxy interno).
    const xf = String(h['x-forwarded-for'] || '').split(',')[0].trim();
    return xf || (req.socket && req.socket.remoteAddress) || 'desconocida';
  }
  function hitLimited(map, key, max, windowMs, record) {
    const now = Date.now();
    const arr = (map.get(key) || []).filter((t) => now - t < windowMs);
    if (record && arr.length < max) arr.push(now);
    else if (record) { map.set(key, arr); return true; }
    map.set(key, arr);
    if (map.size > 5000) for (const [k, v] of map) if (!v.some((t) => now - t < windowMs)) map.delete(k);
    if (!record) return arr.length >= max;
    return false;
  }
  function tooManyRequests(req) {
    return hitLimited(ipHits, clientIp(req), regLimit, REG_WINDOW_MS, true);
  }
  function pinBlocked(req) {
    return hitLimited(pinFails, clientIp(req), pinFailMax, PIN_WINDOW_MS, false);
  }
  function notePinFail(req) {
    hitLimited(pinFails, clientIp(req), pinFailMax + 1, PIN_WINDOW_MS, true);
  }

  function hashSecret(v) {
    return crypto.createHash('sha256').update(String(v)).digest('hex');
  }
  function sameHash(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== 64 || b.length !== 64) return false;
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  }
  const MEANINGFUL = ['token', 'app', 'customerId', 'phone', 'riderId', 'riderName', 'riderTokenHash', 'riderIsProfile', 'supervisor', 'supCredHash'];
  function meaningfulKey(rec) {
    if (!rec) return '';
    return JSON.stringify(MEANINGFUL.map((k) => (rec[k] === undefined ? null : rec[k])));
  }
  function riderGone(riderId, isProfile) {
    if (!riderId || !isProfile || typeof riderProfileState !== 'function') return false;
    return riderProfileState(riderId) === 'deleted';
  }

  function getServiceAccount() {
    return parseServiceAccount(env);
  }

  function isConfigured() {
    return !!getServiceAccount();
  }

  async function getAccessToken(sa) {
    const now = Math.floor(Date.now() / 1000);
    if (cachedToken && now < cachedTokenExp - 120) return cachedToken;
    const assertion = createSignedJwt(sa, now);
    const body = 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')
      + '&assertion=' + encodeURIComponent(assertion);
    const res = await doFetch(TOKEN_URI, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.access_token) {
      throw new Error('OAuth2 Firebase fallo (' + res.status + '): ' + (json.error_description || json.error || 'sin token'));
    }
    cachedToken = json.access_token;
    cachedTokenExp = now + (Number(json.expires_in) || 3600);
    return cachedToken;
  }

  async function sendToTokens(tokens, payload) {
    const sa = getServiceAccount();
    if (!sa) return { configured: false, targeted: tokens.length, sent: 0, failed: 0, pruned: 0 };
    const unique = [...new Set(tokens.filter((t) => typeof t === 'string' && t.length >= 20))];
    if (!unique.length) return { configured: true, targeted: 0, sent: 0, failed: 0, pruned: 0 };

    let accessToken;
    try {
      accessToken = await getAccessToken(sa);
    } catch (e) {
      console.error('[push] token OAuth2 error:', e.message);
      return { configured: true, targeted: unique.length, sent: 0, failed: unique.length, pruned: 0, error: e.message };
    }

    const endpoint = 'https://fcm.googleapis.com/v1/projects/' + encodeURIComponent(sa.projectId) + '/messages:send';
    const dataMap = {
      title: String(payload.title || 'Chifa Shanghai').slice(0, 120),
      body: String(payload.body || '').slice(0, 400),
      tag: String(payload.tag || ('sh-' + Date.now())).slice(0, 80),
      kind: String(payload.kind || 'event'),
      url: String(payload.url || ''),
    };

    let sent = 0;
    let failed = 0;
    const toPrune = [];
    const CONCURRENCY = 8;

    for (let i = 0; i < unique.length; i += CONCURRENCY) {
      const batch = unique.slice(i, i + CONCURRENCY);
      await Promise.all(batch.map(async (token) => {
        try {
          const res = await doFetch(endpoint, {
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + accessToken,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              message: {
                token,
                data: dataMap,
                android: {
                  priority: 'HIGH',
                  ttl: '3600s',
                },
              },
            }),
          });
          if (res.ok) {
            sent++;
            return;
          }
          failed++;
          const errJson = await res.json().catch(() => ({}));
          const errCode = errJson && errJson.error && (
            errJson.error.status ||
            (Array.isArray(errJson.error.details) && errJson.error.details.map((d) => d.errorCode).join(',')) || ''
          );
          if (res.status === 404 || /UNREGISTERED|INVALID_ARGUMENT/i.test(String(errCode))) {
            toPrune.push(token);
          }
        } catch (_) {
          failed++;
        }
      }));
    }

    let pruned = 0;
    if (toPrune.length) {
      await ensureLoaded();
      for (const tok of toPrune) {
        const id = shaId(tok);
        if (data.devices[id]) {
          delete data.devices[id];
          pruned++;
        }
      }
      if (pruned > 0) await schedulePersist();
    }

    return { configured: true, targeted: unique.length, sent, failed, pruned };
  }

  function countDevices() {
    const counts = { all: 0, chifa: 0, motorizado: 0, supervisor: 0 };
    for (const d of Object.values(data.devices)) {
      if (!d || !d.token || !VALID_APPS.has(d.app)) continue;
      counts.all++;
      counts[d.app]++;
    }
    return counts;
  }

  function selectRecipients(filterFn) {
    const tokens = [];
    for (const d of Object.values(data.devices)) {
      if (!d || !d.token) continue;
      if (filterFn(d)) tokens.push(d.token);
    }
    return tokens;
  }

  function matchOrderClient(order, device) {
    if (device.app !== 'chifa') return false;
    if (order.customerId && device.customerId && order.customerId === device.customerId) return true;
    const oPhone = normPhone9(order.phone);
    const dPhone = normPhone9(device.phone);
    return !!(oPhone && dPhone && oPhone === dPhone);
  }

  function matchAssignedRider(order, device) {
    if (device.app !== 'motorizado' || !device.riderId) return false;
    if (order.assignedRiderId && device.riderId === order.assignedRiderId) return true;
    if (!order.assignedRiderId && order.assignedRiderName && device.riderName) {
      return device.riderName.toLowerCase() === String(order.assignedRiderName).toLowerCase();
    }
    return false;
  }

  // ---- Disparadores de eventos del negocio ----
  async function notifyNewOrder(order) {
    if (!order || !isConfigured()) return;
    await ensureLoaded();
    const riders = selectRecipients((d) => d.app === 'motorizado' && !!d.riderId);
    const sups = selectRecipients((d) => d.app === 'supervisor' && d.supervisor === true);
    const desc = 'Pedido ' + order.id + (order.customerName ? ' · ' + order.customerName : '') + (order.address ? ' · ' + cut(order.address, 60) : '');
    const jobs = [];
    if (riders.length) {
      jobs.push(sendToTokens(riders, {
        tag: 'order-' + order.id,
        title: 'Nuevo pedido disponible',
        body: desc,
        kind: 'event',
      }));
    }
    if (sups.length) {
      jobs.push(sendToTokens(sups, {
        tag: 'sup-order-' + order.id,
        title: 'Nuevo pedido',
        body: desc,
        kind: 'event',
      }));
    }
    await Promise.all(jobs);
  }

  async function notifyOrderStatus(order) {
    if (!order || !isConfigured()) return;
    await ensureLoaded();
    const status = String(order.status || '');
    const label = STATUS_LABELS[status] || status;
    const sups = selectRecipients((d) => d.app === 'supervisor' && d.supervisor === true);
    const clients = selectRecipients((d) => matchOrderClient(order, d));
    const jobs = [];
    if (sups.length) {
      jobs.push(sendToTokens(sups, {
        tag: 'sup-status-' + order.id + '-' + status,
        title: 'Pedido ' + order.id + ' actualizado',
        body: 'Ahora: ' + label + (order.assignedRiderName ? ' · ' + order.assignedRiderName : ''),
        kind: 'event',
      }));
    }
    if (clients.length) {
      jobs.push(sendToTokens(clients, {
        tag: 'ex-status-' + order.id + '-' + status,
        title: 'Tu pedido ' + order.id,
        body: 'Ahora: ' + label,
        kind: 'event',
      }));
    }
    await Promise.all(jobs);
  }

  async function notifyOrderMessage(order, msg) {
    if (!order || !msg || !isConfigured()) return;
    await ensureLoaded();
    if (msg.sender === 'client') {
      const riders = selectRecipients((d) => matchAssignedRider(order, d));
      if (riders.length) {
        await sendToTokens(riders, {
          tag: 'chat-' + order.id + '-' + (msg.id || Date.now()),
          title: 'Nuevo mensaje del cliente',
          body: (msg.senderName || order.customerName || 'Cliente') + ': ' + cut(msg.text),
          kind: 'event',
        });
      }
    } else if (msg.sender === 'rider') {
      const clients = selectRecipients((d) => matchOrderClient(order, d));
      if (clients.length) {
        await sendToTokens(clients, {
          tag: 'ex-chat-' + order.id + '-' + (msg.id || Date.now()),
          title: 'Nuevo mensaje del motorizado',
          body: (msg.senderName || order.assignedRiderName || 'Motorizado') + ': ' + cut(msg.text),
          kind: 'event',
        });
      }
    }
  }

  async function notifyOrderCall(order, call) {
    if (!order || !call || call.state !== 'ringing' || !isConfigured()) return;
    await ensureLoaded();
    if (call.caller === 'client') {
      const riders = selectRecipients((d) => matchAssignedRider(order, d));
      if (riders.length) {
        await sendToTokens(riders, {
          tag: 'call-' + order.id + '-' + (call.callId || 'ring'),
          title: 'Llamada entrante',
          body: (call.callerName || order.customerName || 'El cliente') + ' te está llamando · Pedido ' + order.id,
          kind: 'event',
        });
      }
    } else if (call.caller === 'rider') {
      const clients = selectRecipients((d) => matchOrderClient(order, d));
      if (clients.length) {
        await sendToTokens(clients, {
          tag: 'ex-call-' + order.id + '-' + (call.callId || 'ring'),
          title: 'Llamada entrante',
          body: (call.callerName || order.assignedRiderName || 'Tu motorizado') + ' te está llamando · Pedido ' + order.id,
          kind: 'event',
        });
      }
    }
  }

  async function notifyNewCustomerRequest(reqInfo) {
    if (!reqInfo || !isConfigured()) return;
    await ensureLoaded();
    const sups = selectRecipients((d) => d.app === 'supervisor' && d.supervisor === true);
    if (!sups.length) return;
    const label = reqInfo.userLabel || (reqInfo.userNo ? 'Usuario ' + String(reqInfo.userNo).padStart(2, '0') : '');
    const body = [reqInfo.name || 'Cliente', label, reqInfo.phone || ''].filter(Boolean).join(' · ');
    await sendToTokens(sups, {
      tag: 'reg-' + (reqInfo.id || Date.now()),
      title: 'Nueva solicitud de registro',
      body,
      kind: 'event',
    });
  }

  // ---- Rutas HTTP ----
  async function handle(req, res, url, pathname) {
    // Registro de token FCM desde cualquiera de los 3 APK
    if (pathname === '/api/push/register' && req.method === 'POST') {
      if (tooManyRequests(req)) {
        return sendJson(res, 429, { ok: false, error: 'Demasiadas solicitudes. Intenta más tarde.' });
      }
      let b;
      try { b = await readJson(req); } catch (_) { return sendJson(res, 400, { ok: false, error: 'JSON inválido' }); }
      const token = typeof b.token === 'string' ? b.token.trim() : '';
      const app = typeof b.app === 'string' ? b.app.trim().toLowerCase() : '';
      if (!token || token.length < 20 || token.length > 4096 || /\s/.test(token)) {
        return sendJson(res, 400, { ok: false, error: 'Token FCM inválido' });
      }
      if (!VALID_APPS.has(app)) {
        return sendJson(res, 400, { ok: false, error: 'Tipo de app inválido' });
      }

      await ensureLoaded();
      const id = shaId(token);
      const now = Date.now();
      const existing = data.devices[id] && data.devices[id].app === app ? data.devices[id] : null;
      const prev = data.devices[id] || null;
      const rec = {
        token,
        app,
        customerId: null,
        phone: null,
        riderId: null,
        riderName: null,
        riderTokenHash: null,
        riderIsProfile: false,
        supervisor: false,
        supCredHash: null,
        createdAt: prev ? prev.createdAt : now,
        updatedAt: now,
      };
      let issuedCredential = null;
      let pinRejected = false;

      // Verificar identidad UNICAMENTE con sesion valida en el servidor (nunca confiar en IDs enviados por el cliente)
      if (app === 'chifa') {
        const authHdr = req.headers['authorization'] || '';
        const hdrToken = /^Bearer\s+/i.test(authHdr) ? authHdr.replace(/^Bearer\s+/i, '').trim() : '';
        const cToken = typeof b.customerToken === 'string' && b.customerToken.trim() ? b.customerToken.trim() : hdrToken;
        if (cToken && typeof verifyCustomerToken === 'function') {
          const customer = await verifyCustomerToken(cToken);
          if (customer) {
            rec.customerId = customer.id;
            rec.phone = normPhone9(customer.phone);
          }
        }
      } else if (app === 'motorizado') {
        // Solo token de sesion verificado. Nunca el PIN (fallback de authRider).
        const rToken = typeof b.riderToken === 'string' ? b.riderToken.trim() : '';
        const keepExisting = () => {
          if (existing && existing.riderId && !riderGone(existing.riderId, existing.riderIsProfile)) {
            rec.riderId = existing.riderId;
            rec.riderName = existing.riderName || null;
            rec.riderTokenHash = existing.riderTokenHash || null;
            rec.riderIsProfile = !!existing.riderIsProfile;
          }
        };
        if (rToken) {
          const rider = typeof verifyRiderToken === 'function' ? verifyRiderToken(rToken) : null;
          if (rider) {
            rec.riderId = rider.riderId;
            rec.riderName = rider.name;
            rec.riderTokenHash = hashSecret(rToken);
            rec.riderIsProfile = rider.isProfile !== false && !String(rider.riderId || '').startsWith('master-');
          } else if (existing && existing.riderId && existing.riderTokenHash && sameHash(existing.riderTokenHash, hashSecret(rToken))) {
            // Mismo equipo, mismo token ya verificado antes (p. ej. tras reinicio del servidor): se conserva el vinculo.
            keepExisting();
          } else {
            keepExisting();
          }
        } else {
          // Sin token: no es un cierre de sesion explicito (eso llega a /api/push/logout).
          keepExisting();
        }
      } else if (app === 'supervisor') {
        const pinVal = typeof b.supervisorPin === 'string' ? b.supervisorPin.trim() : '';
        const cred = typeof b.supervisorCredential === 'string' ? b.supervisorCredential.trim() : '';
        const credOk = !!(cred && existing && existing.supervisor && existing.supCredHash && sameHash(existing.supCredHash, hashSecret(cred)));
        if (credOk) {
          rec.supervisor = true;
          rec.supCredHash = existing.supCredHash;
        }
        if (pinVal && !credOk) {
          if (pinBlocked(req)) {
            return sendJson(res, 429, { ok: false, error: 'Demasiados intentos con PIN incorrecto. Intenta más tarde.' });
          }
          if (typeof supPinOk === 'function' && supPinOk(pinVal)) {
            rec.supervisor = true;
            if (!credOk) {
              issuedCredential = crypto.randomBytes(32).toString('hex');
              rec.supCredHash = hashSecret(issuedCredential);
            }
          } else {
            notePinFail(req);
            pinRejected = true;
          }
        }
        if (!rec.supervisor && existing && existing.supervisor) {
          // Un PIN incorrecto o ausente no desvincula: solo el cierre de sesion explicito.
          rec.supervisor = true;
          rec.supCredHash = existing.supCredHash || null;
        }
      }

      // Evitar crecimiento sin limite
      if (!prev && Object.keys(data.devices).length >= MAX_DEVICES) {
        const oldest = Object.entries(data.devices).sort((a, c) => (a[1].updatedAt || 0) - (c[1].updatedAt || 0))[0];
        if (oldest) delete data.devices[oldest[0]];
      }

      const changed = !prev || meaningfulKey(prev) !== meaningfulKey(rec);
      if (changed) {
        data.devices[id] = rec;
        schedulePersist();
      } else if (prev) {
        prev.updatedAt = now;
      }

      if (pinRejected && !rec.supervisor) {
        return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
      }
      const out = {
        ok: true,
        registered: true,
        app,
        authenticated: !!(rec.customerId || rec.riderId || rec.supervisor),
        pushConfigured: isConfigured(),
      };
      if (issuedCredential) out.supervisorCredential = issuedCredential;
      return sendJson(res, 200, out);
    }

    // Cierre de sesion explicito: desvincula la identidad pero conserva el equipo registrado.
    if (pathname === '/api/push/logout' && req.method === 'POST') {
      if (tooManyRequests(req)) {
        return sendJson(res, 429, { ok: false, error: 'Demasiadas solicitudes. Intenta más tarde.' });
      }
      let b = {};
      try { b = await readJson(req); } catch (_) {}
      const token = typeof b.token === 'string' ? b.token.trim() : '';
      const app = typeof b.app === 'string' ? b.app.trim().toLowerCase() : '';
      if (!token) return sendJson(res, 400, { ok: false, error: 'Token requerido' });
      await ensureLoaded();
      const d = data.devices[shaId(token)];
      if (d && (!app || d.app === app)) {
        const before = meaningfulKey(d);
        if (d.app === 'motorizado') {
          d.riderId = null; d.riderName = null; d.riderTokenHash = null; d.riderIsProfile = false;
        } else if (d.app === 'supervisor') {
          d.supervisor = false; d.supCredHash = null;
        } else if (d.app === 'chifa') {
          d.customerId = null; d.phone = null;
        }
        if (meaningfulKey(d) !== before) { d.updatedAt = Date.now(); schedulePersist(); }
      }
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/push/unregister' && req.method === 'POST') {
      if (tooManyRequests(req)) {
        return sendJson(res, 429, { ok: false, error: 'Demasiadas solicitudes. Intenta más tarde.' });
      }
      let b = {};
      try { b = await readJson(req); } catch (_) {}
      const token = typeof b.token === 'string' ? b.token.trim() : '';
      if (!token) return sendJson(res, 400, { ok: false, error: 'Token requerido' });
      await ensureLoaded();
      const id = shaId(token);
      if (data.devices[id]) {
        delete data.devices[id];
        schedulePersist();
      }
      return sendJson(res, 200, { ok: true });
    }

    // Avisos del supervisor para las paginas web (solo lectura).
    // Los avisos exclusivos de Motorizado requieren una sesion valida.
    // Las paginas de Chifa (?audience=chifa) y de Motorizado (?audience=motorizado) consultan aqui
    // para mostrar el banner dentro de la web. Dentro de los APK no se usa (ahi llega por FCM).
    if (pathname === '/api/push/announcements' && (req.method === 'GET' || req.method === 'HEAD')) {
      const audience = String(url.searchParams.get('audience') || '').trim().toLowerCase();
      if (audience !== 'chifa' && audience !== 'motorizado') {
        return sendJson(res, 400, { ok: false, error: 'Audiencia inválida' });
      }
      await ensureLoaded();
      let riderAuthorized = false;
      if (audience === 'motorizado') {
        // Los avisos internos solo se entregan a motorizados con sesion valida.
        const authHeader = String(req.headers['authorization'] || '');
        const riderToken = /^Bearer\s+/i.test(authHeader) ? authHeader.replace(/^Bearer\s+/i, '').trim() : '';
        riderAuthorized = !!(riderToken && typeof verifyRiderToken === 'function' && verifyRiderToken(riderToken));
      }
      const now = Date.now();
      const list = [];
      for (const h of Array.isArray(data.history) ? data.history : []) {
        if (!h || typeof h !== 'object') continue;
        const at = Number(h.at);
        if (!Number.isFinite(at) || at <= 0) continue;
        if (now - at > ANNOUNCEMENT_WINDOW_MS || at - now > 60 * 1000) continue;
        const aud = typeof h.audience === 'string' ? h.audience : 'all';
        if (aud !== 'all' && aud !== audience) continue;
        if (aud === 'motorizado' && !riderAuthorized) continue;
        list.push({
          id: typeof h.id === 'string' && h.id ? h.id : String(at),
          at,
          audience: aud,
          title: cleanStr(h.title, 80),
          body: cleanStr(h.body, 300),
        });
      }
      list.sort((a, b) => a.at - b.at);
      return sendJson(res, 200, { ok: true, audience, now, announcements: list.slice(-5) });
    }

    // Panel Supervisor: estado y conteo de dispositivos
    if (pathname === '/api/supervisor/push/status' && req.method === 'GET') {
      if (!supPinOk(getSupPin(req, url, null))) {
        return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
      }
      await ensureLoaded();
      return sendJson(res, 200, {
        ok: true,
        configured: isConfigured(),
        storeKind: store.kind,
        counts: countDevices(),
        history: (data.history || []).slice(-10).reverse(),
      });
    }

    // Panel Supervisor: enviar aviso masivo (broadcast)
    if (pathname === '/api/supervisor/push/broadcast' && req.method === 'POST') {
      let b;
      try { b = await readJson(req); } catch (_) { return sendJson(res, 400, { ok: false, error: 'JSON inválido' }); }
      if (!supPinOk(getSupPin(req, url, b))) {
        return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
      }

      const title = cleanStr(b.title, 80);
      const body = cleanStr(b.body, 300);
      const audience = typeof b.audience === 'string' ? b.audience.trim().toLowerCase() : 'all';
      if (!title) return sendJson(res, 400, { ok: false, error: 'Escribe un título para la notificación' });
      if (!body) return sendJson(res, 400, { ok: false, error: 'Escribe el mensaje de la notificación' });
      if (!VALID_AUDIENCES.has(audience)) return sendJson(res, 400, { ok: false, error: 'Audiencia inválida' });

      if (!isConfigured()) {
        return sendJson(res, 503, {
          ok: false,
          configured: false,
          error: 'Las notificaciones push todavía no están configuradas en el servidor (falta configurar Firebase).',
        });
      }

      // Rate-limit
      const now = Date.now();
      broadcastTimes = broadcastTimes.filter((t) => now - t < 3600 * 1000);
      const last = broadcastTimes[broadcastTimes.length - 1] || 0;
      if (minIntervalMs > 0 && now - last < minIntervalMs) {
        const waitSec = Math.ceil((minIntervalMs - (now - last)) / 1000);
        return sendJson(res, 429, {
          ok: false,
          error: 'Espera ' + waitSec + ' segundos antes de enviar otra notificación.',
          retryAfterSec: waitSec,
        });
      }
      if (hourlyLimit > 0 && broadcastTimes.length >= hourlyLimit) {
        return sendJson(res, 429, {
          ok: false,
          error: 'Alcanzaste el límite de notificaciones por hora. Intenta más tarde.',
        });
      }

      await ensureLoaded();
      const tokens = selectRecipients((d) => audience === 'all' || d.app === audience);
      broadcastTimes.push(now);

      const result = await sendToTokens(tokens, {
        tag: 'bcast-' + now,
        title,
        body,
        kind: 'broadcast',
      });

      data.history = Array.isArray(data.history) ? data.history : [];
      data.history.push({
        id: 'b' + now.toString(36) + crypto.randomBytes(3).toString('hex'),
        at: now,
        audience,
        title,
        body,
        targeted: result.targeted,
        sent: result.sent,
        failed: result.failed,
      });
      if (data.history.length > 20) data.history = data.history.slice(-20);
      await schedulePersist();

      return sendJson(res, 200, {
        ok: true,
        configured: true,
        audience,
        targeted: result.targeted,
        sent: result.sent,
        failed: result.failed,
        pruned: result.pruned,
        counts: countDevices(),
      });
    }

    return false;
  }

  return {
    handle,
    load: ensureLoaded,
    flush: flushPersist,
    isConfigured,
    // Cierre de sesion explicito del motorizado (token borrado del servidor).
    async forgetRiderToken(riderToken) {
      if (!riderToken) return 0;
      await ensureLoaded();
      const h = hashSecret(riderToken);
      let n = 0;
      for (const d of Object.values(data.devices)) {
        if (d && d.app === 'motorizado' && d.riderTokenHash && sameHash(d.riderTokenHash, h)) {
          d.riderId = null; d.riderName = null; d.riderTokenHash = null; d.riderIsProfile = false; d.updatedAt = Date.now();
          n++;
        }
      }
      if (n) schedulePersist();
      return n;
    },
    // Perfil de motorizado eliminado por el supervisor.
    async forgetRiderId(riderId) {
      if (!riderId) return 0;
      await ensureLoaded();
      let n = 0;
      for (const d of Object.values(data.devices)) {
        if (d && d.app === 'motorizado' && d.riderId === riderId) {
          d.riderId = null; d.riderName = null; d.riderTokenHash = null; d.riderIsProfile = false; d.updatedAt = Date.now();
          n++;
        }
      }
      if (n) schedulePersist();
      return n;
    },
    storeKind: () => store.kind,
    countDevices: async () => { await ensureLoaded(); return countDevices(); },
    selectRecipientsForTest: async (fn) => { await ensureLoaded(); return selectRecipients(fn); },
    matchOrderClient,
    matchAssignedRider,
    notifyNewOrder,
    notifyOrderStatus,
    notifyOrderMessage,
    notifyOrderCall,
    notifyNewCustomerRequest,
  };
}

module.exports = { createPush, parseServiceAccount, createSignedJwt, normPhone9 };
