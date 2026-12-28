'use strict';
// Registro y verificacion de clientes de Shanghai Express.
// Almacenamiento detras de una interfaz: archivo local (pruebas) o repo privado de GitHub (durable).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CODE_TTL_MS = 30 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const REQUEST_TTL_MS = 24 * 60 * 60 * 1000; // solicitudes viejas se descartan

function emptyData() { return { version: 1, nextUserNo: 1, phoneToNo: {}, customers: {}, requests: {}, sessions: {} }; }
function normalize(d) {
  const base = emptyData();
  if (!d || typeof d !== 'object') return base;
  return {
    version: 1,
    nextUserNo: Number.isInteger(d.nextUserNo) && d.nextUserNo > 0 ? d.nextUserNo : 1,
    phoneToNo: d.phoneToNo && typeof d.phoneToNo === 'object' ? d.phoneToNo : {},
    customers: d.customers && typeof d.customers === 'object' ? d.customers : {},
    requests: d.requests && typeof d.requests === 'object' ? d.requests : {},
    sessions: d.sessions && typeof d.sessions === 'object' ? d.sessions : {},
  };
}

class FileStore {
  constructor(file) { this.file = file; this.kind = 'archivo-local'; }
  async load() {
    try { return normalize(JSON.parse(fs.readFileSync(this.file, 'utf8'))); }
    catch (e) { if (e.code === 'ENOENT') return emptyData(); throw e; }
  }
  async save(data) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(data, null, 1));
    fs.renameSync(this.file + '.tmp', this.file);
  }
}

// Repo PRIVADO de GitHub por SSH con deploy key limitada a ese unico repo.
// La clave llega en CUSTOMERS_DEPLOY_KEY (base64 de la clave privada) y nunca se registra ni se imprime.
const { execFile } = require('child_process');
const os = require('os');

const GITHUB_KNOWN_HOSTS = [
  'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl',
  'github.com ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=',
  'github.com ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=',
].join('\n') + '\n';

function run(cmd, args, opts) {
  return new Promise((resolve) => {
    execFile(cmd, args, Object.assign({ timeout: 60000, maxBuffer: 16 * 1024 * 1024 }, opts || {}), (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), err });
    });
  });
}

// Candado global: serializa todas las operaciones git sobre el repo privado (clientes y motorizados).
let gitLockChain = Promise.resolve();
function withGitLock(fn) {
  const run = gitLockChain.then(fn, fn);
  gitLockChain = run.catch(() => {});
  return run;
}

class GitDeployKeyStore {
  constructor({ keyB64, repo, filePath, branch }) {
    this.kind = 'github-privado-ssh';
    this.repo = repo;
    this.path = filePath || 'clientes/customers.json';
    this.branch = branch || 'main';
    this.remote = 'git@github.com:' + repo + '.git';
    let key = Buffer.from(String(keyB64).replace(/\s+/g, ''), 'base64').toString('utf8');
    if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(key)) throw new Error('CUSTOMERS_DEPLOY_KEY no contiene una clave privada valida');
    if (!key.endsWith('\n')) key += '\n';
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sx-clientes-'));
    fs.chmodSync(this.dir, 0o700);
    this.keyFile = path.join(this.dir, 'deploy_key');
    fs.writeFileSync(this.keyFile, key, { mode: 0o600 });
    this.knownHosts = path.join(this.dir, 'known_hosts');
    fs.writeFileSync(this.knownHosts, GITHUB_KNOWN_HOSTS, { mode: 0o600 });
    this.work = path.join(this.dir, 'repo');
    this.env = Object.assign({}, process.env, {
      GIT_SSH_COMMAND: 'ssh -i ' + JSON.stringify(this.keyFile) + ' -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=' + JSON.stringify(this.knownHosts) + ' -o BatchMode=yes -o ConnectTimeout=20',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'shanghai-motorizadoapp', GIT_AUTHOR_EMAIL: 'motorizadoapp@localhost',
      GIT_COMMITTER_NAME: 'shanghai-motorizadoapp', GIT_COMMITTER_EMAIL: 'motorizadoapp@localhost',
    });
    this.ready = null;
  }
  git(args, cwd) { return run('git', args, { cwd: cwd || this.work, env: this.env }); }
  async init() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      for (const bin of ['git', 'ssh']) {
        const r = await run(bin, ['--version']);
        if (r.err && r.err.code === 'ENOENT') throw new Error('No se encontro ' + bin + ' en el servidor');
      }
      fs.rmSync(this.work, { recursive: true, force: true });
      fs.mkdirSync(this.work, { recursive: true });
      let r = await this.git(['init', '-q']);
      if (r.code) throw new Error('git init fallo');
      r = await this.git(['remote', 'add', 'origin', this.remote]);
      if (r.code) throw new Error('git remote fallo');
    })().catch((e) => { this.ready = null; throw e; });
    return this.ready;
  }
  // Trae la rama remota. Devuelve true si la rama existe, false si el repo/rama aun no tiene commits.
  async fetchBranch() {
    await this.init();
    const ls = await this.git(['ls-remote', '--heads', 'origin']);
    if (ls.code) throw new Error('No se pudo consultar el almacenamiento privado');
    const heads = ls.stdout.split('\n').map((l) => l.trim().split(/\s+/)[1]).filter(Boolean);
    if (!heads.includes('refs/heads/' + this.branch)) return false;
    const f = await this.git(['fetch', '-q', '--depth', '1', 'origin', '+refs/heads/' + this.branch + ':refs/remotes/origin/' + this.branch]);
    if (f.code) throw new Error('No se pudo descargar el almacenamiento privado');
    const c = await this.git(['checkout', '-q', '-B', this.branch, 'refs/remotes/origin/' + this.branch]);
    if (c.code) throw new Error('No se pudo preparar el almacenamiento privado');
    return true;
  }
  load() { return withGitLock(() => this.loadUnlocked()); }
  async loadUnlocked() {
    const exists = await this.fetchBranch();
    if (!exists) return emptyData();
    const file = path.join(this.work, this.path);
    if (!fs.existsSync(file)) return emptyData();
    const raw = fs.readFileSync(file, 'utf8');
    let parsed;
    try { parsed = JSON.parse(raw); } catch (_) { throw new Error('El archivo de clientes guardado no es JSON valido'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('El archivo de clientes guardado tiene un formato inesperado');
    return normalize(parsed);
  }
  save(data) { return withGitLock(() => this.saveUnlocked(data)); }
  async saveUnlocked(data) {
    // Siempre parte del estado remoto actual antes de escribir.
    const exists = await this.fetchBranch();
    const file = path.join(this.work, this.path);
    if (!exists) {
      // Rama nueva: crear rama huerfana
      const o = await this.git(['checkout', '-q', '--orphan', this.branch]);
      if (o.code) throw new Error('No se pudo crear la rama de almacenamiento');
      await this.git(['rm', '-rfq', '--cached', '.']);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 1));
    let r = await this.git(['add', '--', this.path]);
    if (r.code) throw new Error('git add fallo');
    const st = await this.git(['diff', '--cached', '--quiet']);
    if (st.code === 0) return; // sin cambios
    r = await this.git(['commit', '-q', '-m', 'Actualizar clientes Shanghai Express']);
    if (r.code) throw new Error('git commit fallo');
    r = await this.git(['push', '-q', 'origin', 'HEAD:refs/heads/' + this.branch]);
    if (r.code) throw new Error('No se pudo guardar en el almacenamiento privado');
  }
  // Lee un archivo JSON cualquiera del repo. Devuelve undefined si no existe.
  readJsonFile(filePath) {
    return withGitLock(async () => {
      const exists = await this.fetchBranch();
      if (!exists) return undefined;
      const file = path.join(this.work, filePath);
      if (!fs.existsSync(file)) return undefined;
      const raw = fs.readFileSync(file, 'utf8');
      try { return JSON.parse(raw); } catch (_) { throw new Error('El archivo guardado no es JSON valido: ' + filePath); }
    });
  }
  // Escribe un archivo JSON cualquiera; parte siempre del estado remoto actual y no toca otros archivos.
  writeJsonFile(filePath, data, message) {
    return withGitLock(async () => {
      const exists = await this.fetchBranch();
      const file = path.join(this.work, filePath);
      if (!exists) {
        const o = await this.git(['checkout', '-q', '--orphan', this.branch]);
        if (o.code) throw new Error('No se pudo crear la rama de almacenamiento');
        await this.git(['rm', '-rfq', '--cached', '.']);
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data, null, 1));
      let r = await this.git(['add', '--', filePath]);
      if (r.code) throw new Error('git add fallo');
      const st = await this.git(['diff', '--cached', '--quiet']);
      if (st.code === 0) return;
      r = await this.git(['commit', '-q', '-m', message || 'Actualizar almacenamiento Shanghai Express']);
      if (r.code) throw new Error('git commit fallo');
      r = await this.git(['push', '-q', 'origin', 'HEAD:refs/heads/' + this.branch]);
      if (r.code) throw new Error('No se pudo guardar en el almacenamiento privado');
    });
  }
}

// Produccion sin almacenamiento durable configurado: todo falla cerrado.
class DisabledStore {
  constructor(reason) { this.kind = 'no-configurado'; this.reason = reason; }
  async load() { throw new Error(this.reason); }
  async save() { throw new Error(this.reason); }
}

function createStore(env, baseDir) {
  const prod = env.NODE_ENV === 'production' || !!env.RENDER;
  if (env.CUSTOMERS_DEPLOY_KEY && env.CUSTOMERS_GITHUB_REPO) {
    try {
      return new GitDeployKeyStore({ keyB64: env.CUSTOMERS_DEPLOY_KEY, repo: env.CUSTOMERS_GITHUB_REPO, filePath: env.CUSTOMERS_GITHUB_PATH, branch: env.CUSTOMERS_GITHUB_BRANCH });
    } catch (e) {
      console.error('[clientes] configuracion de almacenamiento invalida');
      return new DisabledStore('Almacenamiento de clientes mal configurado');
    }
  }
  if (prod) return new DisabledStore('Almacenamiento durable de clientes no configurado');
  return new FileStore(env.CUSTOMERS_FILE || path.join(baseDir, 'data', 'customers.json'));
}

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const padNo = (n) => String(n).padStart(2, '0');
function hashCode(code, salt) { return crypto.scryptSync(String(code), salt, 32).toString('hex'); }
function safeEqHex(a, b) { try { const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex'); return x.length === y.length && crypto.timingSafeEqual(x, y); } catch (_) { return false; } }
function fmtUserNo(n) { return 'Usuario ' + padNo(n); }

function cleanName(v) { return typeof v === 'string' ? v.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) : ''; }
function cleanPhone(v) { const s = String(v || '').replace(/\D/g, ''); return /^9\d{8}$/.test(s) ? s : ''; }

function createCustomers({ env, baseDir, sendJson, readJson, supPinOk, getSupPin, onNewRequest }) {
  const store = createStore(env || process.env, baseDir);
  const WA_NUMBER = String((env || process.env).VERIFY_WHATSAPP_NUMBER || '').replace(/\D/g, '');
  let data = emptyData();
  let ready = null;
  let chain = Promise.resolve();
  const rate = new Map(); // key -> [timestamps]

  function load() { if (!ready) ready = store.load().then((d) => { data = d; console.log('[clientes] almacenamiento: ' + store.kind); }).catch((e) => { ready = null; throw e; }); return ready; }
  // Serializa las modificaciones y las guarda antes de responder.
  function mutate(fn) {
    const run = chain.then(async () => {
      await load();
      const before = JSON.stringify(data);
      try {
        const out = await fn(data);
        if (JSON.stringify(data) !== before) await store.save(data);
        return out;
      } catch (e) {
        data = JSON.parse(before); // si falla el guardado o la operacion, se revierte el estado en memoria
        throw e;
      }
    });
    chain = run.catch(() => {});
    return run;
  }
  function read(fn) { const run = chain.then(async () => { await load(); return fn(data); }); chain = run.catch(() => {}); return run; }

  function limited(key, max, windowMs) {
    const now = Date.now();
    const arr = (rate.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) { rate.set(key, arr); return true; }
    arr.push(now); rate.set(key, arr);
    if (rate.size > 5000) for (const [k, v] of rate) if (!v.some((t) => now - t < 60 * 60 * 1000)) rate.delete(k);
    return false;
  }
  function clientIp(req) {
    const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return xf || req.socket.remoteAddress || 'desconocida';
  }
  function prune(d) {
    const now = Date.now();
    for (const [id, r] of Object.entries(d.requests)) {
      if (now - r.createdAt > REQUEST_TTL_MS && r.status !== 'verified') delete d.requests[id];
      else if (r.status === 'verified' && now - (r.verifiedAt || r.createdAt) > 60 * 60 * 1000) delete d.requests[id];
    }
  }
  function userNoFor(d, phone) {
    if (d.phoneToNo[phone]) return d.phoneToNo[phone];
    const n = d.nextUserNo++;
    d.phoneToNo[phone] = n;
    return n;
  }
  function waLink(r) {
    const text = 'Hola Shanghai Express, soy ' + r.name + ' y quiero verificar mi número ' + r.phone + '. Solicitud: ' + fmtUserNo(r.userNo) + '.';
    return 'https://wa.me/' + WA_NUMBER + '?text=' + encodeURIComponent(text);
  }
  function publicRequest(r) {
    const now = Date.now();
    let status = r.status;
    if (status === 'pending' && now > r.expiresAt) status = 'expired';
    if (status === 'pending' && r.attempts >= MAX_ATTEMPTS) status = 'locked';
    return { id: r.id, status, userNo: padNo(r.userNo), userLabel: fmtUserNo(r.userNo), name: r.name, phone: r.phone, expiresAt: r.expiresAt, waUrl: waLink(r) };
  }
  function issueSession(d, customer) {
    const token = crypto.randomBytes(32).toString('hex');
    d.sessions[sha(token)] = { customerId: customer.id, createdAt: Date.now() };
    return token;
  }
  function customerView(c) { return { id: c.id, name: c.name, phone: c.phone, userNo: padNo(c.userNo), userLabel: fmtUserNo(c.userNo) }; }
  function bearer(req) { const a = req.headers['authorization']; return a && /^Bearer\s+/i.test(a) ? a.replace(/^Bearer\s+/i, '').trim() : ''; }

  async function handle(req, res, url, pathname) {
    // ---------- Cliente ----------
    if (pathname === '/api/customers/register' && req.method === 'POST') {
      if (!WA_NUMBER) return sendJson(res, 503, { ok: false, error: 'El registro no está disponible en este momento. Inténtalo más tarde.' });
      let b; try { b = await readJson(req); } catch (_) { return sendJson(res, 400, { ok: false, error: 'Datos inválidos' }); }
      const name = cleanName(b.name), phone = cleanPhone(b.phone);
      if (name.length < 2) return sendJson(res, 400, { ok: false, error: 'Escribe tu nombre.' });
      if (!phone) return sendJson(res, 400, { ok: false, error: 'Escribe un celular peruano de 9 dígitos que empiece por 9.' });
      const ip = clientIp(req);
      if (limited('ip:' + ip, 8, 15 * 60 * 1000) || limited('ph:' + phone, 4, 15 * 60 * 1000)) {
        return sendJson(res, 429, { ok: false, error: 'Demasiadas solicitudes. Espera unos minutos e inténtalo de nuevo.' });
      }
      const out = await mutate((d) => {
        prune(d);
        // Una solicitud pendiente previa del mismo numero se reemplaza (nuevo codigo).
        for (const [id, r] of Object.entries(d.requests)) if (r.phone === phone && r.status === 'pending') r.status = 'replaced';
        const userNo = userNoFor(d, phone);
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
        const salt = crypto.randomBytes(8).toString('hex');
        const id = crypto.randomBytes(16).toString('hex');
        const secret = crypto.randomBytes(24).toString('hex');
        const now = Date.now();
        const r = { id, secretHash: sha(secret), name, phone, userNo, code, codeHash: hashCode(code, salt), salt, status: 'pending', attempts: 0, createdAt: now, expiresAt: now + CODE_TTL_MS };
        d.requests[id] = r;
        return { request: publicRequest(r), secret };
      });
      if (typeof onNewRequest === 'function' && out && out.request) {
        Promise.resolve().then(() => onNewRequest(out.request)).catch(() => {});
      }
      return sendJson(res, 200, { ok: true, ...out });
    }

    const reqMatch = pathname.match(/^\/api\/customers\/requests\/([a-f0-9]{32})$/);
    if (reqMatch && req.method === 'GET') {
      const secret = String(req.headers['x-request-secret'] || '');
      const out = await read((d) => { const r = d.requests[reqMatch[1]]; if (!r || !secret || !safeEqHex(sha(secret), r.secretHash)) return null; return publicRequest(r); });
      if (!out) return sendJson(res, 404, { ok: false, error: 'Solicitud no encontrada' });
      return sendJson(res, 200, { ok: true, request: out });
    }

    if (pathname === '/api/customers/verify' && req.method === 'POST') {
      let b; try { b = await readJson(req); } catch (_) { return sendJson(res, 400, { ok: false, error: 'Datos inválidos' }); }
      const id = String(b.requestId || ''), secret = String(b.secret || ''), code = String(b.code || '').replace(/\D/g, '');
      if (limited('vf:' + clientIp(req), 20, 15 * 60 * 1000)) return sendJson(res, 429, { ok: false, error: 'Demasiados intentos. Espera unos minutos.' });
      if (!/^[a-f0-9]{32}$/.test(id) || !/^\d{6}$/.test(code)) return sendJson(res, 400, { ok: false, error: 'Escribe el código de 6 dígitos.' });
      const out = await mutate((d) => {
        const r = d.requests[id];
        if (!r || !secret || !safeEqHex(sha(secret), r.secretHash)) return { code: 404, body: { ok: false, error: 'Solicitud no encontrada. Vuelve a solicitar la verificación.' } };
        if (r.status === 'rejected') return { code: 403, body: { ok: false, error: 'Tu solicitud fue rechazada. Comunícate con Shanghai Express.', status: 'rejected' } };
        if (r.status !== 'pending') return { code: 409, body: { ok: false, error: 'Esta solicitud ya no está activa. Vuelve a solicitar la verificación.', status: r.status } };
        if (Date.now() > r.expiresAt) { r.status = 'expired'; return { code: 410, body: { ok: false, error: 'El código venció. Vuelve a solicitar la verificación.', status: 'expired' } }; }
        if (r.attempts >= MAX_ATTEMPTS) return { code: 423, body: { ok: false, error: 'Demasiados intentos fallidos. Vuelve a solicitar la verificación.', status: 'locked' } };
        if (!safeEqHex(hashCode(code, r.salt), r.codeHash)) {
          r.attempts++;
          const left = MAX_ATTEMPTS - r.attempts;
          if (left <= 0) { r.status = 'locked'; return { code: 423, body: { ok: false, error: 'Demasiados intentos fallidos. Vuelve a solicitar la verificación.', status: 'locked' } }; }
          return { code: 401, body: { ok: false, error: 'Código incorrecto. Te quedan ' + left + (left === 1 ? ' intento.' : ' intentos.') } };
        }
        const now = Date.now();
        let c = d.customers[r.phone];
        if (c) { c.name = r.name || c.name; c.userNo = d.phoneToNo[r.phone] || c.userNo; c.lastVerifiedAt = now; c.verifications = (c.verifications || 1) + 1; }
        else { c = { id: 'cli-' + crypto.randomBytes(8).toString('hex'), name: r.name, phone: r.phone, userNo: r.userNo, createdAt: now, lastVerifiedAt: now, verifications: 1 }; d.customers[r.phone] = c; }
        r.status = 'verified'; r.verifiedAt = now; delete r.code;
        const token = issueSession(d, c);
        return { code: 200, body: { ok: true, token, customer: customerView(c) } };
      });
      return sendJson(res, out.code, out.body);
    }

    if (pathname === '/api/customers/session' && req.method === 'GET') {
      const token = bearer(req);
      if (!/^[a-f0-9]{64}$/.test(token)) return sendJson(res, 401, { ok: false, error: 'Sesión no válida' });
      const out = await read((d) => {
        const s = d.sessions[sha(token)]; if (!s) return null;
        const c = Object.values(d.customers).find((x) => x.id === s.customerId); return c ? customerView(c) : null;
      });
      if (!out) return sendJson(res, 401, { ok: false, error: 'Sesión no válida' });
      return sendJson(res, 200, { ok: true, customer: out });
    }

    if (pathname === '/api/customers/logout' && req.method === 'POST') {
      const token = bearer(req);
      if (/^[a-f0-9]{64}$/.test(token)) await mutate((d) => { delete d.sessions[sha(token)]; });
      return sendJson(res, 200, { ok: true });
    }

    // ---------- Supervisor ----------
    if (pathname === '/api/supervisor/customers' && req.method === 'GET') {
      if (!supPinOk(getSupPin(req, url, null))) return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
      const out = await read((d) => {
        const now = Date.now();
        const pending = Object.values(d.requests).filter((r) => r.status === 'pending' || r.status === 'locked' || (r.status === 'expired')).filter((r) => now - r.createdAt < REQUEST_TTL_MS)
          .sort((a, b) => b.createdAt - a.createdAt).map((r) => {
            const expired = now > r.expiresAt || r.status === 'expired';
            const locked = r.status === 'locked' || r.attempts >= MAX_ATTEMPTS;
            const code = r.code || '';
            const message = 'Hola ' + r.name + ', tu código de verificación de Shanghai Express es ' + code + '. Escríbelo en la app para activar tu perfil (' + fmtUserNo(r.userNo) + ').';
            return { id: r.id, name: r.name, phone: r.phone, code, userNo: padNo(r.userNo), userLabel: fmtUserNo(r.userNo), createdAt: r.createdAt, expiresAt: r.expiresAt, attempts: r.attempts, expired, locked, returning: !!d.customers[r.phone], message, waCustomerUrl: 'https://wa.me/51' + r.phone + '?text=' + encodeURIComponent(message) };
          });
        const customers = Object.values(d.customers).sort((a, b) => a.userNo - b.userNo).map((c) => ({ ...customerView(c), createdAt: c.createdAt, lastVerifiedAt: c.lastVerifiedAt, devices: Object.values(d.sessions).filter((s) => s.customerId === c.id).length }));
        return { pending, customers, storage: store.kind };
      });
      return sendJson(res, 200, { ok: true, ...out });
    }

    const rejMatch = pathname.match(/^\/api\/supervisor\/customers\/requests\/([a-f0-9]{32})\/reject$/);
    if (rejMatch && req.method === 'POST') {
      let b = {}; try { b = await readJson(req); } catch (_) {}
      if (!supPinOk(getSupPin(req, url, b))) return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
      const ok = await mutate((d) => { const r = d.requests[rejMatch[1]]; if (!r) return false; r.status = 'rejected'; delete r.code; return true; });
      return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { ok: false, error: 'Solicitud no encontrada' });
    }

    const delMatch = pathname.match(/^\/api\/supervisor\/customers\/(cli-[a-f0-9]{16})$/);
    if (delMatch && req.method === 'DELETE') {
      if (!supPinOk(getSupPin(req, url, null))) return sendJson(res, 401, { ok: false, error: 'PIN de supervisor incorrecto' });
      const ok = await mutate((d) => {
        const c = Object.values(d.customers).find((x) => x.id === delMatch[1]); if (!c) return false;
        delete d.customers[c.phone]; // su numero de usuario queda reservado (phoneToNo), nunca se reutiliza
        for (const [h, s] of Object.entries(d.sessions)) if (s.customerId === c.id) delete d.sessions[h];
        return true;
      });
      return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { ok: false, error: 'Cliente no encontrado' });
    }

    return false;
  }

  async function verifySessionToken(token) {
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
    try {
      return await read((d) => {
        const s = d.sessions[sha(token)];
        if (!s) return null;
        const c = Object.values(d.customers).find((x) => x.id === s.customerId);
        return c ? customerView(c) : null;
      });
    } catch (_) {
      return null;
    }
  }

  return { handle, load, storeKind: () => store.kind, store, verifySessionToken };
}

// ---------- perfiles de motorizados ----------
class RiderFileStore {
  constructor(file) { this.file = file; this.kind = 'archivo-local'; }
  async load() {
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return undefined; throw e; }
  }
  async save(data) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(data, null, 1));
    fs.renameSync(this.file + '.tmp', this.file);
  }
}
class RiderGitStore {
  constructor(gitStore, filePath) { this.git = gitStore; this.path = filePath; this.kind = 'github-privado-ssh'; }
  async load() { return this.git.readJsonFile(this.path); }
  async save(data) { return this.git.writeJsonFile(this.path, data, 'Actualizar motorizados Shanghai Express'); }
}
function createRiderStore({ env, baseDir, customersStore }) {
  env = env || process.env;
  const prod = env.NODE_ENV === 'production' || !!env.RENDER;
  if (customersStore instanceof GitDeployKeyStore) {
    return new RiderGitStore(customersStore, env.RIDERS_GITHUB_PATH || 'motorizados/riders.json');
  }
  if (prod) return new DisabledStore('Almacenamiento durable de motorizados no configurado');
  return new RiderFileStore(env.RIDERS_FILE || path.join(baseDir, 'data', 'riders.json'));
}

module.exports = { createCustomers, FileStore, GitDeployKeyStore, createRiderStore };
