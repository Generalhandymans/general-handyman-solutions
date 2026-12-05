// General Handyman Solutions — app server (no dependencies, Node >= 18)
// Roles: customer, worker, admin (Gabriel)
// Data: local JSON file (DATA_FILE env or ./data.json). Good for v1; move to a real DB later.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const SETUP_CODE = process.env.SETUP_CODE || ''; // reserved; first-admin bootstrap is one-time while no admin exists
const MAX_BODY_BYTES = 24 * 1024 * 1024; // hard cap on any request body (photos travel as data URLs; the client resizes them first)
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000; // server-side session lifetime — matches the cookie Max-Age
const GHS_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' https://js.stripe.com https://unpkg.com; script-src-attr 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://unpkg.com; style-src-attr 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data: https:; connect-src 'self' https://api.stripe.com https://m.stripe.network https://m.stripe.com https://nominatim.openstreetmap.org; frame-src https://js.stripe.com https://hooks.stripe.com https://m.stripe.network; worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self' https://checkout.stripe.com https://billing.stripe.com; frame-ancestors 'none'";

let db = { users: [], requests: [], jobs: [], notifications: [], invoices: [], yardVisits: [] };
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) {}
if (!Array.isArray(db.yardVisits)) db.yardVisits = [];
if (!Array.isArray(db.auditLog)) db.auditLog = [];
// Permanent storage: when SUPABASE_URL + SUPABASE_SERVICE_KEY are set (Render),
// the whole app state lives in Supabase table ghs_state (key 'app'), so accounts,
// requests and jobs survive redeploys and restarts. Local file is the fallback.
const SB_URL = process.env.SUPABASE_URL || '';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || '';
let sbQueue = Promise.resolve();
// v101 (M24): the boot-load outcome. 'local' = no cloud configured;
// 'ok' = the cloud state (or a legitimately empty table) was loaded;
// 'failed' = cloud configured but the load did not produce the cloud
// state — in that case save() REFUSES to push the local (stale/empty)
// state over the good cloud state until a good load or an explicit
// admin override. This closes the audit's worst silent-loss path.
let cloudLoadState = 'local';
let cloudLoadError = '';
function save() {
  if (SB_URL && SB_KEY) {
    if (cloudLoadState === 'failed') {
      db.cloudGate = { blocked: true, since: (db.cloudGate && db.cloudGate.since) || new Date().toISOString(), error: cloudLoadError };
      console.error('supabase save BLOCKED (v101 M24): boot load failed — refusing to overwrite the cloud state with local data. Admin override: POST /api/admin/cloud-gate/override');
      try { fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(db, null, 2)); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE); } catch (e) {} // v101 (BAJA-24): atomic replace — a crash mid-write can no longer corrupt data.json
      return;
    }
    const payload = JSON.stringify(db);
    sbQueue = sbQueue.then(() => fetch(SB_URL + '/rest/v1/ghs_state', {
      method: 'POST',
      headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY, 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates' },
      body: JSON.stringify([{ key: 'app', value: JSON.parse(payload), updated_at: new Date().toISOString() }])
    }).then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); if (db.saveError) delete db.saveError; })
    .catch(e => { console.error('supabase save failed', e.message); db.saveError = { at: new Date().toISOString(), message: String((e && e.message) || e).slice(0, 200) }; })); // v101: save failures are admin-visible, not console-only
    return;
  }
  try { fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(db, null, 2)); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE); if (db.saveError) delete db.saveError; } // v101 (BAJA-24): atomic replace
  catch (e) { db.saveError = { at: new Date().toISOString(), message: String((e && e.message) || e).slice(0, 200) }; console.error('local save failed', e.message); }
}
async function loadFromSupabase() {
  if (!SB_URL || !SB_KEY) { cloudLoadState = 'local'; return; }
  try {
    const r = await fetch(SB_URL + '/rest/v1/ghs_state?key=eq.app&select=value', { headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }, signal: AbortSignal.timeout(15000) }); // v123: the server only listens AFTER this load — an unbounded fetch let a hung Supabase stall boot (and every cold start) forever; a timeout lands in the existing 'failed' gate, which is safe (save() refuses to overwrite cloud state)
    if (!r.ok) throw new Error('HTTP ' + r.status); // v101 (M24): an HTTP error is a FAILED load, not an empty one
    const rows = await r.json();
    if (Array.isArray(rows) && rows.length === 0) { cloudLoadState = 'ok'; console.log('Supabase state table empty — first boot, local state is the seed.'); }
    else {
      if (!(Array.isArray(rows) && rows[0] && rows[0].value && Array.isArray(rows[0].value.users))) throw new Error('cloud state payload malformed'); // v101 (M24)
      db = rows[0].value;
      cloudLoadState = 'ok';
    }
    if (!Array.isArray(db.notifications)) db.notifications = [];
    if (!Array.isArray(db.invoices)) db.invoices = [];
    if (!Array.isArray(db.yardVisits)) db.yardVisits = [];
if (!Array.isArray(db.auditLog)) db.auditLog = [];
    if (!db.settings || typeof db.settings !== 'object') db.settings = {};
    console.log('Loaded state from Supabase (' + db.users.length + ' users, ' + db.requests.length + ' requests, ' + db.jobs.length + ' jobs)');
  } catch (e) { cloudLoadState = 'failed'; cloudLoadError = String((e && e.message) || e).slice(0, 200); console.error('supabase load failed', e.message); }
}
// ---------- v80.14 RESPALDO Y SESIONES: persistent sessions ----------
// Sessions used to live ONLY in this process's memory — every Render
// free-tier restart/redeploy logged out EVERY customer, worker and
// Gabriel himself. The canonical session store is now db.sessions,
// persisted by the same save() as everything else (local file or
// Supabase): { [sha256(token)]: { uid, role, createdAt, exp } }. The raw
// bearer token NEVER touches disk — only its hash, the same discipline
// as the password-reset tokens below. Expiry semantics are unchanged
// (30-day server-side TTL, SESSION_TTL_MS); expired records are pruned
// lazily when presented, and once at boot. Auth gates are untouched:
// auth() still resolves the live user record and every requireRole
// check reads the user's CURRENT role from db.users.
const SERVER_STARTED_MS = Date.now();
const SERVER_STARTED_AT = new Date(SERVER_STARTED_MS).toISOString();
function sessionStore() { if (!db.sessions || typeof db.sessions !== 'object' || Array.isArray(db.sessions)) db.sessions = {}; return db.sessions; }
function pruneExpiredSessions() { const store = sessionStore(); const now = Date.now(); let n = 0; for (const h of Object.keys(store)) { const r = store[h]; if (!r || !(Number(r.exp) > now)) { delete store[h]; n++; } } return n; }

function id(p) { return p + '-' + crypto.randomBytes(3).toString('hex').toUpperCase(); }
// v80.8 (audit #2): ids that ARE bearer credentials — the public cart /
// invoice / estimate(request) links — get 72 bits of entropy instead of
// 24. Only NEW records mint these; every existing record keeps its old
// id and keeps resolving (lookups are exact-match, format-agnostic).
function linkId(p) { return p + '-' + crypto.randomBytes(9).toString('hex').toUpperCase(); }
// v80.7 fix #1 (audit #1): scryptSync THROWS on non-string input — a
// JSON body like {"password":12345678} killed the whole process via
// login/signup. Coerce at this boundary so the hash functions can
// never throw on shape; handlers additionally reject non-strings.
function hashPw(pw) { const s = crypto.randomBytes(16).toString('hex'); return s + ':' + crypto.scryptSync(String(pw == null ? '' : pw), s, 64).toString('hex'); }
let DUMMY_PW_HASH = '';
function dummyPwHash() { if (!DUMMY_PW_HASH) DUMMY_PW_HASH = hashPw('dummy-' + crypto.randomBytes(8).toString('hex')); return DUMMY_PW_HASH; }
function checkPw(pw, stored) { // v101 (BAJA-3): malformed stored values still pay the full scrypt cost against a dummy salt — no early-exit timing tell; the comparison is on raw bytes with an explicit length gate
  const parts = String(stored || '').split(':'); const s = parts[0], h = parts[1];
  if (!s || !h || !/^[a-f0-9]+$/i.test(h)) { try { crypto.scryptSync(String(pw == null ? '' : pw), 'ghs-malformed-stored', 64); } catch (e) {} return false; }
  const t = crypto.scryptSync(String(pw == null ? '' : pw), s, 64);
  const exp = Buffer.from(h, 'hex');
  return exp.length === t.length && crypto.timingSafeEqual(exp, t); }
function pubUser(u) { const membershipPlan = membershipPlanOf(u); const captainArea = (u.role === 'worker' && Array.isArray(db.areas)) ? db.areas.find(a => a.captainId && a.captainId === u.id) : null; return { id: u.id, name: u.name, email: u.email, role: u.role, phone: u.phone || '', serviceAddress: u.serviceAddress || '', zipCode: u.zipCode || '', homeType: u.homeType || '', yardSize: u.yardSize || '', homeNotes: u.homeNotes || '', startPreference: normalizeStartPreference(u.startPreference), status: u.status || 'active', workerClass: u.role === 'worker' ? (u.workerClass === 'ayudante' ? 'ayudante' : 'tecnico') : undefined, skills: u.skills || [], vehicle: u.vehicle || '', profile: u.profile || {}, homeCareStatus: u.homeCareStatus || 'none', homeCareSince: u.homeCareSince || null, homeCareCancelAt: u.homeCareCancelAt || null, membershipPlan, membershipType: membershipPlan.type, membershipVisitsPerMonth: membershipPlan.visitsPerMonth, freeEstimateUsed: !!u.freeEstimateUsed, freeMonthAvailable: homeCareTrialEligible(u), lang: (u.lang === 'es' || u.lang === 'en') ? u.lang : null, favorites: cleanMenuIdList(u.favorites, 24), recents: cleanMenuIdList(u.recents, 8), payoutsSetup: u.stripeAccountId ? (!!u.stripePayoutsReady ? 'ready' : 'pending') : 'none', payoutsReady: !!u.stripePayoutsReady, locOptIn: u.role === 'worker' ? !!u.locOptInAt : undefined, lastLoc: u.role === 'worker' ? (u.lastLoc || null) : undefined, captainAreaId: captainArea ? captainArea.id : null, captainAreaName: captainArea ? captainArea.name : null, createdAt: u.createdAt, photo: u.role === 'worker' ? workerPhotoOf(u) : undefined, tradeSkills: u.role === 'worker' ? tradeSkillsOf(u) : undefined, skillsRated: u.role === 'worker' ? skillsRatedCount(u) : undefined, availability: u.role === 'worker' ? publicAvailability(u) : undefined }; }
function send(res, code, obj, headers) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': typeof obj === 'string' ? 'text/html; charset=utf-8' : 'application/json' }, headers || {}));
  res.end(body);
}
// v98: gzip-aware serving for the app shell and its extracted text assets.
// The 1.36MB single-file page became a ~125KB shell + /app.js + /app.css
// (the inline script/styles moved out byte-identical); clients that accept
// gzip get the compressed body, everyone else the raw file. Bodies are
// cached per file mtime+size, so a redeploy never serves stale bytes.
const textFileCache = new Map();
function serveTextFile(req, res, file, contentType, cacheControl) {
  let st;
  try { st = fs.statSync(file); } catch (e) { res.writeHead(404); return res.end('not found'); }
  let ent = textFileCache.get(file);
  if (!ent || ent.mtimeMs !== st.mtimeMs || ent.size !== st.size) {
    const raw = fs.readFileSync(file);
    ent = { mtimeMs: st.mtimeMs, size: st.size, raw, gz: zlib.gzipSync(raw) };
    textFileCache.set(file, ent);
  }
  const headers = { 'Content-Type': contentType, 'Vary': 'Accept-Encoding' };
  if (cacheControl) headers['Cache-Control'] = cacheControl;
  if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
    headers['Content-Encoding'] = 'gzip';
    res.writeHead(200, headers);
    return res.end(ent.gz);
  }
  res.writeHead(200, headers);
  return res.end(ent.raw);
}
function readBody(req) { return new Promise(r => { let b = ''; let over = false; req.on('data', c => { if (!over) { b += c; if (b.length > MAX_BODY_BYTES) { over = true; b = ''; } } }); req.on('end', () => { if (over) return r({ __tooLarge: true }); try { r(JSON.parse(b || '{}')); } catch (e) { r({}); } }); }); }
function sessionUserId(token) {
  if (!token) return null;
  const store = sessionStore();
  const s = store[sha256hex(token)];
  if (!s) return null;
  if (Date.now() > s.exp) { delete store[sha256hex(token)]; return null; } // lazy prune; the removal persists on the next save()
  return s.uid;
}
function auth(req) {
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (bearer) { const uid = sessionUserId(bearer); if (uid) return db.users.find(u => u.id === uid) || null; }
  const cookie = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('ghs_session='));
  if (!cookie) return null;
  const uid = sessionUserId(cookie.slice('ghs_session='.length));
  return db.users.find(u => u.id === uid) || null;
}
function newSession(u) {
  const token = crypto.randomBytes(32).toString('hex'); const now = Date.now();
  const store = sessionStore();
  store[sha256hex(token)] = { uid: u.id, role: u.role || '', createdAt: now, exp: now + SESSION_TTL_MS };
  // v101 (M12): cap live sessions per account at 50 — the oldest are
  // pruned. (50 sits far above any human's device count — Gabriel
  // included — while still bounding a stolen-credential sprawl.
  // Privilege changes already rotate everything: a password reset
  // invalidates ALL sessions, and demotion kills a worker's. The
  // 30-day TTL is unchanged.)
  const mine = Object.keys(store).filter(h => store[h] && store[h].uid === u.id).sort((a, b) => (store[a].createdAt || 0) - (store[b].createdAt || 0));
  while (mine.length > 50) { const h = mine.shift(); delete store[h]; }
  save(); return token;
}
function invalidateSessionsFor(userId) { const store = sessionStore(); let n = 0; for (const h of Object.keys(store)) { if (store[h] && store[h].uid === userId) { delete store[h]; n++; } } if (n) save(); }
function dropSession(token) { if (!token) return; const store = sessionStore(); const h = sha256hex(token); if (store[h]) { delete store[h]; save(); } }
function isHttpsReq(req) {
  // v101 (M13): the Secure-cookie decision reads the RIGHTMOST
  // x-forwarded-proto value (the platform edge's own claim) — a
  // client-supplied proto value to the left can no longer strip the
  // Secure flag. A directly-encrypted socket also counts.
  if (req.socket && req.socket.encrypted) return true;
  const parts = String((req.headers && req.headers['x-forwarded-proto']) || '').split(',').map(x => x.trim()).filter(Boolean);
  return parts.length > 0 && parts[parts.length - 1] === 'https';
}
function sessionCookie(token, req) { return 'ghs_session=' + token + '; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000' + (isHttpsReq(req) ? '; Secure' : ''); }
function clientIp(req) {
  // v101 (ALTA-4): the FIRST XFF entry is client-supplied — rotating it
  // defeated every IP-keyed brake (login throttle, public-link miss
  // budget). The RIGHTMOST entry is the one the platform edge appended
  // for the connection IT received. Documented assumption: exactly one
  // trusted proxy hop (Render's edge) sits in front of the app, so the
  // rightmost hop is the edge-observed peer; anything left of it is
  // untrusted decoration.
  const hops = String((req.headers && req.headers['x-forwarded-for']) || '').split(',').map(x => x.trim()).filter(Boolean);
  return (hops.length ? hops[hops.length - 1] : '') || (req.socket && req.socket.remoteAddress) || 'unknown';
}
// ---------- Password reset (added 2026-10-21, v20) ----------
// "Forgot my password": the raw token only ever travels in the emailed
// link; the user record keeps ONLY its sha256 hash + a 60-minute expiry
// (u.pwReset = { hash, expiresAt }). A new request replaces the old token,
// a successful reset consumes it, and every existing session for the
// account is invalidated at reset. The endpoint answers identically
// whether or not the email has an account — no account enumeration.
function sha256hex(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
const pwResetAttempts = new Map(); // email -> [ms timestamps], in-memory rate limit
function pwResetRateOk(email) {
  const now = Date.now();
  const recent = (pwResetAttempts.get(email) || []).filter(ts => now - ts < 3600000);
  if (recent.length >= 5) { pwResetAttempts.set(email, recent); return false; }
  recent.push(now); pwResetAttempts.set(email, recent); return true;
}
const PW_RESET_GENERIC = 'If that email has an account, we\'ve sent a reset link';
const PW_RESET_GENERIC_ES = 'Si ese correo tiene una cuenta, te mandamos un link para restablecerla';
// ---------- Login throttle (v33 security) ----------
// Failed sign-ins are counted per IP + email over a 15-minute window; past
// the cap the endpoint answers 429 until the window slides. A successful
// sign-in clears the record. In-memory like the reset limiter — a restart
// forgives the counters, which is acceptable for v1.
const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000, LOGIN_MAX_FAILS = 10;
function loginKey(req, email) { return clientIp(req) + '|' + String(email || '').toLowerCase(); }
function loginBlockedSecs(req, email) {
  const k = loginKey(req, email);
  const rec = loginAttempts.get(k);
  if (!rec) return 0;
  const now = Date.now();
  rec.fails = rec.fails.filter(ts => now - ts < LOGIN_WINDOW_MS);
  if (!rec.fails.length) { loginAttempts.delete(k); return 0; }
  return rec.fails.length >= LOGIN_MAX_FAILS ? Math.max(1, Math.ceil((rec.fails[0] + LOGIN_WINDOW_MS - now) / 1000)) : 0;
}
function noteLoginFailure(req, email) { const k = loginKey(req, email); const rec = loginAttempts.get(k) || { fails: [] }; rec.fails.push(Date.now()); loginAttempts.set(k, rec); }
// ---------- Public-link guard (v80.8, audit #2) ----------
// The cart / invoice / estimate / join ids are bearer credentials: the
// link IS the credential. New ids carry 72 bits (linkId, above), but the
// links minted before v80.8 carry only 24 — so the public lookup surface
// also counts UNRESOLVED-id lookups per IP and locks itself for that IP
// once they pile up: a 24-bit space that needed ~10^5–10^6 requests to
// hit is impractical against an 80-misses-per-10-minutes budget, and the
// 72-bit ids are out of reach entirely. Resolved lookups are never
// counted; existing links keep working exactly as before.
const publicMisses = new Map(); // clientIp -> [ms timestamps]
const PUBLIC_MISS_WINDOW_MS = 10 * 60 * 1000, PUBLIC_MISS_MAX = 80;
function publicMissList(req) {
  const k = clientIp(req);
  const now = Date.now();
  const arr = (publicMisses.get(k) || []).filter(ts => now - ts < PUBLIC_MISS_WINDOW_MS);
  if (arr.length) publicMisses.set(k, arr); else publicMisses.delete(k);
  return arr;
}
function publicLinkBlocked(req) { return publicMissList(req).length >= PUBLIC_MISS_MAX; }
function notePublicMiss(req) { const arr = publicMissList(req); arr.push(Date.now()); publicMisses.set(clientIp(req), arr); }
// Generic in-memory sliding-window limiter (v101): returns true when
// the key has EXCEEDED max hits inside the window (the current hit
// counts). Same in-memory discipline as the login throttle — a
// restart forgives the counters, acceptable for backstop throttles.
const rateLimitBuckets = new Map();
function rateLimitHit(key, max, windowMs) {
  const now = Date.now();
  const arr = (rateLimitBuckets.get(key) || []).filter(ts => now - ts < windowMs);
  arr.push(now);
  rateLimitBuckets.set(key, arr);
  return arr.length > max;
}
// v101 (M20): creating Stripe checkout sessions / payment intents is
// unauthenticated on the public links and was completely unthrottled —
// a backstop cap per IP shared by every creation route. The limit sits
// far above any human pace; it exists to cut scripted abuse.
function checkoutCreateBlocked(req) { return rateLimitHit('checkout-create:' + clientIp(req), 2000, 600000); }
// v101 (M17): legacy 24-bit bearer ids (minted before v80.8's linkId)
// still resolve — live customer links in the books use them, and
// retiring them would break real proposals. Instead: every SUCCESSFUL
// resolution of a legacy-format id on a public page is audit-logged
// (throttled to one entry per id per hour), and the miss budget that
// guards guessing now keys on the unspoofable rightmost-hop IP
// (ALTA-4). New records keep minting 72-bit ids.
const legacyLinkSeen = new Map();
function noteLegacyLinkUse(kind, idStr, req) {
  const suffix = String(idStr || '').split('-').pop() || '';
  if (!/^[0-9A-Fa-f]{1,6}$/.test(suffix)) return;
  const key = kind + ':' + idStr;
  const now = Date.now();
  if (legacyLinkSeen.has(key) && now - legacyLinkSeen.get(key) < 3600000) return;
  legacyLinkSeen.set(key, now);
  audit(null, 'public.legacy_link_use', String(idStr), kind + ' link (legacy 24-bit id) resolved from ' + clientIp(req));
}
// Which public credential family a path resolves against — null when the
// path is not a public credential lookup at all.
function publicCredTarget(p) {
  let m = p.match(/^\/cart\/([\w-]+)$/) || p.match(/^\/api\/carts\/([\w-]+)\/(?:checkout|member-check|embedded-checkout|embedded-confirm)$/);
  if (m) return { kind: 'cart', id: m[1] };
  m = p.match(/^\/invoice\/([\w-]+)$/) || p.match(/^\/api\/invoices\/([\w-]+)\/(?:pay|schedule)$/);
  if (m) return { kind: 'invoice', id: m[1] };
  m = p.match(/^\/estimate\/([\w-]+)(?:\/(?:approve|decline|option|member-check|member-apply|join-checkout))?$/) || p.match(/^\/api\/requests\/([\w-]+)\/hold\/customer-balance$/);
  if (m) return { kind: 'request', id: m[1] };
  m = p.match(/^\/join\/([\w-]+)$/);
  if (m) return { kind: 'invite', id: m[1] };
  return null;
}
function publicCredResolves(t) {
  if (t.kind === 'cart') return cartsOf().some(x => x.id === t.id);
  if (t.kind === 'invoice') return (db.invoices || []).some(x => x.id === t.id);
  if (t.kind === 'request') return db.requests.some(x => x.id === t.id);
  if (t.kind === 'invite') return invitesOf().some(x => x.id === t.id);
  return true;
}
async function sendPasswordResetEmail(u, token) {
  const link = appBase() + '/#reset=' + token;
  if (userLangOf(u) === 'es') {
    const htmlEs = mailShell('Restablece tu contraseña',
      '<p style="margin:6px 0">Hola ' + escMail(u.name || '') + ', recibimos una solicitud para restablecer la contraseña de tu cuenta de General Handyman Solutions.</p>'
      + '<p style="margin:6px 0"><a href="' + link + '" style="background:#d92323;color:#fff;padding:12px 18px;text-decoration:none;font-weight:bold;display:inline-block">Crear una contraseña nueva</a></p>'
      + '<p style="margin:6px 0">O abre este link: ' + escMail(link) + '</p>'
      + '<p style="margin:6px 0">Este link vence en 1 hora. Si no pediste restablecer tu contraseña, ignora este correo — tu contraseña no cambia.</p>', undefined, 'es');
    const textEs = ['General Handyman Solutions — restablece tu contraseña', '', 'Hola ' + (u.name || '') + ', recibimos una solicitud para restablecer la contraseña de tu cuenta.', 'Abre este link para crear una contraseña nueva: ' + link, 'Este link vence en 1 hora. Si no pediste restablecer tu contraseña, ignora este correo — tu contraseña no cambia.'].join('\n');
    return sendMail({ to: [u.email], replyTo: OWNER_EMAIL, subject: 'Restablece tu contraseña — General Handyman Solutions', html: htmlEs, text: textEs });
  }
  const html = mailShell('Reset your password',
    '<p style="margin:6px 0">Hi ' + escMail(u.name || 'there') + ', we got a request to reset the password for your General Handyman Solutions account.</p>'
    + '<p style="margin:6px 0"><a href="' + link + '" style="background:#d92323;color:#fff;padding:12px 18px;text-decoration:none;font-weight:bold;display:inline-block">Set a new password</a></p>'
    + '<p style="margin:6px 0">Or open this link: ' + escMail(link) + '</p>'
    + '<p style="margin:6px 0">This link expires in 1 hour. If you did not request a password reset, you can ignore this email — your password will not change.</p>');
  const text = ['General Handyman Solutions — reset your password', '', 'Hi ' + (u.name || 'there') + ', we got a request to reset the password for your account.', 'Open this link to set a new password: ' + link, 'This link expires in 1 hour. If you did not request a password reset, you can ignore this email — your password will not change.'].join('\n');
  return sendMail({ to: [u.email], replyTo: OWNER_EMAIL, subject: 'Reset your password — General Handyman Solutions', html, text });
}
function requireRole(user, roles, res) { if (!user) { send(res, 401, { error: 'login required' }); return false; } if (!roles.includes(user.role)) { send(res, 403, { error: 'not allowed' }); return false; } return true; }
// ---------- notifications ----------
// v80 P1-4: every notification carries a STRUCTURED TARGET — the route
// (+ object) the notice is ABOUT — so the bell rows are tappable and the
// Web Push lands on the thing itself, not the app root. Targets are
// SPA hashes ('#req=<id>', '#job=<id>', '#wjob=<id>', '#worker',
// '#memberships') or public page paths ('/cart/<id>', '/estimate/<id>',
// '/invoice/<id>'). Callers pick the target that matches the RECIPIENT's
// role: a worker only ever receives worker-side targets, so a notice can
// never route a technician onto a customer surface (the v79 guards stay
// as the backstop). Legacy rows without a target just open the app.
// v80.26 P1-4 (completion): the destination is now stored AS DATA —
// targetType + targetId next to the route string — from ONE route map,
// so the three surfaces (in-app bell, foreground browser Notification,
// Web Push) can never disagree about where a tap lands. Callers may
// pass the destination as { type, id } instead of a route string; the
// map resolves it, and route strings from older callers are parsed back
// into the same structured fields. A notice with no valid destination
// stores empty fields and renders as a plain, untappable row.
const NOTIF_ID_ROUTES = { request: '#req=', job: '#job=', workerJob: '#wjob=', yardVisit: '#yard=', workerYardVisit: '#wyard=', invoice: '/invoice/', estimate: '/estimate/', cart: '/cart/' };
const NOTIF_SECTION_ROUTES = { membership: '#memberships', worker: '#worker', adminYard: '#yard-calendar' };
function notifRouteFor(type, targetId) {
  if (NOTIF_ID_ROUTES[type] && /^[\w-]+$/.test(String(targetId || ''))) return NOTIF_ID_ROUTES[type] + targetId;
  if (NOTIF_SECTION_ROUTES[type]) return NOTIF_SECTION_ROUTES[type];
  return '';
}
function parseNotifTarget(target) {
  const s = typeof target === 'string' ? target : '';
  let m = s.match(/^#(req|job|wjob|yard|wyard)=([\w-]+)$/);
  if (m) return { targetType: { req: 'request', job: 'job', wjob: 'workerJob', yard: 'yardVisit', wyard: 'workerYardVisit' }[m[1]], targetId: m[2] };
  m = s.match(/^\/(invoice|estimate|cart)\/([\w-]+)$/);
  if (m) return { targetType: m[1], targetId: m[2] };
  for (const k in NOTIF_SECTION_ROUTES) if (s === NOTIF_SECTION_ROUTES[k]) return { targetType: k, targetId: '' };
  return { targetType: '', targetId: '' };
}
function notify(userId, type, text, target) {
  if (!userId || !text) return;
  if (target && typeof target === 'object') target = notifRouteFor(target.type, target.id);
  const dest = parseNotifTarget(target);
  if (!Array.isArray(db.notifications)) db.notifications = [];
  db.notifications.push({ id: id('NTF'), userId, type: type || 'info', text, target: typeof target === 'string' ? target.slice(0, 200) : '', targetType: dest.targetType, targetId: dest.targetId, read: false, at: new Date().toISOString() });
  if (db.notifications.length > 2000) db.notifications = db.notifications.slice(-2000);
  // v66: the same event also goes out as a real Web Push (phone buzzes
  // with the app closed). Fire-and-forget — a push failure never touches
  // the flow that raised the notification.
  sendPushToUser(userId, { type: type || 'info', text, url: (typeof target === 'string' && target) ? target : '/', targetType: dest.targetType, targetId: dest.targetId }).catch(() => {});
}
// ---------- Web Push (v66, Gabriel: alerts must reach them with the app closed) ----------
// Zero-dependency RFC 8291 (aes128gcm payload encryption) + RFC 8292
// (VAPID) on Node's crypto. The VAPID keypair is generated ONCE by the
// server and kept in db.settings — the private key never enters the repo,
// an env file, or a chat. Subscriptions live in db.pushSubs[userId]
// (dedupe by endpoint, capped, pruned when the push service says
// 404/410). If a client never subscribes, notify() behaves exactly as
// before — push is a pure add-on.
function b64u(buf) { return Buffer.from(buf).toString('base64url'); }
function vapidKeys() {
  const s = db.settings = db.settings || {};
  if (s.vapid && s.vapid.publicKey && s.vapid.jwk && s.vapid.jwk.d) return s.vapid;
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pub = kp.publicKey.export({ format: 'jwk' });
  const priv = kp.privateKey.export({ format: 'jwk' });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(pub.x, 'base64url'), Buffer.from(pub.y, 'base64url')]);
  s.vapid = { publicKey: raw.toString('base64url'), jwk: { x: pub.x, y: pub.y, d: priv.d }, createdAt: new Date().toISOString() };
  save();
  return s.vapid;
}
function vapidJwt(endpoint) {
  const keys = vapidKeys();
  const priv = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x: keys.jwk.x, y: keys.jwk.y, d: keys.jwk.d }, format: 'jwk' });
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: process.env.VAPID_SUBJECT || 'mailto:generalhandymans@gmail.com' }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key: priv, dsaEncoding: 'ieee-p1363' });
  return head + '.' + body + '.' + b64u(sig);
}
function hkdfExpand(prk, info, len) {
  return crypto.createHmac('sha256', prk).update(Buffer.concat([info, Buffer.from([1])])).digest().subarray(0, len);
}
function encryptPushPayload(sub, payloadStr) {
  const uaPub = Buffer.from(sub.keys.p256dh, 'base64url');
  const auth = Buffer.from(sub.keys.auth, 'base64url');
  const eph = crypto.createECDH('prime256v1'); eph.generateKeys();
  const asPub = eph.getPublicKey();
  const secret = eph.computeSecret(uaPub);
  const prkKey = crypto.createHmac('sha256', auth).update(secret).digest();
  const ikm = hkdfExpand(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32);
  const salt = crypto.randomBytes(16);
  const prk = crypto.createHmac('sha256', salt).update(ikm).digest();
  const cek = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\0'), 12);
  const plain = Buffer.concat([Buffer.from(payloadStr, 'utf8'), Buffer.from([2])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096, 0);
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, ct]);
}
async function sendPushToUser(userId, note) {
  const subs = (db.pushSubs && db.pushSubs[userId]) || [];
  if (!subs.length) return;
  const keys = vapidKeys();
  const payload = JSON.stringify({ title: 'General Handyman Solutions', body: String(note.text || '').slice(0, 180), url: (typeof note.url === 'string' && note.url) ? note.url : '/', targetType: String(note.targetType || ''), targetId: String(note.targetId || ''), tag: String(note.type || 'ghs').slice(0, 32) });
  for (const sub of subs.slice()) {
    try {
      const body = encryptPushPayload(sub, payload);
      const r = await fetch(sub.endpoint, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'aes128gcm', 'TTL': '86400', 'Urgency': 'high', 'Authorization': 'vapid t=' + vapidJwt(sub.endpoint) + ', k=' + keys.publicKey }, body });
      if (r.status === 404 || r.status === 410) {
        db.pushSubs[userId] = db.pushSubs[userId].filter(x => x.endpoint !== sub.endpoint);
        save();
      }
    } catch (e) { /* a dead endpoint must never break the app */ }
  }
}
function notifyAdmins(type, text, target) { db.users.filter(u => u.role === 'admin').forEach(a => notify(a.id, type, text, target)); }
// ---------- v80 P1-1: claim orphan history by email ----------
// Requests/orders a guest created BEFORE having an account carry their
// email but customerId null — when that person later signs up (or logs
// in) with the SAME email, the history becomes theirs: requests, the
// jobs hanging off them, invoices addressed to the email, and the
// account stamp on Gabriel-issued carts (the same email matching the
// v79 proposals use). STRICT privacy rule: a record is claimed ONLY
// when it has NO owner yet and its stored contact email exactly
// matches the account email — a record owned by somebody else is never
// touched. Idempotent (a second login finds everything already linked)
// and audited like every other claim.
function claimOrphanRecords(u) {
  if (!u || u.role !== 'customer' || !u.email) return 0;
  const em = String(u.email).toLowerCase();
  let nReq = 0, nJob = 0, nInv = 0, nCart = 0;
  const claimedReqIds = new Set();
  for (const r of (db.requests || [])) {
    if (!r.customerId && (r.customerEmail || '').toLowerCase() === em) { r.customerId = u.id; claimedReqIds.add(r.id); nReq++; }
  }
  if (claimedReqIds.size) {
    for (const j of (db.jobs || [])) {
      if (!j.customerId && j.requestId && claimedReqIds.has(j.requestId)) { j.customerId = u.id; nJob++; }
    }
  }
  for (const inv of (db.invoices || [])) {
    if (!inv.customerId && (inv.customerEmail || '').toLowerCase() === em) { inv.customerId = u.id; nInv++; }
  }
  for (const c of cartsOf()) {
    if (!c.accountId && cartProposalEmail(c) === em) { c.accountId = u.id; nCart++; }
  }
  const total = nReq + nJob + nInv + nCart;
  if (total > 0) {
    audit(u, 'account.claim_orphans', u.id, 'email match claimed: ' + nReq + ' request(s), ' + nJob + ' job(s), ' + nInv + ' invoice(s), ' + nCart + ' cart(s)');
    save();
  }
  return total;
}
// ---------- Admin audit log (v33 security) ----------
// Every admin action and money movement lands here (who, what, which
// record, when) so Gabriel can review the trail in his panel. Capped at
// the newest 500 entries; served only by GET /api/admin/audit.
function audit(actor, action, target, detail) {
  if (!Array.isArray(db.auditLog)) db.auditLog = [];
  db.auditLog.push({ id: id('AUD'), at: new Date().toISOString(), actorId: actor ? actor.id : null, actorEmail: actor ? (actor.email || '') : '', action: String(action || ''), target: String(target || ''), detail: String(detail || '').slice(0, 300) });
  if (db.auditLog.length > 500) db.auditLog = db.auditLog.slice(-500);
}
function workerAreas(w) {
  const prof = w.profile || {};
  const raw = prof.areas || prof.serviceAreas || prof.wAreas || '';
  const list = Array.isArray(raw) ? raw : String(raw).split(/[,;]/);
  return list.map(s => String(s).toLowerCase().trim()).filter(Boolean);
}
// ---------- Worker trade skills + availability (v41 — owner design 2026-10-23) ----------
// Seven skill boxes, handyman (general) first. HVAC is a RATING CATEGORY
// ONLY — it is not a customer service and never enters the menu. Each box:
// the worker's SELF rating 1..5 (1 = knows nothing, 2 = a little/helper,
// 3 = good, works solo, 4 = advanced, 5 = master) + whether he HAS THE
// TOOLS for that trade. The Team (admin) may stamp a VERIFIED level per
// trade; the effective level used for dispatch is verified ?? self.
// Storage: u.tradeSkills = { key: { level, tools, verified } } — a fresh
// field, deliberately NOT the legacy u.skills name-list / profile.skills
// text (those stay untouched for the application form + admin cards).
// Nothing here is gated on account age: accounts created under the old
// model edit the same fields from the worker panel, prefilled from their
// existing profile. Skill numbers are NEVER customer-facing.
const TRADE_SKILLS = [
  { key: 'handyman', en: 'Handyman (general)', es: 'Handyman (general)' },
  { key: 'carpentry', en: 'Carpentry', es: 'Carpintería' },
  { key: 'electrical', en: 'Electrical', es: 'Electricidad' },
  { key: 'plumbing', en: 'Plumbing', es: 'Plomería' },
  { key: 'gardening', en: 'Gardening / Yard', es: 'Jardinería' },
  { key: 'hvac', en: 'HVAC', es: 'HVAC (aire / calefacción)' },
  { key: 'mechanic', en: 'Mechanic', es: 'Mecánica' }
];
const TRADE_KEYS = TRADE_SKILLS.map(t => t.key);
function cleanLevel(v) { const n = parseInt(v, 10); return (n >= 1 && n <= 5) ? n : null; }
// Merge a worker-supplied ratings object into the stored shape. Verified
// levels are Team-only: worker input can never create or erase them, and
// clearing a self rating (key: null) keeps the Team's verification.
function mergeTradeSkills(existing, input) {
  const out = {};
  const prev = (existing && typeof existing === 'object') ? existing : {};
  for (const k of TRADE_KEYS) {
    const p = prev[k] || null;
    let level = p ? cleanLevel(p.level) : null;
    let tools = p ? !!p.tools : false;
    const verified = p ? cleanLevel(p.verified) : null;
    if (input && Object.prototype.hasOwnProperty.call(input, k)) {
      const v = input[k];
      if (v === null) { level = null; tools = false; }
      else if (v && typeof v === 'object') {
        const lv = cleanLevel(v.level);
        if (lv !== null) level = lv;
        if (v.tools !== undefined) tools = !!v.tools;
      }
    }
    if (level !== null || verified !== null) out[k] = { level, tools, verified };
  }
  return out;
}
// Normalized 7-box view for API payloads (worker panel, admin, captains).
// Every key is present; unrated boxes are null. effective = verified ?? self.
function tradeSkillsOf(u) {
  const stored = (u && u.tradeSkills && typeof u.tradeSkills === 'object') ? u.tradeSkills : {};
  const out = {};
  for (const k of TRADE_KEYS) {
    const e = stored[k];
    if (!e) { out[k] = null; continue; }
    const level = cleanLevel(e.level);
    const verified = cleanLevel(e.verified);
    if (level === null && verified === null) { out[k] = null; continue; }
    out[k] = { level, tools: !!e.tools, verified, effective: verified !== null ? verified : level };
  }
  return out;
}
function skillsRatedCount(u) { const v = tradeSkillsOf(u); return TRADE_KEYS.filter(k => v[k] && v[k].level !== null).length; }
function effectiveSkill(u, key) { const v = tradeSkillsOf(u)[key]; return v ? v.effective : null; }
// ---------- Availability (v41) ----------
// u.availability = { preset: 'anytime'|'weekdays'|'weekends'|'custom',
// days: [0..6] (JS getDay: 0 = Sunday), paused: bool,
// shifts: ['morning'|'afternoon'|'evening'], onDemand: bool }.
// v75: shifts + onDemand ride the same record — the new-technician
// APPLICATION collects them with checkboxes (Gabriel, 2026-10-25).
// Legacy accounts have none — the default view is anytime / not paused,
// and their old free-text profile.availability stays as history.
const AVAIL_PRESETS = ['anytime', 'weekdays', 'weekends', 'custom'];
const AVAIL_SHIFTS = ['morning', 'afternoon', 'evening'];
function cleanAvailability(input, existing) {
  const out = { preset: 'anytime', days: [], paused: false, shifts: [], onDemand: false };
  const prev = (existing && typeof existing === 'object') ? existing : {};
  if (AVAIL_PRESETS.includes(prev.preset)) out.preset = prev.preset;
  if (Array.isArray(prev.days)) out.days = prev.days.filter(d => Number.isInteger(d) && d >= 0 && d <= 6);
  out.paused = !!prev.paused;
  if (Array.isArray(prev.shifts)) out.shifts = AVAIL_SHIFTS.filter(s => prev.shifts.includes(s));
  out.onDemand = !!prev.onDemand;
  if (input && typeof input === 'object') {
    if (input.preset !== undefined) {
      if (!AVAIL_PRESETS.includes(input.preset)) return { error: 'unknown availability preset' };
      out.preset = input.preset;
    }
    if (input.days !== undefined) {
      if (!Array.isArray(input.days)) return { error: 'days must be a list' };
      out.days = Array.from(new Set(input.days.map(d => parseInt(d, 10)).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))).sort();
    }
    if (input.paused !== undefined) out.paused = !!input.paused;
    if (input.shifts !== undefined) {
      if (!Array.isArray(input.shifts)) return { error: 'shifts must be a list' };
      out.shifts = AVAIL_SHIFTS.filter(s => input.shifts.includes(s));
    }
    if (input.onDemand !== undefined) out.onDemand = !!input.onDemand;
  }
  return { value: out };
}
function publicAvailability(u) { const c = cleanAvailability(null, u && u.availability); return c.value; }
function workerPaused(u) { return !!publicAvailability(u).paused; }
// ---------- Worker profile photo + duty location (v41) ----------
// The profile photo lives on u.profile.photo as a data URL. It is set
// ONLY from the worker's own profile editor (POST /api/me/worker-profile)
// or cleared by the Team (PATCH /api/workers/:id with photo: null) —
// never at signup. Validation mirrors the yard-visit photo rule exactly
// (strict data:image/...;base64 shape, <= 5,000,000 chars — v101).
function isPhotoDataUrl(x) {
  // v101 (ALTA-2): STRUCTURAL validation, not a prefix check. The value must
  // be exactly data:image/<png|jpeg|gif|webp>;base64,<pure base64> — the
  // payload charset (A-Za-z0-9+/=) contains no quotes, whitespace or angle
  // brackets, so a stored photo can never break out of an <img src="...">
  // attribute or smuggle an event handler, no matter who submitted it.
  if (typeof x !== 'string' || x.length > 5000000) return false;
  return /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(x);
}
function workerPhotoOf(u) { const p = u && u.profile && u.profile.photo; return isPhotoDataUrl(p) ? p : null; }
// Duty location feed: a worker shares his position WHILE LOGGED IN
// (u.liveLoc, separate from the job-trip j.liveLoc). The admin master
// map treats points older than this as offline.
const WORKER_LOC_FRESH_MS = 10 * 60 * 1000;
// ---------- Trade inference for dispatch (v41) ----------
// Which of the 7 boxes a job belongs to: known menu service ids first,
// then keywords on the free-text service. Unknown → handyman (general).
const MENU_TRADE = {
  'toilet-replacement': 'plumbing', 'faucet-replacement': 'plumbing', 'drain-unclog': 'plumbing', 'dishwasher-swap': 'plumbing', 'water-heater': 'plumbing', 'vanity-swap': 'plumbing',
  'ceiling-fan': 'electrical', 'ring-doorbell': 'electrical',
  'brake-pads': 'mechanic', 'battery-replacement': 'mechanic', 'alternator-replacement': 'mechanic', 'starter-replacement': 'mechanic', 'oil-change': 'mechanic',
  'yard-cleanup': 'gardening', 'green-waste': 'gardening',
  'door-slab-swap': 'carpentry', 'closet-organizer': 'carpentry',
  // v43: the full master list (98 orderable services) — every catalog id
  // maps to its master-list section trade so candidate ranking works for
  // the whole menu, not just the original 28.
  'closet-doors': 'carpentry', 'door-knob-install': 'carpentry', 'deadbolt-install': 'carpentry', 'deadbolt-knob-combo': 'carpentry', 'smart-lock-install': 'carpentry', 'door-adjustment': 'carpentry', 'weatherstripping': 'carpentry', 'screen-door-install': 'carpentry', 'sliding-door-service': 'carpentry', 'window-screen-repair': 'carpentry', 'pet-door-install': 'carpentry', 'furniture-assembly': 'carpentry', 'furniture-assembly-large': 'carpentry', 'floating-shelves': 'carpentry', 'cabinet-hardware-install': 'carpentry', 'baby-gate-install': 'carpentry', 'picture-mirror-hanging': 'carpentry', 'mirror-cabinet-install': 'carpentry', 'curtain-rod-install': 'carpentry', 'blinds-install': 'carpentry', 'blinds-install-deal': 'carpentry', 'baseboard-install': 'carpentry', 'baseboard-repair': 'carpentry', 'laminate-floor-repair': 'carpentry', 'carpet-repair': 'carpentry', 'transition-strip-install': 'carpentry', 'drywall-patch-small': 'carpentry', 'drywall-patch-medium': 'carpentry', 'drywall-holes-set': 'carpentry', 'paint-room': 'carpentry', 'paint-room-large': 'carpentry', 'paint-room-large-ceiling': 'carpentry', 'accent-wall-painting': 'carpentry', 'interior-door-painting': 'carpentry', 'fence-picket-repair': 'carpentry', 'fence-post-replacement': 'carpentry', 'deck-board-replacement': 'carpentry', 'gate-repair': 'carpentry',
  'tv-mounting': 'electrical', 'tv-mounting-large': 'electrical', 'soundbar-mounting': 'electrical', 'chandelier-swap': 'electrical', 'light-fixture-swap': 'electrical', 'exhaust-fan-swap': 'electrical', 'dimmer-switch-swap': 'electrical', 'smoke-co-detector-install': 'electrical', 'smart-thermostat-install': 'electrical', 'security-camera-install': 'electrical', 'garage-opener': 'electrical', 'holiday-lights': 'electrical', 'holiday-lights-two-story': 'electrical', 'holiday-lights-takedown': 'electrical', 'holiday-lights-takedown-two-story': 'electrical', 'tree-combo-small': 'electrical', 'tree-combo-medium': 'electrical', 'tree-combo-premium': 'electrical', 'window-ac-install': 'electrical',
  'toilet-repair': 'plumbing', 'garbage-disposal-swap': 'plumbing', 'showerhead-swap': 'plumbing', 'tub-shower-recaulk': 'plumbing', 'grab-bar-install': 'plumbing', 'p-trap-swap': 'plumbing', 'bidet-seat-install': 'plumbing', 'dryer-vent-cleaning': 'plumbing', 'washer-dryer-hookup': 'plumbing', 'bathroom-accessories-install': 'plumbing', 'hose-bibb-swap': 'plumbing',
  'gutter-cleaning': 'gardening', 'gutter-cleaning-two-story': 'gardening', 'pressure-washing': 'gardening', 'pressure-washing-large': 'gardening', 'sprinkler-irrigation': 'gardening', 'junk-minimum': 'gardening', 'junk-medium': 'gardening', 'junk-large': 'gardening', 'junk-full': 'gardening', 'junk-single-item': 'gardening', 'appliance-removal': 'gardening', 'mattress-removal': 'gardening', 'garage-cleanout': 'gardening', 'debris-removal': 'gardening', 'mailbox-install': 'gardening',
  'fuel-pump-replacement': 'mechanic', 'fuel-pump-tank-drop': 'mechanic', 'alternator-difficult': 'mechanic', 'spark-plug-v6v8': 'mechanic', 'turbo-replacement': 'mechanic', 'check-engine-diagnostics': 'mechanic', 'belt-hose-replacement': 'mechanic', 'spark-plug-replacement': 'mechanic', 'headlight-replacement': 'mechanic',
  'heavy-furniture-move': 'handyman'
};
function tradeForService(service, serviceId) {
  if (serviceId && MENU_TRADE[serviceId]) return MENU_TRADE[serviceId];
  const s = String(service || '').toLowerCase();
  if (/hvac|furnace|air\s?condition|heating|thermostat|calefac/.test(s)) return 'hvac';
  if (/plumb|faucet|drain|toilet|sink|water heater|pipe|sewer|disposal|plom/.test(s)) return 'plumbing';
  if (/electric|ceiling fan|doorbell|outlet|switch|light|elec/.test(s)) return 'electrical';
  if (/brake|alternator|starter|battery|oil change|mechanic|engine|transmission|mecán|mecan/.test(s)) return 'mechanic';
  if (/yard|lawn|garden|landscap|green waste|sprinkler|jard/.test(s)) return 'gardening';
  if (/carpentr|deck|fence|cabinet|door|carpint/.test(s)) return 'carpentry';
  return 'handyman';
}
// ---------- Area captains (v40 — MODELO-CAPITANES.md, owner-confirmed) ----------
// Gabriel is Nivel 1 "El General" — the title is his alone, never assigned
// or delegated. Captains command ONE area under him; Fairfield is his own
// base (seeded fixed: captain shows as "El General", NOT assignable, and
// accrues nothing). A captain's override is 5% FIXED of the job's charged
// labor total, paid from the HOUSE side — never deducted from the
// technician's pay — and accrues only when the job reaches
// 'Done — photos sent' with the payment actually captured. Exclusions
// mirror the client menu's member-discount exclusion set (the catalog's
// member:null entries): flat $75 services, junk removal and
// hauling / green waste. Captains never touch money, never set prices,
// never see other areas and never contact customers directly. Payouts are
// manual (the owner marks them paid); no Connect auto-transfers, no
// sign-up bounties (not signed yet), no customer-facing captain display.
const CAPTAIN_OVERRIDE_RATE = 0.05;
const CAPTAIN_EXCLUDED_SERVICE_IDS = ['oil-change', 'junk-minimum', 'junk-medium', 'junk-large', 'junk-full', 'green-waste', 'junk-single-item', 'appliance-removal', 'mattress-removal', 'garage-cleanout', 'debris-removal'];
const CAPTAIN_AREA_SEED = [
  { name: 'Fairfield', cities: ['Fairfield', 'Suisun City', 'Dixon', 'Rio Vista', 'Benicia'], fixed: true },
  { name: 'Vacaville', cities: ['Vacaville'] },
  { name: 'Vallejo', cities: ['Vallejo'] },
  { name: 'Napa', cities: ['Napa', 'Yountville', 'St Helena', 'American Canyon'] },
  { name: 'Antioch / Concord', cities: ['Antioch', 'Concord'] },
  { name: 'Santa Rosa / Marin', cities: ['Santa Rosa', 'Petaluma', 'San Rafael', 'Novato'] },
  { name: 'San Jose', cities: ['San Jose', 'Sunnyvale'] }
];
// v84 (Gabriel, 2026-11-07): worker CLASSIFICATION — every worker in the
// data is a TÉCNICO or an AYUDANTE, nobody unclassified. New applications
// must self-select the class at signup (enforced in /api/signup); this
// idempotent backfill classifies the EXISTING bench the one time the
// field is missing: the two standing helpers (Keotis Patterson and Jesús
// Lopez Barajaa — matched case/accent-insensitively, first + last name)
// land as 'ayudante', every other worker (active or on review) as
// 'tecnico'. Gabriel can reclassify anyone from the admin at any time
// (PATCH /api/workers/:id), so the default is safe.
function workerClassNameKey(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''); }
function ensureWorkerClasses() {
  let changed = false;
  for (const u of db.users) {
    if (!u || u.role !== 'worker') continue;
    if (u.workerClass === 'tecnico' || u.workerClass === 'ayudante') continue;
    const nm = workerClassNameKey(u.name);
    const isHelper = (nm.includes('keotis') && nm.includes('patterson')) || (nm.includes('jesus') && nm.includes('lopez'));
    u.workerClass = isHelper ? 'ayudante' : 'tecnico';
    changed = true;
  }
  if (changed) save();
}
function ensureCaptainState() {
  if (!Array.isArray(db.captainLedger)) db.captainLedger = [];
  if (!Array.isArray(db.captainPayouts)) db.captainPayouts = [];
  if (!Array.isArray(db.areas) || !db.areas.length) {
    db.areas = CAPTAIN_AREA_SEED.map((s, i) => ({ id: 'AREA-' + (i + 1), name: s.name, cities: s.cities.slice(), fixed: !!s.fixed, captainId: s.fixed ? 'general' : null, createdAt: new Date().toISOString() }));
  }
}
function normAreaCity(s) { return String(s || '').trim().toLowerCase().replace(/\s+/g, ' '); }
function areaForCity(city) {
  ensureCaptainState();
  const c = normAreaCity(city);
  if (!c) return null;
  return db.areas.find(a => (a.cities || []).some(x => normAreaCity(x) === c)) || null;
}
function areaById(areaId) { ensureCaptainState(); return db.areas.find(a => a.id === areaId) || null; }
function captainAreaOf(workerId) { ensureCaptainState(); return db.areas.find(a => a.captainId && a.captainId === workerId) || null; }
function captainOutstanding(captainId) {
  ensureCaptainState();
  return money(db.captainLedger.filter(e => e.captainId === captainId).reduce((s, e) => s + (Number(e.amount) || 0) - (Number(e.paidAmount) || 0), 0));
}
function captainPaidOut(captainId) {
  ensureCaptainState();
  return money(db.captainPayouts.filter(x => x.captainId === captainId).reduce((s, x) => s + (Number(x.amount) || 0), 0));
}
// The job's charged labor total, from money that ACTUALLY landed: captured
// request holds first (the Stripe trail), else a PAID invoice linked to the
// job/request (the manual cash/Zelle trail). 0 = not captured yet.
function captainChargedAmount(j) {
  const r = j.requestId ? db.requests.find(x => x.id === j.requestId) : null;
  if (r && Array.isArray(r.holds)) {
    const capCents = r.holds.filter(h => h && h.status === 'captured').reduce((s, h) => s + (Number(h.capturedCents) || 0), 0);
    if (capCents > 0) return money(capCents / 100);
  }
  // v44: pay-in-full order payments land on r.payment (no holds anymore) —
  // that money ACTUALLY landed too, so it counts for the override exactly
  // like a captured hold did.
  if (r && r.payment && r.payment.status === 'paid') return money((Number(r.payment.amountCents) || 0) / 100);
  if (r && r.payment && r.payment.status === 'partially_refunded') return money(((Number(r.payment.amountCents) || 0) - (Number(r.payment.refundedCents) || 0)) / 100);
  const inv = (db.invoices || []).find(x => x.status === 'paid' && ((x.jobId && x.jobId === j.id) || (j.requestId && x.requestId && x.requestId === j.requestId)));
  if (inv) return money(inv.paidAmount || inv.total || 0);
  return 0;
}
function captainJobExclusion(j, r, charged) {
  const sid = r && r.menuOrder && r.menuOrder.serviceId;
  if (sid && CAPTAIN_EXCLUDED_SERVICE_IDS.includes(sid)) return 'excluded service';
  const svc = String(j.service || (r && r.service) || '').toLowerCase();
  if (/junk|green[\s-]?waste|hauling|haul[\s-]?away/.test(svc)) return 'excluded service';
  if (money(charged) === 75) return 'flat $75 service';
  return '';
}
// Idempotent: j.captainOverride stamps the final decision (accrued entry, or
// a permanent skip: no matching area / El General's own area / excluded
// service). "No captain yet" and "not captured yet" are NOT stamped — the
// payout-style sweep retries them, so a late capture or a later assignment
// still accrues, exactly once.
function accrueCaptainOverride(j) {
  try {
    if (!j || j.captainOverride || j.status !== 'Done — photos sent') return false;
    ensureCaptainState();
    const r = j.requestId ? db.requests.find(x => x.id === j.requestId) : null;
    const area = areaForCity(j.city || (r && r.city) || '');
    if (!area) { j.captainOverride = { skipped: 'no matching area', at: new Date().toISOString() }; return false; }
    if (area.fixed) { j.captainOverride = { skipped: 'El General commands this area', at: new Date().toISOString() }; return false; }
    if (!area.captainId) return false;
    const charged = captainChargedAmount(j);
    if (!(charged > 0)) return false;
    const ex = captainJobExclusion(j, r, charged);
    if (ex) { j.captainOverride = { skipped: ex, charged, at: new Date().toISOString() }; return false; }
    const amount = money(charged * CAPTAIN_OVERRIDE_RATE);
    const entry = { id: id('CAP'), captainId: area.captainId, areaId: area.id, areaName: area.name, jobId: j.id, requestId: j.requestId || null, charged, amount, paidAmount: 0, status: 'accrued', at: new Date().toISOString() };
    db.captainLedger.push(entry);
    j.captainOverride = { entryId: entry.id, captainId: entry.captainId, areaId: area.id, amount, charged, at: entry.at };
    // v79 P0-1: the captain's own notification names ONLY his money — the
    // customer's charged total never leaves admin surfaces (it used to read
    // "5% of the $X charged", leaking the customer price to the captain).
    notify(entry.captainId, 'captain', 'Captain override accrued: ' + usd(amount) + ' on job ' + j.id + ' (' + area.name + '). The Team pays overrides out by hand.', '#worker');
    notifyAdmins('captain', 'Captain override accrued in ' + area.name + ': ' + usd(amount) + ' on job ' + j.id + ' (5% of ' + usd(charged) + ').');
    save();
    return true;
  } catch (e) { return false; }
}
let lastCaptainSweep = 0;
function sweepCaptainOverrides() {
  const nowMs = Date.now();
  if (nowMs - lastCaptainSweep < 15000) return;
  lastCaptainSweep = nowMs;
  ensureCaptainState();
  for (const j of db.jobs) { if (j.status === 'Done — photos sent' && !j.captainOverride) accrueCaptainOverride(j); }
}
function captainsAdminPayload() {
  ensureCaptainState(); sweepCaptainOverrides();
  const workers = db.users.filter(u => u.role === 'worker' && u.status === 'active').map(u => ({ id: u.id, name: u.name }));
  const areas = db.areas.map(a => {
    const cap = (!a.fixed && a.captainId) ? db.users.find(u => u.id === a.captainId) : null;
    return { id: a.id, name: a.name, cities: a.cities || [], fixed: !!a.fixed, captainId: a.fixed ? 'general' : (cap ? cap.id : null), captainName: a.fixed ? 'El General' : (cap ? cap.name : null), accrued: cap ? captainOutstanding(cap.id) : 0, paidOut: cap ? captainPaidOut(cap.id) : 0 };
  });
  const ledger = db.captainLedger.slice(-100).reverse().map(e => ({ id: e.id, captainId: e.captainId, captainName: (db.users.find(u => u.id === e.captainId) || {}).name || '', areaName: e.areaName || '', jobId: e.jobId, charged: e.charged, amount: e.amount, paidAmount: e.paidAmount || 0, status: e.status, at: e.at }));
  const payouts = db.captainPayouts.slice(-50).reverse();
  return { areas, workers, ledger, payouts };
}
function workerOverlapsArea(u, area) {
  const cities = new Set((area.cities || []).map(normAreaCity));
  if (workerAreas(u).some(t => cities.has(normAreaCity(t)))) return true;
  const pc = normAreaCity((u.profile || {}).city || '');
  return !!pc && cities.has(pc);
}

function notifyWorkersForJob(j, onlyList) {
  (onlyList || matchedWorkersForJob(j)).forEach(w => {
    notify(w.id, 'job', 'New open job: ' + (j.service || 'Job') + ' in ' + (j.city || 'your area') + ' — pay $' + (j.payOffer || 0) + '. Open the app to claim it.', '#wjob=' + j.id);
  });
}
function publicJob(j, viewer, rangeInfo) {
  const assigned = viewer && (viewer.role === 'admin' || j.assignedWorkerId === viewer.id);
  const base = { id: j.id, status: j.status, service: j.service, city: j.city, description: j.description, when: j.when, payOffer: j.payOffer, createdAt: j.createdAt };
  // v80.11: the board carries the measured distance for the VIEWING
  // worker (his own frame only) — or the unmeasured flag when the job
  // address could not be measured at all.
  if (rangeInfo && viewer && viewer.role === 'worker' && !assigned) {
    if (rangeInfo.miles != null) base.distanceMiles = rangeInfo.miles;
    if (rangeInfo.unmeasured) base.rangeUnmeasured = true;
    // v80.16: the WORKER-side twin of the flag — his own base could not
    // be measured (no profile city, no last known position), so this
    // job reached him fail-open with no distance. Flagged, never hidden.
    if (rangeInfo.baseUnmeasured) base.rangeBaseUnmeasured = true;
  }
  if (viewer && viewer.role === 'admin') return Object.assign({}, j);
  if (assigned) {
    // Gabriel is the only middleman (rule 2026-10-09): the worker NEVER sees
    // the customer's name or phone. Address unlocks only when the Team confirms
    // it (infoReleased). Contact runs through the Team in the job chat.
    const view = Object.assign(base, { mine: true, infoReleased: !!j.infoReleased, notes: j.notes || '', messages: j.messages || [], payoutStatus: j.payoutStatus || null, payoutAt: j.payoutAt || null });
    // v80.11: his OWN sales commission rides his own job card (it is his
    // pay breakdown, nobody else's) — never on the open board.
    const comm = jobSalesCommission(j);
    if (comm > 0) view.salesCommission = comm;
    if (j.infoReleased) view.address = j.address || '';
    // v22 live tracking: the assigned worker sees their OWN live point (it is
    // their phone sharing it). Destination coords ride along with the address
    // gate — coords of the customer's home never leak before infoReleased.
    if (j.liveLoc) view.liveLoc = j.liveLoc;
    if (j.infoReleased && j.destLat != null && j.destLng != null) { view.destLat = j.destLat; view.destLng = j.destLng; }
    return view;
  }
  return base; // workers who have not claimed see NO customer details
}

// ---------- Live technician tracking (added 2026-10-21, v22) ----------
// DoorDash-style: while a job is in 'On my way' status, the assigned
// worker's phone posts its position to POST /api/jobs/:id/location. Only
// the LATEST point is kept (j.liveLoc = { lat, lng, updatedAt }) — never a
// trail. Any status other than 'On my way' deletes the point entirely, so
// arriving / completing / cancelling wipes the coordinates, not archives
// them. The destination is geocoded ONCE per job from the service address
// via OpenStreetMap Nominatim and cached on the job (j.destLat/j.destLng);
// every geocode failure is swallowed — the flow never blocks on it.
const NOMINATIM_BASE = process.env.NOMINATIM_BASE || 'https://nominatim.openstreetmap.org';
const geoInFlight = new Set();
function applyJobStatus(j, status) {
  j.status = status;
  if (status !== 'On my way') delete j.liveLoc;
}
// ---------- v81 CONFIANZA Y CONTROL: the permanent job timeline ----------
// Every job keeps an APPEND-ONLY event history on the record itself
// (j.timeline: [{ type, at, status? }]). Events are only ever PUSHED by
// the helpers below — no endpoint rewrites, edits or deletes an event,
// and there is deliberately no API that accepts a timeline from a
// client. The steps mirror the customer's tracking card: created
// (booked) -> assigned -> enroute -> arrived -> done, plus a 'paid'
// event the moment real money for the job lands, and a generic
// 'status' event (carrying the raw status) for any other transition
// (cancellations, admin corrections), so the history never has a gap.
// Pre-v81 jobs carry no stored timeline: jobTimelineSeed rebuilds the
// floor from the stamps the record ALREADY has (createdAt, claimedAt),
// and publicTimeline() serves that derived floor read-only until the
// first real append stores it — history is never invented backwards
// beyond what the record itself proves.
function jobTimelineSeed(j) {
  const out = [{ type: 'created', at: j.createdAt || new Date().toISOString() }];
  if (j.claimedAt) out.push({ type: 'assigned', at: j.claimedAt });
  return out;
}
function jobTimelineOf(j) {
  return (j && Array.isArray(j.timeline) && j.timeline.length) ? j.timeline : jobTimelineSeed(j || {});
}
function jobEvent(j, type, status) {
  if (!j) return;
  if (!Array.isArray(j.timeline) || !j.timeline.length) j.timeline = jobTimelineSeed(j);
  const ev = { type, at: new Date().toISOString() };
  if (status) ev.status = status;
  const last = j.timeline[j.timeline.length - 1];
  if (last && last.type === ev.type && (last.status || '') === (ev.status || '')) return; // a repeat of the last step is not new history
  j.timeline.push(ev);
}
function jobStatusEventType(status) {
  if (status === 'On my way') return 'enroute';
  if (status === 'Arrived') return 'arrived';
  if (status === 'Done — photos sent') return 'done';
  if (status === 'Claimed') return 'assigned';
  return 'status';
}
function noteJobStatusChange(j, prevStatus) {
  if (!j || !prevStatus || j.status === prevStatus) return;
  const t = jobStatusEventType(j.status);
  jobEvent(j, t, t === 'status' ? j.status : undefined);
}
// 'paid' lands exactly once per job, ever — whichever money rail lands
// first (order paid in full, balance settled, hold captured, linked
// invoice marked paid) stamps it, later rails are no-ops.
function jobTimelineMarkPaid(j) {
  if (!j) return;
  if (jobTimelineOf(j).some(e => e.type === 'paid')) return;
  jobEvent(j, 'paid');
}
function jobTimelinePaidForRequest(r) {
  if (!r) return;
  db.jobs.filter(x => x.requestId === r.id).forEach(j => jobTimelineMarkPaid(j));
}
// The public shape of the timeline: type + timestamp (+ the raw status
// on generic transitions). It NEVER carries money, addresses or
// customer data — the same events are safe on every role's view.
function publicTimeline(j) {
  return jobTimelineOf(j).map(e => ({ type: e.type, at: e.at, status: e.status || '' }));
}
// v81: is there REAL money landed behind this job? The review gate
// reads the same trails the captain override already trusts
// (captainChargedAmount: captured holds, a paid-in-full order payment,
// a partially-refunded payment with money kept, or a PAID invoice
// linked to the job/request — the manual cash/Zelle trail Gabriel
// records by hand). A deposit alone is NOT paid: the balance is still
// out, so the order-payment branch only fires on 'paid'.
function jobPaidForReview(j) {
  if (!j) return false;
  if (captainChargedAmount(j) > 0) return true;
  const r = j.requestId ? db.requests.find(x => x.id === j.requestId) : null;
  return !!(r && requestIsPaid(r));
}
async function geocodeJobDestination(j) {
  if (!j || j.destLat != null || j.destLng != null || !j.address || geoInFlight.has(j.id)) return;
  geoInFlight.add(j.id);
  try {
    const url = NOMINATIM_BASE + '/search?format=json&limit=1&q=' + encodeURIComponent(j.address);
    const r = await fetch(url, { headers: { 'User-Agent': 'GeneralHandymanSolutions/1.0 (generalhandymans@gmail.com)' }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return;
    const arr = await r.json().catch(() => null);
    if (Array.isArray(arr) && arr.length && isFinite(Number(arr[0].lat)) && isFinite(Number(arr[0].lon))) {
      j.destLat = Number(arr[0].lat); j.destLng = Number(arr[0].lon); save();
    }
  } catch (e) { /* geocoding is best-effort — it must never block the job flow */ }
  finally { geoInFlight.delete(j.id); }
}
// v101 (ALTA-3): a job's customer is an ACCOUNT identity, never a phone
// number. Signup accepts any phone with no verification and no uniqueness,
// so a phone can never be an ownership key — anyone could register with a
// real customer's number and inherit their jobs, threads and the tech's
// live location. Resolution order: the job's stamped customerId (frozen at
// dispatch, see POST /api/jobs), then the linked request's customerId.
// The phone stays on the job as CONTACT data for the Team only.
function jobCustomerId(j) {
  if (j.customerId) return j.customerId;
  if (j.requestId) { const r = db.requests.find(x => x.id === j.requestId); if (r && r.customerId) return r.customerId; }
  return null;
}
function jobCustomer(j) {
  const cid = jobCustomerId(j);
  return cid ? (db.users.find(x => x.id === cid && x.role === 'customer') || null) : null;
}
function customerOwnsJob(j, user) {
  if (!user || user.role !== 'customer') return false;
  const cid = jobCustomerId(j);
  return !!cid && cid === user.id;
}

// ---------- Live event stream (SSE, added 2026-10-21, v23) ----------
// GET /api/events pushes state changes to the open app the moment they
// happen — the live map and the notification chime no longer wait for a
// poll. Every mutation path emits EXACTLY ONE event through the helpers
// below (one emit per mutation, no storms). Delivery is scoped per
// connection by role, mirroring what each role can already see over REST:
//   admin    -> everything
//   customer -> only their own jobs (phone match or linked request)
//   worker   -> the Open board + their own claimed jobs (active workers)
// Heartbeats are SSE comment lines so proxies (Render) don't reap idle
// streams; SSE_HEARTBEAT_MS tunes the interval (tests shorten it).
const SSE_HEARTBEAT_MS = Math.max(250, Number(process.env.SSE_HEARTBEAT_MS) || 25000);
const sseClients = new Set(); // { res, user }
function sseCustomerOwnsJob(j, user) {
  // v101 (ALTA-3): account identity only (customerId / linked request) —
  // the old phone-match branch is gone.
  return customerOwnsJob(j, user);
}
function sseWrite(client, type, payload) {
  try { client.res.write('event: ' + type + '\ndata: ' + JSON.stringify(payload) + '\n\n'); } catch (e) {}
}
function emitJobLocation(j) {
  if (!j.liveLoc) return;
  const payload = { jobId: j.id, lat: j.liveLoc.lat, lng: j.liveLoc.lng, updatedAt: j.liveLoc.updatedAt };
  for (const c of sseClients) {
    const u = c.user;
    if (u.role === 'admin') sseWrite(c, 'job.location', payload);
    else if (u.role === 'worker' && j.assignedWorkerId === u.id) sseWrite(c, 'job.location', payload);
    else if (u.role === 'customer' && sseCustomerOwnsJob(j, u)) sseWrite(c, 'job.location', payload);
  }
}
function emitJobLocationStopped(j) {
  const payload = { jobId: j.id, stopped: true };
  for (const c of sseClients) {
    const u = c.user;
    if (u.role === 'admin') sseWrite(c, 'job.location', payload);
    else if (u.role === 'worker' && j.assignedWorkerId === u.id) sseWrite(c, 'job.location', payload);
    else if (u.role === 'customer' && sseCustomerOwnsJob(j, u)) sseWrite(c, 'job.location', payload);
  }
}
function emitJobStatus(j, prevStatus, statusOverride) {
  const payload = { jobId: j.id, status: statusOverride || j.status, prevStatus: prevStatus || '' };
  for (const c of sseClients) {
    const u = c.user;
    if (u.role === 'admin') sseWrite(c, 'job.status', payload);
    else if (u.role === 'worker') {
      if (u.status === 'active' && (j.assignedWorkerId === u.id || j.status === 'Open' || prevStatus === 'Open')) sseWrite(c, 'job.status', payload);
    }
    else if (u.role === 'customer' && sseCustomerOwnsJob(j, u)) sseWrite(c, 'job.status', payload);
  }
}
function emitJobNew(j, onlyWorkerId) {
  const payload = { jobId: j.id, status: j.status, service: j.service || '', city: j.city || '' };
  for (const c of sseClients) {
    const u = c.user;
    if (u.role === 'admin') sseWrite(c, 'job.new', payload);
    // v80.11: an out-of-range worker (measurable on cached coords) does
    // not even get the live ping — the board stays the enforcement point.
    else if (u.role === 'worker' && u.status === 'active' && (!onlyWorkerId || u.id === onlyWorkerId) && !jobOutOfRangeCached(j, u)) sseWrite(c, 'job.new', payload);
  }
}
function emitRequestNew(r) {
  const payload = { requestId: r.id, service: r.service || '', city: r.city || '' };
  for (const c of sseClients) if (c.user.role === 'admin') sseWrite(c, 'request.new', payload);
}
// v25 (B1): a yard visit assignment reaches ONLY the admin and the one
// assigned worker — yard visits are not jobs and never touch the Open
// board broadcast. Payload carries no member PII (no name/address).
function emitYardAssigned(v) {
  const payload = { visitId: v.id, date: v.date };
  for (const c of sseClients) {
    const u = c.user;
    if (u.role === 'admin') sseWrite(c, 'yard.assigned', payload);
    else if (u.role === 'worker' && v.assignedWorkerId === u.id) sseWrite(c, 'yard.assigned', payload);
  }
}

// ---------- Gmail/Google automation ----------
// The app does not hold Gabriel's Gmail password. It sends structured events to
// a Google Apps Script web app that runs under his Google account. That script
// sends from generalhandymans@gmail.com, logs estimates in Sheets and files PDFs
// in Drive. GOOGLE_AUTOMATION_SECRET must match the script property.
const GOOGLE_AUTOMATION_URL = process.env.GOOGLE_AUTOMATION_WEBHOOK_URL || '';
const GOOGLE_AUTOMATION_SECRET = process.env.GOOGLE_AUTOMATION_SECRET || '';
const BUSINESS_EMAIL = process.env.BUSINESS_EMAIL || 'generalhandymans@gmail.com';
const APP_URL = process.env.APP_URL || 'https://generalhandymans.app/';

// ---------- Resend email (free sending route Gabriel chose 2026-10-09) ----------
// Sends from estimates@generalhandymans.app (RESEND_FROM). Gabriel receives
// everything at his normal Gmail: estimates BCC him, and app events email his
// inbox. RESEND_API_KEY lives only in Render env. Google Apps Script remains a
// fallback if its env is set. Swap to Google Workspace later without rebuild.
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const RESEND_API_BASE = process.env.RESEND_API_BASE || 'https://api.resend.com';
const RESEND_FROM = process.env.RESEND_FROM || 'General Handyman Solutions <estimates@generalhandymans.app>';
const OWNER_EMAIL = process.env.OWNER_NOTIFY_EMAIL || BUSINESS_EMAIL;
function mailReady() { return !!RESEND_API_KEY; }
function googleReady() { return !!(GOOGLE_AUTOMATION_URL && GOOGLE_AUTOMATION_SECRET); }
function senderEmail() { const m = RESEND_FROM.match(/<([^>]+)>/); return m ? m[1] : RESEND_FROM; }
function escMail(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
// v101 (ALTA-1): JSON destined for an inline <script> block. JSON.stringify
// does NOT escape '<', so a stored value containing '</script>' would break
// out of the block and execute in the page's origin. Escaping <, > and & as
// unicode escapes keeps the parsed value identical while making the
// breakout impossible.
function jsonScript(v) { const j = JSON.stringify(v); return j === undefined ? 'null' : j.replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026'); }
function usd(n) { return '$' + money(n).toFixed(2); }
async function sendMail(o) {
  if (!mailReady()) return { attempted: false, sent: false, reason: 'email is not connected yet (Resend API key missing)' };
  try {
    const body = { from: RESEND_FROM, to: o.to, subject: o.subject, html: o.html || '', text: o.text || '' };
    if (o.replyTo) body.reply_to = o.replyTo;
    if (o.bcc) body.bcc = o.bcc;
    if (o.attachments && o.attachments.length) body.attachments = o.attachments;
    const r = await fetch(RESEND_API_BASE + '/emails', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + RESEND_API_KEY }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return { attempted: true, sent: false, reason: (data && data.message) || ('email returned ' + r.status) };
    return { attempted: true, sent: true, via: 'resend', id: data.id || '' };
  } catch (e) { console.error('resend failed', e.message); return { attempted: true, sent: false, reason: e.message }; }
}
function mailShell(title, inner, footer, lang) {
  const es = lang === 'es';
  return '<div style="font-family:Arial,sans-serif;color:#111;max-width:640px;margin:0 auto;border:1px solid #ddd">'
    + '<div style="background:#0b0b0b;color:#fff;padding:18px 22px"><div style="font-size:20px;font-weight:bold">General Handyman Solutions</div><div style="color:#ff4444;margin-top:2px">Fairfield \u2022 Vacaville \u2022 Vallejo \u2022 Solano County</div></div>'
    + '<div style="padding:20px 22px"><h2 style="margin-top:0">' + escMail(title) + '</h2>' + inner
    + '<p style="margin-top:18px"><a href="' + APP_URL + '" style="background:#d92323;color:#fff;padding:12px 18px;text-decoration:none;font-weight:bold;display:inline-block">' + (es ? 'Abrir la app' : 'Open the app') + '</a></p>'
    + '<p style="color:#666;font-size:13px">' + escMail(footer || (es ? '¿Preguntas? Texto o llamada (707) 862-3773. Solo mano de obra \u2014 tú compras los materiales/partes salvo que acordemos otra cosa.' : 'Questions? Text or call (707) 862-3773. Labor only \u2014 you buy materials/parts unless we agree otherwise.')) + '</p></div></div>';
}
const WORKER_FOOTER = 'Questions? Text or call the Team: (707) 862-3773.';
const WORKER_FOOTER_ES = '¿Preguntas? Texto o llamada al Team: (707) 862-3773.';
  const OWNER_FOOTER = 'General Handyman Solutions Team - internal notification.';
function eventEmail(title, lines, footer, lang) { return mailShell(title, lines.map(l => '<p style="margin:6px 0">' + escMail(l) + '</p>').join(''), footer, lang); }
// v80.19 IDIOMA: the estimate emails speak the language stamped on the
// request (or the customer's saved preference — requestAutomationPayload
// resolves it onto the snapshot). No signal -> English, exactly as before.
const EST_MAIL = {
  en: { hi: 'Hi', hereIs: 'here is your estimate for', yourJob: 'your job', inWord: 'in', work: 'Work', qty: 'Qty', each: 'Each', line: 'Line', subtotal: 'Subtotal', materials: 'Materials included', asap: 'ASAP / Emergency (+25%)', memberDisc: 'HomeCare member discount', discount: 'Discount', credit: 'Appointment credit', total: 'Total', dueBook: 'Due to book', balance: 'Balance at completion', validUntil: 'Valid until', reviewBtn: 'Review & approve online', orOpen: 'Or open this link \u2014 no account needed:', pdfNote: 'The same estimate is attached as a PDF.', title: 'Your estimate from General Handyman Solutions', service: 'Service', totalCap: 'TOTAL', reviewLine: 'Review & approve online (no account needed): ', materialsInclLine: 'Materials are included in this estimate. Text/call (707) 862-3773.', laborLine: 'Labor only \u2014 you buy materials/parts unless agreed otherwise. Text/call (707) 862-3773.', footerMaterials: 'Questions? Text or call (707) 862-3773. Materials are included in this estimate.', materialTag: '(material)',
    rTitle: 'Your estimate is still here \u2014 General Handyman Solutions', rNudge: 'Just a friendly nudge \u2014 your estimate for', rWaiting: 'is still waiting for you.', rTotal: 'Estimate total', rValid: 'It stays valid until', rValidTail: '\u2014 after that the Team would need to re-quote it.', rBtn: 'Review & approve your estimate', rNoAcct: 'No account needed \u2014 approve and pay right from the link. Already taken care of, or changed your mind? No problem at all \u2014 just ignore this email; we will not send another one.', rHead: 'a quick reminder about your estimate', rWaitingLine: 'is still waiting.', rIgnore: 'Already taken care of? Just ignore this email \u2014 we will not send another one.', rQuestions: 'Questions? Text/call (707) 862-3773.' },
  es: { hi: 'Hola', hereIs: 'aqu\u00ed est\u00e1 tu estimado para', yourJob: 'tu trabajo', inWord: 'en', work: 'Trabajo', qty: 'Cant.', each: 'Cada uno', line: 'L\u00ednea', subtotal: 'Subtotal', materials: 'Materiales incluidos', asap: 'ASAP / Urgente (+25%)', memberDisc: 'Descuento de miembro HomeCare', discount: 'Descuento', credit: 'Cr\u00e9dito de la cita', total: 'Total', dueBook: 'Para apartar', balance: 'Saldo al terminar', validUntil: 'V\u00e1lido hasta', reviewBtn: 'Revisar y aprobar en l\u00ednea', orOpen: 'O abre este link \u2014 no necesitas cuenta:', pdfNote: 'El mismo estimado va adjunto como PDF.', title: 'Tu estimado de General Handyman Solutions', service: 'Servicio', totalCap: 'TOTAL', reviewLine: 'Revisa y aprueba en l\u00ednea (sin cuenta): ', materialsInclLine: 'Los materiales est\u00e1n incluidos en este estimado. Texto/llamada (707) 862-3773.', laborLine: 'Solo mano de obra \u2014 t\u00fa compras los materiales/partes salvo acuerdo contrario. Texto/llamada (707) 862-3773.', footerMaterials: '\u00bfPreguntas? Texto o llamada (707) 862-3773. Los materiales est\u00e1n incluidos en este estimado.', materialTag: '(material)',
    rTitle: 'Tu estimado sigue aqu\u00ed \u2014 General Handyman Solutions', rNudge: 'Solo un recordatorio amable \u2014 tu estimado para', rWaiting: 'sigue esper\u00e1ndote.', rTotal: 'Total del estimado', rValid: 'Sigue v\u00e1lido hasta', rValidTail: '\u2014 despu\u00e9s de eso el Team tendr\u00eda que volver a cotizarlo.', rBtn: 'Revisa y aprueba tu estimado', rNoAcct: 'No necesitas cuenta \u2014 aprueba y paga desde el link. \u00bfYa lo resolviste o cambiaste de idea? Sin problema \u2014 ignora este correo; no enviaremos otro.', rHead: 'un recordatorio r\u00e1pido sobre tu estimado', rWaitingLine: 'sigue esperando.', rIgnore: '\u00bfYa lo resolviste? Ignora este correo \u2014 no enviaremos otro.', rQuestions: '\u00bfPreguntas? Texto/llamada (707) 862-3773.' }
};
function estMailLang(rq) { return cleanLang(rq && rq.lang) || 'en'; }
function estimateItemsRowsHtml(items, lang) {
  const tag = (EST_MAIL[lang || 'en'] || EST_MAIL.en).materialTag;
  let rows = '';
  (items || []).forEach(it => { rows += '<tr><td style="padding:6px 8px;border-bottom:1px solid #eee">' + escMail(it.description) + (it.type === 'material' ? ' <span style="color:#888;font-size:11px">' + tag + '</span>' : '') + '</td><td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:center">' + escMail(it.qty) + '</td><td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">' + usd(it.unitPrice) + '</td><td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">' + usd(it.lineTotal) + '</td></tr>'; });
  return rows;
}
function estimateEmailHtml(rq) {
  const lang = estMailLang(rq); const T = EST_MAIL[lang];
  const e = rq.estimate || {};
  let rows = estimateItemsRowsHtml(e.items, lang);
  let adj = '';
  if (e.asapAmount > 0) adj += '<p>' + T.asap + ': <b>' + usd(e.asapAmount) + '</b></p>';
  if (e.discountAmount > 0) adj += '<p>' + (e.memberDiscount ? T.memberDisc : T.discount) + ' (' + escMail(e.discountPct) + '%): <b>-' + usd(e.discountAmount) + '</b></p>';
  if (e.credit > 0) adj += '<p>' + T.credit + ': <b>-' + usd(e.credit) + '</b></p>';
  const inner = '<p>' + T.hi + ' ' + escMail(rq.customerName || 'there') + ', ' + T.hereIs + ' <b>' + escMail(rq.service || T.yourJob) + '</b>' + (rq.city ? ' ' + T.inWord + ' <b>' + escMail(rq.city) + '</b>' : '') + '.</p>'
    + '<table style="border-collapse:collapse;width:100%"><tr><th style="text-align:left;padding:6px 8px">' + T.work + '</th><th style="padding:6px 8px">' + T.qty + '</th><th style="padding:6px 8px;text-align:right">' + T.each + '</th><th style="padding:6px 8px;text-align:right">' + T.line + '</th></tr>' + rows + '</table>'
    + '<p>' + T.subtotal + ': <b>' + usd(e.subtotal) + '</b></p>'
    + (estimateHasMaterials(e) ? '<p>' + T.materials + ': <b>' + usd(e.materialSubtotal) + '</b></p>' : '') + adj
    + '<p style="font-size:18px">' + T.total + ': <b>' + usd(e.total) + '</b></p>'
    + '<p>' + T.dueBook + ': <b>' + usd(e.bookingDue) + '</b> \u2022 ' + T.balance + ': <b>' + usd(e.balanceDue) + '</b></p>'
    + (e.validUntil ? '<p>' + T.validUntil + ': <b>' + escMail(e.validUntil) + '</b></p>' : '')
    + (rq.quoteNote ? '<p>' + escMail(rq.quoteNote) + '</p>' : '')
    + '<p><a href="' + estimatePageLink(rq) + '" style="background:#1a7f37;color:#fff;padding:12px 18px;text-decoration:none;font-weight:bold;display:inline-block">' + T.reviewBtn + '</a></p>'
    + '<p style="color:#666;font-size:13px">' + T.orOpen + '<br>' + escMail(estimatePageLink(rq)) + '</p>'
    + '<p>' + T.pdfNote + '</p>';
  return mailShell(T.title, inner, estimateHasMaterials(e) ? T.footerMaterials : undefined, lang);
}
function estimateEmailText(rq) {
  const lang = estMailLang(rq); const T = EST_MAIL[lang];
  const e = rq.estimate || {};
  const lines = ['General Handyman Solutions \u2014 ' + (lang === 'es' ? 'tu estimado' : 'your estimate') + ' (' + rq.id + ')', T.service + ': ' + (rq.service || '') + (rq.city ? ' ' + T.inWord + ' ' + rq.city : ''), ''];
  (e.items || []).forEach(it => { lines.push('- ' + it.description + ' x' + it.qty + ' @ ' + usd(it.unitPrice) + ' = ' + usd(it.lineTotal)); });
  lines.push('', T.subtotal + ': ' + usd(e.subtotal));
  if (estimateHasMaterials(e)) lines.push(T.materials + ': ' + usd(e.materialSubtotal));
  if (e.asapAmount > 0) lines.push(T.asap + ': ' + usd(e.asapAmount));
  if (e.discountAmount > 0) lines.push((e.memberDiscount ? T.memberDisc : T.discount) + ' (' + e.discountPct + '%): -' + usd(e.discountAmount));
  if (e.credit > 0) lines.push(T.credit + ': -' + usd(e.credit));
  lines.push(T.totalCap + ': ' + usd(e.total), T.dueBook + ': ' + usd(e.bookingDue) + ' | ' + T.balance + ': ' + usd(e.balanceDue));
  if (e.validUntil) lines.push(T.validUntil + ': ' + e.validUntil);
  lines.push('', T.reviewLine + estimatePageLink(rq), estimateHasMaterials(e) ? T.materialsInclLine : T.laborLine);
  return lines.join('\n');
}
// ---------- v45: the one-shot 48-hour estimate reminder email ----------
// Gabriel approved this exact exception to his automation stop: ONE
// reminder per estimate, sent by the app server itself, never two.
function estimateReminderEmailHtml(rq) {
  const lang = estMailLang(rq); const T = EST_MAIL[lang];
  const e = rq.estimate || {};
  const inner = '<p>' + T.hi + ' ' + escMail(rq.customerName || 'there') + ',</p>'
    + '<p>' + T.rNudge + ' <b>' + escMail(rq.service || T.yourJob) + '</b>' + (rq.city ? ' ' + T.inWord + ' <b>' + escMail(rq.city) + '</b>' : '') + ' ' + T.rWaiting + '</p>'
    + '<p style="font-size:18px">' + T.rTotal + ': <b>' + usd(e.total) + '</b></p>'
    + (e.validUntil ? '<p>' + T.rValid + ' <b>' + escMail(e.validUntil) + '</b> ' + T.rValidTail + '</p>' : '')
    + '<p><a href="' + estimatePageLink(rq) + '" style="background:#1a7f37;color:#fff;padding:12px 18px;text-decoration:none;font-weight:bold;display:inline-block">' + T.rBtn + '</a></p>'
    + '<p style="color:#666;font-size:13px">' + T.rNoAcct + '</p>';
  return mailShell(T.rTitle, inner, estimateHasMaterials(e) ? T.footerMaterials : undefined, lang);
}
function estimateReminderEmailText(rq) {
  const lang = estMailLang(rq); const T = EST_MAIL[lang];
  const e = rq.estimate || {};
  const lines = ['General Handyman Solutions \u2014 ' + T.rHead + ' (' + rq.id + ')', '',
    (lang === 'es' ? 'Tu estimado para ' : 'Your estimate for ') + (rq.service || T.yourJob) + (rq.city ? ' ' + T.inWord + ' ' + rq.city : '') + ' ' + T.rWaitingLine,
    T.rTotal + ': ' + usd(e.total)];
  if (e.validUntil) lines.push(T.validUntil + ': ' + e.validUntil);
  lines.push('', T.reviewLine + estimatePageLink(rq), '', T.rIgnore, T.rQuestions);
  return lines.join('\n');
}
// ---------- v80.15 SEGUIMIENTO: follow-up email builders ----------
// Cart reminder: the cart record itself carries the language Gabriel
// built it in (c.lang), so this one is fully localized per cart — the
// same per-surface pattern the cart page itself uses.
function cartReminderEmailHtml(c) {
  const es = c.lang === 'es';
  const full = cartPayFull(c); // v101 (H4) + v115: owed in FULL (toggle OR a payFull service inside) — never call it a deposit
  const total = c.memberApplied ? (c.memberTotal || 0) : (c.listTotal || 0);
  const dep = cartSplit(c, Math.round(total * 100)).depositCents / 100;
  const items = (c.items || []).map(it => escMail(it.name || '') + ' ×' + (it.qty || 1)).join(' · ');
  const inner = es
    ? '<p>Hola ' + escMail(c.customerName || '') + ',</p>'
      + '<p>Solo un recordatorio amistoso — tu propuesta de <b>General Handyman Solutions</b> sigue esperando. ' + (full ? 'Todavía no recibimos el pago completo, así que tu trabajo aún no está apartado.' : 'Todavía no recibimos el depósito, así que tu trabajo aún no está apartado.') + '</p>'
      + (items ? '<p>' + items + '</p>' : '')
      + '<p style="font-size:18px">Total: <b>' + usd(total) + '</b> · ' + (full ? 'Pago completo hoy: ' : 'Para apartar hoy: ') + '<b>' + usd(dep) + '</b></p>'
      + '<p><a href="' + c.link + '" style="background:#1a7f37;color:#fff;padding:12px 18px;text-decoration:none;font-weight:bold;display:inline-block">Revisar y apartar tu trabajo</a></p>'
      + '<p style="color:#666;font-size:13px">Sin cuenta — revisa y paga desde el mismo link. ¿Ya lo resolviste o cambiaste de idea? Sin problema — ignora este correo; no enviaremos otro.</p>'
    : '<p>Hi ' + escMail(c.customerName || 'there') + ',</p>'
      + '<p>Just a friendly nudge — your proposal from <b>General Handyman Solutions</b> is still waiting. ' + (full ? 'We have not received the full payment yet, so your job is not booked yet.' : 'We have not received the deposit yet, so your job is not booked yet.') + '</p>'
      + (items ? '<p>' + items + '</p>' : '')
      + '<p style="font-size:18px">Total: <b>' + usd(total) + '</b> · ' + (full ? 'Full payment due today: ' : 'Due to book today: ') + '<b>' + usd(dep) + '</b></p>'
      + '<p><a href="' + c.link + '" style="background:#1a7f37;color:#fff;padding:12px 18px;text-decoration:none;font-weight:bold;display:inline-block">Review & book your job</a></p>'
      + '<p style="color:#666;font-size:13px">No account needed — review and pay right from the link. Already taken care of, or changed your mind? No problem at all — just ignore this email; we will not send another one.</p>';
  return mailShell(es ? 'Tu propuesta sigue aquí — General Handyman Solutions' : 'Your proposal is still here — General Handyman Solutions', inner);
}
function cartReminderEmailText(c) {
  const es = c.lang === 'es';
  const full = cartPayFull(c); // v101 (H4) + v115
  const total = c.memberApplied ? (c.memberTotal || 0) : (c.listTotal || 0);
  const dep = cartSplit(c, Math.round(total * 100)).depositCents / 100;
  const head = 'General Handyman Solutions — ';
  if (es) return [head + 'recordatorio de tu propuesta (' + c.id + ')', '', 'Tu propuesta sigue esperando; ' + (full ? 'aún no recibimos el pago completo' : 'aún no recibimos el depósito') + ' y tu trabajo aún no está apartado.', 'Total: ' + usd(total) + ' · ' + (full ? 'Pago completo hoy: ' : 'Para apartar hoy: ') + usd(dep), '', 'Revisa y aparta aquí (sin cuenta): ' + c.link, '', '¿Ya lo resolviste? Ignora este correo — no enviaremos otro.', 'Preguntas? Texto/llamada (707) 862-3773.'].join('\n');
  return [head + 'a quick reminder about your proposal (' + c.id + ')', '', 'Your proposal is still waiting; ' + (full ? 'we have not received the full payment yet' : 'we have not received the deposit yet') + ', so your job is not booked yet.', 'Total: ' + usd(total) + ' · ' + (full ? 'Full payment due today: ' : 'Due to book today: ') + usd(dep), '', 'Review & book here (no account needed): ' + c.link, '', 'Already taken care of? Just ignore this email — we will not send another one.', 'Questions? Text/call (707) 862-3773.'].join('\n');
}
// ---------- v110: the cart reminder as a TEXT MESSAGE ----------
// The SMS twin of the reminder above, modeled on the same copy and
// built from the SAME live values — total (member price when applied)
// and the deposit-to-book from cartSplit, the cart link, the cart's
// own language — but sized for a text message. The app NEVER sends it:
// the rescue panel hands it to Gabriel ready to copy, and he pastes it
// into Google Voice himself (the channel the biggest open carts
// actually live on — they have a phone on file and no email).
function cartReminderText(c) {
  const es = c.lang === 'es';
  const full = cartPayFull(c); // v101 (H4) + v115: owed in FULL (toggle OR a payFull service inside) — never call it a deposit
  const total = c.memberApplied ? (Number(c.memberTotal) || 0) : (Number(c.listTotal) || 0);
  const dep = cartSplit(c, Math.round(total * 100)).depositCents / 100;
  const first = String(c.customerName || '').trim().split(/\s+/)[0] || '';
  if (es) return 'Hola' + (first ? ' ' + first : '') + ', te escribimos de General Handyman Solutions. Tu propuesta sigue esperando y tu trabajo aún no está apartado. Total: ' + usd(total) + ' · ' + (full ? 'Pago completo hoy: ' : 'Para apartar hoy: ') + usd(dep) + '. Revisa y paga aquí (sin cuenta): ' + cartLink(c) + ' ¿Ya lo resolviste? Ignora este mensaje. ¿Preguntas? Texto/llamada (707) 862-3773.';
  return 'Hi' + (first ? ' ' + first : '') + ', this is General Handyman Solutions. Your proposal is still waiting and your job is not booked yet. Total: ' + usd(total) + ' · ' + (full ? 'Full payment due today: ' : 'Due to book today: ') + usd(dep) + '. Review & pay here (no account needed): ' + cartLink(c) + ' Already taken care of? Just ignore this message. Questions? Text/call (707) 862-3773.';
}
// Payment-failed + review-ask emails: the builders
// return BOTH language blocks; the dispatcher sends ONE language when
// the account carries a saved preference (v80.19: u.lang / the request
// snapshot's lang) and falls back to the bilingual single email when
// there is no signal — never the wrong language, never two sends.
// v121: the trial-ending builder that used to live here is GONE.
// Gabriel's standing rule (2026-11-22): NO trial-ending / renewal
// reminder emails of any kind — a member cancelled BECAUSE of that
// email ("this produces us less money"). The first $29 charge lands
// per the terms the member accepted at signup, with no warning email.
function paymentFailedEmailParts(p) {
  const usr = p.user || {};
  const first = String(usr.name || '').trim().split(/\s+/)[0] || '';
  const amt = usd((Number(p.amountCents) || 0) / 100);
  const en = 'Hi ' + (first || 'there') + ' — we tried to charge your card for your membership and the payment failed (' + amt + ' due). Your membership is paused until the payment goes through, so member prices are on hold too. To fix it in under a minute: open the app → Memberships → Manage billing and update your card on Stripe\'s secure page. As soon as it succeeds, your benefits come right back.';
  const es = 'Hola' + (first ? ' ' + first : '') + ' — intentamos cobrar tu tarjeta de la membresía y el pago falló (' + amt + ' pendiente). Tu membresía queda en pausa hasta que el pago pase, y los precios de miembro también. Para arreglarlo en menos de un minuto: abre la app → Membresías → Manejar facturación y actualiza tu tarjeta en la página segura de Stripe. En cuanto pase, tus beneficios vuelven al instante.';
  return { en, es };
}
function reviewAskEmailParts(p) {
  const rq = p.request || {};
  const first = String(rq.customerName || '').trim().split(/\s+/)[0] || '';
  const svc = rq.service || 'your job';
  const url = p.reviewUrl || '';
  const en = 'Hi ' + (first || 'there') + ' — your order ' + rq.id + ' (' + svc + ') is paid in full. Thank you for trusting our small team! If we earned it, a quick Google review means the world to us and helps neighbors find us: ' + url;
  const es = 'Hola' + (first ? ' ' + first : '') + ' — tu orden ' + rq.id + ' (' + svc + ') está pagada por completo. ¡Gracias por confiar en nuestro equipo! Si nos lo ganamos, una reseña rápida en Google nos ayuda muchísimo y ayuda a que tus vecinos nos encuentren: ' + url;
  return { en, es };
}
function pdfEsc(s) { return String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)'); }
function buildEstimatePdf(rq) {
  const e = rq.estimate || {};
  const lines = ['GENERAL HANDYMAN SOLUTIONS', 'Fairfield - Vacaville - Vallejo - Solano County', 'Text/call (707) 862-3773', '', 'Estimate ' + rq.id + '   ' + new Date().toLocaleDateString('en-US')];
  if (rq.customerName) lines.push('Customer: ' + rq.customerName);
  lines.push('Service: ' + (rq.service || '') + (rq.city ? ' - ' + rq.city : ''), '');
  (e.items || []).forEach(it => { lines.push(it.description + '  x' + it.qty + '  @ ' + usd(it.unitPrice) + '  = ' + usd(it.lineTotal)); });
  lines.push('', 'Subtotal: ' + usd(e.subtotal));
  if (e.asapAmount > 0) lines.push('ASAP / Emergency (+25%): ' + usd(e.asapAmount));
  if (e.discountAmount > 0) lines.push((e.memberDiscount ? 'HomeCare member discount' : 'Discount') + ' (' + e.discountPct + '%): -' + usd(e.discountAmount));
  if (e.credit > 0) lines.push('Appointment credit: -' + usd(e.credit));
  if (estimateHasMaterials(e)) lines.push('Materials included: ' + usd(e.materialSubtotal));
  lines.push('TOTAL: ' + usd(e.total), 'Due to book: ' + usd(e.bookingDue) + '    Balance at completion: ' + usd(e.balanceDue));
  if (e.validUntil) lines.push('Valid until: ' + e.validUntil);
  lines.push('', estimateHasMaterials(e) ? 'Materials are included in this estimate.' : 'Labor only - you buy materials/parts unless agreed otherwise.', 'Approve in the app: ' + APP_URL);
  let content = 'BT /F1 13 Tf 50 750 Td ';
  lines.forEach((l, i) => { content += (i === 0 ? '' : '0 -17 Td ') + '(' + pdfEsc(l) + ') Tj '; });
  content += 'ET';
  const objs = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = '<< /Type /Pages /Kids [3 0 R] /Count 1 >>';
  objs[3] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>';
  objs[4] = '<< /Length ' + Buffer.byteLength(content) + ' >>\nstream\n' + content + '\nendstream';
  objs[5] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  let pdf = '%PDF-1.4\n'; const offsets = [0];
  for (let i = 1; i <= 5; i++) { offsets[i] = Buffer.byteLength(pdf); pdf += i + ' 0 obj\n' + objs[i] + '\nendobj\n'; }
  const xref = Buffer.byteLength(pdf);
  pdf += 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i++) { pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n'; }
  pdf += 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF';
  return Buffer.from(pdf, 'utf8');
}
async function resendAutomation(type, payload) {
  if (!mailReady()) return { attempted: false, sent: false, reason: 'email is not connected yet (Resend API key missing)' };
  const p = payload || {};
  const owner = Array.from(new Set([].concat(p.adminEmails || [], [OWNER_EMAIL]).filter(Boolean)));
  if (type === 'estimate_sent') {
    const rq = p.request || {};
    if (!rq.customerEmail) return { attempted: true, sent: false, reason: 'customer has no email on file' };
    const atts = rq.estimate ? [{ filename: 'estimate-' + rq.id + '.pdf', content: buildEstimatePdf(rq).toString('base64') }] : [];
    return sendMail({ to: [rq.customerEmail], bcc: [OWNER_EMAIL], replyTo: OWNER_EMAIL, subject: EST_MAIL[estMailLang(rq)].title + ' (' + rq.id + ')', html: estimateEmailHtml(rq), text: estimateEmailText(rq), attachments: atts });
  }
  if (type === 'new_request') { const rq = p.request || {}; return sendMail({ to: owner, subject: 'New customer request: ' + (rq.service || 'job') + (rq.city ? ' - ' + rq.city : ''), html: eventEmail('New customer request', ['Request ' + rq.id, 'Customer: ' + (rq.customerName || '') + ' ' + (rq.customerPhone || ''), 'Service: ' + (rq.service || ''), 'City: ' + (rq.city || ''), 'When: ' + (rq.when || ''), 'Details: ' + (rq.description || '')], OWNER_FOOTER), text: 'New request ' + rq.id }); }
  if (type === 'new_worker') { const w = p.worker || {}; return sendMail({ to: owner, subject: 'New worker application: ' + (w.name || ''), html: eventEmail('New worker application', ['Name: ' + (w.name || ''), 'Email: ' + (w.email || ''), 'Phone: ' + (w.phone || ''), 'Status: ' + (w.status || 'review')], OWNER_FOOTER), text: 'New worker: ' + (w.name || '') }); }
  if (type === 'worker_activated') { const w = p.worker || {}; if (!w.email) return { attempted: true, sent: false, reason: 'worker has no email' }; if (cleanLang(w.lang) === 'es') return sendMail({ to: [w.email], subject: 'Tu cuenta de técnico de General Handyman Solutions está ACTIVA', html: eventEmail('Ya estás activo - bienvenido al equipo', ['Hola ' + (w.name || '') + ',', 'Tu cuenta de técnico ya está ACTIVA. Entra a la app y mira los trabajos abiertos en tu área.', 'Cada trabajo muestra exactamente cuánto paga antes de que lo tomes, así que solo agarras los que te convienen. El primer técnico activo que lo toma se lo queda.', 'El Team coordina todo con el cliente y te confirma la dirección y la hora contigo en la app. ¿Dudas durante un trabajo? Escríbenos en el chat del trabajo.', 'CÓMO ENTRAR (guarda este correo): 1) Abre ' + (p.appUrl || 'https://generalhandymans.app') + '/tecnico — te lleva directo a la puerta de técnicos. 2) Escribe el correo + contraseña de tu aplicación. 3) Toca ENTRAR y verás los trabajos abiertos. ¿Olvidaste tu contraseña? En esa misma pantalla, escribe tu correo y toca el botón "¿Primera vez o no recuerdas tu contraseña?" — te mandamos un link para crear una nueva.'], WORKER_FOOTER_ES, 'es'), text: 'Tu cuenta de técnico está ACTIVA. Abre la app para ver trabajos abiertos - cada trabajo muestra su paga antes de que lo tomes. CÓMO ENTRAR: abre ' + (p.appUrl || 'https://generalhandymans.app') + '/tecnico, escribe el correo + contraseña de tu aplicación y toca ENTRAR. ¿Olvidaste tu contraseña? Usa el botón en esa pantalla y te mandamos un link para crear una nueva.' }); return sendMail({ to: [w.email], subject: 'Your General Handyman Solutions worker account is ACTIVE', html: eventEmail('You are active - welcome to the team', ['Hi ' + (w.name || 'there') + ',', 'Your worker account is now ACTIVE. You can log into the app and see the open jobs in your area.', 'Every job shows exactly what it pays before you claim it, so you only take the ones that work for you. First active worker to claim gets the job.', 'The Team coordinates everything with the customer and confirms the address and time with you in the app. Questions during a job? Message us right in the job chat.', 'HOW TO LOG IN (save this email): 1) Open ' + (p.appUrl || 'https://generalhandymans.app') + '/tecnico — it takes you straight to the technician door. 2) Type the email + password from your application. 3) Tap ENTRAR and you will see the open jobs. Forgot your password? On that same screen, type your email and tap the "¿Primera vez o no recuerdas tu contraseña?" button — we email you a link to set a new one.'], WORKER_FOOTER), text: 'Your worker account is ACTIVE. Open the app to see open jobs - every job shows its pay before you claim it. HOW TO LOG IN: open ' + (p.appUrl || 'https://generalhandymans.app') + '/tecnico, type the email + password from your application, and tap ENTRAR. Forgot your password? Use the button on that screen and we will email you a link to set a new one.' }); }
  if (type === 'worker_removed') { const w = p.worker || {}; if (!w.email) return { attempted: true, sent: false, reason: 'worker has no email' }; const first = String(w.name || '').trim().split(/\s+/)[0] || ''; const en = "Hi " + (first || 'there') + " — this is the General Handyman Solutions Team. Your technician account has been removed. Thank you for applying and for your time. If you'd like to apply again in the future, you're welcome to — you can re-apply anytime at generalhandymans.app."; const es = "Hola" + (first ? ' ' + first : '') + " — somos el equipo de General Handyman Solutions. Tu cuenta de técnico ha sido eliminada. Gracias por aplicar y por tu tiempo. Si en el futuro deseas aplicar de nuevo, eres bienvenido — puedes hacerlo cuando quieras en generalhandymans.app."; const wl = cleanLang(w.lang); if (wl === 'es') return sendMail({ to: [w.email], subject: 'Tu cuenta de técnico de General Handyman Solutions', html: eventEmail('Tu cuenta de técnico ha sido eliminada', [es, '— The Team'], WORKER_FOOTER_ES, 'es'), text: es + '\n\n— The Team · (707) 862-3773' }); if (wl === 'en') return sendMail({ to: [w.email], subject: 'Your General Handyman Solutions technician account', html: eventEmail('Your technician account has been removed', [en, '— The Team'], WORKER_FOOTER), text: en + '\n\n— The Team · (707) 862-3773' }); return sendMail({ to: [w.email], subject: 'Your General Handyman Solutions technician account', html: eventEmail('Your technician account has been removed', [en, es, '— The Team'], WORKER_FOOTER), text: en + '\n\n' + es + '\n\n— The Team · (707) 862-3773' }); }
  if (type === 'job_posted') { const j = p.job || {}; const ws = (p.workers || []).filter(w => w.email); if (!ws.length) return { attempted: true, sent: false, reason: 'no matching worker emails' }; let sentCount = 0; for (const w of ws) { const r = cleanLang(w.lang) === 'es'
      ? await sendMail({ to: [w.email], subject: 'Nuevo trabajo publicado: ' + (j.service || 'Trabajo') + (j.city ? ' - ' + j.city : '') + ' - Paga ' + usd(j.payOffer), html: eventEmail('Nuevo trabajo en tu área', ['Servicio: ' + (j.service || ''), 'Ciudad: ' + (j.city || ''), 'Cuándo: ' + (j.when || 'Por confirmar'), 'Este trabajo te paga: ' + usd(j.payOffer), (j.description || ''), 'Abre la app para tomarlo - el primer técnico activo que lo toma se lo queda.'], WORKER_FOOTER_ES, 'es'), text: 'Nuevo trabajo paga ' + usd(j.payOffer) })
      : await sendMail({ to: [w.email], subject: 'New job posted: ' + (j.service || 'Job') + (j.city ? ' - ' + j.city : '') + ' - Pays ' + usd(j.payOffer), html: eventEmail('New job in your area', ['Service: ' + (j.service || ''), 'City: ' + (j.city || ''), 'When: ' + (j.when || 'TBD'), 'This job pays you: ' + usd(j.payOffer), (j.description || ''), 'Open the app to claim it - first active worker to claim gets it.'], WORKER_FOOTER), text: 'New job pays ' + usd(j.payOffer) }); if (r.sent) sentCount++; } return { attempted: true, sent: sentCount > 0, via: 'resend', emailed: sentCount }; }
  if (type === 'job_direct_offer') { const j = p.job || {}; const w = p.worker || {}; if (!w.email) return { attempted: true, sent: false, reason: 'worker has no email' }; if (cleanLang(w.lang) === 'es') return sendMail({ to: [w.email], subject: 'Oferta de trabajo directa para ti: ' + (j.service || 'Trabajo') + (j.city ? ' - ' + j.city : '') + ' - Paga ' + usd(j.payOffer), html: eventEmail('El Team te ofreció un trabajo directamente', ['Hola ' + (w.name || '') + ',', 'Este trabajo se te asignó a TI — no está en el tablero abierto.', 'Servicio: ' + (j.service || ''), 'Ciudad: ' + (j.city || ''), 'Cuándo: ' + (j.when || 'Por confirmar'), 'Este trabajo te paga: ' + usd(j.payOffer), (j.description || ''), 'Abre la app — el trabajo ya está en tu lista. El Team te confirma la dirección y la hora contigo ahí.'], WORKER_FOOTER_ES, 'es'), text: 'Oferta directa: ' + (j.service || 'Trabajo') + (j.city ? ' en ' + j.city : '') + ' — paga ' + usd(j.payOffer) + '. Ya está en tu lista de trabajos en la app.' }); return sendMail({ to: [w.email], subject: 'Direct job offer for you: ' + (j.service || 'Job') + (j.city ? ' - ' + j.city : '') + ' - Pays ' + usd(j.payOffer), html: eventEmail('The Team offered you a job directly', ['Hi ' + (w.name || 'there') + ',', 'This job was assigned to YOU — it is not on the open board.', 'Service: ' + (j.service || ''), 'City: ' + (j.city || ''), 'When: ' + (j.when || 'TBD'), 'This job pays you: ' + usd(j.payOffer), (j.description || ''), 'Open the app — the job is already in your jobs list. The Team confirms the address and time with you there.'], WORKER_FOOTER), text: 'Direct job offer: ' + (j.service || 'Job') + (j.city ? ' in ' + j.city : '') + ' — pays ' + usd(j.payOffer) + '. It is already in your jobs list in the app.' }); }
  if (type === 'job_claimed') { const j = p.job || {}; const to = owner.slice(); if (p.customer && p.customer.email) to.push(p.customer.email); return sendMail({ to: to, subject: 'Job claimed: ' + (j.service || '') + (j.city ? ' - ' + j.city : ''), html: eventEmail('A worker claimed the job', ['Job: ' + (j.service || '') + ' in ' + (j.city || ''), 'Worker: ' + ((p.worker || {}).name || ''), 'Status: ' + (j.status || 'Claimed'), 'Open the app for the job chat with the Team and your worker.']), text: 'Job claimed.' }); }
  if (type === 'quote_decision') { const rq = p.request || {}; return sendMail({ to: owner, subject: 'Customer ' + (p.decision || 'answered') + ' the quote on ' + rq.id, html: eventEmail('Quote ' + (p.decision || ''), ['Request ' + rq.id, 'Customer: ' + (rq.customerName || ''), 'Service: ' + (rq.service || '') + ' ' + (rq.city || ''), 'Quote: ' + usd(rq.quote || (rq.estimate && rq.estimate.total) || 0)], OWNER_FOOTER), text: 'Quote ' + (p.decision || '') }); }
  if (type === 'payment_received') { const rq = p.request || {}; const cust = (p.request && p.request.customerEmail) || ''; const out = []; if (cust && cleanLang(rq.lang) === 'es') out.push(await sendMail({ to: [cust], bcc: [OWNER_EMAIL], replyTo: OWNER_EMAIL, subject: 'Pago recibido — tu cita está apartada (' + rq.id + ')', html: eventEmail('Pago recibido', ['Recibimos tu pago de ' + usd(p.paidAmount || 0) + ' por la solicitud ' + rq.id + '.', 'Tu cita está apartada. El Team te confirma tu hora contigo aquí en la app.', 'Solo mano de obra — tú compras los materiales/partes salvo acuerdo contrario.'], undefined, 'es'), text: 'Pago recibido: ' + usd(p.paidAmount || 0) + ' en la solicitud ' + rq.id + '. Tu cita está apartada. Solo mano de obra — tú compras los materiales/partes.' })); else if (cust) out.push(await sendMail({ to: [cust], bcc: [OWNER_EMAIL], replyTo: OWNER_EMAIL, subject: 'Payment received — your appointment is secured (' + rq.id + ')', html: eventEmail('Payment received', ['We received your payment of ' + usd(p.paidAmount || 0) + ' for request ' + rq.id + '.', 'Your appointment is secured. The Team will confirm your time with you here in the app.', 'Labor only — you buy materials/parts unless we agree otherwise.']), text: 'Payment received: ' + usd(p.paidAmount || 0) + ' on request ' + rq.id + '. Your appointment is secured. Labor only — you buy materials/parts.' })); out.push(await sendMail({ to: owner, subject: 'Payment received: ' + usd(p.paidAmount || 0) + ' on ' + rq.id, html: eventEmail('Payment received', ['Request ' + rq.id, 'Customer: ' + (rq.customerName || ''), 'Amount: ' + usd(p.paidAmount || 0)], OWNER_FOOTER), text: 'Payment ' + usd(p.paidAmount || 0) + ' on ' + rq.id })); return { attempted: true, sent: out.some(x => x.sent), via: 'resend' }; }
  if (type === 'homecare_welcome') { const usr = p.user || {}; if (!usr.email) return { attempted: true, sent: false, reason: 'customer has no email' }; if (cleanLang(usr.lang) === 'es') return sendMail({ to: [usr.email], bcc: [OWNER_EMAIL], replyTo: OWNER_EMAIL, subject: 'Bienvenido a HomeCare — tu primer estimado es gratis', html: eventEmail('Bienvenido a HomeCare', ['Hola ' + (usr.name || '') + ', tu membresía HomeCare ($29/mes) ya está activa.', 'Tu primer estimado en persona es GRATIS — pídelo desde tu panel cuando quieras.', 'Después: los estimados de miembro cuestan $50 (en vez de $75), 20% menos en mano de obra en trabajos bajo $1,000, y agenda prioritaria.', 'Puedes cancelar cuando quieras desde tu panel — sin penalidades, sin letra chica.', 'Solo mano de obra — tú compras los materiales/partes salvo acuerdo contrario.'], undefined, 'es'), text: 'Bienvenido a HomeCare ($29/mes). Tu primer estimado en persona es GRATIS. Cancela cuando quieras. Solo mano de obra — tú compras los materiales/partes.' }); return sendMail({ to: [usr.email], bcc: [OWNER_EMAIL], replyTo: OWNER_EMAIL, subject: 'Welcome to HomeCare — your first estimate is free', html: eventEmail('Welcome to HomeCare', ['Hi ' + (usr.name || 'there') + ', your HomeCare membership ($29/month) is now active.', 'Your first in-person estimate is FREE — request it from your dashboard whenever you are ready.', 'After that: member estimates are $50 (instead of $75), 20% off labor on jobs under $1,000, and priority scheduling.', 'You can cancel anytime from your dashboard — no penalties, no fine print.', 'Labor only — you buy materials/parts unless we agree otherwise.']), text: 'Welcome to HomeCare ($29/month). Your first in-person estimate is FREE. Cancel anytime. Labor only — you buy materials/parts.' }); }
  if (type === 'homecare_cancelled') { const usr = p.user || {}; if (!usr.email) return { attempted: true, sent: false, reason: 'customer has no email' }; if (cleanLang(usr.lang) === 'es') return sendMail({ to: [usr.email], replyTo: OWNER_EMAIL, subject: 'Membresía HomeCare cancelada', html: eventEmail('HomeCare cancelado', ['Hola ' + (usr.name || '') + ', tu membresía HomeCare ha sido cancelada.', 'Puedes volver cuando quieras desde tu panel — nos encantaría tenerte de vuelta.', 'Solo mano de obra — tú compras los materiales/partes salvo acuerdo contrario.'], undefined, 'es'), text: 'Tu membresía HomeCare ha sido cancelada. Vuelve cuando quieras desde tu panel.' }); return sendMail({ to: [usr.email], replyTo: OWNER_EMAIL, subject: 'HomeCare membership cancelled', html: eventEmail('HomeCare cancelled', ['Hi ' + (usr.name || 'there') + ', your HomeCare membership has been cancelled.', 'You can rejoin anytime from your dashboard — we would love to have you back.', 'Labor only — you buy materials/parts unless we agree otherwise.']), text: 'Your HomeCare membership has been cancelled. Rejoin anytime from your dashboard.' }); }
  if (type === 'invoice_sent') {
    const inv = p.invoice || {};
    if (!inv.customerEmail) return { attempted: true, sent: false, reason: 'invoice has no customer email' };
    return sendMail({ to: [inv.customerEmail], bcc: [OWNER_EMAIL], replyTo: OWNER_EMAIL, subject: (invoiceMailLang(inv) === 'es' ? ('Tu factura de General Handyman Solutions (' + inv.id + ') — ' + usd(inv.total || 0) + ' a pagar') : ('Your invoice from General Handyman Solutions (' + inv.id + ') — ' + usd(inv.total || 0) + ' due')), html: invoiceEmailHtml(inv), text: invoiceEmailText(inv) });
  }
  if (type === 'invoice_paid') {
    const inv = p.invoice || {};
    const out = [];
    if (inv.customerEmail) { const il = invoiceMailLang(inv); out.push(await sendMail({ to: [inv.customerEmail], bcc: [OWNER_EMAIL], replyTo: OWNER_EMAIL, subject: il === 'es' ? ('Pago recibido — factura ' + inv.id + ' pagada por completo') : ('Payment received — invoice ' + inv.id + ' paid in full'), html: il === 'es' ? eventEmail('Factura pagada — gracias', ['La factura ' + inv.id + ' (' + usd(inv.total || 0) + ') ya está PAGADA POR COMPLETO.', 'Método de pago: ' + (inv.paidMethod || 'tarjeta') + '.', '¡Gracias por tu negocio! Si necesitas algo más, responde a este correo o manda texto al (707) 862-3773.'], undefined, 'es') : eventEmail('Invoice paid — thank you', ['Invoice ' + inv.id + ' (' + usd(inv.total || 0) + ') is now PAID IN FULL.', 'Payment method: ' + (inv.paidMethod || 'card') + '.', 'Thank you for your business! If you need anything else, just reply to this email or text (707) 862-3773.']), text: il === 'es' ? ('Factura ' + inv.id + ' pagada por completo (' + usd(inv.total || 0) + '). ¡Gracias!') : ('Invoice ' + inv.id + ' paid in full (' + usd(inv.total || 0) + '). Thank you!') })); }
    out.push(await sendMail({ to: [OWNER_EMAIL], subject: 'Invoice PAID: ' + inv.id + ' — ' + usd(inv.total || 0), html: eventEmail('Invoice paid', ['Invoice ' + inv.id, 'Customer: ' + (inv.customerName || '') + ' ' + (inv.customerEmail || ''), 'Amount: ' + usd(inv.total || 0), 'Method: ' + (inv.paidMethod || 'card')], OWNER_FOOTER), text: 'Invoice ' + inv.id + ' paid: ' + usd(inv.total || 0) }));
    return { attempted: true, sent: out.some(x => x.sent), via: 'resend' };
  }
  if (type === 'estimate_reminder') {
    const rq = p.request || {};
    if (!rq.customerEmail) return { attempted: true, sent: false, reason: 'customer has no email on file' };
    return sendMail({ to: [rq.customerEmail], bcc: [OWNER_EMAIL], replyTo: OWNER_EMAIL, subject: estMailLang(rq) === 'es' ? ('Recordatorio: tu estimado (' + rq.id + ') sigue esperando — General Handyman Solutions') : ('Reminder: your estimate (' + rq.id + ') is still waiting — General Handyman Solutions'), html: estimateReminderEmailHtml(rq), text: estimateReminderEmailText(rq) });
  }
  if (type === 'invoice_reminder') {
    const inv = p.invoice || {};
    if (!inv.customerEmail) return { attempted: true, sent: false, reason: 'invoice has no customer email' };
    return sendMail({ to: [inv.customerEmail], bcc: [OWNER_EMAIL], replyTo: OWNER_EMAIL, subject: (invoiceMailLang(inv) === 'es' ? ('Recordatorio de pago: factura ' + inv.id + ' (' + usd(inv.total || 0) + ') sigue sin pagar') : ('Payment reminder: invoice ' + inv.id + ' (' + usd(inv.total || 0) + ') is still unpaid')), html: invoiceReminderEmailHtml(inv), text: invoiceReminderEmailText(inv) });
  }
  if (type === 'cart_reminder') {
    const c = p.cart || {};
    if (!c.customerEmail) return { attempted: true, sent: false, reason: 'cart has no customer email' };
    const es = c.lang === 'es';
    return sendMail({ to: [c.customerEmail], bcc: [OWNER_EMAIL], replyTo: OWNER_EMAIL, subject: es ? ('Recordatorio: tu propuesta (' + c.id + ') sigue esperando — General Handyman Solutions') : ('Reminder: your proposal (' + c.id + ') is still waiting — General Handyman Solutions'), html: cartReminderEmailHtml(c), text: cartReminderEmailText(c) });
  }
  if (type === 'payment_failed') {
    const usr = p.user || {};
    if (!usr.email) return { attempted: true, sent: false, reason: 'customer has no email' };
    const parts = paymentFailedEmailParts(p);
    const lang = cleanLang(usr.lang);
    if (lang === 'es') return sendMail({ to: [usr.email], bcc: [OWNER_EMAIL], replyTo: OWNER_EMAIL, subject: 'Pago fallido — actualiza tu tarjeta', html: eventEmail('Tu pago falló', [parts.es, '— The Team'], undefined, 'es'), text: parts.es + '\n\n— The Team · (707) 862-3773' });
    if (lang === 'en') return sendMail({ to: [usr.email], bcc: [OWNER_EMAIL], replyTo: OWNER_EMAIL, subject: 'Payment failed — please update your card', html: eventEmail('Your payment failed', [parts.en, '— The Team']), text: parts.en + '\n\n— The Team · (707) 862-3773' });
    return sendMail({ to: [usr.email], bcc: [OWNER_EMAIL], replyTo: OWNER_EMAIL, subject: 'Payment failed — please update your card · Pago fallido — actualiza tu tarjeta', html: eventEmail('Your payment failed · Tu pago falló', [parts.en, parts.es, '— The Team']), text: parts.en + '\n\n' + parts.es + '\n\n— The Team · (707) 862-3773' });
  }
  if (type === 'review_request') {
    const rq = p.request || {};
    if (!rq.customerEmail) return { attempted: true, sent: false, reason: 'customer has no email on file' };
    if (!p.reviewUrl) return { attempted: true, sent: false, reason: 'no google review link configured' };
    const parts = reviewAskEmailParts(p);
    const lang = cleanLang(rq.lang);
    if (lang === 'es') return sendMail({ to: [rq.customerEmail], bcc: [OWNER_EMAIL], replyTo: OWNER_EMAIL, subject: '¡Gracias! ¿Cómo lo hicimos?', html: eventEmail('¡Gracias!', [parts.es, '— The Team'], undefined, 'es'), text: parts.es + '\n\n— The Team · (707) 862-3773' });
    if (lang === 'en') return sendMail({ to: [rq.customerEmail], bcc: [OWNER_EMAIL], replyTo: OWNER_EMAIL, subject: 'Thank you! How did we do?', html: eventEmail('Thank you!', [parts.en, '— The Team']), text: parts.en + '\n\n— The Team · (707) 862-3773' });
    return sendMail({ to: [rq.customerEmail], bcc: [OWNER_EMAIL], replyTo: OWNER_EMAIL, subject: 'Thank you! How did we do? · ¡Gracias! ¿Cómo lo hicimos?', html: eventEmail('Thank you! · ¡Gracias!', [parts.en, parts.es, '— The Team']), text: parts.en + '\n\n' + parts.es + '\n\n— The Team · (707) 862-3773' });
  }
  return { attempted: false, sent: false, reason: 'no email template for ' + type };
}
async function sendAutomation(type, payload) {
  if (mailReady()) { const m = await resendAutomation(type, payload); if (m.sent || !googleReady()) return m; }
  if (googleReady()) return googleAutomation(type, payload);
  return { attempted: false, sent: false, reason: 'email automation is not connected yet' };
}
function fireAutomation(type, payload) { sendAutomation(type, payload).catch(() => {}); }

// ---------- Stripe payments (added 2026-10-10) ----------
// Env: STRIPE_SECRET_KEY (required for payments), STRIPE_WEBHOOK_SECRET (verifies
// /api/stripe/webhook signatures), STRIPE_PRICE_HOMECARE (optional; when absent and
// the secret key is set, a $29/mo HomeCare price is auto-created once via the API
// and its id is saved in db.settings so it is reused instead of duplicated).
// Estimate payments use dynamic price_data (exact "due to book" amount), so no
// per-amount price ids are needed. Everything degrades gracefully when keys are
// absent: /api/stripe/config reports configured:false and checkout endpoints
// return 400 "payments not connected" instead of crashing.
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
// v123 STABILITY: a SECOND accepted signing secret. Root cause of the
// Nov 23 → Dec 2 webhook outage (proven 2026-12-03 by resending a real
// signed event from the Stripe dashboard): the app's configured secret
// did not match the live endpoint's secret, so EVERY delivery — real
// payments included — was rejected 400 "bad signature" until Stripe
// disabled the endpoint. With two slots, a secret/endpoint rotation is
// zero-downtime: put the NEW secret in STRIPE_WEBHOOK_SECRET_2 first,
// confirm deliveries verify, then swap the primary at leisure. A
// mismatch can never again silently kill every delivery at once.
const STRIPE_WEBHOOK_SECRET_2 = process.env.STRIPE_WEBHOOK_SECRET_2 || '';
// STRIPE_API_BASE exists so local tests can point the Stripe client at a
// mock; production leaves it unset and always talks to api.stripe.com.
const STRIPE_API = process.env.STRIPE_API_BASE || 'https://api.stripe.com/v1';
// v80.6: /api/admin/stripe/health used to fetch Stripe LIVE on every
// call — and loadAdmin() calls it (via loadInvoices) after nearly
// every admin action. The result is now cached server-side for ~60 s;
// the response says when it is cached (cached + ageSec) so the admin
// panel never presents a stale check as fresh.
const STRIPE_HEALTH_TTL_MS = 60000;
let stripeHealthCache = { at: 0, body: null };
const HOMECARE_MONTHLY_CENTS = 2900;
// Membership plans (added 2026-10-21): one active plan is stored on the user
// as u.membershipPlan = { planKey, type, visitsPerMonth, priceId, productId,
// status, subscriptionId, since, cancelAt }. HomeCare remains the legacy
// benefit flag: HomeCare and HomeCare Plus set homeCareStatus='active' (so
// every existing isMember path — 20% labor discount, $50 estimates, the free
// first estimate — applies to Plus exactly as it does to HomeCare), while
// Yard Care records ONLY the yard plan and grants no HomeCare benefits.
const MEMBERSHIP_PLANS = {
  homecare: { key: 'homecare', type: 'homecare', kind: 'homecare', name: 'HomeCare', monthlyCents: 2900, visitsPerMonth: 0, priceId: '', productId: '' },
  yard1: { key: 'yard1', type: 'yard', kind: 'yardcare', name: 'Yard Care', monthlyCents: 7500, visitsPerMonth: 1, priceId: 'price_1UTmMwLu9cCIcixBELdMhHh3', productId: 'prod_VU0voRBxqFjPoE' },
  yard2: { key: 'yard2', type: 'yard', kind: 'yardcare', name: 'Yard Care', monthlyCents: 15000, visitsPerMonth: 2, priceId: 'price_1UTmQtLu9cCIcixBkCpLd2k2', productId: 'prod_VU0voRBxqFjPoE' },
  plus1: { key: 'plus1', type: 'plus', kind: 'homecare-plus', name: 'HomeCare Plus', monthlyCents: 10000, visitsPerMonth: 1, priceId: 'price_1UTmS6Lu9cCIcixB312eNpYF', productId: 'prod_VU0t2nkCsauZe1' },
  plus2: { key: 'plus2', type: 'plus', kind: 'homecare-plus', name: 'HomeCare Plus', monthlyCents: 17500, visitsPerMonth: 2, priceId: 'price_1UTmSKLu9cCIcixBmcSF51Cm', productId: 'prod_VU0t2nkCsauZe1' }
};
function membershipPlanPriceId(plan, source) {
  if (!plan) return '';
  if (plan.key !== 'homecare') return plan.priceId || '';
  return (source && source.priceId) || process.env.STRIPE_PRICE_HOMECARE || (db.settings && db.settings.stripeHomeCarePrice) || '';
}
function membershipPlanOf(u) {
  const empty = { planKey: null, type: null, name: '', monthly: 0, visitsPerMonth: 0, status: 'none', priceId: '', productId: '', subscriptionId: '', since: null, cancelAt: null, checkoutKind: null };
  if (!u) return empty;
  const stored = (u.membershipPlan && typeof u.membershipPlan === 'object') ? u.membershipPlan : null;
  if (stored && MEMBERSHIP_PLANS[stored.planKey]) {
    const plan = MEMBERSHIP_PLANS[stored.planKey];
    return { planKey: plan.key, type: plan.type, name: plan.name, monthly: plan.monthlyCents / 100, visitsPerMonth: plan.visitsPerMonth, status: stored.status || 'none', priceId: stored.priceId || membershipPlanPriceId(plan, stored), productId: stored.productId || plan.productId || '', subscriptionId: stored.subscriptionId || '', since: stored.since || null, cancelAt: stored.cancelAt || null, checkoutKind: plan.kind };
  }
  // Legacy users (HomeCare sold before plan records existed): derive the
  // plan from the HomeCare fields so nothing about their status changes.
  const legacyStatus = u.homeCareStatus || 'none';
  if (legacyStatus !== 'none' || u.stripeSubscriptionId) {
    const plan = MEMBERSHIP_PLANS.homecare;
    return { planKey: plan.key, type: plan.type, name: plan.name, monthly: plan.monthlyCents / 100, visitsPerMonth: 0, status: legacyStatus, priceId: membershipPlanPriceId(plan, u), productId: '', subscriptionId: u.stripeSubscriptionId || '', since: u.homeCareSince || null, cancelAt: u.homeCareCancelAt || null, checkoutKind: plan.kind };
  }
  return Object.assign({}, empty, { subscriptionId: u.stripeSubscriptionId || '' });
}
function setMembershipPlan(u, planKey, patch) {
  const plan = MEMBERSHIP_PLANS[planKey];
  if (!u || !plan) return null;
  patch = patch || {};
  const prev = (u.membershipPlan && typeof u.membershipPlan === 'object' && MEMBERSHIP_PLANS[u.membershipPlan.planKey]) ? u.membershipPlan : {};
  const next = {
    planKey: plan.key,
    type: plan.type,
    visitsPerMonth: plan.visitsPerMonth,
    priceId: patch.priceId || prev.priceId || membershipPlanPriceId(plan, prev),
    productId: patch.productId || prev.productId || plan.productId || '',
    status: patch.status || prev.status || 'none',
    subscriptionId: patch.subscriptionId || prev.subscriptionId || '',
    since: patch.since !== undefined ? patch.since : (prev.since || null),
    cancelAt: patch.cancelAt !== undefined ? patch.cancelAt : (prev.cancelAt || null)
  };
  u.membershipPlan = next;
  if (next.subscriptionId) u.stripeSubscriptionId = next.subscriptionId;
  return membershipPlanOf(u);
}
// ---------- Campaign source (v24, A5) ----------
// Join links may carry ?src=CODE (e.g. #join-plus1?src=INSTA1). The client
// forwards it as `source` on the membership subscribe/checkout calls; it is
// sanitized and stashed as u.pendingSource, then promoted to u.source AT
// ACTIVATION TIME by the two activators below (and the checkout-webhook
// HomeCare branch) — so every activation path records it exactly once, and
// the FIRST source an account ever activates with wins (never overwritten).
function sanitizeSource(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return /^[A-Za-z0-9_-]{1,24}$/.test(s) ? s : null;
}
// v80.11: the ONE email-shape check (same pattern the account flows
// use). A stored string that fails it must never reach Stripe as
// customer_email — Stripe rejects the whole session (the invoice 502).
function looksLikeEmail(v) { return typeof v === 'string' && /.+@.+\..+/.test(v.trim()); }
function stashPendingSource(u, raw) {
  const s = sanitizeSource(raw);
  if (u && s) u.pendingSource = s;
}
function applySourceAtActivation(u) {
  if (!u) return;
  if (!u.source) { const s = sanitizeSource(u.pendingSource); if (s) u.source = s; }
  if (u.pendingSource) delete u.pendingSource;
}
// ---------- v79 P0-7: sprint measurement (first-party, no external analytics) ----------
// The acquisition source now lands on the CUSTOMER RECORD at signup
// (first touch wins, never overwritten), is stamped on the FIRST order,
// and keeps promoting at membership activation (the v24 path above).
// `source`/`src` ride along exactly as before; utm_source/medium/campaign
// are accepted too and folded into the same sanitized code.
function acquisitionSource(b) {
  if (!b || typeof b !== 'object') return null;
  const direct = sanitizeSource(b.source) || sanitizeSource(b.src);
  if (direct) return direct;
  const parts = [sanitizeSource(b.utm_source), sanitizeSource(b.utm_medium), sanitizeSource(b.utm_campaign)].filter(Boolean);
  return parts.length ? parts.join('_').slice(0, 24) : null;
}
function stampUserSource(u, raw) {
  if (!u || u.role !== 'customer' || u.source) return;
  const s = raw && typeof raw === 'object' ? acquisitionSource(raw) : sanitizeSource(raw);
  if (s) u.source = s;
}
function activateMembershipPlan(u, planKey, opts) {
  opts = opts || {};
  const plan = MEMBERSHIP_PLANS[planKey];
  if (!u || !plan) return null;
  applySourceAtActivation(u);
  const before = membershipPlanOf(u);
  const now = new Date().toISOString();
  const sameActive = before.planKey === planKey && before.status === 'active' && (!opts.subscriptionId || !before.subscriptionId || before.subscriptionId === opts.subscriptionId);
  const first = !!opts.first || !before.since;
  const mp = setMembershipPlan(u, planKey, { status: 'active', subscriptionId: opts.subscriptionId || before.subscriptionId || '', since: before.since || now, cancelAt: null });
  if (plan.type === 'homecare' || plan.type === 'plus') {
    // Plus IS HomeCare for benefit purposes: reuse the exact legacy flag
    // every member check in this file already reads.
    u.homeCareStatus = 'active';
    if (!u.homeCareSince) u.homeCareSince = mp.since || now;
    u.homeCareCancelAt = null;
    if (first && !before.since) u.freeEstimateUsed = false; // one free estimate per ACCOUNT: 'since' survives plan switches and rejoins, so they never re-grant it (only a genuinely first membership resets the flag)
  }
  if (!sameActive) {
    if (plan.type === 'yard') {
      notify(u.id, 'membership', 'Welcome to Yard Care! Your plan is active — ' + plan.visitsPerMonth + ' yard visit' + (plan.visitsPerMonth === 1 ? '' : 's') + ' per month included. The Team will schedule your visits with you.', '#memberships');
      notifyAdmins('membership', u.name + ' (' + u.email + ') joined Yard Care ($' + (plan.monthlyCents / 100) + '/mo, ' + plan.visitsPerMonth + ' visit' + (plan.visitsPerMonth === 1 ? '' : 's') + '/mo).');
    } else if (plan.type === 'plus') {
      notify(u.id, 'membership', 'Welcome to HomeCare Plus! Your membership is active: all HomeCare benefits (first in-person estimate FREE, then $50 member estimates, 20% off labor on jobs under $1,000, priority scheduling) PLUS ' + plan.visitsPerMonth + ' yard visit' + (plan.visitsPerMonth === 1 ? '' : 's') + ' per month.', '#memberships');
      notifyAdmins('membership', u.name + ' (' + u.email + ') joined HomeCare Plus ($' + (plan.monthlyCents / 100) + '/mo, ' + plan.visitsPerMonth + ' yard visit' + (plan.visitsPerMonth === 1 ? '' : 's') + '/mo).');
    }
  }
  if (plan.visitsPerMonth > 0) ensureYardVisitProposals(u); // v25 (B2)
  save();
  return mp;
}
// ---------- Yard visit proposals (v25, B2) ----------
// When a membership with a yard entitlement (Yard Care / HomeCare Plus)
// activates — first join, webhook restore, portal sync, or a plan CHANGE
// into a yard plan — the current period's visits appear in the Yard
// Calendar as status 'proposed': no worker, no confirmed date yet. Gabriel
// confirms/adjusts the date himself (existing Yard Calendar flow). Dedupe
// key: member + period month + plan — an auto proposal is generated at
// most once per key, so re-activations and webhook replays never double
// up. Proposals are NEVER silently deleted: if the plan changes
// mid-period, the old plan's still-proposed auto visits are marked
// 'cancelled' (visible to admin, with a note); a cancelled membership
// simply stops new generation — its existing proposals stay on the
// calendar, flagged with the membership state via the visit's plan view.
function yardPeriodKey(d) { d = d || new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); }
function ensureYardVisitProposals(u) {
  if (!u || u.role !== 'customer') return [];
  const plan = membershipPlanOf(u);
  if (plan.status !== 'active' || !(plan.visitsPerMonth > 0)) return [];
  if (!Array.isArray(db.yardVisits)) db.yardVisits = [];
if (!Array.isArray(db.auditLog)) db.auditLog = [];
  const period = yardPeriodKey(new Date());
  db.yardVisits.forEach(v => {
    if (v.userId === u.id && v.period === period && v.source === 'auto' && v.planKey !== plan.planKey && v.status === 'proposed') {
      v.status = 'cancelled';
      v.notes = ((v.notes || '') + ' Superseded by plan change.').trim();
    }
  });
  const existing = db.yardVisits.filter(v => v.userId === u.id && v.period === period && v.planKey === plan.planKey && v.source === 'auto');
  if (existing.length >= plan.visitsPerMonth) return existing;
  const now = new Date();
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  let baseDay = now.getDate();
  const sp = normalizeStartPreference(u.startPreference);
  if (sp && sp.type === 'date' && sp.date && sp.date.slice(0, 7) === period) baseDay = Number(sp.date.slice(8, 10)) || baseDay;
  for (let i = existing.length; i < plan.visitsPerMonth; i++) {
    const day = Math.min(baseDay + i * 14, lastDay);
    const v = { id: id('YV'), userId: u.id, date: period + '-' + String(day).padStart(2, '0'), status: 'proposed', notes: '', createdAt: new Date().toISOString(),
      source: 'auto', period, planKey: plan.planKey, assignedWorkerId: null, beforePhoto: null, afterPhoto: null, completedAt: null, workerPay: null };
    db.yardVisits.push(v); existing.push(v);
  }
  return existing;
}
function cancelMembershipPlan(u, planKey, opts) {
  opts = opts || {};
  const plan = MEMBERSHIP_PLANS[planKey];
  if (!u || !plan) return null;
  const before = membershipPlanOf(u);
  if (before.subscriptionId && opts.subscriptionId && before.subscriptionId !== opts.subscriptionId) return before;
  const now = new Date().toISOString();
  const mp = setMembershipPlan(u, planKey, { status: 'cancelled', subscriptionId: opts.subscriptionId || before.subscriptionId || '', since: before.since || null, cancelAt: now });
  if (plan.type === 'homecare' || plan.type === 'plus') {
    u.homeCareStatus = 'cancelled';
    u.homeCareCancelAt = now;
  }
  return mp;
}
function planFromSubscription(obj, fallback) {
  const md = (obj && obj.metadata) || {};
  const items = (obj && obj.items && Array.isArray(obj.items.data)) ? obj.items.data : [];
  const firstItem = items[0] || {};
  const priceId = typeof firstItem.price === 'string' ? firstItem.price : (firstItem.price && firstItem.price.id) || '';
  // Match the configured price id OR the resolver's cached id (v40) — a
  // subscription created through membershipPriceIdFor carries the resolved
  // price, which must still name its plan here.
  const planPriceIds = (pl) => [pl.priceId, db.settings && db.settings['stripePrice_' + pl.key], pl.key === 'homecare' ? ((db.settings && db.settings.stripeHomeCarePrice) || process.env.STRIPE_PRICE_HOMECARE || '') : ''].filter(Boolean);
  const byPrice = priceId ? Object.keys(MEMBERSHIP_PLANS).map(k => MEMBERSHIP_PLANS[k]).find(pl => planPriceIds(pl).includes(priceId)) : null;
  // The charged price is the truth (v20): subscription metadata can lag a
  // plan change, so if the price names a DIFFERENT plan than the metadata,
  // believe the price — a late/out-of-order subscription.updated webhook
  // must never stomp a member's new plan back to the old one.
  if (byPrice && md.plan && MEMBERSHIP_PLANS[md.plan] && MEMBERSHIP_PLANS[md.plan].key !== byPrice.key) return byPrice;
  if (md.plan && MEMBERSHIP_PLANS[md.plan]) return MEMBERSHIP_PLANS[md.plan];
  if (byPrice) return byPrice;
  if (md.kind === 'homecare') return MEMBERSHIP_PLANS.homecare;
  if (fallback && fallback.planKey && fallback.subscriptionId && obj && fallback.subscriptionId === obj.id) return MEMBERSHIP_PLANS[fallback.planKey];
  return null;
}
function userForSubscription(obj) {
  if (!obj) return null;
  const md = obj.metadata || {};
  if (md.userId) { const byMeta = db.users.find(x => x.id === md.userId); if (byMeta) return byMeta; }
  return db.users.find(x => x.stripeSubscriptionId && x.stripeSubscriptionId === obj.id)
    || (obj.customer ? db.users.find(x => x.stripeCustomerId && x.stripeCustomerId === obj.customer) : null)
    || null;
}
function syncMembershipPlanFromSubscription(u, obj) {
  if (!u || !obj) return membershipPlanOf(u);
  const before = membershipPlanOf(u);
  const plan = planFromSubscription(obj, before);
  if (!plan) return before;
  if (before.status === 'active' && before.subscriptionId && obj.id && before.subscriptionId !== obj.id) return before; // never let a second subscription clobber the active plan
  const status = (obj.status === 'active' || obj.status === 'trialing') ? 'active' : (obj.status || before.status || 'none');
  const mp = setMembershipPlan(u, plan.key, {
    status,
    subscriptionId: obj.id || before.subscriptionId || '',
    since: before.since || (obj.created ? new Date(Number(obj.created) * 1000).toISOString() : null),
    cancelAt: obj.cancel_at ? new Date(Number(obj.cancel_at) * 1000).toISOString() : before.cancelAt
  });
  if (status === 'active') {
    if (plan.type === 'homecare' || plan.type === 'plus') {
      u.homeCareStatus = 'active';
      if (!u.homeCareSince) u.homeCareSince = mp.since || new Date().toISOString();
      u.homeCareCancelAt = obj.cancel_at ? mp.cancelAt : null;
    } else if (before.subscriptionId && before.subscriptionId === obj.id && (before.type === 'homecare' || before.type === 'plus')) {
      // Same subscription changed INTO a yard-only plan (e.g. via the
      // billing portal): the HomeCare benefits go with the old plan.
      u.homeCareStatus = 'none';
      u.homeCareCancelAt = null;
    }
  } else if (status === 'canceled') {
    if (plan.type === 'homecare' || plan.type === 'plus') { u.homeCareStatus = 'cancelled'; u.homeCareCancelAt = new Date().toISOString(); }
  }
  // v25 (B2): a subscription sync that lands the member ACTIVE on a yard
  // plan (portal upgrade, renewal rollover, reactivation) tops up the
  // current period's visit proposals — dedupe makes repeats harmless.
  if (status === 'active' && plan.visitsPerMonth > 0) ensureYardVisitProposals(u);
  return mp;
}
function publicMembershipPlan(plan) {
  return { key: plan.key, type: plan.type, name: plan.name, monthly: plan.monthlyCents / 100, visitsPerMonth: plan.visitsPerMonth, priceId: membershipPlanPriceId(plan, null), productId: plan.productId || '', checkoutKind: plan.kind };
}
function membershipPlansPublic() {
  const out = {};
  Object.keys(MEMBERSHIP_PLANS).forEach(k => { out[k] = publicMembershipPlan(MEMBERSHIP_PLANS[k]); });
  return out;
}

// ---------- Stripe Connect worker payouts (v29, 2026-10-22) ----------
// Gabriel's rule (2026-10-22): a technician's pay is AUTOMATED. Each worker
// connects a Stripe Express account ONCE (ID + bank, Stripe-hosted, about
// 2 minutes — prompted from their first login). When a job reaches
// 'Done — photos sent' AND the customer's payment on its request has been
// captured, the app transfers the job's payOffer to the worker's account;
// Stripe then pays it out to their bank. Gabriel never sends payouts by
// hand — but he CAN force/retry one with POST /api/admin/jobs/:id/pay-worker
// (the semi-manual override). The worker NEVER needs the customer's total
// for this; only their own payOffer moves.
async function refreshWorkerConnect(u, force) {
  if (!u || !u.stripeAccountId || !stripeReady()) return !!(u && u.stripePayoutsReady);
  const fresh = u.stripeCheckedAt && (Date.now() - new Date(u.stripeCheckedAt).getTime() < 5 * 60 * 1000);
  if (fresh && !force) return !!u.stripePayoutsReady;
  try {
    const acct = await stripeGet('/accounts/' + u.stripeAccountId);
    u.stripePayoutsReady = !!acct.payouts_enabled;
    u.stripeDetailsSubmitted = !!acct.details_submitted;
    u.stripeCheckedAt = new Date().toISOString();
    save();
  } catch (e) { console.error('connect: status refresh failed for ' + u.id + ':', e.message); }
  return !!u.stripePayoutsReady;
}
async function maybePayWorkerForJob(j, opts) {
  opts = opts || {};
  try {
    if (!j || !j.assignedWorkerId || !(Number(j.payOffer) + jobSalesCommission(j) > 0)) return;
    if (j.payoutTransferId) { if (j.payoutStatus !== 'paid') { j.payoutStatus = 'paid'; save(); } return; }
    if (j.payoutInFlight && (Date.now() - j.payoutInFlight < 120000)) return; // a transfer attempt is already running — never double-pay
    j.payoutTriedAt = new Date().toISOString();
    if (j.status !== 'Done — photos sent' && !opts.force) return;
    const w = db.users.find(x => x.id === j.assignedWorkerId);
    if (!w) return;
    if (!stripeReady()) { j.payoutStatus = 'stripe_off'; save(); return; }
    // v101 (M6): the in-flight flag goes on BEFORE the awaited Connect
    // refresh — previously a concurrent caller could pass the top check
    // during that await and double-fire the transfer.
    j.payoutInFlight = Date.now(); save();
    if (w.stripeAccountId && !w.stripePayoutsReady) await refreshWorkerConnect(w);
    if (!w.stripeAccountId || !w.stripePayoutsReady) { delete j.payoutInFlight;
      // v80.8: THE hold. Since claims no longer require Connect, this is
      // the normal path for a gateless worker's finished job: NO
      // transfer is attempted — the pay waits in-app under
      // 'awaiting_worker_setup', the admin is nagged once (below), and
      // the sweep / connect-status retry releases it after setup.
      j.payoutStatus = 'awaiting_worker_setup'; save();
      if (!j.payoutSetupNagAt) { j.payoutSetupNagAt = new Date().toISOString(); notifyAdmins('payment', 'Job ' + j.id + ' is done but ' + w.name + ' has not finished setting up payouts — their ' + usd(Number(j.payOffer) + jobSalesCommission(j)) + ' is waiting.'); save(); }
      return;
    }
    const r = j.requestId ? db.requests.find(x => x.id === j.requestId) : null;
    // v44: the gate is PAID — a pay-in-full order payment (r.payment) counts
    // exactly like a legacy captured hold (old jobs keep resolving on the
    // hold trail). New stamps say 'awaiting_payment'; the legacy
    // 'awaiting_capture' stamp still renders and sweeps for old jobs.
    if (r && !requestIsPaid(r)) { delete j.payoutInFlight; j.payoutStatus = 'awaiting_payment'; save(); return; }
    // v80.11/v80.13: the sales commission (his own sold job, completed
    // by him) rides THIS SAME transfer — one payout event, payOffer +
    // commission (on a sold job the two lines sum to his 68% take).
    const commission811 = jobSalesCommission(j);
    const amount = Math.round((Number(j.payOffer) + commission811) * 100);
    j.payoutInFlight = Date.now(); save();
    let tr;
    try { tr = await stripeApi('/transfers', { amount, currency: 'usd', destination: w.stripeAccountId, transfer_group: j.id, description: 'GHS payout - job ' + j.id + ' (' + (j.service || 'job') + ')', 'metadata[jobId]': j.id, 'metadata[workerId]': w.id }, { idempotencyKey: 'ghs-job-payout-' + j.id + '-' + new Date().toISOString().slice(0, 10) }); } // v101 (M6): a lost response retries into the SAME transfer (same-day key); a next-day retry gets a fresh key
    finally { delete j.payoutInFlight; }
    j.payoutTransferId = tr.id; j.payoutStatus = 'paid'; j.payoutAt = new Date().toISOString(); j.workerPaid = true; delete j.payoutError;
    save();
    notify(w.id, 'payment', 'Your payout of ' + usd(amount / 100) + ' for job ' + j.id + ' (' + (j.service || '') + ')' + (commission811 > 0 ? ' — including your ' + usd(commission811) + ' sales commission' : '') + ' was sent via Stripe — it pays out to your bank automatically.', '#worker');
    notifyAdmins('payment', 'Worker payout sent: ' + usd(amount / 100) + ' to ' + w.name + ' for job ' + j.id + (commission811 > 0 ? ' (includes ' + usd(commission811) + ' sales commission)' : '') + ' (transfer ' + tr.id + ').');
  } catch (e) {
    const msg = String((e && e.message) || e);
    j.payoutStatus = /insufficient/i.test(msg) ? 'pending_funds' : 'error';
    j.payoutError = msg.slice(0, 200);
    save();
    notifyAdmins('payment', 'Worker payout for job ' + j.id + ' did not go out (' + j.payoutStatus + '): ' + j.payoutError);
  }
}
// Retry payouts that were waiting (funds pending, capture not in yet, or
// the worker had not finished setup). Runs inside normal request handling
// only — throttled — never as background work.
let lastPayoutSweep = 0;
function sweepPendingPayouts() {
  const now = Date.now();
  if (now - lastPayoutSweep < 60 * 1000) return;
  lastPayoutSweep = now;
  db.jobs.filter(j => !j.payoutTransferId
    && ['pending_funds', 'awaiting_capture', 'awaiting_payment', 'awaiting_worker_setup'].includes(j.payoutStatus)
    && j.status === 'Done — photos sent'
    && !(j.payoutTriedAt && (now - new Date(j.payoutTriedAt).getTime() < 2 * 60 * 1000)))
    .slice(0, 10)
    .forEach(j => { maybePayWorkerForJob(j); accrueCaptainOverride(j); });
}
// ---------- v80.11 ALCANCE (Gabriel, 2026-11-01, "dale a todo") ----------
// The growth build, five settled pieces on ONE set of rails:
//  (1) the 50-MILE RULE — a job whose service address measures more than
//      50 miles from a worker's base city never reaches that worker
//      (board, alerts, SSE, claim). Admin sees everything. A job whose
//      address cannot be measured stays visible, flagged unmeasured.
//  (2) WORKER REFERRALS — every tech carries a personal code that rides
//      the EXISTING ?src= stamp (first-touch source on the customer
//      record). $10 flat when a referred membership pays its FIRST REAL
//      charge — never at free-trial start — paid through the worker's
//      own Stripe Connect on the same rails as job pay.
//  (3) MENÚ DE VENTA — tech-zone-only seller view: customer list price
//      + the tech's guaranteed take (v80.13: 68% of the price — the
//      SOLD-TAKE law below; it was standard pay + $10 in v80.11).
//  (4) SALES COMMISSION — the $10 line inside that 68% take for a job
//      the tech SOLD in-app and COMPLETES, transferred in the same
//      payout as his pay (payOffer + commission = the 68% take).
//  (5) CREADOR DE ESTIMADOS — techs send estimates DIRECTLY (Gabriel's
//      explicit call: no approval step); the system guards the $1,000
//      guardrail and the 20% margin floor instead, and every tech
//      estimate is visible in admin from the moment it exists.
const REFERRAL_BOUNTY = 10;
const SALES_COMMISSION = 10;
const JOB_RANGE_MILES = 50;
const COMPANY_HOURLY = 75, WORKER_HOURLY = 50;
// The 20% MARGIN FLOOR as pure functions — the exact math the estimate
// creator (item 5) enforces, factored out so the test suite can pin it
// DIRECTLY (unit pins) instead of only through the endpoint:
// margin = (total − techPay − Stripe fee) / total ≥ 0.20, fee = 2.9% + $0.30.
const MARGIN_FLOOR = 0.20;
const STRIPE_FEE_PCT = 0.029;
const STRIPE_FEE_FLAT = 0.30;
function marginOkAfterFees(total, pay) { const t = Number(total) || 0; const fee = t * STRIPE_FEE_PCT + STRIPE_FEE_FLAT; return t > 0 && ((t - (Number(pay) || 0) - fee) / t) >= MARGIN_FLOOR - 1e-9; }
function minTotalForMargin(pay) { return ((Number(pay) || 0) + STRIPE_FEE_FLAT) / (1 - MARGIN_FLOOR - STRIPE_FEE_PCT); }
// --- v80.13: GABRIEL'S 68% SOLD-TAKE LAW (settled 2026-11-01) ---
// When a tech SELLS a job through the app (his sales-menu cart link or
// his own estimate), his guaranteed TOTAL take is 68% of the job's
// FINAL customer total (post member discount — what the customer
// actually pays), sales commission INCLUDED: TV Mounting $175 -> $119.
// The house keeps ~29% after Stripe fees on every sold job. The take
// keeps the two-line breakdown the money views already show: the $10
// commission line (clamped to the take itself, so neither line ever
// goes negative) + payOffer for the rest. Jobs the tech did NOT sell
// keep the standard pay model, untouched.
const SOLD_TAKE_PCT = 0.68;
function soldTakeForTotal(total) {
  const t = Number(total) || 0;
  const take = t > 0 ? Math.round(t * SOLD_TAKE_PCT) : 0;
  const commission = Math.max(0, Math.min(SALES_COMMISSION, take));
  return { take, commission, pay: take - commission };
}
// The smallest FINAL total whose 68% take still clears the margin
// floor — the tech estimate creator's raise target under the new law.
function minTotalForSoldMargin() { return STRIPE_FEE_FLAT / (1 - MARGIN_FLOOR - SOLD_TAKE_PCT - STRIPE_FEE_PCT); }
// Typical hours per catalog service — the SAME hours the prices were
// built from (menu metas + MASTER-SERVICE-LIST). Standard tech pay for
// a service is $50/hr × these hours, min $50 (Gabriel's pay model).
const SERVICE_HOURS = { 'closet-doors': 2.5, 'door-slab-swap': 2, 'door-knob-install': 1, 'deadbolt-install': 0.75, 'deadbolt-knob-combo': 1, 'smart-lock-install': 1.5, 'door-adjustment': 1, 'weatherstripping': 1, 'screen-door-install': 2, 'sliding-door-service': 1.5, 'window-screen-repair': 1, 'pet-door-install': 2, 'furniture-assembly': 1.5, 'furniture-assembly-large': 2.5, 'closet-organizer': 3, 'floating-shelves': 1, 'cabinet-hardware-install': 1, 'baby-gate-install': 1, 'picture-mirror-hanging': 1, 'mirror-cabinet-install': 1, 'curtain-rod-install': 0.75, 'blinds-install': 0.5, 'blinds-install-deal': 0.5, 'baseboard-install': 3, 'baseboard-repair': 1.5, 'laminate-floor-repair': 3, 'carpet-repair': 2.5, 'transition-strip-install': 1, 'drywall-patch-small': 1.5, 'drywall-patch-medium': 3, 'drywall-holes-set': 1, 'paint-room': 4, 'paint-room-large': 6, 'paint-room-large-ceiling': 8, 'accent-wall-painting': 2.5, 'interior-door-painting': 1, 'fence-picket-repair': 2, 'fence-post-replacement': 1.25, 'deck-board-replacement': 2, 'gate-repair': 1.5, 'tv-mounting': 2, 'tv-mounting-large': 2.5, 'soundbar-mounting': 1, 'ceiling-fan': 1.5, 'chandelier-swap': 1.5, 'light-fixture-swap': 1, 'exhaust-fan-swap': 2, 'dimmer-switch-swap': 0.75, 'smoke-co-detector-install': 1, 'ring-doorbell': 1, 'smart-thermostat-install': 1.5, 'security-camera-install': 1, 'garage-opener': 3, 'holiday-lights': 2.5, 'holiday-lights-two-story': 3.5, 'holiday-lights-takedown': 1, 'holiday-lights-takedown-two-story': 3, 'tree-combo-small': 1.5, 'tree-combo-medium': 2, 'tree-combo-premium': 3, 'window-ac-install': 1.5, 'faucet-replacement': 1.5, 'toilet-replacement': 2.5, 'toilet-repair': 1, 'garbage-disposal-swap': 2, 'showerhead-swap': 0.75, 'tub-shower-recaulk': 1.5, 'grab-bar-install': 1, 'p-trap-swap': 1.5, 'bidet-seat-install': 1.5, 'dryer-vent-cleaning': 1.5, 'washer-dryer-hookup': 1.5, 'drain-unclog': 1, 'dishwasher-swap': 2, 'vanity-swap': 3, 'bathroom-accessories-install': 1, 'hose-bibb-swap': 1.5, 'water-heater': 3.5, 'gutter-cleaning': 2, 'gutter-cleaning-two-story': 3, 'pressure-washing': 2, 'pressure-washing-large': 3, 'yard-cleanup': 2, 'sprinkler-irrigation': 1.5, 'green-waste': 1.5, 'junk-minimum': 1.5, 'junk-medium': 2, 'junk-large': 2.5, 'junk-full': 3, 'junk-single-item': 1, 'appliance-removal': 1, 'mattress-removal': 1, 'garage-cleanout': 2, 'debris-removal': 2, 'mailbox-install': 1.5, 'fuel-pump-replacement': 4, 'battery-replacement': 1, 'check-engine-diagnostics': 1, 'oil-change': 1, 'brake-pads': 1, 'alternator-replacement': 2, 'starter-replacement': 2.5, 'belt-hose-replacement': 1.5, 'spark-plug-replacement': 1.5, 'fuel-pump-tank-drop': 5.5, 'alternator-difficult': 3, 'spark-plug-v6v8': 2.5, 'turbo-replacement': 3, 'headlight-replacement': 0.75, 'heavy-furniture-move': 1 };
// Documented flat pays that beat the hours model (hauling: the worker
// is paid per trip — Gabriel's green-waste split, $120/trip).
const SERVICE_PAY_FLAT = { 'green-waste': 120 };
function standardServicePay(serviceId) {
  if (SERVICE_PAY_FLAT[serviceId] != null) return SERVICE_PAY_FLAT[serviceId];
  const h = Number(SERVICE_HOURS[serviceId]);
  if (!(h > 0)) return WORKER_HOURLY; // unknown service: the $50 short-job floor
  return Math.max(50, money(WORKER_HOURLY * h));
}
// --- referral codes ---
// Derived deterministically from the worker id ('T' + id suffix) and
// persisted on first use, so a code printed today resolves forever.
// Resolution accepts the derived form even before it is persisted.
function refCodeOf(w) {
  if (!w) return '';
  if (w.referralCode) return w.referralCode;
  return 'T' + String(w.id || '').split('-').pop().toUpperCase();
}
function ensureReferralCode(w) {
  if (!w || w.role !== 'worker') return '';
  if (!w.referralCode) { w.referralCode = refCodeOf(w); save(); }
  return w.referralCode;
}
function workerByRefCode(code) {
  const s = sanitizeSource(code);
  if (!s) return null;
  const up = s.toUpperCase();
  return db.users.find(u => u.role === 'worker' && refCodeOf(u).toUpperCase() === up) || null;
}
// --- 50-mile machinery ---
function haversineMiles(lat1, lng1, lat2, lng2) {
  const R = 3958.8, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}
const geoQueryCache = new Map(); // query string -> { lat, lng } | null (this process)
async function geocodeQuery(q) {
  const query = String(q || '').trim();
  if (!query) return null;
  if (geoQueryCache.has(query)) return geoQueryCache.get(query);
  let out = null;
  try {
    const url = NOMINATIM_BASE + '/search?format=json&limit=1&q=' + encodeURIComponent(query);
    const r = await fetch(url, { headers: { 'User-Agent': 'GeneralHandymanSolutions/1.0 (generalhandymans@gmail.com)' }, signal: AbortSignal.timeout(8000) });
    if (r.ok) {
      const arr = await r.json().catch(() => null);
      if (Array.isArray(arr) && arr.length && isFinite(Number(arr[0].lat)) && isFinite(Number(arr[0].lon))) out = { lat: Number(arr[0].lat), lng: Number(arr[0].lon) };
    }
  } catch (e) { /* best-effort — never blocks a flow */ }
  geoQueryCache.set(query, out);
  return out;
}
// Job coordinates: cached on the job itself (j.destLat/j.destLng — the
// same fields live tracking already uses). Full address first, city
// as the fallback; null means UNMEASURED (job stays visible, flagged).
async function jobCoords(j) {
  if (!j) return null;
  if (j.destLat != null && j.destLng != null && isFinite(Number(j.destLat)) && isFinite(Number(j.destLng))) return { lat: Number(j.destLat), lng: Number(j.destLng) };
  const q = (j.address && String(j.address).trim()) || (j.city ? String(j.city).trim() + ', CA, USA' : '');
  if (!q) return null;
  const c = await geocodeQuery(q);
  if (c) { j.destLat = c.lat; j.destLng = c.lng; save(); }
  return c;
}
// Worker base coordinates: geocoded ONCE per base city and cached on
// the worker record, keyed by the city string — a city edit re-keys it.
// v80.16 FALLBACK: when the base CITY is missing or cannot be geocoded,
// the base is the tech's own LAST KNOWN POSITION (u.lastLoc, stamped by
// the duty feed — see /api/me/location). A home-based tech's phone
// position IS his base for range purposes. Without this fallback a
// tech with no measurable profile city silently failed open and was
// offered EVERY job in the system (the Ri Chen case: an Elk Grove tech
// shown jobs ~100 miles away with no distance and no flag). Only when
// NEITHER source exists does the range stay unmeasured for him — the
// board fails open (never hides everything), now FLAGGED baseUnmeasured.
async function workerBaseCoords(w) {
  if (!w) return null;
  const city = String((w.profile || {}).city || '').trim();
  if (city) {
    const key = city.toLowerCase();
    if (w.baseGeoFor === key && w.baseLat != null && w.baseLng != null) return { lat: Number(w.baseLat), lng: Number(w.baseLng) };
    const c = await geocodeQuery(city + ', CA, USA');
    if (c) { w.baseLat = c.lat; w.baseLng = c.lng; w.baseGeoFor = key; save(); return c; }
  }
  if (w.lastLoc && isFinite(Number(w.lastLoc.lat)) && isFinite(Number(w.lastLoc.lng))) return { lat: Number(w.lastLoc.lat), lng: Number(w.lastLoc.lng) };
  return null;
}
// { miles: number|null, unmeasured: bool, baseUnmeasured: bool } —
// unmeasured ONLY when the JOB side cannot be measured (the spec's
// flag). baseUnmeasured when the WORKER side cannot be measured by any
// source (no city, no last known position): he FAILS OPEN (he still
// sees the job) but the board flags that his distance is unknown.
async function jobRangeFor(j, w) {
  const jc = await jobCoords(j);
  if (!jc) return { miles: null, unmeasured: true };
  const wc = await workerBaseCoords(w);
  if (!wc) return { miles: null, unmeasured: false, baseUnmeasured: true };
  return { miles: Math.round(haversineMiles(wc.lat, wc.lng, jc.lat, jc.lng) * 10) / 10, unmeasured: false };
}
function jobOutOfRange(range) { return !!(range && range.miles != null && range.miles > JOB_RANGE_MILES); }
// Synchronous variant for hot paths (SSE): uses ONLY already-cached
// coordinates — if either side is uncached it fails open and the REST
// board stays the enforcement point. v80.16: the worker side uses the
// same base fallback chain as jobRangeFor (cached base-city coords,
// else his last known position) so the stream and the board agree.
function jobOutOfRangeCached(j, w) {
  if (!j || !w || j.destLat == null || j.destLng == null) return false;
  let blat = null, blng = null;
  if (w.baseLat != null && w.baseLng != null && w.baseGeoFor === String((w.profile || {}).city || '').trim().toLowerCase()) { blat = Number(w.baseLat); blng = Number(w.baseLng); }
  else if (w.lastLoc && isFinite(Number(w.lastLoc.lat)) && isFinite(Number(w.lastLoc.lng))) { blat = Number(w.lastLoc.lat); blng = Number(w.lastLoc.lng); }
  if (blat == null || blng == null) return false;
  return haversineMiles(blat, blng, Number(j.destLat), Number(j.destLng)) > JOB_RANGE_MILES;
}
// Area-matched workers MINUS the out-of-range ones — the alert list.
async function alertableWorkersForJob(j) {
  const matched = matchedWorkersForJob(j);
  const out = [];
  for (const w of matched) { const r = await jobRangeFor(j, w); if (!jobOutOfRange(r)) out.push(w); }
  return out;
}
// --- sales commission ---
// Earned ONLY by the seller, ONLY while he is still the assigned
// worker at payout time: a cancelled or reassigned job pays none.
// v80.13: j.salesCommission is stamped at create-job as the $10 line
// INSIDE the seller's 68% take (soldTakeForTotal) — this function keeps
// returning exactly the commission component the payout transfers, so
// the payout, the worker money view and the Dinero report never drift.
function jobSalesCommission(j) {
  if (!j || !j.soldByWorkerId || j.soldByWorkerId !== j.assignedWorkerId) return 0;
  return Math.max(0, Number(j.salesCommission) || 0);
}
// --- referral bounties ---
function referralBountiesOf() { if (!Array.isArray(db.referralBounties)) db.referralBounties = []; return db.referralBounties; }
async function maybePayReferralBounty(e) {
  try {
    if (!e || e.transferId) { if (e && e.transferId && e.status !== 'paid') { e.status = 'paid'; save(); } return; }
    if (e.payoutInFlight && (Date.now() - e.payoutInFlight < 120000)) return;
    const w = db.users.find(x => x.id === e.workerId);
    if (!w) { e.status = 'error'; e.payoutError = 'worker record gone'; save(); return; }
    if (!stripeReady()) { e.status = 'stripe_off'; save(); return; }
    e.payoutInFlight = Date.now(); save(); // v101 (M6): flag BEFORE the awaited refresh
    if (w.stripeAccountId && !w.stripePayoutsReady) await refreshWorkerConnect(w);
    if (!w.stripeAccountId || !w.stripePayoutsReady) { delete e.payoutInFlight;
      e.status = 'awaiting_worker_setup'; save();
      if (!e.setupNagAt) { e.setupNagAt = new Date().toISOString(); notifyAdmins('payment', 'Referral bounty ' + e.id + ' (' + usd(e.amount) + ') is earned by ' + w.name + ' but waits — he has not finished setting up payouts.'); save(); }
      return;
    }
    let tr;
    try { tr = await stripeApi('/transfers', { amount: Math.round(Number(e.amount) * 100), currency: 'usd', destination: w.stripeAccountId, transfer_group: e.id, description: 'GHS referral bounty ' + e.id, 'metadata[bountyId]': e.id, 'metadata[workerId]': w.id }, { idempotencyKey: 'ghs-bounty-' + e.id + '-' + new Date().toISOString().slice(0, 10) }); } // v101 (M6)
    finally { delete e.payoutInFlight; }
    e.transferId = tr.id; e.status = 'paid'; e.paidAt = new Date().toISOString(); delete e.payoutError;
    save();
    notify(w.id, 'payment', 'Your referral bounty of ' + usd(e.amount) + ' was sent via Stripe — it pays out to your bank automatically.', '#worker');
  } catch (err) {
    const msg = String((err && err.message) || err);
    e.status = /insufficient/i.test(msg) ? 'pending_funds' : 'error';
    e.payoutError = msg.slice(0, 200);
    save();
    notifyAdmins('payment', 'Referral bounty ' + e.id + ' did not go out (' + e.status + '): ' + e.payoutError);
  }
}
let lastBountySweep = 0;
function sweepPendingBounties() {
  const now = Date.now();
  if (now - lastBountySweep < 60 * 1000) return;
  lastBountySweep = now;
  referralBountiesOf().filter(e => !e.transferId && ['pending', 'pending_funds', 'awaiting_worker_setup', 'stripe_off', 'error'].includes(e.status)).slice(0, 10).forEach(e => { maybePayReferralBounty(e); });
}
// The ONE award site. Called ONLY with evidence of a real charge (a
// paid checkout session with amount > 0, a paid inline confirm that is
// not a trial, or an invoice.payment_succeeded with amount_paid > 0) —
// a free-trial START never reaches it. One bounty per customer account,
// ever (u.referralBountyId), and never to the customer himself.
function maybeAwardMembershipBounty(u, planKey) {
  if (!u || u.role !== 'customer' || u.referralBountyId) return null;
  const w = workerByRefCode(u.source);
  if (!w) return null;
  if (w.id === u.id) return null; // anti-self-referral: same account
  if ((w.email || '').toLowerCase() && (w.email || '').toLowerCase() === (u.email || '').toLowerCase()) return null; // anti-self: same email, second account
  const e = { id: id('RFB'), workerId: w.id, customerId: u.id, customerName: u.name || '', customerEmail: u.email || '', planKey: planKey || '', amount: REFERRAL_BOUNTY, status: 'pending', transferId: '', createdAt: new Date().toISOString(), paidAt: null };
  referralBountiesOf().push(e);
  u.referralBountyId = e.id;
  notify(w.id, 'payment', 'You earned a ' + usd(REFERRAL_BOUNTY) + ' referral bounty — ' + (u.name || 'a member you referred') + ' just paid their first membership charge. It pays out through your Stripe, like your job pay.', '#worker');
  notifyAdmins('payment', 'Referral bounty: ' + usd(REFERRAL_BOUNTY) + ' to ' + w.name + ' — referred member ' + (u.name || u.email || '') + ' paid a first real charge (' + (planKey || 'membership') + ').');
  audit(null, 'referral.bounty', e.id, w.name + ' +' + usd(REFERRAL_BOUNTY) + ' from ' + (u.email || u.id));
  maybePayReferralBounty(e);
  save();
  return e;
}
// ---------- v80.23 REFERIDOS DE CLIENTE (audit A-3) ----------
// The customer mirror of the tech bounty above, on the SAME rails:
// every customer carries a personal code ('C' + id suffix — workers
// own the 'T' prefix, so the two namespaces can never collide) that
// rides the EXISTING ?src= stamp (first-touch source on the customer
// record — the same per-source rows Admin → Tráfico already counts,
// now flagged customerCode exactly like workerCode). The ONE award
// site below is called at the exact four first-real-charge moments
// that award the tech bounty, with the same evidence: real money
// landed, a free-trial start never reaches it. The credit is $10
// flat — audit A-3 leaves the amount open, so it mirrors
// REFERRAL_BOUNTY; A-3 names the credit's use (against a membership
// or the next job), and the balance lives tracked on the referrer's
// account (GET /api/me/referrals), not as cash out. One credit per
// referred account, ever (u.referralCustCreditId), and never to the
// referrer himself (same account, or same email on a second one).
const CUSTOMER_REFERRAL_CREDIT = 10;
function custRefCodeOf(u) {
  if (!u) return '';
  if (u.custReferralCode) return u.custReferralCode;
  return 'C' + String(u.id || '').split('-').pop().toUpperCase();
}
function ensureCustReferralCode(u) {
  if (!u || u.role !== 'customer') return '';
  if (!u.custReferralCode) { u.custReferralCode = custRefCodeOf(u); save(); }
  return u.custReferralCode;
}
function customerByRefCode(code) {
  const s = sanitizeSource(code);
  if (!s) return null;
  const up = s.toUpperCase();
  return db.users.find(u => u.role === 'customer' && custRefCodeOf(u).toUpperCase() === up) || null;
}
function customerReferralCreditsOf() { if (!Array.isArray(db.customerReferralCredits)) db.customerReferralCredits = []; return db.customerReferralCredits; }
// The ONE customer-credit award site (mirrors maybeAwardMembershipBounty).
function maybeAwardCustomerReferralCredit(u, planKey) {
  if (!u || u.role !== 'customer' || u.referralCustCreditId) return null;
  const ref = customerByRefCode(u.source);
  if (!ref) return null;
  if (ref.id === u.id) return null; // anti-self-referral: same account
  if ((ref.email || '').toLowerCase() && (ref.email || '').toLowerCase() === (u.email || '').toLowerCase()) return null; // anti-self: same email, second account
  const e = { id: id('RFC'), referrerId: ref.id, customerId: u.id, customerName: u.name || '', customerEmail: u.email || '', planKey: planKey || '', amount: CUSTOMER_REFERRAL_CREDIT, status: 'available', createdAt: new Date().toISOString() };
  customerReferralCreditsOf().push(e);
  u.referralCustCreditId = e.id;
  notify(ref.id, 'payment', 'You earned a ' + usd(CUSTOMER_REFERRAL_CREDIT) + ' referral credit — ' + (u.name || 'a friend you referred') + ' just paid their first membership charge. Your credit is in your account, ready for your next job or membership payment.', '#memberships');
  notifyAdmins('payment', 'Customer referral credit: ' + usd(CUSTOMER_REFERRAL_CREDIT) + ' to ' + (ref.name || ref.email || '') + ' — referred member ' + (u.name || u.email || '') + ' paid a first real charge (' + (planKey || 'membership') + ').');
  audit(null, 'referral.cust_credit', e.id, (ref.name || ref.email || ref.id) + ' +' + usd(CUSTOMER_REFERRAL_CREDIT) + ' from ' + (u.email || u.id));
  save();
  return e;
}
// Seller resolution for a request: an explicit stamp wins; otherwise
// the request's first-touch source may BE a tech's referral code.
function sellerWorkerForRequest(r) {
  if (!r) return null;
  if (r.soldByWorkerId) { const w = db.users.find(x => x.id === r.soldByWorkerId && x.role === 'worker'); if (w) return w; }
  return workerByRefCode(r.source);
}
// The FINAL customer total of a request — what the customer actually
// pays for the job, post member discount (v80.13: the base of the
// seller's 68% take). The payment record's total wins once money has
// moved (it carries balance adjustments); then the menu order's due;
// then the quote (estimates); then a paid-in-full amount.
function requestFinalTotal(r) {
  if (!r) return 0;
  if (r.payment && Number(r.payment.totalCents) > 0) return Number(r.payment.totalCents) / 100;
  if (r.menuOrder && r.menuOrder.totals && Number(r.menuOrder.totals.due) > 0) return Number(r.menuOrder.totals.due);
  if (Number(r.quote) > 0) return Number(r.quote);
  if (r.payment && Number(r.payment.amountCents) > 0) return Number(r.payment.amountCents) / 100;
  return 0;
}

// ---------- v45: ONE-SHOT 48-hour estimate reminder sweep ----------
// Gabriel approved this exact automation by name (2026-10-23); his STOP
// TOTAL stands for everything else. It runs INSIDE the app server on
// ordinary request activity (same pattern as the payout sweep above) —
// no external cron, no background agent. An estimate earns exactly ONE
// reminder: sent >= 48h ago (estimateEmailSentAt, or the builder save
// stamp), still 'Quoted' (no approval / no payment), not expired, with
// a customer email on file. The send stamps e.remindedAt + an audit
// entry; a failed send leaves remindedAt clear so a later sweep retries.
let lastEstRemindSweep = 0;
function sweepEstimateReminders() {
  const throttle = Number(process.env.EST_REMIND_THROTTLE_MS) || 5 * 60 * 1000;
  const now = Date.now();
  if (now - lastEstRemindSweep < throttle) return;
  lastEstRemindSweep = now;
  (async () => {
    const due = (db.requests || []).filter(r => {
      const e = r.estimate;
      if (!e || r.status !== 'Quoted' || e.remindedAt) return false;
      const sentAt = r.estimateEmailSentAt || e.sentAt;
      if (!sentAt || now - new Date(sentAt).getTime() < 48 * 3600 * 1000) return false;
      if (estimateIsExpired(e)) return false;
      if (!(r.customerEmail || '').includes('@')) return false;
      return true;
    }).slice(0, 10);
    for (const r of due) {
      try {
        const res = await sendAutomation('estimate_reminder', requestAutomationPayload(r));
        if (res && res.sent) {
          r.estimate.remindedAt = new Date().toISOString();
          audit(null, 'estimate.reminder', r.id, 'one-shot 48h reminder emailed to ' + (r.customerEmail || ''));
        }
      } catch (err) { console.error('estimate reminder failed', r.id, err.message); }
    }
    if (due.length) save();
  })().catch(e => console.error('estimate reminder sweep failed', e.message));
}
// ---------- v80.15 SEGUIMIENTO: one-shot follow-up sweeps ----------
// Gabriel's queue (approved 2026-11-01): the same approved in-server
// pattern as the v45 estimate reminder and the v80.14 daily snapshot —
// NO cron, NO external calls, NO background agent (STOP TOTAL stands).
// These sweeps ride ordinary request activity beside the estimate
// sweep, are throttled, and every send is ONE-SHOT per object: the
// object is stamped + the send is audited, so it can never repeat.
// (1) Proposal carts built by Gabriel/the Team still open with no
// deposit ~48h after creation (worker sales carts are the tech's own
// follow-up — excluded by creator role). (2) Sent invoices still
// unpaid ~48h after sending — the stamp is SHARED with the Team's
// manual remind button, so an invoice gets one reminder, period.
// (3) REMOVED in v121: the trial-ending reminder that used to ride
// this sweep (~3 days before the free month ended). Gabriel's
// standing rule (2026-11-22): NO trial-ending / renewal reminder
// emails of any kind — the charge lands per the terms accepted at
// signup, with no reminders. The sweep keeps (1) and (2) only.
let lastFollowupSweep = 0;
const FOLLOWUP_REMIND_AFTER_MS = 48 * 3600 * 1000;
function sweepFollowups() {
  const throttle = Number(process.env.FOLLOWUP_THROTTLE_MS) || 5 * 60 * 1000;
  const now = Date.now();
  if (now - lastFollowupSweep < throttle) return;
  lastFollowupSweep = now;
  (async () => {
    let dirty = false;
    const dueCarts = cartsOf().filter(c => {
      if (!c || c.status !== 'open' || c.remindedAt || c.requestId) return false;
      if (c.payment && Number(c.payment.depositCents) > 0) return false;
      const creator = db.users.find(x => x.id === c.createdBy);
      if (!creator || creator.role !== 'admin') return false;
      const email = c.customerEmail || (c.customer && c.customer.email) || '';
      if (!email.includes('@')) return false;
      if (!c.createdAt || now - new Date(c.createdAt).getTime() < FOLLOWUP_REMIND_AFTER_MS) return false;
      return true;
    }).slice(0, 10);
    for (const c of dueCarts) {
      try {
        const res = await sendAutomation('cart_reminder', { cart: publicCart(c) });
        if (res && res.sent) { c.remindedAt = new Date().toISOString(); audit(null, 'cart.reminder', c.id, 'one-shot 48h reminder emailed to ' + (c.customerEmail || '')); dirty = true; }
      } catch (err) { console.error('cart reminder failed', c.id, err.message); }
    }
    const dueInvs = (db.invoices || []).filter(inv => {
      if (!inv || (inv.status !== 'sent' && inv.status !== 'overdue') || inv.remindedAt) return false;
      if (!((Number(inv.total) || 0) - (Number(inv.paidAmount) || 0) > 0)) return false;
      if (!(inv.customerEmail || '').includes('@')) return false;
      if (!inv.sentAt || now - new Date(inv.sentAt).getTime() < FOLLOWUP_REMIND_AFTER_MS) return false;
      return true;
    }).slice(0, 10);
    for (const inv of dueInvs) {
      try {
        const res = await sendAutomation('invoice_reminder', { invoice: publicInvoice(inv) });
        if (res && res.sent) { inv.remindedAt = new Date().toISOString(); inv.reminderCount = (inv.reminderCount || 0) + 1; audit(null, 'invoice.reminder', inv.id, 'automatic one-shot 48h reminder emailed to ' + inv.customerEmail); dirty = true; }
      } catch (err) { console.error('invoice reminder failed', inv.id, err.message); }
    }
    if (dirty) save();
  })().catch(e => console.error('followup sweep failed', e.message));
}
// ---------- v80.14: internal daily snapshot + system health ----------
// Gabriel's STOP TOTAL stands: no cron, no external calls. The snapshot
// rides the SAME approved in-server pattern as the estimate reminder
// sweep — it runs inside ordinary request handling (the GET /api/jobs
// sweep hub), throttled, and takes at most ONE snapshot per UTC calendar
// day. Snapshots live in db._snapshots, a bounded ring (newest
// SNAPSHOT_KEEP), each a deep copy of the db WITHOUT the _snapshots key
// itself — the store can never nest or grow unbounded — and save()
// persists them on both storage backends (local file and Supabase).
const SNAPSHOT_KEEP = 7;
function snapshotStore() { if (!Array.isArray(db._snapshots)) db._snapshots = []; return db._snapshots; }
let lastSnapshotSweep = 0;
function sweepDailySnapshot() {
  const now = Date.now();
  if (now - lastSnapshotSweep < 5 * 60 * 1000) return;
  lastSnapshotSweep = now;
  const store = snapshotStore();
  const today = new Date().toISOString().slice(0, 10); // UTC day, like the traffic buckets
  if (store.some(s => s && s.date === today)) return;
  const copy = JSON.parse(JSON.stringify(db));
  delete copy._snapshots;
  store.push({ date: today, at: new Date().toISOString(), data: copy });
  store.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  while (store.length > SNAPSHOT_KEEP) store.shift();
  pruneExpiredSessions(); // the once-a-day moment also sweeps dead session records
  audit(null, 'system.snapshot', today, 'daily snapshot saved (' + store.length + ' kept)');
  save();
}
function buildSystemHealth() {
  const snaps = snapshotStore();
  return {
    startedAt: SERVER_STARTED_AT,
    uptimeSec: Math.max(0, Math.floor((Date.now() - SERVER_STARTED_MS) / 1000)),
    counts: { users: (db.users || []).length, requests: (db.requests || []).length, carts: (db.carts || []).length, invoices: (db.invoices || []).length, jobs: (db.jobs || []).length },
    sessions: Object.keys(sessionStore()).length,
    lastSnapshot: snaps.reduce((m, s) => (s && s.date && s.date > (m || '')) ? s.date : m, null),
    snapshots: snaps.length,
    stripeConfigured: stripeReady(),
    stripeWebhook: { processedEvents: stripeEventRegistry().length, failedEvents: stripeFailedEvents().length, lastFailureAt: stripeFailedEvents().length ? stripeFailedEvents()[stripeFailedEvents().length - 1].at : null },
    googleReviewUrl: googleReviewUrl()
  };
}
function stripeReady() { return !!STRIPE_SECRET_KEY; }
async function stripeApi(path, params, opts) {
  const body = new URLSearchParams();
  Object.keys(params || {}).forEach(k => { if (params[k] !== undefined && params[k] !== null) body.append(k, String(params[k])); });
  const headers = { Authorization: 'Bearer ' + STRIPE_SECRET_KEY, 'Content-Type': 'application/x-www-form-urlencoded' };
  if (opts && opts.idempotencyKey) headers['Idempotency-Key'] = String(opts.idempotencyKey); // v101 (M6)
  const r = await fetch(STRIPE_API + path, { method: 'POST', headers, body: body.toString(), signal: AbortSignal.timeout(20000) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('stripe: ' + ((data && data.error && data.error.message) || ('HTTP ' + r.status)));
  return data;
}
async function stripeGet(path) {
  const r = await fetch(STRIPE_API + path, { method: 'GET', headers: { Authorization: 'Bearer ' + STRIPE_SECRET_KEY }, signal: AbortSignal.timeout(20000) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('stripe: ' + ((data && data.error && data.error.message) || ('HTTP ' + r.status)));
  return data;
}
async function homeCarePriceId() {
  if (process.env.STRIPE_PRICE_HOMECARE) return process.env.STRIPE_PRICE_HOMECARE;
  db.settings = db.settings || {};
  const isGood = (p) => p && Number(p.unit_amount) === HOMECARE_MONTHLY_CENTS && p.recurring && p.recurring.interval === 'month' && p.active !== false;
  const cached = db.settings.stripeHomeCarePrice;
  if (cached) {
    // Self-healing (added 2026-10-19, refined same day): Stripe prices are
    // immutable — if the cached price doesn't match the monthly amount the business
    // charges (e.g. a $40 test price cached earlier), first check the
    // product's DEFAULT price (the dashboard is the source of truth now) and
    // only create a new price if no correct one exists. Never blocks checkout.
    try {
      const p = await stripeGet('/prices/' + cached);
      if (isGood(p)) return cached;
      const productId = typeof p.product === 'string' ? p.product : (p.product && p.product.id);
      console.log('stripe: cached HomeCare price ' + cached + ' is $' + ((Number(p.unit_amount) || 0) / 100).toFixed(2) + ' — checking product default first');
      if (productId) {
        try {
          const prod = await stripeGet('/products/' + productId);
          const defId = typeof prod.default_price === 'string' ? prod.default_price : (prod.default_price && prod.default_price.id);
          if (defId && defId !== cached) {
            const dp = await stripeGet('/prices/' + defId);
            if (isGood(dp)) {
              db.settings.stripeHomeCarePrice = defId;
              save();
              console.log('stripe: HomeCare price repointed to product default ' + defId);
              return defId;
            }
          }
        } catch (e) { console.error('stripe: product default lookup failed:', e.message); }
      }
      console.log('stripe: creating correct $' + (HOMECARE_MONTHLY_CENTS / 100).toFixed(2) + '/mo price on the same product');
      const np = await stripeApi('/prices', { product: productId || p.product, unit_amount: HOMECARE_MONTHLY_CENTS, currency: 'usd', 'recurring[interval]': 'month' });
      db.settings.stripeHomeCarePrice = np.id;
      save();
      console.log('stripe: HomeCare price corrected: ' + np.id + ' — set it as STRIPE_PRICE_HOMECARE in Render env to skip this check');
      return np.id;
    } catch (e) { console.error('stripe: HomeCare price check failed, keeping cached price:', e.message); return cached; }
  }
  console.log('stripe: creating HomeCare $' + (HOMECARE_MONTHLY_CENTS / 100) + '/mo product + price (set STRIPE_PRICE_HOMECARE to skip this)');
  // v80.21: a membership's Checkout image lives on the Product — wire
  // the plan artwork when the product is CREATED here (pre-existing
  // products keep whatever the dashboard holds; see the build report).
  const hcProdImg = publicImageUrl('stripe-homecare.png');
  const product = await stripeApi('/products', Object.assign({ name: 'HomeCare Membership — General Handyman Solutions', description: 'Monthly HomeCare membership: one free estimate in month one, $50 member estimates after, 20% off labor under $1,000, priority scheduling.' }, hcProdImg ? { 'images[0]': hcProdImg } : {}));
  const price = await stripeApi('/prices', { product: product.id, unit_amount: HOMECARE_MONTHLY_CENTS, currency: 'usd', 'recurring[interval]': 'month' });
  db.settings.stripeHomeCarePrice = price.id;
  console.log('stripe: HomeCare price created: ' + price.id + ' — save it as STRIPE_PRICE_HOMECARE in Render env');
  save();
  return price.id;
}
// Yard/Plus price resolution (v40): MEMBERSHIP_PLANS.monthlyCents is the
// price TRUTH; plan.priceId is only a hint. A configured price is used for a
// charge ONLY after Stripe confirms its amount matches the plan — otherwise
// the resolver finds the product's matching price, or creates it on the
// plan's existing product (the same self-healing pattern as homeCarePriceId
// above), and caches the winner in db.settings. Any Stripe failure falls
// back to the configured id, so a join is never blocked by the check. This
// keeps every charge at the current plan price even while plan.priceId
// still points at a superseded price (e.g. yard1's old $95 id).
async function membershipPriceIdFor(plan) {
  if (!plan) return '';
  if (plan.key === 'homecare') return homeCarePriceId();
  if (!stripeReady()) return plan.priceId || '';
  db.settings = db.settings || {};
  const cacheKey = 'stripePrice_' + plan.key;
  const isGood = (p) => p && Number(p.unit_amount) === plan.monthlyCents && p.recurring && p.recurring.interval === 'month' && p.active !== false;
  const candidates = [];
  if (db.settings[cacheKey]) candidates.push(db.settings[cacheKey]);
  if (plan.priceId && !candidates.includes(plan.priceId)) candidates.push(plan.priceId);
  for (const cand of candidates) {
    try { const p = await stripeGet('/prices/' + cand); if (isGood(p)) { if (db.settings[cacheKey] !== cand) { db.settings[cacheKey] = cand; save(); } return cand; } } catch (e) {}
  }
  try {
    const list = await stripeGet('/prices?product=' + plan.productId + '&active=true&limit=100');
    const found = ((list && list.data) || []).find(isGood);
    if (found) { db.settings[cacheKey] = found.id; save(); console.log('stripe: ' + plan.key + ' price resolved to existing ' + found.id + ' ($' + (plan.monthlyCents / 100) + '/mo)'); return found.id; }
    const np = await stripeApi('/prices', { product: plan.productId, unit_amount: plan.monthlyCents, currency: 'usd', 'recurring[interval]': 'month' });
    db.settings[cacheKey] = np.id; save();
    console.log('stripe: created ' + plan.key + ' price ' + np.id + ' ($' + (plan.monthlyCents / 100) + '/mo)');
    return np.id;
  } catch (e) { console.error('stripe: ' + plan.key + ' price resolution failed, using configured price:', e.message); return plan.priceId || ''; }
}
function appBase() { return APP_URL.replace(/\/$/, ''); }
// v80: hosted Checkout speaks the CUSTOMER's language — an explicit
// Stripe locale ('en' | 'es', never 'auto') plus localized submit /
// after-submit text. Callers pass opts.lang from the surface that knows
// it (the public cart/estimate/join pages send their current LANG; the
// SPA sends menuLang()); the fallback is English, the language the
// hosted pages historically rendered in.
// v80.21 CHECKOUT UNO: the customer's SAVED account language wins over
// the surface's current toggle — resolved from the user object itself,
// its db record (several callers pass an {id, email} stub), or the
// account that owns the payer email (an invoice payer may hold an
// account they never logged into on this device). No saved language ->
// the v80 behavior above, untouched.
function checkoutLang(opts, user) {
  let saved = userLangOf(user);
  if (!saved && user && user.id) saved = userLangOf(db.users.find(x => x.id === user.id));
  if (!saved) {
    const em = String((user && user.email) || (opts && opts.email) || '').toLowerCase();
    if (em) saved = userLangOf(db.users.find(x => (x.email || '').toLowerCase() === em));
  }
  if (saved) return saved;
  return opts && opts.lang === 'es' ? 'es' : 'en';
}
const CHECKOUT_TEXTS = {
  en: {
    paySubmit: 'This charges your card for the amount shown — no more, no less. The Team confirms your booking right after.',
    payAfter: 'Payment received — thank you! You can close this tab; your booking and receipts live in your account.',
    joinSubmit: 'Your membership starts today. Cancel anytime from your account — no commitment, no rules.',
    joinTrialSubmit: 'Your first month is FREE — your card is saved today and the first charge lands when the trial ends. Cancel anytime from your account.',
    joinAfter: 'Welcome aboard! You can close this tab and head back to the app.',
    holdSubmit: 'This places an authorization HOLD for an estimated amount — it is NOT a final charge. The hold may increase if you approve a larger written quote, and you are only charged the final amount when the work is done.',
    holdAfter: 'Your card was authorized (hold only, not charged). You can follow your payment live from your estimate page.'
  },
  es: {
    paySubmit: 'Esto cobra tu tarjeta por el monto mostrado — ni más, ni menos. El Team confirma tu reserva enseguida.',
    payAfter: 'Pago recibido — ¡gracias! Puedes cerrar esta pestaña; tu reserva y tus recibos quedan en tu cuenta.',
    joinSubmit: 'Tu membresía empieza hoy. Cancela cuando quieras desde tu cuenta — sin compromiso, sin reglas.',
    joinTrialSubmit: 'Tu primer mes es GRATIS — hoy guardas tu tarjeta y el primer cargo llega cuando termina la prueba. Cancela cuando quieras desde tu cuenta.',
    joinAfter: '¡Bienvenido/a! Puedes cerrar esta pestaña y volver a la app.',
    holdSubmit: 'Esto coloca una retención de autorización por un monto estimado — NO es un cargo final. La retención puede aumentar si apruebas un presupuesto escrito mayor, y solo se te cobra el monto final cuando el trabajo esté terminado.',
    holdAfter: 'Tu tarjeta quedó autorizada (solo retención, sin cargo). Puedes seguir tu pago en vivo desde tu página de estimado.'
  }
};
// v80.21 CHECKOUT UNO: product images on Checkout line items. Stripe
// only accepts image URLs it can fetch, so every URL wired here is
// (a) absolute on the app origin and (b) verified to exist in this
// repo's public folder (checked on disk once, then cached) — a missing
// file means NO image param, never a dead URL on a live checkout.
// Subscription kinds ride pre-created Stripe Prices, whose images live
// on the Product object (set at product creation — see homeCarePriceId);
// session params cannot carry images for an existing price.
const PUBLIC_DIR21 = path.join(__dirname, 'public');
const imgOkCache21 = {};
function publicImageUrl(rel) {
  if (!(rel in imgOkCache21)) { try { imgOkCache21[rel] = fs.existsSync(path.join(PUBLIC_DIR21, rel)); } catch (e) { imgOkCache21[rel] = false; } }
  return imgOkCache21[rel] ? appBase() + '/' + rel : '';
}
function brandCheckoutImage() { return publicImageUrl('og-image.jpg'); }
function serviceCheckoutImage(serviceId) {
  const sid = String(serviceId || '').replace(/[^\w-]/g, '');
  return sid ? publicImageUrl('menu-img/' + sid + '.webp') : '';
}
// The image for a cart-shaped charge: the FIRST cart line's menu photo
// (the service the customer sees first), else the brand image.
function checkoutImageFor(opts) {
  let svc = '';
  if (opts && opts.cartId) { const c = cartsOf().find(x => x.id === opts.cartId); const it = c && (c.items || []).find(i => i && i.serviceId); if (it) svc = serviceCheckoutImage(it.serviceId); }
  if (!svc && opts && opts.checkoutId) { const pc = cartCheckoutsOf().find(x => x.id === opts.checkoutId); const it = pc && (pc.items || []).find(i => i && i.serviceId); if (it) svc = serviceCheckoutImage(it.serviceId); }
  return svc || brandCheckoutImage();
}
function setLineImage(params, idx, url) { if (url) params['line_items[' + idx + '][price_data][product_data][images][0]'] = url; }
async function createCheckoutSession(kind, user, opts) {
  opts = opts || {};
  // Optional tip (added 2026-10-19): applies to every one-time charge on the
  // page EXCEPT the HomeCare membership. Added as a second line item.
  const tipCents = (kind === 'homecare' || kind === 'yardcare' || kind === 'homecare-plus' || kind === 'cart-join' || kind === 'estimate-hold' || kind === 'cart-checkout-hosted' || kind === 'cart-checkout-join') ? 0 : Math.max(0, Math.round(Number(opts.tipCents) || 0));
  const params = {
    success_url: appBase() + '/payment/success?session_id={CHECKOUT_SESSION_ID}',
    cancel_url: appBase() + '/payment/cancelled',
    'metadata[userId]': user.id,
    'metadata[kind]': kind
  };
  // v54: callers that bring the customer BACK to a public page (cart /
  // estimate) override the return URLs and merge their own session
  // metadata (cartId / estimateId) — defaults above stay untouched for
  // every existing SPA / invoice caller.
  if (opts.successUrl) params.success_url = opts.successUrl;
  if (opts.cancelUrl) params.cancel_url = opts.cancelUrl;
  if (opts.metadata) for (const k of Object.keys(opts.metadata)) params['metadata[' + k + ']'] = opts.metadata[k];
  if (opts.subMetadata) for (const k of Object.keys(opts.subMetadata)) params['subscription_data[metadata][' + k + ']'] = opts.subMetadata[k];
  const coLang = checkoutLang(opts, user); // v80: explicit locale on EVERY hosted session (v80.21: saved account language wins)
  params.locale = coLang;
  const CT = CHECKOUT_TEXTS[coLang];
  // Only send customer_email when we actually have one — Stripe rejects an
  // empty string (e.g. text-message invoices created without an email).
  // v80.11: also reject a NON-email string (an invoice whose
  // customerEmail holds a name/notes) — Stripe 400s the session and the
  // customer's pay page dies with a 502. No valid email = no prefill;
  // Stripe collects the payer's email on the hosted page instead.
  if (user.email && looksLikeEmail(user.email)) params.customer_email = user.email;
  if (kind === 'homecare') {
    params.mode = 'subscription';
    params['line_items[0][price]'] = await homeCarePriceId();
    params['line_items[0][quantity]'] = '1';
    params['subscription_data[metadata][userId]'] = user.id;
    params['subscription_data[metadata][kind]'] = 'homecare';
    // v60/v74: the free first month — the subscription starts as a
    // Stripe trial (card collected today, $0 charged, first $29 charge
    // when the trial ends). Since v74 the trial is UNIVERSAL (every
    // eligible HomeCare join, invitation or not); the trial write
    // itself lives at the ONE shared site below the kind chain.
  } else if (kind === 'yardcare' || kind === 'homecare-plus') {
    // Membership plans (added 2026-10-21): the price ALWAYS comes from the
    // fixed server-side plan map keyed by opts.plan (yard1/yard2/plus1/
    // plus2) — a price id sent by the client is never trusted or read.
    const plan = MEMBERSHIP_PLANS[opts.plan];
    if (!plan || plan.kind !== kind) throw new Error('unknown membership plan');
    params.mode = 'subscription';
    params['line_items[0][price]'] = await membershipPriceIdFor(plan);
    params['line_items[0][quantity]'] = '1';
    params['metadata[plan]'] = plan.key;
    params['subscription_data[metadata][userId]'] = user.id;
    params['subscription_data[metadata][kind]'] = kind;
    params['subscription_data[metadata][plan]'] = plan.key;
  } else if (kind === 'estimate' || kind === 'member-estimate') {
    // 'member-estimate' is a fixed $50 one-time payment for active members;
    // the session is a normal one-time payment, the kind is kept in metadata.
    params.mode = 'payment';
    params['line_items[0][price_data][currency]'] = 'usd';
    params['line_items[0][price_data][unit_amount]'] = String(opts.amountCents);
    params['line_items[0][price_data][product_data][name]'] = opts.label || 'In-person estimate — General Handyman Solutions';
    params['line_items[0][quantity]'] = '1';
    params['metadata[requestId]'] = opts.requestId || '';
  } else if (kind === 'estimate-hold') {
    // Authorization HOLD for the in-person estimate fee (added 2026-10-20,
    // HOLD-PAYMENT-MODEL): capture_method=manual means Stripe AUTHORIZES
    // the card but does NOT charge it. Gabriel captures the final amount by
    // hand when the work is done — nothing captures automatically. The
    // incremental-authorization request rides along as if_available: until
    // Stripe enables it on the account, webhook enrichment reports
    // 'unavailable' and the app falls back to a second balance
    // authorization. No tip on holds: tips are settled at the end as today.
    params.mode = 'payment';
    params['line_items[0][price_data][currency]'] = 'usd';
    params['line_items[0][price_data][unit_amount]'] = String(opts.amountCents);
    params['line_items[0][price_data][product_data][name]'] = opts.label || 'In-person estimate — authorization hold — General Handyman Solutions';
    params['line_items[0][quantity]'] = '1';
    params['metadata[requestId]'] = opts.requestId || '';
    params['metadata[holdKey]'] = opts.holdKey || 'visit';
    params['payment_intent_data[capture_method]'] = 'manual';
    params['payment_intent_data[metadata][kind]'] = 'estimate-hold';
    params['payment_intent_data[metadata][requestId]'] = opts.requestId || '';
    params['payment_intent_data[metadata][holdKey]'] = opts.holdKey || 'visit';
    params['payment_method_options[card][request_incremental_authorization]'] = 'if_available';
    params['custom_text[submit][message]'] = CT.holdSubmit; // v80: the estimate deposit/hold text, localized with the rest
    params['custom_text[after_submit][message]'] = CT.holdAfter;
  } else if (kind === 'cart-join') {
    // v70 (Gabriel, 2026-10-25): ONE single checkout for join + book.
    // The plan's recurring price and the job's 40% DEPOSIT ride the
    // SAME subscription-mode session: the deposit is a one-time line
    // item, charged TODAY on the first invoice — it is the FIRST real
    // charge, never a $0 step. A free-month trial (invite) defers only
    // the plan's recurring price; the deposit still charges today. The
    // session metadata carries kind 'cart-join' + cartId + plan so the
    // webhook and the page return can settle BOTH halves together.
    const plan = MEMBERSHIP_PLANS[opts.plan];
    if (!plan) throw new Error('unknown membership plan');
    params.mode = 'subscription';
    params['line_items[0][price]'] = await membershipPriceIdFor(plan);
    params['line_items[0][quantity]'] = '1';
    params['line_items[1][price_data][currency]'] = 'usd';
    params['line_items[1][price_data][unit_amount]'] = String(opts.amountCents);
    params['line_items[1][price_data][product_data][name]'] = opts.label || 'booking deposit — General Handyman Solutions';
    params['line_items[1][quantity]'] = '1';
    params['metadata[cartId]'] = opts.cartId || '';
    params['metadata[plan]'] = plan.key;
    params['metadata[payStep]'] = 'deposit';
    params['subscription_data[metadata][userId]'] = user.id;
    params['subscription_data[metadata][kind]'] = plan.kind;
    params['subscription_data[metadata][plan]'] = plan.key;
    params['subscription_data[metadata][cartId]'] = opts.cartId || '';
  } else if (kind === 'cart-order') {
    // v54: public cart page payment — ONE line item at the server-computed
    // cart total (member or guest, decided server-side at checkout time).
    // The PI carries kind+cartId metadata so the existing PI webhook
    // backup reconciles exactly like the old inline cart PIs did.
    params.mode = 'payment';
    params['line_items[0][price_data][currency]'] = 'usd';
    params['line_items[0][price_data][unit_amount]'] = String(opts.amountCents);
    params['line_items[0][price_data][product_data][name]'] = opts.label || 'Cart order — paid in full — General Handyman Solutions';
    params['line_items[0][quantity]'] = '1';
    params['metadata[cartId]'] = opts.cartId || '';
    params['metadata[payStep]'] = opts.payStep || '';
    params['payment_intent_data[metadata][kind]'] = 'cart-order';
    params['payment_intent_data[metadata][cartId]'] = opts.cartId || '';
    params['payment_intent_data[metadata][payStep]'] = opts.payStep || '';
  } else if (kind === 'cart-checkout-hosted') {
    // v80.1: the self-serve cart's HOSTED escape hatch — the SAME
    // booking deposit the embedded Payment Element would charge, on a
    // Stripe-hosted page (no Stripe.js needed in the customer's
    // browser — the door that already works for Gabriel's cart links,
    // Brijesh paid through it). Session metadata names the pending
    // checkout (db.cartCheckouts); the PI carries the same metadata so
    // the payment_intent.succeeded webhook reconciles too. The order
    // is born ONLY at verified settle (settleHostedCartSession) —
    // P0-4 discipline is untouched.
    params.mode = 'payment';
    params['line_items[0][price_data][currency]'] = 'usd';
    params['line_items[0][price_data][unit_amount]'] = String(opts.amountCents);
    params['line_items[0][price_data][product_data][name]'] = opts.label || 'Cart order — booking deposit — General Handyman Solutions';
    params['line_items[0][quantity]'] = '1';
    params['metadata[checkoutId]'] = opts.checkoutId || '';
    params['payment_intent_data[metadata][kind]'] = 'cart-checkout-hosted';
    params['payment_intent_data[metadata][checkoutId]'] = opts.checkoutId || '';
    params['payment_intent_data[metadata][userId]'] = user.id;
  } else if (kind === 'cart-checkout-join') {
    // v80.1: the self-serve JOIN case, FIRST-CLASS (Gabriel
    // 2026-10-25 23:12) — the v70 single-session design applied to
    // the in-app cart: the HomeCare plan (recurring price) and the
    // order's booking DEPOSIT (one-time line, charged TODAY) ride ONE
    // subscription-mode session, so the customer becomes a member AND
    // books the job in a single hosted pass, at member totals. The
    // v74 free month defers ONLY the plan — the caller passes
    // trialDays ONLY for a trial-eligible account and the shared
    // trial write site below applies it; the deposit charges today.
    // Session + subscription metadata name the pending checkout so
    // the settle path can activate the membership and birth the
    // DEPOSIT-state order together.
    const plan = MEMBERSHIP_PLANS[opts.plan];
    if (!plan) throw new Error('unknown membership plan');
    params.mode = 'subscription';
    params['line_items[0][price]'] = await membershipPriceIdFor(plan);
    params['line_items[0][quantity]'] = '1';
    params['line_items[1][price_data][currency]'] = 'usd';
    params['line_items[1][price_data][unit_amount]'] = String(opts.amountCents);
    params['line_items[1][price_data][product_data][name]'] = opts.label || 'booking deposit — General Handyman Solutions';
    params['line_items[1][quantity]'] = '1';
    params['metadata[checkoutId]'] = opts.checkoutId || '';
    params['metadata[plan]'] = plan.key;
    params['subscription_data[metadata][userId]'] = user.id;
    params['subscription_data[metadata][kind]'] = plan.kind;
    params['subscription_data[metadata][plan]'] = plan.key;
    params['subscription_data[metadata][checkoutId]'] = opts.checkoutId || '';
  } else if (kind === 'invoice') {
    // One-time invoice payment: the payer may not have an app account (the
    // invoice carries customerEmail directly), so user fields are optional.
    params.mode = 'payment';
    params['line_items[0][price_data][currency]'] = 'usd';
    params['line_items[0][price_data][unit_amount]'] = String(opts.amountCents);
    params['line_items[0][price_data][product_data][name]'] = opts.label || 'Invoice payment — General Handyman Solutions';
    params['line_items[0][quantity]'] = '1';
    params['metadata[invoiceId]'] = opts.invoiceId || '';
    params['metadata[customerEmail]'] = (user && user.email) || opts.email || '';
  } else {
    throw new Error('unknown checkout kind');
  }
  // v80.21: line-item images for every price_data kind (subscription
  // prices are excluded — their images live on the Stripe Product).
  if (kind === 'estimate' || kind === 'member-estimate' || kind === 'estimate-hold' || kind === 'invoice') setLineImage(params, 0, brandCheckoutImage());
  else if (kind === 'cart-order' || kind === 'cart-checkout-hosted') setLineImage(params, 0, checkoutImageFor(opts));
  else if (kind === 'cart-join' || kind === 'cart-checkout-join') setLineImage(params, 1, checkoutImageFor(opts));
  // v80: localized submit / after-submit text for every hosted session
  // that did not set its own (the estimate-hold branch sets its pair
  // above). Joins speak membership (trial-aware); payments speak charge.
  if (!params['custom_text[submit][message]']) {
    const isJoin = params.mode === 'subscription';
    params['custom_text[submit][message]'] = isJoin ? (opts.trialDays ? CT.joinTrialSubmit : CT.joinSubmit) : CT.paySubmit;
    params['custom_text[after_submit][message]'] = isJoin ? CT.joinAfter : CT.payAfter;
  }
  // v60/v70/v74: the free-month trial — exactly ONE write site for
  // hosted Checkout. Callers pass trialDays ONLY for a HomeCare join
  // whose account passed homeCareTrialEligible() (an invite claim
  // qualifies the same way it always did); Yard/Plus never trial.
  // The freeMonth flag rides the session AND subscription metadata
  // so every settle path can mark the account's free month spent the
  // moment the trialing subscription activates.
  if (opts.trialDays) {
    params['subscription_data[trial_period_days]'] = String(Math.max(1, Math.round(Number(opts.trialDays) || 0)));
    params['metadata[freeMonth]'] = '1';
    params['subscription_data[metadata][freeMonth]'] = '1';
  }
  if (tipCents > 0) {
    params['line_items[1][price_data][currency]'] = 'usd';
    params['line_items[1][price_data][unit_amount]'] = String(tipCents);
    params['line_items[1][price_data][product_data][name]'] = 'Tip — thank you!';
    params['line_items[1][quantity]'] = '1';
  }
  params['metadata[tipCents]'] = String(tipCents);
  return stripeApi('/checkout/sessions', params);
}
function readRawBody(req) { return new Promise(r => { const chunks = []; req.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))); req.on('end', () => r(Buffer.concat(chunks).toString('utf8'))); }); } // v123: was per-chunk string concat — a multi-byte UTF-8 char split across TCP chunks decoded into replacement chars and silently corrupted the HMAC input (a latent bad-signature cause; Buffer.concat decodes the whole body once)
// ---------- Inline one-submit membership subscriptions ----------
// Shared core of the inline card flow (HomeCare since 2026-10-19, extended
// to Yard Care / HomeCare Plus 2026-10-21): the member's card is collected
// in the app's own form via Stripe Elements, so step 1 creates a
// default_incomplete subscription at the SERVER-side plan price and
// returns its PaymentIntent client secret; the browser confirms the card
// with Stripe.js; step 2 verifies the payment with Stripe and activates
// the membership synchronously through the SAME helpers the webhooks use
// (activateHomeCare / activateMembershipPlan). The webhook lifecycle stays
// as the backup activator and reconciles idempotently: subscription
// metadata carries userId + kind + plan, and activation is a no-op when
// the plan is already active on the same subscription.
// v80.2: the secret a fresh (or reused) inline subscription hands back
// is DISCRIMINATED. A normal first invoice carries a PaymentIntent
// (mode 'payment'). A TRIALING subscription's first invoice is $0, so
// Stripe creates NO PaymentIntent for it (latest_invoice.payment_
// intent is null) — the card is collected through the subscription's
// pending_setup_intent instead (mode 'setup'). Returning the wrong
// kind — or throwing, as the pre-v80.2 code did — is what stranded
// the v80.1 acceptance customer half-joined.
async function inlineSubscriptionSecret(sub) {
  const pi = sub.latest_invoice && sub.latest_invoice.payment_intent;
  if (pi && typeof pi === 'object' && pi.client_secret) return { mode: 'payment', clientSecret: pi.client_secret, subscriptionId: sub.id };
  if (typeof pi === 'string' && pi) {
    try { const p = await stripeGet('/payment_intents/' + pi); if (p && p.client_secret) return { mode: 'payment', clientSecret: p.client_secret, subscriptionId: sub.id }; } catch (e) {}
  }
  let si = sub.pending_setup_intent;
  if (typeof si === 'string' && si) { try { si = await stripeGet('/setup_intents/' + si); } catch (e) { si = null; } }
  if (si && si.client_secret) return { mode: 'setup', clientSecret: si.client_secret, subscriptionId: sub.id };
  throw new Error('stripe did not return a payment or setup intent');
}
// v80.2: mirror a LIVE inline subscription into the local membership
// state — the exact body homecare-confirm applies (activation via
// activateHomeCare; the v74 free month is spent ONLY here, at
// activation, when the live subscription is the trialing one).
// Returns true when the account is an active member afterwards. The
// cart rails call it so a membership left half-applied by an earlier
// failed attempt becomes STATE the flow continues from — never a
// terminal "already have a membership" error.
async function syncInlineMembershipState(u) {
  if (!u) return false;
  if (u.homeCareStatus === 'active') return true;
  if (!stripeReady() || !u.stripeSubscriptionId) return false;
  try {
    const chk = await inlineSubscriptionPaid(u);
    if (!chk.paid) return false;
    if (chk.plan && chk.plan.key !== 'homecare') { activateMembershipPlan(u, chk.plan.key, { subscriptionId: chk.sub.id, first: true }); return membershipPlanOf(u).status === 'active'; }
    if (chk.sub && chk.sub.status === 'trialing') u.inviteFreeMonthUsed = true; // v74: spent at ACTIVATION, same as homecare-confirm
    activateHomeCare(u, true);
    return u.homeCareStatus === 'active';
  } catch (e) { return false; }
}
async function createInlineSubscription(user, plan) {
  let customerId = user.stripeCustomerId || '';
  if (customerId) { try { await stripeGet('/customers/' + customerId); } catch (e) { customerId = ''; } }
  if (!customerId) {
    const c = await stripeApi('/customers', { email: user.email, name: user.name || undefined, phone: user.phone || undefined, 'metadata[userId]': user.id });
    customerId = c.id;
    user.stripeCustomerId = customerId;
  }
  // v80.2: a LIVE subscription from an earlier attempt is REUSED,
  // never stacked — a trialing/active sub already IS the membership,
  // so hand back ITS secret (setup or payment) and let the flow
  // finish collecting the card. Only a dead incomplete one is
  // dropped, so card retries don't stack up subscriptions. (The old
  // code cleared the id unconditionally and created a second sub.)
  if (user.stripeSubscriptionId) {
    let existing = null;
    try { existing = await stripeGet('/subscriptions/' + user.stripeSubscriptionId + '?expand[]=latest_invoice.payment_intent&expand[]=pending_setup_intent'); } catch (e) { existing = null; }
    if (existing && (existing.status === 'trialing' || existing.status === 'active')) {
      if (plan.key !== 'homecare') setMembershipPlan(user, plan.key, { status: existing.status, subscriptionId: existing.id });
      save();
      return inlineSubscriptionSecret(existing);
    }
    if (existing && (existing.status === 'incomplete' || existing.status === 'incomplete_expired')) {
      try { await stripeApi('/subscriptions/' + user.stripeSubscriptionId + '/cancel', {}); } catch (e) {}
    }
    user.stripeSubscriptionId = '';
  }
  const priceId = await membershipPriceIdFor(plan);
  const subParams = {
    customer: customerId,
    'items[0][price]': priceId,
    'items[0][quantity]': '1',
    payment_behavior: 'default_incomplete',
    'payment_settings[save_default_payment_method]': 'on_subscription',
    'metadata[userId]': user.id,
    'metadata[kind]': plan.kind,
    'metadata[plan]': plan.key,
    'expand[]': 'latest_invoice.payment_intent'
  };
  // v74: the universal free month covers the inline card flow too —
  // a trial-eligible HomeCare join starts as a 30-day trial (the card
  // is still collected and saved today; the first $29 charge lands
  // when the trial ends). Plus/Yard never trial. This is the second
  // and last trial write site in the server; both are gated on the
  // same eligibility helper.
  if (plan.key === 'homecare' && homeCareTrialEligible(user)) { subParams.trial_period_days = String(INVITE_TRIAL_DAYS); subParams['metadata[freeMonth]'] = '1'; }
  const sub = await stripeApi('/subscriptions', subParams);
  user.stripeSubscriptionId = sub.id;
  if (plan.key !== 'homecare') setMembershipPlan(user, plan.key, { status: sub.status || 'incomplete', subscriptionId: sub.id });
  save();
  // v80.2 ROOT CAUSE of the v80.1 acceptance failure ("payment
  // service error" on the FIRST join tap, membership left active
  // server-side, retry blocked): with the v74 trial, the create above
  // succeeds but the $0 trial invoice has NO PaymentIntent — the old
  // tail threw 'stripe did not return a payment intent' AFTER the
  // subscription existed (and its webhook then activated the
  // membership), so the customer got a 502 with no card ever asked.
  // The discriminated secret (payment vs setup) is the fix.
  return inlineSubscriptionSecret(sub);
}
// The ONE paid rule for a subscription (v54 factorizes what
// inlineSubscriptionPaid always did): the subscription is active/trialing,
// or its latest invoice's PaymentIntent succeeded, or the invoice itself
// is paid. Stripe is the only source of truth — a page flag never counts.
async function subscriptionIsPaid(sub) {
  if (!sub) return false;
  if (sub.status === 'active' || sub.status === 'trialing') return true;
  const invId = typeof sub.latest_invoice === 'string' ? sub.latest_invoice : (sub.latest_invoice && sub.latest_invoice.id);
  if (invId) {
    const inv = await stripeGet('/invoices/' + invId);
    const piId = typeof inv.payment_intent === 'string' ? inv.payment_intent : (inv.payment_intent && inv.payment_intent.id);
    if (piId) { const pi = await stripeGet('/payment_intents/' + piId); return pi.status === 'succeeded'; }
    return inv.status === 'paid';
  }
  return false;
}
async function inlineSubscriptionPaid(user) {
  const sub = await stripeGet('/subscriptions/' + user.stripeSubscriptionId);
  const paid = await subscriptionIsPaid(sub);
  return { paid, sub, plan: planFromSubscription(sub, membershipPlanOf(user)) };
}
// v54: verify a Stripe-hosted Checkout session that a public page sent
// the customer to. Returns { paid, sub } for subscription sessions —
// paid ONLY when Stripe says the subscription is actually paid (the
// session's payment_status is 'paid' AND the subscription passes the
// shared paid rule). A tampered or abandoned return verifies nothing.
async function checkoutSessionSubscriptionPaid(sess) {
  if (!sess || !sess.subscription) return { paid: false, sub: null };
  const sub = await stripeGet('/subscriptions/' + sess.subscription);
  const paid = sess.payment_status === 'paid' && await subscriptionIsPaid(sub);
  return { paid, sub };
}
// v123: every configured signing secret, by NAME (values never logged).
function stripeWebhookSecrets123() {
  const list = [];
  if (STRIPE_WEBHOOK_SECRET) list.push({ name: 'STRIPE_WEBHOOK_SECRET', value: STRIPE_WEBHOOK_SECRET });
  if (STRIPE_WEBHOOK_SECRET_2) list.push({ name: 'STRIPE_WEBHOOK_SECRET_2', value: STRIPE_WEBHOOK_SECRET_2 });
  return list;
}
function verifyStripeSig(payload, header) {
  const secrets = stripeWebhookSecrets123();
  if (!secrets.length) return false;
  const m = /t=(\d+).*v1=([a-f0-9]+)/.exec(header || '');
  if (!m) return false;
  if (Math.abs(Date.now() / 1000 - Number(m[1])) > 300) return false; // stale signature
  for (const s of secrets) {
    const expected = crypto.createHmac('sha256', s.value).update(m[1] + '.' + payload, 'utf8').digest('hex');
    let ok = false;
    try { ok = crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(m[2], 'hex')); } catch (e) { ok = false; }
    if (ok) {
      if (secrets.length > 1 && s.name !== 'STRIPE_WEBHOOK_SECRET') console.log('stripe webhook: signature verified with the SECONDARY secret (' + s.name + ') — the primary does not match this endpoint; plan the swap.');
      return true;
    }
  }
  return false;
}
// v94: throttle stamp for the webhook bad-signature admin alarm (the
// rejection itself is console-logged on EVERY hit; the notification +
// audit entry fire at most once an hour so scanners can't flood them).
let lastWebhookSigAlertAt94 = 0;
// Single place that turns a user into an active HomeCare member (added
// 2026-10-19 for the inline "New HomeCare member" signup). Used by the
// homecare-confirm endpoint (synchronous, right after the card is charged)
// and by the invoice.payment_succeeded webhook (backup). Idempotent.
function activateHomeCare(u, isFirst) {
  applySourceAtActivation(u);
  const first = isFirst || !u.homeCareSince;
  // One free estimate per ACCOUNT (shared across all plans, 2026-10-21): if
  // this account ever held a membership before, (re)joining HomeCare does
  // NOT resurrect a consumed free estimate. The Team can still re-grant it
  // by hand from the admin customer panel.
  const hadMembership = !!(u.homeCareSince || (u.membershipPlan && u.membershipPlan.since));
  u.homeCareStatus = 'active';
  if (!u.homeCareSince) u.homeCareSince = new Date().toISOString();
  u.homeCareCancelAt = null;
  setMembershipPlan(u, 'homecare', { status: 'active', subscriptionId: u.stripeSubscriptionId || '', since: u.homeCareSince, cancelAt: null });
  if (first) {
    if (!hadMembership) u.freeEstimateUsed = false; // fresh membership gets its free first estimate
    notify(u.id, 'membership', 'Welcome to HomeCare! Your membership is active. Your first in-person estimate is FREE — request it from your dashboard.', '#memberships');
    notifyAdmins('membership', u.name + ' (' + u.email + ') joined HomeCare ($29/mo).');
    fireAutomation('homecare_welcome', { user: { name: u.name, email: u.email, lang: userLangOf(u) }, appUrl: APP_URL });
  } else {
    notify(u.id, 'membership', 'Your HomeCare payment went through — your membership is active again with all member benefits.', '#memberships');
    notifyAdmins('membership', u.name + ' (' + u.email + ') HomeCare payment succeeded — membership active.');
  }
  save();
}
// v54: HomeCare activation from a Stripe-hosted Checkout session — the
// shared body of the webhook's checkout.session.completed 'homecare'
// branch AND the public pages' ?joined=1 return path, so both activate
// identically. Idempotent: when the account is ALREADY active on this
// very subscription (the other path landed first), the state writes are
// no-ops and the welcome notifications do NOT fire a second time.
function activateHomeCareFromCheckout(u, session) {
  const subId = session.subscription || '';
  const alreadyActiveHere = u.homeCareStatus === 'active' && !!subId && u.stripeSubscriptionId === subId;
  const hadMembership = !!(u.homeCareSince || (u.membershipPlan && u.membershipPlan.since));
  u.homeCareStatus = 'active';
  u.homeCareSince = new Date().toISOString();
  u.homeCareCancelAt = null;
  if (!hadMembership) u.freeEstimateUsed = false; // one free estimate per account — switches/rejoins never re-grant it
  u.stripeCustomerId = session.customer || u.stripeCustomerId || '';
  u.stripeSubscriptionId = subId || u.stripeSubscriptionId || '';
  setMembershipPlan(u, 'homecare', { status: 'active', subscriptionId: u.stripeSubscriptionId || '', since: u.homeCareSince, cancelAt: null });
  if (session && session.metadata && session.metadata.freeMonth === '1') u.inviteFreeMonthUsed = true; // v74: a trialing HomeCare activation spends the account's ONE free month (the same flag invite claims set)
  applySourceAtActivation(u);
  if (!alreadyActiveHere) {
    notify(u.id, 'membership', 'Welcome to HomeCare! Your membership is active. Your first in-person estimate is FREE — request it from your dashboard.', '#memberships');
    notifyAdmins('membership', u.name + ' (' + u.email + ') joined HomeCare ($29/mo).');
    fireAutomation('homecare_welcome', { user: { name: u.name, email: u.email, lang: userLangOf(u) }, appUrl: APP_URL });
  }
  return !alreadyActiveHere;
}
// v57: which plan a public-page membership Checkout session belongs to.
// Sessions created for a plan carry metadata.plan (server-set at creation
// by createCheckoutSession for the yardcare / homecare-plus kinds); the
// HomeCare kind carries kind='homecare' and no plan key. Anything else
// (a plan kind WITHOUT a plan key) resolves to null — never guessed.
function planForCheckoutSession(sess) {
  const md = (sess && sess.metadata) || {};
  if (md.plan && MEMBERSHIP_PLANS[md.plan]) return MEMBERSHIP_PLANS[md.plan];
  if (md.kind === 'homecare') return MEMBERSHIP_PLANS.homecare;
  return null;
}
// v57: plan-aware activation from a Stripe-hosted Checkout session — the
// shared body of the public pages' ?joined=1 return paths (the webhook
// finishes the same page work). HomeCare keeps its dedicated activator
// (welcome copy + homecare_welcome automation). Yard / Plus record
// through the SAME activateMembershipPlan the Memberships page and the
// subscription webhooks use: Plus also flips homeCareStatus, so every
// existing discount check (cartMemberUserFor and friends) recognizes it;
// a Yard plan records ONLY the yard plan — no HomeCare benefits, no
// order discount (Gabriel's rule).
function activateMembershipFromCheckout(u, session) {
  const plan = planForCheckoutSession(session);
  if (!plan) return null;
  if (plan.key === 'homecare') { activateHomeCareFromCheckout(u, session); }
  else {
    if (session.customer) u.stripeCustomerId = session.customer;
    activateMembershipPlan(u, plan.key, { subscriptionId: session.subscription || '', first: true });
  }
  // v80.11: a PAID session with real money on it is a first-charge
  // event (Plus/Yard charge at join; a no-trial HomeCare join too) —
  // the referral bounty may be due. A trialing session totals $0 and
  // never reaches the award.
  // v80.12: the same moment stamps the customer's first REAL charge —
  // the funnel/CAC count of NEW PAYING members reads that stamp.
  if (session && session.payment_status === 'paid' && Number(session.amount_total) > 0) { stampFirstRealCharge(u); maybeAwardMembershipBounty(u, plan.key); maybeAwardCustomerReferralCredit(u, plan.key); }
  return plan;
}
// ---------- Pay-in-full order payments (v44, DISENO-PAGO-COMPLETO) ----------
// Gabriel's call (2026-10-23): the $75 menu-order authorization hold is
// GONE. Menu orders (and admin carts) are charged the FULL total at order
// time — a normal captured card charge, recorded on r.payment. "Paid"
// (r.payment.status === 'paid') is the money gate everywhere the old
// captured-hold check used to be; legacy captured holds keep counting so
// old jobs still resolve. The estimate-visit authorization flow below is
// a different thing (the $75/$50 in-person estimate fee) and is untouched.
function requestIsPaid(r) {
  if (!r) return false;
  if (r.payment && r.payment.status === 'paid') return true;
  return (r.holds || []).some(h => h && h.status === 'captured');
}
// ---------- v80.5: THE BALANCE SEAL (AUDITORIA-SALDOS GAP-1 + GAP-2) ----------
// Gabriel's law: after the deposit, the FULL remaining balance is
// charged exactly once, through exactly one door, and never on a dead
// order. The seal is ONE fact written on TWO records in the SAME
// settlement: the request flips to payment.status 'paid' AND the linked
// admin cart gets payment.balanceAt (+ balanceVia) stamped — whichever
// rail (app /api/orders/pay, or Gabriel's cart link) lands the money.
// Every rail CHECKS both halves before creating any Stripe charge, and
// the refund flow disarms the cart in the same operation it cancels
// the order. A payment that still lands against a sealed or dead
// balance (a session/PI created before the seal) is NEVER a silent
// no-op and NEVER resurrects the order: it raises an admin alert
// (notification + audit entry 'balance.duplicate') — a refund is owed.
const ORDER_DEAD_MSG = {
  en: 'This order was cancelled — nothing is owed. If that is a mistake, text or call (707) 862-3773.',
  es: 'Esta orden fue cancelada — no se debe nada. Si es un error, manda un texto o llama al (707) 862-3773.'
};
const ORDER_DEAD_MSG_BI = 'This order was cancelled — nothing is owed · Esta orden fue cancelada — no se debe nada';
function orderBalanceDead(r) {
  if (!r) return false;
  if (r.status === 'Cancelled') return true;
  const ps = r.payment && r.payment.status;
  return ps === 'refunded' || ps === 'partially_refunded';
}
function linkedCartForRequest(r) {
  if (!r) return null;
  const byReq = cartsOf().find(x => x.requestId && x.requestId === r.id);
  if (byReq) return byReq;
  if (r.menuOrder && r.menuOrder.cartId) return cartsOf().find(x => x.id === r.menuOrder.cartId) || null;
  return null;
}
function alertDuplicateBalance(where, r, c, pi, cents) {
  const amt = Math.round(Number(cents) || 0);
  const msg = 'DUPLICATE BALANCE PAYMENT — ' + usd(amt / 100) + ' landed via ' + where + ' on ' + (r ? 'order ' + r.id : 'an order') + (c ? ' / cart ' + c.id : '') + ' (PI ' + (pi || 'n/a') + '), but that balance was already settled or the order is cancelled/refunded — REFUND NEEDED; the books were NOT changed.';
  console.error('v80.5 ' + msg);
  notifyAdmins('payment', '⚠️ ' + msg);
  audit(null, 'balance.duplicate', (r && r.id) || (c && c.id) || '', msg);
}
// v94: the Brijesh hole — Stripe proved a payment landed on a BOOKED
// cart, but its amount does NOT equal the outstanding balance on record
// to the cent, so settleCartPayment lawfully refuses to book it. Before
// v94 that refusal was a silent `return false` (no log, no alert): the
// money sat in Stripe while the order kept showing "deposit" and
// nobody knew. The books are still NOT changed here — a human must
// reconcile — but the failure is now LOUD: console, admin notification
// and an audit entry ('cart.payment_unmatched'). The deposit PI is
// excluded by the caller (its late webhook on an equal-legs total is
// not a balance event — v80.5 F).
function alertUnrecordedCartPayment(c, payInfo, cents) {
  const r = c.requestId ? db.requests.find(x => x.id === c.requestId) : null;
  const msg = 'UNRECORDED STRIPE PAYMENT — ' + usd((Number(cents) || 0) / 100) + ' landed on cart ' + c.id + (r ? ' / order ' + r.id : '') + ' (PI ' + ((payInfo && payInfo.pi) || 'n/a') + '), but the outstanding balance on record is ' + usd((Number(c.payment.balanceCents) || 0) / 100) + ' — the books were NOT changed. Check Stripe, then reconcile by hand.';
  console.error('v94 ' + msg);
  notifyAdmins('payment', '⚠️ ' + msg);
  audit(null, 'cart.payment_unmatched', c.id, msg);
}
// Stamp the cart half of the seal. via: 'link' | 'app' | 'adjust'.
// Returns true only when it actually changed the cart.
function sealCartBalance(c, via, pi) {
  if (!c || !c.payment || c.payment.balanceAt) return false;
  c.payment.balanceAt = new Date().toISOString();
  c.payment.balanceVia = via || '';
  if (pi && !c.payment.balancePi) c.payment.balancePi = pi;
  return true;
}
// Refund/cancel: close the cart's balance door forever. balanceAt is
// stamped (every existing door check keys off it) and balanceVoid
// records WHY, so the page renders the cancelled state — never a
// "paid in full" the customer did not earn.
function disarmCartBalance(c, reason) {
  if (!c || !c.payment || !(Number(c.payment.balanceCents) > 0) || c.payment.balanceAt) return false;
  c.payment.balanceAt = new Date().toISOString();
  c.payment.balanceVia = 'void';
  c.payment.balanceVoid = reason || 'cancelled';
  return true;
}
// ---------- v80.15: Google review ask at Paid in full (one-shot) ----------
// Fires from the ONLY two places a request first becomes paid in full
// (recordRequestPayment + settleRequestBalance below) — never a second
// source of truth for paid status. The ask stamps r.reviewAskedAt +
// audits, so it fires exactly once per order, ever.
// v99 (Gabriel, 2026-11-08 — "Arregla todo"): the ask is ACTIVE by
// default. The official GHS Google review link is the built-in
// fallback; a link pasted in Admin → System (db.settings.googleReviewUrl)
// still overrides it, and clearing the field returns to the default —
// the ask is never silently off again. Trigger audit against Gabriel's
// FINAL rule (2026-11-08): members and normal customers are asked
// EQUALLY (no membership gate anywhere in this path), and B2B
// invoice/dispatch companies are NEVER asked. This app has no company
// flag on users or requests: an invoice company exists only as
// db.invoices records, and the only bridges from an invoice to a
// request are inv.requestId and inv.jobId → job.requestId (the same
// linkage jobPaidForReview uses). An order carrying either bridge is
// invoice-billed company work and is excluded below; invoice payments
// themselves never reach this function at all.
const DEFAULT_GOOGLE_REVIEW_URL = 'https://g.page/r/Ce0oW03tmveIEBM/review';
function googleReviewUrl() { const v = db.settings && db.settings.googleReviewUrl; const s = typeof v === 'string' ? v.trim() : ''; return s || DEFAULT_GOOGLE_REVIEW_URL; }
function isInvoiceBilledRequest(r) {
  if (!r) return false;
  return (db.invoices || []).some(inv => {
    if (!inv || inv.status === 'cancelled') return false;
    if (inv.requestId && inv.requestId === r.id) return true;
    if (inv.jobId) { const j = (db.jobs || []).find(x => x.id === inv.jobId); if (j && j.requestId && j.requestId === r.id) return true; }
    return false;
  });
}
function maybeAskGoogleReview(r) {
  if (!r || r.reviewAskedAt) return false;
  if (isInvoiceBilledRequest(r)) return false; // v99: B2B invoice/dispatch companies — never asked
  const url = googleReviewUrl();
  if (!url) return false;
  const payload = requestAutomationPayload(r);
  const email = (payload.request.customerEmail || '').trim();
  if (!r.customerId && !email.includes('@')) return false;
  r.reviewAskedAt = new Date().toISOString();
  if (r.customerId) notify(r.customerId, 'review', 'Thank you for choosing General Handyman Solutions! If we earned it, a quick Google review means the world to our small team: ' + url, '#req=' + r.id);
  if (email.includes('@')) fireAutomation('review_request', Object.assign(payload, { reviewUrl: url }));
  audit(null, 'review.ask', r.id, 'one-shot Google review ask sent (order paid in full)');
  return true;
}
// Single recorder for a landed full payment on a request. Idempotent — a
// payment already recorded (confirm endpoint + webhook can both fire) is
// never double-counted. Notifies the customer + the Team and fires the
// same payment_received automation the estimate payments use, then gives
// any already-finished job on this request its payout chance.
function recordRequestPayment(r, info) {
  info = info || {};
  if (r.payment && r.payment.status === 'paid') {
    // v80.5: the confirm/webhook TWIN of the same payment (same PI) is
    // a legitimate no-op; a DIFFERENT PI carrying money onto a settled
    // order is a duplicate charge — alert, never silence.
    if (info.pi && info.pi !== r.payment.pi && info.pi !== (r.payment.balancePi || '') && Number(info.amountCents) > 0) alertDuplicateBalance('record', r, linkedCartForRequest(r), info.pi, info.amountCents);
    return false;
  }
  // v80.5 GAP-1: a dead order (cancelled / refunded) is NEVER
  // resurrected into "paid in full" — money landing against it is a
  // duplicate that needs a refund, not a state change.
  if (orderBalanceDead(r)) { alertDuplicateBalance('record', r, linkedCartForRequest(r), info.pi, info.amountCents); return false; }
  r.payment = { status: 'paid', kind: info.kind || 'menu-order', pi: info.pi || '', amountCents: Math.round(Number(info.amountCents) || 0), at: new Date().toISOString() };
  r.messages = r.messages || [];
  r.messages.push({ from: 'team', name: 'General Handyman Solutions Team', text: 'Payment received: ' + usd(r.payment.amountCents / 100) + ' — your order ' + r.id + ' is paid in full. Thank you! The Team confirms your time right here.', at: new Date().toISOString() });
  if (r.customerId) notify(r.customerId, 'payment', 'Payment received (' + usd(r.payment.amountCents / 100) + ') on order ' + r.id + ' — paid in full.', '#req=' + r.id);
  notifyAdmins('payment', 'PAID IN FULL: ' + usd(r.payment.amountCents / 100) + ' on order ' + r.id + ' (' + (r.customerName || r.customerEmail || 'customer') + ').');
  fireAutomation('payment_received', Object.assign(requestAutomationPayload(r), { paidAmount: r.payment.amountCents / 100 }));
  maybeAskGoogleReview(r);
  jobTimelinePaidForRequest(r); // v81: the 'paid' event lands on the job timeline
  db.jobs.filter(x => x.requestId === r.id && x.status === 'Done — photos sent').forEach(jj => { maybePayWorkerForJob(jj); accrueCaptainOverride(jj); });
  return true;
}
// ---------- v78: guest cart checkouts (pending until the money lands) ----------
// P0-4 (audit, Gabriel): the cart checkout NEVER creates the order
// before the charge — a PaymentIntent is created against a server-side
// pending-checkout snapshot (items + totals priced from SERVER_MENU,
// never from the client), and the order is born ONLY when Stripe
// verifies the payment: here, in settleCartCheckout, called by the
// in-app confirm endpoint AND by the payment_intent.succeeded webhook
// (kind 'cart-checkout') — whichever lands first; the second is a
// no-op because pc.requestId is already stamped. A declined or
// abandoned payment leaves the snapshot orphaned and creates NOTHING.
function cartCheckoutsOf() { if (!Array.isArray(db.cartCheckouts)) db.cartCheckouts = []; return db.cartCheckouts; }
function settleCartCheckout(pc, pi) {
  if (pc.superseded) return null; // v78 refine: a replaced checkout NEVER settles
  if (pc.requestId) { const ex = db.requests.find(x => x.id === pc.requestId); if (ex) return ex; }
  // v101 (M3): verify the money against the snapshot BEFORE booking —
  // the PI must carry exactly the leg this checkout expects (the
  // deposit when a balance remains, the full total otherwise). The
  // session rail (settleHostedCartSession) already proved its amount
  // and hands over exactly this leg, so it passes by construction.
  { const _s0 = dueSplitForItems(pc.items, Math.round(Number(pc.totals.due) * 100)); // v115: a checkout carrying a payFull service expects its FULL total
    const _got = Math.round(Number(pi && (pi.amount_received != null ? pi.amount_received : pi.amount)) || 0);
    const _exp = _s0.balanceCents > 0 ? _s0.depositCents : Math.round(Number(pc.totals.due) * 100);
    if (_got > 0 && _got !== _exp) { console.error('cart checkout settle: PI amount ' + _got + ' != expected ' + _exp + ' for ' + pc.id + ' — order NOT created'); notifyAdmins('payment', 'Cart checkout ' + pc.id + ': payment of ' + usd(_got / 100) + ' does not match the expected ' + usd(_exp / 100) + ' — no order was created. Review and refund/re-link.'); return null; } }
  const itemsTxt = pc.items.map(it => it.name + ' ×' + it.qty).join(', ');
  const r = { id: linkId('GHS'), customerId: pc.userId, customerName: pc.customerName, customerEmail: pc.customerEmail, customerPhone: pc.customerPhone, service: (pc.items[0] ? pc.items[0].name : 'Cart order') + (pc.items.length > 1 ? ' +' + (pc.items.length - 1) + ' more' : ''), description: 'Ordered from the in-app cart — ' + pc.items.map(it => it.name + ' ×' + it.qty + ' @ ' + usd(it.unitPrice)).join('; ') + (pc.notes ? ' Notes: ' + pc.notes : ''), city: pc.city, address: pc.address, when: pc.when, estimateType: 'menu', membership: pc.isMember ? 'member' : 'none', estimateDue: 75, status: 'New', quote: null, quoteNote: '', estimate: null, source: pc.source || null, menuOrder: { cart: true, checkoutId: pc.id, serviceId: pc.items[0] ? pc.items[0].serviceId : '', items: pc.items, totals: pc.totals, joinedMembership: !!pc.joinedMembership }, photos: [], messages: [{ from: 'customer', name: pc.customerName || 'Customer', text: 'Ordered from the in-app cart: ' + itemsTxt + '.', at: new Date().toISOString() }], createdAt: new Date().toISOString() };
  // v80.11: a self-serve order born under a tech's referral stamp is
  // HIS sale — the stamp rides onto the request so create-job lands
  // the job on the seller with his commission.
  { const seller811 = workerByRefCode(pc.source); if (seller811) r.soldByWorkerId = seller811.id; }
  db.requests.push(r);
  pc.requestId = r.id;
  pc.settledAt = new Date().toISOString();
  consumeRecoverableCart(pc.customerEmail); // v80 A-7: the recovered cart became an order — it is no longer "left behind"
  const ccSplit = dueSplitForItems(pc.items, Math.round(Number(pc.totals.due) * 100)); // v115: balance 0 -> the paid-in-full record below
  if (ccSplit.balanceCents > 0) recordRequestDeposit(r, { pi: pi.id, depositCents: ccSplit.depositCents, totalCents: ccSplit.depositCents + ccSplit.balanceCents, kind: 'cart-checkout' });
  else recordRequestPayment(r, { pi: pi.id, amountCents: Math.round(Number(pi.amount_received || pi.amount) || 0), kind: 'menu-order' });
  notifyAdmins('request', 'New cart order ' + r.id + ': ' + r.service + ' in ' + (r.city || '') + ' from ' + r.customerName + '.');
  emitRequestNew(r);
  fireAutomation('new_request', requestAutomationPayload(r));
  return r;
}
// ---------- v80.1: hosted settle for the self-serve cart ----------
// ONE settlement path for a landed HOSTED cart session — the return
// confirm endpoint, the checkout.session.completed webhook and (for
// the pay-only kind) the payment_intent.succeeded webhook all
// reconcile through here and through settleCartCheckout's own
// idempotence, so the order is born exactly once, only from money
// Stripe verified. Verification discipline mirrors the embedded
// confirm endpoint: the session must be the very one stamped on the
// pending checkout at creation, Stripe must report it paid, and the
// amount Stripe actually collected must equal the expectation
// stamped on the snapshot (the deposit for a pay session; deposit +
// first plan charge for a join session — $0 plan charge under the
// v74 free-month trial).
//
// THE JOIN CASE, step by step (Gabriel 2026-10-25 23:12 — one clean
// pass: join HomeCare + pay the deposit in the same flow):
//   1. At creation the order was priced at MEMBER totals (the
//      membership activates inside this same session) and the
//      snapshot was stamped hostedKind 'join' + hostedExpectCents.
//   2. Here — and only here, at verified settle — the membership
//      activates FIRST through the shared activator
//      (activateMembershipFromCheckout, the same one Gabriel's
//      cart-join sessions use). The v74 free month is marked spent
//      THERE, at activation, from the session's freeMonth metadata
//      flag — never at session creation: an abandoned hosted join
//      spends nothing.
//   3. The order is then born through settleCartCheckout with the
//      DEPOSIT leg recorded (depositSplit of the member totals), in
//      DEPOSIT state, its balance collectible by the existing
//      /api/orders/pay rails — identical to an embedded payment.
function settleHostedCartSession(pc, sess) {
  if (!pc || !sess) return null;
  if (pc.superseded) return null; // a replaced checkout NEVER settles
  if (pc.requestId) { const ex = db.requests.find(x => x.id === pc.requestId); if (ex) return ex; }
  if (!pc.hostedSessionId || sess.id !== pc.hostedSessionId) return null;
  if (sess.payment_status !== 'paid') return null;
  const got = Math.round(Number(sess.amount_total) || 0);
  if (got !== Math.round(Number(pc.hostedExpectCents) || 0)) return null;
  if (pc.hostedKind === 'join') {
    const u = db.users.find(x => x.id === pc.userId);
    if (u) activateMembershipFromCheckout(u, sess);
  }
  const depC = dueSplitForItems(pc.items, Math.round(Number(pc.totals.due) * 100)).depositCents; // v115
  return settleCartCheckout(pc, { id: sess.payment_intent || '', amount_received: depC, amount: depC });
}
// ---------- v124: EMBEDDED card payment on Gabriel's public cart page ----------
// Gabriel's order (2026-12-04): the customer pays ON his page — the
// Stripe Payment Element mounts on the cart page itself (card data
// only ever inside Stripe's iframe) instead of the v54 redirect to a
// Stripe-hosted page. The money discipline is IDENTICAL to the hosted
// rail: the server creates a PaymentIntent for the amount due today
// (cartSplit — the deposit law, or the full total on a payFull cart),
// stamps the split on the cart (c.pendingDeposit, the very stamp the
// hosted handler uses) and on a pending-checkout snapshot (pc, the
// account rail's pattern), and the order is born ONLY through
// settleCartPayment after the PI is verified server-side (status
// succeeded + metadata binding + exact cents). The hosted door stays
// as the page's failure fallback and as the join rail (a membership
// subscription + trial cannot ride a bare PaymentIntent).
async function supersedeCartLinkEmbedded(c) {
  // v78 doctrine, cart-link rail: a newer checkout replaces the older
  // unsettled ones and cancels their PIs at Stripe. A PI that already
  // succeeded cannot be canceled — its snapshot stays settleable ON
  // PURPOSE (the customer did pay it).
  for (const old of cartCheckoutsOf()) {
    if (!old || old.cartId !== (c && c.id) || old.requestId || old.superseded) continue;
    if (!old.pi) { old.superseded = true; continue; }
    try { const cx = await stripeApi('/payment_intents/' + encodeURIComponent(old.pi) + '/cancel', {}); if (cx && cx.status === 'canceled') old.superseded = true; } catch (e) { /* un-cancelable (already succeeded): stays settleable */ }
  }
  if (c && c.embeddedCheckoutId) {
    const cur = cartCheckoutsOf().find(x => x.id === c.embeddedCheckoutId);
    if (cur && cur.superseded) delete c.embeddedCheckoutId;
  }
}
function settleCartLinkEmbedded(pc, piObj) {
  if (!pc || !piObj) return null;
  if (pc.superseded) return null; // a replaced checkout NEVER settles
  if (pc.requestId) { const ex = db.requests.find(x => x.id === pc.requestId); if (ex) return ex; }
  const c = cartsOf().find(x => x.id === pc.cartId);
  if (!c) return null;
  const cents = Math.round(Number(piObj.amount_received != null ? piObj.amount_received : piObj.amount) || 0);
  if (!(cents > 0) || cents !== Math.round(Number(pc.expectCents) || 0)) return null; // exact cents or nothing
  if (!settleCartPayment(c, { pi: piObj.id || '', amountCents: cents })) {
    // The cart may already carry its order (a twin door settled it):
    // adopt it so this snapshot closes idempotently too.
    if (c.requestId) { pc.requestId = c.requestId; pc.settledAt = new Date().toISOString(); const ex = db.requests.find(x => x.id === c.requestId); if (ex) return ex; }
    return null;
  }
  pc.requestId = c.requestId || '';
  pc.settledAt = new Date().toISOString();
  return pc.requestId ? (db.requests.find(x => x.id === pc.requestId) || null) : null;
}
// ---------- Admin carts (v44, DISENO-PAGO-COMPLETO) ----------
// Gabriel builds a cart from the menu in the admin ("meter las 2 cosas al
// carrito y mandárselo a mi cliente") and sends ONE public link. The
// customer fills their own data/address/when on the page, decides on
// HomeCare there, and pays in full; the paid cart converts into a normal
// menu request in the pipeline. Cart shape:
// { id:'CRT-XXXXXX', items:[{serviceId,name,qty,unitPrice,lineTotal,
// memberUnit}], listTotal, memberTotal, note, customerName, customerPhone
// (Gabriel's optional prefill), status:'open'|'paid'|'cancelled',
// customer:{name,phone,email,address,city,when} (filled at pay time),
// memberApplied, payPi, payment:{pi,amountCents}, requestId, paidAt,
// createdBy, createdAt }
function cartsOf() { if (!Array.isArray(db.carts)) db.carts = []; return db.carts; }
// ---------- v80.27 TEMPORADA helpers (audit A-4) ----------
// The seasonal set, straight from A-4: gutter, pressure washing,
// holiday lights and filters are the services with a natural cycle.
// Each entry: the catalog service, its season windows (calendar months
// + the minimum days since the last paid job before it can be due
// again) and — for filters — the add-on that proves the swap happened
// (filters ride the oil-change line; the proposal books the oil-change
// cart line, priced by the same catalog math incl. the add-on).
// oil-change is the ONE entry whose cart line differs from its history
// key, so it carries cartServiceId explicitly.
const SEASONAL_NOW_MS = Number(process.env.SEASONAL_NOW_MS || 0);
function seasonalNow() { return SEASONAL_NOW_MS > 0 ? new Date(SEASONAL_NOW_MS) : new Date(); }
const SEASONAL_SERVICES = [
  { serviceId: 'gutter-cleaning', name: 'Gutter Cleaning', windows: [{ tag: 'spring', months: [3, 4], minGapDays: 150 }, { tag: 'fall', months: [9, 10, 11], minGapDays: 150 }] },
  { serviceId: 'gutter-cleaning-two-story', name: 'Gutter Cleaning — Two-Story', windows: [{ tag: 'spring', months: [3, 4], minGapDays: 150 }, { tag: 'fall', months: [9, 10, 11], minGapDays: 150 }] },
  { serviceId: 'pressure-washing', name: 'Pressure Washing — Standard Area', windows: [{ tag: 'spring', months: [3, 4, 5, 6], minGapDays: 300 }] },
  { serviceId: 'pressure-washing-large', name: 'Pressure Washing — Large Area', windows: [{ tag: 'spring', months: [3, 4, 5, 6], minGapDays: 300 }] },
  { serviceId: 'holiday-lights', name: 'Holiday Lights Install', windows: [{ tag: 'lights', months: [10, 11, 12], minGapDays: 270 }] },
  { serviceId: 'holiday-lights-two-story', name: 'Holiday Lights Install — Two-Story', windows: [{ tag: 'lights', months: [10, 11, 12], minGapDays: 270 }] },
  { serviceId: 'holiday-lights-takedown', name: 'Holiday Light Take-Down & Storage', windows: [{ tag: 'takedown', months: [1, 2], minGapDays: 270 }] },
  { serviceId: 'holiday-lights-takedown-two-story', name: 'Holiday Light Take-Down & Storage — Two-Story', windows: [{ tag: 'takedown', months: [1, 2], minGapDays: 270 }] },
  { serviceId: 'oil-change', cartServiceId: 'oil-change', name: 'Oil Change & Fluids + Air / cabin filter swap', addonId: 'filter-swap', windows: [{ tag: 'filters-h1', months: [1, 2, 3, 4, 5, 6], minGapDays: 150 }, { tag: 'filters-h2', months: [7, 8, 9, 10, 11, 12], minGapDays: 150 }] }
];
function seasonalActionsOf() { if (!Array.isArray(db.seasonalActions)) db.seasonalActions = []; return db.seasonalActions; }
// A past order counts as history only when the work really happened:
// money landed (order payment paid / a captured hold) or the linked
// job was completed. A merely-quoted or abandoned order proves nothing.
function seasonalRequestCounts(r) {
  if (r.payment && (r.payment.status === 'paid' || r.payment.status === 'partially_refunded')) return true;
  if (Array.isArray(r.holds) && r.holds.some(h => h && h.status === 'captured')) return true;
  return db.jobs.some(j => j.requestId === r.id && /^Done/.test(j.status || ''));
}
function seasonalHistoryOf(userId) {
  const last = {};
  for (const r of (db.requests || [])) {
    if (!r || r.customerId !== userId || !r.menuOrder) continue;
    if (!seasonalRequestCounts(r)) continue;
    const at = new Date(r.createdAt || 0);
    if (isNaN(at.getTime())) continue;
    const lines = [];
    if (r.menuOrder.serviceId) lines.push({ serviceId: r.menuOrder.serviceId, extras: [] });
    for (const it of (Array.isArray(r.menuOrder.items) ? r.menuOrder.items : [])) if (it && it.serviceId) lines.push({ serviceId: it.serviceId, extras: Array.isArray(it.extras) ? it.extras : [] });
    for (const ln of lines) {
      const def = SEASONAL_SERVICES.find(s => s.serviceId === ln.serviceId);
      if (!def) continue;
      if (def.addonId && !ln.extras.some(x => x && x.id === def.addonId)) continue;
      if (!last[ln.serviceId] || at > last[ln.serviceId]) last[ln.serviceId] = at;
    }
  }
  return last;
}
// The proposals a customer sees TODAY: in an open season window, past
// the re-due gap, and not already acted on or dismissed this season.
// Prices are read from the LIVE catalog on every call — the proposal
// always shows the current price, never the historical one.
function seasonalProposalsFor(user) {
  const now = seasonalNow();
  const month = now.getMonth() + 1;
  const last = seasonalHistoryOf(user.id);
  const acted = seasonalActionsOf().filter(a => a.userId === user.id);
  const out = [];
  for (const def of SEASONAL_SERVICES) {
    const svc = SERVER_MENU[def.serviceId];
    if (!svc) continue;
    const doneAt = last[def.serviceId];
    if (!doneAt) continue;
    const win = def.windows.find(w => w.months.includes(month));
    if (!win) continue;
    if ((now - doneAt) / 864e5 < win.minGapDays) continue;
    const seasonKey = now.getFullYear() + '-' + win.tag;
    if (acted.some(a => a.serviceId === def.serviceId && a.seasonKey === seasonKey)) continue;
    let list = svc.p, member = svc.m;
    if (def.addonId && svc.a && svc.a[def.addonId]) { const a = svc.a[def.addonId]; list += a[0]; member += a[1] ? a[0] : Math.round(a[0] * 0.8); }
    out.push({ serviceId: def.serviceId, name: def.name, addonId: def.addonId || '', seasonKey, lastDoneAt: doneAt.toISOString(), list, member, isMember: user.homeCareStatus === 'active' });
  }
  return out;
}
// ---------- v79 P0-2: role frontier on customer money pages ----------
// Cart and estimate LINKS are the customer's door: a guest with the link
// (no session) and the customer herself pass freely, and so does the
// admin. A WORKER session never does — technicians see their own pay,
// never customer totals, so their session is refused on these pages and
// their POST endpoints, with a themed page that sends them to their door.
function workerSessionBlocked(user) { return !!user && user.role === 'worker'; }
// ---------- v79: matching de propuestas (pieza 6) ----------
function cartProposalEmail(c) {
  if (c.customerEmail) return String(c.customerEmail).toLowerCase();
  if (c.customer && c.customer.email) return String(c.customer.email).toLowerCase();
  if (c.freeMonthInviteId) { const inv = invitesOf().find(i => i.id === c.freeMonthInviteId); if (inv && inv.email) return String(inv.email).toLowerCase(); }
  return '';
}
function proposalBelongsTo(obj, kind, u) {
  if (!obj || !u) return false;
  if (kind === 'cart') return cartProposalEmail(obj) !== '' && cartProposalEmail(obj) === (u.email || '').toLowerCase();
  return obj.customerId === u.id || ((obj.customerEmail || '').toLowerCase() !== '' && (obj.customerEmail || '').toLowerCase() === (u.email || '').toLowerCase());
}
function proposalsForUser(u) {
  const out = [];
  for (const c of cartsOf()) {
    const balDue = c.status === 'paid' && c.payment && Number(c.payment.balanceCents) > 0 && !c.payment.balanceAt;
    if (c.status !== 'open' && !balDue) continue;
    if (!proposalBelongsTo(c, 'cart', u)) continue;
    const saved = Array.isArray(c.savedForLaterBy) && c.savedForLaterBy.includes(u.id);
    const first = (c.items || [])[0];
    const asMember = u.homeCareStatus === 'active' || c.memberApplied;
    const effTotal = asMember ? c.memberTotal : c.listTotal;
    out.push({
      kind: 'cart', id: c.id,
      title: first ? (first.name + ((c.items || []).length > 1 ? ' +' + ((c.items || []).length - 1) + ' more' : '')) : 'Team proposal',
      total: effTotal || 0, memberTotal: c.memberTotal || 0,
      depositDue: c.status === 'open' ? cartSplit(c, Math.round(effTotal * 100)).depositCents / 100 : 0,
      balanceDue: balDue ? Number(c.payment.balanceCents) / 100 : Math.round((effTotal - cartSplit(c, Math.round(effTotal * 100)).depositCents / 100) * 100) / 100,
      state: balDue ? 'booked' : 'open',
      saved: saved,
      url: '/cart/' + c.id, createdAt: c.createdAt || ''
    });
  }
  for (const r of db.requests) {
    if (!r.estimate || r.status !== 'Quoted') continue;
    if (estimateIsExpired(r.estimate)) continue;
    if (!proposalBelongsTo(r, 'estimate', u)) continue;
    const saved = Array.isArray(r.savedForLaterBy) && r.savedForLaterBy.includes(u.id);
    out.push({
      kind: 'estimate', id: r.id,
      title: r.service || 'Estimate',
      total: r.estimate.total || 0, memberTotal: r.estimate.total || 0,
      depositDue: r.estimate.bookingDue || 0, balanceDue: r.estimate.balanceDue || 0,
      state: 'open',
      saved: saved,
      url: '/estimate/' + r.id, createdAt: r.createdAt || ''
    });
  }
  return out.sort((a, b) => ((a.saved ? 1 : 0) - (b.saved ? 1 : 0)) || (a.createdAt < b.createdAt ? 1 : -1));
}
function workerBlockedPage(res, what) {
  return send(res, 403, '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui;background:#0b0b0f;color:#f4f4f5;padding:32px;max-width:520px;margin:0 auto"><h2 style="color:#ff4655">This ' + what + ' is for customers</h2><p>Estás en tu sesión de técnico — los totales del cliente no viven aquí. / You are signed in as a technician — customer totals do not live here.</p><p><a href="' + appBase() + '/tecnico" style="background:#e42535;color:#fff;padding:12px 18px;border-radius:999px;text-decoration:none;font-weight:700;display:inline-block">Go to the technician door →</a></p><p style="color:#a1a1aa;font-size:13px">General Handyman Solutions · (707) 862-3773</p></body>');
}
function cartLink(c) { return appBase() + '/cart/' + c.id; }
function publicCart(c) {
  return { id: c.id, status: c.status, items: c.items || [], listTotal: c.listTotal || 0, memberTotal: c.memberTotal || 0, note: c.note || '', customerName: c.customerName || '', customerPhone: c.customerPhone || '', customerEmail: c.customerEmail || (c.customer && c.customer.email) || '', lang: c.lang === 'es' ? 'es' : 'en', memberApplied: !!c.memberApplied, payFull: !!c.payFull, payFullEffective: cartPayFull(c), requestId: c.requestId || '', link: cartLink(c), createdAt: c.createdAt || '', paidAt: c.paidAt || null, payState: (c.payment && Number(c.payment.depositCents) > 0) ? { deposit: Number(c.payment.depositCents) / 100, balance: Number(c.payment.balanceCents) / 100, total: Number(c.payment.amountCents) / 100, balancePaid: !!c.payment.balanceAt, balanceVoid: !!(c.payment && c.payment.balanceVoid), balanceVia: (c.payment && c.payment.balanceVia) || '', adjustments: (c.payment.adjustments || []).map(a => ({ delta: a.deltaCents / 100, note: a.note || '', kind: a.kind || '', at: a.at || '' })) } : null };
}
// ---------- v108: CART RESCUE rows (admin) ----------
// Gabriel's rescue list: every cart still OPEN with no deposit recorded
// — work already sold, money not yet collected. A cart leaves this list
// the moment its deposit lands (the conversion stamps status 'paid');
// the payment guard also keeps out any open record that somehow already
// carries a deposit. The money rides the SAME math the cart page and
// the 48h reminder email use — total = memberApplied ? memberTotal :
// listTotal, split by cartSplit — so the panel can never quote a
// different deposit than the customer is actually asked to pay.
// v110: each row also carries the ready-to-copy TEXT reminder
// (cartReminderText — same values, the cart's language), the text
// stamp (lastManualTextAt) and the manual text count, so the panel
// can reach the phone-only carts the email channel cannot.
function cartRescueRows() {
  const now = Date.now();
  return cartsOf()
    .filter(c => c && c.status === 'open' && !(c.payment && Number(c.payment.depositCents) > 0))
    .map(c => {
      const total = c.memberApplied ? (Number(c.memberTotal) || 0) : (Number(c.listTotal) || 0);
      const createdMs = c.createdAt ? new Date(c.createdAt).getTime() : NaN;
      return { id: c.id, customerName: c.customerName || '', customerEmail: c.customerEmail || (c.customer && c.customer.email) || '', customerPhone: c.customerPhone || '', total, depositDue: cartSplit(c, Math.round(total * 100)).depositCents / 100, createdAt: c.createdAt || '', ageDays: isNaN(createdMs) ? 0 : Math.max(0, Math.floor((now - createdMs) / 86400000)), remindedAt: c.remindedAt || null, manualReminders: Number(c.manualReminderCount) || 0, link: cartLink(c), textReminder: cartReminderText(c), textedAt: c.lastManualTextAt || null, manualTexts: Number(c.manualTextCount) || 0 };
    })
    .sort((a, b) => b.depositDue - a.depositDue);
}
// ---------- v118: CRM — permanent customer layer (Gabriel, 2026-11-22) ----------
// "Nuestro sistema incluye CRM, para siempre": every customer saved by
// NAME + ZONE, mirroring the worker bench — contact, address, source,
// full history (carts, orders, messages), a pipeline stage and computed
// follow-ups, all in admin. The customer LIST is DERIVED live from the
// records the app already keeps (customer accounts merged with their
// carts and orders, matched by account id, then email, then phone), so
// it can never drift from the real data and grows by itself as the
// business grows. CRM-only fields (zone/source/stage/notes overrides)
// live in their own data section, db.crm, keyed by the same stable
// customer key — absent fields default safely, nothing else is touched.
const CRM_STAGES = ['nuevo', 'cotizado', 'deposito_pendiente', 'agendado', 'hecho', 'review_repetir'];
const CRM_ZONES = ['Fairfield', 'Suisun City', 'Vacaville', 'Vallejo', 'Benicia', 'Napa', 'Concord', 'Antioch'];
const CRM_ZONE_FALLBACK = 'Otra / sin zona';
function crmOf() { if (!db.crm || typeof db.crm !== 'object' || Array.isArray(db.crm)) db.crm = {}; return db.crm; }
function crmNormEmail(e) { return String(e || '').trim().toLowerCase(); }
function crmNormPhone(p) { const d = String(p || '').replace(/\D/g, ''); return d.length > 10 ? d.slice(-10) : d; }
function crmZoneFromCity(city) {
  const s = String(city || '').trim().toLowerCase();
  if (!s) return '';
  for (const z of CRM_ZONES) if (s === z.toLowerCase()) return z;
  if (s.startsWith('suisun')) return 'Suisun City';
  for (const z of CRM_ZONES) if (s.includes(z.toLowerCase())) return z;
  return '';
}
function crmZoneFromAddress(addr) {
  const s = String(addr || '').toLowerCase();
  if (!s) return '';
  if (s.includes('suisun')) return 'Suisun City';
  for (const z of CRM_ZONES) if (s.includes(z.toLowerCase())) return z;
  return '';
}
// One merged entry per customer. Key: 'u:<userId>' for account holders,
// else 'e:<email>', else 'p:<phone10>', else 'n:<name>'.
function crmCustomers() {
  const byKey = new Map();
  const custUsers = (db.users || []).filter(u => u && u.role === 'customer');
  const byId = new Map(custUsers.map(u => [u.id, u]));
  const byEmail = new Map(), byPhone = new Map();
  for (const u of custUsers) {
    const em = crmNormEmail(u.email); if (em) byEmail.set(em, u);
    const ph = crmNormPhone(u.phone); if (ph) byPhone.set(ph, u);
  }
  function entryFor(key) {
    if (!byKey.has(key)) byKey.set(key, { key, userId: '', name: '', email: '', phone: '', address: '', city: '', source: '', carts: [], orders: [], createdAt: '', lastActivity: '' });
    return byKey.get(key);
  }
  function keyFor(email, phone, name, userId) {
    if (userId && byId.has(userId)) return 'u:' + userId;
    const em = crmNormEmail(email); if (em && byEmail.has(em)) return 'u:' + byEmail.get(em).id;
    const ph = crmNormPhone(phone); if (ph && byPhone.has(ph)) return 'u:' + byPhone.get(ph).id;
    if (em) return 'e:' + em;
    if (ph) return 'p:' + ph;
    const nm = String(name || '').trim().toLowerCase(); if (nm) return 'n:' + nm;
    return '';
  }
  function touch(e, at) { if (at && (!e.createdAt || at < e.createdAt)) e.createdAt = at; if (at && at > e.lastActivity) e.lastActivity = at; }
  for (const u of custUsers) {
    const e = entryFor('u:' + u.id);
    e.userId = u.id; e.name = u.name || e.name; e.email = u.email || e.email; e.phone = u.phone || e.phone;
    e.address = u.serviceAddress || e.address; if (u.source) e.source = String(u.source);
    touch(e, u.createdAt || '');
  }
  for (const c of cartsOf()) {
    if (!c) continue;
    const cust = c.customer || {};
    const key = keyFor(c.customerEmail || cust.email, c.customerPhone || cust.phone, c.customerName || cust.name, '');
    if (!key) continue;
    const e = entryFor(key);
    if (!e.name) e.name = c.customerName || cust.name || '';
    if (!e.email) e.email = crmNormEmail(c.customerEmail || cust.email);
    if (!e.phone) e.phone = c.customerPhone || cust.phone || '';
    if (!e.address && cust.address) e.address = cust.address;
    if (!e.city && cust.city) e.city = cust.city;
    if (!e.source && c.source) e.source = String(c.source);
    e.carts.push(c); touch(e, c.createdAt || '');
  }
  for (const r of (db.requests || [])) {
    if (!r) continue;
    const key = keyFor(r.customerEmail, r.customerPhone, r.customerName, r.customerId || '');
    if (!key) continue;
    const e = entryFor(key);
    if (!e.name) e.name = r.customerName || '';
    if (!e.email) e.email = crmNormEmail(r.customerEmail);
    if (!e.phone) e.phone = r.customerPhone || '';
    if (r.address) e.address = r.address;
    if (r.city) e.city = r.city;
    if (!e.source && r.source) e.source = String(r.source);
    e.orders.push(r); touch(e, r.createdAt || '');
  }
  return [...byKey.values()];
}
function crmCartTotal(c) { return c.memberApplied ? (Number(c.memberTotal) || 0) : (Number(c.listTotal) || 0); }
function crmCartDepositDue(c) {
  if (!c || c.status !== 'open' || (c.payment && Number(c.payment.depositCents) > 0)) return 0;
  return cartSplit(c, Math.round(crmCartTotal(c) * 100)).depositCents / 100;
}
function crmOrderTotal(r) {
  if (r.payment && r.payment.status === 'paid' && Number(r.payment.amountCents) > 0) return Number(r.payment.amountCents) / 100;
  if (Number(r.quote) > 0) return Number(r.quote);
  if (r.estimate && Number(r.estimate.total) > 0) return Number(r.estimate.total);
  const t = r.menuOrder && r.menuOrder.totals;
  if (t) return Number(t.listTotal || t.total || 0) || 0;
  return 0;
}
function crmOrderBooked(r) {
  if (['Approved', 'Job posted', 'Scheduled'].includes(r.status)) return true;
  return (db.jobs || []).some(j => j && j.requestId === r.id && j.status !== 'Cancelled');
}
function crmOrderDone(r) {
  if (r.payment && r.payment.status === 'paid') return true;
  return (db.jobs || []).some(j => j && j.requestId === r.id && j.status === 'Done — photos sent');
}
// Auto-suggested stage from live state; a stored manual stage wins.
function crmAutoStage(e) {
  if (e.orders.some(crmOrderDone)) return 'hecho';
  if (e.orders.some(crmOrderBooked)) return 'agendado';
  if (e.carts.some(c => crmCartDepositDue(c) > 0)) return 'deposito_pendiente';
  if (e.carts.length || e.orders.length) return 'cotizado';
  return 'nuevo';
}
function crmAutoZone(e) {
  const orders = e.orders.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  for (const r of orders) { const z = crmZoneFromCity(r.city); if (z) return z; }
  return crmZoneFromCity(e.city) || crmZoneFromAddress(e.address) || CRM_ZONE_FALLBACK;
}
function crmFollowUps(e) {
  const out = [];
  for (const c of e.carts) {
    const due = crmCartDepositDue(c);
    if (due > 0) out.push({ type: 'deposit', cartId: c.id, depositDue: due, total: crmCartTotal(c), createdAt: c.createdAt || '', link: cartLink(c) });
  }
  out.sort((a, b) => b.depositDue - a.depositDue);
  const reviews = [];
  for (const r of e.orders) {
    if (r.payment && r.payment.status === 'paid' && !r.reviewAskedAt) reviews.push({ type: 'review', requestId: r.id, service: r.service || '', total: crmOrderTotal(r), createdAt: r.createdAt || '' });
  }
  return out.concat(reviews);
}
function crmRow(e) {
  const rec = crmOf()[e.key] || {};
  const user = e.userId ? (db.users || []).find(u => u.id === e.userId) : null;
  const mp = user ? membershipPlanOf(user) : null;
  const orderIds = new Set(e.orders.map(r => r.id));
  let lifetimePaid = 0;
  for (const r of e.orders) if (r.payment && r.payment.status === 'paid') lifetimePaid += (Number(r.payment.amountCents) || 0) / 100;
  for (const c of e.carts) if (c.status === 'paid' && c.payment && !(c.requestId && orderIds.has(c.requestId))) lifetimePaid += (Number(c.payment.amountCents) || 0) / 100;
  const autoStage = crmAutoStage(e);
  const autoZone = crmAutoZone(e);
  const fu = crmFollowUps(e);
  return {
    key: e.key, userId: e.userId, manual: !!e.manual, name: e.name || e.email || e.phone || '(sin nombre)',
    email: e.email, phone: e.phone, address: e.address, city: e.city,
    zone: rec.zone || autoZone, zoneAuto: autoZone, zoneManual: !!rec.zone,
    source: rec.source !== undefined && rec.source !== '' ? rec.source : (e.source || ''), sourceManual: !!(rec.source),
    stage: (rec.stage && CRM_STAGES.includes(rec.stage)) ? rec.stage : autoStage, stageAuto: autoStage, stageManual: !!(rec.stage && CRM_STAGES.includes(rec.stage)),
    notes: rec.notes || '',
    membership: mp ? { planKey: mp.planKey, name: mp.name, status: mp.status, since: mp.since } : null,
    lifetimePaid: Math.round(lifetimePaid * 100) / 100,
    openDepositDue: Math.round(fu.filter(f => f.type === 'deposit').reduce((s, f) => s + f.depositDue, 0) * 100) / 100,
    carts: e.carts.length, orders: e.orders.length, followUps: fu.length,
    createdAt: e.createdAt, lastActivity: e.lastActivity
  };
}
function crmFicha(e) {
  const row = crmRow(e);
  const carts = e.carts.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).map(c => ({
    id: c.id, status: c.status, total: crmCartTotal(c), listTotal: Number(c.listTotal) || 0, memberTotal: Number(c.memberTotal) || 0,
    depositDue: crmCartDepositDue(c), requestId: c.requestId || '', link: cartLink(c), createdAt: c.createdAt || '', paidAt: c.paidAt || null,
    items: (c.items || []).map(it => ({ name: it.name || it.serviceId || '', qty: it.qty || 1 }))
  }));
  const orders = e.orders.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).map(r => ({
    id: r.id, service: r.service || '', status: r.status || '', total: crmOrderTotal(r),
    paid: !!(r.payment && r.payment.status === 'paid'), city: r.city || '', address: r.address || '',
    createdAt: r.createdAt || '', reviewAskedAt: r.reviewAskedAt || null,
    messages: (r.messages || []).map(m => ({ from: m.from || '', name: m.name || '', text: m.text || '', at: m.at || '' }))
  }));
  return Object.assign(row, { carts, orders, followUpsList: crmFollowUps(e), followUpTexts: crmFollowUpTexts(e) });
}
// ---------- v120: CRM follow-up TEXTS (Gabriel, 2026-11-22) ----------
// The ficha's "Seguimiento" block: ready-to-copy follow-up texts,
// built SERVER-SIDE and handed to Gabriel in the ficha payload — the
// app sends NOTHING (the v110 rescue precedent: he copies and sends
// through his own channel). Only the texts that fit the customer's
// state are present:
// - deposit: an open cart without its deposit. The text is v110's
//   cartReminderText VERBATIM — same cartSplit math, same cart link,
//   the cart's own language — never a forked copy of the numbers. When
//   several carts qualify, the one with the BIGGEST deposit due wins
//   (the same cart crmFollowUps puts first).
// - review: a fully paid order whose Google review was never asked
//   (no reviewAskedAt). Modeled on reviewAskEmailParts, sized for a
//   text message, with the CONFIGURED review link (googleReviewUrl —
//   the same URL the landing pages carry since v111).
// - reactivation: always present — a short check-in pointing at the
//   app. Manual leads (v119) get this one only: they have no carts or
//   orders to hang the other two on.
// Language: the deposit text inherits the cart's language from v110;
// review/reactivation use the account's saved preference when there is
// one (u.lang, v80.19) and default to EN — the rescue texts' customer
// base is EN-first and there is no per-lead language signal.
function crmTextLang(e) {
  const user = e.userId ? (db.users || []).find(u => u.id === e.userId) : null;
  return (user && user.lang === 'es') ? 'es' : 'en';
}
function crmReviewText(e, r) {
  const es = crmTextLang(e) === 'es';
  const first = String(e.name || '').trim().split(/\s+/)[0] || '';
  const svc = r.service || '';
  const url = googleReviewUrl();
  if (es) return 'Hola' + (first ? ' ' + first : '') + ', te escribimos de General Handyman Solutions. Tu trabajo' + (svc ? ' (' + svc + ')' : '') + ' quedó pagado por completo — ¡gracias por confiar en nuestro equipo! Si nos lo ganamos, una reseña rápida en Google nos ayuda muchísimo y ayuda a que tus vecinos nos encuentren: ' + url;
  return 'Hi' + (first ? ' ' + first : '') + ', this is General Handyman Solutions. Your job' + (svc ? ' (' + svc + ')' : '') + ' is paid in full — thank you for trusting our team! If we earned it, a quick Google review means the world to us and helps neighbors find us: ' + url;
}
function crmReactivationText(e) {
  const es = crmTextLang(e) === 'es';
  const first = String(e.name || '').trim().split(/\s+/)[0] || '';
  if (es) return 'Hola' + (first ? ' ' + first : '') + ', te escribimos de General Handyman Solutions. Solo pasábamos a saludar — si necesitas ayuda con algo en tu casa (plomería, electricidad, carpintería, jardín o mecánica móvil), aquí estamos. Ve servicios y precios y aparta en minutos: ' + appBase() + ' ¿Preguntas? Texto/llamada (707) 862-3773.';
  return 'Hi' + (first ? ' ' + first : '') + ', this is General Handyman Solutions. Just checking in — if you need a hand with anything at home (plumbing, electrical, carpentry, yard work or mobile mechanic), we are here. Browse services & prices and book in minutes: ' + appBase() + ' Questions? Text/call (707) 862-3773.';
}
function crmFollowUpTexts(e) {
  const out = {};
  let best = null, bestDue = 0;
  for (const c of e.carts) { const due = crmCartDepositDue(c); if (due > bestDue) { bestDue = due; best = c; } }
  if (best) out.deposit = cartReminderText(best);
  const rev = crmFollowUps(e).find(f => f.type === 'review');
  if (rev) { const r = e.orders.find(o => o.id === rev.requestId); if (r) out.review = crmReviewText(e, r); }
  out.reactivation = crmReactivationText(e);
  return out;
}
// ---------- v119: CRM manual leads (Gabriel, 2026-11-22) ----------
// v118's list is DERIVED from app records — but leads who arrive by
// Messenger, Instagram, Google Voice or Marketplace never touch the app
// until they buy, so Gabriel registers them BY HAND: name + zone first,
// like the rest of the bench. A manual lead is a standalone record in
// the same db.crm section, keyed 'm:<id>' with manual:true, holding its
// OWN contact fields (name/phone/email/address live on the record, not
// derived). It merges into the same list/ficha shapes (lifetime 0, no
// carts/orders, no membership, no computed follow-ups) and can be
// deleted — derived customers can NEVER be deleted through the CRM.
const CRM_LEAD_SOURCES = ['Google', 'Instagram', 'Facebook', 'Marketplace', 'Google Voice', 'Referido', 'Otro'];
function crmIsManualKey(key) { return typeof key === 'string' && key.startsWith('m:'); }
function crmManualEntry(key) {
  const rec = crmOf()[key];
  if (!rec || rec.manual !== true) return null;
  return { key, userId: '', manual: true, name: rec.name || '', email: rec.email || '', phone: rec.phone || '', address: rec.address || '', city: '', source: rec.source || '', carts: [], orders: [], createdAt: rec.createdAt || '', lastActivity: rec.updatedAt || rec.createdAt || '' };
}
// Derived customers (v118) + every manual lead, one merged list.
function crmAllCustomers() {
  const out = crmCustomers();
  for (const key of Object.keys(crmOf())) if (crmIsManualKey(key)) { const e = crmManualEntry(key); if (e) out.push(e); }
  return out;
}
// ---------- Membership invites (v60, Gabriel 2026-10-24) ----------
// Gabriel adds members by PERSONAL INVITATION from his admin: an invite
// is a single-use link (/join/INV-…) whose holder joins HomeCare with
// the FIRST MONTH FREE (a 30-day Stripe trial on the normal $29 plan —
// card collected up front, $0 charged today, first $29 charge when the
// trial ends; Gabriel's call: "porque estamos intentando el sistema" —
// the invitee is helping test the system, so month one is on the house).
// After the trial the membership is the ordinary $29 HomeCare: no
// permanent discount tier, no special price to leak. Invites expire 7
// days after creation and are claimed by the first account that
// completes the join (when Gabriel records an email on the invite, only
// that email's account can claim it). Activation rides the SAME
// verified paths as every other join: the ?joined=1 return verifies the
// session with Stripe (a trialing subscription passes the shared paid
// rule), and the checkout.session.completed webhook activates through
// activateHomeCareFromCheckout and marks the invite accepted — both
// idempotent, whichever lands first wins.
const INVITE_TRIAL_DAYS = 30;
const INVITE_TTL_DAYS = 7;
function invitesOf() { if (!Array.isArray(db.invites)) db.invites = []; return db.invites; }
function newInviteId() { return 'INV-' + crypto.randomBytes(5).toString('hex').toUpperCase(); }
function inviteLink(inv) { return appBase() + '/join/' + inv.id; }
function inviteStatusOf(inv) {
  if (!inv) return 'missing';
  if (inv.status === 'accepted') return 'accepted';
  if (inv.status === 'revoked') return 'revoked';
  if (inv.expiresAt && Date.now() > new Date(inv.expiresAt).getTime()) return 'expired';
  return 'pending';
}
function publicInvite(inv) {
  return { id: inv.id, name: inv.name || '', email: inv.email || '', phone: inv.phone || '', status: inviteStatusOf(inv), link: inviteLink(inv), createdAt: inv.createdAt || '', expiresAt: inv.expiresAt || null, acceptedAt: inv.acceptedAt || null, acceptedByUserId: inv.acceptedByUserId || '', cartId: inv.cartId || '' };
}
function markInviteAccepted(inv, u, session) {
  if (!inv || inv.status === 'accepted') return false;
  inv.status = 'accepted';
  inv.acceptedAt = new Date().toISOString();
  if (u && u.id) { inv.acceptedByUserId = u.id; u.inviteFreeMonthUsed = true; } // Gabriel's rule: the free month is once per account — the flag rides the claim, so no account can ever claim a second invitation free month
  if (session && session.subscription) inv.subscriptionId = session.subscription;
  // Claimed anywhere = the offer leaves every cart it was attached to.
  for (const cc of cartsOf()) if (cc.freeMonthInviteId === inv.id) delete cc.freeMonthInviteId;
  return true;
}
// v74 (Gabriel, 2026-10-25): the free first month is UNIVERSAL now —
// EVERY HomeCare join starts with the 30-day free trial, no personal
// invitation needed, and the offer is advertised publicly. The guard
// is the one Gabriel set for the invites, now applied to everyone:
// ONE free month per account, EVER. An account is eligible only when
// it never used a free month (inviteFreeMonthUsed — stamped when a
// trialing subscription activates or an invite is claimed) and never
// held a HomeCare subscription before: the stored plan record keeps
// its 'since' across cancellations and plan switches, and legacy
// accounts (no plan record) fall back to the HomeCare fields, which
// are never cleared either. Eligibility must be provable from the
// account — when it cannot be established (no account), the
// conservative answer is NO trial.
// v101 (M9): the free month must survive account deletion. When an
// account that USED its free month (or ever held HomeCare) is deleted,
// its email leaves a tombstone holding ONLY the email + date; a future
// signup with that email is born trial-ineligible. Without this, the
// delete-and-re-register cycle farmed a fresh 30-day trial forever.
function trialTombstonesOf() { if (!Array.isArray(db.trialTombstones)) db.trialTombstones = []; return db.trialTombstones; }
function accountUsedTrial(u) {
  if (!u) return false;
  if (u.inviteFreeMonthUsed || u.homeCareSince) return true;
  const st = u.membershipPlan;
  return !!(st && st.type === 'homecare' && st.since);
}
function stampTrialTombstone(u) {
  if (!accountUsedTrial(u)) return;
  const e = String(u.email || '').trim().toLowerCase();
  if (!e) return;
  const t = trialTombstonesOf();
  if (!t.some(x => x.email === e)) t.push({ email: e, at: new Date().toISOString() });
}
function homeCareTrialEligible(u) {
  if (!u || !u.id) return false;
  if (u.inviteFreeMonthUsed) return false;
  { const e0 = String(u.email || '').trim().toLowerCase(); if (e0 && trialTombstonesOf().some(x => x.email === e0)) return false; } // v101 (M9)
  const stored = (u.membershipPlan && typeof u.membershipPlan === 'object' && MEMBERSHIP_PLANS[u.membershipPlan.planKey]) ? u.membershipPlan : null;
  if (stored) {
    if (stored.type === 'homecare' && stored.since) return false; // already held the HomeCare plan itself
  } else if (u.homeCareSince || (u.homeCareStatus && u.homeCareStatus !== 'none')) {
    return false; // legacy HomeCare holder — no plan record to say otherwise
  }
  const e = (u.email || '').toLowerCase();
  if (e && db.users.some(x => x.id !== u.id && (x.email || '').toLowerCase() === e && (x.inviteFreeMonthUsed || x.homeCareSince))) return false;
  return true;
}
// The trial-aware session proof for the invite return path: the shared
// checkoutSessionSubscriptionPaid() requires payment_status 'paid',
// which a free-trial session never has ('no_payment_required'). Here the
// proof is: the session is complete, is a subscription session, and its
// subscription passes the shared paid rule (active OR trialing).
async function inviteSessionVerified(sess) {
  if (!sess || sess.mode !== 'subscription' || sess.status !== 'complete' || !sess.subscription) return { paid: false, sub: null };
  const sub = await stripeGet('/subscriptions/' + sess.subscription);
  const paid = await subscriptionIsPaid(sub);
  return { paid, sub };
}
// v60: the public invitation page (/join/INV-…). One language at a time
// (EN | ES toggle, Gabriel's rule), same shell as the cart/estimate
// pages. The offer, stated identically in both languages: first month
// FREE (30-day trial), then $29/mo, cancel anytime; the card step rides
// Stripe-hosted Checkout exactly like the other public joins — no card
// ever renders on this page. The account step mirrors the cart page:
// signup (201/409 both fine) then login, then POST the checkout.
function invitePageHtml(inv, user, lang, notice) {
  const initLang = lang === 'es' ? 'es' : 'en';
  const JI = {
    en: {
      titleInvite: 'Your personal invitation', hi: 'Hi {name} — ',
      intro: 'Gabriel from General Handyman Solutions invited you personally: <b>your first month of HomeCare is FREE</b>, then $29/month. Cancel anytime.',
      b1: '20% off labor on every job', b2: 'Your first in-person estimate is FREE — then $50 (regular $75)', b3: 'Priority scheduling', b4: 'Member pricing applies the moment you join — including a cart or estimate you already have open',
      how: 'How it works: you add your card on Stripe\'s secure page today — <b>$0 is charged today</b>. Your first $29 charge is in 30 days; cancel before then and you never pay a cent.',
      yourInfo: 'Your info', fName: 'Full name', fPhone: 'Phone (optional)', fEmail: 'Email', passLabel: 'Create your account password (8+ characters) — or your existing account password',
      joinBtn: '🎟️ Claim my free month', working: 'Processing…', opening: 'Opening secure checkout…',
      errName: 'Add your name.', errEmail: 'Add a valid email.', errPass: 'Create a password (8+ characters) — it is your account for your membership.', errSignup: 'could not create your account', errLogin: 'That email already has an account — enter its password above to log in and claim.', errJoin: 'the join could not be started',
      joinedH: '🎉 You\'re in!', joinedBody: 'Your HomeCare membership is active and your first month is on us. Member pricing now applies to your orders — welcome aboard!',
      openApp: 'Open the app', alreadyH: 'You\'re already a member ✓', alreadyBody: 'This account already has an active membership — member pricing is already yours. No need to join twice.',
      expiredH: 'This invitation has expired', expiredBody: 'Personal invitations last 7 days. Text or call (707) 862-3773 and the Team can send you a fresh one.',
      goneH: 'This invitation is no longer available', goneBody: 'It may have been replaced by a newer one. Text or call (707) 862-3773 and the Team will sort it out.',
      cancelledNote: 'The checkout was cancelled — no charge was made. Your invitation is still here when you\'re ready.',
      questions: 'Questions? Text or call (707) 862-3773.'
    },
    es: {
      titleInvite: 'Tu invitación personal', hi: 'Hola {name} — ',
      intro: 'Gabriel, de General Handyman Solutions, te invitó personalmente: <b>tu primer mes de HomeCare es GRATIS</b>, luego $29/mes. Cancela cuando quieras.',
      b1: '20% de descuento en mano de obra en cada trabajo', b2: 'Tu primer estimado en persona es GRATIS — luego $50 (regular $75)', b3: 'Prioridad al agendar', b4: 'El precio de miembro aplica desde que te unes — incluyendo un carrito o estimado que ya tengas abierto',
      how: 'Cómo funciona: hoy agregas tu tarjeta en la página segura de Stripe — <b>hoy no se te cobra nada</b>. Tu primer cobro de $29 es en 30 días; si cancelas antes, nunca pagas ni un centavo.',
      yourInfo: 'Tu información', fName: 'Nombre completo', fPhone: 'Teléfono (opcional)', fEmail: 'Correo electrónico', passLabel: 'Crea la contraseña de tu cuenta (8+ caracteres) — o la contraseña de tu cuenta existente',
      joinBtn: '🎟️ Reclamar mi mes gratis', working: 'Procesando…', opening: 'Abriendo el pago seguro…',
      errName: 'Agrega tu nombre.', errEmail: 'Agrega un correo válido.', errPass: 'Crea una contraseña (8+ caracteres) — es tu cuenta para tu membresía.', errSignup: 'no se pudo crear tu cuenta', errLogin: 'Ese correo ya tiene una cuenta — escribe su contraseña arriba para entrar y reclamar.', errJoin: 'no se pudo iniciar la unión',
      joinedH: '🎉 ¡Ya estás dentro!', joinedBody: 'Tu membresía HomeCare está activa y tu primer mes va por nuestra cuenta. El precio de miembro ya aplica en tus órdenes — ¡bienvenido!',
      openApp: 'Abrir la app', alreadyH: 'Ya eres miembro ✓', alreadyBody: 'Esta cuenta ya tiene una membresía activa — el precio de miembro ya es tuyo. No necesitas unirte dos veces.',
      expiredH: 'Esta invitación venció', expiredBody: 'Las invitaciones personales duran 7 días. Manda un texto o llama al (707) 862-3773 y el Equipo te manda una nueva.',
      goneH: 'Esta invitación ya no está disponible', goneBody: 'Puede haber sido reemplazada por una más nueva. Manda un texto o llama al (707) 862-3773 y el Equipo lo resuelve.',
      cancelledNote: 'El pago fue cancelado — no se hizo ningún cargo. Tu invitación sigue aquí para cuando quieras.',
      questions: '¿Preguntas? Manda un texto o llama al (707) 862-3773.'
    }
  };
  const S = JI[initLang];
  const status = inviteStatusOf(inv);
  const loggedIn = !!user;
  const isMember = !!(user && user.role === 'customer' && membershipPlanOf(user).status === 'active');
  const firstName = escMail(String(inv.name || '').split(' ')[0] || '');
  const langBtn = (l, lbl) => '<button type="button" data-lang-btn="' + l + '" style="background:' + (initLang === l ? '#e42535' : 'transparent') + ';color:#fff;border:1px solid #555;border-radius:999px;padding:3px 12px;font-size:12px;font-weight:700;cursor:pointer">' + lbl + '</button>';
  const head = '<!doctype html><html lang="' + initLang + '"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + S.titleInvite + ' — General Handyman Solutions</title>'
    + '<style>html,body{background:#0a0a0c}</style><body style="font-family:system-ui,sans-serif;max-width:640px;margin:0 auto;padding:20px;color:#e8e8ea;background:#0a0a0c">'
    + '<div style="background:#0b0b0b;color:#fff;padding:16px 20px;border-radius:20px 20px 0 0;display:flex;justify-content:space-between;align-items:flex-start;gap:10px"><div><div style="font-size:19px;font-weight:bold">General Handyman Solutions</div><div style="color:#e42535;font-size:13px">Fairfield • Vacaville • Vallejo • Solano County</div></div>'
    + '<div style="white-space:nowrap;padding-top:2px">' + langBtn('en', 'EN') + ' ' + langBtn('es', 'ES') + '</div></div>'
    + '<div style="background:#17171b;border:1px solid #2a2a31;border-top:0;border-radius:0 0 20px 20px;padding:18px 20px">';
  const foot = '<p style="color:#a49d93;font-size:13px" data-i18n="questions">' + S.questions + '</p></div>'
    + '<script>var I18N=' + JSON.stringify(JI) + ';var LANG=' + JSON.stringify(initLang) + ';'
    + 'function T(k){ return (I18N[LANG] && I18N[LANG][k]) || I18N.en[k] || k; }'
    + 'function setLang(l){ if(!I18N[l]) return; LANG=l; try{ localStorage.setItem("ghsCartLang", l); }catch(e){}'
    + ' document.documentElement.lang=l;'
    + ' document.querySelectorAll("[data-i18n]").forEach(function(n){ var v=T(n.getAttribute("data-i18n")); if(v) n.innerHTML=v; });'
    + ' document.querySelectorAll("[data-i18n-ph]").forEach(function(n){ var v=T(n.getAttribute("data-i18n-ph")); if(v) n.setAttribute("placeholder", v); });'
    + ' document.querySelectorAll("[data-lang-btn]").forEach(function(b){ b.style.background = b.getAttribute("data-lang-btn")===l ? "#e42535" : "transparent"; }); }'
    + 'document.querySelectorAll("[data-lang-btn]").forEach(function(b){ b.addEventListener("click", function(){ setLang(b.getAttribute("data-lang-btn")); }); });'
    + 'try{ var sv=localStorage.getItem("ghsCartLang"); if(sv && sv!==LANG && I18N[sv]) setLang(sv); }catch(e){}'
    + '</scr' + 'ipt></body>';
  if (status === 'accepted') {
    return head + '<h2 style="margin-top:0;color:#2fbf71" data-i18n="joinedH">' + S.joinedH + '</h2><p data-i18n="joinedBody">' + S.joinedBody + '</p>'
      + '<p><a href="/" style="background:#e42535;color:#fff;padding:14px 26px;border-radius:999px;text-decoration:none;font-weight:700;display:inline-block" data-i18n="openApp">' + S.openApp + '</a></p>' + foot;
  }
  if (status === 'expired') {
    return head + '<h2 style="margin-top:0" data-i18n="expiredH">' + S.expiredH + '</h2><p style="color:#a49d93" data-i18n="expiredBody">' + S.expiredBody + '</p>' + foot;
  }
  if (status === 'revoked') {
    return head + '<h2 style="margin-top:0" data-i18n="goneH">' + S.goneH + '</h2><p style="color:#a49d93" data-i18n="goneBody">' + S.goneBody + '</p>' + foot;
  }
  if (isMember) {
    return head + '<h2 style="margin-top:0;color:#2fbf71" data-i18n="alreadyH">' + S.alreadyH + '</h2><p data-i18n="alreadyBody">' + S.alreadyBody + '</p>'
      + '<p><a href="/" style="background:#e42535;color:#fff;padding:14px 26px;border-radius:999px;text-decoration:none;font-weight:700;display:inline-block" data-i18n="openApp">' + S.openApp + '</a></p>' + foot;
  }
  const input = 'width:100%;padding:11px;background:#1b1b1f;border:1px solid #33333b;color:#e8e8ea;border-radius:8px;font-size:15px;box-sizing:border-box';
  const cancelled = notice === 'cancelled' ? '<p style="background:#221a05;border:1px solid #6b5518;border-radius:8px;padding:10px 12px;font-size:14px" data-i18n="cancelledNote">' + S.cancelledNote + '</p>' : '';
  const acct = loggedIn ? '' : (
    '<h3 style="margin:18px 0 8px" data-i18n="yourInfo">' + S.yourInfo + '</h3>'
    + '<label style="font-size:13px;color:#a49d93" data-i18n="fName">' + S.fName + '</label><input id="jName" style="' + input + '" value="' + escMail(inv.name || '') + '">'
    + '<label style="font-size:13px;color:#a49d93" data-i18n="fEmail">' + S.fEmail + '</label><input id="jEmail" type="email" style="' + input + '" value="' + escMail(inv.email || '') + '">'
    + '<label style="font-size:13px;color:#a49d93" data-i18n="fPhone">' + S.fPhone + '</label><input id="jPhone" style="' + input + '" value="' + escMail(inv.phone || '') + '">'
    + '<label style="font-size:13px;color:#a49d93" data-i18n="passLabel">' + S.passLabel + '</label><input id="jPass" type="password" style="' + input + '">'
  );
  return head
    + '<h2 style="margin-top:0">🎟️ <span data-i18n="titleInvite">' + S.titleInvite + '</span></h2>'
    + cancelled
    + '<p style="font-size:16px">' + (firstName ? '<span>' + S.hi.replace('{name}', firstName) + '</span>' : '') + '<span data-i18n="intro">' + S.intro + '</span></p>'
    + '<ul style="line-height:1.75;font-size:15px;padding-left:20px"><li data-i18n="b1">' + S.b1 + '</li><li data-i18n="b2">' + S.b2 + '</li><li data-i18n="b3">' + S.b3 + '</li><li data-i18n="b4">' + S.b4 + '</li></ul>'
    + '<p style="background:#0b2013;border:1px solid #1d5c38;border-radius:8px;padding:10px 12px;font-size:14.5px" data-i18n="how">' + S.how + '</p>'
    + acct
    + '<button id="joinBtn" style="background:#e42535;color:#fff;border:0;border-radius:999px;padding:15px 26px;font-weight:700;font-size:16px;width:100%;margin-top:16px;cursor:pointer" data-i18n="joinBtn">' + S.joinBtn + '</button>'
    + '<p id="joinMsg" style="color:#ff9aa2;font-size:14px;min-height:18px"></p>'
    + '<script>var INV_ID=' + JSON.stringify(inv.id) + ';var loggedIn=' + (loggedIn ? 'true' : 'false') + ';'
    + 'function $(i){return document.getElementById(i);} function val(i){var n=$(i);return n?n.value.trim():"";}'
    + 'function jpost(u,b){return fetch(u,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b||{})}).then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d};});});}'
    + 'async function ensureAccount(){ if(loggedIn) return; var pw=$("jPass").value; if(pw.length<8) throw new Error(T("errPass"));'
    + ' var su=await fetch("/api/signup",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:val("jName"),email:val("jEmail"),password:pw,phone:val("jPhone"),role:"customer"})});'
    + ' if(su.status!==201 && su.status!==409){ var sd=await su.json().catch(function(){return{};}); throw new Error(sd.error||T("errSignup")); }'
    + ' var lr=await fetch("/api/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:val("jEmail"),password:pw})});'
    + ' if(!lr.ok) throw new Error(T("errLogin")); loggedIn=true; }'
    + '$("joinBtn").onclick=async function(){ var m=$("joinMsg"); var btn=$("joinBtn"); function fail(t){ m.textContent=t; btn.disabled=false; btn.textContent=T("joinBtn"); }'
    + ' if(!loggedIn){ if(!val("jName")) return fail(T("errName")); if(!/.+@.+\\..+/.test(val("jEmail"))) return fail(T("errEmail")); }'
    + ' btn.disabled=true; btn.textContent=T("working"); m.textContent="";'
    + ' try{ await ensureAccount(); btn.textContent=T("opening");'
    + ' var o=await jpost("/join/"+INV_ID+"/checkout",{lang:LANG});'
    + ' if(o.d && o.d.member){ location.reload(); return; }'
    + ' if(!o.ok || !o.d.url) throw new Error((o.d && o.d.error)||T("errJoin"));'
    + ' location.href=o.d.url;'
    + ' }catch(e){ fail(e.message); } };'
    + '</scr' + 'ipt>'
    + foot;
}
function normalizeCartItems(rawItems) {
  return (Array.isArray(rawItems) ? rawItems : []).slice(0, 20).map(it => {
    // v52: free-form custom lines (Gabriel: the builder could not add a
    // service that is not in the catalog, nor hourly labor at $75/hr).
    // Custom lines are validated STRICTLY — a bad one rejects the whole
    // cart with a 400 instead of being silently dropped or clamped.
    // kind 'labor' earns the HomeCare/Plus member −20% exactly like
    // catalog labor (memberUnit = round(price×0.8)); kind 'other'
    // (materials/fees) NEVER discounts — its memberUnit is the full price.
    if (it && it.custom === true) {
      const name = cleanText(it.name || it.description, 120);
      if (!name) throw new Error('a custom line needs a name');
      const rawPrice = it.price != null ? it.price : it.unitPrice;
      const price = Number(rawPrice);
      if (!Number.isFinite(price) || price < 0 || price > 100000) throw new Error('a custom line price must be a number between $0 and $100,000');
      const qty = Number(it.qty);
      if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw new Error('a custom line quantity must be a whole number from 1 to 99');
      const unitPrice = money(price);
      const kind = it.kind === 'labor' ? 'labor' : 'other';
      return { serviceId: '', custom: true, kind, name, qty, unitPrice, lineTotal: money(qty * unitPrice), memberUnit: kind === 'labor' ? money(unitPrice * 0.8) : unitPrice };
    }
    const qty = Math.max(1, Math.min(99, Math.round(Number(it && it.qty) || 1)));
    const unitPrice = clampMoney(it && it.unitPrice);
    return { serviceId: cleanText(it && it.serviceId, 60), name: cleanText(it && (it.name || it.description), 120), qty, unitPrice, lineTotal: money(qty * unitPrice), memberUnit: money(unitPrice * 0.8) };
  }).filter(it => it.name && it.qty > 0);
}
function cartTotals(items) {
  return { listTotal: money(items.reduce((s, it) => s + it.lineTotal, 0)), memberTotal: money(items.reduce((s, it) => s + money(it.qty * it.memberUnit), 0)) };
}
// v55: kill any live Checkout session a cart still points at and forget
// its ids. A session carries the amount from when it was created, so
// after an edit it must never be completable. Expiry is best-effort —
// a Stripe failure is logged and the local ids are cleared anyway;
// the return path and pay-confirm only ever honor session ids the cart
// still records, at amounts matching the cart's CURRENT totals, so a
// failure here cannot leak a stale payment through either.
async function expireCartSessions(c) {
  const ids = [c.paySessionId, c.joinSessionId].filter((v, i, a) => !!v && a.indexOf(v) === i);
  c.paySessionId = ''; c.joinSessionId = ''; c.joinPending = false; c.joinPlan = '';
  if (!ids.length || !stripeReady()) return;
  for (const sid of ids) {
    try { await stripeApi('/checkout/sessions/' + encodeURIComponent(sid) + '/expire', {}); }
    catch (e) { console.error('cart ' + c.id + ': could not expire Stripe session ' + sid + ' — ' + e.message); }
  }
}
// The 20% menu discount belongs to HomeCare / HomeCare Plus ONLY — the
// same homeCareStatus flag the checkout uses. A Yard-only member does NOT
// get cart member prices.
function cartMemberUserFor(user, email) {
  if (user && user.role === 'customer' && user.homeCareStatus === 'active') return user;
  const e = (email || '').toLowerCase();
  if (e) { const u = db.users.find(x => x.role === 'customer' && (x.email || '').toLowerCase() === e); if (u && u.homeCareStatus === 'active') return u; }
  return null;
}
// A paid cart becomes a normal menu request with every customer field the
// customer typed on the cart page. Idempotent: converting twice returns
// the same request and never duplicates the order.
// ---------- THE DEPOSIT LAW (v62 40/60 → v79 PIEZA 8 FINAL) ----------
// Gabriel's final law (2026-10-25 22:12): EVERY job books with a
// deposit and pays its balance at completion — self-serve cart orders
// included (the v78 pay-in-full cart is superseded). The deposit is
// $50 FLAT when the job total is $300 or less; above $300 it is 40% of
// the total (balance 60%). A deposit never exceeds the total itself.
// ONE helper — depositSplit — is the only place this is computed:
// admin carts, estimates and the self-serve cart checkout all use it.
// Memberships/subscriptions are NOT deposits (untouched), and the
// in-person estimate fee ($75 / member $50, credited same-day) is a
// separate charge (untouched).
const DEPOSIT_RATE = 0.4;
const DEPOSIT_FLAT_MAX_CENTS = 30000; // totals up to $300 …
const DEPOSIT_FLAT_CENTS = 5000;      // … book with a flat $50
function depositSplit(totalCents) {
  const t = Math.max(0, Math.round(Number(totalCents) || 0));
  const d = t <= DEPOSIT_FLAT_MAX_CENTS ? Math.min(DEPOSIT_FLAT_CENTS, t) : Math.round(t * DEPOSIT_RATE);
  return { depositCents: d, balanceCents: t - d };
}
// ---------- v100: CHARGE IN FULL (Gabriel's materials rule, 2026-11-09) ----------
// When a quote includes materials GHS supplies, the customer pays the
// materials IN FULL up front PLUS the deposit on the work — so a
// materials cart is built with payFull: it charges EVERYTHING today,
// no deposit split at all. cartSplit is the ONLY split an admin cart
// (db.carts) ever uses: payFull -> the whole total is the amount due
// today and the balance is $0; any other cart -> the deposit law
// above, byte-identical. Estimates and the self-serve cart checkout
// keep calling depositSplit directly — the flag lives on admin carts
// only, and a cart without it behaves exactly as before.
function cartSplit(c, totalCents) {
  const t = Math.max(0, Math.round(Number(totalCents) || 0));
  if (cartPayFull(c)) return { depositCents: t, balanceCents: 0 };
  return depositSplit(t);
}
// ---------- v115: SERVICE-LEVEL payFull (Gabriel, 2026-11-22) ----------
// The tree combos include the tree + stand that GHS buys, and Gabriel's
// rule for them is absolute: a combo is paid IN FULL at order time —
// GHS never fronts materials. The flag therefore lives on the SERVICE,
// not on the cart: ANY cart (admin-built or self-serve) containing at
// least one flagged line charges the WHOLE cart total today — the
// combo, its tree-decorating add-on and any other line in the same
// cart ride the same single charge. Every other service keeps the
// deposit law byte-identical, and the admin builder's cart-level
// payFull toggle keeps working exactly as before (cartPayFull is the
// OR of the two). dueSplitForItems is the self-serve twin of cartSplit:
// the same law, keyed on the item list instead of a cart record.
const PAYFULL_SERVICE_IDS = new Set(['tree-combo-small', 'tree-combo-medium', 'tree-combo-premium']);
function servicePayFull(serviceId) { return PAYFULL_SERVICE_IDS.has(String(serviceId || '')); }
function itemsPayFull(items) { return Array.isArray(items) && items.some(it => it && servicePayFull(it.serviceId)); }
function cartPayFull(c) { return !!(c && (c.payFull || itemsPayFull(c.items))); }
function dueSplitForItems(items, totalCents) {
  const t = Math.max(0, Math.round(Number(totalCents) || 0));
  return itemsPayFull(items) ? { depositCents: t, balanceCents: 0 } : depositSplit(t);
}
// ---------- v80 A-7: recoverable-cart store (plumbing only) ----------
// Snapshots are stored in the SPA's own cart shape ({id, q, x}) so a
// restore drops straight into localStorage 'ghsCart'. Items are priced
// through serverCartTotals first — an unpriceable line rejects the
// whole snapshot, never a guess. One live record per email: a fresh
// save replaces the snapshot AND rotates the token (the old link dies).
const RECOVERY_TTL_MS = 30 * 24 * 3600 * 1000;
function recoverableCartsOf() { if (!Array.isArray(db.recoverableCarts)) db.recoverableCarts = []; return db.recoverableCarts; }
function recoverySnapshot(items) {
  const t = serverCartTotals(items, false);
  if (!t) return null;
  return t.lines.map(l => {
    const snap = { id: l.serviceId, q: l.qty, x: (l.extras || []).map(e => e.id) };
    const xq = {};
    for (const e of (l.extras || [])) if (e.qty && e.qty > 1) xq[e.id] = e.qty;
    if (Object.keys(xq).length) snap.xq = xq;
    return snap;
  });
}
function upsertRecoverableCart(email, snap) {
  const em = String(email || '').toLowerCase();
  if (!/.+@.+\..+/.test(em) || !Array.isArray(snap) || !snap.length) return null;
  const list = recoverableCartsOf();
  const token = crypto.randomBytes(24).toString('hex');
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + RECOVERY_TTL_MS).toISOString();
  let rec = list.find(x => x.email === em && !x.consumedAt);
  if (rec) { rec.items = snap; rec.tokenHash = sha256hex(token); rec.updatedAt = now; rec.expiresAt = expiresAt; }
  else { rec = { id: id('RCV'), email: em, items: snap, tokenHash: sha256hex(token), createdAt: now, updatedAt: now, expiresAt, consumedAt: null }; list.push(rec); }
  if (list.length > 500) db.recoverableCarts = list.slice(-500);
  save();
  return { rec, token };
}
function consumeRecoverableCart(email) {
  const em = String(email || '').toLowerCase();
  if (!em) return;
  for (const rec of recoverableCartsOf()) if (rec.email === em && !rec.consumedAt) rec.consumedAt = new Date().toISOString();
}
// Recorder for a landed DEPOSIT on a request: status 'deposit' — NOT
// paid. requestIsPaid() stays false, so worker payouts and captain
// accrual keep waiting for the balance, exactly like the money rules
// require; the balance landing flips it through recordRequestPayment.
function recordRequestDeposit(r, info) {
  info = info || {};
  if (r.payment && (r.payment.status === 'paid' || r.payment.status === 'deposit')) return false;
  const dep = Math.round(Number(info.depositCents) || 0), tot = Math.round(Number(info.totalCents) || 0);
  r.payment = { status: 'deposit', kind: info.kind || 'cart-order', pi: info.pi || '', amountCents: dep, totalCents: tot, balanceCents: Math.max(0, tot - dep), at: new Date().toISOString() };
  r.messages = r.messages || [];
  r.messages.push({ from: 'team', name: 'General Handyman Solutions Team', text: 'Deposit received: ' + usd(dep / 100) + ' of ' + usd(tot / 100) + ' — your job ' + r.id + ' is booked. The balance of ' + usd(r.payment.balanceCents / 100) + ' is due when the work is done. The Team confirms your time right here.', at: new Date().toISOString() });
  if (r.customerId) notify(r.customerId, 'payment', 'Deposit received (' + usd(dep / 100) + ') on job ' + r.id + ' — booked. Balance ' + usd(r.payment.balanceCents / 100) + ' due at completion.', '#req=' + r.id);
  notifyAdmins('payment', 'DEPOSIT: ' + usd(dep / 100) + ' of ' + usd(tot / 100) + ' on order ' + r.id + ' (' + (r.customerName || r.customerEmail || 'customer') + ') — balance ' + usd(r.payment.balanceCents / 100) + ' at completion.');
  fireAutomation('payment_received', Object.assign(requestAutomationPayload(r), { paidAmount: dep / 100 }));
  return true;
}
// v79 PIEZA 8: the BALANCE of a DEPOSIT-state request lands — flips the
// request to paid IN FULL while keeping BOTH payment legs on record
// (deposit pi + balance pi), then gives any already-finished job its
// payout + captain-accrual chance, exactly like recordRequestPayment.
// The amount must equal the outstanding balanceCents to the cent.
function settleRequestBalance(r, piId, cents) {
  // v80.7 fix #8 (audit #8): a CANCELLED / refunded order's balance is
  // DEAD on this rail too — the pay-confirm twin already guarded it,
  // but the payment_intent.succeeded webhook called straight in. A
  // late balance PI (opened before the cancellation) must NOT settle:
  // alert the admins (a refund is owed) and leave the books untouched.
  if (orderBalanceDead(r)) { alertDuplicateBalance('webhook-settle', r, linkedCartForRequest(r), piId, cents); return false; }
  if (!r.payment || r.payment.status !== 'deposit') return false;
  const bal = Math.round(Number(r.payment.balanceCents) || 0);
  if (!(bal > 0) || Math.round(Number(cents) || 0) !== bal) return false;
  const old = r.payment, tot = Math.round(Number(old.totalCents) || 0), dep = Math.round(Number(old.amountCents) || 0);
  r.payment = { status: 'paid', kind: old.kind || 'menu-order', pi: old.pi || '', balancePi: piId || '', depositCents: dep, amountCents: tot, totalCents: tot, balanceCents: 0, at: old.at || new Date().toISOString(), balanceAt: new Date().toISOString() };
  r.messages = r.messages || [];
  r.messages.push({ from: 'team', name: 'General Handyman Solutions Team', text: 'Balance received: ' + usd(bal / 100) + ' — your job ' + r.id + ' is now paid in full (' + usd(tot / 100) + '). Thank you!', at: new Date().toISOString() });
  if (r.customerId) notify(r.customerId, 'payment', 'Balance received (' + usd(bal / 100) + ') on job ' + r.id + ' — paid in full.', '#req=' + r.id);
  notifyAdmins('payment', 'PAID IN FULL (balance landed): ' + usd(tot / 100) + ' total on order ' + r.id + ' (' + (r.customerName || r.customerEmail || 'customer') + ').');
  fireAutomation('payment_received', Object.assign(requestAutomationPayload(r), { paidAmount: bal / 100 }));
  maybeAskGoogleReview(r);
  // v80.5 GAP-2: seal the CART half in the same state write — a balance
  // paid in the app closes Gabriel's cart link too, so the same balance
  // can never be charged a second time through the other door.
  const lc805 = linkedCartForRequest(r);
  if (lc805) sealCartBalance(lc805, 'app', piId);
  jobTimelinePaidForRequest(r); // v81: the 'paid' event lands on the job timeline
  db.jobs.filter(x => x.requestId === r.id && x.status === 'Done — photos sent').forEach(jj => { maybePayWorkerForJob(jj); accrueCaptainOverride(jj); });
  return true;
}
function convertCartToRequest(c, payInfo) {
  payInfo = payInfo || {};
  if (c.requestId) { const ex = db.requests.find(x => x.id === c.requestId); if (ex) return ex; }
  if (c.status !== 'open') return null;
  const cust = c.customer || {};
  const email = (cust.email || '').toLowerCase();
  let customerId = null;
  if (email) { const u = db.users.find(x => x.role === 'customer' && (x.email || '').toLowerCase() === email); if (u) customerId = u.id; }
  const itemsTxt = c.items.map(it => it.name + ' ×' + it.qty).join(' + ');
  const isDeposit = Number(payInfo.depositCents) > 0 && Number(payInfo.balanceCents) > 0 && Number(payInfo.totalCents) > 0;
  const totalCents = isDeposit ? Math.round(Number(payInfo.totalCents)) : Math.round(Number(payInfo.amountCents) || 0);
  const r = { id: linkId('GHS'), customerId, customerName: cust.name || c.customerName || '', customerEmail: email, customerPhone: cust.phone || c.customerPhone || '', service: itemsTxt.slice(0, 120), description: 'Cart order ' + c.id + ' — ' + c.items.map(it => it.name + ' ×' + it.qty + ' @ ' + usd(it.unitPrice)).join('; ') + (c.note ? ' Team note: ' + c.note : ''), city: cust.city || '', address: cust.address || '', when: cust.when || '', estimateType: 'menu', membership: c.memberApplied ? 'member' : 'none', estimateDue: 0, status: 'New', quote: null, quoteNote: '', estimate: null, soldByWorkerId: c.soldByWorkerId || null, source: c.source || null, menuOrder: { cartId: c.id, items: c.items.map(it => { const o = { serviceId: it.serviceId, name: it.name, qty: it.qty, price: it.unitPrice }; if (it.custom) { o.custom = true; o.kind = it.kind; } return o; }), totals: { list: c.listTotal, member: c.memberTotal, due: totalCents / 100 } }, photos: [], messages: [{ from: 'customer', name: cust.name || 'Customer', text: isDeposit ? 'Ordered from cart ' + c.id + ' — booking deposit paid: ' + usd(Number(payInfo.depositCents) / 100) + ' of ' + usd(totalCents / 100) + '. Balance ' + usd(Number(payInfo.balanceCents) / 100) + ' due at completion.' : 'Ordered from cart ' + c.id + ' and paid in full: ' + usd(totalCents / 100) + '.', at: new Date().toISOString() }], createdAt: new Date().toISOString() };
  db.requests.push(r);
  c.status = 'paid'; c.requestId = r.id; c.paidAt = new Date().toISOString();
  if (isDeposit) {
    c.payment = { pi: payInfo.pi || '', amountCents: totalCents, depositCents: Math.round(Number(payInfo.depositCents)), balanceCents: Math.round(Number(payInfo.balanceCents)), depositPi: payInfo.pi || '', depositAt: new Date().toISOString(), balancePi: '', balanceAt: null };
    recordRequestDeposit(r, { pi: payInfo.pi, depositCents: payInfo.depositCents, totalCents, kind: 'cart-order' });
    notifyAdmins('request', 'New cart order ' + r.id + ' (cart ' + c.id + '): ' + r.service + ' — deposit ' + usd(Number(payInfo.depositCents) / 100) + ' of ' + usd(totalCents / 100) + ' from ' + (r.customerName || r.customerEmail || 'customer') + ' (balance ' + usd(Number(payInfo.balanceCents) / 100) + ' at completion).');
  } else {
    c.payment = { pi: payInfo.pi || '', amountCents: totalCents };
    // v100: a payFull cart settles through THIS same full path — its
    // stamped split is due-today = total / balance = 0, so isDeposit
    // is false by construction and the order is born paid in full.
    // Stamp the leg's PI + an explicit $0 balance on the record so
    // the twin arrivals of THIS payment (page return + session
    // webhook + PI webhook) are recognized by the existing depositPi
    // exclusions in settleCartPayment instead of tripping the v94
    // unrecorded-payment alert, and every balance door stays shut
    // (balanceCents is 0, never > 0, so no balance can ever be
    // opened, adjusted or sealed against this cart).
    if (totalCents > 0 && Math.round(Number(payInfo.depositCents) || 0) === totalCents && Math.round(Number(payInfo.balanceCents) || 0) === 0) {
      c.payment.depositPi = payInfo.pi || '';
      c.payment.balanceCents = 0;
    }
    recordRequestPayment(r, { pi: payInfo.pi, amountCents: totalCents, kind: 'cart-order' });
    notifyAdmins('request', 'New cart order ' + r.id + ' (cart ' + c.id + '): ' + r.service + ' — paid in full ' + usd(totalCents / 100) + ' from ' + (r.customerName || r.customerEmail || 'customer') + '.');
  }
  emitRequestNew(r);
  fireAutomation('new_request', requestAutomationPayload(r));
  return r;
}
// v62: the balance (60%) lands — flip the request to PAID IN FULL via
// the shared recorder (which then gives any finished job its payout +
// captain-accrual chance, same as any full payment).
function completeCartBalance(c, payInfo) {
  payInfo = payInfo || {};
  if (!c || c.status !== 'paid' || !c.payment || !(Number(c.payment.balanceCents) > 0) || c.payment.balanceAt) return false;
  // v80.5: the DEPOSIT's own PI is never a balance payment — when the
  // deposit equals the balance (a $100 total: $50/$50) its late
  // webhook must not "settle" a balance nobody paid.
  if (payInfo.pi && c.payment.depositPi && payInfo.pi === c.payment.depositPi) return false;
  const r = c.requestId ? db.requests.find(x => x.id === c.requestId) : null;
  if (!r) return false;
  // v80.5 GAP-1: the money landed but the order is dead (cancelled /
  // refunded — the session was opened before the refund disarmed the
  // cart). Do NOT record it, do NOT resurrect the order: void-seal the
  // cart and raise the duplicate alert — a refund is owed.
  if (orderBalanceDead(r)) { alertDuplicateBalance('cart-link', r, c, payInfo.pi, c.payment.balanceCents); sealCartBalance(c, 'void', payInfo.pi); if (!c.payment.balanceVoid) c.payment.balanceVoid = 'dead-order'; return false; }
  c.payment.balancePi = payInfo.pi || '';
  c.payment.balanceAt = new Date().toISOString();
  c.payment.balanceVia = 'link'; // v80.5: which door sealed it
  recordRequestPayment(r, { pi: payInfo.pi || '', amountCents: c.payment.amountCents, kind: 'cart-balance' });
  notifyAdmins('payment', 'BALANCE PAID: cart ' + c.id + ' order ' + r.id + ' is now paid in full (' + usd((Number(c.payment.amountCents) || 0) / 100) + ').');
  return true;
}
// v62: ONE settlement path for a landed cart payment (page return,
// session webhook and PI webhook all reconcile through here). The step
// is decided from the cart's own server-side state — the deposit
// expected (c.pendingDeposit, stamped at checkout) or the balance
// outstanding — never from client input.
function settleCartPayment(c, payInfo) {
  payInfo = payInfo || {};
  const cents = Math.round(Number(payInfo.amountCents) || 0);
  if (!c || !(cents > 0)) return false;
  if (c.status === 'open' && c.pendingJoin && cents === Math.round(Number(c.pendingJoin.depositCents) || 0) + Math.round(Number(c.pendingJoin.planCents) || 0)) {
    // v70: the combined join+deposit session — its amount_total is the
    // DEPOSIT plus the plan's first charge ($0 under a free-month
    // trial). Convert with the stamped split, exactly as a deposit.
    c.memberApplied = !!c.pendingJoin.memberApplied;
    const conv = convertCartToRequest(c, { pi: payInfo.pi || '', amountCents: Math.round(Number(c.pendingJoin.depositCents) || 0), totalCents: Math.round(Number(c.pendingJoin.totalCents) || 0), depositCents: Math.round(Number(c.pendingJoin.depositCents) || 0), balanceCents: Math.round(Number(c.pendingJoin.totalCents) || 0) - Math.round(Number(c.pendingJoin.depositCents) || 0) });
    if (conv) { delete c.pendingJoin; delete c.pendingDeposit; return true; }
    return false;
  }
  if (c.status === 'open' && c.pendingDeposit && cents === Math.round(Number(c.pendingDeposit.depositCents) || 0)) {
    c.memberApplied = !!c.pendingDeposit.memberApplied;
    const conv = convertCartToRequest(c, { pi: payInfo.pi || '', amountCents: cents, totalCents: c.pendingDeposit.totalCents, depositCents: c.pendingDeposit.depositCents, balanceCents: c.pendingDeposit.balanceCents });
    if (conv) { delete c.pendingDeposit; return true; }
    return false;
  }
  if (c.status === 'paid' && c.payment && c.payment.balanceAt && cents > 0 && cents === Math.round(Number(c.payment.balanceCents) || 0)) {
    // v80.5 GAP-2: a balance-sized success arriving AFTER the seal —
    // the same PI returning (page return + webhook twins) is a no-op,
    // but a DIFFERENT PI means Stripe charged the balance twice (a
    // session opened before the other rail sealed it). Alert the
    // admins — never the old silent no-op with its "paid in full" lie.
    // (The deposit's own PI is excluded: when deposit == balance —
    // a $100 total — its late webhook is not a balance event at all.)
    if (payInfo.pi && c.payment.depositPi && payInfo.pi === c.payment.depositPi) return false;
    if (!payInfo.pi || payInfo.pi !== c.payment.balancePi) alertDuplicateBalance('cart-link', c.requestId ? db.requests.find(x => x.id === c.requestId) : null, c, payInfo.pi, cents);
    return false;
  }
  if (c.status === 'paid' && c.payment && !c.payment.balanceAt && cents === Math.round(Number(c.payment.balanceCents) || 0)) {
    return completeCartBalance(c, payInfo);
  }
  if (c.status === 'open') {
    // Legacy/full-amount fallback (a session opened before v62, or a
    // total that no longer matches the deposit split): keep the old
    // behavior — the amount itself decides member vs list.
    const listCents = Math.round(c.listTotal * 100), memberCents = Math.round(c.memberTotal * 100);
    if (cents === memberCents && cents !== listCents) c.memberApplied = true;
    else if (cents === listCents && cents !== memberCents) c.memberApplied = false;
    else if (cents !== listCents && cents !== memberCents) { console.error('cart settle: session amount ' + cents + ' matches neither cart total — not converting cart ' + c.id); return false; }
    return !!convertCartToRequest(c, { pi: payInfo.pi || '', amountCents: cents });
  }
  // v94: a BOOKED cart, an unsealed balance, and a proven payment that
  // matches NOTHING above (not the balance to the cent, not a post-seal
  // twin) used to fall through to a silent `return false` — real money
  // invisible in the books. The exact-cents guard still refuses it;
  // now it also raises the unrecorded-payment alert. (The deposit's own
  // PI is excluded — v80.5 F: its late webhook is not a balance event.)
  if (c.status === 'paid' && c.payment && !c.payment.balanceAt && cents > 0 && payInfo.pi && payInfo.pi !== (c.payment.depositPi || '')) alertUnrecordedCartPayment(c, payInfo, cents);
  // v101 (BAJA-12): a SEALED balance (balanceAt set) plus a proven payment
  // of ANY other amount used to fall through silently too — real money,
  // no alert, no booking. Same treatment: alert, never book.
  if (c.status === 'paid' && c.payment && c.payment.balanceAt && cents > 0 && payInfo.pi && payInfo.pi !== (c.payment.depositPi || '') && payInfo.pi !== (c.payment.balancePi || '')) alertUnrecordedCartPayment(c, payInfo, cents);
  return false;
}
// ---------- Estimate authorization holds (added 2026-10-20, HOLD-PAYMENT-MODEL) ----------
// Gabriel's payment model: the in-person estimate fee ($75 regular / $50
// member) is AUTHORIZED (a hold) when the customer books — never charged up
// front and NEVER captured automatically anywhere in this app. After the
// customer approves the estimate, the authorization is raised to the
// approved total (incremental authorization when the card supports it,
// otherwise a second "balance" authorization). Gabriel captures the final
// amount BY HAND from the admin panel when he decides, at the amount he
// decides. Approvals and job completions never trigger a capture.
function requestHolds(r) { return Array.isArray(r && r.holds) ? r.holds : []; }
function holdsPool(r) { return requestHolds(r).filter(h => h.status === 'authorized').reduce((s, h) => s + (Number(h.authorizedCents) || 0), 0); }
function findHold(r, pi) { return requestHolds(r).find(h => h.pi === pi) || null; }
function findHoldByPi(pi) {
  if (!pi) return null;
  for (const r of db.requests) { const h = findHold(r, pi); if (h) return { request: r, hold: h }; }
  return null;
}
// The amount the customer owes in total for the approved estimate, in
// cents: estimate.total already had the appointment credit SUBTRACTED, so
// the authorization target adds it back (total + credit).
function holdTargetCents(r) { return r && r.estimate ? Math.round(((Number(r.estimate.total) || 0) + (Number(r.estimate.credit) || 0)) * 100) : 0; }
function upsertHold(r, key, pi, patch) {
  if (!Array.isArray(r.holds)) r.holds = [];
  let h = r.holds.find(x => x.key === key) || (pi ? r.holds.find(x => x.pi === pi) : null);
  const now = new Date().toISOString();
  if (!h) { h = { key: key || 'visit', pi: pi || '', sessionId: '', status: 'authorized', authorizedCents: 0, capturedCents: 0, captureBefore: null, incremental: null, createdAt: now, updatedAt: now }; r.holds.push(h); }
  Object.assign(h, patch || {});
  if (pi) h.pi = pi;
  h.updatedAt = now;
  return h;
}
// Webhook side of a completed estimate-hold checkout: file the hold on the
// request, then TRY to enrich it with the authorization expiry and the
// incremental-authorization availability. Enrichment failure must never
// fail the webhook (a fake/rotated key still leaves a usable hold record).
async function holdFromCheckoutSession(obj) {
  const md = obj.metadata || {};
  const r = db.requests.find(x => x.id === md.requestId);
  if (!r) { console.error('stripe webhook: estimate-hold session ' + obj.id + ' has no matching request'); return; }
  const pi = typeof obj.payment_intent === 'string' ? obj.payment_intent : ((obj.payment_intent && obj.payment_intent.id) || '');
  const key = md.holdKey === 'balance' ? 'balance' : 'visit';
  const authorizedCents = Math.round(Number(obj.amount_total) || 0);
  const existing = requestHolds(r).find(h => h.sessionId === obj.id) || (pi ? findHold(r, pi) : null);
  const firstTime = !existing;
  const h = upsertHold(r, key, pi, { sessionId: obj.id, status: 'authorized', authorizedCents: authorizedCents || (existing ? existing.authorizedCents : 0) });
  if (pi) {
    try {
      const full = await stripeGet('/payment_intents/' + pi + '?expand[]=latest_charge');
      const card = full && full.latest_charge && full.latest_charge.payment_method_details && full.latest_charge.payment_method_details.card;
      if (card) {
        if (card.capture_before) h.captureBefore = new Date(Number(card.capture_before) * 1000).toISOString();
        if (card.incremental_authorization && card.incremental_authorization.status) h.incremental = card.incremental_authorization.status;
        h.updatedAt = new Date().toISOString();
      }
    } catch (e) { console.error('hold enrichment failed (continuing without it):', e.message); }
  }
  if (firstTime) {
    r.messages = r.messages || [];
    r.messages.push({ from: 'team', name: 'General Handyman Solutions Team', text: key === 'balance'
      ? 'Balance authorization received: ' + usd(h.authorizedCents / 100) + ' is on hold (authorized only — NOT charged yet). The Team will confirm the final charge with you when the work is done.'
      : 'Appointment secured: we placed a ' + usd(h.authorizedCents / 100) + ' authorization HOLD on your card (authorized only — NOT charged yet). You are only charged the final amount when the work is done.', at: new Date().toISOString() });
    if (r.customerId) notify(r.customerId, 'payment', 'Authorization hold placed (' + usd(h.authorizedCents / 100) + ') on request ' + r.id + ' — not charged yet. Your appointment is secured.', '#req=' + r.id);
    notifyAdmins('payment', 'Authorization HOLD ' + usd(h.authorizedCents / 100) + ' placed on request ' + r.id + ' (' + (r.customerName || r.customerEmail || 'customer') + ') — ' + key + ' hold, PI ' + (pi || 'n/a') + '.');
  }
}
// After an estimate approval, TRY to raise the visit hold to the approved
// total. This only ever raises an AUTHORIZATION — never a capture. Any
// failure lands on r.holdSync so the admin panel and the public estimate
// page can offer the balance-authorization fallback. Never throws.
async function tryHoldIncrementAfterApproval(r) {
  try {
    const visit = requestHolds(r).find(h => h.key === 'visit' && h.status === 'authorized');
    if (!visit || !r.estimate) return;
    const target = holdTargetCents(r);
    if (!(target > 0)) return;
    if (holdsPool(r) >= target) { r.holdSync = { targetCents: target, state: 'covered', at: new Date().toISOString() }; return; }
    if (visit.incremental === 'unavailable') {
      r.holdSync = { targetCents: target, state: 'needs_balance', at: new Date().toISOString() };
      notifyAdmins('payment', 'Request ' + r.id + ' approved (' + usd(target / 100) + ') — this card cannot be incremented. Send the balance authorization from the hold panel.');
      return;
    }
    const out = await stripeApi('/payment_intents/' + visit.pi + '/increment_authorization', { amount: target });
    visit.authorizedCents = Math.round(Number(out.amount) || target);
    visit.updatedAt = new Date().toISOString();
    r.holdSync = { targetCents: target, state: 'incremented', at: new Date().toISOString() };
    r.messages = r.messages || [];
    r.messages.push({ from: 'team', name: 'General Handyman Solutions Team', text: 'Your card authorization was updated to ' + usd(target / 100) + ' (hold only — still NOT charged). You are only charged the final amount when the work is done.', at: new Date().toISOString() });
    if (r.customerId) notify(r.customerId, 'payment', 'Authorization on request ' + r.id + ' updated to ' + usd(target / 100) + ' (hold only, not charged).', '#req=' + r.id);
    notifyAdmins('payment', 'Authorization on request ' + r.id + ' incremented to ' + usd(target / 100) + '.');
  } catch (e) {
    console.error('hold increment after approval failed', r.id, e.message);
    r.holdSync = { targetCents: holdTargetCents(r), state: 'increment_failed', at: new Date().toISOString(), error: e.message };
    notifyAdmins('payment', 'Increment FAILED on request ' + r.id + ': ' + e.message + ' — use the balance authorization fallback in the hold panel.');
  }
}
// Shared by the admin button and the public estimate page: create a
// balance-authorization checkout for whatever of the approved total is not
// yet authorized. Throws plain Errors with customer-safe messages.
async function startBalanceAuthorization(r, lang) {
  const target = holdTargetCents(r);
  if (!r.estimate || !(target > 0)) throw new Error('build the estimate first — the balance is the approved total minus what is already authorized');
  const missing = target - holdsPool(r);
  if (missing <= 0) throw new Error('the authorized pool already covers the approved total');
  if (requestHolds(r).some(h => h.key === 'balance' && h.status === 'authorized')) throw new Error('a balance authorization is already active on this request');
  const s = await createCheckoutSession('estimate-hold', { id: r.customerId || '', email: r.customerEmail || '' }, { amountCents: missing, requestId: r.id, holdKey: 'balance', label: 'Balance authorization (request ' + r.id + ') — General Handyman Solutions', lang, successUrl: estimatePageLink(r) + '?hold=1&session_id={CHECKOUT_SESSION_ID}', cancelUrl: estimatePageLink(r) + '?cancelled=1' });
  r.lastHoldSessionId = s.id; // v80.21: filed by the estimate page's ?hold=1 return (or the webhook)
  save();
  return { url: s.url, amount: missing / 100 };
}
// v80.21 CHECKOUT UNO: ONE settle per money kind, shared by the
// webhook and the customer-facing return pages (invoice ?paid=1,
// estimate ?paid=1). The pages prove the session the strict cart-page
// way (the recorded session id + Stripe says paid) and then run the
// EXACT writes the webhook runs — idempotent by the state guards, so
// whichever lands first wins and the second is a no-op.
function settleInvoiceFromSession(inv, sess) {
  if (!inv || inv.status === 'paid') return false;
  // v101 (M2/M4): settle ONLY on proof — the session must be the very
  // one stamped on the invoice when its pay link was created, Stripe
  // must report it PAID, and the amount collected must equal the
  // invoice's CURRENT total + the session's tip. Editing an invoice
  // retires its stamped session (PUT handler), so an old $500 session
  // can never "pay" an invoice that now totals $800.
  if (!sess || sess.payment_status !== 'paid') return false;
  if (inv.paySessionId && sess.id !== inv.paySessionId) { notifyAdmins('payment', 'Invoice ' + inv.id + ': a checkout session (' + sess.id + ') tried to settle it but is NOT the session on record — refused. If money was taken, refund or re-send the pay link.'); return false; }
  const amount = Math.round(Number(sess.amount_total) || 0) / 100;
  const tipCents = Math.max(0, Math.round(Number(sess.metadata && sess.metadata.tipCents) || 0));
  if (Math.round(Number(sess.amount_total) || 0) !== Math.round(Number(inv.total) * 100) + tipCents) { notifyAdmins('payment', 'Invoice ' + inv.id + ' checkout amount mismatch: the session collected ' + usd(amount) + ' but the invoice totals ' + usd((Math.round(Number(inv.total) * 100) + tipCents) / 100) + ' — NOT marked paid. Review the books.'); return false; }
  inv.status = 'paid';
  inv.paidAt = new Date().toISOString();
  inv.paidAmount = amount;
  inv.paidMethod = 'stripe';
  inv.stripeSessionId = sess.id;
  inv.stripePi = sess.payment_intent || ''; // v101 (M8): lets charge.refunded find this invoice without an API round-trip
  inv.tip = tipCents / 100;
  notifyAdmins('payment', 'Invoice ' + inv.id + ' PAID online: $' + amount.toFixed(2) + (tipCents > 0 ? ' (incl. $' + (tipCents / 100).toFixed(2) + ' tip)' : '') + ' from ' + (inv.customerName || inv.customerEmail || '') + '.');
  const cust = inv.customerId && db.users.find(x => x.id === inv.customerId);
  if (cust) notify(cust.id, 'payment', 'Your invoice ' + inv.id + ' ($' + amount.toFixed(2) + ') was paid. Thank you!', '/invoice/' + inv.id);
  fireAutomation('invoice_paid', { invoice: publicInvoice(inv) });
  return true;
}
function settleEstimateFromSession(r, sess, u) {
  if (!r || r.estimatePaid) return false;
  if (!sess || sess.payment_status !== 'paid') return false; // v101 (M4): a completed-but-unpaid session settles nothing
  const amount = Math.round(Number(sess.amount_total) || 0) / 100;
  const tipCents = Math.max(0, Math.round(Number(sess.metadata && sess.metadata.tipCents) || 0));
  r.estimatePaid = { sessionId: sess.id, amount: amount, tip: tipCents / 100, at: new Date().toISOString() };
  r.messages = r.messages || [];
  r.messages.push({ from: 'team', name: 'General Handyman Solutions Team', text: 'Payment received: $' + amount.toFixed(2) + ' towards your estimate. Your appointment is secured — the Team will confirm your time here.', at: new Date().toISOString() });
  notify(r.customerId, 'payment', 'Payment received ($' + amount.toFixed(2) + ') on request ' + r.id + '. Your appointment is secured.', '#req=' + r.id);
  fireAutomation('payment_received', Object.assign(requestAutomationPayload(r), { paidAmount: amount }));
  if (u) notifyAdmins('payment', 'Payment received: $' + amount.toFixed(2) + ' from ' + u.name + ' (' + u.email + ') on request ' + r.id + '.');
  return true;
}
// v101 (M5): Stripe delivers events at-least-once — this registry is the
// delivery-level dedupe (money handlers keep their own state guards too).
function stripeEventRegistry() { if (!Array.isArray(db.stripeEventIds)) db.stripeEventIds = []; return db.stripeEventIds; }
// v123 STABILITY: the failed-webhook store. A well-signed event whose
// processing threw is kept here (id, type, raw body, error, time) so it
// is VISIBLE (system health line + GET /api/admin/stripe/webhook-failed)
// and REPLAYABLE from the admin once the cause is fixed — instead of
// dying in a 500 retry loop that gets the endpoint disabled. Capped at
// 50, oldest drop first. Recording a failure also UNMARKS the event id
// in the dedupe registry (handleStripeEvent marks it seen on entry),
// so a replay genuinely reprocesses it instead of no-oping.
function stripeFailedEvents() { if (!Array.isArray(db.stripeFailedEvents)) db.stripeFailedEvents = []; return db.stripeFailedEvents; }
let lastWebhookFailAlertAt123 = 0;
function recordFailedStripeEvent123(event, raw, message) {
  const store = stripeFailedEvents();
  const entry = { id: (event && event.id) || '', type: (event && event.type) || '', at: new Date().toISOString(), error: String(message || '').slice(0, 300), raw: String(raw || '').slice(0, 20000) };
  store.push(entry);
  if (store.length > 50) store.splice(0, store.length - 50);
  if (entry.id) { const reg = stripeEventRegistry(); const ix = reg.indexOf(entry.id); if (ix >= 0) reg.splice(ix, 1); }
  try { audit(null, 'stripe.webhook_handler_failed', entry.id, (entry.type || 'unparseable event') + ' — ' + entry.error); } catch (e) {}
  const now123 = Date.now();
  if (now123 - lastWebhookFailAlertAt123 > 3600e3) { lastWebhookFailAlertAt123 = now123; notifyAdmins('payment', '⚠️ A Stripe webhook event failed to process (' + (entry.type || 'unparseable body') + ') — Stripe was answered 200 so the endpoint stays alive, and the event was recorded for replay in the admin.'); }
}
// v101 (M4): a completed checkout session is not necessarily a PAID one.
// 'paid' = money collected; 'no_payment_required' = nothing was due
// (a free-month trial's $0 first charge). Anything else (notably
// 'unpaid', from deferred/async payment methods) must activate NOTHING.
function checkoutProvesPaid(sess) { return !!sess && (sess.payment_status === 'paid' || sess.payment_status === 'no_payment_required'); }
function refundsOf() { if (!Array.isArray(db.refundLedger)) db.refundLedger = []; return db.refundLedger; }
// v101 (M7): when an order is refunded AFTER money already went out
// (worker payout transferred, captain override accrued), the books
// record a REVERSAL DUE — a ledger entry, never an automatic clawback
// transfer (recovering pay is Gabriel's decision, case by case).
// Accrued-but-unpaid captain entries flip to 'reversed' so the Dinero
// outstanding stops counting them.
function reversalLedgerOf() { if (!Array.isArray(db.reversalLedger)) db.reversalLedger = []; return db.reversalLedger; }
function recordPayoutReversalsForRefund(r) {
  const entries = [];
  const jobs = db.jobs.filter(j => j.requestId === r.id);
  for (const j of jobs) {
    if (j.payoutTransferId) entries.push({ id: id('REV'), at: new Date().toISOString(), kind: 'worker_payout', jobId: j.id, workerId: j.assignedWorkerId || '', transferId: j.payoutTransferId, amountCents: Math.round((Number(j.payOffer) + jobSalesCommission(j)) * 100), status: 'reversal_due', requestId: r.id });
    for (const e of (db.captainLedger || [])) {
      if (e.jobId === j.id && e.status === 'accrued') { e.status = 'reversed'; e.reversedAt = new Date().toISOString(); e.reversedReason = 'order ' + r.id + ' refunded'; entries.push({ id: id('REV'), at: new Date().toISOString(), kind: 'captain_accrual', jobId: j.id, captainId: e.captainId || '', ledgerId: e.id, amountCents: Math.round(Number(e.amount) * 100), status: 'reversed', requestId: r.id }); }
    }
  }
  for (const e of entries) reversalLedgerOf().push(e);
  if (entries.length) notifyAdmins('payment', 'Order ' + r.id + ' was refunded AFTER payouts went out: ' + entries.map(e => e.kind + ' ' + usd(e.amountCents / 100)).join(' · ') + ' — reversal entries recorded in the reversal ledger. NO money was clawed back automatically.');
  return entries;
}
async function handleStripeEvent(event) {
  const type = event && event.type;
  const obj = event && event.data && event.data.object;
  if (!obj) return;
  if (event.id) { const reg = stripeEventRegistry(); if (reg.includes(event.id)) return; reg.push(event.id); if (reg.length > 1000) reg.splice(0, reg.length - 1000); } // v101 (M5)
  if (type === 'checkout.session.completed') {
    const kind = obj.metadata && obj.metadata.kind;
    // Estimate holds are filed BEFORE the user lookup: a guest checkout has
    // no app user, and the request (via session metadata) is the identity.
    if (kind === 'estimate-hold') { await holdFromCheckoutSession(obj); return; }
    // v54: public cart payments ride Checkout sessions too. Filed before
    // the user lookup (a guest cart payer may have no session user in
    // metadata); conversion is idempotent with the page-return path and
    // the payment_intent.succeeded backup below.
    if (kind === 'cart-order') {
      const c = cartsOf().find(x => x.id === (obj.metadata && obj.metadata.cartId));
      if (c && obj.payment_status === 'paid') { settleCartPayment(c, { pi: obj.payment_intent || '', amountCents: Math.round(Number(obj.amount_total) || 0) }); save(); }
      else if (!c) console.error('stripe webhook: cart-order session ' + obj.id + ' names unknown cart ' + ((obj.metadata && obj.metadata.cartId) || 'n/a') + ' — payment NOT recorded'); // v94: never a silent drop
      return;
    }
    // v70: the combined join+deposit session settles BOTH halves here:
    // activate the membership the customer picked (shared activator,
    // idempotent with the page return) and convert the cart on its
    // stamped deposit split. Invite acceptance rides along exactly as
    // in the homecare branch below.
    if (kind === 'cart-join') {
      const c = cartsOf().find(x => x.id === (obj.metadata && obj.metadata.cartId));
      const uj = db.users.find(x => x.id === (obj.metadata && obj.metadata.userId));
      if (obj.payment_status === 'paid') {
        if (uj) {
          activateMembershipFromCheckout(uj, obj);
          if (obj.metadata && obj.metadata.inviteId) {
            const inv = invitesOf().find(x => x.id === obj.metadata.inviteId);
            if (inv && markInviteAccepted(inv, uj, obj)) notifyAdmins('membership', '🎟️ Invitation claimed by ' + uj.name + ' (' + uj.email + ') — first month FREE, then $29/mo.');
          }
        }
        if (c) { if (c.joinPending) c.joinPending = false; settleCartPayment(c, { pi: obj.payment_intent || '', amountCents: Math.round(Number(obj.amount_total) || 0) }); }
        save();
      }
      return;
    }
    // v80.1: the self-serve cart's HOSTED sessions (escape hatch +
    // hosted join) settle here too — filed before the user lookup
    // because the shared settle helper resolves the account itself
    // for the join activation. Idempotent with the return-confirm
    // endpoint and (pay kind) the payment_intent.succeeded branch.
    if (kind === 'cart-checkout-hosted' || kind === 'cart-checkout-join') {
      const pc = cartCheckoutsOf().find(x => x.id === (obj.metadata && obj.metadata.checkoutId));
      if (pc && obj.payment_status === 'paid') { if (settleHostedCartSession(pc, obj)) save(); }
      return;
    }
    const u = db.users.find(x => x.id === (obj.metadata && obj.metadata.userId));
    if (!u) { console.error('stripe webhook: no user for session ' + obj.id); return; }
    // v101 (M4): every branch below this line ACTIVATES something
    // (membership, estimate payment, invoice payment) — none of them may
    // run on an unpaid session. The cart branches above already gate on
    // payment_status; these now do too. If the money lands later, Stripe
    // fires the paid twin and the same branches settle it then.
    if (!checkoutProvesPaid(obj)) {
      notifyAdmins('payment', 'Stripe checkout completed WITHOUT payment (kind ' + (kind || '?') + ', session ' + obj.id + ', payment_status ' + (obj.payment_status || 'missing') + ') — nothing was activated or marked paid.');
      return;
    }
    if (kind === 'homecare') {
      activateHomeCareFromCheckout(u, obj);
      // v54: a join that started on a public page finishes its page work
      // here too (the ?joined=1 return path does the same, idempotently):
      // clear the cart's pending-join flag, and apply the member discount
      // to the estimate the customer joined from.
      if (obj.metadata && obj.metadata.cartId) {
        const c = cartsOf().find(x => x.id === obj.metadata.cartId);
        if (c && c.joinPending) { c.joinPending = false; c.joinSessionId = obj.id; }
      }
      if (obj.metadata && obj.metadata.estimateId) {
        const er = db.requests.find(x => x.id === obj.metadata.estimateId);
        if (er && er.estimate) applyEstimateMemberDiscount(er, u);
      }
      // v60: a join that started from a personal invitation marks the
      // invite accepted here too (the ?joined=1 return path on /join
      // does the same — markInviteAccepted is idempotent).
      if (obj.metadata && obj.metadata.inviteId) {
        const inv = invitesOf().find(x => x.id === obj.metadata.inviteId);
        if (inv && markInviteAccepted(inv, u, obj)) notifyAdmins('membership', '🎟️ Invitation claimed by ' + u.name + ' (' + u.email + ') — first month FREE, then $29/mo.');
      }
    } else if (kind === 'yardcare' || kind === 'homecare-plus') {
      // Plan key comes from the checkout session metadata WE set server-side
      // (never from the client). activateMembershipPlan records the plan,
      // and for Plus also flips the legacy HomeCare flag so all member
      // benefits apply. Idempotent against subscription.created ordering.
      const planKey = obj.metadata && obj.metadata.plan;
      const plan = planKey && MEMBERSHIP_PLANS[planKey];
      if (!plan || plan.kind !== kind) { console.error('stripe webhook: membership session ' + obj.id + ' has unknown plan ' + planKey); return; }
      if (obj.customer) u.stripeCustomerId = obj.customer;
      activateMembershipPlan(u, plan.key, { subscriptionId: obj.subscription || '', first: true });
      // v57: a plan join that started on the public cart page finishes
      // its page work here too (the ?joined=1 return path does the same,
      // idempotently): clear the cart's pending-join flag.
      if (obj.metadata && obj.metadata.cartId) {
        const c = cartsOf().find(x => x.id === obj.metadata.cartId);
        if (c && c.joinPending) { c.joinPending = false; c.joinSessionId = obj.id; }
      }
    } else if (kind === 'estimate' || kind === 'member-estimate') {
      const r = db.requests.find(x => x.id === (obj.metadata && obj.metadata.requestId));
      if (!settleEstimateFromSession(r, obj, u)) {
        const amount = Math.round(Number(obj.amount_total) || 0) / 100;
        notifyAdmins('payment', 'Payment received: $' + amount.toFixed(2) + ' from ' + u.name + ' (' + u.email + ')' + (r ? ' on request ' + r.id : '') + '.');
      }
    } else if (kind === 'invoice') {
      const inv = (db.invoices || []).find(x => x.id === (obj.metadata && obj.metadata.invoiceId));
      settleInvoiceFromSession(inv, obj);
    }
  } else if (type === 'checkout.session.async_payment_failed') {
    // v101 (M4): a deferred payment method failed AFTER its session
    // completed. The payment_status gate means an unpaid session never
    // activated anything; this branch keeps the books honest and undoes
    // the one remaining race (a twin path activated the membership for
    // this very subscription before the failure landed).
    const kindF = obj.metadata && obj.metadata.kind;
    const uF = db.users.find(x => x.id === (obj.metadata && obj.metadata.userId));
    notifyAdmins('payment', 'ASYNC PAYMENT FAILED on Stripe checkout session ' + obj.id + ' (kind ' + (kindF || '?') + ')' + (uF ? ' for ' + uF.name + ' (' + uF.email + ')' : '') + ' — no money was collected.');
    if (uF && obj.subscription) {
      const curF = membershipPlanOf(uF);
      if (curF.planKey && curF.subscriptionId && curF.subscriptionId === obj.subscription && (curF.status === 'active' || curF.status === 'trialing')) {
        cancelMembershipPlan(uF, curF.planKey, { subscriptionId: obj.subscription });
        notify(uF.id, 'payment', 'Your membership payment did not go through, so the membership is not active. You can join again anytime from the app.', '#memberships');
      }
    }
    save();
  } else if (type === 'customer.subscription.created') {
    // Record WHICH plan each subscription is (from its price/metadata) as
    // soon as Stripe creates it. Only an already-paid (active/trialing)
    // subscription activates benefits here; checkout.session.completed is
    // the normal activator and activateMembershipPlan is idempotent.
    const u = userForSubscription(obj);
    if (u) {
      if (obj.customer) u.stripeCustomerId = obj.customer;
      const plan = planFromSubscription(obj, membershipPlanOf(u));
      if (plan && (obj.status === 'active' || obj.status === 'trialing')) {
        activateMembershipPlan(u, plan.key, { subscriptionId: obj.id });
        if (plan.key === 'homecare' && obj.status === 'trialing') u.inviteFreeMonthUsed = true; // v74: the free month is spent as soon as the trial subscription activates
      } else {
        syncMembershipPlanFromSubscription(u, obj);
      }
    }
  } else if (type === 'customer.subscription.deleted') {
    const u = userForSubscription(obj);
    if (u) {
      const current = membershipPlanOf(u);
      const plan = planFromSubscription(obj, current) || (current.planKey ? MEMBERSHIP_PLANS[current.planKey] : MEMBERSHIP_PLANS.homecare);
      cancelMembershipPlan(u, plan.key, { subscriptionId: obj.id });
      if (plan.type === 'yard') {
        notify(u.id, 'membership', 'Your Yard Care membership has been cancelled. You can rejoin anytime from your dashboard.', '#memberships');
        notifyAdmins('membership', u.name + ' (' + u.email + ') cancelled Yard Care.');
      } else if (plan.type === 'plus') {
        notify(u.id, 'membership', 'Your HomeCare Plus membership has been cancelled. You can rejoin anytime from your dashboard.', '#memberships');
        notifyAdmins('membership', u.name + ' (' + u.email + ') cancelled HomeCare Plus.');
      } else {
        notify(u.id, 'membership', 'Your HomeCare membership has been cancelled. You can rejoin anytime from your dashboard.', '#memberships');
        notifyAdmins('membership', u.name + ' (' + u.email + ') cancelled HomeCare.');
        fireAutomation('homecare_cancelled', { user: { name: u.name, email: u.email, lang: userLangOf(u) }, appUrl: APP_URL });
      }
    }
  } else if (type === 'customer.subscription.updated') {
    const u = userForSubscription(obj);
    if (u) {
      // Keeps the recorded plan current if the subscription changes (e.g.
      // 1 yard visit upgraded to 2 in the billing portal).
      const mp = syncMembershipPlanFromSubscription(u, obj);
      if (obj.cancel_at_period_end) {
        const until = new Date(Number(obj.cancel_at) * 1000);
        const planName = mp && mp.name ? mp.name : 'HomeCare';
        notify(u.id, 'membership', planName + ' cancellation noted — your membership stays active until ' + until.toLocaleDateString('en-US') + '.', '#memberships');
      }
    }
  } else if (type === 'charge.refunded') {
    // v101 (M8): a refund issued in the Stripe dashboard used to be
    // invisible here — a refunded invoice stayed 'paid' in the books
    // forever. Now: a ledger entry always; a GHS invoice paid by the
    // refunded charge flips to 'refunded' on a FULL refund (partial
    // refunds are stamped on it); a membership charge refund is
    // ledger + admin alert (Gabriel decides the membership's fate —
    // a partial refund must never auto-cancel anyone).
    const refundedC = Math.round(Number(obj.amount_refunded) || 0);
    const totalC = Math.round(Number(obj.amount) || 0);
    const entry = { id: id('RFL'), at: new Date().toISOString(), chargeId: obj.id || '', pi: obj.payment_intent || '', amountCents: totalC, refundedCents: refundedC, scope: 'unknown', refId: '' };
    let invR = obj.payment_intent ? (db.invoices || []).find(x => x.stripePi && x.stripePi === obj.payment_intent) : null;
    if (!invR && obj.payment_intent && stripeReady()) {
      try { const piR = await stripeGet('/payment_intents/' + obj.payment_intent); const invIdR = piR && piR.metadata && piR.metadata.invoiceId; if (invIdR) invR = (db.invoices || []).find(x => x.id === invIdR) || null; } catch (e) {}
    }
    if (invR) {
      entry.scope = 'invoice'; entry.refId = invR.id;
      if (invR.status === 'paid' && refundedC > 0) {
        if (totalC > 0 && refundedC >= totalC) { invR.status = 'refunded'; invR.refundedAt = new Date().toISOString(); }
        invR.refundedCents = refundedC;
      }
      notifyAdmins('payment', 'REFUND in Stripe: invoice ' + invR.id + ' — ' + usd(refundedC / 100) + ' of ' + usd(totalC / 100) + ' refunded' + (invR.status === 'refunded' ? ' — the invoice is now marked REFUNDED in the books.' : ' (partial — invoice stays paid, refund stamped).'));
    } else {
      const uR = obj.customer ? db.users.find(x => x.stripeCustomerId === obj.customer) : null;
      if (uR) { entry.scope = 'membership'; entry.refId = uR.id; }
      notifyAdmins('payment', 'REFUND in Stripe: ' + usd(refundedC / 100) + ' of ' + usd(totalC / 100) + ' refunded on charge ' + (obj.id || '') + (uR ? ' (' + uR.name + ' — ' + uR.email + ')' : '') + ' — recorded in the refund ledger; no automatic membership change was made.');
    }
    refundsOf().push(entry);
    save();
  } else if (type === 'invoice.payment_failed') {
    // Stripe is the single source of truth: a failed subscription payment means
    // the customer loses member status until payment succeeds again.
    const u = db.users.find(x => x.stripeCustomerId === obj.customer);
    // v80.12: bookkeep the failure (when + amount_due) — until now it
    // was notify-only and vanished, so "membership payment failures
    // this month" (Dinero) had nothing to count. Records accrue from
    // this build forward.
    paymentFailuresOf().push({ id: id('PFL'), at: new Date().toISOString(), userId: u ? u.id : '', email: u ? (u.email || '') : '', amountCents: Math.max(0, Math.round(Number(obj.amount_due) || 0)), invoiceId: obj.id || '', subscriptionId: obj.subscription || '' });
    if (u) {
      const current = membershipPlanOf(u);
      if (current.planKey && current.status === 'active' && current.type !== 'homecare') {
        cancelMembershipPlan(u, current.planKey, { subscriptionId: current.subscriptionId || '' });
        notify(u.id, 'payment', 'Your ' + current.name + ' payment failed, so your membership was paused. Update your card and rejoin from your dashboard to get your benefits back.', '#memberships');
        notifyAdmins('payment', current.name + ' payment FAILED for ' + u.name + ' (' + u.email + ') — membership paused.');
      } else if (u.homeCareStatus === 'active') {
        u.homeCareStatus = 'cancelled';
        u.homeCareCancelAt = new Date().toISOString();
        setMembershipPlan(u, 'homecare', { status: 'cancelled', subscriptionId: u.stripeSubscriptionId || '', since: u.homeCareSince || null, cancelAt: u.homeCareCancelAt });
        notify(u.id, 'payment', 'Your HomeCare payment failed, so your membership was paused. Update your card and rejoin from your dashboard to get your member benefits back.', '#memberships');
        notifyAdmins('payment', 'HomeCare payment FAILED for ' + u.name + ' (' + u.email + ') — membership paused.');
        fireAutomation('homecare_cancelled', { user: { name: u.name, email: u.email, lang: userLangOf(u) }, appUrl: APP_URL });
      }
    }
    // v80.15: ONE clear email per failure event — what failed, how
    // much, and where to update the card (the pause above only
    // notified in-app and, for HomeCare, sent the cancellation
    // template, which never says "payment failed — fix your card").
    // Fires exactly where the failure is recorded: once per event.
    if (u && (u.email || '').includes('@')) fireAutomation('payment_failed', { user: { name: u.name, email: u.email, lang: userLangOf(u) }, amountCents: Math.max(0, Math.round(Number(obj.amount_due) || 0)), appUrl: APP_URL });
  } else if (type === 'invoice.payment_succeeded') {
    // Payment recovered (e.g. after a retry or a rejoin): restore member status.
    // Also the backup activator for the inline "New HomeCare member" card flow.
    const subId = obj.subscription;
    const u = db.users.find(x => x.stripeSubscriptionId === subId || x.stripeCustomerId === obj.customer);
    if (u) {
      const current = membershipPlanOf(u);
      const subMeta = (obj.subscription_details && obj.subscription_details.metadata) || {};
      const planKey = (subMeta.plan && MEMBERSHIP_PLANS[subMeta.plan]) ? subMeta.plan : (current.planKey || null);
      if (planKey && MEMBERSHIP_PLANS[planKey].type !== 'homecare') {
        // Yard / Plus subscriptions restore THEIR plan — never plain HomeCare.
        if (current.status !== 'active') activateMembershipPlan(u, planKey, { subscriptionId: subId || current.subscriptionId || '' });
      } else if (u.homeCareStatus !== 'active') {
        if (subId) u.stripeSubscriptionId = subId;
        activateHomeCare(u, false);
      }
      // v80.11: THIS is where a HomeCare free month converts — an
      // invoice that actually collected money (amount_paid > 0) is the
      // first REAL charge, so a referred member's bounty may be due.
      // $0 invoices (trial start) never award.
      // v80.12: same moment, the first-real-charge stamp for CAC.
      if (Number(obj.amount_paid) > 0) { stampFirstRealCharge(u); maybeAwardMembershipBounty(u, planKey || current.planKey || ''); maybeAwardCustomerReferralCredit(u, planKey || current.planKey || ''); }
    }
  } else if (type === 'payment_intent.amount_capturable_updated' || type === 'payment_intent.succeeded' || type === 'payment_intent.canceled' || type === 'payment_intent.payment_failed') {
    // v44 pay-in-full PIs (menu orders + admin carts): the confirm
    // endpoints record these synchronously; this webhook is the backup
    // and reconciles idempotently if a confirm call never landed.
    if (type === 'payment_intent.succeeded' && obj.metadata && (obj.metadata.kind === 'menu-order' || obj.metadata.kind === 'cart-order' || obj.metadata.kind === 'cart-checkout' || obj.metadata.kind === 'cart-checkout-hosted' || obj.metadata.kind === 'cart-link-embedded')) {
      if (obj.metadata.kind === 'menu-order' && obj.metadata.requestId) {
        const r = db.requests.find(x => x.id === obj.metadata.requestId);
        if (r) {
          if (r.payment && r.payment.status === 'deposit') settleRequestBalance(r, obj.id, Number(obj.amount_received || obj.amount) || 0);
          else if (r.payment && r.payment.status === 'paid') recordRequestPayment(r, { pi: obj.id, amountCents: Number(obj.amount_received || obj.amount) || 0, kind: 'menu-order' }); // already settled: recordRequestPayment's own v80.5 duplicate discipline decides (same-PI silent, foreign-PI alert)
          else {
            // v101 (M3): the SAME exact-amount rule the pay-confirm twin
            // enforces — a PI for any other amount settles nothing and
            // raises the alarm instead of booking phantom revenue.
            const dueC3 = r.menuOrder && r.menuOrder.totals ? Math.round(Number(r.menuOrder.totals.due) * 100) : 0;
            const gotC3 = Math.round(Number(obj.amount_received || obj.amount) || 0);
            if (dueC3 > 0 && gotC3 !== dueC3) notifyAdmins('payment', 'Menu-order payment ' + obj.id + ' arrived for ' + usd(gotC3 / 100) + ' but order ' + r.id + ' totals ' + usd(dueC3 / 100) + ' — NOT recorded. Review and refund/re-link.');
            else recordRequestPayment(r, { pi: obj.id, amountCents: gotC3, kind: 'menu-order' });
          }
        }
      } else if (obj.metadata.kind === 'cart-order' && obj.metadata.cartId) {
        const c = cartsOf().find(x => x.id === obj.metadata.cartId);
        if (c) { settleCartPayment(c, { pi: obj.id, amountCents: Number(obj.amount_received || obj.amount) || 0 }); save(); }
        else console.error('stripe webhook: cart-order PI ' + obj.id + ' names unknown cart ' + obj.metadata.cartId + ' — payment NOT recorded'); // v94: never a silent drop
      } else if ((obj.metadata.kind === 'cart-checkout' || obj.metadata.kind === 'cart-checkout-hosted') && obj.metadata.checkoutId) {
        // v78: the guest-cart order is born here when the in-app
        // confirm never landed (tab closed after paying) — the same
        // settleCartCheckout the confirm endpoint uses; idempotent.
        // v80.1: a hosted pay session's PI carries kind
        // 'cart-checkout-hosted' and reconciles through the very same
        // door (its session-webhook + confirm twins are no-ops after).
        const pc = cartCheckoutsOf().find(x => x.id === obj.metadata.checkoutId);
        if (pc && !pc.superseded) { settleCartCheckout(pc, obj); save(); }
      } else if (obj.metadata.kind === 'cart-link-embedded' && obj.metadata.checkoutId) {
        // v124: the embedded cart-page PI — the backup recorder when
        // the page's confirm call never lands (tab closed after
        // paying). Same settle the confirm endpoint uses; idempotent.
        const pc = cartCheckoutsOf().find(x => x.id === obj.metadata.checkoutId);
        if (pc && !pc.superseded) { settleCartLinkEmbedded(pc, obj); save(); }
        else if (!pc) console.error('stripe webhook: cart-link-embedded PI ' + obj.id + ' names unknown checkout ' + obj.metadata.checkoutId + ' — payment NOT recorded'); // never a silent drop
      }
      return;
    }
    // Estimate-hold lifecycle. PIs we do not track (inline HomeCare card
    // flow, older charges) are ignored silently. Idempotent: Stripe may
    // deliver any of these more than once.
    const found = findHoldByPi(obj.id);
    if (!found) return;
    const r = found.request, h = found.hold;
    if (type === 'payment_intent.amount_capturable_updated') {
      // Fires after an incremental authorization: obj.amount is the new
      // total authorized amount on the PaymentIntent.
      if (h.status === 'authorized' && Number(obj.amount) > 0) { h.authorizedCents = Math.round(Number(obj.amount)); h.updatedAt = new Date().toISOString(); }
    } else if (type === 'payment_intent.succeeded') {
      // A capture Gabriel triggered by hand just settled. Holds NEVER set
      // estimatePaid — they are their own money trail on r.holds.
      if (h.status !== 'captured') {
        h.status = 'captured';
        h.capturedCents = Math.round(Number(obj.amount_received) || 0);
        h.updatedAt = new Date().toISOString();
        r.messages = r.messages || [];
        r.messages.push({ from: 'team', name: 'General Handyman Solutions Team', text: 'Payment captured: ' + usd(h.capturedCents / 100) + ' was charged to your card for request ' + r.id + '. Thank you!', at: new Date().toISOString() });
        if (r.customerId) notify(r.customerId, 'payment', 'Payment captured (' + usd(h.capturedCents / 100) + ') on request ' + r.id + '. Thank you!', '#req=' + r.id);
        notifyAdmins('payment', 'Hold CAPTURED on request ' + r.id + ': ' + usd(h.capturedCents / 100) + ' (PI ' + h.pi + ').');
        jobTimelinePaidForRequest(r); // v81: a captured hold is landed money — the 'paid' event lands too
        db.jobs.filter(x => x.requestId === r.id && x.status === 'Done — photos sent').forEach(jj => { maybePayWorkerForJob(jj); }); sweepPendingPayouts();
      }
    } else if (type === 'payment_intent.canceled') {
      if (h.status === 'authorized') {
        const expired = h.captureBefore && new Date(h.captureBefore).getTime() <= Date.now();
        h.status = expired ? 'expired' : 'released';
        h.updatedAt = new Date().toISOString();
        notifyAdmins('payment', 'Hold ' + (expired ? 'EXPIRED' : 'RELEASED') + ' on request ' + r.id + ' (' + usd(h.authorizedCents / 100) + ', PI ' + h.pi + ') — nothing was charged for it.');
      }
    } else if (type === 'payment_intent.payment_failed') {
      notifyAdmins('payment', 'Payment FAILED on hold PI ' + h.pi + ' (request ' + r.id + ') — a charge or increment may have been declined. Check the hold panel.');
    }
  }
}
function money(v) { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0; }
function clampMoney(v) { return Math.max(0, money(v)); }
function cleanText(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 500); }
// v80.19 IDIOMA: the account's saved language preference ('es' | 'en';
// null = never chosen — every surface keeps its legacy default).
function cleanLang(v) { return (v === 'es' || v === 'en') ? v : null; }
function userLangOf(u) { return u ? cleanLang(u.lang) : null; }
function cleanDate(v) { const s = String(v == null ? '' : v).trim(); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : ''; }
// Home details (added 2026-10-21): optional customer-supplied facts about the
// home the Team will service. ZIP is NEVER required (Gabriel's call) — it
// only helps the Team plan routes. Workers never receive any of this: job
// payloads are whitelisted in publicJob and user payloads for workers go
// through pubUser of the WORKER's own record only.
const HOME_TYPES = ['house', 'townhouse', 'apartment', 'other'];
const YARD_SIZES = ['small', 'medium', 'large'];
function cleanZip(v) { return String(v == null ? '' : v).replace(/[^0-9-]/g, '').slice(0, 10); }
function cleanEnum(v, list) { const s = String(v == null ? '' : v).trim().toLowerCase(); return list.includes(s) ? s : ''; }
function homeFieldsFrom(b) {
  b = (b && typeof b === 'object') ? b : {};
  return {
    zipCode: cleanZip(b.zipCode),
    homeType: cleanEnum(b.homeType, HOME_TYPES),
    yardSize: cleanEnum(b.yardSize, YARD_SIZES),
    homeNotes: cleanText(b.homeNotes, 300)
  };
}
// Start-date preference (added 2026-10-21): a PREFERENCE only — it never
// books a visit, posts a job, or charges anything. Gabriel confirms the
// exact day with the member himself. Shape: { type:'asap'|'date', date }.
function todayInLA() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
function normalizeStartPreference(v) {
  const asap = { type: 'asap', date: null };
  if (!v || typeof v !== 'object' || v.type !== 'date') return asap;
  const s = cleanDate(v.date);
  if (!s) return asap;
  const d = new Date(s + 'T00:00:00Z');
  if (isNaN(d) || d.toISOString().slice(0, 10) !== s) return asap;
  return { type: 'date', date: s };
}
function cleanStartPreference(v) {
  const n = normalizeStartPreference(v);
  if (n.type === 'date' && n.date < todayInLA()) return { type: 'asap', date: null };
  return n;
}
// ---------- v45: typed estimate lines, option bundles, expiry ----------
// Every estimate line carries a type: 'labor' | 'material' (legacy lines
// with no type default to labor). The member discount and the ASAP
// surcharge are computed on the LABOR subtotal only — materials are a
// hard cost and always bill at full price (Gabriel's standing rule:
// "20% off labor"). An estimate may carry TWO option bundles (raw.options,
// e.g. Básico vs Completo); the top-level totals always mirror the
// SELECTED bundle and each bundle keeps its own display snapshot.
function normalizeEstItems(rawItems) {
  return (Array.isArray(rawItems) ? rawItems.slice(0, 100) : []).map(it => { // v101 (BAJA-22): line-array cap (was unbounded)
    const qty = Math.max(0, Math.min(999, Number(it && it.qty) || 0));
    const unitPrice = clampMoney(it && it.unitPrice);
    const description = cleanText(it && (it.description || it.desc || it.name), 180);
    const type = (it && it.type === 'material') ? 'material' : 'labor';
    return { description, qty, unitPrice, type, lineTotal: money(qty * unitPrice) };
  }).filter(it => it.description && it.qty > 0);
}
function estCoreTotals(items, flags) {
  const labor = money(items.filter(it => it.type !== 'material').reduce((s, it) => s + it.lineTotal, 0));
  const material = money(items.filter(it => it.type === 'material').reduce((s, it) => s + it.lineTotal, 0));
  const subtotal = money(labor + material);
  const discountAmount = money(labor * Math.max(0, Math.min(90, Number(flags && flags.discountPct) || 0)) / 100);
  // v58 (Gabriel's decided rule — the same one the menu already follows):
  // the ASAP +25% rides on the labor AFTER the member discount when member
  // pricing applies; the guest/list ASAP stays 25% of the FULL labor.
  // Materials are never part of the ASAP base. Both variants are returned
  // because an estimate carries a regular AND a member total (option
  // snapshots, join-and-save) and each must use its own labor base.
  const asapAmountList = flags && flags.asap ? money(labor * 0.25) : 0;
  const asapAmountMember = flags && flags.asap ? money((labor - money(labor * 0.2)) * 0.25) : 0;
  const asapAmount = flags && flags.memberDiscount ? asapAmountMember : asapAmountList;
  return { laborSubtotal: labor, materialSubtotal: material, subtotal, asapAmount, asapAmountList, asapAmountMember, discountAmount };
}
// Recomputes every derived number on an estimate from its selected items
// + flags, and refreshes each option bundle's display snapshot. Shared by
// the builder save, the member-discount paths and the option switch.
function settleEstimateTotals(est) {
  const t = estCoreTotals(est.items || [], est);
  est.laborSubtotal = t.laborSubtotal; est.materialSubtotal = t.materialSubtotal; est.subtotal = t.subtotal;
  est.asapAmount = t.asapAmount; est.discountAmount = t.discountAmount;
  est.asapRate = est.asap ? 0.25 : 0;
  const credit = Math.min(clampMoney(est.credit == null ? 0 : est.credit), money(est.subtotal + est.asapAmount - est.discountAmount));
  est.credit = credit;
  est.total = Math.max(0, money(est.subtotal + est.asapAmount - est.discountAmount - credit));
  est.bookingDue = est.bookingAuto ? money(depositSplit(Math.round(est.total * 100)).depositCents / 100) : Math.min(clampMoney(est.bookingDue || 0), est.total); // v62 policy: the AUTO booking amount is the 40% deposit (was the full total in v44); a hand-set bookingDue still wins
  est.balanceDue = money(est.total - est.bookingDue);
  (est.options || []).forEach(o => {
    const ot = estCoreTotals(o.items || [], est);
    o.laborSubtotal = ot.laborSubtotal; o.materialSubtotal = ot.materialSubtotal; o.subtotal = ot.subtotal; o.asapAmount = ot.asapAmountList; o.asapAmountMember = ot.asapAmountMember;
    o.listTotal = money(ot.subtotal + ot.asapAmountList);
    o.memberTotal = money(ot.laborSubtotal * 0.8 + ot.materialSubtotal + ot.asapAmountMember);
  });
  return est;
}
// Expiry rule (v45): validUntil is a YYYY-MM-DD day; the estimate is
// expired once that day has fully passed (UTC end-of-day).
function estimateIsExpired(est) {
  if (!est || !est.validUntil) return false;
  const t = Date.parse(String(est.validUntil) + 'T00:00:00Z');
  if (isNaN(t)) return false;
  return Date.now() > t + 24 * 3600 * 1000;
}
function estimateHasMaterials(est) { return !!est && (Number(est.materialSubtotal) || 0) > 0; }
function normalizeEstimate(input, request) {
  const raw = input && typeof input === 'object' ? input : {};
  const asap = !!raw.asap;
  const discountPct = Math.max(0, Math.min(90, Number(raw.discountPct) || 0));
  let options = null;
  let items;
  let selectedOption = 0;
  if (Array.isArray(raw.options) && raw.options.length >= 2) {
    options = raw.options.slice(0, 2).map((o, i) => ({ label: cleanText(o && o.label, 60) || ('Option ' + (i + 1)), items: normalizeEstItems(o && o.items) }));
    options = options.filter(o => o.items.length);
    if (options.length >= 2) {
      selectedOption = Math.max(0, Math.min(options.length - 1, Math.round(Number(raw.selectedOption) || 0)));
      items = options[selectedOption].items;
    } else { options = null; items = normalizeEstItems(raw.items); }
  } else {
    items = normalizeEstItems(raw.items);
  }
  if (!items.length && typeof raw.total === 'number') {
    const total = clampMoney(raw.total);
    items.push({ description: 'Labor', qty: 1, unitPrice: total, type: 'labor', lineTotal: total });
    if (options) { options[selectedOption].items = items; }
  }
  const subtotal0 = money(items.reduce((sum, it) => sum + it.lineTotal, 0));
  const defaultCredit = request && request.estimateType === 'inperson' ? (Number(request.estimateDue) || 0) : 0;
  const credit = Math.min(clampMoney(raw.credit == null ? defaultCredit : raw.credit), subtotal0);
  const vu = typeof raw.validUntil === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.validUntil) ? raw.validUntil : '';
  const photos = (Array.isArray(raw.photos) ? raw.photos : []).filter(isPhotoDataUrl).slice(0, 6);
  // v44 (pay in full): the amount due to book defaults to the FULL total —
  // Gabriel still overrides it by hand in the builder whenever he wants.
  const est = { items, options, selectedOption, asap, discountPct, credit, memberDiscount: !!raw.memberDiscount,
    validUntil: vu, photos, sentAt: null, remindedAt: null,
    bookingAuto: raw.bookingDue == null || raw.bookingDue === '',
    bookingDue: raw.bookingDue == null || raw.bookingDue === '' ? 0 : clampMoney(raw.bookingDue),
    currency: 'USD', updatedAt: new Date().toISOString() };
  return settleEstimateTotals(est);
}
// HomeCare benefit (2026-10-10 refinement): ONLY active members get the 20% labor
// discount on jobs under $1,000. Non-members always see normal pricing. Applied
// automatically when the admin builds the estimate unless the admin set their own
// discount — the admin's manual choice always wins. v45: the 20% is taken
// on the LABOR subtotal only; materials never discount.
function applyMemberDiscount(est, request, customer) {
  const subtotal = est.subtotal || 0;
  const isMember = customer && customer.homeCareStatus === 'active';
  if (!isMember || subtotal <= 0 || subtotal >= 1000) return est;
  if (est.discountPct > 0) return est; // admin set their own discount — respect it
  est.discountPct = 20;
  est.memberDiscount = true;
  return settleEstimateTotals(est);
}
// ---------- Invoices (added 2026-10-12) ----------
// Standalone invoices for completed jobs: the admin creates a draft with line
// items, sends it by email with a Stripe payment link, and the customer pays
// online or the admin marks it paid by hand (cash/Zelle). Invoices are normal
// business invoices (labor + any parts the Team agreed to include) — the
// worker-facing copy rules do not apply to customer invoices.
const INVOICE_STATUSES = ['draft', 'sent', 'paid', 'overdue', 'cancelled'];
function normalizeInvoice(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const items = (Array.isArray(raw.items) ? raw.items.slice(0, 100) : []).map(it => { // v101 (BAJA-22)
    const qty = Math.max(0, Math.min(9999, Number(it && it.qty) || 0));
    const unitPrice = clampMoney(it && it.unitPrice);
    const description = cleanText(it && (it.description || it.desc || it.name), 180);
    return { description, qty, unitPrice, lineTotal: money(qty * unitPrice) };
  }).filter(it => it.description && it.qty > 0 && it.unitPrice >= 0);
  const subtotal = money(items.reduce((s, it) => s + it.lineTotal, 0));
  const discount = Math.min(clampMoney(raw.discount), subtotal);
  const total = money(subtotal - discount);
  return { items, subtotal, discount, total };
}
function invoicePayLink(inv) { return appBase() + '/invoice/' + inv.id; }
function publicInvoice(inv) {
  return { id: inv.id, customerName: inv.customerName || '', customerEmail: inv.customerEmail || '', emailInvalid: !!inv.emailInvalid, customerPhone: inv.customerPhone || '', jobId: inv.jobId || '', requestId: inv.requestId || '', items: inv.items || [], subtotal: inv.subtotal || 0, discount: inv.discount || 0, total: inv.total || 0, status: inv.status || 'draft', notes: inv.notes || '', dueDate: inv.dueDate || '', payLink: invoicePayLink(inv), createdAt: inv.createdAt || '', updatedAt: inv.updatedAt || null, sentAt: inv.sentAt || null, paidAt: inv.paidAt || null, paidMethod: inv.paidMethod || '', paidAmount: inv.paidAmount || 0, tip: inv.tip || 0, remindedAt: inv.remindedAt || null, reminderCount: inv.reminderCount || 0, preferredDate: inv.preferredDate || '', preferredTime: inv.preferredTime || '', scheduleNotes: inv.scheduleNotes || '', scheduleRequestedAt: inv.scheduleRequestedAt || null, confirmedDate: inv.confirmedDate || '', confirmedTime: inv.confirmedTime || '' };
}
// v80.19 IDIOMA: invoice emails resolve their language from the
// customer's account (matched by the invoice email); no account or no
// preference -> English, exactly as before.
const INV_MAIL = {
  en: { hi: 'Hi', hereIs: 'here is your invoice', from: 'from General Handyman Solutions.', desc: 'Description', qty: 'Qty', each: 'Each', line: 'Line', subtotal: 'Subtotal', discount: 'Discount', totalDue: 'Total due', dueDate: 'Due date', payNow: 'Pay', nowWord: 'now', orOpen: 'Or open this link to pay securely online:', title: 'Your invoice from General Handyman Solutions', footerQ: 'Questions about this invoice? Text or call (707) 862-3773. Thank you for your business!', customer: 'Customer', totalDueCap: 'TOTAL DUE', payLine: 'Pay securely online: ', questions: 'Questions? Text/call (707) 862-3773.',
    rIntro1: 'This is a friendly reminder that invoice', rIntro2: 'is still unpaid', rDueWord: 'due', rDisregard: 'If you already paid, please disregard this message \u2014 and thank you!', rTitlePre: 'Payment reminder \u2014 invoice ', rStill: ' still unpaid', rHeadCap: 'PAYMENT REMINDER', rFor: 'for', rIsStill: 'is still unpaid.', rSettle: 'Please settle this at your earliest convenience so we can close out your job. If something looks wrong on the invoice, just reply to this email and we will make it right.', rAlready: 'Already paid? Please disregard this message.' },
  es: { hi: 'Hola', hereIs: 'aqu\u00ed est\u00e1 tu factura', from: 'de General Handyman Solutions.', desc: 'Descripci\u00f3n', qty: 'Cant.', each: 'Cada uno', line: 'L\u00ednea', subtotal: 'Subtotal', discount: 'Descuento', totalDue: 'Total a pagar', dueDate: 'Fecha de vencimiento', payNow: 'Pagar', nowWord: 'ahora', orOpen: 'O abre este link para pagar en l\u00ednea de forma segura:', title: 'Tu factura de General Handyman Solutions', footerQ: '\u00bfPreguntas sobre esta factura? Texto o llamada (707) 862-3773. \u00a1Gracias por tu negocio!', customer: 'Cliente', totalDueCap: 'TOTAL A PAGAR', payLine: 'Paga en l\u00ednea de forma segura: ', questions: '\u00bfPreguntas? Texto/llamada (707) 862-3773.',
    rIntro1: 'Este es un recordatorio amable de que la factura', rIntro2: 'sigue sin pagar', rDueWord: 'venc\u00eda', rDisregard: 'Si ya pagaste, ignora este mensaje \u2014 \u00a1y gracias!', rTitlePre: 'Recordatorio de pago \u2014 factura ', rStill: ' sigue sin pagar', rHeadCap: 'RECORDATORIO DE PAGO', rFor: 'por', rIsStill: 'sigue sin pagar.', rSettle: 'Por favor paga cuando puedas para cerrar tu trabajo. Si algo se ve mal en la factura, responde a este correo y lo arreglamos.', rAlready: '\u00bfYa pagaste? Ignora este mensaje.' }
};
function invoiceMailLang(inv) { const em = String((inv && inv.customerEmail) || '').toLowerCase(); if (!em) return 'en'; const u = db.users.find(x => (x.email || '').toLowerCase() === em); return userLangOf(u) || 'en'; }
function invoiceRowsHtml(inv, T) {
  let rows = '';
  (inv.items || []).forEach(it => { rows += '<tr><td style="padding:6px 8px;border-bottom:1px solid #eee">' + escMail(it.description) + '</td><td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:center">' + escMail(it.qty) + '</td><td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">' + usd(it.unitPrice) + '</td><td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">' + usd(it.lineTotal) + '</td></tr>'; });
  return rows;
}
function invoiceTableHtml(inv, T) { return '<table style="border-collapse:collapse;width:100%"><tr><th style="text-align:left;padding:6px 8px">' + T.desc + '</th><th style="padding:6px 8px">' + T.qty + '</th><th style="padding:6px 8px;text-align:right">' + T.each + '</th><th style="padding:6px 8px;text-align:right">' + T.line + '</th></tr>' + invoiceRowsHtml(inv, T) + '</table>'; }
function invoiceEmailHtml(inv, lang) {
  const L = lang || invoiceMailLang(inv); const T = INV_MAIL[L] || INV_MAIL.en;
  const inner = '<p>' + T.hi + ' ' + escMail(inv.customerName || 'there') + ', ' + T.hereIs + ' <b>' + escMail(inv.id) + '</b> ' + T.from + '</p>'
    + invoiceTableHtml(inv, T)
    + '<p>' + T.subtotal + ': <b>' + usd(inv.subtotal) + '</b></p>'
    + (inv.discount > 0 ? '<p>' + T.discount + ': <b>-' + usd(inv.discount) + '</b></p>' : '')
    + '<p style="font-size:18px">' + T.totalDue + ': <b>' + usd(inv.total) + '</b></p>'
    + (inv.dueDate ? '<p>' + T.dueDate + ': <b>' + escMail(inv.dueDate) + '</b></p>' : '')
    + (inv.notes ? '<p>' + escMail(inv.notes) + '</p>' : '')
    + '<p><a href="' + invoicePayLink(inv) + '" style="background:#d92323;color:#fff;padding:12px 18px;text-decoration:none;font-weight:bold;display:inline-block">' + T.payNow + ' ' + usd(inv.total) + ' ' + T.nowWord + '</a></p>'
    + '<p style="color:#666;font-size:13px">' + T.orOpen + '<br>' + escMail(invoicePayLink(inv)) + '</p>';
  return mailShell(T.title, inner, T.footerQ, L);
}
function invoiceEmailText(inv, lang) {
  const L = lang || invoiceMailLang(inv); const T = INV_MAIL[L] || INV_MAIL.en;
  const lines = ['General Handyman Solutions \u2014 ' + (L === 'es' ? 'factura ' : 'invoice ') + inv.id, T.customer + ': ' + (inv.customerName || ''), ''];
  (inv.items || []).forEach(it => { lines.push('- ' + it.description + ' x' + it.qty + ' @ ' + usd(it.unitPrice) + ' = ' + usd(it.lineTotal)); });
  lines.push('', T.subtotal + ': ' + usd(inv.subtotal));
  if (inv.discount > 0) lines.push(T.discount + ': -' + usd(inv.discount));
  lines.push(T.totalDueCap + ': ' + usd(inv.total));
  if (inv.dueDate) lines.push(T.dueDate + ': ' + inv.dueDate);
  if (inv.notes) lines.push('', inv.notes);
  lines.push('', T.payLine + invoicePayLink(inv), T.questions);
  return lines.join('\n');
}
// Manual payment reminder email (added 2026-10-12): polite but firm. Only sent
// when the admin presses "Remind" \u2014 there is no automatic reminder schedule.
function invoiceReminderEmailHtml(inv, lang) {
  const L = lang || invoiceMailLang(inv); const T = INV_MAIL[L] || INV_MAIL.en;
  const inner = '<p>' + T.hi + ' ' + escMail(inv.customerName || 'there') + ',</p>'
    + '<p>' + T.rIntro1 + ' <b>' + escMail(inv.id) + '</b> ' + T.rFor + ' <b>' + usd(inv.total) + '</b> ' + T.rIntro2 + (inv.dueDate ? ' (' + T.rDueWord + ' <b>' + escMail(inv.dueDate) + '</b>)' : '') + '.</p>'
    + '<p>' + T.rDisregard + '</p>'
    + invoiceTableHtml(inv, T)
    + '<p>' + T.subtotal + ': <b>' + usd(inv.subtotal) + '</b></p>'
    + (inv.discount > 0 ? '<p>' + T.discount + ': <b>-' + usd(inv.discount) + '</b></p>' : '')
    + '<p style="font-size:18px">' + T.totalDue + ': <b>' + usd(inv.total) + '</b></p>'
    + '<p><a href="' + invoicePayLink(inv) + '" style="background:#d92323;color:#fff;padding:12px 18px;text-decoration:none;font-weight:bold;display:inline-block">' + T.payNow + ' ' + usd(inv.total) + ' ' + T.nowWord + '</a></p>'
    + '<p style="color:#666;font-size:13px">' + T.orOpen + '<br>' + escMail(invoicePayLink(inv)) + '</p>'
    + '<p>' + T.rSettle + '</p>';
  return mailShell(T.rTitlePre + inv.id + ' (' + usd(inv.total) + ')' + T.rStill, inner, T.footerQ, L);
}
function invoiceReminderEmailText(inv, lang) {
  const L = lang || invoiceMailLang(inv); const T = INV_MAIL[L] || INV_MAIL.en;
  const lines = ['General Handyman Solutions \u2014 ' + T.rHeadCap, (L === 'es' ? 'La factura ' : 'Invoice ') + inv.id + ' ' + T.rFor + ' ' + usd(inv.total) + ' ' + T.rIsStill, ''];
  (inv.items || []).forEach(it => { lines.push('- ' + it.description + ' x' + it.qty + ' @ ' + usd(it.unitPrice) + ' = ' + usd(it.lineTotal)); });
  lines.push('', T.totalDueCap + ': ' + usd(inv.total));
  if (inv.dueDate) lines.push(T.dueDate + ': ' + inv.dueDate);
  lines.push('', T.payLine + invoicePayLink(inv), T.rAlready + ' ' + T.questions);
  return lines.join('\n');
}
// v80.21 CHECKOUT UNO: the invoice page joins the IDIOMA rule — ONE
// language at a time, from the IV dictionary (EN/ES parity pinned in
// tests). Language resolution: ?lang= override, else the customer's
// SAVED account language (invoiceMailLang — the same source the
// invoice emails use), else English. The EN | ES switch re-renders
// server-side, like the install page.
function invoicePageHtml(inv, langOverride, notice) {
  const IV = {
    en: {
      titleInv: 'Invoice', billedTo: 'Billed to', due: 'Due', thDesc: 'Description', thQty: 'Qty', thEach: 'Each', thLine: 'Line',
      subtotal: 'Subtotal', discount: 'Discount', totalDue: 'Total due',
      statusUnpaid: 'Unpaid', statusPaid: 'Paid', statusOverdue: 'Overdue', statusCancelled: 'Cancelled', isStatus: 'This invoice is {s}.',
      tipH: 'Add a tip?', tipOpt: 'optional — thank you!', tipNone: 'No tip', tipCustom: 'Custom', tipWord: 'Tip',
      payNow: 'Pay {amt} now', opening: 'Opening secure checkout…', failed: 'failed',
      paidFull: '✅ This invoice was paid in full. Thank you!',
      cancelledNote: 'Checkout was cancelled — nothing was charged. You can pay whenever you are ready, right here on this page.',
      schedReceivedH: '📅 Scheduling request received', schedPreferred: 'Preferred:', schedConfirmed: 'Confirmed by the Team:',
      schedConfirmNote: 'The Team will confirm your final date and time shortly — this is a request, not a booking yet.',
      schedH: '📅 Schedule your job', schedIntro: 'Pick what works for you — the Team confirms the final date and time.',
      schedDate: 'Preferred date', schedTime: 'Time window', optMorning: 'Morning (8am–12pm)', optAfternoon: 'Afternoon (12pm–5pm)', optEvening: 'Evening (5pm–8pm)',
      schedNotes: 'Notes', schedNotesPh: 'Gate code, parking, anything we should know…', schedBtn: 'Request this time',
      schedPickDate: 'Pick a preferred date first.', schedSending: 'Sending…',
      questions: 'Questions? Text or call (707) 862-3773.'
    },
    es: {
      titleInv: 'Factura', billedTo: 'Facturado a', due: 'Vence', thDesc: 'Descripción', thQty: 'Cant.', thEach: 'Precio', thLine: 'Importe',
      subtotal: 'Subtotal', discount: 'Descuento', totalDue: 'Total a pagar',
      statusUnpaid: 'Sin pagar', statusPaid: 'Pagada', statusOverdue: 'Vencida', statusCancelled: 'Cancelada', isStatus: 'Esta factura está {s}.',
      tipH: '¿Agregar propina?', tipOpt: 'opcional — ¡gracias!', tipNone: 'Sin propina', tipCustom: 'Otro monto', tipWord: 'Propina',
      payNow: 'Pagar {amt} ahora', opening: 'Abriendo el pago seguro…', failed: 'falló',
      paidFull: '✅ Esta factura se pagó por completo. ¡Gracias!',
      cancelledNote: 'El pago fue cancelado — no se hizo ningún cargo. Puedes pagar cuando quieras, aquí mismo en esta página.',
      schedReceivedH: '📅 Solicitud de horario recibida', schedPreferred: 'Preferencia:', schedConfirmed: 'Confirmado por el Equipo:',
      schedConfirmNote: 'El Equipo confirma tu fecha y hora finales muy pronto — esto es una solicitud, aún no una reserva.',
      schedH: '📅 Agenda tu trabajo', schedIntro: 'Elige lo que te funcione — el Equipo confirma la fecha y la hora finales.',
      schedDate: 'Fecha preferida', schedTime: 'Horario', optMorning: 'Mañana (8am–12pm)', optAfternoon: 'Tarde (12pm–5pm)', optEvening: 'Noche (5pm–8pm)',
      schedNotes: 'Notas', schedNotesPh: 'Código de la puerta, estacionamiento, lo que debamos saber…', schedBtn: 'Pedir este horario',
      schedPickDate: 'Elige primero una fecha preferida.', schedSending: 'Enviando…',
      questions: '¿Preguntas? Manda un texto o llama al (707) 862-3773.'
    }
  };
  const initLang = (langOverride === 'es' || langOverride === 'en') ? langOverride : invoiceMailLang(inv);
  const S = IV[initLang];
  const fillS = (s, m) => String(s || '').replace(/\{(\w+)\}/g, (x, k) => (m && m[k] != null ? m[k] : x));
  const pub = publicInvoice(inv);
  const rows = (pub.items || []).map(it => '<tr><td style="padding:8px;border-bottom:1px solid #2a2a31">' + escMail(it.description) + '</td><td style="padding:8px;border-bottom:1px solid #2a2a31;text-align:center">' + escMail(it.qty) + '</td><td style="padding:8px;border-bottom:1px solid #2a2a31;text-align:right">' + usd(it.unitPrice) + '</td><td style="padding:8px;border-bottom:1px solid #2a2a31;text-align:right">' + usd(it.lineTotal) + '</td></tr>').join('');
  // Customer-facing status (added 2026-10-19): the client never sees internal
  // workflow states — draft/sent both read as "Unpaid" on the public link.
  const displayStatus = (pub.status === 'draft' || pub.status === 'sent') ? 'unpaid' : pub.status;
  const statusLabel = { unpaid: S.statusUnpaid, paid: S.statusPaid, overdue: S.statusOverdue, cancelled: S.statusCancelled }[displayStatus] || displayStatus;
  const badge = { unpaid: ['#2a0d10', '#ff9aa2'], paid: ['#0b2013', '#2fbf71'], overdue: ['#2a0d10', '#ff9aa2'], cancelled: ['#26262a', '#a49d93'] }[displayStatus] || ['#26262a', '#a49d93'];
  const payable = ['draft', 'sent', 'overdue'].includes(pub.status);
  const tipTotalCents = Math.round(pub.total * 100);
  const tipBtnStyle = 'padding:10px 16px;border:1px solid #33333b;border-radius:999px;background:#1b1b1f;color:#e8e8ea;font-weight:700;cursor:pointer;font-size:14px';
  const payBlock = payable
    ? '<div style="margin:14px 0;padding:14px;border:1px solid #2a2a31;border-radius:12px;background:#101013">'
    + '<p style="margin:0 0 10px;font-weight:700">' + S.tipH + ' <span style="font-weight:400;color:#a49d93;font-size:13px">' + S.tipOpt + '</span></p>'
    + '<div id="tipBtns" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">'
    + '<button type="button" data-tip="0" class="tipBtn" style="' + tipBtnStyle + '">' + S.tipNone + '</button>'
    + '<button type="button" data-tip="10" class="tipBtn" style="' + tipBtnStyle + '">10%</button>'
    + '<button type="button" data-tip="15" class="tipBtn" style="' + tipBtnStyle + '">15%</button>'
    + '<button type="button" data-tip="20" class="tipBtn" style="' + tipBtnStyle + '">20%</button>'
    + '<button type="button" data-tip="custom" class="tipBtn" style="' + tipBtnStyle + '">' + S.tipCustom + '</button>'
    + '</div>'
    + '<div id="tipCustomWrap" style="display:none;margin-bottom:6px"><label style="font-size:14px;color:#c9c4bc">$ <input id="tipCustom" type="number" min="0" step="0.01" placeholder="0.00" style="padding:10px;background:#1b1b1f;border:1px solid #33333b;color:#e8e8ea;border-radius:8px;width:130px;font-size:15px"></label></div>'
    + '<p id="tipLine" style="margin:0;color:#a49d93;font-size:14px"></p>'
    + '</div>'
    + '<button id="payBtn" style="background:#e42535;color:#fff;border:0;border-radius:999px;padding:14px 28px;font-weight:700;font-size:16px;cursor:pointer;width:100%">' + fillS(S.payNow, { amt: usd(pub.total) }) + '</button><p id="payMsg" style="color:#a49d93"></p>'
    + '<script>var invCents=' + tipTotalCents + ';var tipCents=0;var PAYNOW=' + jsonScript(S.payNow) + ';var TIPWORD=' + jsonScript(S.tipWord) + ';var OPENING=' + jsonScript(S.opening) + ';var FAILED=' + jsonScript(S.failed) + ';'
    + 'function fmtC(c){return \"$\"+(c/100).toFixed(2);}'
    + 'function refreshPay(){var t=document.getElementById(\"tipLine\");t.textContent=tipCents>0?(TIPWORD+\": \"+fmtC(tipCents)):\"\";document.getElementById(\"payBtn\").textContent=PAYNOW.replace(\"{amt}\",fmtC(invCents+tipCents));}'
    + 'document.querySelectorAll(\".tipBtn\").forEach(function(b){b.onclick=function(){'
    + 'document.querySelectorAll(\".tipBtn\").forEach(function(x){x.style.background=\"#1b1b1f\";x.style.color=\"#e8e8ea\";});'
    + 'b.style.background=\"#e42535\";b.style.color=\"#fff\";'
    + 'var v=b.getAttribute(\"data-tip\");'
    + 'document.getElementById(\"tipCustomWrap\").style.display=(v===\"custom\")?\"block\":\"none\";'
    + 'if(v===\"custom\"){tipCents=Math.max(0,Math.round(parseFloat(document.getElementById(\"tipCustom\").value||\"0\")*100)||0);}'
    + 'else{tipCents=Math.round(invCents*parseFloat(v)/100);}'
    + 'refreshPay();};});'
    + 'document.getElementById(\"tipCustom\").oninput=function(){tipCents=Math.max(0,Math.round(parseFloat(this.value||\"0\")*100)||0);if(tipCents>invCents)tipCents=invCents;refreshPay();};'
    + 'document.querySelector(\".tipBtn\").click();'
    + 'document.getElementById(\"payBtn\").onclick=async()=>{var m=document.getElementById(\"payMsg\");m.textContent=OPENING;try{var r=await fetch(\"/api/invoices/' + pub.id + '/pay\",{method:\"POST\",headers:{\"Content-Type\":\"application/json\"},body:JSON.stringify({tipCents:tipCents,lang:' + jsonScript(initLang) + '})});var d=await r.json();if(!r.ok)throw new Error(d.error||FAILED);location.href=d.url;}catch(e){m.textContent=e.message;}};</scr' + 'ipt>'
    : (pub.status === 'paid' ? '<p style="background:#0b2013;border:1px solid #1d5c38;border-radius:10px;padding:12px">' + S.paidFull + '</p>' : '<p style="color:#a49d93">' + fillS(S.isStatus, { s: String(statusLabel).toLowerCase() }) + '</p>');
  // Scheduling request (added 2026-10-12): shown on the paid confirmation.
  // This is a REQUEST, not a booking — Gabriel confirms the final schedule
  // himself from the admin panel.
  let schedBlock = '';
  if (pub.status === 'paid') {
    if (pub.scheduleRequestedAt) {
      schedBlock = '<div style="background:#101013;border:1px solid #2a2a31;border-radius:10px;padding:14px;margin-top:14px"><h3 style="margin-top:0">' + S.schedReceivedH + '</h3>'
        + '<p>' + S.schedPreferred + ' <b>' + escMail(pub.preferredDate || '—') + '</b> • <b>' + escMail(pub.preferredTime || '—') + '</b></p>'
        + (pub.scheduleNotes ? '<p style="color:#c9c4bc">' + escMail(pub.scheduleNotes) + '</p>' : '')
        + (pub.confirmedDate
          ? '<p style="background:#0b2013;border:1px solid #1d5c38;border-radius:8px;padding:10px">✅ <b>' + S.schedConfirmed + ' ' + escMail(pub.confirmedDate) + (pub.confirmedTime ? ' • ' + escMail(pub.confirmedTime) : '') + '</b></p>'
          : '<p style="color:#a49d93;font-size:13px">' + S.schedConfirmNote + '</p>')
        + '</div>';
    } else {
      schedBlock = '<div style="background:#101013;border:1px solid #2a2a31;border-radius:10px;padding:14px;margin-top:14px"><h3 style="margin-top:0">' + S.schedH + '</h3>'
        + '<p style="color:#a49d93;font-size:13px">' + S.schedIntro + '</p>'
        + '<label style="display:block;margin:8px 0">' + S.schedDate + '<br><input type="date" id="schedDate" style="padding:10px;background:#1b1b1f;color:#e8e8ea;color-scheme:dark;border:1px solid #33333b;border-radius:8px;width:100%;box-sizing:border-box"></label>'
        + '<label style="display:block;margin:8px 0">' + S.schedTime + '<br><select id="schedTime" style="padding:10px;background:#1b1b1f;color:#e8e8ea;color-scheme:dark;border:1px solid #33333b;border-radius:8px;width:100%"><option value="morning">' + S.optMorning + '</option><option value="afternoon">' + S.optAfternoon + '</option><option value="evening">' + S.optEvening + '</option></select></label>'
        + '<label style="display:block;margin:8px 0">' + S.schedNotes + '<br><textarea id="schedNotes" placeholder="' + S.schedNotesPh + '" style="padding:10px;background:#1b1b1f;color:#e8e8ea;border:1px solid #33333b;border-radius:8px;width:100%;box-sizing:border-box" rows="3"></textarea></label>'
        + '<button id="schedBtn" style="background:#e42535;color:#fff;border:0;border-radius:999px;padding:14px 26px;font-weight:700;font-size:16px;cursor:pointer;width:100%">' + S.schedBtn + '</button><p id="schedMsg" style="color:#a49d93"></p></div>'
        + '<script>document.getElementById("schedBtn").onclick=async()=>{var m=document.getElementById("schedMsg");var d=document.getElementById("schedDate").value;if(!d){m.textContent=' + jsonScript(S.schedPickDate) + ';return;}m.textContent=' + jsonScript(S.schedSending) + ';try{var r=await fetch("/api/invoices/' + pub.id + '/schedule",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({preferredDate:d,preferredTime:document.getElementById("schedTime").value,scheduleNotes:document.getElementById("schedNotes").value})});var j=await r.json();if(!r.ok)throw new Error(j.error||"failed");location.reload();}catch(e){m.textContent=e.message;}};</scr' + 'ipt>';
    }
  }
  const other21 = initLang === 'es' ? 'en' : 'es';
  const noticeHtml = notice === 'cancelled'
    ? '<div style="background:#221a05;border:1px solid #6b5518;border-radius:10px;padding:12px 14px;margin-bottom:14px;font-size:14.5px">' + S.cancelledNote + '</div>'
    : '';
  return '<!doctype html><html lang="' + initLang + '"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + S.titleInv + ' ' + escMail(pub.id) + ' — General Handyman Solutions</title>'
    + '<style>html,body{background:#0a0a0c}</style><body style="font-family:system-ui,sans-serif;max-width:640px;margin:0 auto;padding:20px;color:#e8e8ea;background:#0a0a0c">'
    + '<div style="background:#0b0b0b;color:#fff;padding:16px 20px;border-radius:20px 20px 0 0;display:flex;justify-content:space-between;align-items:flex-start;gap:10px"><div><div style="font-size:19px;font-weight:bold">General Handyman Solutions</div><div style="color:#e42535;font-size:13px">Fairfield \u2022 Vacaville \u2022 Vallejo \u2022 Solano County</div></div>'
    + '<div style="white-space:nowrap;padding-top:2px"><a href="?lang=' + other21 + '" style="color:#fff;border:1px solid #555;border-radius:999px;padding:3px 12px;font-size:12px;font-weight:700;text-decoration:none">' + (initLang === 'es' ? 'EN' : 'ES') + '</a></div></div>'
    + '<div style="background:#17171b;border:1px solid #2a2a31;border-top:0;border-radius:0 0 20px 20px;padding:18px 20px">'
    + noticeHtml
    + '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px"><h2 style="margin:0">' + S.titleInv + ' ' + escMail(pub.id) + '</h2><span style="background:' + badge[0] + ';color:' + badge[1] + ';border-radius:999px;padding:6px 14px;font-weight:700;font-size:13px;text-transform:uppercase">' + escMail(statusLabel) + '</span></div>'
    + '<p style="color:#a49d93">' + S.billedTo + ' <b>' + escMail(pub.customerName) + '</b>' + (pub.dueDate ? ' \u2022 ' + S.due + ' <b>' + escMail(pub.dueDate) + '</b>' : '') + '</p>'
    + '<table style="width:100%;border-collapse:collapse;font-size:14px"><tr><th style="text-align:left;padding:8px">' + S.thDesc + '</th><th style="padding:8px">' + S.thQty + '</th><th style="text-align:right;padding:8px">' + S.thEach + '</th><th style="text-align:right;padding:8px">' + S.thLine + '</th></tr>' + rows + '</table>'
    + '<p>' + S.subtotal + ': <b>' + usd(pub.subtotal) + '</b></p>'
    + (pub.discount > 0 ? '<p>' + S.discount + ': <b>-' + usd(pub.discount) + '</b></p>' : '')
    + '<p style="font-size:22px">' + S.totalDue + ': <b>' + usd(pub.total) + '</b></p>'
    + (pub.notes ? '<p style="color:#c9c4bc">' + escMail(pub.notes) + '</p>' : '')
    + payBlock
    + schedBlock
    + '<p style="color:#a49d93;font-size:13px">' + S.questions + '</p>'
    + '</div></body></html>';
}
// ---------- Public estimate approval (added 2026-10-12) ----------
// Customers review, approve, or decline an estimate from a public link — no
// account needed. The estimate id (GHS-XXXXXX) in the emailed link is the
// credential, same as invoice links.
// "Your payment" panel for the public estimate page (added 2026-10-20):
// the customer watches their authorization live — hold placed, approved
// total authorized, final charge — in plain language, no account needed.
// "Your payment" panel for the public estimate page (added 2026-10-20):
// the customer watches their authorization live — hold placed, approved
// total authorized, final charge — in plain language, no account needed.
// v45: the panel speaks the page's language (EN | ES, one at a time).
function estimatePayPanelHtml(r, lang) {
  const PP = lang === 'es' ? {
    h: 'Tu pago', visit: 'Visita del estimado', balance: 'Autorización del saldo', charged: 'Cobrado', onHold: 'En espera — aún no se cobra',
    approvedTotal: 'Total aprobado', authorizedSoFar: 'autorizado hasta ahora', finalCharge: 'Cargo final', chargedWord: 'cobrado', on: 'el',
    releasedTail: ' que no se usó se liberó de la autorización.', pending: 'Pendiente', pendingBody: 'solo se te cobra cuando el trabajo está terminado, y solo el monto final.',
    note: 'Una retención reserva el dinero pero no lo cobra. Solo se te cobra el monto final cuando el trabajo está terminado.', opening: 'Abriendo la autorización segura…', failed: 'falló', authorize: 'Autoriza el saldo de '
  } : {
    h: 'Your payment', visit: 'Estimate visit', balance: 'Balance authorization', charged: 'Charged', onHold: 'On hold — not charged yet',
    approvedTotal: 'Approved total', authorizedSoFar: 'authorized so far', finalCharge: 'Final charge', chargedWord: 'charged', on: 'on',
    releasedTail: ' that was not used was released from the authorization.', pending: 'Pending', pendingBody: 'you are charged only when the work is done, and only the final amount.',
    note: 'A hold reserves the money but does not charge it. You are only charged the final amount when the work is done.', opening: 'Opening secure authorization…', failed: 'failed', authorize: 'Authorize '
  };
  const holds = requestHolds(r);
  if (!holds.length && !r.holdSync) return '';
  const visit = holds.find(h => h.key === 'visit');
  const bal = holds.find(h => h.key === 'balance');
  const pool = holdsPool(r);
  const captured = holds.reduce((s, h) => s + (Number(h.capturedCents) || 0), 0);
  const target = holdTargetCents(r);
  const fmtD = (iso) => iso ? new Date(iso).toLocaleDateString(lang === 'es' ? 'es-US' : 'en-US') : '';
  const fmtDT = (iso) => iso ? new Date(iso).toLocaleString(lang === 'es' ? 'es-US' : 'en-US') : '';
  const holdState = (h) => h.status === 'captured' ? '<b>' + PP.charged + '</b>' : h.status === 'authorized' ? '<b>' + PP.onHold + '</b>' : '<b>' + escMail(h.status) + '</b>';
  let lines = '';
  if (visit) lines += '<p style="margin:6px 0">' + PP.visit + ' — ' + usd(visit.authorizedCents / 100) + ': ' + holdState(visit) + (visit.status === 'authorized' && visit.captureBefore ? ' <span style="color:#a49d93">(hold valid until ' + fmtD(visit.captureBefore) + ')</span>' : '') + '</p>';
  if (bal && bal.status !== 'released' && bal.status !== 'expired') lines += '<p style="margin:6px 0">' + PP.balance + ' — ' + usd(bal.authorizedCents / 100) + ': ' + holdState(bal) + '</p>';
  if (target > 0) lines += '<p style="margin:6px 0">' + PP.approvedTotal + ': <b>' + usd(target / 100) + '</b> — ' + PP.authorizedSoFar + ': <b>' + usd(Math.max(pool, captured) / 100) + '</b></p>';
  if (captured > 0) {
    const lastCap = holds.filter(h => h.status === 'captured').slice(-1)[0];
    lines += '<p style="margin:6px 0">' + PP.finalCharge + ': <b>' + usd(captured / 100) + ' ' + PP.chargedWord + '</b>' + (lastCap ? ' ' + PP.on + ' ' + fmtDT(lastCap.updatedAt) : '') + (target > captured ? ' — ' + usd((target - captured) / 100) + PP.releasedTail : '') + '</p>';
  } else if (pool > 0) {
    lines += '<p style="margin:6px 0">' + PP.finalCharge + ': <b>' + PP.pending + '</b> — ' + PP.pendingBody + '</p>';
  }
  let balanceBtn = '';
  if (r.status === 'Approved' && r.holdSync && (r.holdSync.state === 'needs_balance' || r.holdSync.state === 'increment_failed')) {
    const missing = Math.max(0, target - pool - captured);
    if (missing > 0) balanceBtn = '<p style="margin:10px 0 2px"><button id="balBtn" style="background:#e42535;color:#fff;border:0;border-radius:999px;padding:12px 22px;font-weight:700;cursor:pointer">' + PP.authorize + usd(missing / 100) + '</button> <span id="balMsg" style="color:#a49d93"></span></p>'
      + '<script>document.getElementById("balBtn").onclick=function(){var m=document.getElementById("balMsg");m.textContent=' + jsonScript(PP.opening) + ';fetch("/api/requests/' + r.id + '/hold/customer-balance",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"}).then(function(res){return res.json();}).then(function(d){if(d.url){location.href=d.url;}else{m.textContent=d.error||' + jsonScript(PP.failed) + ';}}).catch(function(e){m.textContent=e.message;});};</scr' + 'ipt>';
  }
  // Live refresh while the customer watches — skipped while the estimate
  // is still awaiting their decision so a typed reply is never wiped.
  const refresh = r.status !== 'Quoted' ? '<script>setTimeout(function(){location.reload();},30000);</scr' + 'ipt>' : '';
  return '<div style="background:#221a05;border:1px solid #6b5518;border-radius:10px;padding:14px;margin-top:14px"><h3 style="margin-top:0">' + PP.h + '</h3>' + lines
    + '<p style="color:#a49d93;font-size:13px;margin:8px 0 0">' + PP.note + '</p>' + balanceBtn + '</div>' + refresh;
}
function estimatePageLink(r) { return appBase() + '/estimate/' + r.id; }
// What this estimate costs as a HomeCare member: the 20% member discount
// on the LABOR subtotal only (materials never discount). Returns the
// estimate untouched when the member math would not improve the total
// (e.g. Gabriel set a better manual discount himself).
// v54: the member-apply body, factored so the estimate page's member-
// apply endpoint AND the join return/webhook paths apply the discount
// identically. Only ever called with a memberUser that Stripe truth
// already verified (cartMemberUserFor / an activated subscription).
// Returns true when the discount was newly applied.
function applyEstimateMemberDiscount(r, memberUser) {
  if (!r || !r.estimate || !memberUser || r.status !== 'Quoted') return false;
  const est = r.estimate;
  const variant = memberVariantOfEstimate(est);
  if (variant === est) return false;
  if (!r.customerId) r.customerId = memberUser.id;
  est.discountPct = variant.discountPct;
  est.discountAmount = variant.discountAmount;
  est.memberDiscount = true;
  settleEstimateTotals(est);
  r.quote = est.total;
  audit(memberUser, 'estimate.member_applied', r.id, 'member total ' + usd(est.total));
  r.messages = r.messages || [];
  r.messages.push({ from: 'team', name: 'General Handyman Solutions Team', text: 'HomeCare member pricing applied to this estimate — you save 20% on the labor. New total: ' + usd(est.total) + '.', at: new Date().toISOString() });
  return true;
}
function memberVariantOfEstimate(est) {
  const d = money((Number(est && est.laborSubtotal) || 0) * 0.2);
  if (!(d > 0) || (Number(est.discountAmount) || 0) >= d) return est;
  const v = Object.assign({}, est);
  v.discountPct = 20; v.discountAmount = d; v.memberDiscount = true;
  // v58: the member variant's ASAP is 25% of the member-discounted labor —
  // the stored est.asapAmount is the guest figure, computed on full labor.
  if (est.asap) v.asapAmount = money(((Number(est.laborSubtotal) || 0) - d) * 0.25);
  const credit = Number(est.credit) || 0;
  v.total = Math.max(0, money((Number(est.subtotal) || 0) + (Number(v.asapAmount) || 0) - d - credit));
  v.bookingDue = est.bookingAuto ? money(depositSplit(Math.round(v.total * 100)).depositCents / 100) : Math.min(Number(est.bookingDue) || 0, v.total); // v62: member variant of the same 40% auto deposit
  v.balanceDue = money(v.total - v.bookingDue);
  return v;
}
// ---------- Public estimate page (v45 rebuild) ----------
// Same shape as the v44 cart page: ONE language at a time (EN | ES toggle
// in the header band, localStorage-persisted, ?lang= override), the
// HomeCare join-and-save block (join right on the page through the
// existing signup -> homecare-subscribe -> confirm machinery; the
// discount then reprices LABOR only), photos Gabriel attached, a hard
// expiry, and — when the estimate carries two option bundles — the
// customer's pick between them. Item descriptions are Gabriel's quote
// data, not UI chrome.
function estimatePageHtml(r, user, langOverride, notice) {
  const e = r.estimate || {};
  const EI = {
    en: {
      titleEst: 'Estimate', forWord: 'for', thWork: 'Work', thQty: 'Qty', thEach: 'Each', thLine: 'Line',
      laborSubtotal: 'Labor subtotal', materials: 'Materials', subtotal: 'Subtotal', total: 'Total',
      asap: 'ASAP / Emergency (+25%)', memberDisc: 'HomeCare member discount', discount: 'Discount', credit: 'Appointment credit',
      dueToBook: 'Due to book:', balanceAt: 'Balance at completion:', matVarNote: 'Materials are estimated at today\'s prices. If the actual materials cost differs, your final balance is adjusted to the real cost — receipts available, never an extra labor charge.', teamNote: 'Team note:',
      validUntil: 'Valid until', expiredH: 'This estimate has expired', expiredBody: 'The price window on this estimate closed. Text or call (707) 862-3773 and the Team will send you a fresh one — usually the same day.',
      laborNote: 'Labor only — you buy materials/parts unless the Team says otherwise in writing.', materialsNote: 'Materials are included in this estimate.',
      photosH: 'Photos from the Team', optionsH: 'Choose your option', regularWord: 'Regular', memberWord: 'HomeCare member',
      questions: 'Questions? Text or call (707) 862-3773.',
      memberAppliedH: '✓ HomeCare member price applied', memberAppliedBody: 'Your 20% member savings on labor are already in this estimate.',
      joinLabel: 'Become a HomeCare member — $29/mo — and save 20% on the labor in this estimate',
      joinBody: 'Join right here and this estimate drops from {list} to {member} (you save {save} — the 20% comes off labor; materials stay at cost). First in-person estimate FREE, priority scheduling, cancel anytime. Your first month of HomeCare is FREE — then $29/mo (one free month per account). Or skip it and approve at the regular price — your choice.',
      emailLabel: 'Email for your account', passLabel: 'Create your account password (8+ characters) — or your existing account password',
      joinBtn: 'Join HomeCare — save {save}', joining: 'Joining HomeCare…',
      approveH: 'Approve this estimate?', approveBody: 'Approving creates your invoice right away — then you pay online with a card. No account needed.',
      decReasonPh: 'Optional: reason or change request…', approveBtn: 'Approve estimate', declineBtn: 'Decline / request changes',
      sending: 'Sending…', approvedOpening: 'Approved! Opening your secure payment page…', declineConfirm: 'Decline this estimate?',
      approvedH: 'Estimate approved', invoiceReadyA: 'Your invoice', invoiceReadyB: 'is ready.', invoicePaid: 'It is paid in full — thank you!',
      viewInvoice: 'View invoice', payNow: 'Pay {amt} now', invoicePrep: 'Your invoice is being prepared — the Team will send your payment link shortly.',
      declinedH: 'Estimate declined', declinedBody: 'No problem — if anything changes, just text or call (707) 862-3773 and we will rework it.',
      badgeAwaiting: 'awaiting approval', badgeExpired: 'expired',
      errPass: 'Create a password (8+ characters) — it is your account for this estimate and your membership.', errSignup: 'could not create your account',
      errLogin: 'That email already has an account — type its password above to log in and join.', errMemberFail: 'membership signup failed',
      errMemberPay: 'Your membership payment did not complete — check the card and try again.',
      joinedNote: '🎉 Your HomeCare membership is active — your member pricing is applied to this estimate.',
      cancelledNote: 'Checkout was cancelled — nothing was charged. You can join anytime from this page.',
      paidNote: '✅ Payment received — your estimate fee is paid and your appointment is secured. The Team will confirm your time.',
      holdNote: '✅ Your card was authorized — hold only, not charged. You are only charged the final amount when the work is done.',
      errEmail: 'Add a valid email for your account.'
    },
    es: {
      titleEst: 'Estimado', forWord: 'para', thWork: 'Trabajo', thQty: 'Cant.', thEach: 'Precio', thLine: 'Importe',
      laborSubtotal: 'Subtotal de mano de obra', materials: 'Materiales', subtotal: 'Subtotal', total: 'Total',
      asap: 'ASAP / Emergencia (+25%)', memberDisc: 'Descuento de miembro HomeCare', discount: 'Descuento', credit: 'Crédito de la cita',
      dueToBook: 'Para apartar:', balanceAt: 'Saldo al terminar:', matVarNote: 'Los materiales se estiman a precios de hoy. Si el costo real de los materiales varía, tu saldo final se ajusta al costo real — recibos disponibles, nunca un cargo extra de mano de obra.', teamNote: 'Nota del Equipo:',
      validUntil: 'Válido hasta el', expiredH: 'Este estimado ya venció', expiredBody: 'La ventana de precio de este estimado cerró. Manda un texto o llama al (707) 862-3773 y el Equipo te envía uno nuevo — normalmente el mismo día.',
      laborNote: 'Solo mano de obra — tú compras los materiales y piezas, a menos que el Equipo diga lo contrario por escrito.', materialsNote: 'Los materiales están incluidos en este estimado.',
      photosH: 'Fotos del Equipo', optionsH: 'Elige tu opción', regularWord: 'Normal', memberWord: 'Miembro HomeCare',
      questions: '¿Preguntas? Manda un texto o llama al (707) 862-3773.',
      memberAppliedH: '✓ Precio de miembro HomeCare aplicado', memberAppliedBody: 'Tu ahorro de miembro del 20% en mano de obra ya está aplicado en este estimado.',
      joinLabel: 'Hazte miembro de HomeCare — $29/mes — y ahorra 20% en la mano de obra de este estimado',
      joinBody: 'Únete aquí mismo y este estimado baja de {list} a {member} (ahorras {save} — el 20% sale de la mano de obra; los materiales quedan a costo). Primer estimado en persona GRATIS, prioridad al agendar, cancela cuando quieras. Tu primer mes de HomeCare es GRATIS — luego $29/mes (un mes gratis por cuenta). O sáltalo y aprueba al precio normal — tú decides.',
      emailLabel: 'Correo para tu cuenta', passLabel: 'Crea la contraseña de tu cuenta (8+ caracteres) — o la contraseña de tu cuenta existente',
      joinBtn: 'Unirme a HomeCare — ahorrar {save}', joining: 'Uniéndote a HomeCare…',
      approveH: '¿Apruebas este estimado?', approveBody: 'Al aprobar se crea tu factura al momento — luego pagas en línea con tarjeta. No necesitas cuenta.',
      decReasonPh: 'Opcional: motivo o cambio que pides…', approveBtn: 'Aprobar estimado', declineBtn: 'Rechazar / pedir cambios',
      sending: 'Enviando…', approvedOpening: '¡Aprobado! Abriendo tu página segura de pago…', declineConfirm: '¿Rechazar este estimado?',
      approvedH: 'Estimado aprobado', invoiceReadyA: 'Tu factura', invoiceReadyB: 'está lista.', invoicePaid: 'Está pagada por completo — ¡gracias!',
      viewInvoice: 'Ver factura', payNow: 'Pagar {amt} ahora', invoicePrep: 'Tu factura se está preparando — el Equipo te enviará tu enlace de pago muy pronto.',
      declinedH: 'Estimado rechazado', declinedBody: 'Sin problema — si algo cambia, manda un texto o llama al (707) 862-3773 y lo ajustamos.',
      badgeAwaiting: 'esperando aprobación', badgeExpired: 'vencido',
      errPass: 'Crea una contraseña (8+ caracteres) — es tu cuenta para este estimado y tu membresía.', errSignup: 'no se pudo crear tu cuenta',
      errLogin: 'Ese correo ya tiene una cuenta — escribe su contraseña arriba para entrar y unirte.', errMemberFail: 'la membresía no se pudo activar',
      errMemberPay: 'El pago de tu membresía no se completó — revisa la tarjeta e inténtalo de nuevo.',
      joinedNote: '🎉 Tu membresía HomeCare está activa — tu precio de miembro ya está aplicado en este estimado.',
      cancelledNote: 'El pago fue cancelado — no se hizo ningún cargo. Puedes unirte cuando quieras desde esta página.',
      paidNote: '✅ Pago recibido — la cuota de tu estimado está pagada y tu cita está apartada. El Equipo te confirma tu hora.',
      holdNote: '✅ Tu tarjeta quedó autorizada — solo retención, sin cargo. Solo se te cobra el monto final cuando el trabajo esté terminado.',
      errEmail: 'Agrega un correo válido para tu cuenta.'
    }
  };
  const initLang = (langOverride === 'es' || langOverride === 'en') ? langOverride : 'en';
  const S = EI[initLang];
  const fillS = (s, m) => String(s || '').replace(/\{(\w+)\}/g, (x, k) => (m && m[k] != null ? m[k] : x));
  const expired = r.status === 'Quoted' && estimateIsExpired(e);
  const memberUser = cartMemberUserFor(user || null, r.customerEmail || '');
  const isMember = !!memberUser || !!e.memberDiscount;
  const disp = isMember && !e.memberDiscount ? memberVariantOfEstimate(e) : e;
  const memberDisp = memberVariantOfEstimate(e);
  const joinAmounts = { list: usd(e.total), member: usd(memberDisp.total), save: usd(money((Number(e.total) || 0) - (Number(memberDisp.total) || 0))) };
  const canJoin = !isMember && money((Number(e.total) || 0) - (Number(memberDisp.total) || 0)) > 0;
  const fmtDate = (dstr) => { const t = Date.parse(String(dstr || '') + 'T00:00:00Z'); return isNaN(t) ? String(dstr || '') : new Date(t).toLocaleDateString(initLang === 'es' ? 'es-US' : 'en-US', { timeZone: 'UTC' }); };
  const langBtn = (l, lbl) => '<button type="button" data-lang-btn="' + l + '" style="background:' + (initLang === l ? '#e42535' : 'transparent') + ';color:#fff;border:1px solid #555;border-radius:999px;padding:3px 12px;font-size:12px;font-weight:700;cursor:pointer">' + lbl + '</button>';
  const head = '<!doctype html><html lang="' + initLang + '"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + S.titleEst + ' ' + escMail(r.id) + ' — General Handyman Solutions</title>'
    + '<style>html,body{background:#0a0a0c}</style><body style="font-family:system-ui,sans-serif;max-width:640px;margin:0 auto;padding:20px;color:#e8e8ea;background:#0a0a0c">'
    + '<div style="background:#0b0b0b;color:#fff;padding:16px 20px;border-radius:20px 20px 0 0;display:flex;justify-content:space-between;align-items:flex-start;gap:10px"><div><div style="font-size:19px;font-weight:bold">General Handyman Solutions</div><div style="color:#e42535;font-size:13px">Fairfield • Vacaville • Vallejo • Solano County</div></div>'
    + '<div style="white-space:nowrap;padding-top:2px">' + langBtn('en', 'EN') + ' ' + langBtn('es', 'ES') + '</div></div>'
    + '<div style="background:#17171b;border:1px solid #2a2a31;border-top:0;border-radius:0 0 20px 20px;padding:18px 20px">';
  const foot = '<p style="color:#a49d93;font-size:13px" data-i18n="questions">' + S.questions + '</p></div>'
    + '<script>var I18N=' + jsonScript(EI) + ';var LANG=' + jsonScript(initLang) + ';'
    + 'function T(k){ return (I18N[LANG] && I18N[LANG][k]) || I18N.en[k] || k; }'
    + 'function setLang(l){ if(!I18N[l]) return; LANG=l; try{ localStorage.setItem("ghsEstLang", l); }catch(e){}'
    + ' document.documentElement.lang=l;'
    + ' document.querySelectorAll("[data-i18n]").forEach(function(n){ var v=T(n.getAttribute("data-i18n")); if(v) n.innerHTML=v; });'
    + ' document.querySelectorAll("[data-i18n-ph]").forEach(function(n){ var v=T(n.getAttribute("data-i18n-ph")); if(v) n.setAttribute("placeholder", v); });'
    + ' document.querySelectorAll("[data-lang-btn]").forEach(function(b){ b.style.background = b.getAttribute("data-lang-btn")===l ? "#e42535" : "transparent"; }); }'
    + 'document.querySelectorAll("[data-lang-btn]").forEach(function(b){ b.addEventListener("click", function(){ setLang(b.getAttribute("data-lang-btn")); }); });'
    + 'try{ var sv=localStorage.getItem("ghsEstLang"); if(sv && sv!==LANG && I18N[sv]) setLang(sv); }catch(e){}'
    + '</scr' + 'ipt></body>';
  // --- items table for the SELECTED option (or the single estimate) ---
  const rowOf = (it) => '<tr><td style="padding:8px;border-bottom:1px solid #2a2a31">' + escMail(it.description) + (it.type === 'material' ? ' <span style="color:#9a968f;font-size:11px">(' + S.materials.toLowerCase() + ')</span>' : '') + '</td><td style="padding:8px;border-bottom:1px solid #2a2a31;text-align:center">' + escMail(it.qty) + '</td><td style="padding:8px;border-bottom:1px solid #2a2a31;text-align:right">' + usd(it.unitPrice) + '</td><td style="padding:8px;border-bottom:1px solid #2a2a31;text-align:right">' + usd(it.lineTotal) + '</td></tr>';
  const rows = (disp.items || []).map(rowOf).join('');
  let adj = '';
  if (disp.asapAmount > 0) adj += '<p><span data-i18n="asap">' + S.asap + '</span>: <b>' + usd(disp.asapAmount) + '</b></p>';
  if (disp.discountAmount > 0) adj += '<p>' + (disp.memberDiscount ? '<span data-i18n="memberDisc">' + S.memberDisc + '</span>' : '<span data-i18n="discount">' + S.discount + '</span>') + ' (' + escMail(disp.discountPct) + '%): <b>-' + usd(disp.discountAmount) + '</b></p>';
  if (disp.credit > 0) adj += '<p><span data-i18n="credit">' + S.credit + '</span>: <b>-' + usd(disp.credit) + '</b></p>';
  const sums = (estimateHasMaterials(disp) ? '<p><span data-i18n="laborSubtotal">' + S.laborSubtotal + '</span>: <b>' + usd(disp.laborSubtotal) + '</b> • <span data-i18n="materials">' + S.materials + '</span>: <b>' + usd(disp.materialSubtotal) + '</b></p>' : '')
    + '<p><span data-i18n="subtotal">' + S.subtotal + '</span>: <b>' + usd(disp.subtotal) + '</b></p>' + adj
    + '<p style="font-size:22px"><span data-i18n="total">' + S.total + '</span>: <b>' + usd(disp.total) + '</b></p>'
    + '<p><b data-i18n="dueToBook">' + S.dueToBook + '</b> ' + usd(disp.bookingDue) + ' • <b data-i18n="balanceAt">' + S.balanceAt + '</b> ' + usd(disp.balanceDue) + '</p>'
    + '<p style="color:#a49d93;font-size:13px" data-i18n="matVarNote">' + S.matVarNote + '</p>';
  // --- two-option picker ---
  let optionsBlock = '';
  if (Array.isArray(e.options) && e.options.length >= 2 && r.status === 'Quoted' && !expired) {
    const cards = e.options.map((o, i) => {
      const sel = i === (Number(e.selectedOption) || 0);
      return '<label style="display:block;border:2px solid ' + (sel ? '#e42535' : '#2a2a31') + ';border-radius:10px;padding:12px;margin:8px 0;cursor:pointer;background:' + (sel ? '#1c0e11' : '#1b1b1f') + '">'
        + '<input type="radio" name="estOpt" value="' + i + '" ' + (sel ? 'checked' : '') + ' onchange="pickOption(' + i + ')"> <b>' + escMail(o.label) + '</b>'
        + '<span style="float:right;text-align:right"><b>' + usd(o.listTotal) + '</b>' + (o.memberTotal < o.listTotal ? '<br><span style="color:#2fbf71;font-size:13px">' + S.memberWord + ': <b>' + usd(o.memberTotal) + '</b></span>' : '') + '</span>'
        + '<span style="display:block;color:#a49d93;font-size:13px;margin-top:4px">' + (o.items || []).map(it => escMail(it.description)).join(' • ') + '</span></label>';
    }).join('');
    optionsBlock = '<div style="margin-top:14px"><h3 style="margin-bottom:4px" data-i18n="optionsH">' + S.optionsH + '</h3>' + cards + '</div>'
      + '<script>function pickOption(i){ fetch("/estimate/' + r.id + '/option",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({index:i})}).then(function(res){ return res.json(); }).then(function(d){ if(d && d.ok) location.reload(); }).catch(function(){}); }</scr' + 'ipt>';
  }
  // --- photos Gabriel attached ---
  const photosBlock = (Array.isArray(e.photos) && e.photos.length)
    ? '<div style="margin-top:14px"><h3 style="margin-bottom:6px" data-i18n="photosH">' + S.photosH + '</h3><div style="display:flex;gap:8px;flex-wrap:wrap">' + e.photos.map(ph => '<img src="' + ph + '" alt="" style="width:31%;min-width:120px;border-radius:10px;border:1px solid #2a2a31">').join('') + '</div></div>'
    : '';
  // --- membership block ---
  let memberBlock = '';
  if (isMember) {
    memberBlock = '<div style="background:#0b2013;border:1px solid #1d5c38;border-radius:10px;padding:14px;margin-top:14px"><b data-i18n="memberAppliedH">' + S.memberAppliedH + '</b><p style="margin:6px 0 0;color:#c9c4bc;font-size:14px" data-i18n="memberAppliedBody">' + S.memberAppliedBody + '</p></div>';
  } else if (canJoin) {
    memberBlock = '<div id="joinBox" style="border:1px solid #e42535;border-radius:10px;padding:14px;margin-top:14px">'
      + '<b style="font-size:16px" data-i18n="joinLabel">' + S.joinLabel + '</b>'
      + '<p id="joinBody" style="color:#c9c4bc;font-size:14px;margin:8px 0">' + fillS(S.joinBody, joinAmounts) + '</p>'
      + '<label style="display:block;font-size:14px;color:#c9c4bc;margin:8px 0"><span data-i18n="emailLabel">' + S.emailLabel + '</span><input id="eJoinEmail" type="email" autocomplete="email" value="' + escMail(r.customerEmail || (user ? user.email : '')) + '" style="padding:10px;background:#1b1b1f;color:#e8e8ea;border:1px solid #33333b;border-radius:8px;width:100%;box-sizing:border-box;margin-top:4px"></label>'
      + ((user) ? '' : '<label style="display:block;font-size:14px;color:#c9c4bc;margin:8px 0"><span data-i18n="passLabel">' + S.passLabel + '</span><input id="eJoinPass" type="password" autocomplete="new-password" style="padding:10px;background:#1b1b1f;color:#e8e8ea;border:1px solid #33333b;border-radius:8px;width:100%;box-sizing:border-box;margin-top:4px"></label>')
      + '<button id="estJoinBtn" style="background:#e42535;color:#fff;border:0;border-radius:999px;padding:13px 24px;font-weight:700;font-size:15px;cursor:pointer;width:100%;margin-top:10px">' + fillS(S.joinBtn, joinAmounts) + '</button>'
      + '<p id="joinMsg" style="color:#a49d93;margin:6px 0 0"></p></div>'
      + '<script>var EST_ID=' + jsonScript(r.id) + ', loggedIn=' + (user ? 'true' : 'false') + ';'
      + 'function $(i){return document.getElementById(i);} function val(i){return $(i).value.trim();}'
      + 'function jpost(u,b){return fetch(u,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b||{})}).then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d};});});}'
      + 'if($("eJoinEmail")){ $("eJoinEmail").addEventListener("blur",function(){ var em=val("eJoinEmail"); if(!/.+@.+\\..+/.test(em)) return; jpost("/estimate/"+EST_ID+"/member-apply",{email:em}).then(function(o){ if(o.ok && o.d.member) location.reload(); }).catch(function(){}); }); }'
      // v54: the join rides Stripe-hosted Checkout (redirect), like the
      // invoices — no card renders on this page anymore. The account is
      // created/logged in first (same as before), the server builds the
      // subscription session, Stripe takes the card, and the customer
      // lands back here where the SERVER verifies the subscription with
      // Stripe before the member discount is applied.
      + 'async function joinNow(){'
      + ' var em=val("eJoinEmail"); if(!/.+@.+\\..+/.test(em)) throw new Error(T("errEmail"));'
      + ' if(!loggedIn){ var pw=$("eJoinPass").value; if(pw.length<8) throw new Error(T("errPass"));'
      + ' var su=await fetch("/api/signup",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:' + jsonScript(r.customerName || 'Customer') + ',email:em,password:pw,phone:' + jsonScript(r.customerPhone || '') + ',serviceAddress:' + jsonScript(r.address || '') + ',role:"customer"})});'
      + ' if(su.status!==201 && su.status!==409){ var sd=await su.json().catch(function(){return{};}); throw new Error(sd.error||T("errSignup")); }'
      + ' var lr=await fetch("/api/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:em,password:pw})});'
      + ' if(!lr.ok) throw new Error(T("errLogin")); loggedIn=true; }'
      + ' var o=await jpost("/estimate/"+EST_ID+"/join-checkout",{lang:LANG});'
      + ' if(o.ok && o.d.member){ var ap=await jpost("/estimate/"+EST_ID+"/member-apply",{email:em}); if(ap.ok && ap.d.member){ location.reload(); return; } }'
      + ' if(!o.ok || !o.d.url) throw new Error((o.d && o.d.error)||T("errMemberFail"));'
      + ' location.href=o.d.url; }'
      + '$("estJoinBtn").onclick=async function(){ var m=$("joinMsg"); var btn=$("estJoinBtn"); btn.disabled=true; btn.textContent=T("joining"); m.textContent=""; try{ await joinNow(); }catch(e){ m.textContent=e.message; btn.disabled=false; btn.textContent=' + jsonScript(fillS(S.joinBtn, joinAmounts)) + '; } };'
      + '</scr' + 'ipt>';
  }
  // --- approve / decline / status blocks ---
  const badge = expired ? '#c81e1e' : ({ Quoted: '#b26a00', Approved: '#1a7f37', Declined: '#6b6762' }[r.status] || '#6b6762');
  const badgeLabel = expired ? S.badgeExpired : (r.status === 'Quoted' ? S.badgeAwaiting : String(r.status || '').toLowerCase());
  const inv = (db.invoices || []).find(x => x.requestId === r.id);
  let actionBlock = '';
  if (expired) {
    actionBlock = '<div style="background:#2a0d10;border:1px solid #7a2027;border-radius:10px;padding:14px;margin-top:14px"><h3 style="margin-top:0;color:#ff9aa2" data-i18n="expiredH">' + S.expiredH + '</h3><p style="color:#c9c4bc" data-i18n="expiredBody">' + S.expiredBody + '</p></div>';
  } else if (r.status === 'Quoted') {
    actionBlock = '<div style="background:#101013;border:1px solid #2a2a31;border-radius:10px;padding:14px;margin-top:14px">'
      + '<h3 style="margin-top:0" data-i18n="approveH">' + S.approveH + '</h3>'
      + '<p style="color:#a49d93;font-size:13px" data-i18n="approveBody">' + S.approveBody + '</p>'
      + '<input id="decReason" data-i18n-ph="decReasonPh" placeholder="' + S.decReasonPh + '" style="width:100%;padding:10px;background:#1b1b1f;color:#e8e8ea;border:1px solid #33333b;border-radius:8px;margin-bottom:10px;box-sizing:border-box">'
      + '<div style="display:flex;gap:10px;flex-wrap:wrap"><button id="apBtn" style="background:#1a7f37;color:#fff;border:0;border-radius:999px;padding:14px 26px;font-weight:700;font-size:16px;cursor:pointer;flex:1" data-i18n="approveBtn">' + S.approveBtn + '</button>'
      + '<button id="decBtn" style="background:#1b1b1f;color:#e8e8ea;border:1px solid #33333b;border-radius:999px;padding:14px 26px;font-weight:700;font-size:16px;cursor:pointer;flex:1" data-i18n="declineBtn">' + S.declineBtn + '</button></div>'
      + '<p id="decMsg" style="color:#a49d93"></p></div>'
      + '<script>function decide(action){var m=document.getElementById("decMsg");m.textContent=T("sending");var reason=document.getElementById("decReason").value;fetch("/estimate/' + r.id + '/"+action,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({reason:reason})}).then(function(res){return res.json().then(function(d){return{ok:res.ok,d:d};});}).then(function(o){if(!o.ok)throw new Error(o.d.error||"failed");if(action==="approve"&&o.d.payUrl){m.innerHTML=T("approvedOpening");setTimeout(function(){location.href=o.d.payUrl;},1200);}else{location.reload();}}).catch(function(e){m.textContent=e.message;});}document.getElementById("apBtn").onclick=function(){decide("approve");};document.getElementById("decBtn").onclick=function(){if(confirm(T("declineConfirm")))decide("decline");};</scr' + 'ipt>';
  } else if (r.status === 'Approved') {
    actionBlock = '<div style="background:#0b2013;border:1px solid #1d5c38;border-radius:10px;padding:14px;margin-top:14px"><h3 style="margin-top:0;color:#2fbf71" data-i18n="approvedH">' + S.approvedH + '</h3>'
      + (inv
        ? '<p><span data-i18n="invoiceReadyA">' + S.invoiceReadyA + '</span> <b>' + escMail(inv.id) + '</b> (' + usd(inv.total) + ') <span data-i18n="invoiceReadyB">' + S.invoiceReadyB + '</span>' + (inv.status === 'paid' ? ' <span data-i18n="invoicePaid">' + S.invoicePaid + '</span>' : '') + '</p><p><a href="/invoice/' + escMail(inv.id) + '" style="background:#e42535;color:#fff;padding:14px 26px;border-radius:999px;text-decoration:none;font-weight:700;display:inline-block">' + (inv.status === 'paid' ? S.viewInvoice : fillS(S.payNow, { amt: usd(inv.total) })) + '</a></p>'
        : '<p data-i18n="invoicePrep">' + S.invoicePrep + '</p>')
      + '</div>';
  } else if (r.status === 'Declined') {
    actionBlock = '<div style="background:#101013;border:1px solid #2a2a31;border-radius:10px;padding:14px;margin-top:14px"><h3 style="margin-top:0" data-i18n="declinedH">' + S.declinedH + '</h3><p style="color:#a49d93" data-i18n="declinedBody">' + S.declinedBody + '</p></div>';
  }
  // v54 return banners — 'joined' renders only after the SERVER verified
  // the subscription with Stripe on the GET handler (never from flags).
  const noticeHtml = notice === 'joined'
    ? '<div style="background:#0b2013;border:1px solid #1d5c38;border-radius:10px;padding:12px 14px;margin-bottom:14px;font-size:14.5px" data-i18n="joinedNote">' + S.joinedNote + '</div>'
    : notice === 'paid'
      ? '<div style="background:#0b2013;border:1px solid #1d5c38;border-radius:10px;padding:12px 14px;margin-bottom:14px;font-size:14.5px" data-i18n="paidNote">' + S.paidNote + '</div>'
      : notice === 'hold'
        ? '<div style="background:#0b2013;border:1px solid #1d5c38;border-radius:10px;padding:12px 14px;margin-bottom:14px;font-size:14.5px" data-i18n="holdNote">' + S.holdNote + '</div>'
        : notice === 'cancelled'
          ? '<div style="background:#221a05;border:1px solid #6b5518;border-radius:10px;padding:12px 14px;margin-bottom:14px;font-size:14.5px" data-i18n="cancelledNote">' + S.cancelledNote + '</div>'
          : '';
  return head
    + noticeHtml
    + '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px"><h2 style="margin:0"><span data-i18n="titleEst">' + S.titleEst + '</span> ' + escMail(r.id) + '</h2><span style="background:' + badge + ';color:#fff;border-radius:999px;padding:6px 14px;font-weight:700;font-size:13px;text-transform:uppercase">' + escMail(badgeLabel) + '</span></div>'
    + '<p style="color:#a49d93"><b>' + escMail(r.service || '') + '</b>' + (r.city ? ' in <b>' + escMail(r.city) + '</b>' : '') + ' • <span data-i18n="forWord">' + S.forWord + '</span> <b>' + escMail(r.customerName || 'Customer') + '</b></p>'
    + (r.description ? '<p style="color:#c9c4bc">' + escMail(r.description) + '</p>' : '')
    + optionsBlock
    + '<table style="width:100%;border-collapse:collapse;font-size:14px;margin-top:10px"><tr><th style="text-align:left;padding:8px" data-i18n="thWork">' + S.thWork + '</th><th style="padding:8px" data-i18n="thQty">' + S.thQty + '</th><th style="text-align:right;padding:8px" data-i18n="thEach">' + S.thEach + '</th><th style="text-align:right;padding:8px" data-i18n="thLine">' + S.thLine + '</th></tr>' + rows + '</table>'
    + sums
    + (disp.validUntil && !expired ? '<p style="color:#a49d93;font-size:13px"><span data-i18n="validUntil">' + S.validUntil + '</span> <b>' + escMail(fmtDate(disp.validUntil)) + '</b></p>' : '')
    + (r.quoteNote ? '<p style="color:#c9c4bc"><b data-i18n="teamNote">' + S.teamNote + '</b> ' + escMail(r.quoteNote) + '</p>' : '')
    + '<p style="color:#a49d93;font-size:13px">' + (estimateHasMaterials(disp) ? '<span data-i18n="materialsNote">' + S.materialsNote + '</span>' : '<span data-i18n="laborNote">' + S.laborNote + '</span>') + '</p>'
    + photosBlock
    + estimatePayPanelHtml(r, initLang)
    + (r.status === 'Quoted' && !expired ? memberBlock : '')
    + actionBlock
    + foot;
}

// ---------- Public cart page (v44) ----------
// One link from Gabriel: the customer sees the itemized cart, fills THEIR
// data + address + when, decides on HomeCare (join right there — the same
// inline subscription machinery as the app checkout — and the total
// reprices to member prices), and pays in full. Order of the page is
// Gabriel's: cart → your info → membership yes/no → pay.
// v44 + language rule (Gabriel, 2026-10-23): the cart page speaks ONE
// language at a time — EN | ES toggle at the top, like the website, never
// mixed. Server renders in the cart language (admin picks it at creation;
// ?lang= overrides; stored choice wins on the client via localStorage).
// Item names are Gabriel's quote data, not UI chrome — the per-service
// EN/ES name dictionary is the v45 menu build, not this page.

// ---------- public install page (v49): THE install link ----------
// app.generalhandymans.app/instalar (alias /install) — one shareable
// link whose whole job is installing the PWA: native prompt when the
// browser offers it, platform steps otherwise. One language at a time.
function installPageHtml(langOverride, ua) {
  const lang = langOverride === 'es' ? 'es' : 'en';
  const T = lang === 'es' ? {
    title: 'Instala la app', sub: 'General Handyman Solutions en tu pantalla — pide servicios, sigue tu orden y paga, como una app de verdad.',
    btn: '📲 Instalar la app', open: 'Abrir la app', already: '✅ Ya tienes la app instalada', alreadyBody: 'Ábrela desde el martillo en tu pantalla de inicio.',
    done: '✅ ¡Instalada!', doneBody: 'Busca el martillo en tu pantalla de inicio.',
    androidH: 'En Android (Chrome)', androidSteps: 'Toca el botón Instalar de arriba. Si no sale la ventana: menú ⋮ del navegador → «Instalar app».',
    iosH: 'En iPhone / iPad (Safari)', iosSteps: '1) Toca el botón Compartir (el cuadro con la flecha hacia arriba). 2) Elige «Agregar a pantalla de inicio». 3) Toca «Agregar».',
    otherH: '¿Otro navegador?', otherSteps: 'Abre esta misma página en Chrome (Android) o Safari (iPhone) y sigue los pasos.',
    foot: 'Gratis — sin tienda de apps. ¿Dudas? Texto o llamada al (707) 862-3773.',
    sheetT: 'Ya casi — sigue estos pasos', sFirst: '⚠️ Este navegador no puede instalar la app. Abre esta misma página en <b>Safari</b> y vuelve a tocar Instalar.',
    s1: 'Toca el botón <b>Compartir</b>', s1b: 'El cuadro con la flecha hacia arriba, en la barra de abajo de Safari.',
    s2: 'Elige <b>«Agregar a pantalla de inicio»</b>', s2b: 'Si no lo ves, desliza el menú un poco hacia arriba.',
    s3: 'Toca <b>«Agregar»</b>', s3b: 'Arriba a la derecha — y el martillo queda en tu pantalla de inicio.', close: 'Cerrar'
  } : {
    title: 'Install the app', sub: 'General Handyman Solutions on your home screen — book services, follow your order and pay, like a real app.',
    btn: '📲 Install the app', open: 'Open the app', already: '✅ You already have the app', alreadyBody: 'Open it from the hammer on your home screen.',
    done: '✅ Installed!', doneBody: 'Look for the hammer on your home screen.',
    androidH: 'On Android (Chrome)', androidSteps: 'Tap the Install button above. If no window pops up: browser menu ⋮ → "Install app".',
    iosH: 'On iPhone / iPad (Safari)', iosSteps: '1) Tap the Share button (the square with the arrow pointing up). 2) Choose "Add to Home Screen". 3) Tap "Add".',
    otherH: 'Another browser?', otherSteps: 'Open this same page in Chrome (Android) or Safari (iPhone) and follow the steps.',
    foot: 'Free — no app store needed. Questions? Text or call (707) 862-3773.',
    sheetT: 'Almost there — follow these steps', sFirst: '⚠️ This browser can\'t install the app. Open this same page in <b>Safari</b>, then tap Install again.',
    s1: 'Tap the <b>Share</b> button', s1b: 'The square with the arrow pointing up, in Safari\'s bottom bar.',
    s2: 'Choose <b>"Add to Home Screen"</b>', s2b: 'If you don\'t see it, scroll the menu up a little.',
    s3: 'Tap <b>"Add"</b>', s3b: 'Top right corner — and the hammer lands on your home screen.', close: 'Close'
  };
  const other = lang === 'es' ? 'en' : 'es';
  return '<!doctype html><html lang="' + lang + '"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>' + T.title + ' — General Handyman Solutions</title>'
    + '<link rel="manifest" href="/manifest.json">'
    + '<meta name="theme-color" content="#0b0b0b">'
    + '<link rel="apple-touch-icon" href="/icons/icon-192.png">'
    + '<meta name="apple-mobile-web-app-capable" content="yes">'
    + '<style>body{margin:0;background:#0a0a0c;color:#f2f2f2;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}'
    + '.wrap{max-width:430px;margin:0 auto;padding:28px 20px 40px;text-align:center}'
    + '.icon{width:96px;height:96px;border-radius:22px;box-shadow:0 10px 30px rgba(0,0,0,.5)}'
    + 'h1{font-size:26px;margin:16px 0 6px}.sub{color:#bdbdc4;line-height:1.5;margin:0 0 22px}'
    + '#instBtn{display:none;width:100%;background:#e42535;color:#fff;border:none;border-radius:14px;padding:16px;font-size:18px;font-weight:800;cursor:pointer}'
    + '.card{background:#141416;border:1px solid #26262b;border-radius:14px;padding:14px 16px;text-align:left;margin-top:14px}'
    + '.card h3{margin:0 0 6px;font-size:15px}.card p{margin:0;color:#c9c9cf;line-height:1.55;font-size:14px}'
    + '.lang{margin-top:20px;color:#8a8a92;font-size:14px}.lang a{color:#f2f2f2;font-weight:700;text-decoration:none}'
    + '.foot{margin-top:22px;color:#8a8a92;font-size:13px;line-height:1.5}'
    + '#doneBox{display:none;background:#12260f;border:1px solid #2c5b21;border-radius:14px;padding:14px;margin-bottom:14px}'
    + '#alreadyBox{display:none;background:#141416;border:1px solid #2c5b21;border-radius:14px;padding:14px;margin-bottom:14px}'
    + '.openBtn{display:inline-block;margin-top:8px;background:#26262b;color:#fff;border-radius:10px;padding:10px 18px;font-weight:700;text-decoration:none}'
    + '.card.flash{animation:ghsFlash 1.1s ease 2}@keyframes ghsFlash{0%,100%{border-color:#26262b}50%{border-color:#e42535;box-shadow:0 0 0 3px rgba(228,37,53,.35)}}'
    + '#iosSheet{display:none;position:fixed;inset:0;background:rgba(0,0,0,.78);z-index:60}'
    + '.sheet{position:absolute;left:0;right:0;bottom:0;max-width:430px;margin:0 auto;background:#141416;border-top:3px solid #e42535;border-radius:20px 20px 0 0;padding:20px 20px 14px;text-align:left}'
    + '.sheetH{font-size:18px;font-weight:800;margin:0 0 12px;text-align:center}'
    + '.sFirst{background:#2a1215;border:1px solid #e42535;border-radius:12px;padding:10px 12px;font-size:14px;line-height:1.5;margin-bottom:12px;color:#f2d7da}'
    + '.sRow{display:flex;align-items:center;gap:12px;padding:10px 0;border-top:1px solid #26262b}'
    + '.sNum{flex:0 0 30px;width:30px;height:30px;border-radius:50%;background:#e42535;color:#fff;font-weight:800;display:flex;align-items:center;justify-content:center;font-size:16px}'
    + '.sT{font-size:15.5px}.sB{color:#a9a9b1;font-size:13px;line-height:1.45;margin-top:2px}'
    + '.sIco{margin-left:auto;flex:0 0 auto;background:#26262b;border-radius:10px;padding:7px 8px 3px}'
    + '#sheetClose{width:100%;margin-top:14px;background:#26262b;color:#fff;border:none;border-radius:12px;padding:13px;font-size:15.5px;font-weight:700;cursor:pointer}'
    + '.sArrow{text-align:center;font-size:24px;color:#e42535;animation:ghsBob 1s ease-in-out infinite;margin-top:6px}@keyframes ghsBob{0%,100%{transform:translateY(0)}50%{transform:translateY(6px)}}'
    + '</style></head>'
    + '<body><div class="wrap" id="ghsInstallPage">'
    + '<img class="icon" src="/icons/icon-512.png" alt="General Handyman Solutions">'
    + '<h1>' + T.title + '</h1><p class="sub">' + T.sub + '</p>'
    + '<div id="alreadyBox"><b>' + T.already + '</b><p style="color:#c9c9cf;margin:6px 0 0">' + T.alreadyBody + '</p><a class="openBtn" href="/">' + T.open + '</a></div>'
    + '<div id="doneBox"><b>' + T.done + '</b><p style="color:#c9c9cf;margin:6px 0 0">' + T.doneBody + '</p></div>'
    + '<button id="instBtn">' + T.btn + '</button>'
    + platformCards(T, ua)
    + '<div class="lang"><a href="?lang=' + other + '">' + (lang === 'es' ? 'View in English' : 'Ver en español') + '</a></div>'
    + '<p class="foot">' + T.foot + '</p>'
    + '<div id="iosSheet"><div class="sheet"><div class="sheetH">' + T.sheetT + '</div>'
    + '<div id="safariFirst" class="sFirst" style="display:none">' + T.sFirst + '</div>'
    + '<div class="sRow"><div class="sNum">1</div><div><div class="sT">' + T.s1 + '</div><div class="sB">' + T.s1b + '</div></div><div class="sIco"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V4"/><path d="M7.5 8L12 3.5L16.5 8"/><path d="M5 13.5V20a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 20v-6.5"/></svg></div></div>'
    + '<div class="sRow"><div class="sNum">2</div><div><div class="sT">' + T.s2 + '</div><div class="sB">' + T.s2b + '</div></div></div>'
    + '<div class="sRow"><div class="sNum">3</div><div><div class="sT">' + T.s3 + '</div><div class="sB">' + T.s3b + '</div></div></div>'
    + '<button id="sheetClose" type="button">' + T.close + '</button><div class="sArrow">↓</div></div></div>'
    + '</div><script>(function(){try{'
    + 'var btn=document.getElementById("instBtn"),done=document.getElementById("doneBox"),already=document.getElementById("alreadyBox");'
    + 'var standalone=(window.matchMedia&&matchMedia("(display-mode: standalone)").matches)||window.navigator.standalone===true;'
    + 'if(standalone){already.style.display="block";return;}'
    + 'var deferred=null;var isIOS=/iphone|ipad|ipod/i.test(navigator.userAgent);'
    + 'var notSafari=/crios|fxios|edgios|opios|fbav|fban|instagram|micromessenger/i.test(navigator.userAgent);'
    + 'var sheet=document.getElementById("iosSheet");'
    + 'window.addEventListener("beforeinstallprompt",function(e){e.preventDefault();deferred=e;btn.style.display="block";});'
    + 'if(isIOS){btn.style.display="block";}'
    + 'btn.addEventListener("click",function(){if(deferred){deferred.prompt();deferred.userChoice.then(function(){deferred=null;});return;}'
    + 'if(isIOS){if(notSafari){document.getElementById("safariFirst").style.display="block";}sheet.style.display="block";return;}'
    + 'var c=document.getElementById("myCard");if(c){c.scrollIntoView({behavior:"smooth",block:"center"});c.classList.remove("flash");void c.offsetWidth;c.classList.add("flash");}});'
    + 'sheet.addEventListener("click",function(e){if(e.target===sheet){sheet.style.display="none";}});'
    + 'document.getElementById("sheetClose").addEventListener("click",function(){sheet.style.display="none";});'
    + 'window.addEventListener("appinstalled",function(){btn.style.display="none";done.style.display="block";});'
    + '}catch(e){}})();</script></body></html>';
}

// v72 (P-2): the visitor's own platform card goes FIRST on the install
// page — nobody should have to read the half that is not theirs.
function platformCards(T, ua) {
  const card = (h, s, id) => '<div class="card"' + (id ? ' id="' + id + '"' : '') + '><h3>' + h + '</h3><p>' + s + '</p></div>';
  const android = card(T.androidH, T.androidSteps), ios = card(T.iosH, T.iosSteps), other = card(T.otherH, T.otherSteps);
  const u = String(ua || '');
  if (/iphone|ipad|ipod/i.test(u)) return card(T.iosH, T.iosSteps, 'myCard') + android + other;
  return card(T.androidH, T.androidSteps, 'myCard') + ios + other;
}

// v72 (P-1): the post-payment landing pages wear the brand — dark
// template + hammer + EN|ES, like the cart/estimate pages — and the copy
// names what the customer actually just did (deposit / membership /
// order) instead of one generic line from another era.
function payResultPageHtml(kind, langOverride, detail) {
  const lang = langOverride === 'es' ? 'es' : 'en';
  const ok = kind === 'success';
  let T = lang === 'es' ? (ok ? {
    title: 'Pago recibido', h: 'Pago <span style="color:#e42535">recibido</span> ✅',
    body: 'Gracias — tu pago se procesó. Qué sigue depende de lo que pagaste:',
    steps: ['<b>¿Apartaste con un depósito?</b> Tu trabajo quedó agendado — el Team te confirma el día y la hora exactos, y el resto se paga al terminar el trabajo.', '<b>¿Te uniste a una membresía?</b> Ya está activa — tus precios de miembro aplican desde ya, y tu primer estimado en persona es GRATIS.', '<b>¿Pagaste una orden del menú o un estimado?</b> Ya quedó apartado — el Team te confirma tu horario.'],
    cta: 'Abrir la app', foot: '¿Preguntas? Texto o llamada al (707) 862-3773.', otherL: 'View in English',
    whatLabel: 'Pagaste por', amountLabel: 'Monto', refLabel: 'Referencia',
    what_invoice: 'Factura {ref}', what_estimate: 'Pago de estimado — solicitud {ref}', what_hold: 'Autorización de tarjeta — solicitud {ref}', what_cart: 'Orden de carrito {ref}', what_member: 'Membresía {ref}',
    view_invoice: 'Ver tu factura', view_estimate: 'Ver tu estimado', view_hold: 'Ver tu estimado', view_cart: 'Ver tu orden', view_member: 'Ver tu membresía'
  } : {
    title: 'Pago cancelado', h: 'Pago <span style="color:#e42535">cancelado</span>',
    body: 'No se hizo ningún cobro. Nada quedó agendado ni cobrado — puedes volver y terminar cuando quieras; tu carrito o solicitud sigue guardado.',
    steps: [], cta: 'Volver a la app', foot: '¿Preguntas? Texto o llamada al (707) 862-3773.', otherL: 'View in English'
  }) : (ok ? {
    title: 'Payment received', h: 'Payment <span style="color:#e42535">received</span> ✅',
    body: 'Thank you — your payment went through. What happens next depends on what you paid:',
    steps: ['<b>Booked with a deposit?</b> Your job is on the calendar — the Team confirms your exact day and time, and the balance is due when the work is done.', '<b>Joined a membership?</b> It is active now — member prices apply right away, and your first in-person estimate is FREE.', '<b>Paid a menu order or an estimate?</b> You are all set — the Team confirms your time with you.'],
    cta: 'Open the app', foot: 'Questions? Text or call (707) 862-3773.', otherL: 'Ver en español',
    whatLabel: 'You paid for', amountLabel: 'Amount', refLabel: 'Reference',
    what_invoice: 'Invoice {ref}', what_estimate: 'Estimate payment — request {ref}', what_hold: 'Card authorization — request {ref}', what_cart: 'Cart order {ref}', what_member: '{ref} membership',
    view_invoice: 'View your invoice', view_estimate: 'View your estimate', view_hold: 'View your estimate', view_cart: 'View your order', view_member: 'View your membership'
  } : {
    title: 'Payment cancelled', h: 'Payment <span style="color:#e42535">cancelled</span>',
    body: 'No charge was made. Nothing was booked or charged — you can come back and finish anytime; your cart or request is still saved.',
    steps: [], cta: 'Back to the app', foot: 'Questions? Text or call (707) 862-3773.', otherL: 'Ver en español'
  });
  // v80.22: the UNPROVEN landing — Stripe could not prove a payment
  // for this arrival, so the page confirms nothing: no booking, no
  // active membership, no received payment is claimed. It tells the
  // customer exactly where the truth will show up (their orders in
  // the app) and that an uncharged cart/request is still saved to
  // finish paying.
  if (kind === 'pending') {
    T = lang === 'es' ? {
      title: 'Pago en confirmación', h: 'Pago <span style="color:#e42535">en confirmación</span> ⏳',
      body: 'Todavía no pudimos confirmar este pago — nada queda agendado ni activo hasta que el pago se confirme. Si se hizo el cargo a tu tarjeta, tu orden aparecerá en tu cuenta en la app y el Team la confirma. Si no se hizo ningún cargo, tu carrito o solicitud sigue guardado — abre la app y termina de pagar ahí.',
      steps: [], cta: 'Abrir la app', foot: '¿Preguntas? Texto o llamada al (707) 862-3773.', otherL: 'View in English'
    } : {
      title: 'Payment being confirmed', h: 'Payment <span style="color:#e42535">being confirmed</span> ⏳',
      body: 'We could not confirm this payment yet — nothing is booked or active until the payment clears. If your card was charged, your order will appear in your account in the app and the Team will confirm it. If no charge went through, your cart or request is still saved — open the app and finish paying there.',
      steps: [], cta: 'Open the app', foot: 'Questions? Text or call (707) 862-3773.', otherL: 'Ver en español'
    };
  }
  const other = lang === 'es' ? 'en' : 'es';
  // v80.21: the personalized detail card (what was paid, how much, its
  // number, and the button back to that exact object) replaces the
  // generic steps when the handler proved the session with Stripe.
  const fillD = (s, m) => String(s || '').replace(/\{(\w+)\}/g, (x, k) => (m && m[k] != null ? m[k] : x));
  let detailHtml = '', ctaHref = '/', ctaLabel = T.cta;
  if (ok && detail && detail.key) {
    detailHtml = '<div class="card"><ul>'
      + '<li><b>' + T.whatLabel + ':</b> ' + escMail(fillD(T['what_' + detail.key], detail)) + '</li>'
      + '<li><b>' + T.amountLabel + ':</b> ' + usd(detail.amount) + '</li>'
      + (detail.key !== 'member' ? '<li><b>' + T.refLabel + ':</b> ' + escMail(detail.ref) + '</li>' : '')
      + '</ul></div>';
    ctaHref = detail.back || '/';
    ctaLabel = T['view_' + detail.key] || T.cta;
  }
  return '<!doctype html><html lang="' + lang + '"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>' + T.title + ' — General Handyman Solutions</title>'
    + '<meta name="theme-color" content="#0b0b0b">'
    + '<link rel="apple-touch-icon" href="/icons/icon-192.png">'
    + '<style>body{margin:0;background:#0a0a0c;color:#f2f2f2;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}'
    + '.wrap{max-width:480px;margin:0 auto;padding:30px 20px 42px;text-align:center}'
    + '.icon{width:84px;height:84px;border-radius:20px;box-shadow:0 10px 30px rgba(0,0,0,.5)}'
    + 'h1{font-size:27px;margin:16px 0 8px}.body{color:#c9c9cf;line-height:1.55;margin:0 0 14px}'
    + '.card{background:#141416;border:1px solid #26262b;border-radius:14px;padding:14px 16px;text-align:left;margin:0 0 18px}'
    + '.card li{color:#c9c9cf;line-height:1.55;font-size:14.5px;margin:6px 0}.card ul{margin:0;padding-left:18px}'
    + '.cta{display:inline-block;background:#e42535;color:#fff;padding:14px 28px;border-radius:999px;text-decoration:none;font-weight:800}'
    + '.lang{margin-top:20px;color:#8a8a92;font-size:14px}.lang a{color:#f2f2f2;font-weight:700;text-decoration:none}'
    + '.foot{margin-top:14px;color:#8a8a92;font-size:13px}</style></head>'
    + '<body><div class="wrap">'
    + '<img class="icon" src="/icons/icon-512.png" alt="General Handyman Solutions">'
    + '<h1>' + T.h + '</h1><p class="body">' + T.body + '</p>'
    + (detailHtml || (T.steps.length ? '<div class="card"><ul>' + T.steps.map(s => '<li>' + s + '</li>').join('') + '</ul></div>' : ''))
    + '<a class="cta" href="' + ctaHref + '">' + ctaLabel + '</a>'
    + '<div class="lang"><a href="?lang=' + other + '">' + T.otherL + '</a></div>'
    + '<p class="foot">' + T.foot + '</p>'
    + '</div></body></html>';
}

// v80.21: what a proven Checkout session paid, in success-page terms —
// the kind + object id come from metadata WE stamped at creation; the
// amount is Stripe's own amount_total. Kinds whose sessions return to
// their own pages (the self-serve cart's SPA returns) get no detail.
function successDetailFor(sess) {
  const md = (sess && sess.metadata) || {};
  const kind = md.kind || '';
  const amount = Math.round(Number(sess.amount_total) || 0) / 100;
  if (kind === 'invoice' && md.invoiceId) return { key: 'invoice', ref: md.invoiceId, amount, back: '/invoice/' + md.invoiceId };
  if ((kind === 'estimate' || kind === 'member-estimate') && md.requestId) return { key: 'estimate', ref: md.requestId, amount, back: '/estimate/' + md.requestId };
  if (kind === 'estimate-hold' && md.requestId) { const rq = db.requests.find(x => x.id === md.requestId); return { key: 'hold', ref: md.requestId, amount, back: (rq && rq.estimate) ? '/estimate/' + md.requestId : '/' }; }
  if ((kind === 'cart-order' || kind === 'cart-join') && md.cartId) return { key: 'cart', ref: md.cartId, amount, back: '/cart/' + md.cartId };
  if (kind === 'homecare' || kind === 'yardcare' || kind === 'homecare-plus') {
    const plan = MEMBERSHIP_PLANS[md.plan] || (kind === 'homecare' ? MEMBERSHIP_PLANS.homecare : null);
    return { key: 'member', ref: plan ? plan.name : 'Membership', amount, back: '/#memberships' };
  }
  return null;
}
function cartPageHtml(c, user, langOverride, notice) {
  const sessionMember = !!(user && user.role === 'customer' && user.homeCareStatus === 'active');
  // v57: a signed-in customer can hold an ACTIVE plan that is NOT a
  // discount plan (Yard Care): the membership is real — yard visits are
  // covered and the app's member-estimate rules recognize it — but
  // orders stay at the regular price, because the 20% order discount
  // belongs to HomeCare / HomeCare Plus only. The page shows that
  // member an honest active-membership banner instead of the picker.
  const sessionPlan = (user && user.role === 'customer') ? membershipPlanOf(user) : null;
  const sessionYardMember = !sessionMember && !!sessionPlan && sessionPlan.status === 'active' && sessionPlan.type === 'yard';
  const initLang = (langOverride === 'es' || langOverride === 'en') ? langOverride : (c.lang === 'es' ? 'es' : 'en');
  const CI = {
    en: {
      titleCart: 'Your cart', cancelledH: 'This cart was cancelled', cancelledBody: 'The Team cancelled this cart. If that is a mistake, text or call (707) 862-3773 and we will send you a fresh link.',
      orderCancelledH: 'This order was cancelled', orderCancelledBody: 'This order was cancelled and its payment was refunded — nothing is owed, and this link can no longer take a payment. If that is a mistake, text or call (707) 862-3773.',
      paidH: '✅ Paid in full — thank you!', paidBodyA: 'is paid', paidOrder: '— your order number is', paidBodyB: 'The Team confirms your day and time shortly; you can also follow your order in the app.',
      totalPaid: 'Total paid:', thService: 'Service', thQty: 'Qty', thEach: 'Each', thLine: 'Line', questions: 'Questions? Text or call (707) 862-3773.',
      intro: 'The Team put this together for you. Review it, add your info, and pay — all on this one page.', totalLabel: 'Total:',
      savings: 'Regular total {list} • HomeCare member total {member} (save {save})',
      subtotalLabel: 'Subtotal', memberSavingsLabel: 'Member savings', tagLabor: 'Labor', tagMaterial: 'Materials',
      laborNote: 'Labor only — you buy materials/parts unless the Team says otherwise in writing.',
      materialsNote: 'Materials listed above are included in your total.',
      yourInfo: 'Your info', fullName: 'Full name', phone: 'Phone', email: 'Email', address: 'Service address', city: 'City',
      whenH: 'When', whenNote: 'You propose the day and time — <b>the Team confirms</b> every appointment.', prefDate: 'Preferred date', timeWindow: 'Time window',
      optAsap: 'ASAP — first available', optMorning: 'Morning (8am–12pm)', optAfternoon: 'Afternoon (12pm–5pm)', optEvening: 'Evening (5pm–8pm)',
      whenExtra: 'Anything else about timing? (optional)', whenPh: 'Gate code, after 3 PM, talk to Maria…',
      memberAppliedH: '✓ HomeCare member price applied', memberAppliedBody: 'Your 20% member savings are already in this cart.',
      memberFoundBody: 'We found your active membership — your 20% savings are in this cart.',
      joinLabel: 'Become a HomeCare member — or pick your plan below — and save 20% on this order',
      joinBody: 'Join right here and this proposal drops from {list} to {member} — you save {save} on this job. First in-person estimate FREE, priority scheduling, cancel anytime. HomeCare starts with your first month FREE — then $29/mo (one free month per account). Or leave it unchecked and pay the regular price — your choice.',
      planHomecare: 'HomeCare — $29/mo · 20% off this order and every order',
      planPlus1: 'HomeCare Plus — $100/mo · 20% off orders + 1 yard visit / month',
      planPlus2: 'HomeCare Plus — $175/mo · 20% off orders + 2 yard visits / month',
      planYard1: 'Yard Care — $75/mo · 1 yard visit / month',
      planYard2: 'Yard Care — $150/mo · 2 yard visits / month',
      yardNote: 'Yard Care covers your yard visits — the 20% discount on orders comes with HomeCare / HomeCare Plus, so this order stays at the regular price.',
      yardActiveH: '✓ Yard Care membership active', yardActiveBody: 'Your plan covers your yard visits. Orders are at the regular price — the 20% order discount comes with HomeCare / HomeCare Plus.',
      passLabel: 'Create your account password (8+ characters) — or your existing account password',
      paymentH: 'Payment', payBtn: 'Pay deposit {amt}',
      depositDueLabel: 'Due today — booking deposit to book', balanceDueLabel: 'Balance at completion',
      payFullBtn: 'Pay {amt}', dueFullLabel: 'Due today — full payment',
      depPaidH: 'Deposit received — you are booked! 🎉', depPaidLine: 'Deposit paid', balLine: 'Balance due at completion', adjLine: 'Materials adjustment', travelLine: 'Travel', pickupLine: 'Materials pickup service', processingLine: 'Materials processing (3%)', matVarNote: 'Materials are estimated at today\'s prices. If the actual materials cost differs, your final balance is adjusted to the real cost — receipts available, never an extra labor charge.',
      depPaidBody: 'We received your deposit and your job is booked — the Team will confirm your time. The balance is due when the work is done, and you can pay it right here from this same link.',
      balanceBtn: 'Pay balance {amt}',
      joinOrderNote: 'One single checkout: your booking deposit ({dep}) plus your first {planName} month ({price}/mo) — {due} charged today, and you are booked as a member. No second step, no paying twice.',
      joinOrderNoteYard: 'One single checkout: your booking deposit ({dep}) plus your first {planName} month ({price}/mo) — {due} charged today, and you are booked. Yard Care covers your visits; this order stays at the regular price.',
      joinOrderNoteFree: 'One single checkout: your HomeCare month is FREE today (your card is saved safely with Stripe and the first $29 charge is in 30 days) and only your 40% deposit is charged — {dep} today, and you are booked as a member. No $0 step, no second payment.',
      joinOrderNoteFull: 'One single checkout: this cart is paid in full ({dep}) plus your first {planName} month ({price}/mo) — {due} charged today, and you are booked as a member. No second step, no balance later.',
      joinOrderNoteFullYard: 'One single checkout: this cart is paid in full ({dep}) plus your first {planName} month ({price}/mo) — {due} charged today, and you are booked. Yard Care covers your visits; this order stays at the regular price.',
      joinOrderNoteFullFree: 'One single checkout: your HomeCare month is FREE today (your card is saved safely with Stripe and the first $29 charge is in 30 days) and this cart is paid in full — {dep} today, and you are booked as a member. No $0 step, no balance later.',
      inviteBanner: '🎟️ Personal invitation: your first month of HomeCare is FREE.',
      freeMonthTag: 'FIRST MONTH FREE',
      joinedYardNote: '🎉 Your Yard Care membership is active — your yard visits are covered. This order is at the regular price (the 20% order discount comes with HomeCare / HomeCare Plus). Tap Pay below to finish your order.',
      refundLine: 'You pay a booking deposit today to book your job ($50 on jobs up to $300; 40% on jobs over $300); the rest is due when the work is done — right here on this same link. If you cancel before a technician is dispatched, everything you paid comes back; after dispatch, $75 is non-refundable and the rest comes back to you.',
      refundLineFull: 'This cart charges everything up front: the full total is due today, so no balance is due later. If you cancel before a technician is dispatched, everything you paid comes back; after dispatch, $75 is non-refundable and the rest comes back to you.',
      working: 'Working…', joining: 'Starting your membership…', processing: 'Processing payment…',
      cardLoading: 'Loading the secure card form…', failH: '⚠️ Your payment was NOT completed', failBody: "Nothing was charged to your card. The card form could not load on this page — you can finish instead on Stripe's secure page:", failBtn: "Pay on Stripe's secure page",
      errName: 'Add your name.', errEmail: 'Add a valid email.', errAddr: 'Add the service address.',
      errPass: 'Create a password (8+ characters) — it is your account for this order and your membership.', errSignup: 'could not create your account',
      errLogin: 'That email already has an account — type its password above to log in and join.', errMemberFail: 'membership signup failed',
      errMemberPay: 'Your membership payment did not complete — check the card and try again.', errPay: 'payment failed', errConfirm: 'could not confirm the payment',
      joinedNote: '🎉 Your HomeCare membership is active — your member prices are in this cart. Tap the Pay button below to finish your order.',
      cancelledNote: 'Checkout was cancelled — nothing was charged. Your cart is saved right here whenever you are ready.',
      doneH: '✅ Order placed — ', donePaid: 'Paid in full:', doneMember: ' with your HomeCare member price.',
      doneBody: 'The Team confirms your day and time shortly. Questions? Text or call (707) 862-3773.'
    },
    es: {
      titleCart: 'Tu carrito', cancelledH: 'Este carrito fue cancelado', cancelledBody: 'El Equipo canceló este carrito. Si es un error, manda un texto o llama al (707) 862-3773 y te enviamos un enlace nuevo.',
      orderCancelledH: 'Esta orden fue cancelada', orderCancelledBody: 'Esta orden fue cancelada y su pago fue reembolsado — no se debe nada, y este enlace ya no puede aceptar pagos. Si es un error, manda un texto o llama al (707) 862-3773.',
      paidH: '✅ Pagado completo — ¡gracias!', paidBodyA: 'está pagado', paidOrder: '— tu número de orden es', paidBodyB: 'El Equipo confirma tu día y hora muy pronto; también puedes seguir tu orden en la app.',
      totalPaid: 'Total pagado:', thService: 'Servicio', thQty: 'Cant.', thEach: 'Precio', thLine: 'Importe', questions: '¿Preguntas? Manda un texto o llama al (707) 862-3773.',
      intro: 'El Equipo preparó esto para ti. Revísalo, agrega tus datos y paga — todo en esta página.', totalLabel: 'Total:',
      savings: 'Total normal {list} • Total de miembro HomeCare {member} (ahorras {save})',
      subtotalLabel: 'Subtotal', memberSavingsLabel: 'Ahorro de miembro', tagLabor: 'Labor', tagMaterial: 'Materiales',
      laborNote: 'Solo mano de obra — tú compras los materiales y piezas, a menos que el Equipo diga lo contrario por escrito.',
      materialsNote: 'Los materiales listados arriba están incluidos en tu total.',
      yourInfo: 'Tus datos', fullName: 'Nombre completo', phone: 'Teléfono', email: 'Correo electrónico', address: 'Dirección del servicio', city: 'Ciudad',
      whenH: 'Cuándo', whenNote: 'Tú propones el día y la hora — <b>el Equipo confirma</b> cada cita.', prefDate: 'Fecha preferida', timeWindow: 'Horario',
      optAsap: 'Lo antes posible — primera disponibilidad', optMorning: 'Mañana (8am–12pm)', optAfternoon: 'Tarde (12pm–5pm)', optEvening: 'Noche (5pm–8pm)',
      whenExtra: '¿Algo más sobre el horario? (opcional)', whenPh: 'Código de la puerta, después de las 3 PM, hablar con María…',
      memberAppliedH: '✓ Precio de miembro HomeCare aplicado', memberAppliedBody: 'Tu ahorro de miembro del 20% ya está aplicado en este carrito.',
      memberFoundBody: 'Encontramos tu membresía activa — tu ahorro del 20% está en este carrito.',
      joinLabel: 'Hazte miembro de HomeCare — o elige tu plan abajo — y ahorra 20% en esta orden',
      joinBody: 'Únete aquí mismo y esta propuesta baja de {list} a {member} — ahorras {save} en este trabajo. Primer estimado en persona GRATIS, prioridad al agendar, cancela cuando quieras. HomeCare empieza con tu primer mes GRATIS — luego $29/mes (un mes gratis por cuenta). O déjalo sin marcar y paga el precio normal — tú decides.',
      planHomecare: 'HomeCare — $29/mes · 20% de descuento en esta orden y en todas',
      planPlus1: 'HomeCare Plus — $100/mes · 20% de descuento en órdenes + 1 visita de yarda / mes',
      planPlus2: 'HomeCare Plus — $175/mes · 20% de descuento en órdenes + 2 visitas de yarda / mes',
      planYard1: 'Yard Care — $75/mes · 1 visita de yarda / mes',
      planYard2: 'Yard Care — $150/mes · 2 visitas de yarda / mes',
      yardNote: 'Yard Care cubre tus visitas de yarda — el descuento del 20% en órdenes viene con HomeCare / HomeCare Plus, así que esta orden queda al precio normal.',
      yardActiveH: '✓ Membresía Yard Care activa', yardActiveBody: 'Tu plan cubre tus visitas de yarda. Las órdenes quedan al precio normal — el descuento del 20% en órdenes viene con HomeCare / HomeCare Plus.',
      passLabel: 'Crea la contraseña de tu cuenta (8+ caracteres) — o la contraseña de tu cuenta existente',
      paymentH: 'Pago', payBtn: 'Pagar anticipo {amt}',
      depositDueLabel: 'Hoy — anticipo para agendar', balanceDueLabel: 'Resto al terminar',
      payFullBtn: 'Pagar {amt}', dueFullLabel: 'Hoy — pago completo',
      depPaidH: '¡Anticipo recibido — tu trabajo está agendado! 🎉', depPaidLine: 'Anticipo pagado', balLine: 'Resto al terminar el trabajo', adjLine: 'Ajuste de materiales', travelLine: 'Viaje', pickupLine: 'Servicio de compra de materiales', processingLine: 'Procesamiento de materiales (3%)', matVarNote: 'Los materiales se estiman a precios de hoy. Si el costo real de los materiales varía, tu saldo final se ajusta al costo real — recibos disponibles, nunca un cargo extra de mano de obra.',
      depPaidBody: 'Recibimos tu anticipo y tu trabajo está agendado — el Equipo confirma tu hora. El resto se paga cuando el trabajo esté terminado, y lo puedes pagar aquí mismo, en este mismo link.',
      balanceBtn: 'Pagar el resto {amt}',
      joinOrderNote: 'Un solo cobro: tu anticipo ({dep}) más tu primer mes de {planName} ({price}/mes) — hoy se cobran {due} y quedas agendado como miembro. Sin segundo paso, sin pagar dos veces.',
      joinOrderNoteYard: 'Un solo cobro: tu anticipo ({dep}) más tu primer mes de {planName} ({price}/mes) — hoy se cobran {due} y quedas agendado. Yard Care cubre tus visitas; esta orden queda al precio normal.',
      joinOrderNoteFree: 'Un solo cobro: tu mes de HomeCare es GRATIS hoy (tu tarjeta queda guardada de forma segura en Stripe y el primer cobro de $29 es en 30 días) y solo se cobra tu anticipo del 40% — {dep} hoy, y quedas agendado como miembro. Sin paso de $0, sin segundo pago.',
      joinOrderNoteFull: 'Un solo cobro: este carrito se paga completo ({dep}) más tu primer mes de {planName} ({price}/mes) — hoy se cobran {due} y quedas agendado como miembro. Sin segundo paso, sin saldo después.',
      joinOrderNoteFullYard: 'Un solo cobro: este carrito se paga completo ({dep}) más tu primer mes de {planName} ({price}/mes) — hoy se cobran {due} y quedas agendado. Yard Care cubre tus visitas; esta orden queda al precio normal.',
      joinOrderNoteFullFree: 'Un solo cobro: tu mes de HomeCare es GRATIS hoy (tu tarjeta queda guardada de forma segura en Stripe y el primer cobro de $29 es en 30 días) y este carrito se paga completo — {dep} hoy, y quedas agendado como miembro. Sin paso de $0, sin saldo después.',
      inviteBanner: '🎟️ Invitación personal: tu primer mes de HomeCare es GRATIS.',
      freeMonthTag: 'PRIMER MES GRATIS',
      joinedYardNote: '🎉 Tu membresía Yard Care está activa — tus visitas de yarda están cubiertas. Esta orden queda al precio normal (el descuento del 20% en órdenes viene con HomeCare / HomeCare Plus). Toca Pagar abajo para terminar tu orden.',
      refundLine: 'Hoy pagas un anticipo para agendar tu trabajo ($50 en trabajos de hasta $300; 40% si pasan de $300); el resto se paga al terminar — aquí mismo, en este mismo link. Si cancelas antes de que salga un técnico, te devolvemos todo lo pagado; después de que salga, $75 no son reembolsables y el resto regresa a ti.',
      refundLineFull: 'Hoy pagas el total completo — este carrito cobra todo por adelantado, así que no queda saldo pendiente. Si cancelas antes de que salga un técnico, te devolvemos todo lo pagado; después de que salga, $75 no son reembolsables y el resto regresa a ti.',
      working: 'Procesando…', joining: 'Activando tu membresía…', processing: 'Procesando el pago…',
      cardLoading: 'Cargando el formulario seguro de tarjeta…', failH: '⚠️ Tu pago NO se completó', failBody: 'No se hizo ningún cargo a tu tarjeta. El formulario de tarjeta no pudo cargar en esta página — puedes terminar en cambio en la página segura de Stripe:', failBtn: 'Pagar en la página segura de Stripe',
      errName: 'Agrega tu nombre.', errEmail: 'Agrega un correo válido.', errAddr: 'Agrega la dirección del servicio.',
      errPass: 'Crea una contraseña (8+ caracteres) — es tu cuenta para esta orden y tu membresía.', errSignup: 'no se pudo crear tu cuenta',
      errLogin: 'Ese correo ya tiene una cuenta — escribe su contraseña arriba para entrar y unirte.', errMemberFail: 'la membresía no se pudo activar',
      errMemberPay: 'El pago de tu membresía no se completó — revisa la tarjeta e inténtalo de nuevo.', errPay: 'el pago falló', errConfirm: 'no se pudo confirmar el pago',
      joinedNote: '🎉 Tu membresía HomeCare está activa — tus precios de miembro ya están en este carrito. Toca el botón Pagar abajo para terminar tu orden.',
      cancelledNote: 'El pago fue cancelado — no se hizo ningún cargo. Tu carrito queda guardado aquí para cuando quieras.',
      doneH: '✅ Orden recibida — ', donePaid: 'Pagado completo:', doneMember: ' con tu precio de miembro HomeCare.',
      doneBody: 'El Equipo confirma tu día y hora muy pronto. ¿Preguntas? Manda un texto o llama al (707) 862-3773.'
    }
  };
  const S = CI[initLang];
  const fillS = (s, m) => String(s || '').replace(/\{(\w+)\}/g, (x, k) => (m && m[k] != null ? m[k] : x));
  const amounts = { list: usd(c.listTotal), member: usd(c.memberTotal), save: usd(money(c.listTotal - c.memberTotal)) };
  const startMember = c.status === 'paid' ? !!c.memberApplied : sessionMember;
  // v52 layout (Gabriel): the proposal reads services first, then labor,
  // then materials — stable within each group — and every line that earns
  // the member −20% (catalog services + custom LABOR) shows a guest BOTH
  // prices: the regular one and the green member one. Materials lines
  // never show a member price. Once member pricing applies (by session,
  // by the email check, or by joining on this page) renderAmounts swaps
  // every row to its member figure and hides the hints.
  // v56 (Gabriel, live test): checking the join box must DROP the prices
  // on screen THE INSTANT it is checked — a guest could not see the
  // member total before paying. renderAmounts now also follows a
  // display-only joinPreview flag: box checked → subtotal/total/lines/
  // Pay label all show the member figures and the savings row appears;
  // unchecked → everything returns to the guest figures. DISPLAY ONLY —
  // memberApplied (the real, server-verified state) is untouched, and
  // the server still computes and verifies every charge exactly as
  // before; the preview changes nothing that is charged.
  // v57 extends the preview BY PLAN (the picker's PLANS map mirrors the
  // server rule): HomeCare / HomeCare Plus picked → joinPreview on, the
  // figures drop. A Yard plan picked → joinPreview stays OFF (no drop —
  // Yard has no order discount) and the yardNote says so on screen; the
  // join-order note under the button names the picked plan + price.
  // v59: a cart that already carries Materials lines must not tell the
  // customer "you buy materials/parts" — those lines are exactly what
  // this page tags 'Materials' (custom non-labor lines; normalizeCartItems
  // stores their kind as 'other'). Below, the note under the totals
  // switches to the inclusion note when any are present — the same
  // switch the estimate page already makes via estimateHasMaterials.
  const cartHasMaterials = (c.items || []).some(it => it.custom && it.kind !== 'labor');
  const rankOf = it => it.custom ? (it.kind === 'labor' ? 1 : 2) : 0;
  const orderedItems = (c.items || []).map((it, i) => ({ it, i })).sort((a, b) => (rankOf(a.it) - rankOf(b.it)) || (a.i - b.i)).map(x => x.it);
  // v102: cada línea de catálogo enseña su foto del menú junto al
  // nombre — la misma /menu-img/<serviceId>.webp que sirve el menú
  // (patrón de svcImgHtml de app.js, ?v=4). Solo reciben <img> los
  // ids que existen en SERVER_MENU, y el onerror la oculta, así un
  // archivo faltante jamás se ve como imagen rota. Las líneas custom
  // (labor/materiales/fees/travel) no traen serviceId y van sin
  // miniatura. Presentación pura: no cambian montos, textos, ni el
  // flujo de pago. (Portado del arreglo Fase 0 del clon viejo.)
  const cartThumb = it => {
    const sid = String((it && it.serviceId) || '');
    if (!it || it.custom || !/^[a-z0-9][a-z0-9-]*$/.test(sid) || !Object.prototype.hasOwnProperty.call(SERVER_MENU, sid)) return '';
    return '<img src="/menu-img/' + sid + '.webp?v=4" alt="" loading="lazy" width="54" height="54" style="width:54px;height:54px;object-fit:cover;border-radius:10px;flex:0 0 auto;background:#26262a" onerror="this.onerror=null;this.style.display=\'none\'">';
  };
  const rows = orderedItems.map(it => {
    const mu = it.memberUnit != null ? it.memberUnit : it.unitPrice;
    const memLine = money(it.qty * mu);
    const eu = startMember ? mu : it.unitPrice;
    const el = money(it.qty * eu);
    const thumb = cartThumb(it);
    const tag = !it.custom ? '' : (it.kind === 'labor'
      ? ' <span data-i18n="tagLabor" style="display:inline-block;background:#0b2013;border:1px solid #1d5c38;color:#2fbf71;border-radius:999px;padding:1px 8px;font-size:11px;font-weight:700">' + S.tagLabor + '</span>'
      : ' <span data-i18n="tagMaterial" style="display:inline-block;background:#26262a;border:1px solid #33333b;color:#a49d93;border-radius:999px;padding:1px 8px;font-size:11px;font-weight:700">' + S.tagMaterial + '</span>');
    const hint = (mu < it.unitPrice)
      ? '<div class="memHint" style="color:#2fbf71;font-size:12.5px;font-weight:700' + (startMember ? ';display:none' : '') + '">Members ' + usd(memLine) + '</div>' : '';
    const nameCell = thumb
      ? '<div style="display:flex;gap:10px;align-items:center">' + thumb + '<div>' + escMail(it.name) + tag + hint + '</div></div>'
      : escMail(it.name) + tag + hint;
    return '<tr><td style="padding:8px;border-bottom:1px solid #26262a">' + nameCell + '</td>'
      + '<td style="padding:8px;border-bottom:1px solid #26262a;text-align:center">' + escMail(it.qty) + '</td>'
      + '<td class="cEach" data-l="' + usd(it.unitPrice) + '" data-m="' + usd(mu) + '" style="padding:8px;border-bottom:1px solid #26262a;text-align:right">' + usd(eu) + '</td>'
      + '<td class="cLine" data-l="' + usd(it.lineTotal) + '" data-m="' + usd(memLine) + '" style="padding:8px;border-bottom:1px solid #26262a;text-align:right">' + usd(el) + '</td></tr>';
  }).join('');
  const tblHead = '<tr><th style="text-align:left;padding:8px" data-i18n="thService">' + S.thService + '</th><th style="padding:8px" data-i18n="thQty">' + S.thQty + '</th><th style="text-align:right;padding:8px" data-i18n="thEach">' + S.thEach + '</th><th style="text-align:right;padding:8px" data-i18n="thLine">' + S.thLine + '</th></tr>';
  const langBtn = (l, lbl) => '<button type="button" data-lang-btn="' + l + '" style="background:' + (initLang === l ? '#e42535' : 'transparent') + ';color:#fff;border:1px solid #3a3a41;border-radius:999px;padding:3px 12px;font-size:12px;font-weight:700;cursor:pointer">' + lbl + '</button>';
  const head = '<!doctype html><html lang="' + initLang + '"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#0b0b0b"><meta name="color-scheme" content="dark"><style>html,body{background:#0a0a0c}:root{color-scheme:dark}option{background:#1b1b1f;color:#e8e8ea}</style><title>' + S.titleCart + ' ' + escMail(c.id) + ' — General Handyman Solutions</title>'
    + '<body style="font-family:system-ui,sans-serif;max-width:640px;margin:0 auto;padding:20px;color:#e8e8ea;background:#0a0a0c">'
    + '<div style="background:#0b0b0b;color:#fff;padding:16px 20px;border-radius:20px 20px 0 0;display:flex;justify-content:space-between;align-items:flex-start;gap:10px"><div><div style="font-size:19px;font-weight:bold">General Handyman Solutions</div><div style="color:#e42535;font-size:13px">Fairfield • Vacaville • Vallejo • Solano County</div></div>'
    + '<div style="white-space:nowrap;padding-top:2px">' + langBtn('en', 'EN') + ' ' + langBtn('es', 'ES') + '</div></div>'
    + '<div style="background:#17171b;border:1px solid #2a2a31;border-top:0;border-radius:0 0 20px 20px;padding:18px 20px">';
  const foot = '<p style="color:#a49d93;font-size:13px" data-i18n="questions">' + S.questions + '</p></div>'
    + '<script>var I18N=' + jsonScript(CI) + ';var LANG=' + jsonScript(initLang) + ';'
    + 'function T(k){ return (I18N[LANG] && I18N[LANG][k]) || I18N.en[k] || k; }'
    + 'function setLang(l){ if(!I18N[l]) return; LANG=l; try{ localStorage.setItem("ghsCartLang", l); }catch(e){}'
    + ' document.documentElement.lang=l;'
    + ' document.querySelectorAll("[data-i18n]").forEach(function(n){ var v=T(n.getAttribute("data-i18n")); if(v) n.innerHTML=v; });'
    + ' document.querySelectorAll("[data-i18n-ph]").forEach(function(n){ var v=T(n.getAttribute("data-i18n-ph")); if(v) n.setAttribute("placeholder", v); });'
    + ' document.querySelectorAll("[data-lang-btn]").forEach(function(b){ b.style.background = b.getAttribute("data-lang-btn")===l ? "#e42535" : "transparent"; });'
    + ' if(typeof renderAmounts==="function") renderAmounts(); }'
    + 'document.querySelectorAll("[data-lang-btn]").forEach(function(b){ b.addEventListener("click", function(){ setLang(b.getAttribute("data-lang-btn")); }); });'
    + 'try{ var sv=localStorage.getItem("ghsCartLang"); if(sv && sv!==LANG && I18N[sv]) setLang(sv); }catch(e){}'
    + '</scr' + 'ipt></body>';
  if (c.status === 'cancelled') {
    return head + '<h2 style="margin-top:0;font-size:22px;font-weight:800" data-i18n="cancelledH">' + S.cancelledH + '</h2><p style="color:#a49d93" data-i18n="cancelledBody">' + S.cancelledBody + '</p>' + foot;
  }
  if (c.status === 'paid') {
    // v80.5 GAP-1: a cart whose ORDER was cancelled + refunded renders
    // the cancelled state — never the balance button and never a
    // "paid in full" the customer did not earn. Two signals, either
    // suffices: the void stamp the refund flow leaves on the cart, or
    // the linked request itself sitting Cancelled (which also covers
    // orders cancelled before this patch existed).
    const reqLinked805 = c.requestId ? db.requests.find(x => x.id === c.requestId) : null;
    if ((c.payment && c.payment.balanceVoid) || (reqLinked805 && reqLinked805.status === 'Cancelled')) {
      return head + '<h2 style="margin-top:0;font-size:22px;font-weight:800" data-i18n="orderCancelledH">' + S.orderCancelledH + '</h2><p style="color:#a49d93" data-i18n="orderCancelledBody">' + S.orderCancelledBody + '</p>' + foot;
    }
    // v69: materials adjustments (admin, append-only) render as their
    // own signed lines under the items — the customer sees exactly
    // what changed and why, in his page language.
    // v80.20: a kind:'travel' adjustment renders as its own sealed
    // line — "Travel — $25" / "Viaje — $25" — localized by the same
    // data-i18n repaint as every other string on this page.
    // v95: the pickup pair renders the same sealed way —
    // "Materials pickup service — $15" / "Materials processing (3%) — $3".
    const adjRows = (c.payment && Array.isArray(c.payment.adjustments) && c.payment.adjustments.length)
      ? c.payment.adjustments.map(a => a.kind === 'travel'
        ? '<p style="font-size:15px;margin:2px 0"><span data-i18n="travelLine">' + S.travelLine + '</span> — <b>' + usd(a.deltaCents / 100) + '</b></p>'
        : a.kind === 'pickup'
          ? '<p style="font-size:15px;margin:2px 0"><span data-i18n="pickupLine">' + S.pickupLine + '</span> — <b>' + usd(a.deltaCents / 100) + '</b></p>'
          : a.kind === 'processing'
            ? '<p style="font-size:15px;margin:2px 0"><span data-i18n="processingLine">' + S.processingLine + '</span> — <b>' + usd(a.deltaCents / 100) + '</b></p>'
            : '<p style="font-size:15px;margin:2px 0"><span data-i18n="adjLine">' + S.adjLine + '</span>: <b>' + (a.deltaCents < 0 ? '-' : '+') + usd(Math.abs(a.deltaCents) / 100) + '</b>' + (a.note ? ' <span style="color:#a49d93">— ' + escMail(a.note) + '</span>' : '') + '</p>').join('')
      : '';
    // v62: a cart in DEPOSIT state (40% in, balance outstanding) shows
    // the booked state + the balance with its own Pay button on this
    // same link; only when the balance lands does it render the
    // classic paid-in-full view.
    const balOut = c.payment && Number(c.payment.balanceCents) > 0 && !c.payment.balanceAt;
    if (balOut) {
      const balScript = '<script>document.getElementById("balBtn").addEventListener("click", async function(){ var b=this; b.disabled=true; document.getElementById("balMsg").textContent="..."; try{ var r=await fetch("/api/carts/' + c.id + '/checkout", { method:"POST", headers:{ "Content-Type":"application/json" }, body: JSON.stringify({ balance:true, lang:(function(){ try { return localStorage.getItem("ghsCartLang") || "en"; } catch(e){ return "en"; } })() }) }); var d=await r.json(); if(d.url){ location.href=d.url; } else { document.getElementById("balMsg").textContent=(d.error||"error"); b.disabled=false; } }catch(e){ document.getElementById("balMsg").textContent="connection error — try again"; b.disabled=false; } });</scr' + 'ipt>';
      return head + '<h2 style="margin-top:0;font-size:22px;font-weight:800;color:#2fbf71" data-i18n="depPaidH">' + S.depPaidH + '</h2>'
        + '<p><span data-i18n="titleCart">' + S.titleCart + '</span> <b>' + escMail(c.id) + '</b>' + (c.requestId ? ' <span data-i18n="paidOrder">' + S.paidOrder + '</span> <b>' + escMail(c.requestId) + '</b>' : '') + '</p>'
        + '<table style="width:100%;border-collapse:collapse;font-size:15px">' + tblHead + rows + '</table>'
        + adjRows
        + '<p style="font-size:17px;margin-bottom:2px"><span data-i18n="totalLabel">' + S.totalLabel + '</span> <b>' + usd((Number(c.payment.amountCents) || 0) / 100) + '</b></p>'
        + '<p style="font-size:17px;margin:2px 0"><span data-i18n="depPaidLine">' + S.depPaidLine + '</span> <b>' + usd((Number(c.payment.depositCents) || 0) / 100) + '</b></p>'
        + '<p style="font-size:20px;margin:2px 0"><span data-i18n="balLine">' + S.balLine + '</span> <b>' + usd((Number(c.payment.balanceCents) || 0) / 100) + '</b></p>'
        + '<p style="color:#a49d93;font-size:14px" data-i18n="depPaidBody">' + S.depPaidBody + '</p>'
        + '<button id="balBtn" style="background:#e42535;color:#fff;border:0;border-radius:14px;padding:14px 28px;font-weight:700;font-size:17px;cursor:pointer;width:100%;margin-top:8px">' + fillS(S.balanceBtn, { amt: usd((Number(c.payment.balanceCents) || 0) / 100) }) + '</button><p id="balMsg" style="color:#a49d93"></p>'
        + balScript + foot;
    }
    return head + '<h2 style="margin-top:0;font-size:22px;font-weight:800;color:#2fbf71" data-i18n="paidH">' + S.paidH + '</h2>'
      + '<p><span data-i18n="titleCart">' + S.titleCart + '</span> <b>' + escMail(c.id) + '</b> <span data-i18n="paidBodyA">' + S.paidBodyA + '</span>' + (c.requestId ? ' <span data-i18n="paidOrder">' + S.paidOrder + '</span> <b>' + escMail(c.requestId) + '</b>' : '') + '. <span data-i18n="paidBodyB">' + S.paidBodyB + '</span></p>'
      + '<table style="width:100%;border-collapse:collapse;font-size:15px">' + tblHead + rows + '</table>'
      + adjRows
      + '<p style="font-size:20px"><span data-i18n="totalPaid">' + S.totalPaid + '</span> <b>' + usd((c.payment && c.payment.amountCents ? c.payment.amountCents : 0) / 100) + '</b></p>' + foot;
  }
  const savings = money(c.listTotal - c.memberTotal);
  const memberBox = '<b data-i18n="memberAppliedH">' + S.memberAppliedH + '</b>';
  // v57 plan picker (Gabriel, live test): the join used to be HomeCare-
  // only with no way to choose. Checking the box now reveals radio rows
  // for all five paid plans (HomeCare pre-picked, today's default). The
  // 20% order discount belongs to HomeCare / HomeCare Plus ONLY: picking
  // a Yard plan keeps the totals at the regular price and says so right
  // there (yardNote) — no silent no-discount surprise at payment time.
  const planRow = (key, i18n, checked, extra) => '<label style="display:block;border:1px solid #33333b;border-radius:14px;padding:10px 12px;margin:6px 0;font-size:14px;cursor:pointer;background:#1b1b1f"><input type="radio" name="cPlan" value="' + key + '"' + (checked ? ' checked' : '') + ' style="margin-right:8px"> <span data-i18n="' + i18n + '">' + S[i18n] + '</span>' + (extra || '') + '</label>';
  // v61 (Gabriel): a personal invitation attached to THIS cart puts the
  // free month right here — the HomeCare $29 row carries the badge and
  // the join can claim it here; no separate invite link needed. The
  // other plans stay full price, exactly as he ordered.
  const fmInv = c.freeMonthInviteId ? invitesOf().find(i => i.id === c.freeMonthInviteId) : null;
  const freeMonth = !!(fmInv && inviteStatusOf(fmInv) === 'pending');
  // v74: the free month is for EVERYONE now — the HomeCare row carries
  // the tag whenever the offer applies to this viewer: an attached
  // invitation, a fresh visitor (the account they are about to create
  // is eligible by definition), or a logged-in account that never
  // used its free month and never held HomeCare. The tag is display
  // only — the server re-checks the real account's eligibility when
  // the checkout is created, and that check is what grants the trial.
  const hcFreeMonth = freeMonth || !user || homeCareTrialEligible(user);
  const freeTag = hcFreeMonth ? ' <b style="background:#1a9e4b;color:#fff;border-radius:6px;padding:1px 8px;font-size:12px;white-space:nowrap" data-i18n="freeMonthTag">' + S.freeMonthTag + '</b>' : '';
  const planPicker = '<div id="planPicker" style="display:none;margin-top:10px">'
    + planRow('homecare', 'planHomecare', true, freeTag)
    + planRow('plus1', 'planPlus1', false)
    + planRow('plus2', 'planPlus2', false)
    + planRow('yard1', 'planYard1', false)
    + planRow('yard2', 'planYard2', false)
    + '<p id="yardNote" style="display:none;color:#ffcf4d;background:#221a05;border:1px solid #6b5518;border-radius:14px;padding:8px 10px;font-size:13.5px;margin:8px 0 0"><span data-i18n="yardNote">' + S.yardNote + '</span></p>'
    + '</div>';
  const joinBlock = sessionMember
    ? '<div style="background:#0b2013;border:1px solid #1d5c38;border-radius:20px;padding:14px;margin-top:14px">' + memberBox + '<p style="margin:6px 0 0;color:#a49d93;font-size:14px" data-i18n="memberAppliedBody">' + S.memberAppliedBody + '</p></div>'
    : sessionYardMember
      ? '<div style="background:#0b2013;border:1px solid #1d5c38;border-radius:20px;padding:14px;margin-top:14px"><b data-i18n="yardActiveH">' + S.yardActiveH + '</b><p style="margin:6px 0 0;color:#a49d93;font-size:14px" data-i18n="yardActiveBody">' + S.yardActiveBody + '</p></div>'
      : '<div id="joinBox" style="background:#141414;border:2px solid #e42535;border-radius:20px;padding:16px;margin-top:14px">'
        + '<label style="display:block;font-size:16px"><input type="checkbox" id="cJoin" style="transform:scale(1.3);margin-right:8px"> <b data-i18n="joinLabel">' + S.joinLabel + '</b></label>'
        + (freeMonth ? '<p style="background:#0b2013;border:1px solid #1d5c38;border-radius:14px;padding:8px 10px;font-size:14.5px;margin:8px 0 0"><b data-i18n="inviteBanner">' + S.inviteBanner + '</b></p>' : '')
        + '<p id="joinBody" style="color:#a49d93;font-size:14px;margin:8px 0 0">' + fillS(S.joinBody, amounts) + '</p>'
        + planPicker
        + '<div id="joinPassRow" style="display:none;margin-top:10px"><label style="display:block;font-size:14px;color:#a49d93"><span data-i18n="passLabel">' + S.passLabel + '</span><input id="cPass" type="password" autocomplete="new-password" style="padding:12px;background:#1b1b1f;color:#e8e8ea;border:1px solid #33333b;border-radius:14px;width:100%;box-sizing:border-box;margin-top:4px"></label></div>'
        + '</div>'
        + '<div id="memberFound" style="display:none;background:#0b2013;border:1px solid #1d5c38;border-radius:20px;padding:14px;margin-top:14px">' + memberBox + '<p style="margin:6px 0 0;color:#a49d93;font-size:14px" data-i18n="memberFoundBody">' + S.memberFoundBody + '</p></div>';
  const inp = 'padding:12px;background:#1b1b1f;color:#e8e8ea;border:1px solid #33333b;border-radius:14px;width:100%;box-sizing:border-box;margin-top:4px';
  const lbl = 'display:block;margin:10px 0;font-size:14px;color:#a49d93';
  const startCents = Math.round((sessionMember ? c.memberTotal : c.listTotal) * 100);
  // v100: ONE split computation (cartSplit) feeds the due/balance
  // rows, the Pay button and the client-side DEP_/BAL_ vars, so the
  // page can never disagree with what checkout will charge. A payFull
  // cart shows the WHOLE total as due today and no balance row at all.
  const fullPay115 = cartPayFull(c); // v115: full-payment wording follows the EFFECTIVE flag (builder toggle OR a payFull service in the cart)
  const splitL100 = cartSplit(c, Math.round(c.listTotal * 100)), splitM100 = cartSplit(c, Math.round(c.memberTotal * 100)), splitStart100 = cartSplit(c, startCents);
  // v54 return banners: 'joined' renders only after the SERVER verified
  // the subscription with Stripe (the GET handler decides — page flags
  // alone never produce it); 'cancelled' is a plain friendly note.
  const noticeHtml = notice === 'joined'
    ? '<div style="background:#0b2013;border:1px solid #1d5c38;border-radius:20px;padding:12px 14px;margin-bottom:14px;font-size:14.5px" data-i18n="joinedNote">' + S.joinedNote + '</div>'
    : notice === 'joined-yard'
      ? '<div style="background:#0b2013;border:1px solid #1d5c38;border-radius:20px;padding:12px 14px;margin-bottom:14px;font-size:14.5px" data-i18n="joinedYardNote">' + S.joinedYardNote + '</div>'
      : notice === 'cancelled'
        ? '<div style="background:#221a05;border:1px solid #6b5518;border-radius:20px;padding:12px 14px;margin-bottom:14px;font-size:14.5px" data-i18n="cancelledNote">' + S.cancelledNote + '</div>'
        : '';
  return head
    + noticeHtml
    + '<h2 style="margin-top:0;font-size:22px;font-weight:800" data-i18n="titleCart">' + S.titleCart + '</h2>'
    + '<p style="color:#a49d93" data-i18n="intro">' + S.intro + '</p>'
    + '<table style="width:100%;border-collapse:collapse;font-size:15px">' + tblHead + rows + '</table>'
    + '<div style="margin-top:14px;background:#141414;border:2px solid #e42535;border-radius:20px;padding:16px">'
    + '<div style="display:flex;justify-content:space-between;font-size:15px"><span data-i18n="subtotalLabel">' + S.subtotalLabel + '</span><span id="ctSubtotal" data-l="' + usd(c.listTotal) + '" data-m="' + usd(c.memberTotal) + '">' + usd(c.listTotal) + '</span></div>'
    + (savings > 0 ? '<div id="ctSaveRow" style="display:' + (sessionMember ? 'flex' : 'none') + ';justify-content:space-between;font-size:15px;color:#2fbf71;font-weight:700;margin-top:2px"><span data-i18n="memberSavingsLabel">' + S.memberSavingsLabel + '</span><span>−' + usd(savings) + '</span></div>' : '')
    + '<div style="display:flex;justify-content:space-between;align-items:baseline;margin-top:4px"><span style="font-size:20px" data-i18n="totalLabel">' + S.totalLabel + '</span><b id="cartBigTotal" data-l="' + usd(c.listTotal) + '" data-m="' + usd(c.memberTotal) + '" style="font-size:20px">' + usd(sessionMember ? c.memberTotal : c.listTotal) + '</b></div>'
    + '<div style="display:flex;justify-content:space-between;font-size:15px;margin-top:6px"><span data-i18n="' + (fullPay115 ? 'dueFullLabel' : 'depositDueLabel') + '">' + (fullPay115 ? S.dueFullLabel : S.depositDueLabel) + '</span><b id="ctDeposit" style="font-size:21px" data-l="' + usd(splitL100.depositCents / 100) + '" data-m="' + usd(splitM100.depositCents / 100) + '">' + usd(splitStart100.depositCents / 100) + '</b></div>'
    + (fullPay115 ? '' : '<div style="display:flex;justify-content:space-between;font-size:15px;color:#a49d93"><span data-i18n="balanceDueLabel">' + S.balanceDueLabel + '</span><span id="ctBalance" data-l="' + usd(splitL100.balanceCents / 100) + '" data-m="' + usd(splitM100.balanceCents / 100) + '">' + usd(splitStart100.balanceCents / 100) + '</span></div>')
    + '</div>'
    + '<p style="color:#a49d93;font-size:13px">' + (cartHasMaterials ? '<span data-i18n="materialsNote">' + S.materialsNote + '</span>' : '<span data-i18n="laborNote">' + S.laborNote + '</span>') + '</p>'
    + '<div id="cartForm">'
    + '<h3 style="margin-bottom:2px;font-size:18px;font-weight:800" data-i18n="yourInfo">' + S.yourInfo + '</h3>'
    + '<label style="' + lbl + '"><span data-i18n="fullName">' + S.fullName + '</span><input id="cName" autocomplete="name" value="' + escMail(user ? user.name : (c.customerName || '')) + '" style="' + inp + '"></label>'
    + '<label style="' + lbl + '"><span data-i18n="phone">' + S.phone + '</span><input id="cPhone" type="tel" autocomplete="tel" value="' + escMail(user ? (user.phone || '') : '') + '" style="' + inp + '"></label>'
    + '<label style="' + lbl + '"><span data-i18n="email">' + S.email + '</span><input id="cEmail" type="email" autocomplete="email" value="' + escMail(user ? user.email : '') + '" style="' + inp + '"></label>'
    + '<label style="' + lbl + '"><span data-i18n="address">' + S.address + '</span><input id="cAddr" autocomplete="street-address" value="' + escMail(user ? (user.serviceAddress || '') : '') + '" style="' + inp + '"></label>'
    + '<label style="' + lbl + '"><span data-i18n="city">' + S.city + '</span><input id="cCity" autocomplete="address-level2" style="' + inp + '"></label>'
    // v124 (Gabriel, 2026-12-04): the When block belongs to BOOKINGS
    // (estimates + deposit carts). A payFull cart is an INVOICE — work
    // already done — so it renders NO date/time fields at all.
    + (fullPay115 ? '' : '<h3 style="margin-bottom:2px;font-size:18px;font-weight:800" data-i18n="whenH">' + S.whenH + '</h3>'
    + '<p style="color:#a49d93;font-size:13px;margin-top:0" data-i18n="whenNote">' + S.whenNote + '</p>'
    + '<div style="display:flex;gap:10px;flex-wrap:wrap"><label style="flex:1;min-width:150px;font-size:14px;color:#a49d93"><span data-i18n="prefDate">' + S.prefDate + '</span><input id="cDate" type="date" style="' + inp + '"></label>'
    + '<label style="flex:1;min-width:150px;font-size:14px;color:#a49d93"><span data-i18n="timeWindow">' + S.timeWindow + '</span><select id="cWin" style="' + inp + '"><option value="ASAP — first available" data-i18n="optAsap">' + S.optAsap + '</option><option value="Morning (8am–12pm)" data-i18n="optMorning">' + S.optMorning + '</option><option value="Afternoon (12pm–5pm)" data-i18n="optAfternoon">' + S.optAfternoon + '</option><option value="Evening (5pm–8pm)" data-i18n="optEvening">' + S.optEvening + '</option></select></label></div>'
    + '<label style="' + lbl + '"><span data-i18n="whenExtra">' + S.whenExtra + '</span><input id="cWhenText" data-i18n-ph="whenPh" placeholder="' + S.whenPh + '" style="' + inp + '"></label>')
    + joinBlock
    + '<h3 style="margin-bottom:2px;font-size:18px;font-weight:800" data-i18n="paymentH">' + S.paymentH + '</h3>'
    + '<button id="payBtn" style="background:#e42535;color:#fff;border:0;border-radius:14px;padding:14px 28px;font-weight:700;font-size:17px;cursor:pointer;width:100%;margin-top:12px">' + fillS(fullPay115 ? S.payFullBtn : S.payBtn, { amt: usd(splitStart100.depositCents / 100) }) + '</button>'
    + '<p id="payMsg" style="color:#a49d93"></p>'
    // v124: the embedded card form (Stripe Payment Element mounts
    // here, on THIS page) + the hard failure banner. Both start
    // hidden; the pay script reveals exactly one path — the mounted
    // card form, or the banner with the hosted fallback button.
    // NOTHING on this page may look like success: the only success
    // render is the server-side paid view after a verified payment.
    + '<div id="cardBox" style="display:none;margin-top:12px"><p id="cardLoading" style="color:#a49d93;font-size:14px" data-i18n="cardLoading">' + S.cardLoading + '</p><div id="cardElement" style="background:#1b1b1f;border:1px solid #33333b;border-radius:14px;padding:14px"></div>'
    + '<button id="cardPayBtn" style="background:#e42535;color:#fff;border:0;border-radius:14px;padding:14px 28px;font-weight:700;font-size:17px;cursor:pointer;width:100%;margin-top:12px">' + fillS(fullPay115 ? S.payFullBtn : S.payBtn, { amt: usd(splitStart100.depositCents / 100) }) + '</button>'
    + '<p id="cardMsg" style="color:#ff8f8f"></p></div>'
    + '<div id="payFailBanner" style="display:none;background:#2a0d10;border:2px solid #e42535;border-radius:16px;padding:18px;margin-top:14px">'
    + '<div style="font-size:19px;font-weight:800" data-i18n="failH">' + S.failH + '</div>'
    + '<p style="font-size:15px;margin:8px 0" data-i18n="failBody">' + S.failBody + '</p>'
    + '<button id="payFallbackBtn" style="background:#e42535;color:#fff;border:0;border-radius:14px;padding:14px 28px;font-weight:700;font-size:16px;cursor:pointer;width:100%"><span data-i18n="failBtn">' + S.failBtn + '</span></button>'
    + '<p id="payFailRef" style="color:#a49d93;font-size:12px;margin:8px 0 0"></p></div>'
    + '<p id="joinOrderNote" data-i18n="joinOrderNote" style="display:none;color:#a49d93;font-size:13.5px;margin:2px 0 0">' + S.joinOrderNote + '</p>'
    + '<p style="color:#a49d93;font-size:13px" data-i18n="' + (fullPay115 ? 'refundLineFull' : 'refundLine') + '">' + (fullPay115 ? S.refundLineFull : S.refundLine) + '</p>'
    + '<p style="color:#a49d93;font-size:13px" data-i18n="matVarNote">' + S.matVarNote + '</p>'
    + '</div>'
    + '<div id="cartDone" style="display:none"></div>'
    + '<script>var CART_ID=' + jsonScript(c.id) + ', LIST_C=' + Math.round(c.listTotal * 100) + ', MEMBER_C=' + Math.round(c.memberTotal * 100) + ', LIST_S=' + jsonScript(usd(c.listTotal)) + ', MEMBER_S=' + jsonScript(usd(c.memberTotal)) + ', SAVE_S=' + jsonScript(usd(savings)) + ';'
    + 'var STRIPE_PK=' + jsonScript(process.env.STRIPE_PUBLISHABLE_KEY || '') + ';' // v124: publishable key rendered server-side — the embedded form never waits on a config fetch (v80.1 CFG-stage lesson)
    + 'var DEP_L=' + splitL100.depositCents + ', DEP_M=' + splitM100.depositCents + ', BAL_L=' + splitL100.balanceCents + ', BAL_M=' + splitM100.balanceCents + ', PAY_FULL=' + (fullPay115 ? 'true' : 'false') + ';'
    + 'var memberApplied=' + (sessionMember ? 'true' : 'false') + ', joinPreview=false, loggedIn=' + (user ? 'true' : 'false') + ', FREE_MONTH=' + (hcFreeMonth ? 'true' : 'false') + ';'
    + 'function $(i){return document.getElementById(i);} function val(i){return $(i).value.trim();} function fmt(c){return "$"+(c/100).toFixed(2);}'
    + 'function fillT(s){ return String(s||"").replace("{list}",LIST_S).replace("{member}",MEMBER_S).replace("{save}",SAVE_S); }'
    + 'var PLANS={"homecare":{"name":"HomeCare","price":"$29","cents":2900,"disc":1},"plus1":{"name":"HomeCare Plus","price":"$100","cents":10000,"disc":1},"plus2":{"name":"HomeCare Plus","price":"$175","cents":17500,"disc":1},"yard1":{"name":"Yard Care","price":"$75","cents":7500,"disc":0},"yard2":{"name":"Yard Care","price":"$150","cents":15000,"disc":0}};'
    + 'function selPlan(){ var r=document.querySelector("input[name=cPlan]:checked"); return (r && PLANS[r.value]) ? r.value : "homecare"; }'
    + 'function joinOn(){ return !!($("cJoin") && $("cJoin").checked && !memberApplied); }'
    + 'function syncJoinPreview(){ joinPreview=joinOn() && !!PLANS[selPlan()].disc; }'
    + 'function fillPlan(s, pl){ return String(s||"").replace("{planName}", pl.name).replace("{price}", pl.price); }'
    + 'function jpost(u,b){return fetch(u,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b||{})}).then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d};});});}'
    + 'function renderAmounts(){ var asM=memberApplied||joinPreview; var cur=asM?MEMBER_C:LIST_C; var bt=$("cartBigTotal"); if(bt) bt.textContent=fmt(cur); var pb=$("payBtn"); if(pb && !pb.disabled){ var dueC=(asM?DEP_M:DEP_L); if(joinOn()){ dueC+=((FREE_MONTH && selPlan()==="homecare")?0:PLANS[selPlan()].cents); } pb.textContent=(PAY_FULL?T("payFullBtn"):T("payBtn")).replace("{amt}",fmt(dueC)); } var dp=$("ctDeposit"); if(dp) dp.textContent=asM?dp.getAttribute("data-m"):dp.getAttribute("data-l"); var bl=$("ctBalance"); if(bl) bl.textContent=asM?bl.getAttribute("data-m"):bl.getAttribute("data-l"); var sl=$("savingsLine"); if(sl) sl.textContent=fillT(T("savings")); var jb=$("joinBody"); if(jb) jb.textContent=fillT(T("joinBody")); document.querySelectorAll(".cEach,.cLine").forEach(function(n){ n.textContent=asM?n.getAttribute("data-m"):n.getAttribute("data-l"); }); document.querySelectorAll(".memHint").forEach(function(n){ n.style.display=asM?"none":""; }); var sr=$("ctSaveRow"); if(sr) sr.style.display=asM?"flex":"none"; var st=$("ctSubtotal"); if(st) st.textContent=joinPreview?st.getAttribute("data-m"):st.getAttribute("data-l"); var yn=$("yardNote"); if(yn) yn.style.display=(joinOn() && !PLANS[selPlan()].disc)?"block":"none"; var jn=$("joinOrderNote"); if(jn){ var on=joinOn(); jn.style.display=on?"block":"none"; if(on){ var pl=PLANS[selPlan()]; var depC=(asM?DEP_M:DEP_L); var dueJ=depC+((FREE_MONTH && selPlan()==="homecare")?0:pl.cents); var raw=PAY_FULL?((FREE_MONTH && selPlan()==="homecare")?T("joinOrderNoteFullFree"):(pl.disc?T("joinOrderNoteFull"):T("joinOrderNoteFullYard"))):((FREE_MONTH && selPlan()==="homecare")?T("joinOrderNoteFree"):(pl.disc?T("joinOrderNote"):T("joinOrderNoteYard"))); jn.textContent=fillPlan(raw, pl).replace("{dep}",fmt(depC)).replace("{due}",fmt(dueJ)); } } }'
    + 'function applyMemberUi(){ memberApplied=true; joinPreview=false; renderAmounts(); var jb=$("joinBox"); if(jb) jb.style.display="none"; var mf=$("memberFound"); if(mf) mf.style.display="block"; }'
    + 'if($("cJoin")){ $("cJoin").addEventListener("change",function(){ syncJoinPreview(); var pp=$("planPicker"); if(pp) pp.style.display=this.checked?"block":"none"; $("joinPassRow").style.display=(!loggedIn && this.checked)?"block":"none"; renderAmounts(); }); }'
    + 'document.querySelectorAll("input[name=cPlan]").forEach(function(r){ r.addEventListener("change",function(){ syncJoinPreview(); renderAmounts(); }); });'
    + 'if($("cEmail")){ $("cEmail").addEventListener("blur",function(){ if(memberApplied) return; var em=val("cEmail"); if(!/.+@.+\\..+/.test(em)) return; jpost("/api/carts/"+CART_ID+"/member-check",{email:em}).then(function(o){ if(o.ok && o.d.member) applyMemberUi(); }).catch(function(){}); }); }'
    + 'function buildWhen(){ var dEl=$("cDate"), wEl=$("cWin"), tEl=$("cWhenText"); if(!dEl || !wEl) return ""; var parts=[]; var d=dEl.value; var w=wEl.value; var t=tEl?val("cWhenText"):""; if(d) parts.push(d); if(w) parts.push(w); if(t) parts.push(t); return parts.join(" · ")||"ASAP — first available"; }'
    // v54: joining needs an app account BEFORE Stripe (the Checkout
    // session is created for that account server-side) — same signup /
    // login the page always did, minus the old in-page card step.
    + 'async function ensureAccount(){'
    + ' if(loggedIn) return; var pw=$("cPass").value; if(pw.length<8) throw new Error(T("errPass"));'
    + ' var su=await fetch("/api/signup",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:val("cName"),email:val("cEmail"),password:pw,phone:val("cPhone"),serviceAddress:val("cAddr"),role:"customer"})});'
    + ' if(su.status!==201 && su.status!==409){ var sd=await su.json().catch(function(){return{};}); throw new Error(sd.error||T("errSignup")); }'
    + ' var lr=await fetch("/api/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:val("cEmail"),password:pw})});'
    + ' if(!lr.ok) throw new Error(T("errLogin")); loggedIn=true; }'
    // v54→v124: the JOIN still happens on Stripe-hosted Checkout
    // (payHostedFlow below — a subscription + trial cannot ride a
    // bare PaymentIntent). The plain PAY step is embedded since v124
    // (payEmbeddedFlow): the server still decides the exact amount;
    // only the card form's home changed, from Stripe's page to this
    // one. payHostedFlow also remains the failure fallback door.
    + 'async function payHostedFlow(){ var m=$("payMsg"); var btn=$("payBtn"); function fail(t){ m.textContent=t; btn.disabled=false; renderAmounts(); }'
    + ' if(!val("cName")) return fail(T("errName")); if(!/.+@.+\\..+/.test(val("cEmail"))) return fail(T("errEmail")); if(!val("cAddr")) return fail(T("errAddr"));'
    + ' btn.disabled=true; btn.textContent=T("working"); m.textContent="";'
    + ' try{'
    + ' var wantJoin=!!($("cJoin") && $("cJoin").checked && !memberApplied);'
    + ' if(wantJoin){ btn.textContent=T("joining"); await ensureAccount(); }'
    + ' btn.textContent=T("processing");'
    + ' var o=await jpost("/api/carts/"+CART_ID+"/checkout",{name:val("cName"),phone:val("cPhone"),email:val("cEmail"),address:val("cAddr"),city:val("cCity"),when:buildWhen(),join:wantJoin,plan:wantJoin?selPlan():"",lang:LANG});'
    + ' if(!o.ok || !o.d.url) throw new Error((o.d && o.d.error)||T("errPay"));'
    + ' location.href=o.d.url;'
    + ' }catch(e){ fail(e.message); } }'
    // v124 embedded machinery: Stripe.js loads through a timed
    // injector (v80's lesson — a stuck load must FAIL, never hang);
    // the publishable key rides in the page (no CFG fetch stage);
    // every failure paints the hard banner with a stage ref and the
    // hosted fallback button. The card data only ever lives inside
    // Stripe's iframe; this page sees a clientSecret and a PI id.
    + 'var stripeObj124=null, elements124=null, embeddedCtx124=null, embeddedDone124=false;'
    + 'function loadStripeJs124(ms){ return new Promise(function(resolve){ if(typeof Stripe!=="undefined"){ resolve(true); return; } var done=false; function fin(ok){ if(done) return; done=true; resolve(!!ok && typeof Stripe!=="undefined"); } try{ var s=document.createElement("script"); s.src="https://js.stripe.com/v3/"; s.onload=function(){ fin(true); }; s.onerror=function(){ fin(false); }; document.head.appendChild(s); }catch(e){ fin(false); } setTimeout(function(){ fin(typeof Stripe!=="undefined"); }, ms||10000); }); }'
    + 'function showPayFail124(stage,msg){ var cb=$("cardBox"); if(cb) cb.style.display="none"; var b=$("payFailBanner"); if(b) b.style.display="block"; var r=$("payFailRef"); if(r) r.textContent=(stage?("ref: "+stage):"")+(msg?(" — "+msg):""); var pb=$("payBtn"); if(pb){ pb.style.display=""; pb.disabled=false; renderAmounts(); } var pm=$("payMsg"); if(pm) pm.textContent=""; }'
    + 'async function payEmbeddedFlow(){ var m=$("payMsg"); var btn=$("payBtn"); function fail(t){ m.textContent=t; btn.disabled=false; renderAmounts(); }'
    + ' if(!val("cName")) return fail(T("errName")); if(!/.+@.+\\..+/.test(val("cEmail"))) return fail(T("errEmail")); if(!val("cAddr")) return fail(T("errAddr"));'
    + ' btn.disabled=true; btn.textContent=T("working"); m.textContent="";'
    + ' var o=null; try{ o=await jpost("/api/carts/"+CART_ID+"/embedded-checkout",{name:val("cName"),phone:val("cPhone"),email:val("cEmail"),address:val("cAddr"),city:val("cCity"),when:buildWhen(),join:false,plan:"",lang:LANG}); }catch(e){ showPayFail124("NET",(e&&e.message)||""); return; }'
    + ' if(!o || !o.ok || !o.d || !o.d.clientSecret){ showPayFail124("PI",(o&&o.d&&o.d.error)||T("errPay")); return; }'
    + ' embeddedCtx124=o.d;'
    + ' if(!STRIPE_PK){ showPayFail124("CFG"); return; }'
    + ' var okJs=await loadStripeJs124(10000); if(!okJs){ showPayFail124("JS"); return; }'
    + ' try{ stripeObj124=Stripe(STRIPE_PK); elements124=stripeObj124.elements({clientSecret:o.d.clientSecret,appearance:{theme:"night",variables:{colorPrimary:"#e42535",borderRadius:"12px"}}}); }catch(e){ showPayFail124("INIT"); return; }'
    + ' var cb=$("cardBox"); cb.style.display="block"; btn.style.display="none";'
    + ' var pe=null; try{ pe=elements124.create("payment"); }catch(e){ showPayFail124("INIT"); return; }'
    + ' var ready124=false; pe.on("ready",function(){ ready124=true; var cl=$("cardLoading"); if(cl) cl.style.display="none"; });'
    + ' pe.on("loaderror",function(){ if(!embeddedDone124) showPayFail124("MOUNT"); });'
    + ' try{ pe.mount($("cardElement")); }catch(e){ showPayFail124("MOUNT"); return; }'
    + ' setTimeout(function(){ if(!ready124 && !embeddedDone124 && $("cardBox").style.display!=="none") showPayFail124("MOUNT"); },15000);'
    + ' var cpb=$("cardPayBtn"); if(cpb) cpb.textContent=(PAY_FULL?T("payFullBtn"):T("payBtn")).replace("{amt}",fmt(Math.round(Number(o.d.amount||0)*100)));'
    + ' if(cb.scrollIntoView) cb.scrollIntoView({behavior:"smooth",block:"center"}); }'
    + '$("cardPayBtn").onclick=async function(){ var cm=$("cardMsg"); var b=this; if(!stripeObj124 || !elements124 || !embeddedCtx124) return; b.disabled=true; cm.textContent=""; $("payMsg").textContent=T("processing");'
    + ' try{ var res=await stripeObj124.confirmPayment({elements:elements124,redirect:"if_required",confirmParams:{return_url:location.href.split("?")[0]+"?embeddedReturn=1&checkoutId="+embeddedCtx124.checkoutId}});'
    + ' if(res && res.error){ cm.textContent=(res.error.message||T("errPay")); b.disabled=false; $("payMsg").textContent=""; return; }'
    + ' var pi=res && res.paymentIntent; if(!pi || pi.status!=="succeeded"){ cm.textContent=T("errPay"); b.disabled=false; $("payMsg").textContent=""; return; }'
    + ' var o=await jpost("/api/carts/"+CART_ID+"/embedded-confirm",{checkoutId:embeddedCtx124.checkoutId,paymentIntentId:pi.id});'
    + ' if(!o || !o.ok){ showPayFail124("CONFIRM",(o&&o.d&&o.d.error)||T("errConfirm")); return; }'
    + ' embeddedDone124=true; location.href="/cart/"+CART_ID;'
    + ' }catch(e){ cm.textContent=(e&&e.message)||T("errPay"); b.disabled=false; $("payMsg").textContent=""; } };'
    + '$("payBtn").onclick=function(){ var wantJoin=!!($("cJoin") && $("cJoin").checked && !memberApplied); if(wantJoin){ payHostedFlow(); } else { payEmbeddedFlow(); } };'
    + 'var fbBtn=$("payFallbackBtn"); if(fbBtn) fbBtn.onclick=function(){ var b=$("payFailBanner"); if(b) b.style.display="none"; var pb=$("payBtn"); if(pb) pb.style.display=""; payHostedFlow(); };'
    // A redirect-based return (3DS bank page) lands back here with
    // ?embeddedReturn=1: the server verifies + settles, then the page
    // reloads into the server's own state render either way — the
    // flag alone never paints a success.
    + 'try{ var q124=new URLSearchParams(location.search); if(q124.get("embeddedReturn")==="1" && q124.get("checkoutId")){ jpost("/api/carts/"+CART_ID+"/embedded-confirm",{checkoutId:q124.get("checkoutId"),paymentIntentId:q124.get("payment_intent")||""}).then(function(){ location.href="/cart/"+CART_ID; }).catch(function(){ location.href="/cart/"+CART_ID; }); } }catch(e){}'
    + '</scr' + 'ipt>'
    + foot;
}

// Build a matching invoice from an approved estimate (public approval flow).
// Estimate line items carry over; the ASAP surcharge becomes its own line and
// the discount + appointment credit fold into the invoice discount, so the
// invoice total matches the estimate total exactly.
function invoiceFromEstimate(r) {
  const e = r.estimate || {};
  const items = (e.items || []).map(it => ({ description: it.description, qty: it.qty, unitPrice: it.unitPrice }));
  if (e.asapAmount > 0) items.push({ description: 'ASAP / Emergency (+25%)', qty: 1, unitPrice: e.asapAmount });
  const norm = normalizeInvoice({ items, discount: money((e.discountAmount || 0) + (e.credit || 0)) });
  const bookingDue = money(e.bookingDue || 0);
  // Deposit-first: the auto-invoice charges bookingDue now; the balance is
  // invoiced at completion. Falls back to the full total when bookingDue is
  // zero or covers everything.
  const depositMode = bookingDue > 0 && bookingDue < norm.total;
  const invItems = depositMode
    ? [{ description: 'Deposit to book — ' + (r.service || 'job') + ' (' + r.id + ')', qty: 1, unitPrice: bookingDue }]
    : norm.items;
  const invNorm = depositMode ? normalizeInvoice({ items: invItems }) : norm;
  const cust = db.users.find(u => u.id === r.customerId);
  const email = (r.customerEmail || (cust && cust.email) || '').toLowerCase();
  const inv = {
    id: linkId('INV'), customerName: r.customerName || (cust ? cust.name : ''), customerEmail: email,
    customerPhone: r.customerPhone || (cust && cust.phone) || '', customerId: r.customerId || '',
    jobId: '', requestId: r.id, items: invNorm.items, subtotal: invNorm.subtotal,
    discount: invNorm.discount, total: invNorm.total, status: 'sent',
    notes: depositMode
      ? 'Deposit for approved estimate ' + r.id + ' (job total ' + usd(norm.total) + '). Balance at completion: ' + usd(e.balanceDue) + '.'
      : 'Auto-created from your approved estimate (' + r.id + '). Due to book: ' + usd(e.bookingDue) + ' • Balance at completion: ' + usd(e.balanceDue) + '.',
    dueDate: '', createdAt: new Date().toISOString(), sentAt: new Date().toISOString(),
    paidAt: null, paidMethod: '', paidAmount: 0, stripeSessionId: ''
  };
  if (!inv.customerId && email) { const c = db.users.find(u => u.role === 'customer' && u.email === email); if (c) inv.customerId = c.id; }
  if (!Array.isArray(db.invoices)) db.invoices = [];
  db.invoices.push(inv);
  return inv;
}
function automationReady() { return mailReady() || googleReady(); }
async function googleAutomation(type, payload) {
  if (!automationReady()) return { attempted: false, sent: false, reason: 'Google Gmail automation is not connected yet' };
  try {
    const r = await fetch(GOOGLE_AUTOMATION_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: GOOGLE_AUTOMATION_SECRET, type, payload: payload || {}, sentAt: new Date().toISOString() }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.ok === false) return { attempted: true, sent: false, reason: data.error || ('Google automation returned ' + r.status) };
    return { attempted: true, sent: true, result: data };
  } catch (e) {
    console.error('google automation failed', type, e.message);
    return { attempted: true, sent: false, reason: e.message };
  }
}
function adminEmails() { return db.users.filter(u => u.role === 'admin' && u.email).map(u => u.email); }
function matchedWorkersForJob(j) {
  const city = (j.city || '').toLowerCase();
  // v41: a PAUSED worker ("No disponible por ahora") is not pinged about new
  // board jobs — no in-app alert, no job_posted email. He can still open
  // the app and browse the board himself; pausing never blocks his panel.
  return db.users.filter(u => u.role === 'worker' && u.status === 'active' && !workerPaused(u)).filter(w => {
    const areas = workerAreas(w);
    return !city || areas.some(a => a === 'any' || a.includes(city) || city.includes(a) || (a.includes('solano') && ['fairfield', 'vacaville', 'vallejo', 'suisun city', 'napa', 'dixon', 'benicia'].includes(city)));
  });
}
function requestAutomationPayload(r) {
  const cust = db.users.find(u => u.id === r.customerId);
  return {
    appUrl: APP_URL,
    businessEmail: BUSINESS_EMAIL,
    request: { id: r.id, customerName: r.customerName || (cust ? cust.name : ''), customerEmail: r.customerEmail || (cust ? cust.email : ''), customerPhone: r.customerPhone || (cust ? (cust.phone || '') : ''), service: r.service || '', description: r.description || '', city: r.city || '', address: r.address || '', when: r.when || '', estimateType: r.estimateType || '', membership: r.membership || '', status: r.status || '', quote: r.quote, quoteNote: r.quoteNote || '', estimate: r.estimate || null, lang: userLangOf(cust) || cleanLang(r.lang), createdAt: r.createdAt || '' },
    adminEmails: adminEmails()
  };
}
function jobWorkerAutomationPayload(j, workerList) {
  return {
    appUrl: APP_URL,
    businessEmail: BUSINESS_EMAIL,
    job: { id: j.id, status: j.status, service: j.service || '', city: j.city || '', description: j.description || '', when: j.when || '', payOffer: j.payOffer || 0, createdAt: j.createdAt || '' },
    workers: (workerList || matchedWorkersForJob(j)).map(w => ({ name: w.name, email: w.email, lang: userLangOf(w) })),
    adminEmails: adminEmails()
  };
}


// ---------- v46 charge audit: server-side menu catalog + totals ----------
// SERVER_MENU mirrors MENU_CATALOG in app/public/index.html EXACTLY (the
// suite parses both and fails on any drift). Prices/members/add-ons are
// NEVER taken from the client: POST /api/requests recomputes a menu
// order's totals here, so what the customer is charged always equals the
// catalog — a tampered or stale client can neither raise nor lower it.
// Add-on tuple: [price, nodisc(1|0), name].
const SERVER_MENU = {
  "closet-doors":{p:215,m:172},
  "door-slab-swap":{p:175,m:140,a:{"knob":[75,0,"Install a knob/lever on the new slab"],"deadbolt":[75,0,"Install a deadbolt on the new slab"],"haul-door":[50,1,"Haul away the old door"]}},
  "door-knob-install":{p:85,m:68},
  "deadbolt-install":{p:85,m:68},
  "deadbolt-knob-combo":{p:125,m:100},
  "smart-lock-install":{p:135,m:108},
  "door-adjustment":{p:85,m:68},
  "weatherstripping":{p:85,m:68},
  "screen-door-install":{p:175,m:140},
  "sliding-door-service":{p:135,m:108},
  "window-screen-repair":{p:85,m:68,a:{"extra-screen":[25,0,"Additional screen rescreen — same visit"]}},
  "pet-door-install":{p:175,m:140},
  "furniture-assembly":{p:125,m:100},
  "furniture-assembly-large":{p:215,m:172},
  "closet-organizer":{p:250,m:200},
  "floating-shelves":{p:125,m:100},
  "cabinet-hardware-install":{p:125,m:100},
  "baby-gate-install":{p:125,m:100},
  "picture-mirror-hanging":{p:125,m:100},
  "mirror-cabinet-install":{p:125,m:100},
  "curtain-rod-install":{p:85,m:68},
  "blinds-install":{p:85,m:68},
  "blinds-install-deal":{p:55,m:44},
  "baseboard-install":{p:250,m:200},
  "baseboard-repair":{p:135,m:108},
  "laminate-floor-repair":{p:250,m:200},
  "carpet-repair":{p:215,m:172},
  "transition-strip-install":{p:125,m:100},
  "drywall-patch-small":{p:150,m:120,a:{"paint-touchup":[75,0,"Primer / paint touch-up return visit"]}},
  "drywall-patch-medium":{p:250,m:200,a:{"paint-touchup":[75,0,"Primer / paint touch-up return visit"]}},
  "drywall-holes-set":{p:125,m:100,a:{"paint-touchup":[75,0,"Primer / paint touch-up return visit"]}},
  "paint-room":{p:325,m:260},
  "paint-room-large":{p:500,m:400},
  "paint-room-large-ceiling":{p:675,m:540},
  "accent-wall-painting":{p:225,m:180},
  "interior-door-painting":{p:85,m:68},
  "fence-picket-repair":{p:175,m:140},
  "fence-post-replacement":{p:125,m:100},
  "deck-board-replacement":{p:175,m:140},
  "gate-repair":{p:135,m:108},
  "tv-mounting":{p:175,m:140,a:{"raceway":[50,0,"Hide the cables (surface raceway)"],"soundbar":[75,0,"Mount my soundbar too"]}},
  "tv-mounting-large":{p:215,m:172,a:{"raceway":[50,0,"Hide the cables (surface raceway)"],"soundbar":[75,0,"Mount my soundbar too"]}},
  "soundbar-mounting":{p:125,m:100},
  "ceiling-fan":{p:135,m:108},
  "chandelier-swap":{p:135,m:108},
  "light-fixture-swap":{p:125,m:100},
  "exhaust-fan-swap":{p:175,m:140},
  "dimmer-switch-swap":{p:125,m:100,a:{"extra-dimmer":[75,0,"Additional dimmer / switch — same visit"]}},
  "smoke-co-detector-install":{p:125,m:100},
  "ring-doorbell":{p:125,m:100},
  "smart-thermostat-install":{p:135,m:108},
  "security-camera-install":{p:125,m:100,a:{"extra-camera":[75,0,"Additional wireless camera — same visit"]}},
  "garage-opener":{p:375,m:300},
  "holiday-lights":{p:215,m:172},
  "holiday-lights-two-story":{p:295,m:236},
  "holiday-lights-takedown":{p:85,m:68},
  "holiday-lights-takedown-two-story":{p:225,m:180},
  "tree-combo-small":{p:199,m:199,a:{"tree-lights":[15,1,"Add lights installation — we hang your lights, $15 per strand (lights not included)"],"tree-decorating":[15,1,"Add full decorating — we decorate your tree your way, $15 per package (you supply the decorations)"]}},
  "tree-combo-medium":{p:299,m:299,a:{"tree-lights":[15,1,"Add lights installation — we hang your lights, $15 per strand (lights not included)"],"tree-decorating":[15,1,"Add full decorating — we decorate your tree your way, $15 per package (you supply the decorations)"]}},
  "tree-combo-premium":{p:499,m:499,a:{"tree-lights":[15,1,"Add lights installation — we hang your lights, $15 per strand (lights not included)"],"tree-decorating":[15,1,"Add full decorating — we decorate your tree your way, $15 per package (you supply the decorations)"]}},
  "window-ac-install":{p:250,m:200},
  "faucet-replacement":{p:135,m:108},
  "toilet-replacement":{p:215,m:172,a:{"haul-toilet":[50,1,"Remove & haul away the old toilet"]}},
  "toilet-repair":{p:125,m:100},
  "garbage-disposal-swap":{p:175,m:140,a:{"haul-disposal":[50,1,"Haul away the old disposal"]}},
  "showerhead-swap":{p:85,m:68},
  "tub-shower-recaulk":{p:135,m:108},
  "grab-bar-install":{p:125,m:100,a:{"extra-grab-bar":[75,0,"Additional grab bar — same visit"]}},
  "p-trap-swap":{p:135,m:108},
  "bidet-seat-install":{p:135,m:108},
  "dryer-vent-cleaning":{p:135,m:108},
  "washer-dryer-hookup":{p:135,m:108},
  "drain-unclog":{p:175,m:140,a:{"extra-drain":[75,0,"Additional drain unclog — same visit"]}},
  "dishwasher-swap":{p:200,m:160},
  "vanity-swap":{p:250,m:200,a:{"haul-vanity":[50,1,"Haul away the old vanity"]}},
  "bathroom-accessories-install":{p:125,m:100},
  "hose-bibb-swap":{p:135,m:108},
  "water-heater":{p:700,m:560},
  "gutter-cleaning":{p:175,m:140},
  "gutter-cleaning-two-story":{p:250,m:200},
  "pressure-washing":{p:175,m:140,a:{"trash-bin-cleaning":[50,0,"Trash bin cleaning (2 bins)"]}},
  "pressure-washing-large":{p:250,m:200,a:{"trash-bin-cleaning":[50,0,"Trash bin cleaning (2 bins)"]}},
  "yard-cleanup":{p:175,m:140},
  "sprinkler-irrigation":{p:135,m:108},
  "green-waste":{p:250,m:200},
  "junk-minimum":{p:250,m:200},
  "junk-medium":{p:325,m:260},
  "junk-large":{p:425,m:340},
  "junk-full":{p:650,m:520},
  "junk-single-item":{p:150,m:120},
  "appliance-removal":{p:150,m:120},
  "mattress-removal":{p:125,m:100},
  "garage-cleanout":{p:325,m:260},
  "debris-removal":{p:325,m:260},
  "mailbox-install":{p:175,m:140},
  "fuel-pump-replacement":{p:350,m:280},
  "fuel-pump-tank-drop":{p:450,m:360},
  "battery-replacement":{p:125,m:100},
  "check-engine-diagnostics":{p:85,m:68},
  "oil-change":{p:85,m:68,a:{"filter-swap":[50,0,"Air / cabin filter swap"]}},
  "brake-pads":{p:125,m:100,a:{"rotors":[85,0,"Add rotors (per pair)"]}},
  "alternator-replacement":{p:175,m:140},
  "alternator-difficult":{p:250,m:200},
  "starter-replacement":{p:250,m:200},
  "belt-hose-replacement":{p:135,m:108},
  "spark-plug-replacement":{p:135,m:108},
  "spark-plug-v6v8":{p:215,m:172},
  "turbo-replacement":{p:450,m:360},
  "headlight-replacement":{p:85,m:68},
  "heavy-furniture-move":{p:200,m:160}
};
// v82: ESTIMATE-FIRST services — they live in the catalog (and in the
// master list) carrying a FROM price, but they are NEVER orderable at
// that price: no cart, no checkout, no menu order and no tech sales
// cart may price one. The customer books them through the free
// photo-estimate / estimate request flow and the Team confirms the
// exact price on the estimate. (Gabriel 2026-11-03: the turbo is
// "desde $450" — nunca plano sin estimado; the Land Rover lesson.)
const ESTIMATE_FIRST_SERVICES = { 'turbo-replacement': true };
function isEstimateFirst(serviceId) { return !!ESTIMATE_FIRST_SERVICES[serviceId]; }
// v80.28 BÚSQUEDA: the account's menu favorites / recents only ever
// hold REAL catalog ids — validated here against SERVER_MENU (the one
// price source), deduped, order preserved, capped. Anything else a
// client sends (stale ids, junk) is dropped, never stored.
function cleanMenuIdList(v, cap) {
  const out = [];
  if (Array.isArray(v)) {
    for (const x of v) {
      if (typeof x === 'string' && SERVER_MENU[x] && out.indexOf(x) < 0) out.push(x);
      if (out.length >= cap) break;
    }
  }
  return out;
}
// v116 (Gabriel, 2026-11-22): QUANTITY add-ons — priced PER PACKAGE,
// the customer picks how many. Only the two tree-combo add-ons work
// this way: tree-lights ($15 per strand of the customer's own lights,
// installed) and tree-decorating ($15 per package of the customer's
// own decorations, installed). The cap lives here, outside the
// catalog (same pattern as PAYFULL_SERVICE_IDS); every other add-on
// stays a plain checkbox counted exactly once — a qty sent for it is
// ignored, never multiplied.
const ADDON_QTY_MAX = { 'tree-lights': 20, 'tree-decorating': 20 };
function addonQtyFor(aid, rawQty) {
  const cap = ADDON_QTY_MAX[aid] || 0;
  if (!cap) return 1;
  const q = Math.round(Number(rawQty) || 1);
  return Math.min(cap, Math.max(1, q));
}
function serverMenuTotals(serviceId, addonIds, isMember, asap) {
  const svc = SERVER_MENU[serviceId];
  if (!svc) return null;
  if (isEstimateFirst(serviceId)) return null; // v82: estimate-first is never priced as a menu order
  const addons = svc.a || {};
  let extrasSum = 0, discSum = 0, nodiscSum = 0;
  const extras = [];
  for (const entry of (addonIds || [])) {
    const aid = typeof entry === 'string' ? entry : (entry && entry.id);
    const a = addons[aid];
    if (!a) return null;
    // v116: a quantity add-on contributes unit price x packages; the
    // extra carries its qty so every surface can show "x N" honestly.
    const q = addonQtyFor(aid, (entry && typeof entry === 'object') ? entry.qty : 1);
    const linePrice = a[0] * q;
    extrasSum += linePrice;
    if (a[1]) nodiscSum += linePrice; else discSum += linePrice;
    extras.push({ id: aid, name: a[2], price: a[0], qty: q, nodisc: !!a[1] });
  }
  const list = svc.p + extrasSum;
  const member = svc.m + Math.round(discSum * 0.8) + nodiscSum;
  let due = isMember ? member : list;
  let asapFee = 0;
  if (asap) {
    // v80.7 fix #31 (audit #31): the ASAP +25% rides on LABOR only —
    // the service plus its DISCOUNTABLE add-ons, at the price actually
    // paid (member-discounted for members). Nodisc haul-away add-ons
    // are pass-through and are NEVER urgency-multiplied (mirrors the
    // estimate math in estCoreTotals, where materials stay out too).
    const laborDue = isMember ? (svc.m + Math.round(discSum * 0.8)) : (svc.p + discSum);
    asapFee = Math.round(laborDue * 0.25);
    due += asapFee;
  }
  return { list, member, due, asapFee, extras };
}
// ---------- v78: multi-service cart totals (guest cart / embedded checkout) ----------
// The Amazon-style cart holds SEVERAL catalog services at once. Every
// line is priced by the SAME serverMenuTotals the single-service flow
// uses (identical member math: catalog member price + discounted
// add-ons at 0.8 + nodisc add-ons in full), multiplied by the line
// quantity — client-sent prices are never read. An unknown service or
// add-on id poisons the WHOLE cart (null), never a guessed price.
function serverCartTotals(items, isMember) {
  if (!Array.isArray(items) || !items.length || items.length > 20) return null;
  const lines = [];
  let list = 0, member = 0;
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') return null;
    const serviceId = cleanText(raw.serviceId, 60);
    const svc = SERVER_MENU[serviceId];
    if (!svc) return null;
    const qty = Math.round(Number(raw.qty) || 1);
    if (!(qty >= 1 && qty <= 10)) return null;
    const addonEntries = [];
    for (const x of (Array.isArray(raw.addons) ? raw.addons.slice(0, 8) : [])) {
      const aid = cleanText(typeof x === 'string' ? x : (x && x.id), 40);
      if (!aid || !svc.a || !svc.a[aid]) return null;
      if (!addonEntries.some(e => e.id === aid)) addonEntries.push({ id: aid, qty: (x && typeof x === 'object') ? x.qty : 1 });
    }
    const t = serverMenuTotals(serviceId, addonEntries, isMember, false);
    if (!t) return null;
    const line = { serviceId, qty, extras: t.extras, unitList: t.list, unitMember: t.member, lineList: t.list * qty, lineMember: t.member * qty };
    line.lineDue = (isMember ? line.lineMember : line.lineList);
    lines.push(line);
    list += line.lineList; member += line.lineMember;
  }
  return { lines, list, member, due: isMember ? member : list };
}

// ---------- v102: CONTACT ASSISTANT (Gabriel, approved 2026-11-09; built 2026-11-10) ----------
// Deterministic, rule-based chat assistant — NO free-form AI, NO external
// LLM calls. Its prices come ONLY from SERVER_MENU (the same catalog the
// menu, carts and charge audit use): if a price changes in the catalog,
// the assistant's quotes change with it — it never quotes from memory,
// never invents a price and never hardcodes one. Source of the rules:
// ~/workspace/ghs-app/ASISTENTE-BASE-ENTRENAMIENTO.md (spec sections are
// cited inline). Hard rules that live here and are never broken:
//  - deposit law via depositSplit (<= $300 -> $50 flat, else 40%);
//  - member -20% on LABOR shown as its OWN line, headline = list price;
//  - menu prices are LABOR ONLY (the customer buys materials);
//  - the +$25 travel charge is NEVER added or promised (Gabriel decides
//    it case by case at the final payment — spec 2.4);
//  - concrete is NEVER a menu price: it always escalates (spec 2.7);
//  - holiday-lights installs are PHOTO-FIRST (v122, Gabriel 2026-11-27):
//    never a flat quote sight-unseen — standard rooflines start at the
//    menu price, steep roofs and peaks are priced BY ZONE by Gabriel
//    from the photo (the Becky / American Canyon rule); take-downs are
//    NOT this flow and keep their normal handling;
//  - estimate-route work, > $1,000, complaints, out-of-coverage and
//    "talk to a person" escalate with the 6 capture points of spec 5;
//  - escalation NEVER promises a response time or hour — the promise is
//    Gabriel's PERSONAL attention, Monday-Saturday (spec 5 + PENDIENTES);
//  - the only public number is (707) 862-3773 and the only domain shared
//    is generalhandymans.app (spec 2.10).
// Sessions are in-memory conversation state (like the v101 limiters — a
// restart forgets them, acceptable for a chat). Escalations and carts are
// NOT session state: they land in db.requests / db.carts and persist.
const ASSISTANT_PUBLIC_PHONE = '(707) 862-3773';
const ASSISTANT_COVERAGE_CITIES = ['fairfield', 'suisun city', 'vacaville', 'vallejo', 'benicia', 'dixon', 'rio vista', 'american canyon', 'napa'];
const ASSISTANT_OUTSIDE_CITIES = ['sacramento', 'oakland', 'san francisco', 'san jose', 'stockton', 'santa rosa', 'berkeley', 'fremont', 'hayward', 'richmond', 'pittsburg', 'brentwood', 'modesto', 'fresno', 'los angeles', 'san diego'];
// Routing table: common problem words (EN+ES) -> a REAL catalog id.
// nameEn/nameEs are display labels only — every price is read live from
// SERVER_MENU at quote time. est:true marks estimate-first services
// (never priced, always escalate — v82 law rides along).
const ASSISTANT_ROUTES = [
  { id: 'p-trap-swap', trade: 'plumbing', nameEn: 'P-Trap Replacement', nameEs: 'Cambio de sifón (trampa P)', kw: ['leak under the sink', 'leaks under the sink', 'dripping under the sink', 'moja abajo del sink', 'moja debajo del fregadero', 'gotea bajo el fregadero', 'gotea debajo del sink', 'fuga bajo el fregadero', 'p-trap', 'p trap', 'sifon', 'trampa p', 'under sink leak'] },
  { id: 'drain-unclog', trade: 'plumbing', nameEn: 'Drain Unclog — Basic', nameEs: 'Destape de drenaje — básico', kw: ['clogged drain', 'drain clogged', 'clog', 'drain is slow', 'destapar', 'drenaje tapado', 'tapado el drenaje', 'tapo el drenaje', 'se tapo', 'esta tapado', 'tapado', 'tapada', 'desague tapado', 'no baja el agua'] },
  { id: 'faucet-replacement', trade: 'plumbing', nameEn: 'Faucet Replacement', nameEs: 'Cambio de llave / grifo', kw: ['faucet', 'grifo', 'llave de agua', 'llave del bano', 'mezcladora'] },
  { id: 'toilet-repair', trade: 'plumbing', nameEn: 'Toilet Repair', nameEs: 'Reparación de inodoro', kw: ['toilet runs', 'toilet running', 'toilet leaks', 'toilet leak', 'inodoro', 'sanitario', 'taza del bano', 'wc '] },
  { id: 'toilet-replacement', trade: 'plumbing', nameEn: 'Toilet Replacement', nameEs: 'Cambio de inodoro', kw: ['replace toilet', 'new toilet', 'install toilet', 'cambiar inodoro', 'instalar inodoro', 'poner inodoro nuevo'] },
  { id: 'garbage-disposal-swap', trade: 'plumbing', nameEn: 'Garbage Disposal Replacement', nameEs: 'Cambio de triturador', kw: ['garbage disposal', 'disposal', 'triturador'] },
  { id: 'showerhead-swap', trade: 'plumbing', nameEn: 'Showerhead Replacement', nameEs: 'Cambio de regadera', kw: ['showerhead', 'shower head', 'regadera', 'ducha'] },
  { id: 'water-heater', trade: 'plumbing', nameEn: 'Water Heater Installation', nameEs: 'Instalación de calentador de agua', kw: ['water heater', 'calentador de agua', 'boiler', 'no hot water', 'sin agua caliente'] },
  { id: 'washer-dryer-hookup', trade: 'plumbing', nameEn: 'Washer / Dryer Hookup', nameEs: 'Conexión de lavadora / secadora', kw: ['washer hookup', 'dryer hookup', 'lavadora', 'secadora'] },
  { id: 'tv-mounting', trade: 'electrical', nameEn: 'TV Mounting (up to 65")', nameEs: 'Montaje de TV (hasta 65")', kw: ['tv mounting', 'mount my tv', 'mount a tv', 'hang my tv', 'hang a tv', 'montar tv', 'montar la tv', 'montaje de tv', 'montaje tv', 'tv mount', 'colgar la tv', 'colgar tv', 'instalar tv', 'instalar la tv', 'television'] },
  { id: 'tv-mounting-large', trade: 'electrical', nameEn: 'TV Mounting (over 65")', nameEs: 'Montaje de TV (más de 65")', kw: ['mount 75', 'mount 85', 'big tv mount', 'tv grande'] },
  { id: 'ceiling-fan', trade: 'electrical', nameEn: 'Ceiling Fan Install / Swap', nameEs: 'Instalación / cambio de ventilador de techo', kw: ['ceiling fan', 'ventilador de techo', 'abanico de techo'] },
  { id: 'light-fixture-swap', trade: 'electrical', nameEn: 'Light Fixture Swap', nameEs: 'Cambio de lámpara', kw: ['light fixture', 'lampara', 'cambiar lampara', 'no light', 'sin luz', 'light not working'] },
  { id: 'ring-doorbell', trade: 'electrical', nameEn: 'Ring / Video Doorbell Install', nameEs: 'Instalación de timbre con video', kw: ['doorbell', 'ring doorbell', 'timbre'] },
  { id: 'smoke-co-detector-install', trade: 'electrical', nameEn: 'Smoke / CO Detector Install', nameEs: 'Instalación de detectores de humo / CO', kw: ['smoke detector', 'detector de humo', 'carbon monoxide'] },
  { id: 'security-camera-install', trade: 'electrical', nameEn: 'Security Camera Install', nameEs: 'Instalación de cámara de seguridad', kw: ['security camera', 'camera install', 'camara de seguridad'] },
  { id: 'exhaust-fan-swap', trade: 'electrical', nameEn: 'Bathroom Exhaust Fan Swap', nameEs: 'Cambio de extractor de baño', kw: ['exhaust fan', 'extractor'] },
  { id: 'door-adjustment', trade: 'carpentry', nameEn: 'Door Adjustment', nameEs: 'Ajuste de puerta', kw: ['door sticks', 'door wont close', 'door won\'t close', 'door fell', 'puerta caida', 'puerta no cierra', 'puerta atorada', 'puerta se cayo', 'hinge', 'bisagra'] },
  { id: 'door-knob-install', trade: 'carpentry', nameEn: 'Door Knob / Lever Install', nameEs: 'Instalación de perilla / manija', kw: ['door knob', 'doorknob', 'perilla', 'chapa de puerta'] },
  { id: 'deadbolt-install', trade: 'carpentry', nameEn: 'Deadbolt Install', nameEs: 'Instalación de cerrojo', kw: ['deadbolt', 'cerrojo'] },
  { id: 'smart-lock-install', trade: 'carpentry', nameEn: 'Smart Lock Install', nameEs: 'Instalación de cerradura inteligente', kw: ['smart lock', 'cerradura inteligente'] },
  { id: 'drywall-patch-small', trade: 'carpentry', nameEn: 'Drywall Patch — Small', nameEs: 'Parche de drywall — chico', kw: ['drywall hole', 'hole in the wall', 'hoyo en la pared', 'agujero en la pared', 'parche'] },
  { id: 'furniture-assembly', trade: 'carpentry', nameEn: 'Furniture Assembly', nameEs: 'Armado de muebles', kw: ['assemble furniture', 'furniture assembly', 'ikea', 'armar mueble', 'armado de mueble'] },
  { id: 'picture-mirror-hanging', trade: 'carpentry', nameEn: 'Picture / Mirror Hanging', nameEs: 'Colgar cuadros / espejos', kw: ['hang a mirror', 'hang pictures', 'colgar espejo', 'colgar cuadro'] },
  { id: 'curtain-rod-install', trade: 'carpentry', nameEn: 'Curtain Rod Install', nameEs: 'Instalación de cortinero', kw: ['curtain rod', 'curtain rods', 'hang curtains', 'hang curtain', 'curtains', 'curtain', 'cortinero', 'cortinas', 'colgar cortinas', 'instalar cortinas', 'poner cortinas'] },
  { id: 'blinds-install', trade: 'carpentry', nameEn: 'Blinds Install (1-3 windows)', nameEs: 'Instalación de persianas (1-3 ventanas)', kw: ['blinds', 'persianas', 'instalar persianas', 'poner persianas', 'window blinds'] },
  { id: 'paint-room', trade: 'carpentry', nameEn: 'Paint One Room', nameEs: 'Pintura de un cuarto', kw: ['paint a room', 'paint my room', 'pintar un cuarto', 'pintar cuarto', 'pintura de cuarto'] },
  { id: 'fence-picket-repair', trade: 'carpentry', nameEn: 'Fence Picket Repair', nameEs: 'Reparación de cerca', kw: ['fence repair', 'fence picket', 'fence fixed', 'fix my fence', 'fence broken', 'fence', 'reparar cerca', 'cerca rota', 'arreglar la cerca'] },
  { id: 'yard-cleanup', trade: 'gardening', nameEn: 'Yard Cleanup', nameEs: 'Limpieza de yarda', kw: ['yard cleanup', 'clean my yard', 'overgrown', 'limpieza de yarda', 'limpiar la yarda', 'limpiar yarda', 'yarda abandonada', 'overgrown yard'] },
  { id: 'gutter-cleaning', trade: 'gardening', nameEn: 'Gutter Cleaning', nameEs: 'Limpieza de canales / canalones', kw: ['gutter', 'canalones', 'canales de lluvia'] },
  { id: 'pressure-washing', trade: 'gardening', nameEn: 'Pressure Washing — Standard Area', nameEs: 'Lavado a presión — área estándar', kw: ['pressure wash', 'power wash', 'lavado a presion'] },
  { id: 'junk-minimum', trade: 'gardening', nameEn: 'Junk Removal — Minimum Load', nameEs: 'Retiro de escombro — carga mínima', kw: ['junk removal', 'haul junk', 'haul away', 'get rid of', 'retirar escombro', 'sacar basura', 'tirar basura', 'junk'] },
  { id: 'junk-medium', trade: 'gardening', nameEn: 'Junk Removal — Medium Load', nameEs: 'Retiro de escombro — carga mediana', kw: ['medium load', 'carga mediana', 'media carga', 'a room of furniture', 'un cuarto de muebles'] },
  { id: 'junk-large', trade: 'gardening', nameEn: 'Junk Removal — Large Load', nameEs: 'Retiro de escombro — carga grande', kw: ['large load', 'big load', 'carga grande', 'half a garage', 'medio garaje'] },
  { id: 'junk-full', trade: 'gardening', nameEn: 'Junk Removal — Full Load (truck & trailer)', nameEs: 'Retiro de escombro — carga completa', kw: ['full load', 'truck and trailer', 'carga completa', 'house cleanout', 'limpieza de casa completa'] },
  { id: 'junk-single-item', trade: 'gardening', nameEn: 'Single-Item Pickup', nameEs: 'Retiro de un solo artículo', kw: ['single item pickup', 'one item pickup', 'pick up a couch', 'pickup a couch', 'remove a couch', 'remove my couch', 'couch removal', 'sofa removal', 'remove a sofa', 'haul away a couch', 'haul away my couch', 'one bulky item', 'just one item', 'couch', 'sofa', 'retirar un sillon', 'quitar un sillon', 'recoger un sillon', 'un solo articulo', 'retirar un mueble', 'sillon'] },
  { id: 'appliance-removal', trade: 'gardening', nameEn: 'Appliance Removal', nameEs: 'Retiro de electrodomésticos', kw: ['appliance removal', 'remove my fridge', 'remove the fridge', 'refrigerator removal', 'haul away the fridge', 'haul away my fridge', 'fridge removal', 'remove my refrigerator', 'remove a refrigerator', 'remove my washer', 'haul away the washer', 'remove my dryer', 'haul away my dryer', 'remove the water heater', 'haul away the water heater', 'old appliance', 'fridge', 'refrigerator', 'washer', 'dryer', 'water heater', 'quitar la nevera', 'retirar la nevera', 'nevera vieja', 'nevera', 'quitar el refrigerador', 'retirar el refrigerador', 'refrigerador', 'quitar la lavadora', 'retirar la lavadora', 'lavadora', 'quitar la secadora', 'retirar la secadora', 'secadora', 'quitar el calentador', 'electrodomestico'] },
  { id: 'mattress-removal', trade: 'gardening', nameEn: 'Mattress Removal', nameEs: 'Retiro de colchón', kw: ['mattress removal', 'remove my mattress', 'remove a mattress', 'haul away a mattress', 'mattress disposal', 'dispose of a mattress', 'box spring', 'mattress', 'colchon', 'quitar el colchon', 'retirar el colchon', 'sacar el colchon'] },
  { id: 'garage-cleanout', trade: 'gardening', nameEn: 'Garage Cleanout', nameEs: 'Limpieza total de garaje', kw: ['garage cleanout', 'clean out my garage', 'clean out the garage', 'cleanout', 'clean my garage', 'garage full of junk', 'limpieza de garaje', 'limpiar el garaje', 'limpiar mi garaje', 'vaciar el garaje', 'garaje lleno'] },
  { id: 'debris-removal', trade: 'gardening', nameEn: 'Construction Debris Removal', nameEs: 'Retiro de escombro de construcción', kw: ['construction debris', 'debris removal', 'remove debris', 'remodel debris', 'renovation debris', 'drywall debris', 'escombro de construccion', 'escombros de construccion', 'retirar escombros', 'sacar escombros', 'escombro'] },
  { id: 'sprinkler-irrigation', trade: 'gardening', nameEn: 'Sprinkler / Irrigation Repair', nameEs: 'Reparación de sprinklers / riego', kw: ['sprinkler', 'irrigation', 'riego', 'aspersor'] },
  { id: 'battery-replacement', trade: 'mechanic', nameEn: 'Car Battery Replacement', nameEs: 'Cambio de batería de carro', kw: ['car battery', 'battery died', 'bateria del carro', 'bateria muerta', 'no arranca bateria'] },
  { id: 'oil-change', trade: 'mechanic', nameEn: 'Oil Change & Fluids', nameEs: 'Cambio de aceite y fluidos', kw: ['oil change', 'cambio de aceite'] },
  { id: 'brake-pads', trade: 'mechanic', nameEn: 'Brake Pads (per pair)', nameEs: 'Pastillas de freno (por par)', kw: ['brake pads', 'brakes', 'frenos', 'pastillas de freno', 'balatas'] },
  { id: 'starter-replacement', trade: 'mechanic', nameEn: 'Starter Replacement', nameEs: 'Cambio de motor de arranque', kw: ['starter', 'motor de arranque', 'marcha del carro', 'car clicks no start', 'wont start', 'won\'t start', 'clicks and wont start', 'no arranca', 'no enciende', 'no prende'] },
  { id: 'check-engine-diagnostics', trade: 'mechanic', nameEn: 'Check-Engine Diagnostics', nameEs: 'Diagnóstico de check engine', kw: ['check engine', 'diagnostic', 'diagnostico', 'luz del motor'] },
  { id: 'turbo-replacement', trade: 'mechanic', est: true, nameEn: 'Turbo Replacement', nameEs: 'Cambio de turbo', kw: ['turbo'] },
  { id: 'alternator-replacement', trade: 'mechanic', nameEn: 'Alternator Replacement — Easy', nameEs: 'Cambio de alternador — fácil', kw: ['alternator', 'alternador'] }
];
const ASSISTANT_TRADE_WORDS = {
  plumbing: ['plumb', 'plomer', 'sink', 'fregadero', 'pipe', 'tuberia', 'leak', 'fuga', 'gotea', 'water', 'agua'],
  electrical: ['electric', 'elec', 'outlet', 'enchufe', 'switch', 'apagador', 'breaker', 'light', 'luz'],
  carpentry: ['carpint', 'wood', 'madera', 'door', 'puerta', 'cabinet', 'gabinete'],
  gardening: ['yard', 'yarda', 'jardin', 'garden', 'lawn', 'cesped', 'grass'],
  mechanic: ['mechanic', 'mecan', 'carro', 'coche', 'engine', 'motor', 'vehicle', 'vehiculo']
};
function assistantNorm(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9ñ ]+/g, ' ').replace(/\s+/g, ' ').trim(); }
// ---------- v106: BOT FUNNEL COUNTERS (Gabriel, 2026-11-15) ----------
// Lightweight persistent counters in db.botStats, following the
// trafficOf() lazy-store pattern. Conversations have no durable record
// (sessions live in the in-memory Map below), so counting starts at
// v106 and the admin panel labels the start date — historical numbers
// are never invented. Bot carts and escalations ALSO exist as real
// records (assistant carts + assistantCase requests); the admin
// endpoint reports both views, each labeled for what it is.
function botStatsOf() {
  if (!db.botStats || typeof db.botStats !== 'object' || Array.isArray(db.botStats)) db.botStats = { since: new Date().toISOString(), conversations: 0, carts: 0, escalations: 0 };
  const b = db.botStats;
  if (!b.since) b.since = new Date().toISOString();
  for (const k of ['conversations', 'carts', 'escalations']) if (typeof b[k] !== 'number' || !(b[k] >= 0)) b[k] = 0;
  return b;
}
function botStatsBump(key) { const b = botStatsOf(); b[key] = (Number(b[key]) || 0) + 1; save(); }
const assistantSessions = new Map();
function assistantSession(sessionId) {
  const sid = /^[\w-]{4,64}$/.test(sessionId || '') ? sessionId : ('AS-' + crypto.randomBytes(6).toString('hex').toUpperCase());
  let s = assistantSessions.get(sid);
  if (!s) {
    if (assistantSessions.size > 500) { const first = assistantSessions.keys().next().value; if (first) assistantSessions.delete(first); }
    s = { id: sid, lang: 'en', serviceId: '', addonIds: [], asap: false, isMember: false, name: '', phone: '', email: '', address: '', city: '', serviceText: '', photos: [], pendingEscalation: '', transcript: [], createdAt: Date.now() };
    assistantSessions.set(sid, s);
    botStatsBump('conversations'); // v106: a brand-new session = a new conversation
  }
  s.touchedAt = Date.now();
  return s;
}
function assistantRoute(text) {
  const t = ' ' + assistantNorm(text) + ' ';
  let best = null, bestScore = 0, tie = null;
  for (const r of ASSISTANT_ROUTES) {
    let score = 0;
    for (const kw of r.kw) { const k = assistantNorm(kw); if (k && t.includes(k)) score += k.length >= 8 ? 3 : 2; }
    if (score > bestScore) { best = r; bestScore = score; tie = null; }
    else if (score && score === bestScore && best && r.id !== best.id) tie = r;
  }
  if (!best) {
    for (const trade of Object.keys(ASSISTANT_TRADE_WORDS)) {
      if (ASSISTANT_TRADE_WORDS[trade].some(w => t.includes(assistantNorm(w)))) return { tradeOnly: trade };
    }
    return null;
  }
  return { route: best, tie };
}
const ASSISTANT_JUNK_IDS = ['junk-minimum', 'junk-medium', 'junk-large', 'junk-full', 'junk-single-item', 'appliance-removal', 'mattress-removal', 'garage-cleanout', 'debris-removal', 'green-waste'];
function assistantQuoteFor(serviceId, addonIds, isMember, asap) {
  const t = serverMenuTotals(serviceId, addonIds || [], !!isMember, !!asap);
  if (!t) return null;
  const due = t.due, member = t.member;
  const split = depositSplit(Math.round(due * 100));
  const mSplit = depositSplit(Math.round(member * 100));
  return { serviceId, list: t.list, member, due, asapFee: t.asapFee || 0, extras: t.extras, memberSavings: money(t.list - member), deposit: split.depositCents / 100, balance: split.balanceCents / 100, memberDeposit: mSplit.depositCents / 100, memberBalance: mSplit.balanceCents / 100 };
}
function assistantSuggestedAddons(serviceId) {
  const svc = SERVER_MENU[serviceId];
  if (!svc || !svc.a) return [];
  return Object.keys(svc.a).map(aid => ({ id: aid, name: svc.a[aid][2], price: svc.a[aid][0], nodisc: !!svc.a[aid][1] }));
}
const ASSISTANT_T = {
  greeting: { en: 'Hi, this is General Handyman Solutions. We do carpentry, electrical, plumbing, yard work and mobile mechanic service across Solano County. Tell me what you need fixed, or send a photo and we\'ll take it from there.', es: 'Hola, somos General Handyman Solutions. Hacemos carpintería, electricidad, plomería, jardinería y mecánica móvil en Solano County. Dime qué necesitas arreglar, o manda una foto y de ahí arrancamos.' },
  coverage: { en: 'We cover Solano County — Fairfield, Vacaville, Vallejo and the surrounding cities. Mobile mechanic service is Fairfield / Vacaville / Vallejo. Send me your address and what you need, and I\'ll confirm we can take it.', es: 'Cubrimos Solano County — Fairfield, Vacaville, Vallejo y las ciudades de la zona. La mecánica móvil es Fairfield / Vacaville / Vallejo. Mándame tu dirección y qué necesitas, y te confirmo si lo podemos tomar.' },
  memberships: { en: 'HomeCare Plus is our main plan: $100/mo with 1 yard visit included (or $175/mo with 2) — members get 20% off labor on the whole menu. HomeCare is $29/mo and your first month is free. Yard Care is $75/mo for 1 yard visit a month or $150 for 2. And the FREE plan is $0. HomeCare cancels anytime. You can join right in the app: generalhandymans.app', es: 'HomeCare Plus es nuestro plan principal: $100/mes con 1 visita de yarda incluida (o $175/mes con 2) — los miembros tienen 20% de descuento en labor en todo el menú. HomeCare cuesta $29/mes y tu primer mes es gratis. Yard Care es $75/mes por 1 visita de yarda al mes o $150 por 2. Y el plan GRATIS es $0. HomeCare se cancela cuando quieras. Te puedes unir en la app: generalhandymans.app' },
  deposit: { en: 'Booking is simple: your link shows the full price, you pay the deposit to hold your date, and the balance is only due when the job is done. Deposits are $50 flat on jobs up to $300, and 40% on jobs over $300. Everything runs through the app — no cash needed to book.', es: 'Apartar es simple: tu link muestra el precio completo, pagas el depósito para apartar tu fecha, y el saldo se paga solo cuando el trabajo está terminado. El depósito es $50 fijo en trabajos de hasta $300, y 40% en trabajos de más de $300. Todo va por la app — no necesitas efectivo para apartar.' },
  materials: { en: 'Our menu prices are labor only — normally you buy the materials and we install them. If you\'d rather we supply them, we add them as a priced line: materials are paid in full upfront, plus the deposit for the work. That way everything\'s on site the day we come.', es: 'Nuestros precios del menú son solo mano de obra — normalmente tú compras los materiales y nosotros los instalamos. Si prefieres que los suplamos nosotros, los agregamos como línea cotizada: los materiales se pagan completos por adelantado, más el depósito del trabajo. Así todo está en el sitio el día que llegamos.' },
  hours: { en: 'You can reach us at (707) 862-3773, or order anytime in the app: generalhandymans.app — the menu, prices and booking are all right there. Gabriel\'s personal attention runs Monday to Saturday.', es: 'Nos puedes contactar al (707) 862-3773, u ordenar a cualquier hora en la app: generalhandymans.app — el menú, los precios y el apartado están ahí. La atención personal de Gabriel es de lunes a sábado.' },
  photoFree: { en: 'You can also send a photo right here in this chat — the photo estimate is free. Add your address and phone and Gabriel will price exactly what\'s there.', es: 'También puedes mandar una foto aquí mismo en este chat — el estimado por foto es gratis. Agrega tu dirección y tu teléfono y Gabriel cotiza exactamente lo que hay.' },
  junkAsk: { en: 'Quick check so we price the right load: what items are going, and about how much space do they take? You can also send a photo right here — the photo estimate is free, and the final price follows the actual load.', es: 'Revisión rápida para cotizar la carga correcta: ¿qué artículos se van y más o menos cuánto espacio ocupan? También puedes mandar una foto aquí mismo — el estimado por foto es gratis, y el precio final sigue la carga real.' },
  escalation: { en: 'That one needs Gabriel\'s eyes on it — it\'s not a fixed menu price. I\'ve got your info and photos saved, and Gabriel will reply to you personally. His personal attention runs Monday to Saturday. You can also reach the team anytime at (707) 862-3773.', es: 'Ese trabajo necesita que Gabriel lo revise — no es precio fijo del menú. Ya guardé tus datos y tus fotos, y Gabriel te va a responder personalmente. Su atención personal es de lunes a sábado. También puedes contactar al equipo cuando quieras al (707) 862-3773.' },
  askDetails: { en: 'So Gabriel has everything, tell me: your name, your phone, the job address, and in your own words what you need. You can add photos right here too.', es: 'Para que Gabriel tenga todo, dime: tu nombre, tu teléfono, la dirección del trabajo y, en tus palabras, qué necesitas. También puedes agregar fotos aquí mismo.' },
  fallback: { en: 'Let me get you to the right place. We do carpentry, electrical, plumbing, yard work and mobile mechanic work. Tell me what\'s going on in your own words — for example "it leaks under the sink" — or send a photo and I\'ll route it.', es: 'Déjame llevarte al lugar correcto. Hacemos carpintería, electricidad, plomería, jardinería y mecánica. Dime qué pasa en tus palabras — por ejemplo "se moja abajo del sink" — o manda una foto y lo enruto.' }
};
function assistantEscalationReply(s) { return ASSISTANT_T.escalation[s.lang] + ' ' + ASSISTANT_T.askDetails[s.lang]; }
function assistantLightsReply(s) {
  // v122: the starting prices are read live from SERVER_MENU, like every
  // other assistant quote — if the catalog changes, this text follows.
  const one = SERVER_MENU['holiday-lights'] ? SERVER_MENU['holiday-lights'].p : 215;
  const two = SERVER_MENU['holiday-lights-two-story'] ? SERVER_MENU['holiday-lights-two-story'].p : 295;
  if (s.lang === 'es') return 'Las luces navideñas se cotizan con una foto de tu casa — así el precio queda exacto. Para un techo estándar, trabajando desde la escalera, la instalación empieza en $' + one + ' de una planta y $' + two + ' de dos plantas — solo mano de obra, tú pones las luces. Los techos inclinados y los picos se cotizan por zonas cuando Gabriel ve la foto, para que nunca pagues precio plano por un techo que no es plano. Manda una foto del frente de tu casa aquí mismo con el botón de la cámara (es gratis), llena tu nombre, teléfono y dirección, y toca «Mandárselo a Gabriel» — él te confirma tu precio exacto personalmente. Su atención es de lunes a sábado.';
  return 'Holiday lights are priced from a photo of your house — that\'s how the price stays exact. For a standard roofline, working from a ladder, installs start at $' + one + ' for one story and $' + two + ' for two stories — labor only, you supply the lights. Steep roofs and peaks are priced by zone once Gabriel sees the photo, so you never pay a flat price for a roof that isn\'t flat. Send a photo of the front of your house right here with the camera button (it\'s free), fill in your name, phone and address, and tap "Send it to Gabriel" — he\'ll confirm your exact price personally. His attention runs Monday to Saturday.';
}
function assistantQuoteText(s, q) {
  const route = ASSISTANT_ROUTES.find(r => r.id === q.serviceId);
  const name = route ? (s.lang === 'es' ? route.nameEs : route.nameEn) : q.serviceId;
  const lines = [];
  if (s.lang === 'es') {
    lines.push('Ese tiene precio fijo en nuestro menú: ' + name + ' — $' + q.list + ', solo mano de obra.');
    for (const e of q.extras) lines.push('Incluye: ' + e.name + ' — $' + (e.price * (e.qty || 1)) + '.');
    if (q.asapFee) lines.push('Servicio ASAP: +$' + q.asapFee + ' (25% sobre la labor). Total: $' + q.due + '.');
    lines.push('Precio de miembro (HomeCare/Plus): $' + q.member + ' — el descuento de miembro es su propia línea: −$' + q.memberSavings + ' (−20% en labor).');
    lines.push('Depósito para apartar: $' + q.deposit + ' · Saldo al terminar: $' + q.balance + '.');
    lines.push('Si quieres, te genero tu link de apartado aquí mismo. ¿Me confirmas tu nombre, teléfono y dirección?');
  } else {
    lines.push('That one\'s a fixed price on our menu: ' + name + ' — $' + q.list + ', labor only.');
    for (const e of q.extras) lines.push('Includes: ' + e.name + ' — $' + (e.price * (e.qty || 1)) + '.');
    if (q.asapFee) lines.push('ASAP service: +$' + q.asapFee + ' (25% on labor). Total: $' + q.due + '.');
    lines.push('Member price (HomeCare/Plus): $' + q.member + ' — the member discount is its own line: −$' + q.memberSavings + ' (−20% on labor).');
    lines.push('Deposit to book: $' + q.deposit + ' · Balance when the job is done: $' + q.balance + '.');
    lines.push('If you want, I\'ll generate your booking link right here. Can you confirm your name, phone and address?');
  }
  if (ASSISTANT_JUNK_IDS.includes(q.serviceId)) lines.push(ASSISTANT_T.junkAsk[s.lang]);
  return lines.join('\n');
}
function assistantDetectCity(text) {
  const t = assistantNorm(text);
  for (const c of ASSISTANT_OUTSIDE_CITIES) if (t.includes(c)) return { city: c, outside: true };
  for (const c of ASSISTANT_COVERAGE_CITIES) if (t.includes(c)) return { city: c, outside: false };
  return null;
}
function assistantClassify(text) {
  const t = ' ' + assistantNorm(text) + ' ';
  if (/concrete|concreto|cemento|sidewalk|banqueta|driveway|entrada de carros| slab /.test(t)) return { kind: 'escalate', reason: 'concrete' };
  if (/talk to a person|speak to a person|real person|human|hablar con una persona|con una persona|una persona real|humano|encargado|gabriel en persona|owner|dueno/.test(t)) return { kind: 'escalate', reason: 'human_requested' };
  if (/complaint|complain|refund|queja|reclamo|devolucion|bad job|mal trabajo|not happy|no quede contento/.test(t)) return { kind: 'escalate', reason: 'complaint' };
  if (/remodel|remodelacion|whole house|toda la casa|complete floor|piso completo|full floor|new circuit|circuito nuevo|electrical panel|panel electrico|gas line|linea de gas|structural|estructural|permit|permiso|multi day|varios dias|deck build|build a deck|cerca completa|complete fence|transmission|transmision|engine rebuild|internal engine/.test(t)) return { kind: 'escalate', reason: 'estimate_route' };
  return null;
}
function assistantHandleMessage(s, rawText) {
  const text = cleanText(rawText, 1000);
  const t = ' ' + assistantNorm(text) + ' ';
  s.transcript.push({ from: 'customer', text, at: new Date().toISOString() });
  if (s.transcript.length > 40) s.transcript = s.transcript.slice(-40);
  if (text) s.serviceText = s.serviceText || text;
  const cityHit = assistantDetectCity(text);
  if (cityHit && cityHit.outside) { s.pendingEscalation = 'out_of_coverage'; s.city = cityHit.city; return { reply: assistantEscalationReply(s), action: 'escalate', reason: 'out_of_coverage' }; }
  if (cityHit) s.city = cityHit.city;
  const cls = assistantClassify(text);
  if (cls) { s.pendingEscalation = cls.reason; return { reply: assistantEscalationReply(s), action: 'escalate', reason: cls.reason }; }
  if (/asap|same day|hoy mismo|urgent|urgente|emergency|emergencia/.test(t)) s.asap = true;
  // v122 (Gabriel, 2026-11-27): holiday-lights installs are photo-first.
  // A flat quote sight-unseen is how a steep roof gets sold at a standard
  // price (Becky). Lights intent routes to Gabriel WITH the house photo;
  // the reply frames the standard-roofline starting prices from the menu
  // and the client form opens on the escalate action, so the case lands
  // in admin with the photo attached. Take-downs are NOT this flow.
  if (!/take ?down|takedown|remove|quitar|retirar|bajar|desinstalar/.test(t) && /christmas lights|holiday lights|xmas lights|roofline lights|permanent lights|permanent outdoor lights|govee|luces de navidad|luces navidenas|hang my lights|hang the lights|put up my lights|put up the lights|poner las luces|poner mis luces|instalar las luces|colgar las luces/.test(t)) {
    s.pendingEscalation = 'lights_photo_quote';
    return { reply: assistantLightsReply(s), action: 'escalate', reason: 'lights_photo_quote' };
  }
  if (/price|how much|cuesta|cuanto|precio|cost|cotiz|quote/.test(t) || true) {
    const found = assistantRoute(text);
    if (found && found.route) {
      const route = found.route;
      if (route.est || isEstimateFirst(route.id)) { s.pendingEscalation = 'estimate_route'; return { reply: assistantEscalationReply(s), action: 'escalate', reason: 'estimate_route' }; }
      // natural add-ons the spec names (TV example): raceway + soundbar
      if (route.id === 'tv-mounting' || route.id === 'tv-mounting-large') {
        if (/raceway|cable|cables|esconder|hide/.test(t) && !s.addonIds.includes('raceway')) s.addonIds.push('raceway');
        if (/soundbar|sound bar|barra de sonido/.test(t) && !s.addonIds.includes('soundbar')) s.addonIds.push('soundbar');
      }
      s.serviceId = route.id;
      const q = assistantQuoteFor(route.id, s.addonIds, s.isMember, s.asap);
      if (!q) { s.pendingEscalation = 'estimate_route'; return { reply: assistantEscalationReply(s), action: 'escalate', reason: 'estimate_route' }; }
      if (q.due > 1000) { s.pendingEscalation = 'over_1000'; return { reply: assistantEscalationReply(s), action: 'escalate', reason: 'over_1000' }; }
      const out = { reply: assistantQuoteText(s, q), action: 'quote', quote: q, suggestedAddons: assistantSuggestedAddons(route.id).filter(a => !s.addonIds.includes(a.id)) };
      if (found.tie) out.clarify = [route.id, found.tie.id];
      return out;
    }
    if (found && found.tradeOnly) {
      const trades = { plumbing: ['Plumbing', 'Plomería'], electrical: ['Electrical', 'Electricidad'], carpentry: ['Carpentry', 'Carpintería'], gardening: ['Yard work', 'Jardinería'], mechanic: ['Mobile mechanic', 'Mecánica móvil'] };
      const nm = trades[found.tradeOnly] ? trades[found.tradeOnly][s.lang === 'es' ? 1 : 0] : found.tradeOnly;
      return { reply: (s.lang === 'es' ? 'Eso suena a ' + nm + '. ' : 'That sounds like ' + nm + '. ') + ASSISTANT_T.fallback[s.lang] + ' ' + ASSISTANT_T.photoFree[s.lang], action: 'clarify', trade: found.tradeOnly };
    }
  }
  if (/membership|membresia|homecare|miembro|member|planes|plans/.test(t)) return { reply: ASSISTANT_T.memberships[s.lang], action: 'info' };
  if (/deposit|deposito|apartar|book|reserva|booking/.test(t)) return { reply: ASSISTANT_T.deposit[s.lang], action: 'info' };
  if (/material/.test(t)) return { reply: ASSISTANT_T.materials[s.lang], action: 'info' };
  if (/cover|cobertura|area|zona|ciudad|city|where|donde/.test(t)) return { reply: ASSISTANT_T.coverage[s.lang], action: 'info' };
  if (/hours|horario|hora|contact|contacto|telefono|phone number|llamar/.test(t)) return { reply: ASSISTANT_T.hours[s.lang], action: 'info' };
  if (/hola|hello|hi|buenas|hey/.test(t) && t.length < 30) return { reply: ASSISTANT_T.greeting[s.lang], action: 'info' };
  return { reply: ASSISTANT_T.fallback[s.lang] + ' ' + ASSISTANT_T.photoFree[s.lang], action: 'clarify' };
}
function assistantCreateCase(s, fields) {
  const name = cleanText(fields.name || s.name, 80);
  const phone = cleanText(fields.phone || s.phone, 40);
  const address = cleanText(fields.address || s.address, 300);
  const city = cleanText(fields.city || s.city, 80);
  const serviceText = cleanText(fields.serviceText || s.serviceText, 500);
  if (!name || !phone || !address || !serviceText) return { error: 'name, phone, address and the service in your words are all needed' };
  const reason = cleanText(fields.reason || s.pendingEscalation || 'off_menu', 60);
  const summary = 'Assistant escalation (' + reason + '): ' + serviceText.slice(0, 160) + '\n' + 'Captured in the app chat — ' + (s.photos.length ? s.photos.length + ' photo(s) attached' : 'no photos') + (city ? ' · ' + city : '') + '. Gabriel: personal attention, no time was promised.';
  const r = { id: linkId('GHS'), customerId: null, customerName: name, customerEmail: cleanText(fields.email || s.email, 160).toLowerCase(), customerPhone: phone, service: serviceText.slice(0, 120), description: summary, city, address, when: '', estimateType: 'photo', membership: 'none', estimateDue: 0, status: 'New', quote: null, quoteNote: '', estimate: null, menuOrder: null, photos: s.photos.slice(0, 6), messages: [{ from: 'customer', name, text: serviceText, at: new Date().toISOString() }, { from: 'team', name: 'General Handyman Solutions Assistant', text: summary, at: new Date().toISOString() }], lang: s.lang, source: 'assistant', assistantCase: { reason, sixPoints: { name, phone, address, serviceText, photos: s.photos.length, summary }, transcript: s.transcript.slice(-20), serviceId: s.serviceId || '', createdAt: new Date().toISOString() }, createdAt: new Date().toISOString() };
  db.requests.push(r);
  botStatsBump('escalations'); // v106: the case landed — count the escalation
  notifyAdmins('request', 'New assistant case ' + r.id + ' (' + reason + '): ' + r.service + ' in ' + (city || '') + ' from ' + name + '.');
  save();
  return { request: r, summary };
}
function assistantCreateCart(s, fields) {
  if (!s.serviceId || !SERVER_MENU[s.serviceId]) return { error: 'pick a menu service first' };
  if (isEstimateFirst(s.serviceId)) return { error: 'estimate-first service — it is quoted on an estimate, never sold at a menu price' };
  const q = assistantQuoteFor(s.serviceId, s.addonIds, s.isMember, s.asap);
  if (!q) return { error: 'could not price this order' };
  if (q.due > 1000) return { error: 'over the $1,000 menu guardrail — this escalates to Gabriel', escalate: 'over_1000' };
  const svc = SERVER_MENU[s.serviceId];
  const route = ASSISTANT_ROUTES.find(r => r.id === s.serviceId);
  const items = [{ serviceId: s.serviceId, name: cleanText(fields.serviceName, 120) || (route ? route.nameEn : s.serviceId), qty: 1, unitPrice: svc.p, lineTotal: money(svc.p), memberUnit: svc.m }];
  for (const e of q.extras) items.push({ serviceId: '', name: e.name, qty: 1, unitPrice: e.price, lineTotal: money(e.price), memberUnit: e.nodisc ? e.price : money(e.price * 0.8), addonOf: s.serviceId, addonId: e.id });
  const totals = cartTotals(items);
  const c = { id: linkId('CRT'), items, listTotal: totals.listTotal, memberTotal: totals.memberTotal, note: 'Created by the app contact assistant (chat).' + (s.asap ? ' ASAP requested.' : ''), customerName: cleanText(fields.name || s.name, 80), customerPhone: cleanText(fields.phone || s.phone, 40), customerEmail: cleanText(fields.email || s.email, 160).toLowerCase(), lang: s.lang, status: 'open', customer: null, memberApplied: !!s.isMember, payPi: '', payment: null, requestId: '', paidAt: null, createdBy: 'assistant', assistantPhotos: s.photos.slice(0, 6), source: 'assistant', createdAt: new Date().toISOString() };
  cartsOf().push(c);
  botStatsBump('carts'); // v106: the bot built a real cart — count it
  save();
  const due = s.isMember ? totals.memberTotal : totals.listTotal;
  const split = depositSplit(Math.round(due * 100));
  return { cart: c, link: cartLink(c), totals: { list: totals.listTotal, member: totals.memberTotal, due, deposit: split.depositCents / 100, balance: split.balanceCents / 100 } };
}

// ---------- v80.12 TRÁFICO Y DINERO (Gabriel, 2026-11-01) ----------
// Two admin-only sections he asked for ("Necesito eso en mi página
// admin — y tráfico", plus the massive audit's item #10):
//  (1) TRÁFICO — first-party view counters (aggregate daily buckets in
//      db.traffic, by day and acquisition source; NEVER per-visitor
//      records, no fingerprinting, no external analytics, no background
//      jobs — a counter moves only when a real page view posts the
//      beacon), the funnel built from records the app already keeps
//      (link carts, signups, order deposits, first real membership
//      charges), admin-entered ad spend, and CAC = spend ÷ NEW PAYING
//      members from that source in the same window — the number his
//      $36 ad-test kill rule runs on ($20 spent / 0 signups -> off).
//  (2) DINERO — one view of where the money sits: deposits collected
//      with a balance still out, everything receivable, tech payouts
//      waiting by state (awaiting_worker_setup spelled out, per tech),
//      captain overrides accrued, this month's membership payment
//      failures, and the live Stripe balance / next payout.
// "First real charge" gets its own stamp (u.firstRealChargeAt) at the
// exact four moments a real membership charge lands — the same sites
// where v80.11 awards the referral bounty — because until now that
// moment was never recorded on the customer record.
const TRACK_VIEWS = ['home', 'menu', 'join', 'cart'];
function trafficOf() { if (!db.traffic || typeof db.traffic !== 'object' || Array.isArray(db.traffic)) db.traffic = {}; return db.traffic; }
function adSpendOf() { if (!Array.isArray(db.adSpend)) db.adSpend = []; return db.adSpend; }
function paymentFailuresOf() { if (!Array.isArray(db.paymentFailures)) db.paymentFailures = []; return db.paymentFailures; }
function dayKeyOf(ts) { const d = ts ? new Date(ts) : new Date(); return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10); }
function stampFirstRealCharge(u) { if (u && u.role === 'customer' && !u.firstRealChargeAt) u.firstRealChargeAt = new Date().toISOString(); }
function recordTrafficView(view, rawSrc) {
  const t = trafficOf();
  const day = dayKeyOf();
  let d = t[day];
  if (!d || typeof d !== 'object') d = t[day] = { total: { views: 0, home: 0, menu: 0, join: 0, cart: 0 }, bySource: {} };
  if (!d.bySource || typeof d.bySource !== 'object') d.bySource = {};
  const sk = sanitizeSource(rawSrc) || 'direct';
  let s = d.bySource[sk];
  if (!s) s = d.bySource[sk] = { views: 0, home: 0, menu: 0, join: 0, cart: 0 };
  d.total.views++; d.total[view]++; s.views++; s[view]++;
  const keys = Object.keys(t).sort();
  if (keys.length > 120) keys.slice(0, keys.length - 120).forEach(k => delete t[k]); // ~4 months of daily buckets, then the oldest fall off
  save();
}
function trafficWindow(range) {
  const days = range === 'today' ? 1 : (range === '30d' ? 30 : 7);
  const start = new Date(); start.setUTCHours(0, 0, 0, 0); start.setUTCDate(start.getUTCDate() - (days - 1));
  return { days, startMs: start.getTime(), startKey: start.toISOString().slice(0, 10), endKey: dayKeyOf() };
}
function tsInWindow(ts, startMs) { const t = ts ? new Date(ts).getTime() : NaN; return Number.isFinite(t) && t >= startMs; }
function buildTrafficReport(range) {
  const win = trafficWindow(range);
  const rows = {};
  const rowOf = (k) => rows[k] || (rows[k] = { source: k, views: 0, homeViews: 0, menuViews: 0, joinViews: 0, cartViews: 0, carts: 0, joins: 0, deposits: 0, depositAmount: 0, newMembers: 0, payments: 0, spend: 0, cac: null, convCarts: null, convJoins: null, convPayments: null, workerCode: false, customerCode: false });
  const keyOf = (raw) => sanitizeSource(raw) || 'direct';
  const t = trafficOf();
  for (const day of Object.keys(t)) {
    if (day < win.startKey || day > win.endKey) continue;
    const by = (t[day] && t[day].bySource) || {};
    for (const sk of Object.keys(by)) { const s = by[sk]; const r = rowOf(sk); r.views += Number(s.views) || 0; r.homeViews += Number(s.home) || 0; r.menuViews += Number(s.menu) || 0; r.joinViews += Number(s.join) || 0; r.cartViews += Number(s.cart) || 0; }
  }
  for (const c of cartsOf()) { if (tsInWindow(c.createdAt, win.startMs)) rowOf(keyOf(c.source)).carts++; }
  for (const u of db.users) {
    if (u.role !== 'customer') continue;
    const k = keyOf(u.source);
    if (tsInWindow(u.createdAt, win.startMs)) rowOf(k).joins++;
    if (tsInWindow(u.firstRealChargeAt, win.startMs)) rowOf(k).newMembers++;
  }
  for (const r of db.requests) {
    const pm = r.payment;
    if (!pm || (pm.status !== 'deposit' && pm.status !== 'paid')) continue;
    if (!tsInWindow(pm.at, win.startMs)) continue;
    const owner = r.customerId ? db.users.find(x => x.id === r.customerId) : null;
    const row = rowOf(keyOf(r.source || (owner && owner.source)));
    row.deposits++; row.depositAmount += (Number(pm.amountCents) || 0) / 100;
  }
  for (const s of adSpendOf()) { if (s.date >= win.startKey && s.date <= win.endKey) rowOf(keyOf(s.source)).spend += Number(s.amount) || 0; }
  const pct = (a, b) => b > 0 ? Math.round((a / b) * 1000) / 10 : null;
  const list = Object.values(rows).map(r => {
    r.depositAmount = money(r.depositAmount); r.spend = money(r.spend);
    r.payments = r.deposits + r.newMembers;
    r.cac = (r.spend > 0 && r.newMembers > 0) ? money(r.spend / r.newMembers) : null;
    r.convCarts = pct(r.carts, r.views); r.convJoins = pct(r.joins, r.carts); r.convPayments = pct(r.payments, r.joins);
    r.workerCode = !!workerByRefCode(r.source);
    r.customerCode = !!customerByRefCode(r.source);
    return r;
  }).sort((a, b) => (b.views - a.views) || (b.joins - a.joins) || (b.carts - a.carts) || (b.payments - a.payments));
  const totals = { views: 0, carts: 0, joins: 0, deposits: 0, depositAmount: 0, newMembers: 0, payments: 0, spend: 0, cac: null, convCarts: null, convJoins: null, convPayments: null };
  for (const r of list) { totals.views += r.views; totals.carts += r.carts; totals.joins += r.joins; totals.deposits += r.deposits; totals.depositAmount += r.depositAmount; totals.newMembers += r.newMembers; totals.payments += r.payments; totals.spend += r.spend; }
  totals.depositAmount = money(totals.depositAmount); totals.spend = money(totals.spend);
  totals.cac = (totals.spend > 0 && totals.newMembers > 0) ? money(totals.spend / totals.newMembers) : null;
  totals.convCarts = pct(totals.carts, totals.views); totals.convJoins = pct(totals.joins, totals.carts); totals.convPayments = pct(totals.payments, totals.joins);
  return { range: ['today', '7d', '30d'].includes(range) ? range : '7d', days: win.days, from: win.startKey, to: win.endKey, totals, rows: list };
}
// The Stripe box on the Dinero page reads the LIVE balance + the next
// payout with the key the server already holds — cached ~60 s like the
// Stripe health check, because loadAdmin() runs after nearly every
// admin action. Any failure degrades to { available:false }: the page
// NEVER breaks over a Stripe read.
let stripeMoneyCache = { at: 0, body: null };
async function stripeMoneySnapshot() {
  const nowMs = Date.now();
  if (stripeMoneyCache.body && (nowMs - stripeMoneyCache.at) < 60 * 1000) return stripeMoneyCache.body;
  const bal = await stripeGet('/balance');
  const sumUsd = (arr) => (Array.isArray(arr) ? arr : []).filter(x => x && (!x.currency || x.currency === 'usd')).reduce((a, x) => a + (Number(x.amount) || 0), 0) / 100;
  let next = null;
  try {
    const po = await stripeGet('/payouts?limit=1');
    const d0 = po && Array.isArray(po.data) ? po.data[0] : null;
    if (d0) next = { amount: money((Number(d0.amount) || 0) / 100), date: d0.arrival_date ? new Date(Number(d0.arrival_date) * 1000).toISOString().slice(0, 10) : '', status: d0.status || '' };
  } catch (e) { /* the balance alone still answers */ }
  const body = { available: true, balanceAvailable: money(sumUsd(bal && bal.available)), balancePending: money(sumUsd(bal && bal.pending)), nextPayout: next };
  stripeMoneyCache = { at: nowMs, body };
  return body;
}
async function buildMoneyReport() {
  // Deposits collected whose balance is still out (the booked pipeline).
  let depCount = 0, depCollected = 0, depBalance = 0;
  for (const r of db.requests) {
    const pm = r.payment;
    if (pm && pm.status === 'deposit' && Number(pm.balanceCents) > 0) { depCount++; depCollected += (Number(pm.amountCents) || 0) / 100; depBalance += (Number(pm.balanceCents) || 0) / 100; }
  }
  // Paid link carts whose balance never converted to a request and is
  // still collectible on the same link (carts that DID convert carry
  // their balance on the request — counted above, never twice).
  let cartBal = 0, cartBalCount = 0;
  for (const c of cartsOf()) {
    if (c.status === 'paid' && c.payment && Number(c.payment.balanceCents) > 0 && !c.payment.balanceAt && !c.payment.balanceVoid && !c.requestId) { cartBal += Number(c.payment.balanceCents) / 100; cartBalCount++; }
  }
  let invOpen = 0, invOpenCount = 0;
  for (const inv of (db.invoices || [])) {
    if (inv.status === 'sent') { invOpen += Math.max(0, (Number(inv.total) || 0) - (Number(inv.paidAmount) || 0)); invOpenCount++; }
  }
  // Tech money earned on completed jobs but not yet transferred — by
  // payout state, and per tech (his sales commission rides his pay,
  // exactly like the payout itself computes it). Referral bounties
  // still waiting ride the same per-tech view.
  const byState = {}; const perTech = {};
  const techRow = (wid) => perTech[wid] || (perTech[wid] = { workerId: wid, name: (db.users.find(x => x.id === wid) || {}).name || '', jobs: 0, amount: 0, awaitingSetup: 0, bounties: 0, bountyAmount: 0 });
  let techJobs = 0, techAmount = 0;
  for (const j of db.jobs) {
    if (!j.assignedWorkerId || j.status !== 'Done — photos sent' || j.payoutTransferId || !(Number(j.payOffer) + jobSalesCommission(j) > 0)) continue;
    const amt = money(Number(j.payOffer) + jobSalesCommission(j));
    const st = j.payoutStatus || 'pending';
    const b = byState[st] || (byState[st] = { state: st, jobs: 0, amount: 0 });
    b.jobs++; b.amount = money(b.amount + amt);
    const tr = techRow(j.assignedWorkerId); tr.jobs++; tr.amount = money(tr.amount + amt);
    if (st === 'awaiting_worker_setup') tr.awaitingSetup = money(tr.awaitingSetup + amt);
    techJobs++; techAmount = money(techAmount + amt);
  }
  let bountyCount = 0, bountyAmount = 0;
  for (const e of referralBountiesOf()) {
    if (!e || e.status === 'paid') continue;
    bountyCount++; bountyAmount = money(bountyAmount + (Number(e.amount) || 0));
    const tr = techRow(e.workerId); tr.bounties++; tr.bountyAmount = money(tr.bountyAmount + (Number(e.amount) || 0));
  }
  let capAccrued = 0, capEntries = 0; const capRows = {};
  for (const e of (db.captainLedger || [])) {
    if (!e || e.status !== 'accrued') continue;
    const out = money((Number(e.amount) || 0) - (Number(e.paidAmount) || 0));
    if (!(out > 0)) continue;
    capAccrued = money(capAccrued + out); capEntries++;
    const cr = capRows[e.captainId] || (capRows[e.captainId] = { captainId: e.captainId, name: (db.users.find(x => x.id === e.captainId) || {}).name || '', entries: 0, amount: 0 });
    cr.entries++; cr.amount = money(cr.amount + out);
  }
  const monthKey = dayKeyOf().slice(0, 7);
  let failCount = 0, failTotal = 0;
  for (const f of paymentFailuresOf()) { if (f && String(f.at || '').slice(0, 7) === monthKey) { failCount++; failTotal += (Number(f.amountCents) || 0) / 100; } }
  // v101 (wave 9): COLLECTED revenue — money that actually landed, from
  // paid orders + paid invoices + paid-but-unconverted link carts. The
  // Dinero page historically showed only money OWED, so its counters
  // read $0.00 in months with real paid work (Gabriel's audit flag).
  // Deposit portions count in the month they landed (payment.at),
  // balance portions in the month the balance landed (balanceAt);
  // a converted cart is counted on its request, never twice.
  const collected = { month: { orders: 0, invoices: 0, carts: 0, total: 0 }, all: { orders: 0, invoices: 0, carts: 0, total: 0 } };
  const addCollected = (bucket, cents, atIso) => { if (!(cents > 0) || !atIso) return; const v = cents / 100; collected.all[bucket] = money(collected.all[bucket] + v); if (String(atIso).slice(0, 7) === monthKey) collected.month[bucket] = money(collected.month[bucket] + v); };
  for (const r of db.requests) {
    const pm = r.payment;
    if (!pm || (pm.status !== 'deposit' && pm.status !== 'paid')) continue;
    const depC = Number(pm.depositCents) || 0, amtC = Number(pm.amountCents) || 0;
    if (depC > 0 && amtC >= depC) { addCollected('orders', depC, pm.at); if (amtC > depC) addCollected('orders', amtC - depC, pm.balanceAt || pm.at); }
    else addCollected('orders', amtC, pm.at);
    if (Number(pm.refundedCents) > 0) collected.all.orders = money(collected.all.orders - (Number(pm.refundedCents) / 100)); // partial refunds net against all-time (refundedCents carries no date of its own)
  }
  for (const c of cartsOf()) {
    if (c.status !== 'paid' || !c.payment || c.requestId) continue;
    const cp = c.payment;
    if (cp.depositAt) addCollected('carts', Number(cp.depositCents) || 0, cp.depositAt);
    if (cp.balanceAt) addCollected('carts', Number(cp.balanceCents) || 0, cp.balanceAt);
    if (!cp.depositAt && !cp.balanceAt && Number(cp.amountCents) > 0) addCollected('carts', Number(cp.amountCents), cp.at || c.updatedAt || '');
  }
  for (const inv of (db.invoices || [])) {
    if (inv.status !== 'paid') continue;
    addCollected('invoices', Math.round(((Number(inv.paidAmount) || 0) - (Number(inv.refundedCents) || 0)) * 100), inv.paidAt || '');
  }
  for (const b of ['month', 'all']) collected[b].total = money(collected[b].orders + collected[b].invoices + collected[b].carts);
  let stripe = { available: false };
  if (stripeReady()) { try { stripe = await stripeMoneySnapshot(); } catch (e) { stripe = { available: false }; } }
  return {
    collected,
    depositsWaiting: { count: depCount, collected: money(depCollected), balance: money(depBalance) },
    receivables: { total: money(depBalance + cartBal + invOpen), orderBalances: money(depBalance), cartBalances: money(cartBal), cartBalancesCount: cartBalCount, invoicesOpen: money(invOpen), invoicesOpenCount: invOpenCount },
    techPayouts: { byState: Object.values(byState).sort((a, b) => b.amount - a.amount), jobs: techJobs, amount: techAmount, bountiesPending: { count: bountyCount, amount: bountyAmount }, perTech: Object.values(perTech).sort((a, b) => (b.amount + b.bountyAmount) - (a.amount + a.bountyAmount)) },
    captains: { accrued: capAccrued, entries: capEntries, perCaptain: Object.values(capRows) },
    membershipFailures: { month: monthKey, count: failCount, total: money(failTotal) },
    system: { cloudLoad: cloudLoadState, cloudGate: db.cloudGate || null, saveError: db.saveError || null }, // v101 (M24): the books screen shows a blocked/failed state sync instead of hiding it
    payoutReversals: { due: reversalLedgerOf().filter(e => e.status === 'reversal_due').length, dueAmount: money(reversalLedgerOf().filter(e => e.status === 'reversal_due').reduce((a, e) => a + (Number(e.amountCents) || 0), 0) / 100) }, // v101 (M7)
    stripe
  };
}
// ---------- v81 CONFIANZA Y CONTROL: the sprint dashboard ----------
// Gabriel's December-sprint frame, computed ONLY from records the app
// already keeps — no seeds, no estimates, honest zeros:
//   billed this week  = money that actually LANDED in the current UTC
//     week (Mon 00:00 UTC -> next Mon): order money on requests (a
//     deposit counts when it lands, the balance when IT lands, a paid-
//     in-full order at its stamp), paid invoices at paidAt, and first
//     real membership charges at the plan's monthly price (the first
//     charge is exactly the plan price; later renewals are not stamped
//     per-charge in the db, so they are NOT in this number — the line
//     items below keep the three sources separate and honest). An
//     invoice whose request already carries a payment is skipped —
//     that money is counted once, on the order.
//   pace              = $3,850/week (the ~$200K/year run rate), with
//     the expected-by-now figure prorated over the elapsed week.
//   members / techs   = live counts against the sprint targets
//     (25–40 active members, 4–6 active technicians).
const SPRINT_WEEK_TARGET = 3850;
const SPRINT_MEMBER_TARGET = { min: 25, max: 40 };
const SPRINT_TECH_TARGET = { min: 4, max: 6 };
function sprintWeekWindow(nowMs) {
  const d = new Date(nowMs || Date.now());
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); // back to Monday
  const startMs = d.getTime();
  return { startMs, endMs: startMs + 7 * 864e5, startKey: d.toISOString().slice(0, 10), endKey: new Date(startMs + 6 * 864e5).toISOString().slice(0, 10) };
}
function billedBetween(startMs, endMs) {
  const inWin = (ts) => { const t = ts ? new Date(ts).getTime() : NaN; return Number.isFinite(t) && t >= startMs && t < endMs; };
  let orders = 0, invoicesAmt = 0, memberFirst = 0;
  for (const r of db.requests) {
    const pm = r.payment;
    if (!pm) continue;
    if (pm.status === 'paid') {
      const dep = Number(pm.depositCents) || 0, tot = Number(pm.amountCents) || 0;
      if (inWin(pm.at)) orders += dep > 0 ? dep / 100 : tot / 100;
      if (dep > 0 && pm.balanceAt && inWin(pm.balanceAt)) orders += Math.max(0, tot - dep) / 100;
    } else if (pm.status === 'deposit') {
      if (inWin(pm.at)) orders += (Number(pm.amountCents) || 0) / 100;
    } else if (pm.status === 'partially_refunded') {
      if (inWin(pm.at)) orders += Math.max(0, (Number(pm.amountCents) || 0) - (Number(pm.refundedCents) || 0)) / 100;
    }
  }
  for (const inv of (db.invoices || [])) {
    if (!inv || inv.status !== 'paid' || !inWin(inv.paidAt)) continue;
    const linkedReq = inv.requestId ? db.requests.find(x => x.id === inv.requestId) : null;
    if (linkedReq && linkedReq.payment) continue; // the order rail already counts this money
    invoicesAmt += Number(inv.paidAmount || inv.total || 0);
  }
  for (const u of db.users) {
    if (u.role !== 'customer' || !inWin(u.firstRealChargeAt)) continue;
    memberFirst += Number(membershipPlanOf(u).monthly) || 0;
  }
  return { orders: money(orders), invoices: money(invoicesAmt), memberFirstCharges: money(memberFirst), total: money(orders + invoicesAmt + memberFirst) };
}
function buildSprintReport() {
  const win = sprintWeekWindow();
  const billed = billedBetween(win.startMs, win.endMs);
  const members = db.users.filter(u => u.role === 'customer' && ['active', 'trialing'].includes(membershipPlanOf(u).status)).length;
  const techs = db.users.filter(u => u.role === 'worker' && u.status === 'active').length;
  const elapsedDays = Math.min(7, Math.max(0, (Date.now() - win.startMs) / 864e5));
  return {
    weekStart: win.startKey, weekEnd: win.endKey,
    billed,
    targetWeekly: SPRINT_WEEK_TARGET,
    paceExpected: money(SPRINT_WEEK_TARGET * elapsedDays / 7),
    pacePct: billed.total > 0 && SPRINT_WEEK_TARGET > 0 ? Math.round((billed.total / SPRINT_WEEK_TARGET) * 1000) / 10 : 0,
    members: { active: members, targetMin: SPRINT_MEMBER_TARGET.min, targetMax: SPRINT_MEMBER_TARGET.max },
    techs: { active: techs, targetMin: SPRINT_TECH_TARGET.min, targetMax: SPRINT_TECH_TARGET.max }
  };
}

const ALLOWED_ORIGINS = ['https://generalhandymans.app', 'https://www.generalhandymans.app', 'https://generalhandymans.github.io', 'http://localhost:3123', 'http://localhost:3125', 'http://localhost:3126'];
// v80.7 fix #1: last-resort nets — an unexpected rejection or a throw
// inside a handler must LOG and answer 500, never terminate the process
// (Node ≥15 kills the process on unhandled rejections by default).
process.on('unhandledRejection', e => { console.error('unhandledRejection (process kept alive):', (e && e.message) || e); });
// v123 STABILITY: the missing twin — a synchronous throw in a timer or
// callback had NO net, so it killed the process (Render restart = cold
// start = the webhook timeouts Stripe kept reporting). Same discipline
// as v80.7 fix #1: log it and keep serving.
process.on('uncaughtException', e => { console.error('uncaughtException (process kept alive):', (e && e.message) || e); });
// v111: the branded 404 for unknown WEB paths (a human followed a stale
// link — old texts, the retired subdomain's URLs, printed material). Dark
// brand page: cap logo, bilingual not-found, the menu and the phone.
// Unknown /api/* paths keep the JSON error they have always returned.
const NOT_FOUND_HTML = '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>Page not found — General Handyman Solutions</title>\n<meta name="theme-color" content="#0b0b0b">\n<meta name="color-scheme" content="dark">\n<link rel="icon" type="image/png" sizes="192x192" href="/icons/icon-192.png">\n<style>html,body{background:#0a0a0c}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#f4f4f5;text-align:center;padding:34px 18px 44px}.logo img{width:min(360px,86vw);height:auto}.tag{letter-spacing:.35em;font-weight:800;font-size:12px;color:#e42535;margin-top:8px;text-transform:uppercase}h1{font-size:34px;margin:26px 0 6px}p{color:#b9b9c0;font-size:16.5px;line-height:1.55;margin:6px 0}.btn{display:block;max-width:420px;margin:14px auto 0;background:#e42535;color:#fff;text-align:center;font-weight:900;font-size:18px;text-decoration:none;border-radius:14px;padding:15px 18px}.btn.alt{background:#1d1d21;border:1px solid #3a3a41}</style>\n</head>\n<body>\n<a class="logo" href="https://generalhandymans.app/"><img src="/logo-header.png" alt="General Handyman Solutions"></a>\n<div class="tag">Reporting for duty</div>\n<h1>Page not found</h1>\n<p>That link is not here anymore — but we are. Browse the menu and order right in the app, or call the Team.</p>\n<p>Página no encontrada — ese link ya no está aquí, pero nosotros sí. Mira el menú y pide directo en la app, o llama al Team.</p>\n<a class="btn" href="https://generalhandymans.app/">See the menu &amp; prices · Ver el menú</a>\n<a class="btn alt" href="tel:+17078623773">📞 Call (707) 862-3773</a>\n</body>\n</html>\n';

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(e => {
    console.error('request handler error (500 returned):', (e && e.message) || e);
    if (!res.headersSent) { try { send(res, 500, { error: 'internal error — please try again in a moment' }); } catch (e2) {} }
    else { try { res.end(); } catch (e2) {} }
  });
});
async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  // v80.9 FUSIÓN — host redirect, GATED on MERGED_DOMAIN_LIVE=1 (set on
  // Render only at the apex cutover). While the gate is ON, the old app
  // subdomain stops serving: every path+query 308-redirects to the same
  // address on generalhandymans.app — EXCEPT /api/stripe/webhook, which
  // keeps being served here until Stripe is re-pointed at the apex.
  // With the env unset (everywhere today), all hosts behave as before.
  if (process.env.MERGED_DOMAIN_LIVE === '1') {
    const reqHost = String(req.headers.host || '').split(':')[0].toLowerCase();
    if (reqHost === 'app.generalhandymans.app' && p !== '/api/stripe/webhook') {
      res.writeHead(308, { Location: 'https://generalhandymans.app' + req.url });
      return res.end();
    }
  }
  // Security headers on EVERY response (v33). The CSP names exactly what
  // the app loads — Stripe.js/Elements, Leaflet (unpkg), OSM tiles — and
  // keeps everything else same-origin; frame-ancestors/X-Frame-Options
  // stop clickjacking of the panel.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self), microphone=()');
  res.setHeader('Content-Security-Policy', GHS_CSP);
  if (isHttpsReq(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && Number(req.headers['content-length'] || 0) > MAX_BODY_BYTES) return send(res, 413, { error: 'request too large' });
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const user = auth(req);
  ensureCaptainState();
  ensureWorkerClasses(); // v84: idempotent worker-class backfill (no-op once every worker carries a class)
  // v80.8 (audit #2): on the public credential-link surface, unresolved
  // ids count against the caller's miss budget; a caller over budget is
  // locked out of the surface for a while (429). Resolved links — old
  // 24-bit ones included — are unaffected.
  const pubCred = publicCredTarget(p);
  if (pubCred) {
    if (publicLinkBlocked(req)) return send(res, 429, { error: 'too many link lookups from this connection — wait a few minutes, then open your link again' });
    if (!publicCredResolves(pubCred)) notePublicMiss(req);
  }

  // ---------- static ----------
  // v63: the technicians' direct door. Gabriel texts ONE link —
  // app.generalhandymans.app/tecnico — and the worker lands straight on
  // the technician entry (the SPA's #worker entry), never on the customer
  // door. /tech is the English twin.
  // v84 (Gabriel, 2026-11-07): /tecnico is now the APPLICATION door — it
  // lands a logged-out visitor on the SAME existing worker registration
  // (the #worker entry's application tab) with his class PRESELECTED:
  // the class rides inside the fragment (?class=tecnico), the SPA's
  // door capture reads it once and strips it, exactly like the campaign
  // source. /ayudante is the helper twin. A worker who is already logged
  // in just lands on his zone, as before. /tech stays the plain login
  // door for existing technicians.
  if (req.method === 'GET' && p === '/tecnico') { res.writeHead(302, { Location: '/#worker?class=tecnico' }); return res.end(); }
  if (req.method === 'GET' && p === '/ayudante') { res.writeHead(302, { Location: '/#worker?class=ayudante' }); return res.end(); }
  if (req.method === 'GET' && p === '/tech') { res.writeHead(302, { Location: '/#worker' }); return res.end(); }
  // v104 (Gabriel, 2026-11-15: «páginas reales ya») — the four promo doors
  // are REAL landing pages now. History: v80.9/v80.11 302'd /plus, /plus2,
  // /homecare and /yard straight onto the SPA join fragments — great for a
  // bio/QR tap, invisible to search: Google Search Console flagged all
  // four "Redirect error" and Bing would not crawl them, yet the sitemap
  // lists them. Each door now serves its own server-rendered plan page
  // (app/public/landings/, dark brand theme, EN|ES one-language toggle on
  // the app's ghsMenuLang store) with a 200 and full indexable text.
  // The JOIN CONTRACT IS UNCHANGED: the page's CTA points at the SAME
  // fragment the 302 used to target (/#join-plus1, /#join-plus2,
  // /#join-homecare, /#join-yard1 — plus /#join-yard2 for the Yard page's
  // 2-visit option), and a ?src=CODE campaign stamp still rides INSIDE
  // that fragment, exactly where the client's join-route parser reads it
  // (e.g. /plus?src=INSTA1 → CTA /#join-plus1?src=INSTA1). The stamp is
  // charset-validated before it is written into the page; anything else
  // is dropped, never reflected.
  const LANDING_DOORS = {
    '/plus': { file: 'plus.html', join: '#join-plus1' },
    '/plus2': { file: 'plus2.html', join: '#join-plus2' },
    '/homecare': { file: 'homecare.html', join: '#join-homecare' },
    '/yard': { file: 'yard.html', join: '#join-yard1', join2: '#join-yard2' },
    '/junk-removal': { file: 'junk-removal.html', join: '#menu' },
    // v114 (Gabriel, 2026-11-22): the Christmas tree-combo door — the
    // promo landing page. join/join2/join3 are the three combos' order
    // deep-links (the ?src stamp rides all three, same contract).
    '/tree': { file: 'tree.html', join: '#order/tree-combo-small', join2: '#order/tree-combo-medium', join3: '#order/tree-combo-premium' },
    // v109 (Gabriel, 2026-11-16): city + trade doors — real pages like
    // the v104/v105 doors, GENERATED from the source of truth
    // (tools/gen-landings-v109.mjs reads SERVER_MENU + MENU_TRADE here
    // and MENU_CATALOG + MENU_ES in app.js), so the prices and names on
    // these pages ARE the menu's — the suite re-derives every row from
    // the same sources and fails on any drift. CTA into the app menu,
    // same ?src contract as /junk-removal.
    '/handyman-fairfield': { file: 'handyman-fairfield.html', join: '#menu' },
    '/handyman-suisun-city': { file: 'handyman-suisun-city.html', join: '#menu' },
    '/handyman-vacaville': { file: 'handyman-vacaville.html', join: '#menu' },
    '/handyman-vallejo': { file: 'handyman-vallejo.html', join: '#menu' },
    '/handyman-benicia': { file: 'handyman-benicia.html', join: '#menu' },
    '/handyman-napa': { file: 'handyman-napa.html', join: '#menu' },
    '/handyman-concord': { file: 'handyman-concord.html', join: '#menu' },
    '/handyman-antioch': { file: 'handyman-antioch.html', join: '#menu' },
    '/carpentry-fairfield': { file: 'carpentry-fairfield.html', join: '#menu' },
    '/electrical-fairfield': { file: 'electrical-fairfield.html', join: '#menu' },
    '/plumbing-fairfield': { file: 'plumbing-fairfield.html', join: '#menu' },
    '/yard-work-fairfield': { file: 'yard-work-fairfield.html', join: '#menu' },
    '/mobile-mechanic-fairfield': { file: 'mobile-mechanic-fairfield.html', join: '#menu' }
  };
  if (req.method === 'GET' && LANDING_DOORS[p]) {
    const door = LANDING_DOORS[p];
    const rawSrc = (url.searchParams.get('src') || '').trim();
    const src = /^[A-Za-z0-9_-]{1,40}$/.test(rawSrc) ? rawSrc : '';
    const href = frag => '/' + frag + (src ? '?src=' + src : '');
    let body;
    try { body = fs.readFileSync(path.join(__dirname, 'public', 'landings', door.file), 'utf8'); }
    catch (e) { res.writeHead(404); return res.end('not found'); }
    body = body.split('%%JOIN%%').join(href(door.join));
    if (door.join2) body = body.split('%%JOIN2%%').join(href(door.join2));
    if (door.join3) body = body.split('%%JOIN3%%').join(href(door.join3));
    // v111: social proof + the free photo estimate ride the same serve-time
    // substitution — %%REVIEW%% is the CONFIGURED Google review link
    // (googleReviewUrl(): the admin override or the built-in official one),
    // never a hardcoded copy, and %%ESTIMATE%% deep-links the app's free
    // photo-estimate wizard under the same validated ?src contract.
    body = body.split('%%REVIEW%%').join(googleReviewUrl());
    body = body.split('%%ESTIMATE%%').join(href('#estimate'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(body);
  }
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    return serveTextFile(req, res, path.join(__dirname, 'public', 'index.html'), 'text/html; charset=utf-8');
  }
  // v98: the extracted app bundle + stylesheet (byte-identical to the old
  // inline script/styles of the 1.36MB monolith). no-cache like /sw.js so
  // a deploy always lands; the v98 service-worker cache carries offline.
  if (req.method === 'GET' && p === '/app.js') {
    return serveTextFile(req, res, path.join(__dirname, 'public', 'app.js'), 'text/javascript; charset=utf-8', 'no-cache');
  }
  if (req.method === 'GET' && p === '/app.css') {
    return serveTextFile(req, res, path.join(__dirname, 'public', 'app.css'), 'text/css; charset=utf-8', 'no-cache');
  }
  if (req.method === 'GET' && p === '/manifest.json') {
    res.writeHead(200, { 'Content-Type': 'application/manifest+json', 'Access-Control-Allow-Origin': '*' });
    return res.end(fs.readFileSync(path.join(__dirname, 'public', 'manifest.json'), 'utf8'));
  }
  if (req.method === 'GET' && p === '/sw.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache' });
    return res.end(fs.readFileSync(path.join(__dirname, 'public', 'sw.js'), 'utf8'));
  }
  if (req.method === 'GET' && p.startsWith('/icons/') && p.endsWith('.png')) {
    const file = path.join(__dirname, 'public', 'icons', path.basename(p));
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    return res.end(fs.readFileSync(file));
  }
  // Per-service menu photos (v46): /menu-img/<serviceId>.webp — basename
  // only (no traversal), 404 when a service has no photo yet; the client
  // falls back to the category image on error, so a missing file never
  // breaks the menu. (v80.18: WebP — the .jpg originals were retired;
  // .jpg is still served if a file with that suffix exists.)
  if (req.method === 'GET' && p.startsWith('/menu-img/') && (p.endsWith('.webp') || p.endsWith('.jpg'))) {
    const file = path.join(__dirname, 'public', 'menu-img', path.basename(p));
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': p.endsWith('.webp') ? 'image/webp' : 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
    return res.end(fs.readFileSync(file));
  }
  // v98: category photos (CAT_IMGS) + membership plan-card photos — these
  // were base64 data URIs inside the monolith (551KB of the 1.36MB page);
  // now real files under public/cat-img + public/plan-img. Basename only
  // (no traversal), fixed folders, same contract as /menu-img/ above.
  if (req.method === 'GET' && (p.startsWith('/cat-img/') || p.startsWith('/plan-img/')) && (p.endsWith('.webp') || p.endsWith('.jpg') || p.endsWith('.png'))) {
    const file = path.join(__dirname, 'public', p.startsWith('/cat-img/') ? 'cat-img' : 'plan-img', path.basename(p));
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': p.endsWith('.webp') ? 'image/webp' : (p.endsWith('.png') ? 'image/png' : 'image/jpeg'), 'Cache-Control': 'public, max-age=86400' });
    return res.end(fs.readFileSync(file));
  }
  // Hero technician photo (v80.9, ported from the website hero) — exact name.
  if (req.method === 'GET' && p === '/hero-tech.jpg') {
    const file = path.join(__dirname, 'public', 'hero-tech.jpg');
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
    return res.end(fs.readFileSync(file));
  }
  // Before/after yard photos (v80.9, ported from the website slider):
  // /ba/before.webp + /ba/after.webp — basename only. (v80.18: WebP;
  // .jpg still served if present.)
  if (req.method === 'GET' && p.startsWith('/ba/') && (p.endsWith('.webp') || p.endsWith('.jpg'))) {
    const file = path.join(__dirname, 'public', 'ba', path.basename(p));
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': p.endsWith('.webp') ? 'image/webp' : 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
    return res.end(fs.readFileSync(file));
  }
  // Restored homepage photos (v80.10 LA ORIGINAL — the old standalone
  // site's 40 photos): /old/old-NN.webp — basename only, same pattern
  // as /ba/ above. (v80.18: WebP; .jpg still served if present.)
  if (req.method === 'GET' && p.startsWith('/old/') && (p.endsWith('.webp') || p.endsWith('.jpg'))) {
    const file = path.join(__dirname, 'public', 'old', path.basename(p));
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': p.endsWith('.webp') ? 'image/webp' : 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
    return res.end(fs.readFileSync(file));
  }
  // Social-share image (v80.18): the og:image derivative of the hero
  // photo, right-sized at 1200x630 — exact name only.
  if (req.method === 'GET' && p === '/og-image.jpg') {
    const file = path.join(__dirname, 'public', 'og-image.jpg');
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
    return res.end(fs.readFileSync(file));
  }
  // SEO doors (v80.18): robots.txt + sitemap.xml at the apex root. The
  // sitemap lists only the real public customer doors (the homepage and
  // the four membership plan doors — real landing pages since v104;
  // /junk-removal since v105; the 8 city + 5 trade doors since v109).
  // v97: ONE canonical sitemap builder behind every sitemap door — the
  // <loc> entries ALWAYS carry the base passed in, never the host that
  // happened to serve the fetch, so every door hands Bing the same
  // canonical map. Bingbot intermittently fails to fetch the apex (the
  // submitted sitemap sat in "Error — Bingbot was not able to access the
  // page", 0 URLs discovered), so the map gets extra doors on hosts it
  // can reach: the Render origin host itself (whose /sitemap.xml still
  // lists the canonical apex URLs) and the www-base variant below; the
  // apex /sitemap.xml body is byte-identical to the v80.18 original.
  const SITEMAP_DOORS = ['/', '/plus', '/plus2', '/homecare', '/yard', '/junk-removal', '/tree',
    // v109: the 8 city doors + 5 Fairfield trade doors (real pages, above)
    '/handyman-fairfield', '/handyman-suisun-city', '/handyman-vacaville', '/handyman-vallejo',
    '/handyman-benicia', '/handyman-napa', '/handyman-concord', '/handyman-antioch',
    '/carpentry-fairfield', '/electrical-fairfield', '/plumbing-fairfield', '/yard-work-fairfield',
    '/mobile-mechanic-fairfield'];
  const sitemapBody = base => '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    SITEMAP_DOORS.map(d => '  <url><loc>' + base + d + '</loc></url>').join('\n') + '\n</urlset>\n';
  if (req.method === 'GET' && p === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
    // v111: Disallow /api/ joins the body (crawlers stop burning visits on
    // POST-only API routes — the /api/me/lang 404 in the GSC Pages report);
    // the v107 contract stands: exactly ONE Sitemap line, the apex one.
    return res.end('User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: https://generalhandymans.app/sitemap.xml\n');
  }
  if (req.method === 'GET' && p === '/sitemap.xml') {
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
    return res.end(sitemapBody('https://generalhandymans.app'));
  }
  // v97: the www-base variant — the same five doors listed on the www
  // host (a CNAME onto this same service, so the content is identical);
  // its <loc>s live on www, a host Bingbot may reach more reliably than
  // the apex. An explicit separate path — never host-based switching.
  if (req.method === 'GET' && p === '/sitemap-www.xml') {
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
    return res.end(sitemapBody('https://www.generalhandymans.app'));
  }
  // Bing verification (v93): BingSiteAuth.xml at the apex root — the XML
  // file method. The v92 meta tag stays in index.html, but Bing's verify
  // fetcher failed on the 1.36MB single-file page ("Body tag not found"),
  // so Bing fetches this one tiny static file instead. Served from
  // app/public like the og image (the file is the single source of truth).
  if (req.method === 'GET' && p === '/BingSiteAuth.xml') {
    const file = path.join(__dirname, 'public', 'BingSiteAuth.xml');
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
    return res.end(fs.readFileSync(file));
  }
  // IndexNow key file (v105): proves domain ownership to the IndexNow
  // protocol — the file name IS the key and its content is the key.
  // Served like BingSiteAuth, from app/public (single source of truth).
  if (req.method === 'GET' && p === '/08228ae9460ae3105f0709c73a626eec.txt') {
    const file = path.join(__dirname, 'public', '08228ae9460ae3105f0709c73a626eec.txt');
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
    return res.end(fs.readFileSync(file));
  }
  // Membership plan card images (added 2026-10-21) + app logo banner (v40)
  // + the v80.9 hero tracking slide — exact filenames only.
  if (req.method === 'GET' && ['/stripe-homecare.png', '/stripe-yard-care.png', '/stripe-homecare-plus.png', '/logo-header.png', '/hero-tracking.png'].includes(p)) {
    const file = path.join(__dirname, 'public', path.basename(p));
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    return res.end(fs.readFileSync(file));
  }
  if (p === '/api/health') return send(res, 200, { ok: true, app: 'ghs-app', sseClients: sseClients.size });

  // ---------- Live event stream (v23): server-sent events ----------
  // Auth rides the normal session (cookie or bearer) — EventSource sends
  // the session cookie automatically. Unauthenticated streams are refused.
  if (p === '/api/events' && req.method === 'GET') {
    if (!user) return send(res, 401, { error: 'login required' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    const client = { res, user };
    sseClients.add(client);
    try { res.write(': connected\n\n'); } catch (e) {}
    const hb = setInterval(() => { try { res.write(': hb ' + Date.now() + '\n\n'); } catch (e) {} }, SSE_HEARTBEAT_MS);
    if (hb.unref) hb.unref();
    let cleaned = false;
    const cleanup = () => { if (cleaned) return; cleaned = true; clearInterval(hb); sseClients.delete(client); };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
    return; // the stream stays open — no res.end()
  }

  // ---------- v102: contact assistant endpoints ----------
  // Public chat (no account — same door as the free photo estimate).
  // Every price in every answer is recomputed from SERVER_MENU at reply
  // time; the client sends words and picks, never prices.
  if (p === '/api/assistant/message' && req.method === 'POST') {
    if (rateLimitHit('assistant-msg:' + clientIp(req), 300, 600000)) return send(res, 429, { error: 'too many messages — give it a minute' });
    const b = await readBody(req);
    const s = assistantSession(cleanText(b.sessionId, 64));
    if (b.lang === 'es' || b.lang === 'en') s.lang = b.lang;
    if (user && user.role === 'customer' && user.homeCareStatus === 'active') s.isMember = true;
    const out = assistantHandleMessage(s, b.text);
    s.transcript.push({ from: 'assistant', text: out.reply, at: new Date().toISOString() });
    return send(res, 200, { ok: true, sessionId: s.id, reply: out.reply, action: out.action || 'info', reason: out.reason || '', quote: out.quote || null, suggestedAddons: out.suggestedAddons || [], trade: out.trade || '' });
  }
  if (p === '/api/assistant/photo' && req.method === 'POST') {
    if (rateLimitHit('assistant-photo:' + clientIp(req), 60, 600000)) return send(res, 429, { error: 'too many photos — give it a minute' });
    const b = await readBody(req);
    const s = assistantSession(cleanText(b.sessionId, 64));
    // v101 (ALTA-2) structural validation, reused as-is: only real image
    // data URLs with a pure base64 payload ever get stored.
    if (!isPhotoDataUrl(b.photo)) return send(res, 400, { error: 'that file is not a valid photo' });
    if (s.photos.length >= 6) return send(res, 400, { error: 'up to 6 photos per chat' });
    s.photos.push(b.photo);
    return send(res, 200, { ok: true, sessionId: s.id, photos: s.photos.length });
  }
  if (p === '/api/assistant/checkout' && req.method === 'POST') {
    if (rateLimitHit('assistant-checkout:' + clientIp(req), 60, 600000)) return send(res, 429, { error: 'too many booking attempts — try again in a few minutes' });
    const b = await readBody(req);
    const s = assistantSession(cleanText(b.sessionId, 64));
    if (b.lang === 'es' || b.lang === 'en') s.lang = b.lang;
    if (user && user.role === 'customer' && user.homeCareStatus === 'active') s.isMember = true;
    const name = cleanText(b.name, 80), phone = cleanText(b.phone, 40);
    if (!name || !phone) return send(res, 400, { error: 'name and phone are needed to build your booking link' });
    s.name = name; s.phone = phone; if (b.email) s.email = cleanText(b.email, 160); if (b.address) s.address = cleanText(b.address, 300); if (b.city) s.city = cleanText(b.city, 80);
    const out = assistantCreateCart(s, b);
    if (out.error) return send(res, out.escalate ? 422 : 400, { error: out.error, escalate: out.escalate || '' });
    return send(res, 201, { ok: true, cart: publicCart(out.cart), link: out.link, totals: out.totals, reply: (s.lang === 'es' ? 'Listo — aquí está tu link de apartado: ' : 'Done — here is your booking link: ') + out.link + (s.lang === 'es' ? ' El depósito es $' + out.totals.deposit + ' y el saldo de $' + out.totals.balance + ' se paga al terminar.' : ' The deposit is $' + out.totals.deposit + ' and the $' + out.totals.balance + ' balance is due when the job is done.') });
  }
  if (p === '/api/assistant/escalate' && req.method === 'POST') {
    if (rateLimitHit('assistant-escalate:' + clientIp(req), 60, 600000)) return send(res, 429, { error: 'too many cases — try again in a few minutes' });
    const b = await readBody(req);
    const s = assistantSession(cleanText(b.sessionId, 64));
    if (b.lang === 'es' || b.lang === 'en') s.lang = b.lang;
    const out = assistantCreateCase(s, b);
    if (out.error) return send(res, 400, { error: out.error });
    return send(res, 201, { ok: true, caseId: out.request.id, reply: ASSISTANT_T.escalation[s.lang] });
  }
  if (p === '/api/admin/assistant-cases' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    const cases = db.requests.filter(r => r && r.assistantCase).slice().reverse().map(r => ({ id: r.id, status: r.status, createdAt: r.createdAt, reason: r.assistantCase.reason, sixPoints: r.assistantCase.sixPoints, customerName: r.customerName || '', customerPhone: r.customerPhone || '', address: r.address || '', city: r.city || '', photos: (r.photos || []).length }));
    return send(res, 200, { ok: true, cases });
  }
  // v106: the bot funnel for the admin panel — the persistent counters
  // (counting since v106, start date included) plus the all-time counts
  // derived from the records the system already keeps.
  if (p === '/api/admin/bot-stats' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    const b = botStatsOf();
    return send(res, 200, { ok: true, since: b.since, conversations: b.conversations, carts: b.carts, escalations: b.escalations, recordedCarts: cartsOf().filter(c => c && (c.source === 'assistant' || c.createdBy === 'assistant')).length, recordedCases: db.requests.filter(r => r && r.assistantCase).length });
  }
  // v108: the cart-rescue panel data — every open cart whose deposit has
  // not landed, biggest deposit first, plus the totals header (open-cart
  // count + total deposits pending), all computed from the live records.
  if (p === '/api/admin/cart-rescue' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    const rows = cartRescueRows();
    return send(res, 200, { ok: true, count: rows.length, totalDepositDue: Math.round(rows.reduce((s, r) => s + r.depositDue, 0) * 100) / 100, carts: rows });
  }
  // v118: CRM — the permanent customer layer. List: every customer by
  // name + zone with stage counts and zone counts computed live. Ficha:
  // one customer's full record. Update: zone/source/stage/notes
  // overrides stored in db.crm (a manual stage beats the auto-suggested
  // one; an empty stage clears back to auto). Admin only, like rescue.
  if (p === '/api/admin/crm' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    const entries = crmAllCustomers();
    const rows = entries.map(crmRow).sort((a, b) => (b.lifetimePaid - a.lifetimePaid) || String(a.name).localeCompare(String(b.name)));
    const stages = {}; for (const s of CRM_STAGES) stages[s] = 0;
    const zones = {};
    let depositCount = 0, depositDue = 0, reviewCount = 0;
    for (const r of rows) {
      stages[r.stage] = (stages[r.stage] || 0) + 1;
      zones[r.zone] = (zones[r.zone] || 0) + 1;
      if (r.openDepositDue > 0) { depositCount++; depositDue += r.openDepositDue; }
    }
    for (const e of entries) for (const f of crmFollowUps(e)) if (f.type === 'review') reviewCount++;
    return send(res, 200, { ok: true, count: rows.length, stages, zones, followUps: { depositCustomers: depositCount, depositDue: Math.round(depositDue * 100) / 100, reviewPending: reviewCount }, customers: rows });
  }
  // v119: manual lead registration — Gabriel adds leads who arrived by
  // Messenger / Instagram / Google Voice / Marketplace before they ever
  // touch the app. Name is the only required field; zone normalizes to
  // the 8 service cities (fallback "Otra / sin zona"); the stage must be
  // a pipeline stage (default nuevo). Stored in db.crm under an 'm:' key.
  if (p === '/api/admin/crm/leads' && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const b = await readBody(req);
    const name = cleanText(b.name, 120);
    if (!name) return send(res, 400, { error: 'name is required' });
    const stage = cleanText(b.stage, 40) || 'nuevo';
    if (!CRM_STAGES.includes(stage)) return send(res, 400, { error: 'unknown stage — use one of: ' + CRM_STAGES.join(', ') });
    const now = new Date().toISOString();
    const key = 'm:' + id('LD');
    const zone = crmZoneFromCity(cleanText(b.zone, 60)) || CRM_ZONE_FALLBACK;
    crmOf()[key] = { manual: true, name, phone: cleanText(b.phone, 40), email: crmNormEmail(b.email).slice(0, 120), address: cleanText(b.address, 300), zone, source: cleanText(b.source, 80), stage, notes: cleanText(b.notes, 2000), createdAt: now, updatedAt: now };
    audit(user, 'crm.lead.create', key, 'name=' + name + ' · zone=' + zone + ' · stage=' + stage + ' · source=' + (crmOf()[key].source || '—'));
    save();
    return send(res, 200, { ok: true, customer: crmFicha(crmManualEntry(key)) });
  }
  // v119: delete — MANUAL leads only. A derived key is refused (400):
  // real customer data is never deleted through the CRM.
  const crmLeadDelMatch = p.match(/^\/api\/admin\/crm\/leads\/(.+)$/);
  if (crmLeadDelMatch && req.method === 'DELETE') {
    if (!requireRole(user, ['admin'], res)) return;
    let key = crmLeadDelMatch[1]; try { key = decodeURIComponent(key); } catch (e) {}
    const rec = crmOf()[key];
    if (crmIsManualKey(key) && rec && rec.manual === true) {
      delete crmOf()[key];
      audit(user, 'crm.lead.delete', key, 'name=' + (rec.name || ''));
      save();
      return send(res, 200, { ok: true, deleted: key });
    }
    if (rec || crmCustomers().some(e => e.key === key)) return send(res, 400, { error: 'only manual leads can be deleted' });
    return send(res, 404, { error: 'manual lead not found' });
  }
  const crmKeyMatch = p.match(/^\/api\/admin\/crm\/(.+)$/);
  if (crmKeyMatch && (req.method === 'GET' || req.method === 'POST' || req.method === 'PUT')) {
    if (!requireRole(user, ['admin'], res)) return;
    let key = crmKeyMatch[1]; try { key = decodeURIComponent(key); } catch (e) {}
    const entry = crmAllCustomers().find(e => e.key === key);
    if (!entry) return send(res, 404, { error: 'customer not found' });
    if (req.method === 'GET') return send(res, 200, { ok: true, customer: crmFicha(entry) });
    const b = await readBody(req);
    const rec = Object.assign({}, crmOf()[key] || {});
    // v119: a MANUAL lead's contact fields live on its own record and are
    // editable here; for derived customers they stay read-only (ignored).
    if (crmIsManualKey(key) && rec.manual === true) {
      if (b.name !== undefined) { const n = cleanText(b.name, 120); if (!n) return send(res, 400, { error: 'name is required' }); rec.name = n; }
      if (b.phone !== undefined) rec.phone = cleanText(b.phone, 40);
      if (b.email !== undefined) rec.email = crmNormEmail(b.email).slice(0, 120);
      if (b.address !== undefined) rec.address = cleanText(b.address, 300);
    }
    if (b.zone !== undefined) { const z = cleanText(b.zone, 60); if (z) rec.zone = z; else delete rec.zone; }
    if (b.source !== undefined) { const s = cleanText(b.source, 80); if (s) rec.source = s; else delete rec.source; }
    if (b.stage !== undefined) {
      const s = cleanText(b.stage, 40);
      if (s && !CRM_STAGES.includes(s)) return send(res, 400, { error: 'unknown stage — use one of: ' + CRM_STAGES.join(', ') });
      if (s) rec.stage = s; else delete rec.stage;
    }
    if (b.notes !== undefined) { const n = cleanText(b.notes, 2000); if (n) rec.notes = n; else delete rec.notes; }
    rec.updatedAt = new Date().toISOString();
    crmOf()[key] = rec;
    audit(user, 'crm.update', key, 'zone=' + (rec.zone || 'auto') + ' · stage=' + (rec.stage || 'auto') + ' · source=' + (rec.source || 'auto'));
    save();
    return send(res, 200, { ok: true, customer: crmFicha(crmAllCustomers().find(e => e.key === key) || entry) });
  }

  // ---------- auth ----------
  if (p === '/setup' && req.method === 'GET') {
    if (db.users.some(u => u.role === 'admin')) return send(res, 200, '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui;padding:24px"><h2>Admin already set up</h2><p>The Team admin account already exists. <a href="/">Go to the app login</a>.</p></body>');
    return send(res, 200, '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Set up Team admin</title><body style="font-family:system-ui;padding:24px;max-width:520px;margin:0 auto"><h2>Set up the Team admin (one time)</h2><p>Create the General Handyman Solutions Team admin login. Use an email you control and a strong password only you know.</p><label>Display name</label><input id="n" style="width:100%;padding:10px;margin:4px 0 10px" value="General Handyman Solutions Team"><label>Email</label><input id="e" style="width:100%;padding:10px;margin:4px 0 10px" placeholder="generalhandymans@gmail.com"><label>Phone number</label><input id="ph" style="width:100%;padding:10px;margin:4px 0 10px" placeholder="(707) 555-0123"><label>Password</label><input id="pw" type="password" style="width:100%;padding:10px;margin:4px 0 10px" placeholder="Choose a strong password"><button id="b" style="background:#e42535;color:#fff;border:0;border-radius:999px;padding:12px 20px;font-weight:700">Create admin</button><p id="m"></p><script>document.getElementById("b").onclick=async()=>{const r=await fetch("/api/setup-admin",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:document.getElementById("n").value,email:document.getElementById("e").value,phone:document.getElementById("ph").value,password:document.getElementById("pw").value})});const d=await r.json();document.getElementById("m").textContent=r.ok?"Admin created. Go to the app and log in.":"Error: "+(d.error||"failed");if(r.ok)setTimeout(()=>location.href="/",1200);};</scr'+'ipt></body>');
  }
  if (p === '/api/setup-admin' && req.method === 'POST') {
    const b = await readBody(req);
    // One-time bootstrap: only works while no admin exists yet. After the first admin is created this endpoint closes (409).
    // v101 (BAJA-6): the closure is PERMANENT — a tombstone remembers an
    // admin once existed, so deleting the admin account can never
    // re-open the unauthenticated bootstrap to the first stranger.
    if (db.users.some(u => u.role === 'admin')) db.adminEverExisted = true;
    if (db.adminEverExisted) return send(res, 409, { error: 'admin already exists' });
    db.adminEverExisted = true; // v101 (BAJA-6)
    const u = { id: id('USR'), name: b.name || 'Gabriel', email: (b.email || '').toLowerCase(), phone: b.phone || '', role: 'admin', status: 'active', pw: hashPw(b.password || ''), createdAt: new Date().toISOString() };
    if (!u.email || !b.password) return send(res, 400, { error: 'email and password required' });
    if (String(b.password).length < 8) return send(res, 400, { error: 'password must be at least 8 characters' });
    db.users.push(u); save(); return send(res, 201, { user: pubUser(u) });
  }
  if (p === '/api/signup' && req.method === 'POST') {
    if (rateLimitHit('signup:' + clientIp(req), 1000, 600000)) return send(res, 429, { error: 'too many accounts created — try again in a few minutes' }); // v101 (M19)
    const b = await readBody(req);
    const email = String(b.email || '').trim().toLowerCase(); // v101 (M10): canonical at the door — an untrimmed stored email could never be matched by the (trimmed) login lookup
    if (!email || !b.password || !b.name) return send(res, 400, { error: 'name, email and password required' });
    // v80.7 fix #1: a non-string password is a clean 400, never a scrypt throw
    if (typeof b.password !== 'string') return send(res, 400, { error: 'password must be at least 8 characters' });
    if (String(b.password).length < 8) return send(res, 400, { error: 'password must be at least 8 characters' });
    if (db.users.some(u => u.email === email)) return send(res, 409, { error: 'email already registered' });
    // Worker accounts are created instantly at signup, but start on review: no job claiming until Gabriel activates (2026-10-07).
    const role = b.role === 'worker' ? 'worker' : 'customer';
    // v84 (Gabriel, 2026-11-07): the worker CLASSIFICATION is step 1 of
    // the application — the worker classifies HIMSELF as 'tecnico' or
    // 'ayudante' at registration, and an application without a valid
    // class is rejected, so nobody enters the data unclassified.
    const workerClass = role === 'worker' ? (b.workerClass === 'tecnico' || b.workerClass === 'ayudante' ? b.workerClass : null) : null;
    if (role === 'worker' && !workerClass) return send(res, 400, { error: 'worker class required: tecnico or ayudante', code: 'WORKER_CLASS_REQUIRED' });
    const prof = (b.profile && typeof b.profile === 'object') ? b.profile : {};
    // Worker self-ratings 1-10 per skill: the worker's own self-assessment at signup. Visible to the worker and the Team (unlike the Team's private 1-5 ranks).
    if (prof.selfRatings && typeof prof.selfRatings === 'object' && !Array.isArray(prof.selfRatings)) {
      const cleanSR = {};
      for (const k of Object.keys(prof.selfRatings).slice(0, 40)) {
        const n = parseInt(prof.selfRatings[k], 10);
        if (k && n >= 1 && n <= 10) cleanSR[String(k).slice(0, 60)] = n;
      }
      prof.selfRatings = cleanSR;
    } else { delete prof.selfRatings; }
    // v41: the 7 trade skill boxes (level 1-5 + tools) ride the application
    // as tradeSkills (top-level or inside profile) and land on the record.
    const tradeSkillsIn = (b.tradeSkills && typeof b.tradeSkills === 'object' && !Array.isArray(b.tradeSkills)) ? b.tradeSkills
      : ((prof.tradeSkills && typeof prof.tradeSkills === 'object' && !Array.isArray(prof.tradeSkills)) ? prof.tradeSkills : null);
    delete prof.tradeSkills;
    delete prof.photo; // v41: the profile photo is set ONLY from the worker's profile editor, never at signup
    // v84: the SOLO TÉCNICOS application fields ride the profile — keep
    // them clean: the main trade is one of the six application trades,
    // and the own-tools / own-transport answers are plain booleans.
    if (role === 'worker') {
      if (!['handyman', 'plumbing', 'electrical', 'carpentry', 'painting', 'mechanic'].includes(prof.primaryTrade)) delete prof.primaryTrade;
      if (prof.ownTools !== undefined) prof.ownTools = !!prof.ownTools;
      if (prof.ownTransport !== undefined) prof.ownTransport = !!prof.ownTransport;
    }
    const tradeSkills = role === 'worker' ? mergeTradeSkills(null, tradeSkillsIn) : {};
    // v75: the application's availability CHECKBOXES (days / shifts /
    // on-demand) land STRUCTURED on the record as u.availability. Old
    // payloads carry no availability object at all (their free-text
    // profile.availability stays as application history) — validation
    // stays tolerant: an unparseable object simply does not land.
    let signupAvailability = null;
    if (role === 'worker' && b.availability && typeof b.availability === 'object' && !Array.isArray(b.availability)) {
      const ca = cleanAvailability(b.availability, null);
      if (!ca.error) signupAvailability = ca.value;
    }
    const serviceAddress = role === 'customer' ? cleanText(b.serviceAddress, 300) : '';
    // Optional home details + start preference (customers only, never
    // required — ZIP included: Gabriel's "no obligatorio" rule).
    const homeFields = role === 'customer' ? homeFieldsFrom(b) : { zipCode: '', homeType: '', yardSize: '', homeNotes: '' };
    const startPreference = role === 'customer' ? cleanStartPreference(b.startPreference) : { type: 'asap', date: null };
    const u = { id: id('USR'), name: cleanText(b.name, 80), email, phone: cleanText(b.phone, 40), serviceAddress, zipCode: homeFields.zipCode, homeType: homeFields.homeType, yardSize: homeFields.yardSize, homeNotes: homeFields.homeNotes, startPreference, role, workerClass: workerClass || undefined, status: role === 'worker' ? 'review' : 'active', skills: Array.isArray(prof.skills) ? prof.skills : (b.skills || []), vehicle: prof.vehicleStyle || b.vehicle || '', profile: prof, tradeSkills, availability: signupAvailability, pw: hashPw(b.password), createdAt: new Date().toISOString() };
    if (cleanLang(b.lang)) u.lang = b.lang; // v80.19: the UI language at registration becomes the account's saved preference
    stampUserSource(u, b); // v79 P0-7: acquisition source on the record from day one
    db.users.push(u); claimOrphanRecords(u); // v80 P1-1: guest history under this email becomes theirs at signup
    if (role === 'worker') { notifyAdmins('worker', 'New worker application: ' + u.name + (prof.city ? ' (' + prof.city + ')' : '') + ' — review in Workers.'); fireAutomation('new_worker', { appUrl: APP_URL, businessEmail: BUSINESS_EMAIL, adminEmails: adminEmails(), worker: { name: u.name, email: u.email, phone: u.phone || '', status: u.status, profile: u.profile || {} } }); } save(); return send(res, 201, { user: pubUser(u), token: newSession(u) });
  }
  if (p === '/api/login' && req.method === 'POST') {
    const b = await readBody(req);
    const email = String(b.email || '').trim().toLowerCase(); // v101 (M10): same canonicalization as signup
    const blocked = loginBlockedSecs(req, email);
    if (blocked > 0) return send(res, 429, { error: 'too many failed login attempts — try again in ' + Math.ceil(blocked / 60) + ' minute(s)' }, { 'Retry-After': String(blocked) });
    // v80.7 fix #1: a non-string/empty password gets the normal
    // invalid-credentials answer — it never reaches scrypt (throw = crash)
    if (typeof b.password !== 'string' || !b.password) { noteLoginFailure(req, email); return send(res, 401, { error: 'wrong email or password' }); }
    const u = db.users.find(x => x.email === email);
    // v101 (M11): an unknown email still pays the scrypt cost (against a
    // dummy hash) — otherwise the response time itself reveals whether
    // the account exists.
    const pwOkLogin = u ? checkPw(b.password || '', u.pw) : (checkPw(b.password || '', dummyPwHash()), false);
    if (!u || !pwOkLogin) { noteLoginFailure(req, email); audit(null, 'auth.login_failed', email, 'from ' + clientIp(req)); return send(res, 401, { error: 'wrong email or password' }); }
    loginAttempts.delete(loginKey(req, email));
    if (u.role === 'admin') audit(u, 'auth.login', '', 'admin sign-in from ' + clientIp(req));
    claimOrphanRecords(u); // v80 P1-1: also at login — covers accounts created before the claim existed
    const token = newSession(u);
    return send(res, 200, { user: pubUser(u), token }, { 'Set-Cookie': sessionCookie(token, req) });
  }
  if (p === '/api/auth/forgot' && req.method === 'POST') {
    const b = await readBody(req);
    const email = (b.email || '').toLowerCase().trim();
    // ALWAYS the same generic answer — whether the email has an account or
    // not — so this endpoint can never be used to enumerate accounts.
    // v101 (M16): the per-email cap alone let an attacker burn a
    // victim's hourly reset budget from anywhere; a per-IP cap rides
    // alongside. The generic answer never changes either way.
    const forgotIpOk = !rateLimitHit('forgot-ip:' + clientIp(req), 20, 3600000);
    if (email && pwResetRateOk(email) && forgotIpOk) {
      const u = db.users.find(x => x.email === email);
      if (u) {
        const token = crypto.randomBytes(32).toString('hex');
        u.pwReset = { hash: sha256hex(token), expiresAt: Date.now() + 3600000 }; // hash only, 60 minutes; replaces any previous token
        save();
        await sendPasswordResetEmail(u, token);
      } else {
        // v101 (M15): no account → no mail round-trip happens, which used
        // to make the response measurably faster. A fixed pad narrows
        // the timing gap (mitigation, not perfect equality).
        await new Promise(r => setTimeout(r, 200));
      }
    }
    return send(res, 200, { ok: true, message: cleanLang(b.lang) === 'es' ? PW_RESET_GENERIC_ES : PW_RESET_GENERIC });
  }
  if (p === '/api/auth/reset' && req.method === 'POST') {
    if (rateLimitHit('reset-try:' + clientIp(req), 30, 3600000)) return send(res, 429, { error: 'Too many reset attempts — wait a bit and request a fresh link.' }); // v101 (BAJA-5): per-IP attempt cap (was per-email only, on the request side)
    const b = await readBody(req);
    const token = String(b.token || '');
    const password = String(b.password || '');
    if (!token) return send(res, 400, { error: 'This reset link is invalid or has already been used.' });
    if (password.length < 8) return send(res, 400, { error: 'Your new password must be at least 8 characters.' });
    const hash = sha256hex(token);
    const u = db.users.find(x => x.pwReset && typeof x.pwReset.hash === 'string' && x.pwReset.hash.length === hash.length && crypto.timingSafeEqual(Buffer.from(x.pwReset.hash), Buffer.from(hash)));
    if (!u) { audit(null, 'auth.reset_failed', '', 'token not matched (ip ' + clientIp(req) + ')'); return send(res, 400, { error: 'This reset link is invalid or has already been used.' }); } // v101 (BAJA-5): failures are audited
    if (!u.pwReset.expiresAt || Number(u.pwReset.expiresAt) < Date.now()) {
      delete u.pwReset; save();
      return send(res, 400, { error: 'This reset link has expired — request a new one from the login form.' });
    }
    u.pw = hashPw(password);
    delete u.pwReset; // single use: consumed
    audit(u, 'auth.password_reset', '', 'password changed; all sessions invalidated');
    invalidateSessionsFor(u.id); // every prior session (any device) is signed out
    save();
    return send(res, 200, { ok: true, message: userLangOf(u) === 'es' ? 'Tu contraseña ha sido actualizada — entra con tu contraseña nueva.' : 'Your password has been updated — log in with your new password.' });
  }
  if (p === '/api/logout' && req.method === 'POST') {
    // v80.8 (audit #6): logout REVOKES the server-side session — the
    // presented token (Bearer or cookie) dies here, not just the cookie
    // in the browser. Before, the token stayed valid for its full 30-day
    // TTL after "logging out". Other sessions of the same account (other
    // devices) are NOT touched — that is invalidateSessionsFor's job,
    // reserved for password reset / account deletion.
    const bearerOut = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const cookieOut = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('ghs_session='));
    const tokOut = bearerOut || (cookieOut ? cookieOut.slice('ghs_session='.length) : '');
    if (tokOut) dropSession(tokOut);
    if (user && user.role === 'worker' && user.liveLoc) { delete user.liveLoc; save(); }
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'ghs_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0' + (isHttpsReq(req) ? '; Secure' : '') });
  }
  if (p === '/api/me' && req.method === 'GET') { if (!user) return send(res, 401, { error: 'login required' }); return send(res, 200, { user: pubUser(user) }); }
  if (p === '/api/me/service-address' && req.method === 'POST') {
    if (!requireRole(user, ['customer', 'admin'], res)) return;
    const b = await readBody(req);
    const serviceAddress = cleanText(b.serviceAddress, 300);
    if (!serviceAddress) return send(res, 400, { error: 'service address required', code: 'ADDRESS_REQUIRED' });
    user.serviceAddress = serviceAddress;
    save();
    return send(res, 200, { ok: true, serviceAddress, user: pubUser(user) });
  }
  // v80.19 IDIOMA: the EN|ES toggle persists on the account while logged
  // in, so server-composed emails speak the user's language and every
  // device heals to the same choice. Only 'es'/'en' ever land.
  if (p === '/api/me/lang' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    const b = await readBody(req);
    const lang = cleanLang(b.lang);
    if (!lang) return send(res, 400, { error: 'lang must be es or en' });
    if (user.lang !== lang) { user.lang = lang; save(); }
    return send(res, 200, { ok: true, lang, user: pubUser(user) });
  }
  // v80.28 BÚSQUEDA (audit P1-8 / A-8): menu favorites + recents live
  // on the account so they follow the customer across devices; guests
  // keep theirs in localStorage and the client merges at login. The
  // client posts its whole list; the server validates every id
  // against SERVER_MENU and caps (favorites 24, recents 8) — a stale
  // or invented id can never be stored, let alone priced.
  if (p === '/api/me/favorites' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    const b = await readBody(req);
    user.favorites = cleanMenuIdList(b.favorites, 24);
    save();
    return send(res, 200, { ok: true, favorites: user.favorites, user: pubUser(user) });
  }
  if (p === '/api/me/recents' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    const b = await readBody(req);
    if (Array.isArray(b.recents)) {
      user.recents = cleanMenuIdList(b.recents, 8);
    } else {
      const sid = typeof b.serviceId === 'string' ? b.serviceId : '';
      if (!SERVER_MENU[sid]) return send(res, 400, { error: 'unknown service' });
      user.recents = [sid].concat(cleanMenuIdList(user.recents, 8).filter(x => x !== sid)).slice(0, 8);
    }
    save();
    return send(res, 200, { ok: true, recents: user.recents, user: pubUser(user) });
  }
  // Home details + start preference: the member maintains these from their
  // account area. Partial update — only fields present in the body change.
  // Nothing here books, schedules, or charges anything: the start date is a
  // preference the Team confirms with the member.
  if (p === '/api/me/home-details' && req.method === 'POST') {
    if (!requireRole(user, ['customer', 'admin'], res)) return;
    const b = await readBody(req);
    if (b.zipCode !== undefined) user.zipCode = cleanZip(b.zipCode);
    if (b.homeType !== undefined) user.homeType = cleanEnum(b.homeType, HOME_TYPES);
    if (b.yardSize !== undefined) user.yardSize = cleanEnum(b.yardSize, YARD_SIZES);
    if (b.homeNotes !== undefined) user.homeNotes = cleanText(b.homeNotes, 300);
    if (b.startPreference !== undefined) user.startPreference = cleanStartPreference(b.startPreference);
    save();
    return send(res, 200, { ok: true, user: pubUser(user) });
  }

  // ---------- Worker self-service (v41) ----------
  // The worker maintains his OWN profile from the worker panel — including
  // accounts created under the old model: every field below is editable
  // post-login for pre-existing workers, prefilled from their stored
  // profile (name, phone, city, areas, skills text). Nothing is gated on
  // when or how the account was created.
  if (p === '/api/me/worker-profile' && req.method === 'POST') {
    if (!requireRole(user, ['worker'], res)) return;
    const b = await readBody(req);
    user.profile = user.profile || {};
    if (b.name !== undefined) { const n = cleanText(b.name, 80); if (!n) return send(res, 400, { error: 'name cannot be empty' }); user.name = n; }
    if (b.phone !== undefined) user.phone = cleanText(b.phone, 40);
    if (b.city !== undefined) user.profile.city = cleanText(b.city, 80);
    if (b.areas !== undefined) user.profile.areas = cleanText(b.areas, 300);
    if (b.skills !== undefined) {
      const list = (Array.isArray(b.skills) ? b.skills : String(b.skills || '').split(',')).map(s => cleanText(String(s), 60)).filter(Boolean).slice(0, 30);
      user.profile.skills = list; user.skills = list; // keep the legacy name-list in sync (signup does the same)
    }
    // v41: profile photo — a data URL string sets it, null removes it.
    // Only ever the worker's OWN photo (this endpoint is session-scoped).
    if (b.photo !== undefined) {
      if (b.photo === null) delete user.profile.photo;
      else if (isPhotoDataUrl(b.photo)) user.profile.photo = b.photo;
      else return send(res, 400, { error: 'photo must be an image' });
    }
    save();
    return send(res, 200, { ok: true, user: pubUser(user) });
  }
  // ---------- Duty location feed (v41) ----------
  // Gabriel's rule: a worker shares his location WHILE LOGGED IN — the
  // Team dispatches from it. Stored on u.liveLoc, SEPARATE from the
  // job-trip j.liveLoc (which stays On-my-way-only). Only the Team ever
  // reads this feed (admin master map); customers NEVER see it. Paused
  // = off duty: a post while paused clears instead of storing, and
  // logout clears it too.
  if (p === '/api/me/location' && req.method === 'POST') {
    if (!requireRole(user, ['worker'], res)) return;
    const b = await readBody(req);
    if (b.clear === true) { if (user.liveLoc) { delete user.liveLoc; save(); } return send(res, 200, { ok: true, sharing: false }); }
    if (workerPaused(user)) { if (user.liveLoc) { delete user.liveLoc; save(); } return send(res, 200, { ok: true, sharing: false, paused: true }); }
    const lat = Number(b.lat), lng = Number(b.lng);
    if (!isFinite(lat) || !isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return send(res, 400, { error: 'invalid coordinates' });
    user.liveLoc = { lat, lng, updatedAt: new Date().toISOString() };
    // v80.16: an ACCEPTED post also becomes the account's LAST KNOWN
    // position (u.lastLoc) and records the location OPT-IN
    // (u.locOptInAt) — both persist on the user record across logins,
    // unlike u.liveLoc, which logout still wipes (the v41 rule stands:
    // the LIVE point dies at logout; the account's memory that this
    // tech shares location, and where he last was, does not). Ri Chen
    // had to re-grant location at every login because the only record
    // was a localStorage flag in one browser. u.lastLoc is also what
    // lets the 50-mile board filter measure a tech whose profile city
    // is missing or unmeasurable (see workerBaseCoords).
    user.lastLoc = { lat, lng, updatedAt: user.liveLoc.updatedAt };
    if (!user.locOptInAt) user.locOptInAt = user.liveLoc.updatedAt;
    save();
    return send(res, 200, { ok: true, sharing: true });
  }
  // v80.16: the permission card's ACTIVATE tap records the opt-in on
  // the ACCOUNT, server-side — the client flag ('ghsLoc' localStorage)
  // is wiped by a PWA reinstall / cache clear / new browser, and the
  // tech had to re-grant at every login. Worker-only, like the feed.
  if (p === '/api/me/location/opt-in' && req.method === 'POST') {
    if (!requireRole(user, ['worker'], res)) return;
    const b = await readBody(req);
    if (b.optedIn === true) { if (!user.locOptInAt) user.locOptInAt = new Date().toISOString(); }
    else if (b.optedIn === false) { delete user.locOptInAt; }
    save();
    return send(res, 200, { ok: true, locOptIn: !!user.locOptInAt, lastLoc: user.lastLoc || null });
  }
  // The 7 trade boxes: partial merge — only the boxes sent change, and the
  // Team's verified levels are never touched by worker input.
  if (p === '/api/me/trades' && req.method === 'POST') {
    if (!requireRole(user, ['worker'], res)) return;
    const b = await readBody(req);
    const input = (b.tradeSkills && typeof b.tradeSkills === 'object' && !Array.isArray(b.tradeSkills)) ? b.tradeSkills : (b.skills && typeof b.skills === 'object' && !Array.isArray(b.skills) ? b.skills : null);
    if (!input) return send(res, 400, { error: 'tradeSkills object required' });
    user.tradeSkills = mergeTradeSkills(user.tradeSkills, input);
    save();
    return send(res, 200, { ok: true, user: pubUser(user), tradeSkills: tradeSkillsOf(user), skillsRated: skillsRatedCount(user) });
  }
  // Availability: preset + custom days + the pause toggle. The covered
  // cities are the profile areas (editable via /api/me/worker-profile).
  if (p === '/api/me/availability' && req.method === 'POST') {
    if (!requireRole(user, ['worker'], res)) return;
    const b = await readBody(req);
    const c = cleanAvailability(b, user.availability);
    if (c.error) return send(res, 400, { error: c.error });
    user.availability = c.value;
    save();
    return send(res, 200, { ok: true, user: pubUser(user), availability: publicAvailability(user) });
  }
  // Money view (v41): one consolidated read over the EXISTING payout
  // records — job payout stamps (payoutStatus / payoutAt / payOffer) and
  // the worker's Connect state. No new money mechanics.
  if (p === '/api/worker/money' && req.method === 'GET') {
    if (!requireRole(user, ['worker'], res)) return;
    sweepPendingPayouts(); sweepPendingBounties();
    const mine = db.jobs.filter(j => j.assignedWorkerId === user.id && (j.payoutStatus || j.status === 'Done — photos sent'))
      .slice().sort((a, b) => String(b.payoutAt || b.claimedAt || b.createdAt || '') < String(a.payoutAt || a.claimedAt || a.createdAt || '') ? -1 : 1)
      .map(j => ({ jobId: j.id, service: j.service || '', city: j.city || '', amount: money(Number(j.payOffer) + jobSalesCommission(j)), payOffer: money(j.payOffer), salesCommission: jobSalesCommission(j), status: j.payoutStatus || 'pending', payoutAt: j.payoutAt || null, date: j.payoutAt || j.claimedAt || j.createdAt || null }));
    const paidOut = money(mine.filter(e => e.status === 'paid').reduce((s, e) => s + e.amount, 0));
    const pending = money(mine.filter(e => e.status !== 'paid').reduce((s, e) => s + e.amount, 0));
    return send(res, 200, { ok: true, connect: { connected: !!user.stripeAccountId, ready: !!user.stripePayoutsReady, detailsSubmitted: !!user.stripeDetailsSubmitted }, totals: { paidOut, pending, jobs: mine.length }, entries: mine });
  }

  // ---------- v80.23 REFERIDOS DE CLIENTE: the customer's own referral surface (audit A-3) ----------
  // Mirrors /api/worker/referrals: personal code + APEX links riding the
  // ?src= stamp, the people who arrived through it, and the tracked
  // credits it earned — the balance the customer sees in their account.
  if (p === '/api/me/referrals' && req.method === 'GET') {
    if (!requireRole(user, ['customer'], res)) return;
    const code = ensureCustReferralCode(user);
    const signups = db.users.filter(u => u.role === 'customer' && u.id !== user.id && u.source && u.source.toUpperCase() === code.toUpperCase()).map(u => {
      const plan = membershipPlanOf(u);
      return { name: u.name || '', memberActive: plan.status === 'active', joinedAt: u.createdAt || null, credited: !!u.referralCustCreditId };
    });
    const credits = customerReferralCreditsOf().filter(e => e.referrerId === user.id).slice().reverse().map(e => ({ id: e.id, customerName: e.customerName || '', planKey: e.planKey || '', amount: e.amount, status: e.status, createdAt: e.createdAt }));
    const earned = money(credits.reduce((s, e) => s + Number(e.amount || 0), 0));
    const balance = money(credits.filter(e => e.status === 'available').reduce((s, e) => s + Number(e.amount || 0), 0));
    return send(res, 200, { ok: true, code, link: appBase() + '/?src=' + code, plusLink: appBase() + '/plus?src=' + code, credit: CUSTOMER_REFERRAL_CREDIT, signups, credits, totals: { earned, balance, count: credits.length } });
  }
  // ---------- v80.27 TEMPORADA (audit A-4): seasonal rebooking proposals ----------
  // Repeatable services run on a natural cycle — gutter cleaning,
  // pressure washing, holiday lights (+ take-down) and filter swaps.
  // When a customer's OWN paid history shows one of those services and
  // its season is open again, the ACCOUNT surfaces a one-tap rebooking
  // proposal at the CURRENT catalog price (list headline, member price
  // as its own line — Gabriel's price-presentation law). Confirming
  // builds a normal customer cart link: the cart page runs the standard
  // checkout and the ONE depositSplit law — nothing bypasses payment
  // or pricing, and the proposal then never fires again that season
  // (nor after a dismissal).
  // AUTOMATION BOUNDARY (Gabriel's STOP TOTAL, 2026-10-20): this is an
  // IN-APP surface only — no email, no push, no scheduled send of any
  // kind leaves this code. The proposal exists only when the customer
  // visits their account. SEASONAL_NOW_MS is a test-only clock knob
  // (same family as EST_REMIND_THROTTLE_MS); production never sets it.
  if (p === '/api/me/seasonal' && req.method === 'GET') {
    if (!requireRole(user, ['customer'], res)) return;
    return send(res, 200, { ok: true, proposals: seasonalProposalsFor(user) });
  }
  if (p === '/api/me/seasonal/confirm' && req.method === 'POST') {
    if (!requireRole(user, ['customer'], res)) return;
    const b = await readBody(req);
    const sid = cleanText(b.serviceId, 60);
    const prop = seasonalProposalsFor(user).find(x => x.serviceId === sid);
    if (!prop) return send(res, 404, { error: 'no seasonal proposal for that service right now' });
    const def = SEASONAL_SERVICES.find(s => s.serviceId === sid);
    const items = normalizeCartItems([{ serviceId: def.cartServiceId || sid, name: prop.name, qty: 1, unitPrice: prop.list }]);
    const totals = cartTotals(items);
    const c = { id: linkId('CRT'), items, listTotal: totals.listTotal, memberTotal: totals.memberTotal, note: '', customerName: user.name || '', customerPhone: user.phone || '', customerEmail: (user.email || '').toLowerCase(), lang: userLangOf(user), status: 'open', customer: null, memberApplied: false, payPi: '', payment: null, requestId: '', paidAt: null, createdBy: 'seasonal', seasonal: { serviceId: sid, seasonKey: prop.seasonKey }, source: user.source || null, createdAt: new Date().toISOString() };
    cartsOf().push(c);
    seasonalActionsOf().push({ id: id('SEA'), userId: user.id, serviceId: sid, seasonKey: prop.seasonKey, status: 'booked', cartId: c.id, at: new Date().toISOString() });
    audit(user, 'seasonal.confirm', c.id, sid + ' · ' + prop.seasonKey + ' · ' + usd(totals.listTotal));
    save();
    const due = user.homeCareStatus === 'active' ? totals.memberTotal : totals.listTotal;
    const split = depositSplit(Math.round(due * 100));
    return send(res, 201, { ok: true, cart: publicCart(c), link: cartLink(c), totals: { list: totals.listTotal, member: totals.memberTotal, due, deposit: split.depositCents / 100, balance: split.balanceCents / 100 } });
  }
  if (p === '/api/me/seasonal/dismiss' && req.method === 'POST') {
    if (!requireRole(user, ['customer'], res)) return;
    const b = await readBody(req);
    const sid = cleanText(b.serviceId, 60);
    const prop = seasonalProposalsFor(user).find(x => x.serviceId === sid);
    if (!prop) {
      const already = seasonalActionsOf().some(a => a.userId === user.id && a.serviceId === sid);
      if (already) return send(res, 200, { ok: true, already: true });
      return send(res, 404, { error: 'no seasonal proposal for that service right now' });
    }
    seasonalActionsOf().push({ id: id('SEA'), userId: user.id, serviceId: sid, seasonKey: prop.seasonKey, status: 'dismissed', cartId: '', at: new Date().toISOString() });
    audit(user, 'seasonal.dismiss', sid, prop.seasonKey);
    save();
    return send(res, 200, { ok: true });
  }
  // ---------- v80.11 ALCANCE: tech zone — referrals, sales menu, sales carts, estimate creator ----------
  if (p === '/api/worker/referrals' && req.method === 'GET') {
    if (!requireRole(user, ['worker'], res)) return;
    sweepPendingBounties();
    const code = ensureReferralCode(user);
    const signups = db.users.filter(u => u.role === 'customer' && u.source && u.source.toUpperCase() === code.toUpperCase()).map(u => {
      const plan = membershipPlanOf(u);
      return { name: u.name || '', plan: plan.status === 'active' ? (plan.name || plan.planKey || '') : '', memberActive: plan.status === 'active', joinedAt: u.createdAt || null, bountyPaid: !!u.referralBountyId };
    });
    const bounties = referralBountiesOf().filter(e => e.workerId === user.id).slice().reverse().map(e => ({ id: e.id, customerName: e.customerName || '', planKey: e.planKey || '', amount: e.amount, status: e.status, createdAt: e.createdAt, paidAt: e.paidAt || null }));
    const earned = money(bounties.filter(e => e.status === 'paid').reduce((s, e) => s + Number(e.amount || 0), 0));
    const pendingB = money(bounties.filter(e => e.status !== 'paid').reduce((s, e) => s + Number(e.amount || 0), 0));
    return send(res, 200, { ok: true, code, link: appBase() + '/?src=' + code, plusLink: appBase() + '/plus?src=' + code, bounty: REFERRAL_BOUNTY, signups, bounties, totals: { earned, pending: pendingB } });
  }
  if (p === '/api/worker/sales-menu' && req.method === 'GET') {
    if (!requireRole(user, ['worker'], res)) return;
    if (user.status !== 'active') return send(res, 403, { error: 'worker not active yet — the Team reviews and activates workers first' });
    // v84: the sell-a-job sales menu lives in the TECHNICIAN zone only —
    // a helper (workerClass 'ayudante') never sees it, here or in the SPA.
    if (user.workerClass === 'ayudante') return send(res, 403, { error: 'the sales menu is for technicians', code: 'TECH_ONLY' });
    // TECH ZONE ONLY: the customer LIST price (public) + HIS guaranteed
    // take — v80.13: 68% of the list price (Gabriel's sold-take law),
    // broken out as pay + the $10 commission line inside it. The payout
    // itself computes on the job's FINAL total (the member total when
    // the buyer is a member). No member prices, no margins, no other
    // internal math beyond his own.
    const items = Object.keys(SERVER_MENU).filter(serviceId => !isEstimateFirst(serviceId)).map(serviceId => {
      const st = soldTakeForTotal(SERVER_MENU[serviceId].p);
      return { serviceId, price: SERVER_MENU[serviceId].p, pay: st.pay, commission: st.commission, take: st.take };
    });
    return send(res, 200, { ok: true, commission: SALES_COMMISSION, items });
  }
  if (p === '/api/worker/carts' && req.method === 'POST') {
    if (!requireRole(user, ['worker'], res)) return;
    if (user.status !== 'active') return send(res, 403, { error: 'worker not active yet — the Team reviews and activates workers first' });
    const b = await readBody(req);
    // Prices are NEVER the tech's input: every line is re-priced from
    // SERVER_MENU here (the admin builder trusts Gabriel; a seller cart
    // trusts only the catalog). Add-ons ride the customer's own menu
    // flow — a sales cart is service + quantity, priced by the book.
    const rawItems = Array.isArray(b.items) ? b.items.slice(0, 20) : [];
    if (!rawItems.length) return send(res, 400, { error: 'add at least one service to the cart' });
    const items = [];
    for (const raw of rawItems) {
      const sid = cleanText(raw && raw.serviceId, 60);
      const svc = SERVER_MENU[sid];
      if (!svc) return send(res, 400, { error: 'unknown service: ' + (sid || '(blank)') });
      if (isEstimateFirst(sid)) return send(res, 400, { error: 'estimate-first service — it is quoted on an estimate, never sold at a menu price: ' + sid });
      const qty = Math.max(1, Math.min(99, Math.round(Number(raw.qty) || 1)));
      items.push({ serviceId: sid, name: cleanText(raw.name, 120) || sid, qty, unitPrice: svc.p, lineTotal: money(qty * svc.p), memberUnit: svc.m });
    }
    const totals = cartTotals(items);
    if (!(totals.listTotal > 0)) return send(res, 400, { error: 'the cart total must be over $0' });
    const c = { id: linkId('CRT'), items, listTotal: totals.listTotal, memberTotal: totals.memberTotal, note: cleanText(b.note, 500), customerName: cleanText(b.customerName, 80), customerPhone: cleanText(b.customerPhone, 40), customerEmail: cleanText(b.customerEmail, 160).toLowerCase(), lang: b.lang === 'es' ? 'es' : 'en', status: 'open', customer: null, memberApplied: false, payPi: '', payment: null, requestId: '', paidAt: null, createdBy: user.id, soldByWorkerId: user.id, source: ensureReferralCode(user), createdAt: new Date().toISOString() };
    cartsOf().push(c);
    audit(user, 'cart.tech_create', c.id, items.length + ' item(s) · ' + usd(c.listTotal) + ' · sold by ' + user.name);
    save();
    return send(res, 201, { cart: publicCart(c), link: cartLink(c) });
  }
  if (p === '/api/worker/estimates' && req.method === 'GET') {
    if (!requireRole(user, ['worker'], res)) return;
    const mine = db.requests.filter(r => r.createdByWorkerId === user.id).slice().reverse().map(r => ({ id: r.id, customerName: r.customerName || '', service: r.service || '', total: r.quote != null ? r.quote : (r.estimate ? r.estimate.total : null), status: r.status, createdAt: r.createdAt, link: estimatePageLink(r) }));
    return send(res, 200, { ok: true, estimates: mine });
  }
  if (p === '/api/worker/estimates' && req.method === 'POST') {
    if (!requireRole(user, ['worker'], res)) return;
    if (user.status !== 'active') return send(res, 403, { error: 'worker not active yet — the Team reviews and activates workers first' });
    const b = await readBody(req);
    const email = cleanText(b.customerEmail, 160).toLowerCase();
    const customerName = cleanText(b.customerName, 80);
    if (!customerName && !email) return send(res, 400, { error: 'add at least the customer name or email so the estimate can reach them' });
    const scope = cleanText(b.description, 1000);
    if (!scope) return send(res, 400, { error: 'describe the work (scope) — the customer approves exactly what you write here' });
    const hours = Number(b.hours);
    if (!(hours >= 0.25) || hours > 40) return send(res, 400, { error: 'estimated hours required (0.25 to 40) — the suggested price comes from the hours' });
    const suggested = money(hours * COMPANY_HOURLY);
    let listTotal = suggested;
    if (b.price != null && b.price !== '') { const bp = Number(b.price); if (!(bp > 0)) return send(res, 400, { error: 'price must be over $0' }); listTotal = clampMoney(bp); }
    if (listTotal > 1000) return send(res, 400, { error: 'estimates cap at the $1,000 per-job limit — split the work or ask the Team' });
    // His pay (v80.13, Gabriel's 68% law): his own estimate IS a sale,
    // so his take is 68% of the FINAL total the customer pays (after
    // any member discount), commission included — not the hours model.
    // The margin floor is checked against THAT take for each candidate
    // total; the post-fee margin lands ~29% at any total, so the floor
    // below stays as a guard that should effectively never fire.
    const cust = email ? db.users.find(u => u.role === 'customer' && (u.email || '').toLowerCase() === email) : null;
    const r = { id: linkId('GHS'), customerId: cust ? cust.id : '', customerName: customerName || (cust ? cust.name : ''), customerEmail: email, customerPhone: cleanText(b.customerPhone, 40) || (cust ? (cust.phone || '') : ''), service: cleanText(b.service, 120) || 'Estimate', description: scope, city: cleanText(b.city, 80), address: cleanText(b.address, 300), when: cleanText(b.when, 200), estimateType: 'inperson', membership: 'none', estimateDue: 0, status: 'New', quote: null, quoteNote: '', estimate: null, photos: [], messages: [], createdAt: new Date().toISOString(),
      techCreated: true, createdByWorkerId: user.id, createdByWorkerName: user.name || '', soldByWorkerId: user.id, lang: userLangOf(user), source: ensureReferralCode(user) };
    const buildEst = (total) => applyMemberDiscount(normalizeEstimate({ items: [{ description: scope, qty: hours, unitPrice: money(total / hours), type: 'labor' }] }, r), r, cust);
    const marginOk = (total) => marginOkAfterFees(total, soldTakeForTotal(total).take);
    let est = buildEst(listTotal);
    let adjusted = false; const adjustedFrom = est.total;
    if (!marginOk(est.total)) {
      // RAISE to the minimum total that clears the 20% floor after his
      // 68% take + Stripe fees (the member discount, when it applies,
      // rides on top of the labor line — solve for the pre-discount total).
      const need = minTotalForSoldMargin();
      const discFactor = est.discountPct > 0 ? (1 - est.discountPct / 100) : 1;
      const raised = money(Math.ceil((need / discFactor) * 100) / 100 + 0.01);
      if (raised > 1000) return send(res, 400, { error: 'at the hours you estimated, even the minimum price that keeps the company margin passes the $1,000 per-job limit — split the work or ask the Team' });
      est = buildEst(raised);
      adjusted = true;
      if (!marginOk(est.total)) return send(res, 400, { error: 'could not price this estimate inside the margin rules — ask the Team' });
    }
    if (est.total > 1000) return send(res, 400, { error: 'estimates cap at the $1,000 per-job limit — split the work or ask the Team' });
    // Out DIRECTLY — Gabriel's decision: no approval step anywhere in
    // this path. The protections are the guards above + full admin
    // visibility from this moment (flag + notification + audit).
    est.sentAt = new Date().toISOString();
    if (!est.validUntil) est.validUntil = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    est.remindedAt = null;
    r.estimate = est; r.quote = est.total; r.status = 'Quoted';
    r.messages.push({ from: 'team', name: user.name + ' · General Handyman Solutions', text: 'Professional estimate sent: $' + est.total.toFixed(2) + ' total (' + (estimateHasMaterials(est) ? 'materials included in this estimate' : 'labor only — you buy materials/parts') + '). Due to book: $' + est.bookingDue.toFixed(2) + '; balance at completion: $' + est.balanceDue.toFixed(2) + '.', at: new Date().toISOString() });
    db.requests.unshift(r);
    if (r.customerId) notify(r.customerId, 'quote', 'You received a professional estimate for request ' + r.id + ': $' + est.total.toFixed(2) + '. Open your request to review it and approve.', '/estimate/' + r.id);
    notifyAdmins('quote', 'TECH ESTIMATE ' + r.id + ' by ' + user.name + ' for ' + (r.customerName || r.customerEmail || 'customer') + ': $' + est.total.toFixed(2) + (adjusted ? ' (system-raised from $' + adjustedFrom.toFixed(2) + ' to hold the margin)' : '') + ' — sent directly, no approval step.');
    audit(user, 'estimate.tech_create', r.id, (r.customerName || r.customerEmail || '') + ' · $' + est.total.toFixed(2) + ' · ' + hours + 'h' + (adjusted ? ' · raised from $' + adjustedFrom.toFixed(2) : ''));
    save();
    let emailed = false;
    if (/.+@.+\..+/.test(email)) {
      try { const au = await sendAutomation('estimate_sent', requestAutomationPayload(r)); if (au && au.sent) { r.estimateEmailSentAt = new Date().toISOString(); emailed = true; save(); } } catch (e) { /* the in-app estimate already landed — email is a bonus */ }
    }
    return send(res, 201, { ok: true, requestId: r.id, link: estimatePageLink(r), total: est.total, suggested, adjusted, adjustedFrom: adjusted ? adjustedFrom : null, emailed });
  }

  // ---------- Membership self-service (added 2026-10-21, v20) ----------
  // Logged-in members manage their own plan from the dashboard: change to
  // another plan (Stripe prorates), cancel (Gabriel's rule: takes effect
  // at the END of the already-paid month), and undo a pending cancellation.
  // The /api/stripe/portal endpoint above stays as-is for card updates.
  if (p === '/api/me/membership' && req.method === 'GET') {
    if (!user) return send(res, 401, { error: 'login required' });
    const plan = membershipPlanOf(user);
    let currentPeriodEnd = null;
    if (plan.subscriptionId && stripeReady()) {
      try {
        const sub = await stripeGet('/subscriptions/' + plan.subscriptionId);
        if (sub && sub.current_period_end) currentPeriodEnd = new Date(Number(sub.current_period_end) * 1000).toISOString();
      } catch (e) { /* the confirm screens fall back to generic wording */ }
    }
    return send(res, 200, { ok: true, plan, currentPeriodEnd });
  }
  if (p === '/api/me/membership/change' && req.method === 'POST') {
    if (!requireRole(user, ['customer', 'admin'], res)) return;
    const b = await readBody(req);
    const current = membershipPlanOf(user);
    if (current.status !== 'active' || !current.subscriptionId) return send(res, 403, { error: 'you do not have an active membership to change' });
    const plan = MEMBERSHIP_PLANS[b.plan];
    if (!plan) return send(res, 400, { error: 'unknown membership plan' });
    if (plan.key === current.planKey) return send(res, 400, { error: 'you are already on that plan' });
    if ((plan.type === 'yard' || plan.type === 'plus') && !cleanText(user.serviceAddress, 300)) return send(res, 400, { error: 'Add your service address in "My home" first — plans with yard visits need the address where we will do the work.', code: 'ADDRESS_REQUIRED' });
    if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet — text or call the Team at (707) 862-3773' });
    try {
      const sub = await stripeGet('/subscriptions/' + current.subscriptionId);
      const item = sub && sub.items && Array.isArray(sub.items.data) ? sub.items.data[0] : null;
      if (!item || !item.id) return send(res, 502, { error: 'could not read your subscription — try again in a minute' });
      const priceId = await membershipPriceIdFor(plan);
      if (!priceId) return send(res, 400, { error: 'that plan is not available right now — text or call the Team at (707) 862-3773' });
      await stripeApi('/subscriptions/' + current.subscriptionId, {
        'items[0][id]': item.id, 'items[0][price]': priceId,
        proration_behavior: 'create_prorations',
        cancel_at_period_end: 'false', // a plan change also clears a pending cancellation
        'metadata[userId]': user.id, 'metadata[kind]': plan.kind, 'metadata[plan]': plan.key
      });
      // Local record follows immediately (the subscription.updated webhook
      // reconciles to the same plan afterwards — price wins over metadata).
      setMembershipPlan(user, plan.key, { status: 'active', priceId, productId: plan.productId || '', subscriptionId: current.subscriptionId, since: current.since || null, cancelAt: null });
      if (plan.type === 'homecare' || plan.type === 'plus') {
        user.homeCareStatus = 'active';
        if (!user.homeCareSince) user.homeCareSince = current.since || new Date().toISOString();
        user.homeCareCancelAt = null;
      } else if (current.type === 'homecare' || current.type === 'plus') {
        user.homeCareStatus = 'none'; // yard-only plan: the HomeCare benefits go with the old plan
        user.homeCareCancelAt = null;
      }
      // freeEstimateUsed is deliberately untouched: one free estimate per
      // account, and switching plans never re-grants or removes it.
      // v25 (B2): changing INTO a yard plan generates this period's visit
      // proposals right away (the subscription.updated webhook sync that
      // follows reconciles to the same deduped set).
      if (plan.visitsPerMonth > 0) ensureYardVisitProposals(user);
      save();
      notify(user.id, 'membership', 'Your membership is now ' + plan.name + ' ($' + (plan.monthlyCents / 100) + '/mo). Your new plan starts today.', '#memberships');
      notifyAdmins('membership', user.name + ' (' + user.email + ') changed their plan from ' + current.name + ' ($' + current.monthly + '/mo) to ' + plan.name + ' ($' + (plan.monthlyCents / 100) + '/mo).');
      return send(res, 200, { ok: true, user: pubUser(user), plan: membershipPlanOf(user) });
    } catch (e) { console.error('membership change failed', e.message); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
  }
  if (p === '/api/me/membership/cancel' && req.method === 'POST') {
    if (!requireRole(user, ['customer', 'admin'], res)) return;
    const current = membershipPlanOf(user);
    if (current.status !== 'active' || !current.subscriptionId) return send(res, 403, { error: 'you do not have an active membership to cancel' });
    if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet — text or call the Team at (707) 862-3773' });
    try {
      // Gabriel's decision: cancellation takes effect at the END of the
      // already-paid month — the member keeps every benefit until then.
      const updated = await stripeApi('/subscriptions/' + current.subscriptionId, { cancel_at_period_end: 'true' });
      const endSec = Number(updated && (updated.cancel_at || updated.current_period_end)) || 0;
      const cancelAt = endSec ? new Date(endSec * 1000).toISOString() : (current.cancelAt || null);
      setMembershipPlan(user, current.planKey, { status: 'active', subscriptionId: current.subscriptionId, since: current.since || null, priceId: current.priceId || undefined, cancelAt });
      if (current.type === 'homecare' || current.type === 'plus') user.homeCareCancelAt = cancelAt;
      save();
      notify(user.id, 'membership', 'Your ' + current.name + ' membership will stay active until ' + (cancelAt ? new Date(cancelAt).toLocaleDateString('en-US') : 'the end of your paid period') + ', then it ends and you will not be charged again.', '#memberships');
      notifyAdmins('membership', user.name + ' (' + user.email + ') cancelled ' + current.name + ' — active until ' + (cancelAt ? new Date(cancelAt).toLocaleDateString('en-US') : 'period end') + '.');
      return send(res, 200, { ok: true, cancelAt, user: pubUser(user), plan: membershipPlanOf(user) });
    } catch (e) { console.error('membership cancel failed', e.message); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
  }
  if (p === '/api/me/membership/reactivate' && req.method === 'POST') {
    if (!requireRole(user, ['customer', 'admin'], res)) return;
    const current = membershipPlanOf(user);
    if (current.status !== 'active' || !current.subscriptionId) return send(res, 403, { error: 'you do not have an active membership' });
    if (!current.cancelAt) return send(res, 400, { error: 'your membership is not set to cancel' });
    if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet — text or call the Team at (707) 862-3773' });
    try {
      await stripeApi('/subscriptions/' + current.subscriptionId, { cancel_at_period_end: 'false' });
      setMembershipPlan(user, current.planKey, { status: 'active', subscriptionId: current.subscriptionId, since: current.since || null, priceId: current.priceId || undefined, cancelAt: null });
      if (current.type === 'homecare' || current.type === 'plus') user.homeCareCancelAt = null;
      save();
      notify(user.id, 'membership', 'Good news — your ' + current.name + ' membership will keep renewing as usual. The cancellation was undone.', '#memberships');
      notifyAdmins('membership', user.name + ' (' + user.email + ') undid their ' + current.name + ' cancellation.');
      return send(res, 200, { ok: true, user: pubUser(user), plan: membershipPlanOf(user) });
    } catch (e) { console.error('membership reactivate failed', e.message); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
  }

  // ---------- Delete my account (added 2026-10-21, v26) ----------
  // Self-service account deletion — the Google Play data-deletion path.
  // Any role. The user confirms by typing their own account email exactly.
  // In-flight work BLOCKS deletion (the work must be finished, or the Team
  // reassigns/closes it first); history is then kept ANONYMIZED — amounts,
  // services and dates survive for tax/legal, every personal field goes.
  if (p === '/api/me/delete-account' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    const b = await readBody(req);
    const confirmEmail = cleanText(b.confirmEmail, 160).toLowerCase();
    if (!confirmEmail || confirmEmail !== (user.email || '').toLowerCase()) return send(res, 400, { error: 'type your account email address exactly to confirm deletion' });
    const uid = user.id;
    const JOB_DONE = 'Done — photos sent';
    const REQ_TERMINAL = ['Closed', 'Declined'];
    if (user.role === 'worker') {
      const activeJob = db.jobs.find(j => j.assignedWorkerId === uid && j.status !== JOB_DONE);
      if (activeJob) return send(res, 409, { error: 'You still have an assigned job that is not finished (' + activeJob.id + '). Finish it, or ask the Team to reassign it, before deleting your account.' });
      const activeVisit = db.yardVisits.find(v => v.assignedWorkerId === uid && !['done', 'cancelled'].includes(v.status));
      if (activeVisit) return send(res, 409, { error: 'You still have a yard visit that is not finished (' + activeVisit.id + '). Finish it, or ask the Team to reassign it, before deleting your account.' });
    }
    if (user.role === 'customer') {
      const openReq = db.requests.find(r => r.customerId === uid && !REQ_TERMINAL.includes(r.status));
      if (openReq) return send(res, 409, { error: 'You have a request still in progress (' + openReq.id + '). Let the Team finish or close it — or contact the Team — before deleting your account.' });
      const openJob = db.jobs.find(j => sseCustomerOwnsJob(j, user) && j.status !== JOB_DONE);
      if (openJob) return send(res, 409, { error: 'You have a job still in progress (' + openJob.id + '). Let the Team finish it — or contact the Team — before deleting your account.' });
    }
    // Cancel any active membership subscription NOW (deletion cancels
    // immediately — unlike the voluntary end-of-period cancel — and prepaid
    // membership payments are not refunded, per the Terms). Best-effort:
    // a Stripe failure is logged and never holds the deletion hostage.
    const plan = membershipPlanOf(user);
    const subId = (plan && plan.subscriptionId) || user.stripeSubscriptionId || '';
    if (subId && stripeReady()) {
      try { await stripeApi('/subscriptions/' + subId + '/cancel', {}); }
      catch (e) { console.error('delete-account: stripe cancel failed for', subId, '-', e.message); }
    }
    // Anonymize the history. Ownership through requests is resolved BEFORE
    // any record is touched, because anonymizing a request severs the link
    // its jobs are found through.
    const myReqIds = new Set(db.requests.filter(r => r.customerId === uid).map(r => r.id));
    db.requests.forEach(r => {
      if (!myReqIds.has(r.id)) return;
      r.customerId = null; r.anonymized = true;
      r.customerName = 'Deleted user'; r.customerEmail = ''; r.customerPhone = ''; r.address = '';
      (r.messages || []).forEach(m => { if (m && m.from === 'customer') m.name = ''; });
    });
    db.jobs.forEach(j => {
      if (j.customerId === uid || (j.requestId && myReqIds.has(j.requestId))) {
        if ('customerId' in j) j.customerId = null;
        j.customerName = 'Deleted user'; j.customerPhone = ''; j.address = '';
        j.anonymized = true;
        (j.messages || []).forEach(m => { if (m && m.from === 'customer') m.name = ''; });
      }
    });
    (db.invoices || []).forEach(inv => {
      if (inv.customerId === uid) {
        inv.customerId = null; inv.anonymized = true;
        inv.customerName = 'Deleted user'; inv.customerEmail = ''; inv.customerPhone = '';
      }
    });
    // Yard visits keep their operational record (date, photos, worker pay)
    // with the personal linkage removed. A deleted worker's visits keep the
    // record too and lose the assignee the same way.
    db.yardVisits.forEach(v => {
      if (v.userId === uid) { v.userId = null; v.anonymized = true; }
      if (v.assignedWorkerId === uid) v.assignedWorkerId = null;
    });
    stampTrialTombstone(user); // v101 (M9): before the record goes
    if (user.role === 'admin') db.adminEverExisted = true; // v101 (BAJA-6): bootstrap never re-opens
    // The user's own notifications and password-reset token die with the
    // account; every session is invalidated; then the record itself goes.
    db.notifications = (db.notifications || []).filter(n => n.userId !== uid);
    const idx = db.users.findIndex(u => u.id === uid);
    if (idx !== -1) db.users.splice(idx, 1);
    audit(user, 'account.delete', uid, user.role + ' · ' + (user.email || ''));
    invalidateSessionsFor(uid);
    save();
    return send(res, 200, { ok: true });
  }

  // ---------- customer requests ----------
  // Public: no account required. Anonymous requests store name/email/phone on
  // the request itself; logged-in customers keep member pricing + dashboard.
  if (p === '/api/requests' && req.method === 'POST') {
    if (rateLimitHit('req-create:' + clientIp(req), 1500, 600000)) return send(res, 429, { error: 'too many requests — try again in a few minutes' }); // v101 (M18)
    const b = await readBody(req);
    const photos = Array.isArray(b.photos) ? b.photos.filter(isPhotoDataUrl).slice(0, 6) : [];
    const formName = cleanText(b.customerName, 80);
    const formEmail = cleanText(b.customerEmail, 160).toLowerCase();
    const formPhone = cleanText(b.customerPhone, 40);
    const name = user ? user.name : formName;
    const email = user ? (user.email || '').toLowerCase() : formEmail;
    if (!name) return send(res, 400, { error: 'name required' });
    if (!/.+@.+\..+/.test(email)) return send(res, 400, { error: 'valid email required' });
    let customerId = user ? user.id : null;
    // Link to an existing customer account by email when one exists.
    if (!customerId && email) { const c = db.users.find(u => u.role === 'customer' && (u.email || '').toLowerCase() === email); if (c) customerId = c.id; }
    // Estimate pricing is authoritative from Stripe-verified membership, NOT from
    // what the customer picked in the form: active members of ANY plan
    // (HomeCare, HomeCare Plus, Yard Care) get $50 (or $0 for their one free
    // estimate, applied below), everyone else pays $75. (Policy 2026-10-21:
    // the free first on-site estimate is a once-per-account member benefit —
    // the same u.freeEstimateUsed flag HomeCare always used, now shared by
    // every plan; after it, Yard members pay the $50 member price like every
    // member. Canceled/lapsed members fall back to the regular $75 rules.)
    const hcActive = !!user && user.role === 'customer' && user.homeCareStatus === 'active';
    const userPlan = (user && user.role === 'customer') ? membershipPlanOf(user) : null;
    const memberActive = hcActive || !!(userPlan && userPlan.planKey && userPlan.status === 'active');
    let menuOrder = null;
    if (b.estimateType === 'menu' && b.menuOrder && typeof b.menuOrder === 'object') {
      const mo = b.menuOrder;
      // v46 CHARGE AUDIT FIX: the totals a menu order is charged on are
      // RECOMPUTED from SERVER_MENU — the client-sent totals/extras prices
      // are never trusted (before this fix, a tampered client could name
      // its own "due" and /api/orders/pay would charge exactly that).
      // Add-ons resolve by id; an older cached client that sends only
      // {name, price} resolves by exact add-on name for that service.
      // Unknown service or add-on -> 400, never a guessed price.
      const serviceId = cleanText(mo.serviceId, 60);
      const svcDef = SERVER_MENU[serviceId];
      if (!svcDef) return send(res, 400, { error: 'unknown menu service' });
      const addonEntries = [];
      for (const x of (Array.isArray(mo.extras) ? mo.extras.slice(0, 8) : [])) {
        const wantId = cleanText(x && x.id, 40);
        const wantName = cleanText(x && x.name, 80);
        let aid = (wantId && svcDef.a && svcDef.a[wantId]) ? wantId : '';
        if (!aid && wantName && svcDef.a) { for (const k of Object.keys(svcDef.a)) { if (svcDef.a[k][2] === wantName) { aid = k; break; } } }
        if (!aid) return send(res, 400, { error: 'unknown add-on for this service' });
        if (!addonEntries.some(e => e.id === aid)) addonEntries.push({ id: aid, qty: (x && x.qty) });
      }
      // Member pricing = HomeCare/Plus active on the server record (the
      // client order page uses the same homeCareStatus flag). A join
      // completed in this same checkout counts when Stripe actually
      // created the subscription on the account (stripeSubscriptionId) —
      // the bare client flag alone never grants the discount.
      const isMem = hcActive || (!!mo.joinedMembership && !!user && !!user.stripeSubscriptionId);
      const t = serverMenuTotals(serviceId, addonEntries, isMem, !!mo.asap);
      if (!t) return send(res, 400, { error: 'could not price this order' });
      const clientDue = mo.totals && Number(mo.totals.due);
      menuOrder = {
        serviceId,
        extras: t.extras.map(a => ({ id: a.id, name: a.name, price: a.price, qty: a.qty })),
        asap: !!mo.asap,
        joinedMembership: !!mo.joinedMembership,
        totals: { list: t.list, member: t.member, due: t.due, asapFee: t.asapFee },
        totalsCorrected: (clientDue != null && isFinite(clientDue) && Math.round(clientDue * 100) !== Math.round(t.due * 100)) ? true : undefined,
        clientDue: (clientDue != null && isFinite(clientDue)) ? Math.round(clientDue * 100) / 100 : undefined
      };
    }
    const reqDesc = cleanText(b.description, 2000); // v101 (M18): free-text fields are capped like everywhere else — they used to be stored raw, bounded only by the 24MB body limit
    const r = { id: linkId('GHS'), customerId, customerName: name, customerEmail: email, customerPhone: user ? (user.phone || formPhone) : formPhone, service: cleanText(b.service, 120), description: reqDesc, city: cleanText(b.city, 80), address: cleanText(b.address, 300), when: cleanText(b.when, 200), estimateType: b.estimateType || 'inperson', membership: memberActive ? 'member' : 'none', estimateDue: b.estimateType === 'photo' ? 0 : (b.estimateType === 'menu' ? 75 : (memberActive ? 50 : 75)), status: 'New', quote: null, quoteNote: '', estimate: null, menuOrder, photos, messages: [{ from: 'customer', name, text: (reqDesc || 'Request sent.') + (photos.length ? ' [' + photos.length + ' photo(s) attached]' : ''), at: new Date().toISOString() }], lang: cleanLang(b.lang), createdAt: new Date().toISOString() };
    // v79 P0-7: the order carries its acquisition source; a first order
    // also promotes the source onto the customer account (first touch).
    r.source = (user && user.source) || acquisitionSource(b) || null;
    if (r.source) { const owner79 = user || (customerId ? db.users.find(x => x.id === customerId) : null); if (owner79) stampUserSource(owner79, r.source); }
    // Member free estimate (ONE per customer account, shared across plans):
    // first in-person request from an active member of any kind with the
    // freebie unused consumes it automatically. Stored exactly like the
    // HomeCare free estimate always was (estimateDue 0 + freeEstimateClaim,
    // no holds array), so no $75 hold is ever created for it and the admin
    // lists and the "Your payment" panel render it the same way.
    if (user && user.role === 'customer' && memberActive && !user.freeEstimateUsed && r.estimateType === 'inperson') {
      user.freeEstimateUsed = true;
      r.membership = 'member';
      r.estimateDue = 0;
      r.freeEstimateClaim = true;
      const yardFree = !hcActive && !!userPlan && userPlan.type === 'yard';
      r.messages.push({ from: 'team', name: 'General Handyman Solutions Team', text: yardFree
        ? 'Your FREE Yard Care member estimate was applied to this request. No estimate charge — just approve the work when the quote arrives.'
        : 'Your FREE HomeCare estimate was applied to this request. No estimate charge — just approve the work when the quote arrives.', at: new Date().toISOString() });
      notify(user.id, 'membership', yardFree
        ? 'Your free Yard Care estimate was applied to request ' + r.id + '.'
        : 'Your free HomeCare estimate was applied to request ' + r.id + '.', '#req=' + r.id);
    }
    if (menuOrder && menuOrder.totalsCorrected) audit(user, 'order.totals_corrected', r.id, 'client due ' + usd(menuOrder.clientDue || 0) + ' -> catalog due ' + usd(menuOrder.totals.due));
    db.requests.push(r); notifyAdmins('request', 'New request ' + r.id + ': ' + (r.service || 'Service') + ' in ' + (r.city || '') + ' from ' + r.customerName + '.'); save(); emitRequestNew(r); fireAutomation('new_request', requestAutomationPayload(r)); return send(res, 201, { request: r });
  }
  if (p === '/api/requests' && req.method === 'GET') {
    if (!requireRole(user, ['customer', 'worker', 'admin'], res)) return;
    if (user.role === 'admin') { sweepEstimateReminders(); sweepFollowups(); }
    let list = user.role === 'admin' ? db.requests : db.requests.filter(r => r.customerId === user.id);
    if (user.role === 'admin') list = list.map(r => { const c = db.users.find(u => u.id === r.customerId); const ei = (db.invoices || []).find(x => x.requestId === r.id); return Object.assign({}, r, { customerPhone: r.customerPhone || (c ? (c.phone || '') : ''), customerEmail: r.customerEmail || (c ? c.email : ''), customerHomeCare: c ? (c.homeCareStatus || 'none') : 'none', estimateInvoice: ei ? { id: ei.id, status: ei.status } : null }); });
    return send(res, 200, { requests: list });
  }
  const reqMatch = p.match(/^\/api\/requests\/([\w-]+)$/);
  if (reqMatch && req.method === 'PATCH') {
    const r = db.requests.find(x => x.id === reqMatch[1]);
    if (!r) return send(res, 404, { error: 'request not found' });
    const b = await readBody(req);
    let automation = { attempted: false, sent: false };
    if (user && user.role === 'admin') {
      if (b.estimate || typeof b.quote === 'number') {
        const est = applyMemberDiscount(normalizeEstimate(b.estimate || { total: b.quote, credit: 0, bookingDue: null }, r), r, db.users.find(u => u.id === r.customerId));
        // v45: saving/sending the estimate (re)arms its validity window and
        // the 48-hour reminder clock — the default validity is 7 days from
        // this send unless Gabriel picked a date in the builder.
        est.sentAt = new Date().toISOString();
        if (!est.validUntil) est.validUntil = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
        est.remindedAt = null;
        r.estimate = est; r.quote = est.total; r.status = 'Quoted'; r.quoteNote = b.note || '';
        r.messages = r.messages || [];
        const totalText = '$' + est.total.toFixed(2);
        let quoteText = 'Professional estimate sent: ' + totalText + ' total after the adjustments shown in your estimate (' + (estimateHasMaterials(est) ? 'materials included in this estimate' : 'labor only — you buy materials/parts') + ').';
        if (est.credit > 0) quoteText += ' Appointment credit applied: -$' + est.credit.toFixed(2) + '.';
        if (est.bookingDue > 0) quoteText += ' Due to book: $' + est.bookingDue.toFixed(2) + '; balance at completion: $' + est.balanceDue.toFixed(2) + '.';
        r.messages.push({ from: 'team', name: 'General Handyman Solutions Team', text: quoteText + (b.note ? ' ' + b.note : ''), at: new Date().toISOString() });
        notify(r.customerId, 'quote', 'You received a professional estimate for request ' + r.id + ': ' + totalText + '. Open your request to review it and approve.', '/estimate/' + r.id);
        if (b.sendEmail) {
          save();
          automation = await sendAutomation('estimate_sent', requestAutomationPayload(r));
          if (automation.sent) {
            r.estimateEmailSentAt = new Date().toISOString();
            r.messages.push({ from: 'team', name: 'General Handyman Solutions Team', text: 'We also emailed this estimate to you from ' + (automation.via === 'resend' ? senderEmail() : BUSINESS_EMAIL) + '.', at: new Date().toISOString() });
          }
        }
      }
      if (b.status) r.status = b.status;
    } else if (user && user.role === 'customer' && r.customerId === user.id) {
      r.messages = r.messages || [];
      if (b.action === 'approve' && estimateIsExpired(r.estimate)) return send(res, 400, { error: 'this estimate has expired — ask the Team for a fresh one' });
      if (b.action === 'approve') { r.status = 'Approved'; r.messages.push({ from: 'customer', name: user.name, text: 'Approved the quote. Ready to schedule.', at: new Date().toISOString() }); notifyAdmins('quote', user.name + ' APPROVED the quote on ' + r.id + ' ($' + (r.quote || 0) + ').'); fireAutomation('quote_decision', Object.assign(requestAutomationPayload(r), { decision: 'approved' })); }
      if (b.action === 'approve') await tryHoldIncrementAfterApproval(r); // increment only — never a capture; failures land on r.holdSync
      if (b.action === 'decline') { r.status = 'Declined'; r.messages.push({ from: 'customer', name: user.name, text: 'Declined the quote for now.', at: new Date().toISOString() }); notifyAdmins('quote', user.name + ' declined the quote on ' + r.id + '.'); fireAutomation('quote_decision', Object.assign(requestAutomationPayload(r), { decision: 'declined' })); }
    } else return send(res, 404, { error: 'request not found' }); // v101 (BAJA-2): unified with the missing-request answer — no existence oracle
    if (user && user.role === 'admin') { const parts = []; if (b.estimate || typeof b.quote === 'number') parts.push('quote $' + (r.quote || 0)); if (b.status) parts.push('status ' + b.status); audit(user, 'request.update', r.id, parts.join(' · ')); }
    save(); return send(res, 200, { request: r, automation });
  }
  if (reqMatch && req.method === 'DELETE') {
    if (!requireRole(user, ['admin'], res)) return;
    const idx = db.requests.findIndex(x => x.id === reqMatch[1]);
    if (idx === -1) return send(res, 404, { error: 'request not found' });
    const removed = db.requests.splice(idx, 1)[0];
    audit(user, 'request.delete', removed.id, removed.service || '');
    save(); return send(res, 200, { ok: true, deleted: removed.id });
  }

  // ---------- Estimate holds (admin) — Gabriel controls the money BY HAND ----------
  // Every money movement here is an explicit admin action. Nothing in this
  // block (or anywhere) captures automatically: not on approval, not on
  // job completion, not on a date.
  const holdMatch = p.match(/^\/api\/requests\/([\w-]+)\/hold\/(increment|authorize-balance|capture|release|close)$/);
  if (holdMatch && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const r = db.requests.find(x => x.id === holdMatch[1]);
    if (!r) return send(res, 404, { error: 'request not found' });
    const action = holdMatch[2];
    const b = await readBody(req);
    const holds = requestHolds(r);
    if (action === 'close') {
      // Manual billing close: a STATUS change only. Never captures, never
      // releases. Warns when money is still authorized and uncharged so
      // Gabriel closes with his eyes open.
      const pool = holdsPool(r);
      r.status = 'Closed';
      audit(user, 'hold.close', r.id, pool > 0 ? 'closed with ' + usd(pool / 100) + ' still authorized' : 'closed');
      save();
      return send(res, 200, { ok: true, status: r.status, warning: pool > 0 ? 'authorized_uncaptured' : null, poolCents: pool });
    }
    if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet' });
    if (action === 'release') {
      const active = holds.filter(h => h.status === 'authorized');
      if (!active.length) return send(res, 400, { error: 'no active authorization holds on this request' });
      const released = [];
      for (const h of active) {
        try { await stripeApi('/payment_intents/' + h.pi + '/cancel', {}); released.push(h.pi); }
        catch (e) { return send(res, 502, { error: 'Stripe release failed on ' + h.pi + ': ' + e.message, released }); }
      }
      audit(user, 'hold.release', r.id, released.length + ' hold(s) released');
      // The payment_intent.canceled webhook flips each hold to 'released'.
      return send(res, 200, { ok: true, released });
    }
    if (action === 'increment') {
      const visit = holds.find(h => h.key === 'visit' && h.status === 'authorized');
      if (!visit) return send(res, 400, { error: 'no active visit hold to increment on this request' });
      if (visit.incremental === 'unavailable') return send(res, 400, { error: 'this card does not support incremental authorizations — authorize the balance instead' });
      const totalCents = Math.round(Number(b.totalCents) || 0);
      if (!(totalCents > visit.authorizedCents)) return send(res, 400, { error: 'new total must be more than the current authorization (' + usd(visit.authorizedCents / 100) + ')' });
      try {
        const out = await stripeApi('/payment_intents/' + visit.pi + '/increment_authorization', { amount: totalCents });
        visit.authorizedCents = Math.round(Number(out.amount) || totalCents);
        visit.updatedAt = new Date().toISOString();
        r.holdSync = { targetCents: totalCents, state: 'incremented', at: new Date().toISOString() };
        audit(user, 'hold.increment', r.id, 'authorized ' + usd(visit.authorizedCents / 100));
        save();
        return send(res, 200, { ok: true, hold: visit, poolCents: holdsPool(r) });
      } catch (e) { return send(res, 502, { error: 'Stripe increment failed: ' + e.message }); }
    }
    if (action === 'authorize-balance') {
      try {
        const out = await startBalanceAuthorization(r);
        audit(user, 'hold.authorize_balance', r.id, '');
        return send(res, 200, out);
      } catch (e) {
        if (String(e.message).indexOf('stripe:') === 0) return send(res, 502, { error: 'payment service error — try again in a minute' });
        return send(res, 400, { error: e.message });
      }
    }
    if (action === 'capture') {
      const active = holds.filter(h => h.status === 'authorized')
        .sort((x, y) => (x.key === 'visit' ? 0 : 1) - (y.key === 'visit' ? 0 : 1));
      if (!active.length) return send(res, 400, { error: 'no active authorization holds to capture on this request' });
      const pool = holdsPool(r);
      const target = holdTargetCents(r);
      // Editable final amount, Gabriel's call. Default: the approved
      // target, capped at what is actually authorized.
      let finalCents = Math.round(Number(b.finalCents) || 0);
      if (!(finalCents > 0)) finalCents = target > 0 ? Math.min(pool, target) : pool;
      // NEVER charge more than the customer authorized. More money needs
      // an increment or a balance authorization first — said out loud.
      if (finalCents > pool) return send(res, 400, { error: 'final amount ' + usd(finalCents / 100) + ' is more than the authorized pool ' + usd(pool / 100) + ' — increment the authorization or send a balance authorization first' });
      const results = [];
      let remaining = finalCents;
      for (const h of active) {
        if (remaining <= 0) break;
        const take = Math.min(remaining, h.authorizedCents);
        try {
          const out = await stripeApi('/payment_intents/' + h.pi + '/capture', { amount_to_capture: take });
          results.push({ pi: h.pi, key: h.key, capturedCents: Math.round(Number(out.amount_received) || take) });
          remaining -= take;
        } catch (e) { return send(res, 502, { error: 'capture failed on ' + h.pi + ' (' + h.key + ' hold): ' + e.message, captured: results }); }
      }
      // Holds stay 'authorized' locally until the payment_intent.succeeded
      // webhook confirms each capture — the webhook is the source of truth.
      // v24 (A3): exactly one receipt email per capture. The claim flag is
      // set BEFORE sending, so a retried capture can never double-send; the
      // send itself is fire-and-forget — sendMail logs its own failures and
      // a mail problem can never fail or delay this capture response.
      const capturedTotalCents = results.reduce((s, x) => s + (Number(x.capturedCents) || 0), 0);
      if (capturedTotalCents > 0 && r.customerEmail && !r.captureReceiptSentAt) {
        r.captureReceiptSentAt = new Date().toISOString();
        const receiptEs = cleanLang(r.lang) === 'es';
        const receiptLines = receiptEs ? [
          'Gracias — tu pago por la solicitud ' + r.id + ' está completo.',
          'Servicio: ' + (r.service || 'Servicio de handyman'),
          'Monto cobrado: ' + usd(capturedTotalCents / 100),
          'Fecha: ' + new Date().toLocaleDateString('es-US', { year: 'numeric', month: 'long', day: 'numeric' })
        ] : [
          'Thank you — your payment for request ' + r.id + ' is complete.',
          'Service: ' + (r.service || 'Handyman service'),
          'Amount charged: ' + usd(capturedTotalCents / 100),
          'Date: ' + new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
        ];
        sendMail({ to: [r.customerEmail], replyTo: OWNER_EMAIL, subject: receiptEs ? 'Tu recibo — General Handyman Solutions' : 'Your receipt — General Handyman Solutions', html: eventEmail(receiptEs ? 'Tu recibo' : 'Your receipt', receiptLines, undefined, receiptEs ? 'es' : undefined), text: receiptLines.join('\n') })
          .then(m => { if (!m.sent) console.error('receipt email not sent for request ' + r.id + ': ' + (m.reason || 'unknown')); })
          .catch(e => console.error('receipt email failed for request ' + r.id + ':', e.message));
      }
      notifyAdmins('payment', 'Manual capture started on request ' + r.id + ': ' + usd(finalCents / 100) + ' across ' + results.length + ' hold(s). The webhook confirms the final amounts.');
      audit(user, 'hold.capture', r.id, 'captured ' + usd(finalCents / 100) + ' across ' + results.length + ' hold(s)');
      save();
      return send(res, 200, { ok: true, captured: results, finalCents });
    }
  }
  const custBalMatch = p.match(/^\/api\/requests\/([\w-]+)\/hold\/customer-balance$/);
  if (custBalMatch && req.method === 'POST') {
    // Public (the estimate link is the credential, same trust model as the
    // invoice pay links): after approving their estimate, the customer
    // authorizes whatever balance the first hold could not be raised to.
    const r = db.requests.find(x => x.id === custBalMatch[1]);
    if (!r) return send(res, 404, { error: 'request not found' });
    if (r.status !== 'Approved') return send(res, 400, { error: 'approve the estimate first' });
    if (!stripeReady()) return send(res, 400, { error: 'online payments are not connected yet — text/call (707) 862-3773' });
    const bb = await readBody(req).catch(() => ({}));
    try {
      const out = await startBalanceAuthorization(r, bb && bb.lang);
      return send(res, 200, out);
    } catch (e) {
      if (String(e.message).indexOf('stripe:') === 0) return send(res, 502, { error: 'payment service error — try again in a minute' });
      return send(res, 400, { error: e.message });
    }
  }

  const createJobMatch = p.match(/^\/api\/requests\/([\w-]+)\/create-job$/);
  if (createJobMatch && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const r = db.requests.find(x => x.id === createJobMatch[1]);
    if (!r) return send(res, 404, { error: 'request not found' });
    const b = await readBody(req);
    const cust = db.users.find(u => u.id === r.customerId);
    // v80.11: a job SOLD by a tech (his stamped cart / his estimate /
    // his referral source on the order) lands ON THE SELLER — assigned
    // at creation, never on the open board.
    const seller811 = sellerWorkerForRequest(r);
    const soldHere = !!(seller811 && seller811.status === 'active');
    // v80.13 (Gabriel's 68% law): a SOLD job's pay is NOT the admin's
    // input — the seller's guaranteed take is 68% of the job's FINAL
    // customer total, stamped here as payOffer + the $10 commission
    // line inside it (TV Mounting: customer $175 -> pay $109 + $10 =
    // $119). Only when no final total can be read off the request does
    // a sold job fall back to the admin's payOffer + the flat $10
    // commission stamp, and only a non-sold job requires the admin's
    // payOffer as before.
    const soldFinalTotal = soldHere ? (requestFinalTotal(r) || Number(b.customerPrice) || 0) : 0;
    const soldTake = soldFinalTotal > 0 ? soldTakeForTotal(soldFinalTotal) : null;
    let payOffer = Number(b.payOffer);
    if (soldTake) payOffer = soldTake.pay;
    if (!soldTake && (!payOffer || payOffer <= 0)) return send(res, 400, { error: 'worker pay (payOffer) is required' });
    const j = { id: id('JOB'), status: soldHere ? 'Claimed' : 'Open', requestId: r.id, customerId: r.customerId || null, service: b.service || r.service || '', city: b.city || r.city || '', description: b.description || r.description || '', when: b.when || r.when || '', payOffer, customerPrice: Number(b.customerPrice) || r.quote || (soldTake ? soldFinalTotal : null), customerName: r.customerName || (cust ? cust.name : ''), customerPhone: cust ? (cust.phone || '') : '', address: r.address || '', notes: b.notes || '', assignedWorkerId: soldHere ? seller811.id : null, infoReleased: false, messages: [], createdAt: new Date().toISOString() };
    if (soldHere) { j.soldByWorkerId = seller811.id; j.salesCommission = soldTake ? soldTake.commission : SALES_COMMISSION; j.claimedAt = new Date().toISOString(); }
    jobEvent(j, 'created'); if (soldHere) jobEvent(j, 'assigned'); if (jobPaidForReview(j)) jobTimelineMarkPaid(j); // v81: the permanent timeline starts at birth
    db.jobs.push(j);
    r.status = 'Job posted'; r.jobId = j.id;
    r.messages = r.messages || [];
    if (soldHere) {
      emitJobNew(j, seller811.id);
      r.messages.push({ from: 'team', name: 'General Handyman Solutions Team', text: 'Your job (job ' + j.id + ') is assigned to the technician who helped you book it. We will coordinate the details with you here.', at: new Date().toISOString() });
      notify(r.customerId, 'job', 'Your job was assigned to your technician (job ' + j.id + '). We\'ll update you here.', '#job=' + j.id);
      notify(seller811.id, 'job', 'A job you sold is yours: ' + (j.service || 'Job') + (j.city ? ' in ' + j.city : '') + ' — pay $' + (j.payOffer || 0) + ' + $' + (j.salesCommission || 0) + ' sales commission when you complete it.', '#wjob=' + j.id);
      audit(user, 'job.create_from_request', j.id, 'from ' + r.id + ' · pay $' + j.payOffer + ' · SOLD by ' + seller811.name + ' — assigned to seller');
    } else {
      emitJobNew(j);
      r.messages.push({ from: 'team', name: 'General Handyman Solutions Team', text: 'We posted your job to our team (job ' + j.id + '). A worker can now claim it — we will coordinate the details with you here.', at: new Date().toISOString() });
      notify(r.customerId, 'job', 'Your job was posted to our team (job ' + j.id + '). We\'ll update you here when a worker claims it.', '#job=' + j.id);
      const inRange = await alertableWorkersForJob(j);
      notifyWorkersForJob(j, inRange);
      fireAutomation('job_posted', jobWorkerAutomationPayload(j, inRange));
      audit(user, 'job.create_from_request', j.id, 'from ' + r.id + ' · pay $' + j.payOffer);
    }
    save(); return send(res, 201, { job: publicJob(j, user), request: r });
  }

  const msgMatch = p.match(/^\/api\/requests\/([\w-]+)\/messages$/);
  if (msgMatch && req.method === 'POST') {
    const r = db.requests.find(x => x.id === msgMatch[1]);
    if (!r) return send(res, 404, { error: 'request not found' });
    const isOwner = user && user.role === 'customer' && r.customerId === user.id;
    const isTeam = user && user.role === 'admin';
    if (!isOwner && !isTeam) return send(res, 403, { error: 'not allowed' });
    if (rateLimitHit('msg:' + user.id, 120, 600000)) return send(res, 429, { error: 'too many messages — give it a minute' }); // v101 (BAJA-21)
    const b = await readBody(req);
    const text = (b.text || '').toString().slice(0, 2000).trim();
    if (!text) return send(res, 400, { error: 'message required' });
    r.messages = r.messages || [];
    if (r.messages.length >= 500) return send(res, 400, { error: 'this thread is full — text or call the Team at (707) 862-3773' }); // v101 (BAJA-21): thread cap
    r.messages.push({ from: isTeam ? 'team' : 'customer', name: isTeam ? 'General Handyman Solutions Team' : user.name, text, at: new Date().toISOString() });
    if (isTeam) notify(r.customerId, 'message', 'New message from the General Handyman Solutions Team on request ' + r.id + '.', '#req=' + r.id);
    else notifyAdmins('message', 'New message from ' + user.name + ' on request ' + r.id + '.');
    save(); return send(res, 201, { request: r });
  }

  // ---------- workers (admin) ----------
  if (p === '/api/workers' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    // teamRanks is Team-private: attached here on the admin-only endpoint, never in pubUser.
    return send(res, 200, { workers: db.users.filter(u => u.role === 'worker').map(u => Object.assign(pubUser(u), { teamRanks: (u.internal && u.internal.skillRanks) || {} })) });
  }
  // v41 dispatch picker data: for a job's trade, every ACTIVE worker with
  // his effective level + tools for that trade, best matches first
  // (effective level desc, tools first, then name). Display + sort ONLY —
  // Gabriel still chooses; nothing auto-dispatches. Paused workers are
  // listed with their flag (the UI warns; the Team may still override).
  if (p === '/api/admin/worker-candidates' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    const trade = tradeForService(url.searchParams.get('service') || '', url.searchParams.get('serviceId') || '');
    const candidates = db.users.filter(u => u.role === 'worker' && u.status === 'active').map(w => {
      const view = tradeSkillsOf(w);
      const e = view[trade];
      const g = view.handyman;
      return { id: w.id, name: w.name, city: (w.profile || {}).city || '', areas: workerAreas(w), paused: workerPaused(w), availability: publicAvailability(w), trade, level: e ? e.effective : null, selfLevel: e ? e.level : null, verified: e ? e.verified : null, tools: e ? !!e.tools : false, handymanLevel: g ? g.effective : null };
    });
    candidates.sort((a, b) => ((b.level || 0) - (a.level || 0)) || ((b.tools ? 1 : 0) - (a.tools ? 1 : 0)) || String(a.name).localeCompare(String(b.name)));
    return send(res, 200, { trade, candidates });
  }
  // v41: the admin MASTER MAP feed — every ACTIVE, not-paused worker who
  // is currently sharing his logged-in location (fresh = <= ~10 min).
  // Photo rides along for the avatar pin. Admin-only: no customer ever
  // sees another worker's position.
  if (p === '/api/admin/worker-locations' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    const nowMs = Date.now();
    const workers = db.users.filter(u => u.role === 'worker' && u.status === 'active' && u.liveLoc && (nowMs - new Date(u.liveLoc.updatedAt).getTime()) <= WORKER_LOC_FRESH_MS && !workerPaused(u))
      .map(u => ({ id: u.id, name: u.name, photo: workerPhotoOf(u), lat: u.liveLoc.lat, lng: u.liveLoc.lng, updatedAt: u.liveLoc.updatedAt }));
    return send(res, 200, { ok: true, workers });
  }
  const workerMatch = p.match(/^\/api\/workers\/([\w-]+)$/);
  if (workerMatch && req.method === 'PATCH') {
    if (!requireRole(user, ['admin'], res)) return;
    const w = db.users.find(u => u.id === workerMatch[1] && u.role === 'worker');
    if (!w) return send(res, 404, { error: 'worker not found' });
    const b = await readBody(req);
    if (['active', 'review', 'notfit'].includes(b.status)) {
      // v75 (Gabriel, 2026-10-25): nobody goes ACTIVE without a phone
      // number on file — a technician the Team cannot call does not
      // exist when a job lands (the Jesús López scare: his number lived
      // only in one record). The phone may ride THIS same PATCH (the
      // profile edit below), so the check reads the effective number.
      // Existing ACTIVE workers are never retroactively deactivated:
      // the guard fires only on a transition INTO active, and the admin
      // cards flag phoneless records as "incomplete — no phone".
      const effectivePhone = (typeof b.phone === 'string' ? cleanText(b.phone, 40) : '') || w.phone || '';
      if (b.status === 'active' && w.status !== 'active' && !effectivePhone) return send(res, 400, { error: 'worker has no phone on file — add a phone number before activating (incomplete record)', code: 'PHONE_REQUIRED' });
      const was = w.status; w.status = b.status;
      // v101 (M14): leaving 'active' (to review or notfit) KILLS the
      // worker's live sessions, mirroring DELETE — a deactivated tech must
      // not keep driving an already-claimed job (and its payout path)
      // through a stale session.
      if (w.status !== 'active' && was !== w.status) invalidateSessionsFor(w.id);
      if (w.status === 'active' && was !== 'active') { notify(w.id, 'account', 'Your worker account is now ACTIVE. You can see and claim open jobs in the app. Welcome to the team!', '#worker'); fireAutomation('worker_activated', { appUrl: APP_URL, businessEmail: BUSINESS_EMAIL, adminEmails: adminEmails(), worker: { name: w.name, email: w.email, phone: w.phone || '', status: w.status, lang: userLangOf(w) } }); }
    }
    // v84: the worker's CLASS (tecnico / ayudante) — Gabriel can
    // reclassify a worker at any time (a helper who proves himself moves
    // up to technician). Only the two class values are accepted.
    if (b.workerClass !== undefined) {
      if (b.workerClass !== 'tecnico' && b.workerClass !== 'ayudante') return send(res, 400, { error: 'workerClass must be tecnico or ayudante' });
      w.workerClass = b.workerClass;
    }
    // Private Team-only skill ranks (1-5 per skill). Stored outside profile so workers never see them.
    if (b.skillRanks && typeof b.skillRanks === 'object' && !Array.isArray(b.skillRanks)) {
      w.internal = w.internal || {};
      const clean = {};
      for (const k of Object.keys(b.skillRanks).slice(0, 40)) {
        const n = Math.max(0, Math.min(5, parseInt(b.skillRanks[k], 10) || 0));
        if (n > 0 && String(k).length <= 60) clean[String(k).slice(0, 60)] = n;
      }
      w.internal.skillRanks = clean;
    }
    // v41: Team-VERIFIED trade levels (admin only). Body tradeVerified:
    // { plumbing: 3 } stamps it, { plumbing: 0 } or null clears it. The
    // worker's self rating is preserved; effective = verified ?? self.
    if (b.tradeVerified && typeof b.tradeVerified === 'object' && !Array.isArray(b.tradeVerified)) {
      w.tradeSkills = (w.tradeSkills && typeof w.tradeSkills === 'object') ? w.tradeSkills : {};
      for (const k of TRADE_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(b.tradeVerified, k)) continue;
        const v = b.tradeVerified[k];
        const cur = w.tradeSkills[k] || null;
        if (v === null || v === 0) {
          if (cur) { cur.verified = null; if (cleanLevel(cur.level) === null) delete w.tradeSkills[k]; }
        } else {
          const lv = cleanLevel(v);
          if (lv !== null) w.tradeSkills[k] = { level: cur ? cleanLevel(cur.level) : null, tools: cur ? !!cur.tools : false, verified: lv };
        }
      }
    }
    // Admin editing of worker profile data (name, phone, email, profile fields).
    if (typeof b.name === 'string' && cleanText(b.name, 80)) w.name = cleanText(b.name, 80);
    if (typeof b.phone === 'string') w.phone = cleanText(b.phone, 40);
    if (typeof b.email === 'string' && /.+@.+\..+/.test(b.email.trim())) {
      const em = b.email.trim().toLowerCase();
      if (!db.users.some(u => u.id !== w.id && (u.email || '').toLowerCase() === em)) w.email = em;
    }
    if (b.profile && typeof b.profile === 'object' && !Array.isArray(b.profile)) {
      w.profile = w.profile || {};
      const pf = b.profile;
      if (typeof pf.city === 'string') w.profile.city = cleanText(pf.city, 80);
      if (typeof pf.experience === 'string') w.profile.experience = cleanText(pf.experience, 200);
      if (typeof pf.vehicleStyle === 'string') w.profile.vehicleStyle = cleanText(pf.vehicleStyle, 120);
      if (typeof pf.notes === 'string') w.profile.notes = cleanText(pf.notes, 500);
      if (Array.isArray(pf.skills)) w.profile.skills = pf.skills.map(s => cleanText(String(s), 60)).filter(Boolean).slice(0, 30);
    }
    // v41: the Team can REMOVE a worker's profile photo (e.g. an
    // unprofessional one) — body photo: null clears it. Setting a photo
    // is the worker's own action in his profile editor, never the admin's.
    if (b.photo === null) { w.profile = w.profile || {}; delete w.profile.photo; }
    { const parts = []; if (b.status) parts.push('status ' + b.status); if (b.workerClass) parts.push('class ' + b.workerClass); if (b.skillRanks) parts.push('skill ranks'); if (b.tradeVerified) parts.push('verified skills'); if (b.photo === null) parts.push('photo removed'); if (b.email || b.name || b.profile) parts.push('profile edit'); audit(user, 'worker.update', w.id, parts.join(' · ') || 'update'); }
    save(); return send(res, 200, { worker: pubUser(w) });
  }
  if (workerMatch && req.method === 'DELETE') {
    if (!requireRole(user, ['admin'], res)) return;
    const idx = db.users.findIndex(u => u.id === workerMatch[1] && u.role === 'worker');
    if (idx === -1) return send(res, 404, { error: 'worker not found' });
    const removed = db.users.splice(idx, 1)[0];
    // Free any jobs this worker had claimed so they go back to the open board.
    db.jobs.forEach(j => { if (j.assignedWorkerId === removed.id) { const prev = j.status; j.assignedWorkerId = null; j.status = 'Open'; delete j.claimedAt; delete j.liveLoc; noteJobStatusChange(j, prev); if (prev !== 'Open') emitJobStatus(j, prev); } });
    // A deleted worker cannot remain a captain — free his area.
    ensureCaptainState();
    db.areas.forEach(a => { if (a.captainId === removed.id) a.captainId = null; });
    // v36: ONE bilingual removal notice to the worker (name + email captured
    // above, before the record went away). A send failure NEVER blocks or
    // fails the deletion — the outcome is recorded in the audit entry.
    let emailed = false;
    if (removed.email) {
      try { const r = await sendAutomation('worker_removed', { appUrl: APP_URL, businessEmail: BUSINESS_EMAIL, adminEmails: adminEmails(), worker: { name: removed.name, email: removed.email, lang: userLangOf(removed) } }); emailed = !!(r && r.sent); } catch (e) { emailed = false; }
    }
    audit(user, 'worker.delete', removed.id, (removed.email || 'no email on file') + ' · emailed: ' + emailed);
    invalidateSessionsFor(removed.id);
    save(); return send(res, 200, { ok: true, deleted: removed.id });
  }

  // ---------- invoices (admin) ----------
  if (p === '/api/admin/invoices' && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const b = await readBody(req);
    const norm = normalizeInvoice(b);
    if (!cleanText(b.customerName, 120)) return send(res, 400, { error: 'customer name required' });
    if (!norm.items.length) return send(res, 400, { error: 'add at least one priced line item' });
    if (!(norm.total > 0)) return send(res, 400, { error: 'invoice total must be more than $0' });
    const email = cleanText(b.customerEmail, 160).toLowerCase();
    const inv = {
      id: linkId('INV'), customerName: cleanText(b.customerName, 120), customerEmail: email,
      customerPhone: cleanText(b.customerPhone, 40), customerId: cleanText(b.customerId, 40),
      jobId: cleanText(b.jobId, 40), requestId: cleanText(b.requestId, 40), items: norm.items, subtotal: norm.subtotal,
      discount: norm.discount, total: norm.total, status: 'draft',
      notes: cleanText(b.notes, 1000), dueDate: cleanText(b.dueDate, 20),
      createdAt: new Date().toISOString(), sentAt: null, paidAt: null, paidMethod: '', paidAmount: 0, stripeSessionId: ''
    };
    // Link to an app customer account by email when one exists, so the invoice
    // also shows up in their dashboard.
    if (!inv.customerId && email) { const c = db.users.find(u => u.role === 'customer' && u.email === email); if (c) inv.customerId = c.id; }
    if (!Array.isArray(db.invoices)) db.invoices = [];
    db.invoices.push(inv);
    notifyAdmins('invoice', 'Draft invoice ' + inv.id + ' created for ' + inv.customerName + ' (' + usd(inv.total) + ').');
    audit(user, 'invoice.create', inv.id, usd(inv.total) + ' · ' + inv.customerName);
    save(); return send(res, 201, { invoice: publicInvoice(inv) });
  }
  if (p === '/api/admin/invoices' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    return send(res, 200, { invoices: (db.invoices || []).slice().reverse().map(publicInvoice) });
  }
  const invAdminMatch = p.match(/^\/api\/admin\/invoices\/([\w-]+)\/(send|cancel|mark-paid|remind)$/);
  if (invAdminMatch && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const inv = (db.invoices || []).find(x => x.id === invAdminMatch[1]);
    if (!inv) return send(res, 404, { error: 'invoice not found' });
    const action = invAdminMatch[2];
    const b = await readBody(req);
    if (action === 'send') {
      if (inv.status !== 'draft') return send(res, 400, { error: 'only draft invoices can be sent' });
      if (!inv.customerEmail) return send(res, 400, { error: 'invoice has no customer email — add one first' });
      inv.status = 'sent'; inv.sentAt = new Date().toISOString();
      audit(user, 'invoice.send', inv.id, usd(inv.total) + ' → ' + inv.customerEmail);
      notifyAdmins('invoice', 'Invoice ' + inv.id + ' sent to ' + inv.customerEmail + ' (' + usd(inv.total) + ').');
      save();
      const automation = await sendAutomation('invoice_sent', { invoice: publicInvoice(inv) });
      return send(res, 200, { invoice: publicInvoice(inv), automation });
    }
    if (action === 'cancel') {
      if (!['draft', 'sent'].includes(inv.status)) return send(res, 400, { error: 'only draft or sent invoices can be cancelled' });
      inv.status = 'cancelled';
      notifyAdmins('invoice', 'Invoice ' + inv.id + ' cancelled.');
      audit(user, 'invoice.cancel', inv.id, '');
      save(); return send(res, 200, { invoice: publicInvoice(inv) });
    }
    if (action === 'mark-paid') {
      if (!['draft', 'sent'].includes(inv.status)) return send(res, 400, { error: 'only draft or sent invoices can be marked paid' });
      inv.status = 'paid'; inv.paidAt = new Date().toISOString();
      inv.paidMethod = cleanText(b.method, 20) || 'manual';
      inv.paidAmount = inv.total;
      notifyAdmins('payment', 'Invoice ' + inv.id + ' marked PAID (' + usd(inv.total) + ', ' + inv.paidMethod + ').');
      const cust = inv.customerId && db.users.find(x => x.id === inv.customerId);
      if (cust) notify(cust.id, 'payment', 'Your invoice ' + inv.id + ' ($' + inv.total.toFixed(2) + ') was marked paid. Thank you!', '/invoice/' + inv.id);
      audit(user, 'invoice.mark_paid', inv.id, usd(inv.total) + ' · ' + inv.paidMethod);
      // A hand-marked paid invoice is captured money for captain-override
      // purposes — accrue now if its job is already Done (the sweep covers
      // every other ordering).
      const paidJob = (inv.jobId && db.jobs.find(x => x.id === inv.jobId)) || (inv.requestId && db.jobs.find(x => x.requestId === inv.requestId));
      if (paidJob) { accrueCaptainOverride(paidJob); jobTimelineMarkPaid(paidJob); } // v81: the cash/Zelle trail stamps the timeline too
      save();
      fireAutomation('invoice_paid', { invoice: publicInvoice(inv) });
      return send(res, 200, { invoice: publicInvoice(inv) });
    }
    if (action === 'remind') {
      // Manual payment reminder (admin-triggered only — no automatic schedule).
      // Fires an in-app notification for the customer and a reminder email with
      // the payment link, then stamps remindedAt and bumps reminderCount.
      if (!['sent', 'overdue'].includes(inv.status)) return send(res, 400, { error: 'only sent or overdue invoices can be reminded' });
      const cust = (inv.customerId && db.users.find(u => u.id === inv.customerId)) || (inv.customerEmail && db.users.find(u => u.role === 'customer' && u.email === inv.customerEmail));
      inv.reminderCount = (inv.reminderCount || 0) + 1;
      inv.remindedAt = new Date().toISOString();
      if (cust) notify(cust.id, 'invoice_reminder', userLangOf(cust) === 'es' ? ('Recordatorio: la factura ' + inv.id + ' (' + usd(inv.total) + ') sigue sin pagar — paga aquí: ' + invoicePayLink(inv)) : ('Reminder: invoice ' + inv.id + ' (' + usd(inv.total) + ') is still unpaid — pay here: ' + invoicePayLink(inv)), '/invoice/' + inv.id);
      notifyAdmins('invoice', 'Payment reminder #' + inv.reminderCount + ' sent for invoice ' + inv.id + ' (' + inv.customerName + ', ' + usd(inv.total) + ').');
      audit(user, 'invoice.remind', inv.id, 'reminder #' + inv.reminderCount);
      save();
      const automation = await sendAutomation('invoice_reminder', { invoice: publicInvoice(inv) });
      return send(res, 200, { invoice: publicInvoice(inv), automation });
    }
    return send(res, 400, { error: 'unknown action' });
  }
  const invPutMatch = p.match(/^\/api\/admin\/invoices\/([\w-]+)$/);
  if (invPutMatch && req.method === 'PUT') {
    // Edit an invoice while it is still draft or sent (e.g. price negotiation
    // before payment). Totals are recalculated from the new line items. The
    // payment page always charges the current total, so a sent invoice keeps
    // working after an edit — no re-send is required for the link to charge
    // the new amount.
    // Scheduling confirmation (confirmedDate/confirmedTime, added 2026-10-12)
    // is allowed on any non-cancelled invoice — Gabriel confirms the final
    // schedule himself after the customer requests a time.
    if (!requireRole(user, ['admin'], res)) return;
    const inv = (db.invoices || []).find(x => x.id === invPutMatch[1]);
    if (!inv) return send(res, 404, { error: 'invoice not found' });
    const b = await readBody(req);
    const onlyConfirm = b && Object.keys(b).length > 0 && Object.keys(b).every(k => k === 'confirmedDate' || k === 'confirmedTime');
    if (!onlyConfirm && !['draft', 'sent'].includes(inv.status)) return send(res, 400, { error: 'only draft or sent invoices can be edited' });
    if (inv.status === 'cancelled') return send(res, 400, { error: 'invoice is cancelled' });
    if (!onlyConfirm) {
      const norm = normalizeInvoice(b);
      if (!norm.items.length) return send(res, 400, { error: 'add at least one priced line item' });
      if (!(norm.total > 0)) return send(res, 400, { error: 'invoice total must be more than $0' });
      const prevTotalC = Math.round(Number(inv.total) * 100);
      inv.items = norm.items; inv.subtotal = norm.subtotal; inv.discount = norm.discount; inv.total = norm.total;
      // v101 (M2): a total change retires the stamped pay session — it
      // still charges the OLD amount. Best-effort expire at Stripe; the
      // settle gate refuses any session that is not the stamped one
      // regardless.
      if (inv.paySessionId && Math.round(Number(inv.total) * 100) !== prevTotalC) {
        const staleSid = inv.paySessionId; inv.paySessionId = '';
        if (stripeReady()) { try { await stripeApi('/checkout/sessions/' + staleSid + '/expire', {}); } catch (e) {} }
      }
      if (b.customerName !== undefined) { const n = cleanText(b.customerName, 120); if (n) inv.customerName = n; }
      if (b.customerEmail !== undefined) {
        inv.customerEmail = cleanText(b.customerEmail, 160).toLowerCase();
        // Re-link to an app customer account when the email changed.
        inv.customerId = '';
        if (inv.customerEmail) { const c = db.users.find(u => u.role === 'customer' && u.email === inv.customerEmail); if (c) inv.customerId = c.id; }
      }
      if (b.customerPhone !== undefined) inv.customerPhone = cleanText(b.customerPhone, 40);
      if (b.jobId !== undefined) inv.jobId = cleanText(b.jobId, 40);
      if (b.requestId !== undefined) inv.requestId = cleanText(b.requestId, 40);
      if (b.notes !== undefined) inv.notes = cleanText(b.notes, 1000);
      if (b.dueDate !== undefined) inv.dueDate = cleanText(b.dueDate, 20);
    }
    audit(user, 'invoice.update', inv.id, onlyConfirm ? 'schedule confirmed' : 'total ' + usd(inv.total));
    if (b.confirmedDate !== undefined) inv.confirmedDate = cleanText(b.confirmedDate, 40);
    if (b.confirmedTime !== undefined) inv.confirmedTime = cleanText(b.confirmedTime, 40);
    inv.updatedAt = new Date().toISOString();
    notifyAdmins('invoice', onlyConfirm ? ('Schedule confirmed on invoice ' + inv.id + ': ' + (inv.confirmedDate || '') + (inv.confirmedTime ? ' • ' + inv.confirmedTime : '') + '.') : ('Invoice ' + inv.id + ' updated — new total ' + usd(inv.total) + '.'));
    save(); return send(res, 200, { invoice: publicInvoice(inv) });
  }
  if (invPutMatch && req.method === 'DELETE') {
    // Delete an invoice. Rule: any invoice that was NEVER paid can be deleted
    // outright (draft, sent, overdue, cancelled) — no point keeping clutter for
    // money that never arrived. Paid invoices cannot be deleted; cancel them
    // instead so the payment record is preserved.
    if (!requireRole(user, ['admin'], res)) return;
    const inv = (db.invoices || []).find(x => x.id === invPutMatch[1]);
    if (!inv) return send(res, 404, { error: 'invoice not found' });
    if (inv.status === 'paid' || inv.paidAt) return send(res, 400, { error: 'paid invoices cannot be deleted — cancel instead to keep the payment record' });
    const idx = db.invoices.indexOf(inv);
    db.invoices.splice(idx, 1);
    notifyAdmins('invoice', 'Invoice ' + inv.id + ' (' + inv.customerName + ', ' + usd(inv.total) + ') was deleted.');
    audit(user, 'invoice.delete', inv.id, inv.customerName || '');
    save(); return send(res, 200, { ok: true, deleted: inv.id });
  }

  // ---------- jobs / marketplace ----------
  const jobDelMatch = p.match(/^\/api\/jobs\/([\w-]+)$/);
  if (jobDelMatch && req.method === 'DELETE') {
    if (!requireRole(user, ['admin'], res)) return;
    const idx = db.jobs.findIndex(j => j.id === jobDelMatch[1]);
    if (idx === -1) return send(res, 404, { error: 'job not found' });
    const removed = db.jobs.splice(idx, 1)[0];
    // If the job came from a customer request, roll the request back so it is not stuck on "Job posted".
    if (removed.requestId) {
      const r = db.requests.find(x => x.id === removed.requestId);
      if (r && r.jobId === removed.id) { r.status = 'Approved'; delete r.jobId; r.messages = r.messages || []; r.messages.push({ from: 'team', name: 'General Handyman Solutions Team', text: 'Job ' + removed.id + ' was cancelled by the Team.', at: new Date().toISOString() }); }
    }
    audit(user, 'job.delete', removed.id, removed.service || '');
    save(); emitJobStatus(removed, removed.status, 'Deleted'); return send(res, 200, { ok: true, deleted: removed.id });
  }
  if (p === '/api/jobs' && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const b = await readBody(req);
    // v80.7 (form fix): the Create-a-job form's placeholder examples are
    // NOT values — an empty/non-numeric pay field must never silently
    // post a $0 job. Same guard as create-from-request (above).
    const payOffer = Number(b.payOffer);
    if (!payOffer || payOffer <= 0) return send(res, 400, { error: 'worker pay (payOffer) is required' });
    // v24 (E2): a job may be created PRE-ASSIGNED to one active worker.
    // With silent:true the broadcast fan-out is skipped entirely — no
    // notification records for the other workers, no job_posted email
    // automation, and the job.new stream event reaches only the assigned
    // worker (+ admin). The assigned worker is told directly and sees the
    // job as his own (status Claimed, exactly as if he had claimed it).
    // Without silent — or without an assignee — behavior is unchanged.
    let assignedWorkerId = null;
    if (b.assignedWorkerId) {
      const w = db.users.find(u => u.id === b.assignedWorkerId && u.role === 'worker' && u.status === 'active');
      if (w) assignedWorkerId = w.id;
    }
    const silent = !!(b.silent && assignedWorkerId);
    const j = { id: id('JOB'), status: assignedWorkerId ? 'Claimed' : 'Open', service: b.service || '', city: b.city || '', description: b.description || '', when: b.when || '', schedDate: cleanDate(b.schedDate), schedTime: cleanText(b.schedTime, 50), payOffer, customerPrice: Number(b.customerPrice) || null, customerName: b.customerName || '', customerPhone: b.customerPhone || '', address: b.address || '', notes: b.notes || '', assignedWorkerId, messages: [], createdAt: new Date().toISOString() };
    if (assignedWorkerId) j.claimedAt = j.createdAt;
    // v101 (ALTA-3): stamp the owning account ONCE, here at dispatch. An
    // explicit customerId from the Team wins; otherwise, if the
    // Team-entered phone matches EXACTLY ONE existing customer account,
    // bind to it. Ambiguous or absent -> unbound (the Team can link it
    // later via PATCH). The binding is frozen: a LATER signup using the
    // same phone number gains nothing.
    if (b.customerId) { const cu = db.users.find(u => u.id === b.customerId && u.role === 'customer'); if (cu) j.customerId = cu.id; }
    if (!j.customerId && j.customerPhone) {
      const dg = String(j.customerPhone).replace(/\D/g, '');
      const matches = db.users.filter(x => x.role === 'customer' && x.phone && x.phone.replace(/\D/g, '') === dg);
      if (matches.length === 1) j.customerId = matches[0].id;
    }
    jobEvent(j, 'created'); if (assignedWorkerId) jobEvent(j, 'assigned'); // v81: the permanent timeline starts at birth
    db.jobs.push(j);
    if (silent) {
      notify(assignedWorkerId, 'job', 'The Team assigned you a job: ' + (j.service || 'Job') + (j.city ? ' in ' + j.city : '') + ' — pay $' + (j.payOffer || 0) + '. It is in your jobs list.', '#wjob=' + j.id);
      // v41: a DIRECT offer also emails the one worker (never a board
      // broadcast). fireAutomation swallows every failure — email can
      // never block or fail the assignment.
      const dw = db.users.find(u => u.id === assignedWorkerId);
      if (dw) fireAutomation('job_direct_offer', { appUrl: APP_URL, businessEmail: BUSINESS_EMAIL, adminEmails: adminEmails(), worker: { name: dw.name, email: dw.email, lang: userLangOf(dw) }, job: { id: j.id, service: j.service || '', city: j.city || '', description: j.description || '', when: j.when || '', payOffer: j.payOffer || 0 } });
      emitJobNew(j, assignedWorkerId);
    } else {
      // v80.11: board alerts (in-app + job_posted email) go ONLY to
      // area-matched workers inside the 50-mile rule.
      const inRange = await alertableWorkersForJob(j);
      notifyWorkersForJob(j, inRange); emitJobNew(j); fireAutomation('job_posted', jobWorkerAutomationPayload(j, inRange));
    }
    audit(user, 'job.create', j.id, (j.service || '') + ' · pay $' + (j.payOffer || 0));
    save(); return send(res, 201, { job: publicJob(j, user) });
  }
  if (p === '/api/jobs' && req.method === 'GET') {
    if (!requireRole(user, ['admin', 'worker', 'customer'], res)) return; // v101 (BAJA-1): role check FIRST — unauthenticated callers can no longer trigger the sweeps at will
    sweepPendingPayouts(); sweepPendingBounties(); sweepCaptainOverrides(); sweepEstimateReminders(); sweepFollowups(); sweepDailySnapshot();
    if (user.role === 'customer') {
      const mine = db.jobs.filter(j => j.assignedWorkerId && customerOwnsJob(j, user)); // v101 (ALTA-3): account link, never phone match
      return send(res, 200, { jobs: mine.map(j => {
        const view = { id: j.id, status: j.status, service: j.service, city: j.city, description: j.description, when: j.when, createdAt: j.createdAt, messages: j.messages || [] };
        // v41: the technician card — the assigned worker's NAME and, when
        // he has one, his profile PHOTO. Nothing else about the worker
        // ever rides this payload (no phone, no pay).
        const tech = db.users.find(u => u.id === j.assignedWorkerId);
        if (tech) { view.technician = tech.name || ''; const tp = workerPhotoOf(tech); if (tp) view.technicianPhoto = tp; }
        // v25 (C1): the OWNING customer sees their own rating on the job.
        if (j.rating) { view.rating = j.rating; view.reviewText = j.reviewText || ''; view.ratedAt = j.ratedAt || null; }
        // v81: the permanent timeline rides the customer's own job view
        // (type + timestamp only — publicTimeline carries no money, no
        // addresses, no other customer's data; it is their own job).
        view.timeline = publicTimeline(j);
        // v81: the review picker shows only when the server would
        // accept the review (Done + paid) — the gate itself stays
        // server-side; this flag just keeps the UI honest about it.
        view.reviewable = j.status === 'Done — photos sent' && jobPaidForReview(j);
        // v22: the customer sees the live technician point ONLY while the
        // worker is sharing it (j.liveLoc exists). It is their own job and
        // their own address, so the destination coords ride along.
        if (j.liveLoc) {
          view.liveLoc = j.liveLoc;
          view.address = j.address || '';
          if (j.destLat != null && j.destLng != null) { view.destLat = j.destLat; view.destLng = j.destLng; }
        }
        return view;
      }) });
    }
    if (user.role === 'worker' && user.status !== 'active') return send(res, 403, { error: 'worker not active yet — the Team reviews and activates workers first' });
    if (user.role === 'worker') {
      // v25 (C1): a worker sees his own rating AGGREGATE (average + count)
      // — never individual customer comments.
      const ratedMine = db.jobs.filter(x => x.assignedWorkerId === user.id && x.rating);
      const workerRating = ratedMine.length ? { average: Math.round((ratedMine.reduce((s, x) => s + Number(x.rating), 0) / ratedMine.length) * 10) / 10, count: ratedMine.length } : { average: 0, count: 0 };
      // v80.11 (50-MILE RULE): an Open job that measures >50 miles from
      // this worker's base city is NOT on his board at all. His own jobs
      // always show. Unmeasured jobs stay, flagged. Admin is untouched
      // (separate branch below) and keeps seeing everything.
      const visible = [];
      for (const j of db.jobs) {
        if (j.assignedWorkerId === user.id) { visible.push(publicJob(j, user)); continue; }
        if (j.status !== 'Open') continue;
        const range = await jobRangeFor(j, user);
        if (jobOutOfRange(range)) continue;
        visible.push(publicJob(j, user, range));
      }
      return send(res, 200, { jobs: visible, workerRating });
    }
    // Admin view: same jobs, plus the assigned tech's profile photo so
    // the live-tracking map can pin his avatar (photo only).
    return send(res, 200, { jobs: db.jobs.map(j => { const v = publicJob(j, user); const w = j.assignedWorkerId && db.users.find(u => u.id === j.assignedWorkerId); const tp = w ? workerPhotoOf(w) : null; if (tp) v.technicianPhoto = tp; return v; }) });
  }
  // ---------- Master calendar (admin): jobs + invoice schedules for one month ----------
  if (p === '/api/admin/calendar' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    const month = String(url.searchParams.get('month') || '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) return send(res, 400, { error: 'month required as YYYY-MM' });
    const workerName = (wid) => { const w = db.users.find(u => u.id === wid); return w ? (w.name || '') : ''; };
    const events = [];
    for (const j of db.jobs) {
      if (j.schedDate && j.schedDate.slice(0, 7) === month) {
        events.push({ kind: 'job', id: j.id, date: j.schedDate, time: j.schedTime || '', title: j.service || 'Job', location: j.address || j.city || '', status: j.status || '', customerName: j.customerName || '', workerName: workerName(j.assignedWorkerId) });
      }
    }
    for (const inv of (db.invoices || [])) {
      const d = inv.confirmedDate || inv.preferredDate || '';
      if (d && d.slice(0, 7) === month) {
        let loc = '';
        if (inv.jobId) { const jj = db.jobs.find(x => x.id === inv.jobId); if (jj) loc = jj.address || jj.city || ''; }
        events.push({ kind: inv.confirmedDate ? 'scheduled' : 'requested', id: inv.id, date: d, time: inv.confirmedTime || inv.preferredTime || '', title: 'Invoice ' + inv.id, location: loc, status: inv.status || '', customerName: inv.customerName || '', workerName: '' });
      }
    }
    // Sort by date, then by time-of-day (best-effort 12h AM/PM parse; unparsed
    // times sort alphabetically after parsed ones).
    const timeKey = (t) => {
      const m = /(\d{1,2}):(\d{2})\s*([AP])\.?M\.?/i.exec(String(t || ''));
      if (!m) return '99:' + String(t || '');
      let h = Number(m[1]) % 12; if (/P/i.test(m[3])) h += 12;
      return String(h).padStart(2, '0') + ':' + m[2];
    };
    events.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : (timeKey(a.time) < timeKey(b.time) ? -1 : timeKey(a.time) > timeKey(b.time) ? 1 : 0));
    return send(res, 200, { events });
  }
  // v80.16: JOB DETAIL for technicians — the fetch behind the tech-zone
  // detail view. It invents NO new data path: publicJob() is the only
  // view builder, so the detail can never show more than the board
  // rules already allow (never the customer name/phone or any customer
  // total; address + time only as the Team released them). A worker may
  // open his OWN jobs and the Open in-range jobs on his board; another
  // tech's job is refused, and an out-of-range Open job gets the exact
  // refusal the claim gate gives.
  const jobDetailMatch = p.match(/^\/api\/jobs\/([\w-]+)$/);
  if (jobDetailMatch && req.method === 'GET') {
    if (!requireRole(user, ['admin', 'worker'], res)) return;
    const j = db.jobs.find(x => x.id === jobDetailMatch[1]);
    if (!j) return send(res, 404, { error: 'job not found' });
    if (user.role === 'admin') return send(res, 200, { job: publicJob(j, user) });
    if (user.status !== 'active') return send(res, 403, { error: 'worker not active yet — the Team reviews and activates workers first' });
    if (j.assignedWorkerId === user.id) return send(res, 200, { job: publicJob(j, user) });
    if (j.assignedWorkerId || j.status !== 'Open') return send(res, 403, { error: 'not your job' });
    const range = await jobRangeFor(j, user);
    if (jobOutOfRange(range)) return send(res, 403, { error: 'this job is outside your 50-mile work area (' + range.miles + ' mi from your base city)' });
    return send(res, 200, { job: publicJob(j, user, range) });
  }
  const claimMatch = p.match(/^\/api\/jobs\/([\w-]+)\/claim$/);
  if (claimMatch && req.method === 'POST') {
    if (!requireRole(user, ['worker'], res)) return;
    if (user.status !== 'active') return send(res, 403, { error: 'worker not active yet' });
    const j = db.jobs.find(x => x.id === claimMatch[1]);
    if (!j) return send(res, 404, { error: 'job not found' });
    if (j.status !== 'Open') return send(res, 409, { error: 'job already claimed' });
    // v80.11 (50-MILE RULE): the claim is the money gate behind the
    // board — a job that measures >50 miles from the worker's base
    // city cannot be claimed by him even with a stale link open.
    { const range = await jobRangeFor(j, user); if (jobOutOfRange(range)) return send(res, 403, { error: 'this job is outside your 50-mile work area (' + range.miles + ' mi from your base city)' }); }
    // v80.8 (Gabriel, 2026-10-27): the v75 Connect CLAIM GATE IS GONE.
    // Any ACTIVE worker may claim a paid job with or without Stripe
    // Connect (a phone on file is still required to be active at all —
    // the v75 activation phone guard, unchanged). What protects the
    // money is the PAYOUT side, not the claim: maybePayWorkerForJob
    // never transfers to a worker whose Connect payouts are not
    // enabled — the pay is HELD in-app as 'awaiting_worker_setup', the
    // admin is nagged once, and it auto-releases the moment his setup
    // completes (v29 sweep + connect/status retry). The per-job admin
    // release (j.connectOverrideFor) survives as a harmless legacy
    // flag — claims no longer consult it.
    j.status = 'Claimed'; j.assignedWorkerId = user.id; j.claimedAt = new Date().toISOString(); jobEvent(j, 'assigned'); // v81: timeline
    notifyAdmins('job', user.name + ' claimed job ' + j.id + ' (' + (j.service || '') + ' in ' + (j.city || '') + ').');
    const cust = jobCustomer(j); // v101 (ALTA-3)
    if (cust) notify(cust.id, 'job', 'A worker was assigned to your job (' + (j.service || 'service') + ' in ' + (j.city || '') + '). The Team will coordinate the details with you.', '#job=' + j.id);
    fireAutomation('job_claimed', { appUrl: APP_URL, businessEmail: BUSINESS_EMAIL, adminEmails: adminEmails(), customer: cust ? { name: cust.name, email: cust.email } : null, worker: { name: user.name, email: user.email }, job: { id: j.id, status: j.status, service: j.service || '', city: j.city || '', when: j.when || '', payOffer: j.payOffer || 0 } });
    save(); emitJobStatus(j, 'Open'); return send(res, 200, { job: publicJob(j, user) });
  }
  const jobMatch = p.match(/^\/api\/jobs\/([\w-]+)$/);
  if (jobMatch && req.method === 'PATCH') {
    const j = db.jobs.find(x => x.id === jobMatch[1]);
    if (!j) return send(res, 404, { error: 'job not found' });
    const b = await readBody(req);
    const prevJobStatus = j.status; // v23: one job.status event per PATCH, emitted at the end if it changed
    if (user && user.role === 'admin') {
      if (b.status) { applyJobStatus(j, b.status); if (b.status === 'On my way') geocodeJobDestination(j); if (b.workerPaid !== undefined) j.workerPaid = !!b.workerPaid; if (j.assignedWorkerId) notify(j.assignedWorkerId, 'job', 'Update on your job ' + j.id + ' (' + (j.service || '') + '): status is now "' + j.status + '".', '#wjob=' + j.id); }
      if (b.address !== undefined) j.address = cleanText(b.address, 300);
      if (b.when !== undefined) j.when = cleanText(b.when, 200);
      if (b.schedDate !== undefined) j.schedDate = cleanDate(b.schedDate);
      if (b.schedTime !== undefined) j.schedTime = cleanText(b.schedTime, 50);
      if (b.notes !== undefined) j.notes = cleanText(b.notes, 1000);
      if (b.reviewPublished !== undefined) j.reviewPublished = !!b.reviewPublished; // v25 (C1): admin-only review publish flag
      if (b.customerId !== undefined) { // v101 (ALTA-3): Team (re)links the owning account explicitly
        if (b.customerId === null || b.customerId === '') delete j.customerId;
        else { const cu = db.users.find(u => u.id === b.customerId && u.role === 'customer'); if (cu) j.customerId = cu.id; }
      }
      if (b.infoReleased !== undefined) { const was = !!j.infoReleased; j.infoReleased = !!b.infoReleased; if (j.infoReleased && !was && j.assignedWorkerId) notify(j.assignedWorkerId, 'job', 'The Team confirmed job ' + j.id + ' - your address and time are now unlocked in the app. Check your jobs.', '#wjob=' + j.id); }
    }
    else if (user && user.role === 'worker' && user.status === 'active' && j.assignedWorkerId === user.id && (b.photosDone || b.status)) { // v101 (M14): active only — a notfit/review tech cannot advance a job
      // Worker status flow (v22): Claimed -> On my way -> Arrived, then the
      // existing photos-done completion. Only the assigned worker can move
      // their own job, and only along this chain — anything else is a 409.
      let handled = false;
      if (b.status) {
        const next = { 'Claimed': ['On my way', 'Arrived'], 'On my way': ['Arrived'], 'Arrived': [] }[j.status] || [];
        if (!next.includes(b.status)) return send(res, 409, { error: 'cannot move a job from "' + j.status + '" to "' + b.status + '"' });
        applyJobStatus(j, b.status);
        if (b.status === 'On my way') geocodeJobDestination(j);
        notifyAdmins('job', user.name + ' set job ' + j.id + ' (' + (j.service || '') + ') to "' + b.status + '".');
        const cust = jobCustomer(j);
        if (cust && b.status === 'On my way') notify(cust.id, 'job', 'Your technician is on the way for your ' + (j.service || 'job') + ' in ' + (j.city || '') + ' — watch the live map in the app.', '#job=' + j.id);
        if (cust && b.status === 'Arrived') notify(cust.id, 'job', 'Your technician has arrived for your ' + (j.service || 'job') + ' in ' + (j.city || '') + '.', '#job=' + j.id);
        handled = true;
      }
      if (b.photosDone) { j.photosReceived = true; applyJobStatus(j, 'Done — photos sent'); notifyAdmins('job', user.name + ' finished job ' + j.id + ' and marked photos sent.'); handled = true; }
      if (!handled) return send(res, 403, { error: 'not allowed' });
    }
    else if (user && user.role === 'worker' && j.assignedWorkerId === user.id) return send(res, 403, { error: 'not allowed' }); // v101 (BAJA-2): the assigned tech has a relationship — 403 stays honest there
    else return send(res, 404, { error: 'job not found' }); // v101 (BAJA-2): everyone else gets the missing-job answer — no existence oracle
    if (user && user.role === 'admin') { const parts = []; if (b.status) parts.push('status ' + b.status); if (b.infoReleased !== undefined) parts.push('infoReleased ' + !!b.infoReleased); if (b.reviewPublished !== undefined) parts.push('reviewPublished ' + !!b.reviewPublished); if (parts.length) audit(user, 'job.update', j.id, parts.join(' · ')); }
    noteJobStatusChange(j, prevJobStatus); // v81: every status move lands on the permanent timeline
    save(); if (j.status !== prevJobStatus) emitJobStatus(j, prevJobStatus); if (j.status === 'Done — photos sent') { maybePayWorkerForJob(j); accrueCaptainOverride(j); } return send(res, 200, { job: publicJob(j, user) });
  }


  // ---------- Stripe Connect onboarding + payout override (v29) ----------
  if (p === '/api/worker/connect/start' && req.method === 'POST') {
    if (!requireRole(user, ['worker'], res)) return;
    if (!stripeReady()) return send(res, 503, { error: 'payments are not configured yet' });
    try {
      if (!user.stripeAccountId) {
        const acct = await stripeApi('/accounts', { type: 'express', country: 'US', email: user.email, 'capabilities[transfers][requested]': 'true', business_type: 'individual', 'metadata[userId]': user.id });
        user.stripeAccountId = acct.id; user.stripeCheckedAt = null; save();
      }
      const link = await stripeApi('/account_links', { account: user.stripeAccountId, type: 'account_onboarding', refresh_url: APP_URL + '#worker', return_url: APP_URL + '#worker' });
      return send(res, 200, { url: link.url });
    } catch (e) { return send(res, 502, { error: 'Stripe Connect error: ' + e.message }); }
  }
  if (p === '/api/worker/connect/status' && req.method === 'GET') {
    if (!requireRole(user, ['worker'], res)) return;
    await refreshWorkerConnect(user, true);
    if (user.stripePayoutsReady) db.jobs.filter(x => x.assignedWorkerId === user.id && x.payoutStatus === 'awaiting_worker_setup').forEach(jj => { maybePayWorkerForJob(jj); });
    // v80.16: pay still HELD for this tech, computed from the stored
    // payout stamps only (no Stripe call) — the tech-zone banner keys
    // off this as well as the raw Connect state, so a tech whose money
    // is waiting sees the banner (and the amount) until it releases.
    const heldJobs816 = db.jobs.filter(x => x.assignedWorkerId === user.id && x.payoutStatus === 'awaiting_worker_setup');
    const heldPay816 = money(heldJobs816.reduce((s, x) => s + Number(x.payOffer || 0) + jobSalesCommission(x), 0));
    return send(res, 200, { connected: !!user.stripeAccountId, ready: !!user.stripePayoutsReady, detailsSubmitted: !!user.stripeDetailsSubmitted, heldPay: heldPay816, heldJobs: heldJobs816.length });
  }
  const payWorkerMatch = p.match(/^\/api\/admin\/jobs\/([\w-]+)\/pay-worker$/);
  if (payWorkerMatch && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const j = db.jobs.find(x => x.id === payWorkerMatch[1]);
    if (!j) return send(res, 404, { error: 'job not found' });
    await maybePayWorkerForJob(j, { force: true });
    audit(user, 'job.pay_worker', j.id, 'payoutStatus ' + (j.payoutStatus || '—'));
    return send(res, 200, { ok: true, payoutStatus: j.payoutStatus || null, payoutTransferId: j.payoutTransferId || null, payoutError: j.payoutError || null });
  }
  // v75 → v80.8: the Connect-gate override endpoint STAYS, harmless.
  // While the v75 claim gate lived, this released ONE job to ONE
  // worker despite it. Since v80.8 any active worker may claim, so
  // setting the flag changes nobody's access — it only records the
  // release, audits it, and tells the worker the Team picked him for
  // this job. Kept working so old admin habits, links and the audit
  // trail never break; the payout itself still waits for his Stripe
  // setup at Done, exactly like the v29 flow — no money moves early.
  const connectOverrideMatch = p.match(/^\/api\/admin\/jobs\/([\w-]+)\/connect-override$/);
  if (connectOverrideMatch && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const j = db.jobs.find(x => x.id === connectOverrideMatch[1]);
    if (!j) return send(res, 404, { error: 'job not found' });
    const b = await readBody(req);
    const w = db.users.find(u => u.id === cleanText(b.workerId, 60) && u.role === 'worker');
    if (!w) return send(res, 400, { error: 'worker not found' });
    j.connectOverrideFor = w.id; j.connectOverrideAt = new Date().toISOString(); j.connectOverrideBy = user.id;
    audit(user, 'job.connect_override', j.id, 'claim unlocked for ' + w.name + ' (' + (w.email || '') + ') despite incomplete Stripe Connect');
    notify(w.id, 'job', 'The Team unlocked job ' + j.id + ' (' + (j.service || 'Job') + ') for you — you can claim it now, even before your Stripe setup is finished.', '#wjob=' + j.id);
    save(); return send(res, 200, { ok: true, job: publicJob(j, user) });
  }

  // ---------- Ratings (v25, C1) ----------
  // A job is COMPLETE when it reaches the same terminal state the worker
  // flow (and the job-side billing) keys on: the worker marked the photos
  // sent. Only the job's OWNING customer can rate it, exactly once, and
  // only after completion — all enforced here, never just in the UI.
  // v81 CONFIANZA: completion alone is no longer enough — the job must
  // also be PAID, proven from the money trails the app already trusts
  // (jobPaidForReview below). A review with no real paid job behind it
  // can never exist, so the public average is always real.
  const JOB_COMPLETED_STATUS = 'Done — photos sent';
  const rateMatch = p.match(/^\/api\/jobs\/([\w-]+)\/rating$/);
  if (rateMatch && req.method === 'POST') {
    if (!requireRole(user, ['customer'], res)) return;
    const j = db.jobs.find(x => x.id === rateMatch[1]);
    if (!j) return send(res, 404, { error: 'job not found' });
    if (!sseCustomerOwnsJob(j, user)) return send(res, 403, { error: 'not your job' });
    if (j.status !== JOB_COMPLETED_STATUS) return send(res, 400, { error: 'you can rate this job once it is completed' });
    if (!jobPaidForReview(j)) return send(res, 402, { error: 'this job can be reviewed once its payment is confirmed' });
    if (j.rating) return send(res, 409, { error: 'this job was already rated' });
    const b = await readBody(req);
    const stars = Number(b.stars);
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) return send(res, 400, { error: 'stars must be a whole number from 1 to 5' });
    j.rating = stars;
    j.reviewText = cleanText(b.text, 1000);
    j.ratedAt = new Date().toISOString();
    if (j.reviewPublished === undefined) j.reviewPublished = false; // never public by default — Gabriel publishes by hand
    save();
    notifyAdmins('rating', 'New ' + stars + '-star rating on job ' + j.id + ' (' + (j.service || '') + ').');
    return send(res, 200, { ok: true, rating: j.rating, reviewText: j.reviewText, ratedAt: j.ratedAt });
  }
  if (p === '/api/admin/audit' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    return send(res, 200, { entries: (db.auditLog || []).slice(-200).reverse() });
  }

  // ---------- Area captains (v40) ----------
  if (p === '/api/admin/captains' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    return send(res, 200, captainsAdminPayload());
  }
  if (p === '/api/admin/captains/areas' && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const b = await readBody(req);
    const name = cleanText(b.name, 60);
    const cities = (Array.isArray(b.cities) ? b.cities : String(b.cities || '').split(',')).map(c => cleanText(c, 60)).filter(Boolean);
    if (!name) return send(res, 400, { error: 'area name required' });
    if (!cities.length) return send(res, 400, { error: 'list at least one city the area covers' });
    ensureCaptainState();
    if (db.areas.some(a => a.name.toLowerCase() === name.toLowerCase())) return send(res, 400, { error: 'an area with that name already exists' });
    const area = { id: id('AREA'), name, cities, fixed: false, captainId: null, createdAt: new Date().toISOString() };
    db.areas.push(area);
    audit(user, 'captain.area_create', area.id, name + ' — ' + cities.join(', '));
    save(); return send(res, 201, { ok: true, area, captains: captainsAdminPayload() });
  }
  const capAreaMatch = p.match(/^\/api\/admin\/captains\/areas\/([\w-]+)$/);
  if (capAreaMatch && req.method === 'PATCH') {
    if (!requireRole(user, ['admin'], res)) return;
    const area = areaById(capAreaMatch[1]);
    if (!area) return send(res, 404, { error: 'area not found' });
    const b = await readBody(req);
    const parts = [];
    if (b.name !== undefined) { const n = cleanText(b.name, 60); if (!n) return send(res, 400, { error: 'area name cannot be empty' }); area.name = n; parts.push('name → ' + n); }
    if (b.cities !== undefined) {
      const cities = (Array.isArray(b.cities) ? b.cities : String(b.cities || '').split(',')).map(c => cleanText(c, 60)).filter(Boolean);
      if (!cities.length) return send(res, 400, { error: 'an area must cover at least one city' });
      area.cities = cities; parts.push('cities → ' + cities.join(', '));
    }
    if (!parts.length) return send(res, 400, { error: 'nothing to update' });
    audit(user, 'captain.area_update', area.id, parts.join(' · '));
    save(); return send(res, 200, { ok: true, area, captains: captainsAdminPayload() });
  }
  if (capAreaMatch && req.method === 'DELETE') {
    if (!requireRole(user, ['admin'], res)) return;
    const area = areaById(capAreaMatch[1]);
    if (!area) return send(res, 404, { error: 'area not found' });
    if (area.fixed) return send(res, 400, { error: 'Fairfield is El General\'s own base — it cannot be deleted' });
    const idx = db.areas.indexOf(area);
    db.areas.splice(idx, 1);
    audit(user, 'captain.area_delete', area.id, area.name);
    save(); return send(res, 200, { ok: true, deleted: area.id, captains: captainsAdminPayload() });
  }
  if (p === '/api/admin/captains/assign' && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const b = await readBody(req);
    const area = areaById(cleanText(b.areaId, 60));
    if (!area) return send(res, 404, { error: 'area not found' });
    if (area.fixed) return send(res, 400, { error: 'Fairfield is commanded by El General himself — it is not assignable' });
    const w = db.users.find(u => u.id === cleanText(b.workerId, 60));
    if (!w || w.role !== 'worker') return send(res, 400, { error: 'captain must be a worker account' });
    if (w.status !== 'active') return send(res, 400, { error: 'only ACTIVE workers can be captains (this account is ' + (w.status || 'review') + ')' });
    // One captain per area; one area per worker — reassigning MOVES him.
    const prevArea = captainAreaOf(w.id);
    if (prevArea && prevArea.id !== area.id) prevArea.captainId = null;
    const prevCaptain = area.captainId && area.captainId !== w.id ? db.users.find(u => u.id === area.captainId) : null;
    area.captainId = w.id;
    audit(user, 'captain.assign', area.id, w.name + ' → Capitán de ' + area.name + (prevArea && prevArea.id !== area.id ? ' (moved from ' + prevArea.name + ')' : '') + (prevCaptain ? ' (replaces ' + prevCaptain.name + ')' : ''));
    notify(w.id, 'captain', 'You are now Capitán / Captain of ' + area.name + '. Open "Mi área / My area" in your worker panel to see your area, your team and your 5% override balance.', '#worker');
    if (prevCaptain) notify(prevCaptain.id, 'captain', 'The Team reassigned the captaincy of ' + area.name + ' to ' + w.name + '. Any override you already accrued stays yours.', '#worker');
    save(); return send(res, 200, { ok: true, captains: captainsAdminPayload() });
  }
  if (p === '/api/admin/captains/unassign' && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const b = await readBody(req);
    const area = areaById(cleanText(b.areaId, 60));
    if (!area) return send(res, 404, { error: 'area not found' });
    if (area.fixed) return send(res, 400, { error: 'Fairfield is commanded by El General himself — nothing to unassign' });
    if (!area.captainId) return send(res, 400, { error: 'this area has no captain' });
    const prev = db.users.find(u => u.id === area.captainId);
    area.captainId = null;
    audit(user, 'captain.unassign', area.id, (prev ? prev.name : 'captain') + ' removed from ' + area.name);
    if (prev) notify(prev.id, 'captain', 'The Team removed you as Capitán of ' + area.name + '. Any override you already accrued stays yours.', '#worker');
    save(); return send(res, 200, { ok: true, captains: captainsAdminPayload() });
  }
  if (p === '/api/admin/captains/payout' && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const b = await readBody(req);
    const captainId = cleanText(b.captainId, 60);
    const cap = db.users.find(u => u.id === captainId && u.role === 'worker');
    if (!cap) return send(res, 404, { error: 'captain not found' });
    const amount = money(b.amount);
    if (!(amount > 0)) return send(res, 400, { error: 'enter the amount you paid out' });
    const outstanding = captainOutstanding(captainId);
    if (amount > outstanding) return send(res, 400, { error: 'amount exceeds the accrued override balance (' + usd(outstanding) + ')' });
    // Manual payout by the owner — applied FIFO across the captain's
    // accrued entries; who/when/amount is recorded in state + audit.
    let left = amount;
    const nowIso = new Date().toISOString();
    for (const e of db.captainLedger.filter(x => x.captainId === captainId && (Number(x.amount) || 0) > (Number(x.paidAmount) || 0))) {
      if (left <= 0) break;
      const due = money((Number(e.amount) || 0) - (Number(e.paidAmount) || 0));
      const pay = Math.min(due, left);
      e.paidAmount = money((Number(e.paidAmount) || 0) + pay);
      if (e.paidAmount >= Number(e.amount)) { e.status = 'paid'; e.paidAt = nowIso; }
      left = money(left - pay);
    }
    const payout = { id: id('CPO'), captainId, captainName: cap.name, amount, at: nowIso, byId: user.id, byName: user.name, byEmail: user.email || '' };
    db.captainPayouts.push(payout);
    audit(user, 'captain.payout', captainId, usd(amount) + ' → ' + cap.name + ' (manual) · balance now ' + usd(captainOutstanding(captainId)));
    notify(captainId, 'captain', 'The Team marked ' + usd(amount) + ' of your captain override as PAID. Remaining accrued balance: ' + usd(captainOutstanding(captainId)) + '.', '#worker');
    save(); return send(res, 200, { ok: true, payout, totals: { accrued: captainOutstanding(captainId), paidOut: captainPaidOut(captainId) }, captains: captainsAdminPayload() });
  }
  // The captain's own view: his area ONLY — area jobs (id, service, city,
  // status, assigned technician), the technicians whose coverage overlaps
  // his area, and his override balance. No customer phone numbers, no
  // customer totals, no other areas, no money handling.
  if (p === '/api/me/captain' && req.method === 'GET') {
    if (!user) return send(res, 401, { error: 'sign in required' });
    ensureCaptainState(); sweepCaptainOverrides();
    const area = db.areas.find(a => a.captainId && a.captainId === user.id);
    if (!area) return send(res, 200, { captain: false });
    const techName = (wid) => { const w = wid && db.users.find(u => u.id === wid); return w ? w.name : null; };
    const jobs = db.jobs.filter(j => { const a2 = areaForCity(j.city || ''); return a2 && a2.id === area.id; })
      .slice().sort((x, y) => (x.createdAt || '') < (y.createdAt || '') ? 1 : -1).slice(0, 100)
      .map(j => ({ id: j.id, service: j.service || '', city: j.city || '', status: j.status, when: j.when || '', createdAt: j.createdAt || null, technician: techName(j.assignedWorkerId), mine: j.assignedWorkerId === user.id }));
    const team = db.users.filter(u => u.role === 'worker' && u.status === 'active' && u.id !== user.id && workerOverlapsArea(u, area))
      // v41: captains plan routes by trade + tools + zone, so each tech
      // carries his 7-box view (effective levels + tools) and availability.
      .map(u => ({ name: u.name, photo: workerPhotoOf(u), city: (u.profile || {}).city || '', skills: (u.profile || {}).skills || [], trades: tradeSkillsOf(u), availability: publicAvailability(u) }));
    // v79 P0-1: captain-facing entries carry ONLY the captain's own money
    // (amount accrued / paid out) — never the customer's charged total.
    const entries = db.captainLedger.filter(e => e.captainId === user.id).slice(-50).reverse()
      .map(e => ({ id: e.id, jobId: e.jobId, areaName: e.areaName || area.name, amount: e.amount, paidAmount: e.paidAmount || 0, status: e.status, at: e.at }));
    const payouts = db.captainPayouts.filter(x => x.captainId === user.id).slice(-20).reverse();
    return send(res, 200, { captain: true, area: { id: area.id, name: area.name, cities: area.cities || [] }, jobs, team, override: { rate: CAPTAIN_OVERRIDE_RATE, accrued: captainOutstanding(user.id), paidOut: captainPaidOut(user.id), entries, payouts } });
  }
  // ---------- v79: PROPUESTAS EN LA CUENTA (Gabriel, 2026-10-25 21:59) ----------
  // A cart or estimate the Team sent a customer (the emailed link) is the
  // SAME object inside that customer's account: when the email on the
  // proposal matches the account email, it shows up in their account with
  // its live state, and whatever happens on one side (deposit paid,
  // balance due, approved) is what the other side shows — one record.
  if (p === '/api/me/proposals' && req.method === 'GET') {
    if (!user) return send(res, 401, { error: 'login required' });
    if (user.role !== 'customer') return send(res, 403, { error: 'proposals live on customer accounts' });
    return send(res, 200, { proposals: proposalsForUser(user) });
  }
  const propSaveMatch = p.match(/^\/api\/me\/proposals\/(cart|estimate)\/([\w-]+)\/save-later$/);
  if (propSaveMatch && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    if (user.role !== 'customer') return send(res, 403, { error: 'proposals live on customer accounts' });
    const b = await readBody(req);
    const obj = propSaveMatch[1] === 'cart'
      ? cartsOf().find(x => x.id === propSaveMatch[2])
      : db.requests.find(x => x.id === propSaveMatch[2]);
    if (!obj || !proposalBelongsTo(obj, propSaveMatch[1], user)) return send(res, 404, { error: 'proposal not found on this account' });
    if (!Array.isArray(obj.savedForLaterBy)) obj.savedForLaterBy = [];
    const want = !(b && b.saved === false);
    const i = obj.savedForLaterBy.indexOf(user.id);
    if (want && i < 0) obj.savedForLaterBy.push(user.id);
    if (!want && i >= 0) obj.savedForLaterBy.splice(i, 1);
    audit(user, 'proposal.save_later', obj.id, (want ? 'saved' : 'unsaved') + ' · ' + propSaveMatch[1]);
    save();
    return send(res, 200, { ok: true, saved: want });
  }
  // ---------- v81: PUBLIC reviews — the storefront surface ----------
  // The closing half of the audit P1-5 pipeline: only reviews Gabriel
  // PUBLISHED (j.reviewPublished) on jobs that passed the paid gate
  // ever reach this public, no-login endpoint — first name + city +
  // service only, never an email, phone or full name. With zero
  // published reviews the payload says so (count 0) and the storefront
  // section stays hidden: no rating number is ever shown without real
  // reviews behind it.
  if (p === '/api/reviews' && req.method === 'GET') {
    const pub = db.jobs.filter(j => j.rating && j.reviewPublished);
    const count = pub.length;
    const average = count ? Math.round((pub.reduce((s, j) => s + Number(j.rating), 0) / count) * 10) / 10 : 0;
    const reviews = pub.slice().sort((a, b) => String(b.ratedAt || '').localeCompare(String(a.ratedAt || ''))).slice(0, 12).map(j => {
      const cust = jobCustomer(j);
      const nm = ((cust && cust.name) || j.customerName || '').trim();
      return { stars: Number(j.rating), text: j.reviewText || '', service: j.service || '', city: j.city || '', ratedAt: j.ratedAt || null, name: nm ? nm.split(/\s+/)[0] : '' };
    });
    return send(res, 200, { average, count, reviews });
  }
  if (p === '/api/admin/ratings' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    const rated = db.jobs.filter(j => j.rating);
    const count = rated.length;
    const average = count ? Math.round((rated.reduce((s, j) => s + Number(j.rating), 0) / count) * 10) / 10 : 0;
    const reviews = rated.slice()
      .sort((a, b) => (a.ratedAt || '') < (b.ratedAt || '') ? 1 : -1)
      .map(j => ({ jobId: j.id, service: j.service || '', city: j.city || '', stars: j.rating, text: j.reviewText || '', ratedAt: j.ratedAt || null, published: !!j.reviewPublished, workerId: j.assignedWorkerId || null }));
    return send(res, 200, { average, count, reviews });
  }

  // ---------- v22 live tracking: worker position posts ----------
  const locMatch = p.match(/^\/api\/jobs\/([\w-]+)\/location$/);
  if (locMatch && req.method === 'POST') {
    if (!user || user.role !== 'worker') return send(res, 403, { error: 'workers only' });
    const j = db.jobs.find(x => x.id === locMatch[1]);
    if (!j) return send(res, 404, { error: 'job not found' });
    if (j.assignedWorkerId !== user.id) return send(res, 403, { error: 'not your job' });
    if (j.status !== 'On my way') return send(res, 409, { error: 'job is not en route — location sharing is off' });
    const b = await readBody(req);
    const lat = Number(b.lat), lng = Number(b.lng);
    if (!isFinite(lat) || !isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return send(res, 400, { error: 'invalid coordinates' });
    j.liveLoc = { lat, lng, updatedAt: new Date().toISOString() }; // latest point only — never a trail
    geocodeJobDestination(j); // no-op once cached; also covers a missed transition trigger
    save(); emitJobLocation(j); return send(res, 200, { ok: true });
  }
  const locStopMatch = p.match(/^\/api\/jobs\/([\w-]+)\/location\/stop$/);
  if (locStopMatch && req.method === 'POST') {
    if (!user || user.role !== 'worker') return send(res, 403, { error: 'workers only' });
    const j = db.jobs.find(x => x.id === locStopMatch[1]);
    if (!j) return send(res, 404, { error: 'job not found' });
    if (j.assignedWorkerId !== user.id) return send(res, 403, { error: 'not your job' });
    delete j.liveLoc; // coordinates are deleted, never archived
    save(); emitJobLocationStopped(j); return send(res, 200, { ok: true });
  }

  const jobMsgMatch = p.match(/^\/api\/jobs\/([\w-]+)\/messages$/);
  if (jobMsgMatch && req.method === 'POST') {
    const j = db.jobs.find(x => x.id === jobMsgMatch[1]);
    if (!j) return send(res, 404, { error: 'job not found' });
    const cust = jobCustomer(j); // v101 (ALTA-3)
    const isTeam = user && user.role === 'admin';
    const isWorker = user && user.role === 'worker' && j.assignedWorkerId === user.id && user.status === 'active';
    const isCust = user && cust && cust.id === user.id && !!j.assignedWorkerId;
    if (!isTeam && !isWorker && !isCust) return send(res, 403, { error: 'not allowed' });
    if (rateLimitHit('msg:' + user.id, 120, 600000)) return send(res, 429, { error: 'too many messages — give it a minute' }); // v101 (BAJA-21)
    const b = await readBody(req);
    const text = (b.text || '').toString().slice(0, 2000).trim();
    if (!text) return send(res, 400, { error: 'message required' });
    j.messages = j.messages || [];
    if (j.messages.length >= 500) return send(res, 400, { error: 'this thread is full — text or call the Team at (707) 862-3773' }); // v101 (BAJA-21): thread cap
    const from = isTeam ? 'team' : (isWorker ? 'worker' : 'customer');
    j.messages.push({ from, name: isTeam ? 'General Handyman Solutions Team' : user.name, text, at: new Date().toISOString() });
    if (!isTeam) notifyAdmins('message', 'Job ' + j.id + ': new message from ' + user.name + '.');
    if (!isWorker && j.assignedWorkerId) notify(j.assignedWorkerId, 'message', 'Job ' + j.id + ': new message from ' + (isTeam ? 'the Team' : user.name) + '.', '#wjob=' + j.id);
    if (!isCust && cust) notify(cust.id, 'message', 'Job ' + j.id + ': new message from ' + (isTeam ? 'the General Handyman Solutions Team' : user.name) + '.', '#job=' + j.id);
    save(); return send(res, 201, { job: publicJob(j, user) });
  }

  // ---------- Stripe payments ----------
  if (p === '/api/stripe/config' && req.method === 'GET') {
    return send(res, 200, {
      configured: stripeReady(),
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || '',
      homeCareMonthly: HOMECARE_MONTHLY_CENTS / 100,
      // Membership plans (added 2026-10-21, additive — existing fields are
      // unchanged): fixed server-side prices/ids for every plan.
      membershipPlans: membershipPlansPublic(),
      yardCareMonthly: { oneVisit: MEMBERSHIP_PLANS.yard1.monthlyCents / 100, twoVisits: MEMBERSHIP_PLANS.yard2.monthlyCents / 100 },
      homeCarePlusMonthly: { oneVisit: MEMBERSHIP_PLANS.plus1.monthlyCents / 100, twoVisits: MEMBERSHIP_PLANS.plus2.monthlyCents / 100 },
      yardCareProductId: MEMBERSHIP_PLANS.yard1.productId,
      homeCarePlusProductId: MEMBERSHIP_PLANS.plus1.productId
    });
  }
  if (p === '/api/admin/stripe/health' && req.method === 'GET') {
    // Admin-only live check: actually calls Stripe so a bad/rotated key shows
    // up here BEFORE a customer hits "pay". Not just "key exists".
    // v80.6: the answer is cached for STRIPE_HEALTH_TTL_MS (~60 s) —
    // loadAdmin() runs after nearly every admin action and used to
    // re-fetch Stripe live every single time. A cached answer is
    // labeled (cached + ageSec) so it never poses as a fresh check.
    if (!requireRole(user, ['admin'], res)) return;
    const hNow = Date.now();
    if (stripeHealthCache.body && (hNow - stripeHealthCache.at) < STRIPE_HEALTH_TTL_MS) {
      return send(res, 200, Object.assign({}, stripeHealthCache.body, { cached: true, ageSec: Math.floor((hNow - stripeHealthCache.at) / 1000) }));
    }
    let hBody;
    if (!stripeReady()) hBody = { ok: false, reason: 'no key set — add STRIPE_SECRET_KEY in Render env' };
    else {
      try {
        const r = await fetch(STRIPE_API + '/account', { headers: { Authorization: 'Bearer ' + STRIPE_SECRET_KEY }, signal: AbortSignal.timeout(10000) });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) hBody = { ok: false, reason: 'Stripe rejected the key (' + ((data && data.error && data.error.message) || ('HTTP ' + r.status)) + ') — update STRIPE_SECRET_KEY in Render and redeploy' };
        else hBody = { ok: true, live: !(data.livemode === false), account: data.id || 'ok' };
      } catch (e) {
        hBody = { ok: false, reason: 'could not reach Stripe: ' + e.message };
      }
    }
    stripeHealthCache = { at: hNow, body: hBody };
    return send(res, 200, Object.assign({}, hBody, { cached: false, ageSec: 0 }));
  }
  // v123 STABILITY: failed-webhook visibility + replay (admin only).
  // The list never leaks raw bodies; replay re-runs the stored bodies
  // through handleStripeEvent and clears the ones that now succeed.
  if (p === '/api/admin/stripe/webhook-failed' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    return send(res, 200, { failed: stripeFailedEvents().map(e => ({ id: e.id, type: e.type, at: e.at, error: e.error })) });
  }
  if (p === '/api/admin/stripe/webhook-replay' && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const store123 = stripeFailedEvents();
    let replayed123 = 0, stillFailing123 = 0;
    for (const entry123 of store123.slice()) {
      if (!entry123.raw) { stillFailing123++; continue; }
      try {
        const ev123 = JSON.parse(entry123.raw);
        await handleStripeEvent(ev123);
        store123.splice(store123.indexOf(entry123), 1);
        replayed123++;
      } catch (e) {
        entry123.error = String((e && e.message) || e).slice(0, 300);
        entry123.at = new Date().toISOString();
        if (entry123.id) { const reg123 = stripeEventRegistry(); const ix123 = reg123.indexOf(entry123.id); if (ix123 >= 0) reg123.splice(ix123, 1); } // a still-failing event stays unconsumed, so the next replay can retry it
        stillFailing123++;
      }
    }
    audit(user, 'stripe.webhook_replay', '', replayed123 + ' replayed OK, ' + stillFailing123 + ' still failing');
    save();
    return send(res, 200, { ok: true, replayed: replayed123, stillFailing: stillFailing123, remaining: store123.length });
  }
  if (p === '/api/stripe/checkout' && req.method === 'POST') {
    if (checkoutCreateBlocked(req)) return send(res, 429, { error: 'too many checkout attempts — try again in a few minutes' }); // v101 (M20)
    const b = await readBody(req);
    if (user && b) stashPendingSource(user, b.source); // v24 A5: campaign code rides the join call, lands at activation
    // Membership plans (added 2026-10-21): the plan key is validated
    // server-side FIRST, so an unknown plan is always a clean 400 and the
    // price only ever comes from the fixed MEMBERSHIP_PLANS map — a
    // client-sent price id is never read. Membership requires an account.
    if (b.kind === 'yardcare' || b.kind === 'homecare-plus') {
      if (!user) return send(res, 401, { error: 'login required' });
      if (!['customer', 'admin'].includes(user.role)) return send(res, 403, { error: 'not allowed' });
      const plan = MEMBERSHIP_PLANS[b.plan];
      if (!plan || plan.kind !== b.kind) return send(res, 400, { error: 'unknown membership plan' });
      if (!cleanText(user.serviceAddress, 300)) return send(res, 400, { error: 'service address required', code: 'ADDRESS_REQUIRED' });
      if (membershipPlanOf(user).status === 'active') return send(res, 400, { error: 'you already have an active membership plan' });
      if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet — the Team will confirm your booking for now' });
      try {
        const s = await createCheckoutSession(b.kind, user, { plan: plan.key, lang: b.lang });
        return send(res, 200, { url: s.url, plan: plan.key });
      } catch (e) { console.error('stripe checkout failed', e.message); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
    }
    if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet — the Team will confirm your booking for now' });
    // 'estimate-hold' is public like invoice payments: the request id in
    // the body identifies the request, no login needed. Every other kind
    // still requires a logged-in user.
    if (b.kind !== 'estimate-hold' && !user) return send(res, 401, { error: 'login required' });
    try {
      if (b.kind === 'homecare') {
        if (!['customer', 'admin'].includes(user.role)) return send(res, 403, { error: 'not allowed' });
        if (user.homeCareStatus === 'active') return send(res, 400, { error: 'you already have an active HomeCare membership' });
        // v74: the universal free month — an eligible account's join
        // starts as a 30-day trial; an account that already used its
        // free month (or ever held HomeCare) joins at $29 from day one.
        const hcTrial74 = homeCareTrialEligible(user);
        const s = await createCheckoutSession('homecare', user, { trialDays: hcTrial74 ? INVITE_TRIAL_DAYS : 0, lang: b.lang });
        return send(res, 200, { url: s.url, trial: hcTrial74 });
      }
      if (b.kind === 'estimate' || b.kind === 'member-estimate') {
        const r = db.requests.find(x => x.id === b.requestId);
        if (!r) return send(res, 404, { error: 'request not found' });
        const owns = user.role === 'admin' || (user.role === 'customer' && r.customerId === user.id);
        if (!owns) return send(res, 403, { error: 'not allowed' });
        if (!r.estimate || !(r.estimate.bookingDue > 0)) return send(res, 400, { error: 'this request has nothing due to book' });
        if (r.estimatePaid) return send(res, 400, { error: 'already paid' });
        // $50 member estimate: only for ACTIVE members of any plan (HomeCare,
        // HomeCare Plus, Yard Care), and only when the amount due really is
        // the $50 member rate — otherwise use the normal pay button.
        let amountCents, kind = 'estimate', label = 'In-person estimate payment — request ' + r.id + ' — General Handyman Solutions';
        if (b.kind === 'member-estimate') {
          const payPlan = membershipPlanOf(user);
          if (!(user.homeCareStatus === 'active' || (payPlan.planKey && payPlan.status === 'active'))) return send(res, 403, { error: 'the $50 member estimate is only for active members' });
          if (Math.abs(r.estimate.bookingDue - 50) > 0.01) return send(res, 400, { error: 'use the normal pay button for this amount' });
          amountCents = 5000; kind = 'member-estimate'; label = 'Member estimate — $50 — request ' + r.id;
        } else {
          amountCents = Math.round(r.estimate.bookingDue * 100);
        }
        // Optional tip (added 2026-10-19): integer cents, never negative,
        // capped at 100% of the amount due.
        let tipCents = Math.round(Number(b.tipCents) || 0);
        if (tipCents < 0) tipCents = 0;
        if (tipCents > amountCents) tipCents = amountCents;
        const s = await createCheckoutSession(kind, user, { amountCents, tipCents: tipCents, requestId: r.id, label, lang: b.lang, successUrl: estimatePageLink(r) + '?paid=1&session_id={CHECKOUT_SESSION_ID}', cancelUrl: estimatePageLink(r) + '?cancelled=1' });
        r.estimatePaySessionId = s.id; // v80.21: the estimate page verifies THIS session on its ?paid=1 return
        save();
        return send(res, 200, { url: s.url, amount: (amountCents + tipCents) / 100, tip: tipCents / 100 });
      }
      if (b.kind === 'estimate-hold') {
        // Authorization hold for the in-person estimate fee. The amount
        // ALWAYS comes from the request server-side (estimateDue: $75
        // regular / $50 member) — the client can never name a price.
        const r = db.requests.find(x => x.id === b.requestId);
        if (!r) return send(res, 404, { error: 'request not found' });
        if (user && user.role === 'customer' && r.customerId && r.customerId !== user.id) return send(res, 403, { error: 'not allowed' });
        if (r.estimateType !== 'inperson') return send(res, 400, { error: 'holds only apply to in-person estimates (photo estimates are free)' });
        const amountCents = Math.round((Number(r.estimateDue) || 0) * 100);
        if (!(amountCents > 0)) return send(res, 400, { error: 'this request has no estimate fee to authorize (free estimate or already covered)' });
        if (requestHolds(r).some(h => h.key === 'visit' && h.status === 'authorized')) return send(res, 400, { error: 'an authorization hold is already active on this request' });
        // v80.21: the hold returns to the estimate page ONLY when an
        // estimate exists to land on (a visit hold precedes it — the
        // page would 404); otherwise the personalized success page
        // carries the hold detail (successDetailFor 'hold').
        const holdRet = r.estimate ? { successUrl: estimatePageLink(r) + '?hold=1&session_id={CHECKOUT_SESSION_ID}', cancelUrl: estimatePageLink(r) + '?cancelled=1' } : {};
        const s = await createCheckoutSession('estimate-hold', { id: r.customerId || '', email: r.customerEmail || '' }, Object.assign({ amountCents, requestId: r.id, holdKey: 'visit', label: 'In-person estimate — authorization hold (request ' + r.id + ') — General Handyman Solutions', lang: b.lang }, holdRet));
        // v101 (BAJA-9): the return pointer is FIRST-writer-wins — a
        // later public hold session cannot strand the real hold's
        // return-filing by overwriting lastHoldSessionId. (The webhook
        // files holds independently either way.)
        if (!r.lastHoldSessionId) r.lastHoldSessionId = s.id; // v80.21: the estimate page files THIS hold on its ?hold=1 return
        else audit(null, 'estimate.hold_pointer_kept', r.id, 'a new public hold session did not move the return pointer');
        save();
        return send(res, 200, { url: s.url, amount: amountCents / 100, hold: true });
      }
      return send(res, 400, { error: 'unknown checkout kind' });
    } catch (e) { console.error('stripe checkout failed', e.message); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
  }
  // ---------- Inline "New HomeCare member" card flow (added 2026-10-19) ----------
  // The member types their card right in the signup form (Stripe Elements keeps
  // the number off our servers). Step 1 creates an incomplete $29/mo
  // subscription and returns the PaymentIntent client secret; the app confirms
  // the card with Stripe.js; step 2 verifies the charge and activates the
  // membership synchronously. The invoice.payment_succeeded webhook stays as
  // backup (activateHomeCare is idempotent).
  if (p === '/api/stripe/homecare-subscribe' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    const b = await readBody(req);
    stashPendingSource(user, b && b.source); // v24 A5
    if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet — the Team will confirm your booking for now' });
    if (!['customer', 'admin'].includes(user.role)) return send(res, 403, { error: 'not allowed' });
    if (user.homeCareStatus === 'active') return send(res, 400, { error: 'you already have an active HomeCare membership' });
    try {
      const r = await createInlineSubscription(user, MEMBERSHIP_PLANS.homecare);
      return send(res, 200, r);
    } catch (e) { console.error('homecare subscribe failed', e.message); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
  }
  if (p === '/api/stripe/homecare-confirm' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    if (user.homeCareStatus === 'active') return send(res, 200, { active: true });
    if (!stripeReady() || !user.stripeSubscriptionId) return send(res, 400, { error: 'no pending membership found' });
    try {
      const chk = await inlineSubscriptionPaid(user);
      // v80.7 fix #9 (audit #9): the confirmed subscription must BE a
      // HomeCare subscription — a live YARD subscription passed the old
      // paid-only check and activated HomeCare free. Mirror the plan
      // check membership-confirm already does.
      if (!chk.plan || chk.plan.key !== 'homecare') return send(res, 400, { error: 'the paid subscription is not a HomeCare plan' });
      if (!chk.paid) return send(res, 200, { active: false });
      const wasTrial74 = !!(chk.sub && chk.sub.status === 'trialing');
      if (wasTrial74) user.inviteFreeMonthUsed = true; // v74: the trial activation spends the account's one free month
      activateHomeCare(user, true);
      // v80.11: a NON-trial confirm means a real charge just landed —
      // a referred member's bounty may be due (a trial start is not).
      // v80.12: stamp the first real charge at the same moment.
      if (!wasTrial74) { stampFirstRealCharge(user); maybeAwardMembershipBounty(user, 'homecare'); maybeAwardCustomerReferralCredit(user, 'homecare'); }
      return send(res, 200, { active: true, trial: wasTrial74 });
    } catch (e) { console.error('homecare confirm failed', e.message); return send(res, 502, { error: 'could not verify the payment — if you were charged, the Team will activate your membership shortly' }); }
  }
  // ---------- Inline one-submit join: Yard Care / HomeCare Plus ----------
  // Same machinery as the HomeCare inline flow above, generalized by plan:
  // the plan key is validated against the server-side MEMBERSHIP_PLANS map
  // (the price only ever comes from the map), the service-address rule for
  // yard/plus plans is enforced BEFORE any Stripe call, and one active
  // membership per customer is refused. Activation at confirm goes through
  // activateMembershipPlan — the same helper the webhook lifecycle uses —
  // so the synchronous activation and the backup webhook agree exactly.
  if (p === '/api/stripe/membership-subscribe' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    const b = await readBody(req);
    stashPendingSource(user, b.source); // v24 A5
    const plan = MEMBERSHIP_PLANS[b.plan];
    if (!plan || plan.key === 'homecare') return send(res, 400, { error: 'unknown membership plan' });
    if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet — the Team will confirm your booking for now' });
    if (!['customer', 'admin'].includes(user.role)) return send(res, 403, { error: 'not allowed' });
    if (membershipPlanOf(user).status === 'active') return send(res, 400, { error: 'you already have an active membership plan' });
    if (!cleanText(user.serviceAddress, 300)) return send(res, 400, { error: 'service address required', code: 'ADDRESS_REQUIRED' });
    try {
      const r = await createInlineSubscription(user, plan);
      return send(res, 200, { clientSecret: r.clientSecret, subscriptionId: r.subscriptionId, plan: plan.key, mode: r.mode || 'payment' });
    } catch (e) { console.error('membership subscribe failed', e.message); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
  }
  if (p === '/api/stripe/membership-confirm' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    const b = await readBody(req);
    const current = membershipPlanOf(user);
    if (current.status === 'active' && current.planKey && current.planKey !== 'homecare' && (!b.plan || current.planKey === b.plan)) return send(res, 200, { active: true, plan: current.planKey });
    if (!stripeReady() || !user.stripeSubscriptionId) return send(res, 400, { error: 'no pending membership found' });
    try {
      const chk = await inlineSubscriptionPaid(user);
      if (!chk.plan || chk.plan.key === 'homecare') return send(res, 400, { error: 'unknown membership plan' });
      if (b.plan && b.plan !== chk.plan.key) return send(res, 400, { error: 'plan mismatch' });
      if (!chk.paid) return send(res, 200, { active: false });
      activateMembershipPlan(user, chk.plan.key, { subscriptionId: chk.sub.id, first: true });
      stampFirstRealCharge(user); maybeAwardMembershipBounty(user, chk.plan.key); maybeAwardCustomerReferralCredit(user, chk.plan.key); // v80.11: chk.paid = a real charge just landed (Plus/Yard charge at join); v80.12: + the first-charge stamp
      return send(res, 200, { active: true, plan: chk.plan.key });
    } catch (e) { console.error('membership confirm failed', e.message); return send(res, 502, { error: 'could not verify the payment — if you were charged, the Team will activate your membership shortly' }); }
  }
  // ---------- v80 A-7 PLUMBING ONLY: recoverable guest carts ----------
  // The v78 guest cart is BORN recoverable: when a guest reaches the
  // checkout with an email (or an account checks out with items), the
  // server keeps a snapshot keyed by a one-time recovery token (only
  // its SHA-256 is stored) so the SAME cart can be rehydrated later —
  // in the account ("you left items in your cart", in-app only) or via
  // the restore link shape /#cart-recover=<token>. Expiry ~30 days.
  // *** NOTHING IS SENT FROM HERE: no email, no SMS, no push, no cron,
  // no timers. Gabriel's STOP TOTAL stands — the send is a separate
  // decision he has not made. This block must never call a mail or
  // automation function. ***
  if (p === '/api/cart/save-recovery' && req.method === 'POST') {
    const b = await readBody(req);
    const email = (user && user.role === 'customer' && user.email) ? user.email : cleanText(b.email, 160).toLowerCase();
    if (!/.+@.+\..+/.test(email || '')) return send(res, 400, { error: 'a valid email is required to save the cart' });
    const snap = recoverySnapshot(b.items);
    if (!snap) return send(res, 400, { error: 'cart has an item we could not price' });
    // v101 (BAJA-8): REPLACING a saved cart requires its current recovery
    // token (or being signed in as that email's account). A first save
    // stays open; knowing someone's email alone no longer wipes/rotates
    // their saved cart.
    const existingRec = recoverableCartsOf().find(x => x.email === email && !x.consumedAt);
    const isOwner = !!(user && user.role === 'customer' && (user.email || '').toLowerCase() === email);
    if (existingRec && !isOwner) {
      const presented = String(b.recoveryToken || '');
      if (!presented || sha256hex(presented) !== existingRec.tokenHash) return send(res, 403, { error: 'replacing a saved cart requires its recovery token' });
    }
    const out = upsertRecoverableCart(email, snap);
    if (!out) return send(res, 400, { error: 'could not save the cart' });
    return send(res, 200, { ok: true, token: out.token, restorePath: '/#cart-recover=' + out.token, expiresAt: out.rec.expiresAt });
  }
  const recoveryGetMatch = p.match(/^\/api\/cart\/recovery\/([\w-]+)$/);
  if (recoveryGetMatch && req.method === 'GET') {
    const rec = recoverableCartsOf().find(x => x.tokenHash === sha256hex(recoveryGetMatch[1]));
    if (!rec || rec.consumedAt || new Date(rec.expiresAt).getTime() < Date.now()) return send(res, 404, { error: 'this cart link is no longer available' });
    return send(res, 200, { email: rec.email, items: rec.items, updatedAt: rec.updatedAt });
  }
  if (p === '/api/me/recoverable-cart' && req.method === 'GET') {
    if (!user) return send(res, 401, { error: 'login required' });
    if (user.role !== 'customer') return send(res, 200, { cart: null });
    const rec = recoverableCartsOf().filter(x => x.email === (user.email || '').toLowerCase() && !x.consumedAt && new Date(x.expiresAt).getTime() >= Date.now()).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0];
    return send(res, 200, { cart: rec ? { items: rec.items, updatedAt: rec.updatedAt, expiresAt: rec.expiresAt } : null });
  }
  // ---------- v78: guest cart + EMBEDDED checkout (Payment Element) ----------
  // Gabriel's Amazon model (2026-10-25): the customer fills a cart as a
  // GUEST, and the account is created at the END, inside this checkout —
  // it never blocks the purchase. The card is typed on OUR themed page
  // (Stripe Payment Element); nobody is redirected to a hosted page.
  // P0-4: NO order exists until Stripe verifies the payment — this
  // handler only (a) resolves/creates the account, (b) optionally starts
  // the HomeCare subscription (its own verified rails), and (c) creates
  // a PaymentIntent against a server-priced pending checkout. The order
  // is created by settleCartCheckout at confirm/webhook time.
  if (p === '/api/cart/quote' && req.method === 'POST') {
    const b = await readBody(req);
    // Display pricing only. Membership = the Stripe-verified state on
    // the account record (homeCareStatus is set exclusively by verified
    // activation paths) — by session, or by the email the visitor typed
    // (the same display-grade lookup the public cart page uses). The
    // CHARGED amount is always re-derived at checkout from the account
    // verified with its password, so a typed email can never discount
    // a charge by itself.
    let member = !!user && user.role === 'customer' && user.homeCareStatus === 'active';
    if (!member && b.email) {
      const cu = db.users.find(x => x.role === 'customer' && (x.email || '').toLowerCase() === cleanText(b.email, 160).toLowerCase());
      if (cu && cu.homeCareStatus === 'active') member = true;
    }
    const t = serverCartTotals(b.items, member);
    if (!t) return send(res, 400, { error: 'cart has an item we could not price' });
    return send(res, 200, { member, lines: t.lines, totals: { list: t.list, member: t.member, due: t.due } });
  }
  if (p === '/api/cart/checkout' && req.method === 'POST') {
    if (checkoutCreateBlocked(req)) return send(res, 429, { error: 'too many checkout attempts — try again in a few minutes' }); // v101 (M20)
    const b = await readBody(req);
    // Graceful degradation (brief): without Stripe there is nothing to
    // verify a payment against, so the checkout stops HERE — no
    // account, no pending checkout, no order — with the house message.
    if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet — the Team will confirm your booking for now' });
    // v78 refine: an EMPTY cart stops here too — BEFORE any account is
    // resolved or created — so merely reaching checkout with no items
    // can never leave an orphaned account behind.
    if (!Array.isArray(b.items) || !b.items.length) return send(res, 400, { error: 'your cart is empty — add a service first' });
    // --- account resolution (Gabriel: the account step lives at the END) ---
    let u = user;
    let setCookie = '';
    if (!u) {
      const email = cleanText(b.email, 160).toLowerCase();
      if (!/.+@.+\..+/.test(email)) return send(res, 400, { error: 'valid email required' });
      const existing = db.users.find(x => (x.email || '').toLowerCase() === email);
      if (existing) {
        // The email has an account: the password IS the inline login.
        // Same throttle as /api/login, so this is never a guessing oracle.
        const blocked = loginBlockedSecs(req, email);
        if (blocked > 0) return send(res, 429, { error: 'too many failed attempts — try again in ' + Math.ceil(blocked / 60) + ' minute(s)' });
        let pwOk = false;
        try { pwOk = !!existing.pw && checkPw(String(b.password || ''), existing.pw); } catch (e) { pwOk = false; }
        if (!pwOk) { noteLoginFailure(req, email); return send(res, 409, { error: 'That email already has an account — enter your account password to continue.', code: 'ACCOUNT_EXISTS' }); }
        u = existing;
      } else {
        const name = cleanText(b.name, 80);
        if (!name) return send(res, 400, { error: 'name required' });
        if (!b.password || String(b.password).length < 8) return send(res, 400, { error: 'password must be at least 8 characters' });
        const hf = homeFieldsFrom(Object.assign({}, b, { homeNotes: b.notes || b.homeNotes || '' }));
        u = { id: id('USR'), name, email, phone: cleanText(b.phone, 40), serviceAddress: cleanText(b.address, 300), zipCode: hf.zipCode, homeType: hf.homeType, yardSize: hf.yardSize, homeNotes: hf.homeNotes, startPreference: cleanStartPreference(b.startPreference), role: 'customer', status: 'active', skills: [], vehicle: '', profile: {}, tradeSkills: {}, availability: null, pw: hashPw(String(b.password)), createdAt: new Date().toISOString() };
        db.users.push(u);
        claimOrphanRecords(u); // v80 P1-1: an account born at checkout claims the guest history under its email too
        save();
      }
      setCookie = sessionCookie(newSession(u), req);
    }
    stampUserSource(u, b); // v79 P0-7
    if (!u.lang && cleanLang(b.lang)) u.lang = b.lang; // v80.19: an account born/healed at checkout keeps the language it checked out in
    if (!['customer', 'admin'].includes(u.role)) return send(res, 400, { error: 'this account cannot check out as a customer' });
    const cookieHdr = setCookie ? { 'Set-Cookie': setCookie } : {};
    // The cart is priced BEFORE anything is created — a line the
    // catalog cannot price stops the whole checkout (never a guess).
    if (!serverCartTotals(b.items, u.homeCareStatus === 'active')) return send(res, 400, { error: 'cart has an item we could not price' });
    // v80 A-7: reaching checkout with an account/email + items makes
    // the cart recoverable server-side (snapshot only — nothing sent).
    { const snap80 = recoverySnapshot(b.items); if (snap80) upsertRecoverableCart(u.email, snap80); }
    // --- optional membership (v77 pattern): HomeCare only, default none ---
    // v80.2: an account that ALREADY carries an active HomeCare
    // membership — pre-existing, or activated server-side by an
    // earlier attempt whose deposit step then failed (the v80.1
    // acceptance dead-end) — is STATE, not an error: any live
    // subscription is mirrored into the local state first, and the
    // flow then falls through to the pay step below at MEMBER totals
    // so the customer can always finish paying the deposit. Exactly
    // one membership ever exists: createInlineSubscription reuses a
    // live subscription instead of stacking a second one.
    let memberByState802 = false;
    if (b.step === 'join') {
      if (u.homeCareStatus !== 'active') await syncInlineMembershipState(u);
      if (u.homeCareStatus === 'active') {
        memberByState802 = true;
      } else {
        try {
          const sub = await createInlineSubscription(u, MEMBERSHIP_PLANS.homecare);
          const mt = serverCartTotals(b.items, true);
          const splitJoin115 = dueSplitForItems(b.items, Math.round(mt.member * 100)); // v115: the join preview obeys the same full-charge law
          return send(res, 200, { step: 'join', mode: sub.mode || 'payment', clientSecret: sub.clientSecret, subscriptionId: sub.subscriptionId, user: pubUser(u), totals: { list: mt.list, member: mt.member, due: mt.member, deposit: splitJoin115.depositCents / 100, balance: splitJoin115.balanceCents / 100 } }, cookieHdr);
        } catch (e) { console.error('cart checkout join failed', e.message); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
      }
    }
    // --- step 'pay': pending checkout + PaymentIntent (NO order yet) ---
    const isMem = u.homeCareStatus === 'active';
    const t = serverCartTotals(b.items, isMem);
    if (!t) return send(res, 400, { error: 'cart has an item we could not price' });
    const names = {};
    for (const raw of (Array.isArray(b.items) ? b.items : [])) { const sid = cleanText(raw && raw.serviceId, 60); if (sid) names[sid] = cleanText(raw && raw.name, 80); }
    const pc = {
      id: id('CCK'), userId: u.id, pi: '', requestId: '',
      customerName: u.name, customerEmail: u.email, customerPhone: u.phone || cleanText(b.phone, 40),
      address: cleanText(b.address, 300), city: cleanText(b.city, 80), when: cleanText(b.when, 200), notes: cleanText(b.notes, 600),
      isMember: isMem, payFull: itemsPayFull(b.items), joinedMembership: (!!b.joinedMembership || memberByState802) && isMem, source: u.source || null,
      items: t.lines.map(l => ({ serviceId: l.serviceId, name: names[l.serviceId] || l.serviceId, qty: l.qty, unitPrice: isMem ? l.unitMember : l.unitList, extras: l.extras })),
      totals: { list: t.list, member: t.member, due: t.due, deposit: dueSplitForItems(b.items, Math.round(t.due * 100)).depositCents / 100, balance: dueSplitForItems(b.items, Math.round(t.due * 100)).balanceCents / 100 },
      createdAt: new Date().toISOString()
    };
    // v78 refine (Gabriel 21:57 — the cart is editable AT the checkout):
    // this new pending checkout SUPERSEDES the user's earlier unsettled
    // ones, and their PaymentIntents are canceled at Stripe so the
    // stale intent can never be charged. A PI that already succeeded
    // cannot be canceled — that snapshot stays settleable ON PURPOSE:
    // the customer did pay it, so the verified path must still create
    // its order. Settled snapshots (requestId set) are never touched.
    for (const old of cartCheckoutsOf()) {
      if (old.userId !== u.id || old.requestId || old.superseded) continue;
      if (old.hostedSessionId) { // v80.1: a hosted snapshot is superseded by EXPIRING its session (a completed one stays settleable, same doctrine)
        try { const ex = await stripeApi('/checkout/sessions/' + encodeURIComponent(old.hostedSessionId) + '/expire', {}); if (ex && ex.status === 'expired') { old.superseded = true; continue; } } catch (e) { /* already complete: stays settleable */ }
      }
      if (!old.pi) { old.superseded = true; continue; }
      try { const cxl = await stripeApi('/payment_intents/' + old.pi + '/cancel', {}); if (cxl && cxl.status === 'canceled') old.superseded = true; } catch (e) { /* un-cancelable (already succeeded): stays settleable */ }
    }
    cartCheckoutsOf().push(pc);
    save();
    try {
      const params = {
        amount: String(dueSplitForItems(b.items, Math.round(t.due * 100)).depositCents),
        currency: 'usd',
        description: itemsPayFull(b.items) ? 'Cart order — paid in full — General Handyman Solutions' : 'Cart order — booking deposit — General Handyman Solutions',
        'metadata[checkoutId]': pc.id, 'metadata[kind]': 'cart-checkout', 'metadata[userId]': u.id
      };
      if (u.stripeCustomerId) params.customer = u.stripeCustomerId;
      const pi = await stripeApi('/payment_intents', params);
      pc.pi = pi.id;
      save();
      return send(res, 200, { step: 'pay', checkoutId: pc.id, clientSecret: pi.client_secret, paymentIntentId: pi.id, totals: pc.totals, user: pubUser(u) }, cookieHdr);
    } catch (e) { console.error('cart checkout intent failed', e.message); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
  }
  if (p === '/api/cart/checkout-confirm' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    const b = await readBody(req);
    const pc = cartCheckoutsOf().find(x => x.id === cleanText(b.checkoutId, 40));
    if (!pc) return send(res, 404, { error: 'checkout not found' });
    if (!(user.role === 'admin' || pc.userId === user.id)) return send(res, 403, { error: 'not allowed' });
    if (pc.requestId) return send(res, 200, { ok: true, requestId: pc.requestId, already: true });
    if (pc.superseded) return send(res, 400, { error: 'this checkout was replaced by a newer one — use the latest payment form' });
    if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet' });
    const piId = cleanText(b.paymentIntentId, 160) || pc.pi;
    if (!piId || piId !== pc.pi) return send(res, 400, { error: 'payment does not match this checkout' });
    try {
      const pi = await stripeGet('/payment_intents/' + piId);
      if (!pi || pi.status !== 'succeeded') return send(res, 400, { error: 'the payment has not completed yet' });
      if (!pi.metadata || pi.metadata.checkoutId !== pc.id || pi.metadata.kind !== 'cart-checkout') return send(res, 400, { error: 'payment does not match this checkout' });
      const cents = Math.round(Number(pi.amount_received || pi.amount) || 0);
      if (cents !== dueSplitForItems(pc.items, Math.round(pc.totals.due * 100)).depositCents) return send(res, 400, { error: 'payment amount does not match the booking deposit' });
      const r = settleCartCheckout(pc, pi);
      save();
      return send(res, 200, { ok: true, requestId: r.id });
    } catch (e) { console.error('cart checkout confirm failed', e.message); return send(res, 502, { error: 'could not verify the payment — if your card was charged, the Team will link it to your order shortly' }); }
  }
  // ---------- v80.1: HOSTED escape hatch for the self-serve cart ----------
  // The embedded Payment Element never mounted in real browsers (the
  // v80 phone failure — see V80.1-PARCHE): this door moves the SAME
  // checkout onto a Stripe-hosted page, the rails that already carry
  // real money for Gabriel's cart links. Account resolution, pricing
  // and the pending-checkout snapshot mirror /api/cart/checkout
  // exactly; the only difference is the money rail (a hosted session
  // instead of a PaymentIntent) and the settle entry point
  // (settleHostedCartSession). P0-4 is untouched: NO order exists
  // until a verified settle.
  if (p === '/api/cart/checkout-hosted' && req.method === 'POST') {
    if (checkoutCreateBlocked(req)) return send(res, 429, { error: 'too many checkout attempts — try again in a few minutes' }); // v101 (M20)
    const b = await readBody(req);
    if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet — the Team will confirm your booking for now' });
    if (!Array.isArray(b.items) || !b.items.length) return send(res, 400, { error: 'your cart is empty — add a service first' });
    if (workerSessionBlocked(user)) return send(res, 403, { code: 'WORKER_BLOCKED', error: 'technician sessions cannot check out' }); // v79 P0-2 family
    // --- account resolution — identical to /api/cart/checkout ---
    let u = user;
    let setCookie = '';
    if (!u) {
      const email = cleanText(b.email, 160).toLowerCase();
      if (!/.+@.+\..+/.test(email)) return send(res, 400, { error: 'valid email required' });
      const existing = db.users.find(x => (x.email || '').toLowerCase() === email);
      if (existing) {
        const blocked = loginBlockedSecs(req, email);
        if (blocked > 0) return send(res, 429, { error: 'too many failed attempts — try again in ' + Math.ceil(blocked / 60) + ' minute(s)' });
        let pwOk = false;
        try { pwOk = !!existing.pw && checkPw(String(b.password || ''), existing.pw); } catch (e) { pwOk = false; }
        if (!pwOk) { noteLoginFailure(req, email); return send(res, 409, { error: 'That email already has an account — enter your account password to continue.', code: 'ACCOUNT_EXISTS' }); }
        u = existing;
      } else {
        const name = cleanText(b.name, 80);
        if (!name) return send(res, 400, { error: 'name required' });
        if (!b.password || String(b.password).length < 8) return send(res, 400, { error: 'password must be at least 8 characters' });
        const hf = homeFieldsFrom(Object.assign({}, b, { homeNotes: b.notes || b.homeNotes || '' }));
        u = { id: id('USR'), name, email, phone: cleanText(b.phone, 40), serviceAddress: cleanText(b.address, 300), zipCode: hf.zipCode, homeType: hf.homeType, yardSize: hf.yardSize, homeNotes: hf.homeNotes, startPreference: cleanStartPreference(b.startPreference), role: 'customer', status: 'active', skills: [], vehicle: '', profile: {}, tradeSkills: {}, availability: null, pw: hashPw(String(b.password)), createdAt: new Date().toISOString() };
        db.users.push(u);
        claimOrphanRecords(u); // v80 P1-1 parity: an account born at checkout claims the guest history under its email
        save();
      }
      setCookie = sessionCookie(newSession(u), req);
    }
    stampUserSource(u, b); // v79 P0-7
    if (!u.lang && cleanLang(b.lang)) u.lang = b.lang; // v80.19: an account born/healed at checkout keeps the language it checked out in
    if (!['customer', 'admin'].includes(u.role)) return send(res, 400, { error: 'this account cannot check out as a customer' });
    const cookieHdr = setCookie ? { 'Set-Cookie': setCookie } : {};
    if (!serverCartTotals(b.items, u.homeCareStatus === 'active')) return send(res, 400, { error: 'cart has an item we could not price' });
    { const snap80 = recoverySnapshot(b.items); if (snap80) upsertRecoverableCart(u.email, snap80); } // v80 A-7 parity
    // v80.2: same doctrine as the embedded rail — an already-active
    // membership (pre-existing, or left half-applied by a failed
    // embedded attempt) turns a join request into the PLAIN deposit
    // session at member totals. Never a terminal error, never a
    // second join: any live subscription is mirrored locally first.
    if (b.step === 'join' && u.homeCareStatus !== 'active') await syncInlineMembershipState(u);
    const joinOn = b.step === 'join' && u.homeCareStatus !== 'active';
    const joinedByStateH = b.step === 'join' && u.homeCareStatus === 'active';
    // Pricing parity with the embedded path: a JOIN prices the order
    // at MEMBER totals because the membership activates inside the
    // same session (v70 design); a plain pay uses the account's
    // verified member state. Amounts are always server-derived.
    const isMem = joinOn ? true : u.homeCareStatus === 'active';
    const t = serverCartTotals(b.items, isMem);
    if (!t) return send(res, 400, { error: 'cart has an item we could not price' });
    const names = {};
    for (const raw of (Array.isArray(b.items) ? b.items : [])) { const sid = cleanText(raw && raw.serviceId, 60); if (sid) names[sid] = cleanText(raw && raw.name, 80); }
    const splitH = dueSplitForItems(b.items, Math.round(t.due * 100)); // v115: the full split when a payFull service rides
    const labelH115 = itemsPayFull(b.items) ? 'Cart order — paid in full — General Handyman Solutions' : 'Cart order — booking deposit — General Handyman Solutions';
    const pc = {
      id: id('CCK'), userId: u.id, pi: '', requestId: '',
      customerName: u.name, customerEmail: u.email, customerPhone: u.phone || cleanText(b.phone, 40),
      address: cleanText(b.address, 300), city: cleanText(b.city, 80), when: cleanText(b.when, 200), notes: cleanText(b.notes, 600),
      isMember: isMem, joinedMembership: joinOn ? true : ((!!b.joinedMembership || joinedByStateH) && isMem), source: u.source || null,
      items: t.lines.map(l => ({ serviceId: l.serviceId, name: names[l.serviceId] || l.serviceId, qty: l.qty, unitPrice: isMem ? l.unitMember : l.unitList, extras: l.extras })),
      totals: { list: t.list, member: t.member, due: t.due, deposit: splitH.depositCents / 100, balance: splitH.balanceCents / 100 },
      payFull: itemsPayFull(b.items), hostedKind: joinOn ? 'join' : 'pay', hostedSessionId: '', hostedExpectCents: 0,
      createdAt: new Date().toISOString()
    };
    // Supersede the user's earlier unsettled checkouts — the v78
    // doctrine extended to hosted snapshots: cancel their PIs AND
    // expire their hosted sessions. A payment that already landed
    // cannot be canceled/expired, so its snapshot stays settleable
    // ON PURPOSE (the customer did pay it).
    for (const old of cartCheckoutsOf()) {
      if (old.userId !== u.id || old.requestId || old.superseded) continue;
      if (old.hostedSessionId) {
        try { const ex = await stripeApi('/checkout/sessions/' + encodeURIComponent(old.hostedSessionId) + '/expire', {}); if (ex && ex.status === 'expired') { old.superseded = true; continue; } } catch (e) { /* already complete: stays settleable */ }
      }
      if (!old.pi) { old.superseded = true; continue; }
      try { const cxl = await stripeApi('/payment_intents/' + old.pi + '/cancel', {}); if (cxl && cxl.status === 'canceled') old.superseded = true; } catch (e) { /* un-cancelable (already succeeded): stays settleable */ }
    }
    cartCheckoutsOf().push(pc);
    save();
    try {
      const retOk = appBase() + '/?cartPaid=1&session_id={CHECKOUT_SESSION_ID}#cart';
      const retCancel = appBase() + '/?cartCancelled=1#cart';
      let s;
      if (joinOn) {
        const plan = MEMBERSHIP_PLANS.homecare;
        const trial = homeCareTrialEligible(u); // v74: same eligibility gate as every other join rail
        pc.hostedExpectCents = splitH.depositCents + (trial ? 0 : plan.monthlyCents);
        s = await createCheckoutSession('cart-checkout-join', u, { plan: plan.key, amountCents: splitH.depositCents, checkoutId: pc.id, trialDays: trial ? INVITE_TRIAL_DAYS : 0, lang: b.lang, label: labelH115, successUrl: retOk, cancelUrl: retCancel });
      } else {
        pc.hostedExpectCents = splitH.depositCents;
        s = await createCheckoutSession('cart-checkout-hosted', u, { amountCents: splitH.depositCents, checkoutId: pc.id, lang: b.lang, label: labelH115, successUrl: retOk, cancelUrl: retCancel });
      }
      pc.hostedSessionId = s.id;
      save();
      return send(res, 200, { step: joinOn ? 'join' : 'pay', hosted: true, url: s.url, checkoutId: pc.id, totals: pc.totals, user: pubUser(u) }, cookieHdr);
    } catch (e) { console.error('cart hosted checkout failed', e.message); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
  }
  if (p === '/api/cart/checkout-hosted-confirm' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    const b = await readBody(req);
    const sid = cleanText(b.sessionId, 200);
    if (!sid) return send(res, 400, { error: 'sessionId required' });
    if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet' });
    try {
      const sess = await stripeGet('/checkout/sessions/' + encodeURIComponent(sid));
      const skind = sess && sess.metadata && sess.metadata.kind;
      if (!sess || (skind !== 'cart-checkout-hosted' && skind !== 'cart-checkout-join')) return send(res, 400, { error: 'session is not a cart checkout' });
      const pc = cartCheckoutsOf().find(x => x.id === (sess.metadata && sess.metadata.checkoutId));
      if (!pc) return send(res, 404, { error: 'checkout not found' });
      if (!(user.role === 'admin' || pc.userId === user.id)) return send(res, 403, { error: 'not allowed' });
      if (pc.requestId) return send(res, 200, { ok: true, requestId: pc.requestId, already: true, deposit: pc.totals.deposit, balance: pc.totals.balance, joined: !!pc.joinedMembership });
      if (pc.superseded) return send(res, 400, { error: 'this checkout was replaced by a newer one — use the latest payment form' });
      if (sess.payment_status !== 'paid') return send(res, 400, { error: 'the payment has not completed yet' });
      const r = settleHostedCartSession(pc, sess);
      if (!r) return send(res, 400, { error: 'payment does not match this checkout' });
      save();
      return send(res, 200, { ok: true, requestId: r.id, deposit: pc.totals.deposit, balance: pc.totals.balance, joined: !!pc.joinedMembership });
    } catch (e) { console.error('cart hosted confirm failed', e.message); return send(res, 502, { error: 'could not verify the payment — if your card was charged, the Team will link it to your order shortly' }); }
  }
  // ---------- Menu-order payment (inline, v44 — pay in full) ----------
  // The checkout's payment step: the customer enters their card ONCE in
  // the app (Stripe Elements). If they added HomeCare, the membership is
  // its own Stripe subscription, created and confirmed first through the
  // existing inline membership endpoints (a separate Stripe process, as
  // Gabriel requires) — then this payment is confirmed with the same card.
  // v44: the FULL order total is charged right here (automatic capture) —
  // the old $75 manual-capture authorization hold is gone.
  if (p === '/api/orders/pay' && req.method === 'POST') {
    if (checkoutCreateBlocked(req)) return send(res, 429, { error: 'too many checkout attempts — try again in a few minutes' }); // v101 (M20)
    if (!user) return send(res, 401, { error: 'login required' });
    const b = await readBody(req);
    const r = db.requests.find(x => x.id === b.requestId);
    if (!r) return send(res, 404, { error: 'request not found' });
    if (!(user.role === 'admin' || (user.role === 'customer' && r.customerId === user.id))) return send(res, 403, { error: 'not allowed' });
    if (r.estimateType !== 'menu') return send(res, 400, { error: 'not a menu order' });
    if (r.payment && r.payment.status === 'paid') return send(res, 400, { error: 'this order is already paid in full' });
    // v80.5 GAP-1: a cancelled / refunded order can never be charged
    // again — not its balance, not its total. Clean bilingual refusal.
    if (orderBalanceDead(r)) return send(res, 400, { error: ORDER_DEAD_MSG_BI });
    if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet — the Team will confirm your booking for now' });
    const dueTotal = r.menuOrder && r.menuOrder.totals ? Number(r.menuOrder.totals.due) : 0;
    // v79 PIEZA 8: a DEPOSIT-state order collects ONLY its balance here.
    const amount = (r.payment && r.payment.status === 'deposit') ? Math.round(Number(r.payment.balanceCents) || 0) : Math.round((dueTotal > 0 ? dueTotal : (Number(r.estimateDue) || 0)) * 100);
    if (!(amount > 0)) return send(res, 400, { error: 'nothing to pay on this order' });
    try {
      const params = {
        amount: String(amount),
        currency: 'usd',
        description: 'Menu order ' + r.id + ' — paid in full — General Handyman Solutions',
        'metadata[requestId]': r.id, 'metadata[kind]': 'menu-order'
      };
      if (user.stripeCustomerId) params.customer = user.stripeCustomerId;
      const pi = await stripeApi('/payment_intents', params);
      return send(res, 200, { clientSecret: pi.client_secret, paymentIntentId: pi.id, amount: amount / 100 });
    } catch (e) { console.error('menu order payment failed', e.message); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
  }
  if (p === '/api/orders/pay-confirm' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    const b = await readBody(req);
    const r = db.requests.find(x => x.id === b.requestId);
    if (!r) return send(res, 404, { error: 'request not found' });
    if (!(user.role === 'admin' || (user.role === 'customer' && r.customerId === user.id))) return send(res, 403, { error: 'not allowed' });
    const piId = cleanText(b.paymentIntentId, 160);
    if (!piId) return send(res, 400, { error: 'paymentIntentId required' });
    if (r.payment && r.payment.status === 'paid') {
      // v80.5: a FOREIGN succeeded PI confirming against a settled
      // order is a duplicate charge (a second tab's intent that also
      // captured) — verify it with Stripe and raise the admin alert
      // instead of the old silent ok.
      if (piId !== r.payment.pi && piId !== (r.payment.balancePi || '')) {
        try { const piD = await stripeGet('/payment_intents/' + piId); if (piD && piD.status === 'succeeded' && piD.metadata && piD.metadata.requestId === r.id && piD.metadata.kind === 'menu-order') alertDuplicateBalance('app-confirm', r, linkedCartForRequest(r), piId, Number(piD.amount_received || piD.amount) || 0); } catch (e) { /* the alert is best-effort; the refusal below is the guarantee */ }
      }
      return send(res, 200, { ok: true, already: r.payment.pi === piId });
    }
    if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet' });
    try {
      const pi = await stripeGet('/payment_intents/' + piId);
      if (!pi || pi.status !== 'succeeded') return send(res, 400, { error: 'the payment has not completed yet' });
      if (!pi.metadata || pi.metadata.requestId !== r.id || pi.metadata.kind !== 'menu-order') return send(res, 400, { error: 'payment does not match this order' });
      const cents = Math.round(Number(pi.amount_received || pi.amount) || 0);
      // v80.5 GAP-1: real money just landed on a CANCELLED / refunded
      // order (an intent opened before the cancellation). Refuse the
      // settle and alert the admins — a refund is owed; the books
      // stay exactly as the refund left them.
      if (orderBalanceDead(r)) { alertDuplicateBalance('app-confirm', r, linkedCartForRequest(r), piId, cents); return send(res, 400, { error: ORDER_DEAD_MSG_BI }); }
      if (r.payment && r.payment.status === 'deposit') {
        if (!settleRequestBalance(r, piId, cents)) return send(res, 400, { error: 'payment amount does not match the balance due' });
        save();
        return send(res, 200, { ok: true, balance: true });
      }
      const dueTotal = r.menuOrder && r.menuOrder.totals ? Math.round(Number(r.menuOrder.totals.due) * 100) : 0;
      if (dueTotal > 0 && cents !== dueTotal) return send(res, 400, { error: 'payment amount does not match the order total' });
      recordRequestPayment(r, { pi: piId, amountCents: cents, kind: 'menu-order' });
      save();
      return send(res, 200, { ok: true });
    } catch (e) { console.error('menu order pay-confirm failed', e.message); return send(res, 502, { error: 'could not verify the payment — if your card was charged, the Team will link it to your order shortly' }); }
  }
  // ---------- Order cancellation + refund (admin, v44) ----------
  // Gabriel's rule (2026-10-23): cancel BEFORE a technician is dispatched
  // → full refund. Cancel AFTER dispatch → the customer gets everything
  // back EXCEPT $75, which stays as a non-refundable booking fee. The
  // refund runs over the money that actually landed on this request: the
  // pay-in-full payment (v44) and/or any legacy captured hold. The refund
  // and the kept fee are recorded on the request (r.refund), the request
  // is closed as Cancelled, and unfinished linked jobs are cancelled too.
  const refundMatch = p.match(/^\/api\/requests\/([\w-]+)\/refund$/);
  if (refundMatch && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const r = db.requests.find(x => x.id === refundMatch[1]);
    if (!r) return send(res, 404, { error: 'request not found' });
    // v80.7 fix #4b: a PARTIAL refund (recorded when Stripe died midway)
    // may be retried to finish the job; a completed one may not.
    if (r.refund && Number(r.refund.refundedCents) > 0 && !r.refund.partial) return send(res, 400, { error: 'this order was already refunded' });
    if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet' });
    let sources = [];
    // v79 PIEZA 8: a self-serve DEPOSIT order that later paid its
    // balance holds TWO PIs on the REQUEST (deposit + balance) —
    // refund per payment, never the combined total against one PI.
    if (r.payment && r.payment.balancePi && Number(r.payment.depositCents) > 0) {
      sources.push({ pi: r.payment.pi, cents: Math.round(Number(r.payment.depositCents) || 0), type: 'payment', refundedCents: 0 });
      sources.push({ pi: r.payment.balancePi, cents: Math.round(Number(r.payment.amountCents) || 0) - Math.round(Number(r.payment.depositCents) || 0), type: 'payment', refundedCents: 0 });
    }
    // v62: a cart order's money can sit in TWO payments (40% deposit +
    // 60% balance). Refund over what actually landed, per payment —
    // never the combined total against a single PI.
    const cart62 = r.menuOrder && r.menuOrder.cartId ? cartsOf().find(x => x.id === r.menuOrder.cartId) : null;
    if (cart62 && cart62.payment && cart62.payment.depositPi) {
      sources.push({ pi: cart62.payment.depositPi, cents: Math.round(Number(cart62.payment.depositCents) || 0), type: 'payment', refundedCents: 0 });
      if (cart62.payment.balancePi) sources.push({ pi: cart62.payment.balancePi, cents: Math.round(Number(cart62.payment.balanceCents) || 0), type: 'payment', refundedCents: 0 });
    } else if (r.payment && (r.payment.status === 'paid' || r.payment.status === 'deposit') && r.payment.pi && !r.payment.balancePi) {
      sources.push({ pi: r.payment.pi, cents: Math.round(Number(r.payment.amountCents) || 0), type: 'payment', refundedCents: 0 });
    }
    for (const h of requestHolds(r)) if (h.status === 'captured' && h.pi) sources.push({ pi: h.pi, cents: Math.round(Number(h.capturedCents) || 0), type: 'hold', hold: h, refundedCents: 0 });
    // v80.7 fix #4 (audit #4): the REQUEST legs and the CART legs above
    // can name the SAME payment intents — the deposit landed via the
    // cart link stamps both records, and the balance via /api/orders/pay
    // seals the cart with the same PI. Dedupe by PI: each real payment
    // is refunded at most once and the paid total is never counted
    // twice (was: 4 sources for 2 PIs; the refund died on the second
    // pass over an already-refunded PI and NOTHING was recorded).
    const seenRefundPi = new Set();
    sources = sources.filter(s => { if (!s.pi) return true; if (seenRefundPi.has(s.pi)) return false; seenRefundPi.add(s.pi); return true; });
    // v80.7 fix #4b: on a retry after a midway failure, subtract what
    // the recorded partial refund already returned, per PI.
    const prevRefundLegs = (r.refund && r.refund.partial && Array.isArray(r.refund.legs)) ? r.refund.legs : [];
    const refundedByPi = {};
    let alreadyRefundedCents = 0;
    for (const l of prevRefundLegs) { refundedByPi[l.pi] = (refundedByPi[l.pi] || 0) + (Number(l.refundedCents) || 0); alreadyRefundedCents += Number(l.refundedCents) || 0; }
    for (const s of sources) { s.fullCents = s.cents; s.cents -= Math.min(s.cents, refundedByPi[s.pi] || 0); }
    sources = sources.filter(s => s.cents > 0);
    const paidCents = sources.reduce((s, x) => s + x.cents, 0) + alreadyRefundedCents;
    if (!(paidCents > 0)) return send(res, 400, { error: 'no captured payment to refund on this request' });
    const jobs = db.jobs.filter(j => j.requestId === r.id);
    const dispatched = jobs.some(j => j.assignedWorkerId || j.infoReleased || ['Claimed', 'On my way', 'Arrived', 'Done — photos sent'].includes(j.status));
    const keptCents = dispatched ? Math.min(7500, paidCents) : 0;
    let toRefund = paidCents - keptCents - alreadyRefundedCents;
    const refundIds = (r.refund && Array.isArray(r.refund.refundIds)) ? r.refund.refundIds.slice() : [];
    let refundError = null;
    try {
      for (const s of sources) {
        if (toRefund <= 0) break;
        const amt = Math.min(toRefund, s.cents);
        if (amt <= 0) continue;
        const rf = await stripeApi('/refunds', { payment_intent: s.pi, amount: String(amt) });
        refundIds.push(rf.id);
        s.refundedCents = amt;
        toRefund -= amt;
      }
    } catch (e) { refundError = e; }
    const refundedCents = alreadyRefundedCents + sources.reduce((s, x) => s + (x.refundedCents || 0), 0);
    for (const s of sources) {
      if (s.type === 'payment' && s.refundedCents > 0) { r.payment.refundedCents = (Number(r.payment.refundedCents) || 0) + s.refundedCents; r.payment.status = r.payment.refundedCents >= (Number(r.payment.amountCents) || 0) ? 'refunded' : 'partially_refunded'; }
      if (s.type === 'hold' && s.refundedCents > 0) { s.hold.status = 'refunded'; s.hold.refundedCents = s.refundedCents; s.hold.updatedAt = new Date().toISOString(); }
    }
    // v80.7 fix #4b: the per-leg record rides r.refund on BOTH outcomes,
    // so what actually happened is never lost (see the partial path).
    const legsByPi = {};
    for (const l of prevRefundLegs) legsByPi[l.pi] = { pi: l.pi, type: l.type || 'payment', cents: Number(l.cents) || 0, refundedCents: Number(l.refundedCents) || 0 };
    for (const s of sources) { if (!legsByPi[s.pi]) legsByPi[s.pi] = { pi: s.pi, type: s.type, cents: s.fullCents != null ? s.fullCents : s.cents, refundedCents: 0 }; legsByPi[s.pi].refundedCents += s.refundedCents || 0; }
    if (refundError) {
      // v80.7 fix #4b: Stripe died MIDWAY — record the partial outcome
      // (legs refunded so far stay refunded on the books), do NOT cancel
      // the order, and let a retry finish only what is outstanding.
      r.refund = { refundIds, refundedCents, keptFeeCents: keptCents, dispatched, partial: true, error: refundError.message, legs: Object.values(legsByPi), at: new Date().toISOString(), by: user.id };
      audit(user, 'request.refund_partial', r.id, 'refunded ' + usd(refundedCents / 100) + ' so far · Stripe error: ' + refundError.message);
      notifyAdmins('payment', 'Order ' + r.id + ' refund FAILED midway — ' + usd(refundedCents / 100) + ' refunded so far. Retry the refund from the panel to finish it.');
      save();
      console.error('refund failed midway', refundError.message);
      return send(res, 502, { error: 'Stripe refund failed: ' + refundError.message, refundedSoFar: refundIds, partial: true });
    }
    r.refund = { refundIds, refundedCents, keptFeeCents: keptCents, dispatched, legs: Object.values(legsByPi), at: new Date().toISOString(), by: user.id };
    r.status = 'Cancelled';
    // v80.5 GAP-1: DISARM the linked cart in the same operation — its
    // public link must stop offering (and charging) the balance the
    // moment the order dies. Live Stripe sessions for the old amount
    // are expired too; a session that still completes lands in the
    // duplicate-alert path, never in the books.
    const linkedCart805 = cart62 || linkedCartForRequest(r);
    if (linkedCart805) { await expireCartSessions(linkedCart805); disarmCartBalance(linkedCart805, 'order-refunded'); }
    jobs.forEach(j => { if (j.status !== 'Done — photos sent' && j.status !== 'Cancelled') { const prevJ = j.status; j.status = 'Cancelled'; delete j.liveLoc; noteJobStatusChange(j, prevJ); } });
    r.messages = r.messages || [];
    r.messages.push({ from: 'team', name: 'General Handyman Solutions Team', text: 'This order was cancelled by the Team. Refund: ' + usd(refundedCents / 100) + ' back to your card.' + (keptCents > 0 ? ' A ' + usd(keptCents / 100) + ' booking fee was kept because a technician had already been dispatched.' : ''), at: new Date().toISOString() });
    if (r.customerId) notify(r.customerId, 'payment', 'Order ' + r.id + ' cancelled — refund of ' + usd(refundedCents / 100) + ' issued' + (keptCents > 0 ? ' (' + usd(keptCents / 100) + ' booking fee kept — already dispatched)' : '') + '.', '#req=' + r.id);
    notifyAdmins('payment', 'Order ' + r.id + ' CANCELLED + refunded ' + usd(refundedCents / 100) + (keptCents > 0 ? ' (kept ' + usd(keptCents / 100) + ' booking fee — was dispatched)' : ' (full refund — not dispatched)') + '.');
    audit(user, 'request.refund', r.id, 'refunded ' + usd(refundedCents / 100) + (keptCents > 0 ? ' · kept ' + usd(keptCents / 100) : '') + (dispatched ? ' · dispatched' : ' · not dispatched'));
    recordPayoutReversalsForRefund(r); // v101 (M7)
    save();
    return send(res, 200, { ok: true, refunded: refundedCents / 100, keptFee: keptCents / 100, dispatched });
  }
  // ---------- v45: direct estimate entry, preview, duplicate (admin) ----------
  if (p === '/api/admin/estimates/new' && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const b = await readBody(req);
    const email = cleanText(b.customerEmail, 160).toLowerCase();
    if (!cleanText(b.customerName, 80) && !email) return send(res, 400, { error: 'add at least the customer name or email so the estimate can be sent' });
    const cust = email ? db.users.find(u => u.role === 'customer' && (u.email || '').toLowerCase() === email) : null;
    const r = { id: linkId('GHS'), customerId: cust ? cust.id : '', customerName: cleanText(b.customerName, 80) || (cust ? cust.name : ''), customerEmail: email, customerPhone: cleanText(b.customerPhone, 40) || (cust ? (cust.phone || '') : ''), service: cleanText(b.service, 120) || 'Estimate', description: cleanText(b.description, 1000) || 'Estimate prepared by the Team.', city: cleanText(b.city, 80), address: cleanText(b.address, 300), when: cleanText(b.when, 200), estimateType: 'inperson', membership: 'none', estimateDue: 0, status: 'New', quote: null, quoteNote: '', estimate: null, photos: [], messages: [{ from: 'team', name: 'General Handyman Solutions Team', text: 'Estimate started by the Team — add the lines (menu, labor, materials), preview it as the customer, then send.', at: new Date().toISOString() }], createdAt: new Date().toISOString() };
    db.requests.unshift(r);
    audit(user, 'estimate.new', r.id, (r.customerName || r.customerEmail || '') + ' · ' + (r.service || ''));
    save();
    return send(res, 201, { request: r });
  }
  if (p === '/api/admin/estimates/preview' && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const b = await readBody(req);
    const base = (b.requestId && db.requests.find(x => x.id === b.requestId)) || {};
    const tmpR = Object.assign({}, base, { id: base.id || 'PREVIEW', customerName: cleanText(b.customerName, 80) || base.customerName || '', customerEmail: cleanText(b.customerEmail, 160) || base.customerEmail || '', service: cleanText(b.service, 120) || base.service || '', city: cleanText(b.city, 80) || base.city || '', description: cleanText(b.description, 1000) || base.description || '', quoteNote: cleanText(b.note, 1000) || '', status: 'Quoted', estimate: normalizeEstimate(b.estimate || {}, base.estimateType ? base : null) });
    if (!tmpR.estimate.validUntil) tmpR.estimate.validUntil = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    return send(res, 200, { html: estimatePageHtml(tmpR, null, b.lang === 'es' ? 'es' : 'en') });
  }
  const dupEstMatch = p.match(/^\/api\/requests\/([\w-]+)\/duplicate-estimate$/);
  if (dupEstMatch && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const srcR = db.requests.find(x => x.id === dupEstMatch[1]);
    if (!srcR) return send(res, 404, { error: 'request not found' });
    if (!srcR.estimate) return send(res, 400, { error: 'this request has no estimate to duplicate' });
    const estCopy = JSON.parse(JSON.stringify(srcR.estimate));
    estCopy.sentAt = null; estCopy.remindedAt = null; estCopy.validUntil = '';
    const r = { id: linkId('GHS'), customerId: srcR.customerId || '', customerName: srcR.customerName || '', customerEmail: srcR.customerEmail || '', customerPhone: srcR.customerPhone || '', service: srcR.service || '', description: srcR.description || '', city: srcR.city || '', address: srcR.address || '', when: srcR.when || '', estimateType: srcR.estimateType || 'inperson', membership: srcR.membership || 'none', estimateDue: 0, status: 'New', quote: null, quoteNote: srcR.quoteNote || '', estimate: estCopy, photos: [], messages: [{ from: 'team', name: 'General Handyman Solutions Team', text: 'Estimate duplicated from ' + srcR.id + ' — review the lines and the valid-until date, then send.', at: new Date().toISOString() }], createdAt: new Date().toISOString() };
    db.requests.unshift(r);
    audit(user, 'estimate.duplicate', r.id, 'cloned from ' + srcR.id);
    save();
    return send(res, 201, { request: r });
  }
  // ---------- Admin carts (v44) ----------
  if (p === '/api/admin/carts' && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const b = await readBody(req);
    let items;
    try { items = normalizeCartItems(b.items); } catch (e) { return send(res, 400, { error: e.message }); }
    if (!items.length) return send(res, 400, { error: 'add at least one service to the cart' });
    const totals = cartTotals(items);
    if (!(totals.listTotal > 0)) return send(res, 400, { error: 'the cart total must be over $0' });
    const c = { id: linkId('CRT'), items, listTotal: totals.listTotal, memberTotal: totals.memberTotal, note: cleanText(b.note, 500), customerName: cleanText(b.customerName, 80), customerPhone: cleanText(b.customerPhone, 40), customerEmail: cleanText(b.customerEmail, 160).toLowerCase(), lang: b.lang === 'es' ? 'es' : 'en', payFull: b.payFull === true, status: 'open', customer: null, memberApplied: false, payPi: '', payment: null, requestId: '', paidAt: null, createdBy: user.id, createdAt: new Date().toISOString() };
    cartsOf().push(c);
    audit(user, 'cart.create', c.id, items.length + ' item(s) · ' + usd(c.listTotal));
    save();
    return send(res, 201, { cart: publicCart(c) });
  }
  if (p === '/api/admin/carts' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    return send(res, 200, { carts: cartsOf().slice().reverse().map(publicCart) });
  }
  const cartAdminMatch = p.match(/^\/api\/admin\/carts\/([\w-]+)\/cancel$/);
  if (cartAdminMatch && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const c = cartsOf().find(x => x.id === cartAdminMatch[1]);
    if (!c) return send(res, 404, { error: 'cart not found' });
    if (c.status === 'paid') return send(res, 400, { error: 'this cart is already paid — cancel/refund its order ' + (c.requestId || '') + ' instead' });
    c.status = 'cancelled';
    audit(user, 'cart.cancel', c.id, '');
    save();
    return send(res, 200, { cart: publicCart(c) });
  }
  // v108: one-tap MANUAL cart reminder — the rescue panel's button. It
  // fires the EXACT mechanism the 48h sweep uses (sendAutomation
  // 'cart_reminder' with publicCart — same channel, same template), and
  // on a successful send it stamps the SAME c.remindedAt the sweep
  // checks, so a cart rescued by hand never gets a second, automatic
  // reminder (the stamp-sharing rule the invoice reminder already uses).
  // No 48h wait: the tap IS Gabriel's decision. One tap = one send.
  const cartRemindMatch = p.match(/^\/api\/admin\/carts\/([\w-]+)\/remind$/);
  if (cartRemindMatch && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const c = cartsOf().find(x => x.id === cartRemindMatch[1]);
    if (!c) return send(res, 404, { error: 'cart not found' });
    if (c.status !== 'open') return send(res, 400, { error: 'only open carts can be reminded' });
    if (c.payment && Number(c.payment.depositCents) > 0) return send(res, 400, { error: 'this cart already has its deposit — nothing to remind' });
    const email = c.customerEmail || (c.customer && c.customer.email) || '';
    if (!email.includes('@')) return send(res, 400, { error: 'this cart has no customer email on file' });
    const automation = await sendAutomation('cart_reminder', { cart: publicCart(c) });
    if (automation && automation.sent) {
      c.remindedAt = new Date().toISOString();
      c.manualReminderCount = (Number(c.manualReminderCount) || 0) + 1;
      c.lastManualReminderAt = c.remindedAt;
      audit(user, 'cart.reminder', c.id, 'manual one-tap reminder emailed to ' + email);
      save();
    }
    return send(res, 200, { ok: true, sent: !!(automation && automation.sent), automation, cart: publicCart(c) });
  }
  // v110: the rescue panel's TEXT channel — the "Copy text" tap lands
  // here. This endpoint SENDS NOTHING: Gabriel copies the ready text
  // (cartReminderText, in the GET payload) and sends it himself through
  // Google Voice. The tap only STAMPS the cart — manualTextCount +
  // lastManualTextAt + audit — so the panel can show "Texted · date".
  // The stamp is INDEPENDENT of the email channel on purpose: it does
  // NOT set c.remindedAt, so the 48h sweep can still send its one-shot
  // email reminder to a texted cart, and the email flow is untouched.
  const cartRemindTextMatch = p.match(/^\/api\/admin\/carts\/([\w-]+)\/remind-text$/);
  if (cartRemindTextMatch && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const c = cartsOf().find(x => x.id === cartRemindTextMatch[1]);
    if (!c) return send(res, 404, { error: 'cart not found' });
    if (c.status !== 'open') return send(res, 400, { error: 'only open carts can be texted' });
    if (c.payment && Number(c.payment.depositCents) > 0) return send(res, 400, { error: 'this cart already has its deposit — nothing to remind' });
    const phone = c.customerPhone || (c.customer && c.customer.phone) || '';
    if (!phone) return send(res, 400, { error: 'this cart has no customer phone on file' });
    c.manualTextCount = (Number(c.manualTextCount) || 0) + 1;
    c.lastManualTextAt = new Date().toISOString();
    audit(user, 'cart.reminder_text', c.id, 'manual text reminder copied for ' + phone + ' (sent by Gabriel via Google Voice)');
    save();
    return send(res, 200, { ok: true, sent: false, manualTexts: c.manualTextCount, textedAt: c.lastManualTextAt, cart: publicCart(c) });
  }
  // v55: edit an OPEN cart in place — same link, new lines (Gabriel:
  // "make me the opportunity to change the open orders from cart").
  // Lines are validated by the same normalizeCartItems as create and
  // totals are recomputed server-side; paid/cancelled carts are final.
  const cartEditMatch = p.match(/^\/api\/admin\/carts\/([\w-]+)$/);
  if (cartEditMatch && req.method === 'PUT') {
    if (!requireRole(user, ['admin'], res)) return;
    const c = cartsOf().find(x => x.id === cartEditMatch[1]);
    if (!c) return send(res, 404, { error: 'cart not found' });
    if (c.status === 'paid') return send(res, 400, { error: 'this cart is already paid — it can no longer be edited' });
    if (c.status === 'cancelled') return send(res, 400, { error: 'this cart was cancelled — build a new cart instead' });
    const b = await readBody(req);
    let items;
    try { items = normalizeCartItems(b.items); } catch (e) { return send(res, 400, { error: e.message }); }
    if (!items.length) return send(res, 400, { error: 'add at least one service to the cart' });
    const totals = cartTotals(items);
    if (!(totals.listTotal > 0)) return send(res, 400, { error: 'the cart total must be over $0' });
    // SESSION SAFETY: any Checkout session already created for this
    // cart carries the OLD total. Expire it at Stripe and forget its
    // ids BEFORE the new totals land, so a customer mid-checkout can
    // never complete a payment for the stale amount.
    await expireCartSessions(c);
    c.items = items; c.listTotal = totals.listTotal; c.memberTotal = totals.memberTotal;
    c.memberApplied = false;
    // Builder metadata rides along when present (same fields as create).
    if (b.customerName !== undefined) c.customerName = cleanText(b.customerName, 80);
    if (b.customerPhone !== undefined) c.customerPhone = cleanText(b.customerPhone, 40);
    if (b.customerEmail !== undefined) c.customerEmail = cleanText(b.customerEmail, 160).toLowerCase();
    if (b.note !== undefined) c.note = cleanText(b.note, 500);
    if (b.lang !== undefined) c.lang = b.lang === 'es' ? 'es' : 'en';
    if (b.payFull !== undefined) c.payFull = b.payFull === true; // v100: charge-in-full toggle rides the same edit (sessions already expired above)
    audit(user, 'cart.edit', c.id, items.length + ' item(s) · ' + usd(c.listTotal));
    save();
    return send(res, 200, { cart: publicCart(c) });
  }
  // v69: adjust the BALANCE of a deposit-state cart order (Gabriel,
  // 2026-10-25 — "modificar el total para que paguen al final con los
  // materiales actualizados; labor no se cobra extra"). A paid cart's
  // lines are sealed by design (v55), so the ORIGINAL items and totals
  // never change: an append-only adjustments list moves the payment
  // record instead (amountCents/balanceCents), the deposit already in
  // is a fact and never moves, and the SAME link collects the
  // corrected balance. Every adjustment carries a customer-visible
  // note (transparency: at-cost materials, never a surprise), kills
  // any live Checkout session so a stale amount can never complete,
  // syncs the order record, and lands in the audit log. Adjusting the
  // balance to exactly $0 settles the order as paid in full at the
  // adjusted total.
  const cartAdjustMatch = p.match(/^\/api\/admin\/carts\/([\w-]+)\/adjust-balance$/);
  if (cartAdjustMatch && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const c = cartsOf().find(x => x.id === cartAdjustMatch[1]);
    if (!c) return send(res, 404, { error: 'cart not found' });
    if (c.status !== 'paid' || !c.payment || !(Number(c.payment.depositCents) > 0)) return send(res, 400, { error: 'only a booked order with a deposit can be adjusted' });
    if (c.payment.balanceAt) return send(res, 400, { error: 'the balance is already paid — this order is closed' });
    // v80.5: a cancelled/refunded order's balance is not adjustable —
    // there is nothing left to collect (its cart door is disarmed).
    const rDead805 = c.requestId ? db.requests.find(x => x.id === c.requestId) : null;
    if (orderBalanceDead(rDead805)) return send(res, 400, { error: 'this order was cancelled — its balance can no longer be adjusted' });
    const b = await readBody(req);
    // v80.20 TRAVEL (Gabriel, 2026-11-01 — his own mechanic): the +$25
    // trip charge is NEVER automatic and NEVER charged upfront. Gabriel
    // decides case by case, HERE, at the final balance: { travel: true }
    // forces the exact sealed line — the delta is always +$25 (any
    // client-sent delta is ignored), the note is the customer's own
    // language word, and kind:'travel' marks the line so the balance
    // page renders "Travel — $25" / "Viaje — $25". It rides the SAME
    // append-only adjustments as materials, landing AFTER the totals
    // (and any member discount) were sealed: travel is a trip cost,
    // not labor, so it never takes the −20%.
    const isTravel = b.travel === true;
    let deltaCents, note;
    if (isTravel) {
      deltaCents = 2500;
      note = c.lang === 'es' ? 'Viaje' : 'Travel';
    } else {
      deltaCents = Math.round(Number(b.delta) * 100);
      if (!Number.isFinite(deltaCents) || deltaCents === 0) return send(res, 400, { error: 'give the adjustment in dollars (e.g. 35 or -20) — it cannot be 0' });
      if (Math.abs(deltaCents) > 200000) return send(res, 400, { error: 'that adjustment is over $2,000 — check the number' });
      note = cleanText(b.note, 200);
    }
    // v95 PICKUP (Gabriel, 2026-11-07 — his call, case by case): when
    // WE go buy/pick up the customer's materials, the customer pays
    // for that run: $15 flat for the pickup service PLUS 3% of THIS
    // adjustment's materials amount (materials ride at cost, so the
    // card fee on them used to come out of our pocket). It rides the
    // SAME materials call — { pickup: true } on a POSITIVE delta only:
    // never on travel, never on a credit/negative adjustment, never
    // automatic, and with the flag absent the endpoint behaves exactly
    // as before. Both charges land as their own sealed append-only
    // lines right after the materials line — kind 'pickup' /
    // 'processing', service lines like travel: priced 'other', so the
    // member −20% NEVER touches them, and the 3% is computed on THIS
    // call's materials delta only (never the cart total, never prior
    // adjustments). Each materials adjustment needs the flag again —
    // nothing sticks.
    const isPickup = !isTravel && b.pickup === true && deltaCents > 0;
    const pickupCents = isPickup ? 1500 : 0;
    const processingCents = isPickup ? Math.round(deltaCents * 3 / 100) : 0;
    const totalDeltaCents = deltaCents + pickupCents + processingCents;
    const newBalance = Math.round(Number(c.payment.balanceCents) || 0) + totalDeltaCents;
    if (newBalance < 0) return send(res, 400, { error: 'the balance cannot go below $0 — the deposit already paid is ' + usd(Number(c.payment.depositCents) / 100) });
    await expireCartSessions(c);
    if (!Array.isArray(c.payment.adjustments)) c.payment.adjustments = [];
    const adjRec = { at: new Date().toISOString(), by: user.email || user.id, deltaCents, note };
    if (isTravel) adjRec.kind = 'travel';
    c.payment.adjustments.push(adjRec);
    if (isPickup) {
      const pkAt = new Date().toISOString();
      c.payment.adjustments.push({ at: pkAt, by: user.email || user.id, deltaCents: pickupCents, note: c.lang === 'es' ? 'Servicio de compra de materiales' : 'Materials pickup service', kind: 'pickup' });
      c.payment.adjustments.push({ at: pkAt, by: user.email || user.id, deltaCents: processingCents, note: c.lang === 'es' ? 'Procesamiento de materiales (3%)' : 'Materials processing (3%)', kind: 'processing' });
    }
    c.payment.amountCents = Math.round(Number(c.payment.amountCents) || 0) + totalDeltaCents;
    c.payment.balanceCents = newBalance;
    const r = c.requestId ? db.requests.find(x => x.id === c.requestId) : null;
    if (r) {
      if (r.payment && r.payment.status === 'deposit') { r.payment.totalCents = c.payment.amountCents; r.payment.balanceCents = newBalance; }
      if (r.menuOrder && r.menuOrder.totals) r.menuOrder.totals.due = c.payment.amountCents / 100;
      r.messages = r.messages || [];
      r.messages.push({ from: 'team', name: 'General Handyman Solutions Team', text: isTravel
        ? 'Travel charge on your order ' + r.id + ': +' + usd(deltaCents / 100) + ' — the trip charge for this job (travel is a trip cost, never discounted). New total: ' + usd(c.payment.amountCents / 100) + ' · balance due at completion: ' + usd(newBalance / 100) + '.'
        : 'Materials update on your order ' + r.id + ': ' + (deltaCents < 0 ? '-' : '+') + usd(Math.abs(deltaCents) / 100) + (note ? ' — ' + note : '') + '. New total: ' + usd(c.payment.amountCents / 100) + ' · balance due at completion: ' + usd(newBalance / 100) + '. No extra labor charge.' + (isPickup ? ' We picked up the materials for this job: pickup service +' + usd(pickupCents / 100) + ' · materials processing (3%) +' + usd(processingCents / 100) + '.' : ''), at: new Date().toISOString() });
      if (r.customerId) notify(r.customerId, 'payment', (isTravel ? 'Travel charge on order ' : 'Materials update on order ') + r.id + ' — new balance at completion: ' + usd(newBalance / 100) + '.', '#req=' + r.id);
    }
    audit(user, 'cart.adjust-balance', c.id, (deltaCents < 0 ? '-' : '+') + usd(Math.abs(deltaCents) / 100) + (note ? ' — ' + note : '') + ' · new balance ' + usd(newBalance / 100) + (isPickup ? ' · pickup applied: service +' + usd(pickupCents / 100) + ' + processing (3%) +' + usd(processingCents / 100) : ''));
    if (newBalance === 0) {
      c.payment.balancePi = 'ADJUSTED';
      c.payment.balanceAt = new Date().toISOString();
      if (r) recordRequestPayment(r, { pi: '', amountCents: c.payment.amountCents, kind: 'cart-balance' });
      notifyAdmins('payment', 'BALANCE ADJUSTED TO $0: cart ' + c.id + ' order ' + (c.requestId || '') + ' is settled in full at ' + usd(c.payment.amountCents / 100) + ' (the deposit covers the adjusted total).');
    }
    save();
    return send(res, 200, { cart: publicCart(c) });
  }
  // ---------- Public cart page actions (v44) ----------
  // The cart id in the link is the credential — same trust model as the
  // public estimate / invoice links. No login needed to view or pay.
  const cartCheckMatch = p.match(/^\/api\/carts\/([\w-]+)\/member-check$/);
  if (cartCheckMatch && req.method === 'POST') {
    if (rateLimitHit('member-check:' + clientIp(req), 30, 600000)) return send(res, 429, { member: false, error: 'too many checks — try again in a few minutes' }); // v101 (M1): discount-by-email is Gabriel's product rule and stays; the enumeration ORACLE gets a brake
    const c = cartsOf().find(x => x.id === cartCheckMatch[1]);
    if (workerSessionBlocked(user)) return send(res, 403, { code: 'WORKER_BLOCKED', error: 'technician sessions cannot use customer checkout' }); // v79 P0-2
    if (!c) return send(res, 404, { error: 'cart not found' });
    const b = await readBody(req);
    return send(res, 200, { member: !!cartMemberUserFor(user, cleanText(b.email, 160)) });
  }
  const cartPayMatch = p.match(/^\/api\/carts\/([\w-]+)\/pay$/);
  if (cartPayMatch && req.method === 'POST') {
    // v80.5 GAP-3: RETIRED (410 Gone). This endpoint charged the FULL
    // cart total up front through an inline Elements PI — a live
    // bypass of Gabriel's deposit law. Caller-free verified by grep
    // across the SPA, the public pages and the repo on 2026-10-26
    // (the cart page rides /checkout since v54; nothing else ever
    // called it). /api/orders/pay — the LIVE balance rail — is a
    // different route and is untouched.
    return send(res, 410, { error: 'this payment method was retired — pay from the cart page · este método de pago fue retirado — paga desde la página del carrito' });
  }
  const cartConfirmMatch = p.match(/^\/api\/carts\/([\w-]+)\/pay-confirm$/);
  if (cartConfirmMatch && req.method === 'POST') {
    // v80.5 GAP-3: RETIRED (410 Gone) — the confirm twin of the legacy
    // full-charge endpoint above. See its note.
    return send(res, 410, { error: 'this payment method was retired — pay from the cart page · este método de pago fue retirado — paga desde la página del carrito' });
  }
  // ---------- v54: cart payment via Stripe-hosted Checkout ----------
  // Replaces the page's old inline Elements flow (the /pay +
  // /pay-confirm endpoints above were retired in v80.5 — GAP-3).
  // The browser posts the same form it always did; the server validates,
  // stores the customer block on the cart (conversion reads it later),
  // decides member-vs-guest from Stripe truth, computes the amount
  // itself, and answers with the Checkout URL to redirect to:
  //   join && not member -> { next:'join', url } subscription session;
  //     the cart records joinSessionId + joinPending, and the membership
  //     counts ONLY when the ?joined=1 return (or the webhook) verifies
  //     the subscription as paid with Stripe.
  //   otherwise -> { next:'pay', url } payment session for the total;
  //     the order is created by convertCartToRequest when the ?paid=1
  //     return (or the webhook) verifies the session as paid — never
  //     before the money lands, so an abandoned checkout leaves no
  //     phantom paid order.
  // ---------- v60: membership invites — admin creates them, the
  // invitee claims one from the public /join page (routes below) ------
  if (p === '/api/admin/members' && req.method === 'GET') {
    // v101 (wave 9): the members ROSTER the audit found missing — name,
    // plan, live status (trialing included) and next charge date, all
    // from state the app already keeps. (Next charge is best-effort
    // from the stored plan record: period end, else trial end.)
    if (!user || user.role !== 'admin') return send(res, 403, { error: 'admin only' });
    const members = [];
    for (const u of db.users) {
      if (!u || u.role !== 'customer') continue;
      const plan = (u.membershipPlan && (u.membershipPlan.planKey || u.membershipPlan.kind)) ? u.membershipPlan : null;
      const status = plan ? String(plan.status || '') : (u.homeCareStatus === 'active' ? 'active' : '');
      if (!status || status === 'canceled' || status === 'cancelled' || status === 'incomplete_expired') continue;
      members.push({ id: u.id, name: u.name || '', email: u.email || '', planKey: plan ? (plan.planKey || plan.kind) : 'homecare', planName: plan ? (plan.name || plan.planKey || plan.kind) : 'HomeCare', status: status, since: plan ? (plan.since || '') : (u.homeCareSince || ''), nextChargeAt: plan ? (plan.currentPeriodEnd || plan.trialEnd || null) : (u.homeCareTrialEnd || null) });
    }
    members.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return send(res, 200, { members });
  }
  if (p === '/api/admin/invites' && req.method === 'GET') {
    if (!user || user.role !== 'admin') return send(res, 403, { error: 'admin only' });
    // v101 (wave 9): dedupe the DISPLAY by person (the audit found the
    // same member listed twice — once live, once 'revoked'). Newest row
    // wins, except an ACCEPTED row always beats a non-accepted one; each
    // kept row carries memberNow — the person's LIVE membership state.
    const byKey = new Map();
    for (const iv of invitesOf().slice().reverse().map(publicInvite)) {
      const key = (iv.email || '').toLowerCase() || iv.phone || iv.id;
      const u = (iv.acceptedByUserId && db.users.find(x => x.id === iv.acceptedByUserId)) || (iv.email && db.users.find(x => x.role === 'customer' && (x.email || '').toLowerCase() === iv.email.toLowerCase()));
      iv.memberNow = !!(u && (u.homeCareStatus === 'active' || (u.membershipPlan && (u.membershipPlan.status === 'active' || u.membershipPlan.status === 'trialing'))));
      const cur = byKey.get(key);
      if (!cur || (cur.status !== 'accepted' && iv.status === 'accepted')) byKey.set(key, iv);
    }
    return send(res, 200, { invites: [...byKey.values()] });
  }
  if (p === '/api/admin/invites' && req.method === 'POST') {
    if (!user || user.role !== 'admin') return send(res, 403, { error: 'admin only' });
    const b = await readBody(req);
    const name = cleanText(b.name, 80);
    const email = cleanText(b.email, 160).toLowerCase();
    const phone = cleanText(b.phone, 40);
    if (!name) return send(res, 400, { error: 'the customer name is required' });
    if (email && !/.+@.+\..+/.test(email)) return send(res, 400, { error: 'that email does not look valid' });
    const now = new Date();
    const inv = { id: newInviteId(), name, email, phone, status: 'pending', createdBy: user.id, createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + INVITE_TTL_DAYS * 864e5).toISOString(), joinSessionId: '', acceptedAt: null, acceptedByUserId: '', subscriptionId: '', cartId: '' };
    // v61: optionally attach the invitation to a customer's cart — the
    // free month then shows inside THAT cart page's HomeCare option.
    if (b.cartId) {
      const cc = cartsOf().find(x => x.id === cleanText(b.cartId, 40));
      if (!cc) return send(res, 400, { error: 'cart not found: ' + b.cartId });
      if (cc.status !== 'open') return send(res, 400, { error: 'that cart is not open' });
      inv.cartId = cc.id; cc.freeMonthInviteId = inv.id;
    }
    invitesOf().push(inv);
    save();
    return send(res, 201, { invite: publicInvite(inv) });
  }
  const invRevokeMatch = p.match(/^\/api\/admin\/invites\/([\w-]+)\/revoke$/);
  if (invRevokeMatch && req.method === 'POST') {
    if (!user || user.role !== 'admin') return send(res, 403, { error: 'admin only' });
    const inv = invitesOf().find(x => x.id === invRevokeMatch[1]);
    if (!inv) return send(res, 404, { error: 'invite not found' });
    if (inv.status !== 'accepted') { inv.status = 'revoked'; for (const cc of cartsOf()) if (cc.freeMonthInviteId === inv.id) delete cc.freeMonthInviteId; }
    save();
    return send(res, 200, { invite: publicInvite(inv) });
  }
  // v61: attach an existing invitation to a customer's open cart.
  const invAttachMatch = p.match(/^\/api\/admin\/invites\/([\w-]+)\/attach$/);
  if (invAttachMatch && req.method === 'POST') {
    if (!user || user.role !== 'admin') return send(res, 403, { error: 'admin only' });
    const inv = invitesOf().find(x => x.id === invAttachMatch[1]);
    if (!inv) return send(res, 404, { error: 'invite not found' });
    if (inviteStatusOf(inv) !== 'pending') return send(res, 400, { error: 'only a pending invitation can be attached' });
    const b = await readBody(req);
    const cc = cartsOf().find(x => x.id === cleanText(b.cartId, 40));
    if (!cc) return send(res, 400, { error: 'cart not found' });
    if (cc.status !== 'open') return send(res, 400, { error: 'that cart is not open' });
    for (const oc of cartsOf()) if (oc.freeMonthInviteId === inv.id) delete oc.freeMonthInviteId;
    inv.cartId = cc.id; cc.freeMonthInviteId = inv.id;
    save();
    return send(res, 200, { invite: publicInvite(inv), cartId: cc.id });
  }
  const joinCheckoutMatch = p.match(/^\/join\/([\w-]+)\/checkout$/);
  if (joinCheckoutMatch && req.method === 'POST') {
    if (checkoutCreateBlocked(req)) return send(res, 429, { error: 'too many checkout attempts — try again in a few minutes' }); // v101 (M20)
    const jb = await readBody(req).catch(() => ({}));
    const inv = invitesOf().find(x => x.id === joinCheckoutMatch[1]);
    if (!inv) return send(res, 404, { error: 'invite not found' });
    if (!user) return send(res, 401, { error: 'create your account above first, then tap the button again' });
    if (!['customer', 'admin'].includes(user.role)) return send(res, 403, { error: 'not allowed' });
    const st = inviteStatusOf(inv);
    if (st === 'accepted') return send(res, 400, { error: 'this invitation was already claimed' });
    if (st !== 'pending') return send(res, 400, { error: 'this invitation is no longer available' });
    if (inv.email && (user.email || '').toLowerCase() !== inv.email) return send(res, 400, { error: 'this invitation belongs to a different email — log in with the invited email to claim it' });
    if (membershipPlanOf(user).status === 'active') return send(res, 200, { member: true });
    // Gabriel's rule (v60, widened v74): the free first month is ONCE
    // per account — an account that already used a free month (invite,
    // universal offer, any path) or ever held a HomeCare subscription
    // can never get another one, even after cancelling and being
    // re-invited. The invitation itself stays claimable only here.
    if (!homeCareTrialEligible(user)) return send(res, 400, { error: 'the free first month is one per account — this account already used its free month. You can join HomeCare at $29/mo anytime from the app.' });
    if (!stripeReady()) return send(res, 400, { error: 'online payments are not connected yet — text/call (707) 862-3773 to join' });
    try {
      const s = await createCheckoutSession('homecare', user, {
        trialDays: INVITE_TRIAL_DAYS,
        lang: jb && jb.lang,
        successUrl: inviteLink(inv) + '?joined=1&session_id={CHECKOUT_SESSION_ID}',
        cancelUrl: inviteLink(inv) + '?cancelled=1',
        metadata: { inviteId: inv.id, src: 'invite' },
        subMetadata: { inviteId: inv.id }
      });
      inv.joinSessionId = s.id;
      save();
      return send(res, 200, { next: 'join', url: s.url });
    } catch (e) { console.error('invite checkout failed', e.message); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
  }
  const cartCheckoutMatch = p.match(/^\/api\/carts\/([\w-]+)\/checkout$/);
  if (cartCheckoutMatch && req.method === 'POST') {
    if (checkoutCreateBlocked(req)) return send(res, 429, { error: 'too many checkout attempts — try again in a few minutes' }); // v101 (M20)
    const c = cartsOf().find(x => x.id === cartCheckoutMatch[1]);
    if (workerSessionBlocked(user)) return send(res, 403, { code: 'WORKER_BLOCKED', error: 'technician sessions cannot use customer checkout' }); // v79 P0-2
    if (!c) return send(res, 404, { error: 'cart not found' });
    const b = await readBody(req);
    const cartLang80 = (b && (b.lang === 'es' || b.lang === 'en')) ? b.lang : (c.lang === 'es' ? 'es' : 'en'); // v80: page language wins, cart's stored language is the fallback
    if (c.status === 'paid') {
      // v80.5 GAP-1: a VOIDED cart (its order was cancelled + refunded)
      // refuses every paid-branch attempt with the cancelled state —
      // never the misleading "already paid". (Pre-patch residue whose
      // cart was never disarmed is caught by the linked request too.)
      const linkedReq805 = c.requestId ? db.requests.find(x => x.id === c.requestId) : null;
      if ((c.payment && c.payment.balanceVoid) || orderBalanceDead(linkedReq805)) return send(res, 400, { error: ORDER_DEAD_MSG[cartLang80] || ORDER_DEAD_MSG.en });
      // v62: the SAME link collects the balance (60%) when the work is
      // done. Only the exact outstanding balance can be opened, and
      // only when the page's balance button asks for it.
      if (b && b.balance === true && c.payment && Number(c.payment.balanceCents) > 0 && !c.payment.balanceAt) {
        // v80.5 GAP-2: an order already PAID IN FULL through the app
        // rail self-heals the cart's seal here and refuses as already
        // paid — the two doors can never both create a charge.
        if (linkedReq805 && linkedReq805.payment && linkedReq805.payment.status === 'paid') { sealCartBalance(c, 'app', linkedReq805.payment.balancePi || ''); save(); return send(res, 400, { error: 'this cart is already paid' }); }
        if (!stripeReady()) return send(res, 400, { error: 'online payments are not connected yet — text/call (707) 862-3773 to pay another way' });
        try {
          const s = await createCheckoutSession('cart-order', { id: (user && user.id) || '', email: (c.customer && c.customer.email) || '' }, {
            amountCents: Math.round(Number(c.payment.balanceCents)),
            cartId: c.id,
            payStep: 'balance',
            lang: cartLang80,
            label: 'Cart ' + c.id + ' — balance at completion — General Handyman Solutions',
            successUrl: cartLink(c) + '?paid=1&session_id={CHECKOUT_SESSION_ID}',
            cancelUrl: cartLink(c) + '?cancelled=1'
          });
          c.paySessionId = s.id;
          save();
          return send(res, 200, { next: 'pay', url: s.url, amount: Math.round(Number(c.payment.balanceCents)) / 100, balance: true });
        } catch (e) { console.error('cart balance checkout failed', e.message); save(); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
      }
      return send(res, 400, { error: 'this cart is already paid' });
    }
    if (c.status === 'cancelled') return send(res, 400, { error: 'this cart was cancelled — contact the Team' });
    const cust = { name: cleanText(b.name, 80), phone: cleanText(b.phone, 40), email: cleanText(b.email, 160).toLowerCase(), address: cleanText(b.address, 300), city: cleanText(b.city, 80), when: cleanText(b.when, 200) };
    if (!cust.name) return send(res, 400, { error: 'your name is required' });
    if (!/.+@.+\..+/.test(cust.email)) return send(res, 400, { error: 'a valid email is required' });
    if (!cust.address) return send(res, 400, { error: 'the service address is required' });
    if (!stripeReady()) return send(res, 400, { error: 'online payments are not connected yet — text/call (707) 862-3773 to book' });
    c.customer = cust;
    const memberUser = cartMemberUserFor(user, cust.email);
    try {
      // v57: the page's plan picker sends the plan the customer chose.
      // The join session is created for THAT plan at the server-side
      // MEMBERSHIP_PLANS price (a client-sent price is never read). No
      // plan key -> HomeCare (the pre-picker behavior); an unknown or
      // tampered key is a hard 400. The join session belongs to an
      // ACCOUNT: the page creates/logs in the customer first (its
      // password field), exactly as before.
      let joinPlan = null;
      if (b.join === true && !memberUser) {
        if (!user) { save(); return send(res, 401, { error: 'create your account above first, then tap Pay to join' }); }
        if (!['customer', 'admin'].includes(user.role)) { save(); return send(res, 403, { error: 'not allowed' }); }
        if (b.plan !== undefined && b.plan !== null && b.plan !== '') {
          joinPlan = MEMBERSHIP_PLANS[b.plan] || null;
          if (!joinPlan) { save(); return send(res, 400, { error: 'unknown membership plan' }); }
        } else joinPlan = MEMBERSHIP_PLANS.homecare;
        // One active plan per account (the Memberships page rule): a
        // customer who already holds an ACTIVE plan — e.g. a Yard
        // member buying an order — never stacks a second subscription
        // from this page. They just pay (guest totals, unless their
        // plan is a discount plan, which memberUser above caught).
        if (membershipPlanOf(user).status === 'active') joinPlan = null;
      }
      if (joinPlan) {
        // v70 (Gabriel, 2026-10-25): the join and the booking are ONE
        // single checkout now — "lo primero que se le cobre es el
        // depósito". The old two-step (a $0/membership-only session
        // first, then come back and pay the deposit) stranded Brijesh:
        // he claimed his free month, thought he had paid, and the job
        // was never booked. Here the plan's price AND the 40% deposit
        // ride one subscription-mode session; the deposit is charged
        // today as a one-time line, the card stays on file with
        // Stripe, and the membership starts in the same step.
        // Member totals apply when the chosen plan carries the order
        // discount (HomeCare / Plus); Yard joins book at list totals.
        let fmInvite = null;
        if (joinPlan.key === 'homecare' && c.freeMonthInviteId && !user.inviteFreeMonthUsed) {
          const iv = invitesOf().find(i => i.id === c.freeMonthInviteId);
          if (iv && inviteStatusOf(iv) === 'pending') fmInvite = iv;
        }
        // v74 (Gabriel): the free month is UNIVERSAL — a trial-eligible
        // account starts HomeCare free HERE with or without an attached
        // invitation. The invitation still rides the session metadata
        // and is marked accepted at settle, exactly as before; it just
        // no longer gates the trial. The trial defers ONLY the plan —
        // the 40% deposit still charges today (v70's single charge).
        const hcTrial = joinPlan.key === 'homecare' && homeCareTrialEligible(user);
        const discPlan = joinPlan.type === 'homecare' || joinPlan.type === 'plus';
        const totalCentsJ = Math.round((discPlan ? c.memberTotal : c.listTotal) * 100);
        if (!(totalCentsJ > 0)) { save(); return send(res, 400, { error: 'nothing to pay on this cart' }); }
        const splitJ = cartSplit(c, totalCentsJ);
        const planFirstCents = hcTrial ? 0 : joinPlan.monthlyCents;
        const s = await createCheckoutSession('cart-join', user, {
          plan: joinPlan.key,
          amountCents: splitJ.depositCents,
          cartId: c.id,
          lang: cartLang80,
          trialDays: hcTrial ? INVITE_TRIAL_DAYS : 0,
          label: 'Cart ' + c.id + (cartPayFull(c) ? ' — paid in full — ' : ' — booking deposit — ') + 'General Handyman Solutions',
          successUrl: cartLink(c) + '?paid=1&session_id={CHECKOUT_SESSION_ID}',
          cancelUrl: cartLink(c) + '?cancelled=1',
          metadata: { cartId: c.id, src: fmInvite ? 'cart-invite' : 'cart', ...(fmInvite ? { inviteId: fmInvite.id } : {}) },
          subMetadata: { cartId: c.id, ...(fmInvite ? { inviteId: fmInvite.id } : {}) }
        });
        if (fmInvite) fmInvite.joinSessionId = s.id;
        c.joinSessionId = s.id;
        c.paySessionId = s.id;
        c.joinPending = true;
        c.joinPlan = joinPlan.key;
        c.pendingDeposit = { totalCents: totalCentsJ, depositCents: splitJ.depositCents, balanceCents: splitJ.balanceCents, memberApplied: discPlan };
        c.pendingJoin = { plan: joinPlan.key, planCents: planFirstCents, depositCents: splitJ.depositCents, totalCents: totalCentsJ, memberApplied: discPlan, inviteId: fmInvite ? fmInvite.id : '' };
        save();
        return send(res, 200, { next: 'pay', url: s.url, plan: joinPlan.key, amount: (splitJ.depositCents + planFirstCents) / 100, deposit: splitJ.depositCents / 100, planFirst: planFirstCents / 100, balance: splitJ.balanceCents / 100, total: totalCentsJ / 100, memberApplied: discPlan });
      }
      c.memberApplied = !!memberUser;
      const totalCents = Math.round((c.memberApplied ? c.memberTotal : c.listTotal) * 100);
      if (!(totalCents > 0)) { save(); return send(res, 400, { error: 'nothing to pay on this cart' }); }
      // v62 POLICY: a cart link is one of OUR proposals — 40% books
      // the job, the other 60% is due at completion (same link).
      // v100: a payFull cart (materials) is the ONE exception — its
      // split is the full total today and a $0 balance, stamped the
      // same way, so settleCartPayment converts it paid in full
      // through the very same stamped-split branch.
      const split = cartSplit(c, totalCents);
      await supersedeCartLinkEmbedded(c); // v124: opening the hosted door retires a live embedded checkout for this cart (cross-rail doctrine)
      const s = await createCheckoutSession('cart-order', { id: (user && user.id) || '', email: cust.email }, {
        amountCents: split.depositCents,
        cartId: c.id,
        payStep: cartPayFull(c) ? 'full' : 'deposit',
        lang: cartLang80,
        label: 'Cart ' + c.id + (cartPayFull(c) ? ' — paid in full — ' : ' — booking deposit — ') + 'General Handyman Solutions',
        successUrl: cartLink(c) + '?paid=1&session_id={CHECKOUT_SESSION_ID}',
        cancelUrl: cartLink(c) + '?cancelled=1'
      });
      c.paySessionId = s.id;
      c.pendingDeposit = { totalCents, depositCents: split.depositCents, balanceCents: split.balanceCents, memberApplied: c.memberApplied };
      save();
      return send(res, 200, { next: 'pay', url: s.url, amount: split.depositCents / 100, deposit: split.depositCents / 100, balance: split.balanceCents / 100, total: totalCents / 100, memberApplied: c.memberApplied });
    } catch (e) { console.error('cart checkout failed', e.message); save(); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
  }
  // ---------- v124: EMBEDDED checkout for the public cart page ----------
  // The plain pay step WITHOUT leaving Gabriel's page: this endpoint
  // validates exactly like the hosted handler above, computes the
  // amount due today ITSELF (cartSplit — deposit law / payFull total),
  // stamps the split on the cart (c.pendingDeposit, the same stamp the
  // hosted door settles against) and on a pending-checkout snapshot,
  // and creates the PaymentIntent the page's Payment Element confirms
  // against. The JOIN never rides here (b.join is refused): a
  // subscription + trial stays on the hosted door, per Gabriel's scope.
  const cartEmbeddedMatch = p.match(/^\/api\/carts\/([\w-]+)\/embedded-checkout$/);
  if (cartEmbeddedMatch && req.method === 'POST') {
    if (checkoutCreateBlocked(req)) return send(res, 429, { error: 'too many checkout attempts — try again in a few minutes' }); // v101 (M20)
    const c = cartsOf().find(x => x.id === cartEmbeddedMatch[1]);
    if (workerSessionBlocked(user)) return send(res, 403, { code: 'WORKER_BLOCKED', error: 'technician sessions cannot use customer checkout' }); // v79 P0-2
    if (!c) return send(res, 404, { error: 'cart not found' });
    const b = await readBody(req);
    const cartLang124 = (b && (b.lang === 'es' || b.lang === 'en')) ? b.lang : (c.lang === 'es' ? 'es' : 'en');
    if (c.status === 'paid') {
      const linkedReq124 = c.requestId ? db.requests.find(x => x.id === c.requestId) : null;
      if ((c.payment && c.payment.balanceVoid) || orderBalanceDead(linkedReq124)) return send(res, 400, { error: ORDER_DEAD_MSG[cartLang124] || ORDER_DEAD_MSG.en });
      return send(res, 400, { error: 'this cart is already paid' });
    }
    if (c.status === 'cancelled') return send(res, 400, { error: 'this cart was cancelled — contact the Team' });
    if (b && b.join === true) return send(res, 400, { error: 'membership signup uses the hosted checkout', useHosted: true });
    const cust = { name: cleanText(b.name, 80), phone: cleanText(b.phone, 40), email: cleanText(b.email, 160).toLowerCase(), address: cleanText(b.address, 300), city: cleanText(b.city, 80), when: cleanText(b.when, 200) };
    if (!cust.name) return send(res, 400, { error: 'your name is required' });
    if (!/.+@.+\..+/.test(cust.email)) return send(res, 400, { error: 'a valid email is required' });
    if (!cust.address) return send(res, 400, { error: 'the service address is required' });
    if (!stripeReady()) return send(res, 400, { error: 'online payments are not connected yet — text/call (707) 862-3773 to book' });
    c.customer = cust;
    const memberUser = cartMemberUserFor(user, cust.email);
    c.memberApplied = !!memberUser;
    const totalCents = Math.round((c.memberApplied ? c.memberTotal : c.listTotal) * 100);
    if (!(totalCents > 0)) { save(); return send(res, 400, { error: 'nothing to pay on this cart' }); }
    const split = cartSplit(c, totalCents); // the cart-side twin of dueSplitForItems: payFull -> full total; else the deposit law
    try {
      await supersedeCartLinkEmbedded(c); // a retry replaces the previous embedded attempt (its PI is canceled at Stripe)
      // Cross-rail doctrine (v80.1): a hosted session already opened
      // for this cart is expired when it still can be; one Stripe has
      // already completed stays settleable through its own doors.
      if (c.paySessionId) {
        try { const ex = await stripeApi('/checkout/sessions/' + encodeURIComponent(c.paySessionId) + '/expire', {}); if (ex && ex.status === 'expired') { delete c.paySessionId; delete c.pendingJoin; delete c.joinSessionId; c.joinPending = false; } } catch (e) { /* already complete: stays settleable */ }
      }
      const pc = {
        id: id('CCK'), cartId: c.id, userId: memberUser ? memberUser.id : (user ? user.id : ''),
        customerName: cust.name, customerEmail: cust.email, customerPhone: cust.phone,
        address: cust.address, city: cust.city, when: cartPayFull(c) ? '' : cust.when, notes: '',
        isMember: !!memberUser, joinedMembership: false, source: c.source || null,
        items: (c.items || []).map(it => ({ serviceId: it.serviceId || '', name: it.name, qty: it.qty, unitPrice: c.memberApplied ? (it.memberUnit != null ? it.memberUnit : it.unitPrice) : it.unitPrice, extras: it.extras || [] })),
        totals: { list: c.listTotal, member: c.memberTotal, due: totalCents / 100 },
        payFull: cartPayFull(c), embeddedKind: 'pay', expectCents: split.depositCents,
        pi: '', requestId: '', createdAt: new Date().toISOString()
      };
      cartCheckoutsOf().push(pc);
      c.pendingDeposit = { totalCents, depositCents: split.depositCents, balanceCents: split.balanceCents, memberApplied: c.memberApplied };
      c.embeddedCheckoutId = pc.id;
      save();
      const pi = await stripeApi('/payment_intents', {
        amount: String(split.depositCents),
        currency: 'usd',
        description: cartPayFull(c) ? 'Cart order — paid in full — General Handyman Solutions' : 'Cart order — booking deposit — General Handyman Solutions',
        'metadata[checkoutId]': pc.id, 'metadata[kind]': 'cart-link-embedded', 'metadata[cartId]': c.id,
        'automatic_payment_methods[enabled]': 'true', 'automatic_payment_methods[allow_redirects]': 'never'
      });
      pc.pi = pi.id;
      save();
      return send(res, 200, { step: 'pay', embedded: true, checkoutId: pc.id, clientSecret: pi.client_secret, paymentIntentId: pi.id, amount: split.depositCents / 100, deposit: split.depositCents / 100, balance: split.balanceCents / 100, total: totalCents / 100, memberApplied: c.memberApplied });
    } catch (e) { console.error('cart embedded checkout failed', e.message); save(); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
  }
  // v124: the page confirms an embedded payment — but the SERVER
  // decides: the PI is re-read from Stripe and must be succeeded,
  // bound to THIS snapshot + cart by its metadata, and for exactly the
  // stamped cents. Only then does settleCartLinkEmbedded book the
  // order (idempotently — a settled checkout answers already:true).
  const cartEmbeddedConfirmMatch = p.match(/^\/api\/carts\/([\w-]+)\/embedded-confirm$/);
  if (cartEmbeddedConfirmMatch && req.method === 'POST') {
    const c = cartsOf().find(x => x.id === cartEmbeddedConfirmMatch[1]);
    if (workerSessionBlocked(user)) return send(res, 403, { code: 'WORKER_BLOCKED', error: 'technician sessions cannot use customer checkout' }); // v79 P0-2
    if (!c) return send(res, 404, { error: 'cart not found' });
    const b = await readBody(req);
    const pc = cartCheckoutsOf().find(x => x.id === cleanText(b.checkoutId, 40));
    if (!pc || pc.cartId !== c.id) return send(res, 404, { error: 'checkout not found' });
    if (pc.requestId) return send(res, 200, { ok: true, requestId: pc.requestId, already: true });
    if (pc.superseded) return send(res, 400, { error: 'this checkout was replaced by a newer one — use the latest payment form' });
    if (c.embeddedCheckoutId !== pc.id) return send(res, 400, { error: 'this checkout is no longer the active one for this cart' });
    if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet' });
    const piId = cleanText(b.paymentIntentId, 160) || pc.pi;
    if (!piId || piId !== pc.pi) return send(res, 400, { error: 'payment does not match this checkout' });
    try {
      const pi = await stripeGet('/payment_intents/' + encodeURIComponent(piId));
      if (!pi || pi.status !== 'succeeded') return send(res, 400, { error: 'the payment has not completed yet' });
      if (!pi.metadata || pi.metadata.checkoutId !== pc.id || pi.metadata.kind !== 'cart-link-embedded' || pi.metadata.cartId !== c.id) return send(res, 400, { error: 'payment does not match this checkout' });
      const cents = Math.round(Number(pi.amount_received != null ? pi.amount_received : pi.amount) || 0);
      if (cents !== Math.round(Number(pc.expectCents) || 0)) return send(res, 400, { error: 'payment amount does not match the amount due' });
      const r = settleCartLinkEmbedded(pc, pi);
      save();
      if (!r) return send(res, 502, { error: 'could not verify the payment — if your card was charged, the Team will link it to your order shortly' });
      return send(res, 200, { ok: true, requestId: r.id });
    } catch (e) { console.error('cart embedded confirm failed', e.message); return send(res, 502, { error: 'could not verify the payment — if your card was charged, the Team will link it to your order shortly' }); }
  }
  // ---------- invoices (customer payment) ----------
  if (p === '/api/invoices/mine' && req.method === 'GET') {
    if (!user) return send(res, 401, { error: 'login required' });
    const email = (user.email || '').toLowerCase();
    const mine = (db.invoices || []).filter(inv => inv.customerId === user.id || (email && (inv.customerEmail || '').toLowerCase() === email));
    return send(res, 200, { invoices: mine.slice().reverse().map(publicInvoice) });
  }
  const invPayMatch = p.match(/^\/api\/invoices\/([\w-]+)\/pay$/);
  if (invPayMatch && req.method === 'POST') {
    if (checkoutCreateBlocked(req)) return send(res, 429, { error: 'too many checkout attempts — try again in a few minutes' }); // v101 (M20)
    // Public: anyone with the invoice link can pay it. No login required — the
    // invoice id in the emailed link is the credential, same as estimate links.
    const inv = (db.invoices || []).find(x => x.id === invPayMatch[1]);
    if (!inv) return send(res, 404, { error: 'invoice not found' });
    if (inv.status === 'paid') return send(res, 400, { error: 'this invoice is already paid' });
    if (inv.status === 'cancelled') return send(res, 400, { error: 'this invoice was cancelled — contact the Team' });
    if (!stripeReady()) return send(res, 400, { error: 'online payments are not connected yet — text/call (707) 862-3773 to pay another way' });
    try {
      const body = await readBody(req);
      // Optional tip from the invoice page (added 2026-10-19): integer cents,
      // never negative, capped at 100% of the invoice total.
      let tipCents = Math.round(Number(body.tipCents) || 0);
      if (tipCents < 0) tipCents = 0;
      const maxTip = Math.round(inv.total * 100);
      if (tipCents > maxTip) tipCents = maxTip;
      // v80.11: a non-email string in customerEmail (a name typed into
      // the wrong field, a broker label) used to be forwarded to Stripe
      // as customer_email and 502 the whole pay page. Sanitize here:
      // the session is created WITHOUT it and the invoice is flagged
      // so the Team sees the bad data instead of a dead customer.
      const rawEmail = String(inv.customerEmail || '');
      const safeEmail = looksLikeEmail(rawEmail) ? rawEmail : '';
      if (rawEmail && !safeEmail && !inv.emailInvalid) { inv.emailInvalid = true; audit(null, 'invoice.email_invalid', inv.id, 'stored customerEmail is not an email — pay session created without it'); save(); }
      const s = await createCheckoutSession('invoice', { email: safeEmail, id: inv.customerId || '' }, { amountCents: Math.round(inv.total * 100), tipCents: tipCents, invoiceId: inv.id, label: 'Invoice ' + inv.id + ' — General Handyman Solutions', email: safeEmail, lang: body && body.lang, successUrl: appBase() + '/invoice/' + inv.id + '?paid=1&session_id={CHECKOUT_SESSION_ID}', cancelUrl: appBase() + '/invoice/' + inv.id + '?cancelled=1' });
      inv.paySessionId = s.id; // v80.21: the invoice page verifies THIS session on its ?paid=1 return
      save();
      return send(res, 200, { url: s.url, amount: inv.total + tipCents / 100, tip: tipCents / 100 });
    } catch (e) { console.error('invoice checkout failed', e.message); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
  }
  if (p === '/api/stripe/portal' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    if (!stripeReady()) return send(res, 400, { error: 'payments are not connected yet' });
    if (!user.stripeCustomerId) return send(res, 400, { error: 'no Stripe billing yet — join HomeCare first' });
    try {
      const s = await stripeApi('/billing_portal/sessions', { customer: user.stripeCustomerId, return_url: appBase() + '/' });
      return send(res, 200, { url: s.url });
    } catch (e) { console.error('stripe portal failed', e.message); return send(res, 502, { error: 'billing portal unavailable — try again in a minute' }); }
  }
  if (p === '/api/stripe/webhook' && req.method === 'POST') {
    const raw = await readRawBody(req);
    if (!verifyStripeSig(raw, req.headers['stripe-signature'] || '')) {
      // v94: a rejected signature used to vanish WITHOUT A TRACE (no
      // log, no audit, no alert) — so a webhook secret that does not
      // match the live endpoint fails silently forever while page
      // returns mask the outage, until a payment whose return path
      // also dies (the 2026-11-07 suspension) exposes it. Now: always
      // logged, and at most once an hour it raises an admin
      // notification + audit entry so a dead webhook is VISIBLE.
      // v123: name WHAT was tried and WHICH event died (names only —
      // secret values are never logged). The event id is read from the
      // untrusted body for diagnostics only; it authorizes nothing.
      let rejectedEventId123 = '';
      try { rejectedEventId123 = String((JSON.parse(raw) || {}).id || ''); } catch (e) {}
      const secretNames123 = stripeWebhookSecrets123().map(s => s.name).join(' + ') || 'NONE CONFIGURED';
      console.error('stripe webhook: SIGNATURE REJECTED — ' + raw.length + ' bytes dropped, event ' + (rejectedEventId123 || '(unparseable)') + ', secrets configured: ' + secretNames123 + ' (the live endpoint secret matches NONE of them — align STRIPE_WEBHOOK_SECRET with the endpoint signing secret in Stripe)');
      const now94 = Date.now();
      if (now94 - lastWebhookSigAlertAt94 > 3600e3) {
        lastWebhookSigAlertAt94 = now94;
        notifyAdmins('payment', '⚠️ Stripe WEBHOOK SIGNATURE REJECTED — if payments are landing in Stripe, the webhook secret on file does not match the live endpoint and NOTHING is being recorded automatically. Check the endpoint + STRIPE_WEBHOOK_SECRET now.');
        audit(null, 'stripe.webhook_bad_signature', rejectedEventId123, 'webhook POST failed signature verification (' + raw.length + ' bytes, secrets configured: ' + secretNames123 + ') — possible dead webhook: secret mismatch with the live endpoint');
        save();
      }
      return send(res, 400, { error: 'bad signature' });
    }
    // v123 STABILITY: a well-signed event must NEVER earn a 5xx. A 500
    // makes Stripe retry the same poison event for days and finally
    // DISABLE the endpoint — exactly what happened 2026-11-23 →
    // 2026-12-02 (nine days of failures, both endpoints disabled,
    // payments landing with nothing recording them). Now: parse and
    // handler failures are logged, audited, stored for admin replay
    // (db.stripeFailedEvents + POST /api/admin/stripe/webhook-replay)
    // and answered 200. The money stays safe meanwhile: page-return
    // verification, the v94 cart self-heal and the membership confirm
    // endpoints all reconcile independently of this webhook.
    let event123 = null;
    try { event123 = JSON.parse(raw); } catch (e) {
      console.error('stripe webhook: well-signed but UNPARSEABLE body (answered 200, stored for review):', e.message);
      recordFailedStripeEvent123(null, raw, 'unparseable body: ' + e.message);
      save();
      return send(res, 200, { received: true, noted: 'unparseable event recorded for review' });
    }
    try {
      await handleStripeEvent(event123);
      save();
      return send(res, 200, { received: true });
    } catch (e) {
      console.error('stripe webhook handler failed (answered 200, event stored for replay):', e.message);
      recordFailedStripeEvent123(event123, raw, e.message);
      save();
      return send(res, 200, { received: true, noted: 'handler error recorded for review' });
    }
  }
  if (p === '/payment/success' && req.method === 'GET') {
    // v80.21 CHECKOUT UNO: personalize when Stripe can prove what was
    // paid — the session names the kind + object in metadata stamped at
    // creation. The page language follows the customer's saved account
    // language, then the session's own locale, then ?lang=.
    // v80.22 ORDEN HONESTA (P0-4): the "Payment received" page is
    // PROOF-GATED — it renders ONLY when Stripe proves this session
    // paid (or needed no payment). No session id, a forged/unknown id,
    // an UNPAID session (async methods settle late; a failed first
    // invoice leaves a completed subscription session unpaid) or a
    // lookup failure all land on the honest "being confirmed" page:
    // nothing on it claims a booking, a membership or a received
    // payment the system cannot prove.
    let detail = null;
    let proven = false;
    let lang = url.searchParams.get('lang');
    const sid = url.searchParams.get('session_id') || '';
    if (sid && stripeReady()) {
      try {
        const sess = await stripeGet('/checkout/sessions/' + encodeURIComponent(sid));
        if (sess && sess.id === sid) {
          if (!lang) {
            const md = sess.metadata || {};
            const su = md.userId ? db.users.find(x => x.id === md.userId) : null;
            lang = userLangOf(su) || ((sess.locale === 'es' || sess.locale === 'en') ? sess.locale : null);
          }
          if (sess.payment_status === 'paid' || sess.payment_status === 'no_payment_required') {
            proven = true;
            detail = successDetailFor(sess);
          }
        }
      } catch (e) { console.error('success page session lookup failed', e.message); }
    }
    return send(res, 200, payResultPageHtml(proven ? 'success' : 'pending', lang, detail));
  }
  if (p === '/payment/cancelled' && req.method === 'GET') {
    return send(res, 200, payResultPageHtml('cancelled', url.searchParams.get('lang')));
  }

  const invPageMatch = p.match(/^\/invoice\/([\w-]+)$/);
  if (invPageMatch && req.method === 'GET') {
    const inv = (db.invoices || []).find(x => x.id === invPageMatch[1]);
    if (inv) noteLegacyLinkUse('invoice', inv.id, req); // v101 (M17)
    if (!inv) return send(res, 404, '<!doctype html><body style="font-family:system-ui;padding:32px"><h2>Invoice not found</h2><p>Check the link from your email, or text/call (707) 862-3773.</p></body>');
    // v80.21 CHECKOUT UNO: paying an invoice returns HERE with ?paid=1 —
    // verify the session this invoice recorded and settle through the
    // webhook's own helper BEFORE rendering, so the customer lands on
    // the paid invoice (with its scheduling block), not a generic page.
    let invNotice = '';
    const invRetSessionId = url.searchParams.get('session_id') || '';
    if (url.searchParams.get('cancelled') === '1' && inv.status !== 'paid') invNotice = 'cancelled';
    if (url.searchParams.get('paid') === '1' && invRetSessionId && inv.paySessionId && invRetSessionId === inv.paySessionId && stripeReady()) {
      try {
        const sess = await stripeGet('/checkout/sessions/' + encodeURIComponent(invRetSessionId));
        if (sess && sess.id === invRetSessionId && sess.payment_status === 'paid') { if (settleInvoiceFromSession(inv, sess)) save(); }
      } catch (e) { console.error('invoice return verification failed', e.message); }
    }
    return send(res, 200, invoicePageHtml(inv, url.searchParams.get('lang'), invNotice));
  }


  // ---------- public install page (v49) ----------
  if ((p === '/instalar' || p === '/install') && req.method === 'GET') {
    return send(res, 200, installPageHtml(url.searchParams.get('lang'), req.headers['user-agent']));
  }
  // ---------- public cart page (v44; v54 Checkout returns) ----------
  // ---------- v60: public invitation page ----------
  const joinPageMatch = p.match(/^\/join\/([\w-]+)$/);
  if (joinPageMatch && req.method === 'GET') {
    const inv = invitesOf().find(x => x.id === joinPageMatch[1]);
    if (!inv) return send(res, 404, '<!doctype html><body style="font-family:system-ui;padding:32px"><h2>Invitation not found</h2><p>Check the link from the Team, or text/call (707) 862-3773.</p></body>');
    // Return verification — same discipline as the cart/estimate pages:
    // the ?joined=1 flag alone changes NOTHING. The session must be the
    // very one this invite recorded, and its subscription must pass the
    // shared paid rule (a free-trial subscription is 'trialing', which
    // the rule accepts). Idempotent with the webhook.
    let notice = '';
    const retSessionId = url.searchParams.get('session_id') || '';
    if (url.searchParams.get('cancelled') === '1' && inviteStatusOf(inv) === 'pending') notice = 'cancelled';
    if (url.searchParams.get('joined') === '1' && retSessionId && inv.joinSessionId && retSessionId === inv.joinSessionId && stripeReady()) {
      try {
        const sess = await stripeGet('/checkout/sessions/' + encodeURIComponent(retSessionId));
        if (sess && sess.id === retSessionId) {
          const chk = await inviteSessionVerified(sess);
          if (chk.paid) {
            const mu = db.users.find(x => x.id === (sess.metadata && sess.metadata.userId)) || user;
            if (mu) {
              activateHomeCareFromCheckout(mu, sess);
              if (markInviteAccepted(inv, mu, sess)) notifyAdmins('membership', '🎟️ Invitation claimed by ' + mu.name + ' (' + mu.email + ') — first month FREE, then $29/mo.');
              save();
            }
          }
        }
      } catch (e) { console.error('invite return verification failed', e.message); }
    }
    return send(res, 200, invitePageHtml(inv, user, url.searchParams.get('lang'), notice));
  }
  const cartPageMatch = p.match(/^\/cart\/([\w-]+)$/);
  if (cartPageMatch && req.method === 'GET') {
    if (workerSessionBlocked(user)) return workerBlockedPage(res, 'cart'); // v79 P0-2
    const c = cartsOf().find(x => x.id === cartPageMatch[1]);
    if (c) noteLegacyLinkUse('cart', c.id, req); // v101 (M17)
    if (!c) return send(res, 404, '<!doctype html><body style="font-family:system-ui;padding:32px;background:#0a0a0c;color:#e8e8ea"><h2>Cart not found</h2><p>Check the link from the Team, or text/call (707) 862-3773.</p></body>');
    // v54 return verification: Stripe sends the customer back with
    // ?joined=1 / ?paid=1 AND the session_id — the flags alone change
    // NOTHING. The server retrieves the session from Stripe and acts
    // only on what Stripe proves: the session must be the very one this
    // cart recorded, and (join) its subscription must pass the shared
    // paid rule / (pay) its payment_status must be 'paid'. Both paths
    // are idempotent with the webhook — whichever lands first wins and
    // the second is a no-op, so an order is never created twice.
    let notice = '';
    const retSessionId = url.searchParams.get('session_id') || '';
    // v94 SELF-HEAL (the Brijesh fix, 2026-11-07): the ?paid=1 return
    // above is a single point of failure — it fires only if the
    // customer's browser completes the redirect back to this page. If
    // the app is down at that moment (the Render suspension), or the
    // customer closes the tab after paying, the ONLY recorder left is
    // the webhook. So on ANY load of a booked cart whose balance is
    // still unsealed, the page ALSO verifies the balance session the
    // cart itself recorded (c.paySessionId) with Stripe — same strict
    // proof as the return (recorded session only, payment_status
    // 'paid', settleCartPayment's exact-cents guard decides). The next
    // time ANYONE opens the link — customer or Gabriel checking the
    // order — a landed-but-unrecorded balance books itself. A voided
    // cart never heals (its door is disarmed, v80.5).
    const healSid94 = (!retSessionId && c.status === 'paid' && c.payment && !c.payment.balanceAt && !c.payment.balanceVoid && Number(c.payment.balanceCents) > 0) ? (c.paySessionId || '') : '';
    const effSid94 = retSessionId || healSid94;
    if (url.searchParams.get('cancelled') === '1' && c.status === 'open') notice = 'cancelled';
    if ((c.status === 'open' || (c.status === 'paid' && (url.searchParams.get('paid') === '1' || healSid94))) && effSid94 && stripeReady()) { // v62: a BALANCE return arrives on an already-'paid' (deposit-state) cart — it must verify too; the joined branch stays guarded by its own session checks
      try {
        if (url.searchParams.get('paid') === '1' && c.pendingJoin && c.paySessionId && retSessionId === c.paySessionId) {
          // v70: the combined join+deposit session returns ONCE, with
          // ?paid=1. Verify it the strict way (the recorded session,
          // subscription mode, payment_status paid, subscription paid/
          // trialing), then activate the membership AND settle the
          // deposit in the same landing — the customer is booked and a
          // member in a single step, nothing left to tap.
          const sess = await stripeGet('/checkout/sessions/' + encodeURIComponent(retSessionId));
          if (sess && sess.id === retSessionId && sess.mode === 'subscription' && sess.payment_status === 'paid') {
            const chk = await checkoutSessionSubscriptionPaid(sess);
            if (chk.paid) {
              const mu = db.users.find(x => x.id === (sess.metadata && sess.metadata.userId)) || user;
              if (mu) {
                activateMembershipFromCheckout(mu, sess);
                if (sess.metadata && sess.metadata.inviteId) {
                  const iv7 = invitesOf().find(i => i.id === sess.metadata.inviteId);
                  if (iv7 && markInviteAccepted(iv7, mu, sess)) notifyAdmins('🎟️ Invitation claimed by ' + (mu.name || mu.email) + ' (' + iv7.name + ') — first month FREE, then $29/mo.');
                }
              }
              c.joinPending = false;
              if (settleCartPayment(c, { pi: sess.payment_intent || '', amountCents: Math.round(Number(sess.amount_total) || 0) })) save();
            }
          }
        } else if (url.searchParams.get('joined') === '1' && c.joinSessionId && retSessionId === c.joinSessionId) {
          const sess = await stripeGet('/checkout/sessions/' + encodeURIComponent(retSessionId));
          if (sess && sess.id === retSessionId && sess.mode === 'subscription') {
            const chk = await checkoutSessionSubscriptionPaid(sess);
            if (chk.paid) {
              const mu = db.users.find(x => x.id === (sess.metadata && sess.metadata.userId)) || user;
              if (mu) {
                // v57: activate the plan the customer actually picked
                // (HomeCare / Plus / Yard) through the shared activator;
                // a Yard join gets its own banner — membership active,
                // NO claim that a discount was applied to this order.
                const jp = activateMembershipFromCheckout(mu, sess);
                // v61: a free month claimed inside the cart marks the
                // invitation accepted here too (the webhook does the
                // same — idempotent either way).
                if (sess.metadata && sess.metadata.inviteId) {
                  const iv3 = invitesOf().find(i => i.id === sess.metadata.inviteId);
                  if (iv3 && markInviteAccepted(iv3, mu, sess)) notifyAdmins('🎟️ Invitation claimed by ' + (mu.name || mu.email) + ' (' + iv3.name + ') — first month FREE, then $29/mo.');
                }
                c.joinPending = false;
                notice = (jp && jp.type === 'yard') ? 'joined-yard' : 'joined';
                save();
              }
            }
          }
        } else if ((url.searchParams.get('paid') === '1' || healSid94) && c.paySessionId && effSid94 === c.paySessionId) {
          const sess = await stripeGet('/checkout/sessions/' + encodeURIComponent(effSid94));
          if (sess && sess.id === effSid94 && sess.payment_status === 'paid') {
            // v62: settle through the shared path — the deposit
            // converts the cart as BOOKED (40% in), the balance flips
            // it to paid in full; legacy full-amount sessions still
            // convert exactly as before.
            if (settleCartPayment(c, { pi: sess.payment_intent || '', amountCents: Math.round(Number(sess.amount_total) || 0) })) save();
          }
        }
      } catch (e) { console.error('cart return verification failed', e.message); }
    }
    return send(res, 200, cartPageHtml(c, user, url.searchParams.get('lang'), notice));
  }

  // ---------- public estimate approval (added 2026-10-12) ----------
  const estPageMatch = p.match(/^\/estimate\/([\w-]+)$/);
  if (estPageMatch && req.method === 'GET') {
    if (workerSessionBlocked(user)) return workerBlockedPage(res, 'estimate'); // v79 P0-2
    const r = db.requests.find(x => x.id === estPageMatch[1]);
    if (r && r.estimate) noteLegacyLinkUse('estimate', r.id, req); // v101 (M17)
    if (!r || !r.estimate) return send(res, 404, '<!doctype html><body style="font-family:system-ui;padding:32px"><h2>Estimate not found</h2><p>Check the link from your email, or text/call (707) 862-3773.</p></body>');
    // v54 join return verification — same rule as the cart page: the
    // ?joined=1 flag alone changes nothing; the server retrieves the
    // session this estimate recorded and activates ONLY when Stripe
    // proves the subscription paid, then applies the member discount
    // through the shared helper. Idempotent with the webhook.
    let notice = '';
    const retSessionId = url.searchParams.get('session_id') || '';
    if (url.searchParams.get('cancelled') === '1' && r.status !== 'Declined') notice = 'cancelled';
    // v80.21 CHECKOUT UNO: the estimate-fee payment returns HERE, not to
    // the generic success page — the same strict proof as the cart page
    // (the session must be the one this estimate recorded, and Stripe
    // must say paid), settled through the webhook's own helper.
    if (url.searchParams.get('paid') === '1' && retSessionId && r.estimatePaySessionId && retSessionId === r.estimatePaySessionId && stripeReady()) {
      try {
        const sess = await stripeGet('/checkout/sessions/' + encodeURIComponent(retSessionId));
        if (sess && sess.id === retSessionId && sess.payment_status === 'paid') {
          const mu = db.users.find(x => x.id === (sess.metadata && sess.metadata.userId)) || user;
          if (settleEstimateFromSession(r, sess, mu)) save();
        }
      } catch (e) { console.error('estimate paid return verification failed', e.message); }
      if (r.estimatePaid) notice = 'paid';
    }
    // v80.21: authorization holds return here too — the filing helper
    // is the webhook's own and idempotent (upsert by session id).
    if (url.searchParams.get('hold') === '1' && retSessionId && r.lastHoldSessionId && retSessionId === r.lastHoldSessionId && stripeReady()) {
      try {
        const sess = await stripeGet('/checkout/sessions/' + encodeURIComponent(retSessionId));
        if (sess && sess.id === retSessionId && sess.status === 'complete') { await holdFromCheckoutSession(sess); save(); notice = 'hold'; }
      } catch (e) { console.error('estimate hold return verification failed', e.message); }
    }
    if (url.searchParams.get('joined') === '1' && retSessionId && r.joinSessionId && retSessionId === r.joinSessionId && stripeReady()) {
      try {
        const sess = await stripeGet('/checkout/sessions/' + encodeURIComponent(retSessionId));
        if (sess && sess.id === retSessionId && sess.mode === 'subscription') {
          // v74: a free-month join's session is 'no_payment_required',
          // never 'paid' — when the strict proof fails, fall back to
          // the trial-aware one (session complete + the subscription
          // passes the shared paid rule, trialing included), the same
          // proof the invitation return has always used.
          let chk = await checkoutSessionSubscriptionPaid(sess);
          if (!chk.paid) chk = await inviteSessionVerified(sess);
          if (chk.paid) {
            const mu = db.users.find(x => x.id === (sess.metadata && sess.metadata.userId)) || user;
            if (mu) {
              activateHomeCareFromCheckout(mu, sess);
              applyEstimateMemberDiscount(r, mu);
              notice = 'joined';
              save();
            }
          }
        }
      } catch (e) { console.error('estimate return verification failed', e.message); }
    }
    return send(res, 200, estimatePageHtml(r, user, url.searchParams.get('lang'), notice));
  }
  const estActMatch = p.match(/^\/estimate\/([\w-]+)\/(approve|decline)$/);
  if (estActMatch && req.method === 'POST') {
    if (workerSessionBlocked(user)) return send(res, 403, { code: 'WORKER_BLOCKED', error: 'technician sessions cannot decide a customer estimate' }); // v79 P0-2
    // Public: anyone with the estimate link can approve or decline it. No
    // login required — the estimate id in the emailed link is the credential,
    // same as invoice links.
    const r = db.requests.find(x => x.id === estActMatch[1]);
    if (!r || !r.estimate) return send(res, 404, { error: 'estimate not found' });
    if (r.status !== 'Quoted') return send(res, 400, { error: 'this estimate is no longer awaiting approval (status: ' + r.status + ')' });
    if (estimateIsExpired(r.estimate)) return send(res, 400, { error: 'this estimate has expired — ask the Team for a fresh one' });
    const b = await readBody(req);
    const action = estActMatch[2];
    r.messages = r.messages || [];
    if (action === 'approve') {
      r.status = 'Approved';
      r.messages.push({ from: 'customer', name: r.customerName || 'Customer', text: 'Approved the estimate from the public link.', at: new Date().toISOString() });
      notifyAdmins('quote', (r.customerName || 'Customer') + ' APPROVED the estimate on ' + r.id + ' (' + usd(r.estimate.total) + ') via the public link.');
      if (r.customerId) notify(r.customerId, 'quote', 'You approved the estimate on request ' + r.id + '. Your invoice is ready — pay online with the link below.', '#req=' + r.id);
      const inv = invoiceFromEstimate(r);
      notifyAdmins('invoice', 'Invoice ' + inv.id + ' auto-created from approved estimate on ' + r.id + ' (' + usd(inv.total) + ') — sent to ' + (inv.customerEmail || 'customer') + '.');
      save();
      fireAutomation('quote_decision', Object.assign(requestAutomationPayload(r), { decision: 'approved' }));
      // Raise the authorization to the approved total if a visit hold is
      // active (increment only — NEVER a capture). Failure is recorded on
      // r.holdSync and never fails the approval itself.
      await tryHoldIncrementAfterApproval(r);
      save();
      return send(res, 200, { ok: true, invoiceId: inv.id, payUrl: invoicePayLink(inv) });
    }
    const reason = cleanText(b.reason, 500);
    r.status = 'Declined';
    r.messages.push({ from: 'customer', name: r.customerName || 'Customer', text: 'Declined the estimate from the public link.' + (reason ? ' Reason: ' + reason : ''), at: new Date().toISOString() });
    notifyAdmins('quote', (r.customerName || 'Customer') + ' declined the estimate on ' + r.id + '.' + (reason ? ' Reason: ' + reason : ''));
    save();
    fireAutomation('quote_decision', Object.assign(requestAutomationPayload(r), { decision: 'declined' }));
    return send(res, 200, { ok: true });
  }
  // ---------- v54: estimate page join via Stripe-hosted Checkout ----------
  // The join block's card step moved to Stripe-hosted Checkout: the page
  // creates/logs in the account first (same as before), then calls this
  // endpoint, which builds the HomeCare subscription session and sends
  // the customer back to THIS estimate page (?joined=1), where the GET
  // handler verifies the subscription with Stripe before the member
  // discount applies. The booking-due payment itself already rode the
  // invoice Checkout pattern (approve -> invoice -> hosted Checkout),
  // so the join was the only Elements left on this page.
  const estJoinCheckoutMatch = p.match(/^\/estimate\/([\w-]+)\/join-checkout$/);
  if (estJoinCheckoutMatch && req.method === 'POST') {
    if (checkoutCreateBlocked(req)) return send(res, 429, { error: 'too many checkout attempts — try again in a few minutes' }); // v101 (M20)
    if (workerSessionBlocked(user)) return send(res, 403, { code: 'WORKER_BLOCKED', error: 'technician sessions cannot use customer estimates' }); // v79 P0-2
    const r = db.requests.find(x => x.id === estJoinCheckoutMatch[1]);
    if (!r || !r.estimate) return send(res, 404, { error: 'estimate not found' });
    if (!user) return send(res, 401, { error: 'create your account above first, then tap Join' });
    if (!['customer', 'admin'].includes(user.role)) return send(res, 403, { error: 'not allowed' });
    if (r.status !== 'Quoted') return send(res, 400, { error: 'this estimate is no longer awaiting approval (status: ' + r.status + ')' });
    if (estimateIsExpired(r.estimate)) return send(res, 400, { error: 'this estimate has expired — ask the Team for a fresh one' });
    if (cartMemberUserFor(user, r.customerEmail || '')) return send(res, 200, { member: true });
    if (!stripeReady()) return send(res, 400, { error: 'online payments are not connected yet — text/call (707) 862-3773 to join' });
    const eb = await readBody(req).catch(() => ({}));
    try {
      const s = await createCheckoutSession('homecare', user, {
        successUrl: estimatePageLink(r) + '?joined=1&session_id={CHECKOUT_SESSION_ID}',
        lang: eb && eb.lang,
        cancelUrl: estimatePageLink(r) + '?cancelled=1',
        metadata: { estimateId: r.id, src: 'estimate' },
        subMetadata: { estimateId: r.id },
        // v74: the universal free month reaches the estimate join too.
        trialDays: homeCareTrialEligible(user) ? INVITE_TRIAL_DAYS : 0
      });
      r.joinSessionId = s.id;
      save();
      return send(res, 200, { next: 'join', url: s.url });
    } catch (e) { console.error('estimate join checkout failed', e.message); return send(res, 502, { error: 'payment service error — try again in a minute' }); }
  }
  // ---------- v45: estimate page actions (member-check / member-apply / option pick) ----------
  // Same trust model as the cart page: the estimate id in the link is
  // the credential. Membership is only ever granted from Stripe truth —
  // cartMemberUserFor() checks the session user or an account whose
  // email matches and whose HomeCare/Plus plan is ACTIVE.
  const estMemberCheckMatch = p.match(/^\/estimate\/([\w-]+)\/member-check$/);
  if (estMemberCheckMatch && req.method === 'POST') {
    if (rateLimitHit('member-check:' + clientIp(req), 30, 600000)) return send(res, 429, { member: false, error: 'too many checks — try again in a few minutes' }); // v101 (M1)
    if (workerSessionBlocked(user)) return send(res, 403, { code: 'WORKER_BLOCKED', error: 'technician sessions cannot use customer estimates' }); // v79 P0-2
    const r = db.requests.find(x => x.id === estMemberCheckMatch[1]);
    if (!r || !r.estimate) return send(res, 404, { error: 'estimate not found' });
    const b = await readBody(req);
    return send(res, 200, { member: !!cartMemberUserFor(user, cleanText(b.email, 160) || r.customerEmail || '') });
  }
  const estMemberApplyMatch = p.match(/^\/estimate\/([\w-]+)\/member-apply$/);
  if (estMemberApplyMatch && req.method === 'POST') {
    if (workerSessionBlocked(user)) return send(res, 403, { code: 'WORKER_BLOCKED', error: 'technician sessions cannot use customer estimates' }); // v79 P0-2
    const r = db.requests.find(x => x.id === estMemberApplyMatch[1]);
    if (!r || !r.estimate) return send(res, 404, { error: 'estimate not found' });
    const b = await readBody(req);
    const memberUser = cartMemberUserFor(user, cleanText(b.email, 160) || r.customerEmail || '');
    if (!memberUser) return send(res, 200, { member: false, applied: false });
    if (r.status !== 'Quoted') return send(res, 200, { member: true, applied: false });
    const applied = applyEstimateMemberDiscount(r, memberUser);
    save();
    return send(res, 200, { member: true, applied, total: r.estimate.total, bookingDue: r.estimate.bookingDue });
  }
  const estOptionMatch = p.match(/^\/estimate\/([\w-]+)\/option$/);
  if (estOptionMatch && req.method === 'POST') {
    if (workerSessionBlocked(user)) return send(res, 403, { code: 'WORKER_BLOCKED', error: 'technician sessions cannot use customer estimates' }); // v79 P0-2
    const r = db.requests.find(x => x.id === estOptionMatch[1]);
    if (!r || !r.estimate) return send(res, 404, { error: 'estimate not found' });
    if (r.status !== 'Quoted') return send(res, 400, { error: 'this estimate is no longer awaiting approval (status: ' + r.status + ')' });
    if (estimateIsExpired(r.estimate)) return send(res, 400, { error: 'this estimate has expired — ask the Team for a fresh one' });
    if (!Array.isArray(r.estimate.options) || r.estimate.options.length < 2) return send(res, 400, { error: 'this estimate has a single option' });
    const b = await readBody(req);
    const idx = Math.round(Number(b.index));
    if (!(idx >= 0 && idx < r.estimate.options.length)) return send(res, 400, { error: 'unknown option' });
    const est = r.estimate;
    est.selectedOption = idx;
    est.items = est.options[idx].items;
    settleEstimateTotals(est);
    r.quote = est.total;
    save();
    return send(res, 200, { ok: true, selectedOption: idx, total: est.total, bookingDue: est.bookingDue, balanceDue: est.balanceDue });
  }
  // ---------- public scheduling request (added 2026-10-12) ----------
  const schedMatch = p.match(/^\/api\/invoices\/([\w-]+)\/schedule$/);
  if (schedMatch && req.method === 'POST') {
    // Public: no login needed. This is a REQUEST, not a confirmation —
    // Gabriel confirms the final schedule himself from the admin panel.
    const inv = (db.invoices || []).find(x => x.id === schedMatch[1]);
    if (!inv) return send(res, 404, { error: 'invoice not found' });
    if (inv.status === 'cancelled') return send(res, 400, { error: 'this invoice was cancelled — contact the Team' });
    const b = await readBody(req);
    const windows = ['morning', 'afternoon', 'evening'];
    const win = cleanText(b.preferredTime, 40).toLowerCase();
    inv.preferredDate = cleanText(b.preferredDate, 40);
    inv.preferredTime = windows.includes(win) ? win : cleanText(b.preferredTime, 40);
    inv.scheduleNotes = cleanText(b.scheduleNotes, 1000);
    inv.scheduleRequestedAt = new Date().toISOString();
    notifyAdmins('schedule', 'Scheduling request on invoice ' + inv.id + ' (' + (inv.customerName || inv.customerEmail || '') + '): preferred ' + (inv.preferredDate || 'no date') + ' • ' + (inv.preferredTime || 'no window') + (inv.scheduleNotes ? ' • Notes: ' + inv.scheduleNotes : '') + ' — confirm the final schedule yourself.');
    save();
    return send(res, 200, { ok: true, invoice: publicInvoice(inv) });
  }

  // ---------- v80.8: admin purge of TEST residue ----------
  // The controlled tests (GPS proof, smoke runs) left accounts and a
  // cancelled cart that NO admin surface could remove: admins can delete
  // workers but had no customer-account delete at all, and a cancelled
  // cart could not be deleted or hidden. This route removes exactly what
  // the admin names — customer accounts by email (their history is
  // anonymized with the same pattern as self-service deletion, their
  // sessions and notifications die with the record) and ONE cart by id,
  // only while it sits in 'cancelled'. Hard guards: role must be
  // 'customer' (workers go through the worker delete, admins are never
  // deletable here), the caller can never name himself, and a live cart
  // (open/paid) is never touched.
  if (p === '/api/admin/purge-test-residue' && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const b = await readBody(req);
    const emails = Array.isArray(b.emails) ? [...new Set(b.emails.map(e => cleanText(e, 160).toLowerCase()).filter(Boolean))] : [];
    const cartId = cleanText(b.cartId, 60);
    const deletedUsers = [], skipped = [];
    for (const email of emails) {
      const u = db.users.find(x => (x.email || '').toLowerCase() === email);
      if (!u) { skipped.push({ email, reason: 'not found' }); continue; }
      if (u.id === user.id) { skipped.push({ email, reason: 'cannot delete your own account' }); continue; }
      if (u.role !== 'customer') { skipped.push({ email, reason: 'not a customer account' }); continue; }
      const uid = u.id;
      stampTrialTombstone(u); // v101 (M9): an admin-deleted account that used its free month leaves the same tombstone
      const myReqIds = new Set(db.requests.filter(r => r.customerId === uid).map(r => r.id));
      db.requests.forEach(r => {
        if (!myReqIds.has(r.id)) return;
        r.customerId = null; r.anonymized = true;
        r.customerName = 'Deleted user'; r.customerEmail = ''; r.customerPhone = ''; r.address = '';
        (r.messages || []).forEach(m => { if (m && m.from === 'customer') m.name = ''; });
      });
      (db.invoices || []).forEach(inv => {
        if (inv.customerId === uid) { inv.customerId = null; inv.anonymized = true; inv.customerName = 'Deleted user'; inv.customerEmail = ''; inv.customerPhone = ''; }
      });
      db.notifications = (db.notifications || []).filter(n => n.userId !== uid);
      const idx = db.users.findIndex(x => x.id === uid);
      if (idx !== -1) db.users.splice(idx, 1);
      invalidateSessionsFor(uid);
      deletedUsers.push(email);
    }
    let cartDeleted = false, cartSkipped = '';
    if (cartId) {
      const ci = cartsOf().findIndex(x => x.id === cartId);
      if (ci === -1) cartSkipped = 'not found';
      else if (cartsOf()[ci].status !== 'cancelled') cartSkipped = 'cart is not cancelled (status: ' + cartsOf()[ci].status + ') — only cancelled carts can be purged';
      else { cartsOf().splice(ci, 1); cartDeleted = true; }
    }
    audit(user, 'admin.purge_test_residue', cartId || '', 'users deleted: ' + (deletedUsers.join(', ') || 'none') + (cartDeleted ? ' · cart deleted: ' + cartId : '') + (skipped.length ? ' · skipped: ' + skipped.map(s => s.email + ' (' + s.reason + ')').join(', ') : '') + (cartSkipped ? ' · cart skipped: ' + cartSkipped : ''));
    save();
    return send(res, 200, { ok: true, deletedUsers, skipped, cartDeleted, cartSkipped });
  }

  // ---------- memberships (admin) ----------
  if (p === '/api/customers' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    const customers = db.users.filter(u => u.role === 'customer').map(u => {
      const reqs = db.requests.filter(r => r.customerId === u.id).length;
      return { id: u.id, name: u.name, email: u.email, phone: u.phone || '', serviceAddress: u.serviceAddress || '', zipCode: u.zipCode || '', homeType: u.homeType || '', yardSize: u.yardSize || '', homeNotes: u.homeNotes || '', startPreference: normalizeStartPreference(u.startPreference), homeCareStatus: u.homeCareStatus || 'none', homeCareSince: u.homeCareSince || null, homeCareCancelAt: u.homeCareCancelAt || null, membershipPlan: membershipPlanOf(u), freeEstimateUsed: !!u.freeEstimateUsed, source: u.source || null, requests: reqs, createdAt: u.createdAt };
    });
    return send(res, 200, { customers });
  }
  // v79 P0-7: customers / orders / active members by acquisition source —
  // the table that makes cost-per-client computable next to ad spend.
  if (p === '/api/admin/source-summary' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    const by = {};
    const keyOf = (v) => (v && String(v).trim()) ? String(v) : '(direct / unknown)';
    const rowOf = (k) => by[k] || (by[k] = { source: k, customers: 0, orders: 0, members: 0 });
    for (const cu of db.users) {
      if (cu.role !== 'customer') continue;
      const row = rowOf(keyOf(cu.source));
      row.customers++;
      if (membershipPlanOf(cu).status === 'active') row.members++;
    }
    for (const r of db.requests) {
      const owner = r.customerId ? db.users.find(x => x.id === r.customerId) : null;
      rowOf(keyOf(r.source || (owner && owner.source))).orders++;
    }
    const rows = Object.values(by).sort((a, b) => (b.customers - a.customers) || (b.orders - a.orders));
    return send(res, 200, { rows });
  }
  // v80.12: the storefront view beacon. The SPA posts ONE aggregate
  // count per major view (home / menu / join / cart). Public on purpose
  // (most storefront traffic is logged out) — but it records NOTHING
  // per visitor: the server only bumps a daily counter bucket under
  // the visitor's session source, and worker/admin sessions never
  // count (their zones are not storefront traffic).
  if (p === '/api/track/view' && req.method === 'POST') {
    const b = await readBody(req);
    const view = b && TRACK_VIEWS.includes(b.view) ? b.view : null;
    if (!view) return send(res, 400, { error: 'unknown view' });
    if (user && (user.role === 'worker' || user.role === 'admin')) return send(res, 200, { ok: true, counted: false });
    recordTrafficView(view, b.src);
    return send(res, 200, { ok: true, counted: true });
  }
  // v80.12 TRÁFICO: the funnel + CAC report (admin only).
  if (p === '/api/admin/traffic' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    const range = ['today', '7d', '30d'].includes(url.searchParams.get('range') || '') ? url.searchParams.get('range') : '7d';
    return send(res, 200, buildTrafficReport(range));
  }
  // v80.12: ad spend records (admin only) — the CAC numerator. Kept as
  // plain dated records so Gabriel can enter a test's spend the day it
  // runs and fix a typo later (PUT), or remove it (DELETE).
  if (p === '/api/admin/adspend' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    return send(res, 200, { records: adSpendOf().slice().sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.createdAt).localeCompare(String(a.createdAt))) });
  }
  if (p === '/api/admin/adspend' && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const b = await readBody(req);
    const src = sanitizeSource(b.source);
    const amount = money(b.amount);
    const date = cleanDate(b.date);
    if (!src) return send(res, 400, { error: 'a source code is required (e.g. ig, fb, google)' });
    if (!(amount > 0)) return send(res, 400, { error: 'amount must be more than $0' });
    if (!date || dayKeyOf(date + 'T00:00:00Z') !== date) return send(res, 400, { error: 'a valid date is required' });
    const rec = { id: id('ADS'), source: src, amount, date, createdAt: new Date().toISOString(), by: user.email || '' };
    adSpendOf().push(rec);
    audit(user, 'adspend.create', rec.id, usd(amount) + ' · ' + src + ' · ' + date);
    save(); return send(res, 201, { record: rec });
  }
  const adSpendMatch = p.match(/^\/api\/admin\/adspend\/([\w-]+)$/);
  if (adSpendMatch && req.method === 'PUT') {
    if (!requireRole(user, ['admin'], res)) return;
    const rec = adSpendOf().find(x => x.id === adSpendMatch[1]);
    if (!rec) return send(res, 404, { error: 'spend record not found' });
    const b = await readBody(req);
    if (b.source !== undefined) { const s = sanitizeSource(b.source); if (!s) return send(res, 400, { error: 'invalid source' }); rec.source = s; }
    if (b.amount !== undefined) { const a = money(b.amount); if (!(a > 0)) return send(res, 400, { error: 'amount must be more than $0' }); rec.amount = a; }
    if (b.date !== undefined) { const d = cleanDate(b.date); if (!d || dayKeyOf(d + 'T00:00:00Z') !== d) return send(res, 400, { error: 'invalid date' }); rec.date = d; }
    audit(user, 'adspend.update', rec.id, usd(rec.amount) + ' · ' + rec.source + ' · ' + rec.date);
    save(); return send(res, 200, { record: rec });
  }
  if (adSpendMatch && req.method === 'DELETE') {
    if (!requireRole(user, ['admin'], res)) return;
    const idx = adSpendOf().findIndex(x => x.id === adSpendMatch[1]);
    if (idx === -1) return send(res, 404, { error: 'spend record not found' });
    const gone = db.adSpend.splice(idx, 1)[0];
    audit(user, 'adspend.delete', gone.id, usd(gone.amount) + ' · ' + gone.source + ' · ' + gone.date);
    save(); return send(res, 200, { ok: true, deleted: gone.id });
  }
  // v80.12 DINERO: where the money sits (admin only).
  if (p === '/api/admin/cloud-gate/override' && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    // v101 (M24): the ONLY way past the boot-load gate besides a good
    // load — a deliberate, audited admin decision (e.g. the cloud state
    // is known-lost and the local state is the recovery source).
    if (cloudLoadState !== 'failed') return send(res, 400, { error: 'the cloud gate is not engaged (load state: ' + cloudLoadState + ')' });
    cloudLoadState = 'override';
    const prevError = cloudLoadError;
    delete db.cloudGate;
    audit(user, 'cloud_gate.override', 'supabase', 'boot load had failed (' + prevError + ') — admin authorized saving local state to the cloud');
    save();
    return send(res, 200, { ok: true, cloudLoad: cloudLoadState });
  }
  if (p === '/api/admin/money' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    return send(res, 200, await buildMoneyReport());
  }
  // v81 SPRINT: the December pace board (admin only) — billed this
  // week vs the $3,850/week run-rate target, members and techs vs
  // their sprint targets, all from the live db (buildSprintReport).
  if (p === '/api/admin/sprint' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    return send(res, 200, buildSprintReport());
  }
  // v80.14 RESPALDO: the full-database backup download (admin only,
  // audited). The export is stringified AFTER the audit entry lands, so
  // the backup carries the record of its own export.
  if (p === '/api/admin/backup' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    const day = new Date().toISOString().slice(0, 10);
    audit(user, 'admin.backup_export', '', 'full database backup downloaded');
    save();
    return send(res, 200, JSON.stringify(db, null, 2), { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="ghs-backup-' + day + '.json"' });
  }
  // v80.14: the internal daily snapshots — list + download (admin only).
  if (p === '/api/admin/snapshots' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    const list = snapshotStore().slice().sort((a, b) => String(b.date).localeCompare(String(a.date))).map(s => ({ date: s.date, at: s.at || null, users: ((s.data || {}).users || []).length, requests: ((s.data || {}).requests || []).length, bytes: JSON.stringify(s.data || {}).length }));
    return send(res, 200, { snapshots: list });
  }
  const snapDlMatch = p.match(/^\/api\/admin\/snapshots\/(\d{4}-\d{2}-\d{2})$/);
  if (snapDlMatch && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    const snap = snapshotStore().find(s => s && s.date === snapDlMatch[1]);
    if (!snap) return send(res, 404, { error: 'snapshot not found' });
    audit(user, 'admin.snapshot_download', snap.date, 'daily snapshot downloaded');
    return send(res, 200, JSON.stringify(snap.data || {}, null, 2), { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="ghs-snapshot-' + snap.date + '.json"' });
  }
  // v80.14: the system health line (admin only).
  if (p === '/api/admin/system' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    return send(res, 200, buildSystemHealth());
  }
  // v80.15: admin settings — today just the Google review link that
  // powers the one-shot review ask at Paid in full. v99: empty = the
  // built-in official link applies (the field only overrides it).
  if (p === '/api/admin/settings' && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const b = await readBody(req);
    if (b.googleReviewUrl !== undefined) {
      const v = cleanText(b.googleReviewUrl, 500).trim();
      if (v && !/^https?:\/\/[^\s]+$/i.test(v)) return send(res, 400, { error: 'the Google review link must be a full http(s) URL — or empty to use the built-in official link' });
      db.settings = db.settings || {};
      db.settings.googleReviewUrl = v;
      audit(user, 'admin.settings', 'googleReviewUrl', v ? 'google review link set' : 'google review link cleared — built-in default applies');
      save();
      return send(res, 200, { ok: true, googleReviewUrl: v });
    }
    return send(res, 400, { error: 'nothing to save' });
  }
  const custMatch = p.match(/^\/api\/customers\/([\w-]+)$/);
  if (custMatch && req.method === 'PATCH') {
    if (!requireRole(user, ['admin'], res)) return;
    const c = db.users.find(u => u.id === custMatch[1] && u.role === 'customer');
    if (!c) return send(res, 404, { error: 'customer not found' });
    const b = await readBody(req);
    // Membership status is Stripe-only (2026-10-10): the webhook is the single
    // source of truth — paid subscription = active member, cancelled/failed =
    // not a member. The admin CANNOT flip membership by hand; they can only
    // reset the one-free-estimate flag (e.g. goodwill re-grant).
    if (b.freeEstimateUsed !== undefined) {
      c.freeEstimateUsed = !!b.freeEstimateUsed;
      if (!c.freeEstimateUsed) notify(c.id, 'membership', 'The Team re-granted your free HomeCare estimate — request it from your dashboard.', '#memberships');
    }
    save(); return send(res, 200, { customer: { id: c.id, name: c.name, email: c.email, homeCareStatus: c.homeCareStatus || 'none', homeCareSince: c.homeCareSince || null, homeCareCancelAt: c.homeCareCancelAt || null, freeEstimateUsed: !!c.freeEstimateUsed } });
  }

  // ---------- Yard visits / Yard Calendar (admin, added 2026-10-21) ----------
  // A SEPARATE calendar from the master jobs calendar: yard visits are the
  // included monthly visits of Yard Care / HomeCare Plus members. A visit is
  // NOT a job — creating or changing one never touches db.jobs, never
  // notifies workers and never appears on /api/admin/calendar. Gabriel runs
  // the yard route himself; this is purely scheduling bookkeeping.
  if (!Array.isArray(db.yardVisits)) db.yardVisits = [];
if (!Array.isArray(db.auditLog)) db.auditLog = [];
  const yardDateOk = (v) => { const s = cleanDate(v); if (!s) return ''; const d = new Date(s + 'T00:00:00Z'); return (!isNaN(d) && d.toISOString().slice(0, 10) === s) ? s : ''; };
  const publicYardVisit = (v) => {
    const u = db.users.find(x => x.id === v.userId);
    const plan = u ? membershipPlanOf(u) : null;
    const w = v.assignedWorkerId ? db.users.find(x => x.id === v.assignedWorkerId) : null;
    // ADMIN view (Gabriel only): everything, including the internal $50
    // worker pay — this serializer is only used on admin endpoints.
    return { id: v.id, userId: v.userId, date: v.date, status: v.status, notes: v.notes || '', createdAt: v.createdAt,
      rescheduleAsk: v.rescheduleAsk ? { date: v.rescheduleAsk.date, note: v.rescheduleAsk.note || '', at: v.rescheduleAsk.at || null } : null,
      source: v.source || 'manual', period: v.period || (v.date ? v.date.slice(0, 7) : ''), planKey: v.planKey || (plan ? plan.planKey : null),
      assignedWorkerId: v.assignedWorkerId || null, assignedWorkerName: w ? (w.name || '') : '',
      beforePhoto: v.beforePhoto || null, afterPhoto: v.afterPhoto || null, completedAt: v.completedAt || null, workerPay: (v.workerPay == null ? null : v.workerPay),
      memberName: u ? (u.name || '') : '', memberEmail: u ? (u.email || '') : '', serviceAddress: u ? (u.serviceAddress || '') : '',
      zipCode: u ? (u.zipCode || '') : '', homeType: u ? (u.homeType || '') : '', yardSize: u ? (u.yardSize || '') : '', homeNotes: u ? (u.homeNotes || '') : '', startPreference: u ? normalizeStartPreference(u.startPreference) : { type: 'asap', date: null },
      plan: plan ? { planKey: plan.planKey, type: plan.type, name: plan.name, visitsPerMonth: plan.visitsPerMonth, status: plan.status } : null };
  };
  // WORKER view (v25, B1): only what the assigned worker needs to do the
  // visit — date, the service address (released BY the assignment itself),
  // plan type and status. NEVER the member's name, email or phone (the
  // Team is the only middleman, same rule as jobs) and NEVER the internal
  // worker pay.
  const workerYardVisit = (v) => {
    const u = db.users.find(x => x.id === v.userId);
    const plan = u ? membershipPlanOf(u) : null;
    return { id: v.id, date: v.date, status: v.status, notes: v.notes || '',
      address: u ? (u.serviceAddress || '') : '', yardSize: u ? (u.yardSize || '') : '', homeNotes: u ? (u.homeNotes || '') : '',
      planName: plan ? plan.name : '', visitsPerMonth: plan ? plan.visitsPerMonth : 0,
      beforePhoto: v.beforePhoto || null, afterPhoto: v.afterPhoto || null, completedAt: v.completedAt || null };
  };
  const YARD_WORKER_FLOW = { assigned: ['on_the_way'], on_the_way: ['arrived'], arrived: ['done'] };
  const YARD_WORKER_PAY = 50; // flat per standard visit — INTERNAL ONLY, never serialized to customers
  const isActiveYardMember = (u) => {
    if (!u || u.role !== 'customer') return false;
    const plan = membershipPlanOf(u);
    return plan.status === 'active' && (plan.type === 'yard' || plan.type === 'plus');
  };
  if (p === '/api/admin/yard-visits' && req.method === 'GET') {
    if (!requireRole(user, ['admin'], res)) return;
    const from = cleanDate(url.searchParams.get('from') || '');
    const to = cleanDate(url.searchParams.get('to') || '');
    let list = db.yardVisits.slice();
    if (from) list = list.filter(v => v.date >= from);
    if (to) list = list.filter(v => v.date <= to);
    list.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : (a.createdAt < b.createdAt ? -1 : 1));
    return send(res, 200, { visits: list.map(publicYardVisit) });
  }
  if (p === '/api/admin/yard-visits' && req.method === 'POST') {
    if (!requireRole(user, ['admin'], res)) return;
    const b = await readBody(req);
    const target = db.users.find(u => u.id === cleanText(b.userId, 60));
    if (!target) return send(res, 404, { error: 'customer not found' });
    if (!isActiveYardMember(target)) return send(res, 400, { error: 'customer does not have an active Yard Care or HomeCare Plus membership' });
    const date = yardDateOk(b.date);
    if (!date) return send(res, 400, { error: 'valid date required as YYYY-MM-DD' });
    const tPlan = membershipPlanOf(target);
    const v = { id: id('YV'), userId: target.id, date, status: 'scheduled', notes: cleanText(b.notes, 500), createdAt: new Date().toISOString(),
      source: 'manual', period: date.slice(0, 7), planKey: tPlan.planKey || null, assignedWorkerId: null, beforePhoto: null, afterPhoto: null, completedAt: null, workerPay: null };
    let assignTo = null;
    if (b.assignedWorkerId) {
      assignTo = db.users.find(x => x.id === cleanText(b.assignedWorkerId, 60) && x.role === 'worker' && x.status === 'active') || null;
      if (!assignTo) return send(res, 400, { error: 'worker not found or not active' });
      v.assignedWorkerId = assignTo.id; v.status = 'assigned';
    }
    db.yardVisits.push(v); save();
    if (assignTo) { notify(assignTo.id, 'yard', 'You were assigned a yard visit on ' + v.date + '. Open the app — "My yard visits" — for the address.', { type: 'workerYardVisit', id: v.id }); emitYardAssigned(v); }
    return send(res, 201, { visit: publicYardVisit(v) });
  }
  const yvMatch = p.match(/^\/api\/admin\/yard-visits\/([\w-]+)$/);
  if (yvMatch && req.method === 'PATCH') {
    if (!requireRole(user, ['admin'], res)) return;
    const v = db.yardVisits.find(x => x.id === yvMatch[1]);
    if (!v) return send(res, 404, { error: 'yard visit not found' });
    const b = await readBody(req);
    if (b.date !== undefined) {
      const date = yardDateOk(b.date);
      if (!date) return send(res, 400, { error: 'valid date required as YYYY-MM-DD' });
      v.date = date;
      // v80.26: the Team moving the date IS the answer to a member's
      // reschedule ask — the ask is resolved and leaves the record.
      if (v.rescheduleAsk) v.rescheduleAsk = null;
    }
    if (b.status !== undefined) {
      if (!['proposed', 'scheduled', 'assigned', 'on_the_way', 'arrived', 'done', 'cancelled'].includes(b.status)) return send(res, 400, { error: 'invalid yard visit status' });
      v.status = b.status;
      if (b.status === 'done' && !v.completedAt) { v.completedAt = new Date().toISOString(); if (v.assignedWorkerId && v.workerPay == null) v.workerPay = YARD_WORKER_PAY; }
      if ((b.status === 'done' || b.status === 'cancelled') && v.rescheduleAsk) v.rescheduleAsk = null;
    }
    if (b.notes !== undefined) v.notes = cleanText(b.notes, 500);
    // v25 (B1): assignment. Assigning IS the address release for yard
    // visits (Gabriel's rule: address/time are released the moment a
    // worker is on the job) — the worker's own view carries the address;
    // no other worker ever sees the visit. Only ACTIVE workers qualify.
    let assignedNow = null;
    if (b.assignedWorkerId !== undefined) {
      if (b.assignedWorkerId === null || b.assignedWorkerId === '') {
        if (v.status === 'assigned') v.status = 'scheduled';
        v.assignedWorkerId = null;
      } else {
        const w = db.users.find(x => x.id === cleanText(b.assignedWorkerId, 60) && x.role === 'worker' && x.status === 'active');
        if (!w) return send(res, 400, { error: 'worker not found or not active' });
        if (v.status === 'done' || v.status === 'cancelled') return send(res, 400, { error: 'cannot assign a ' + v.status + ' visit' });
        const changed = v.assignedWorkerId !== w.id;
        v.assignedWorkerId = w.id;
        if (v.status === 'proposed' || v.status === 'scheduled') v.status = 'assigned';
        if (changed) assignedNow = w;
      }
    }
    save();
    if (assignedNow) { notify(assignedNow.id, 'yard', 'You were assigned a yard visit on ' + v.date + '. Open the app — "My yard visits" — for the address.', { type: 'workerYardVisit', id: v.id }); emitYardAssigned(v); }
    return send(res, 200, { visit: publicYardVisit(v) });
  }
  if (yvMatch && req.method === 'DELETE') {
    if (!requireRole(user, ['admin'], res)) return;
    const idx = db.yardVisits.findIndex(x => x.id === yvMatch[1]);
    if (idx === -1) return send(res, 404, { error: 'yard visit not found' });
    const removed = db.yardVisits.splice(idx, 1)[0];
    save(); return send(res, 200, { ok: true, deleted: removed.id });
  }
  if (p === '/api/me/yard-visits' && req.method === 'GET') {
    if (!user) return send(res, 401, { error: 'login required' });
    // Customer view (v80.26, audit P1-13): the REAL visit picture — date,
    // status, the assigned technician's NAME (the same name the customer
    // already sees on their job cards; never a phone or any contact
    // channel — the Team stays the only middleman), the visit notes and
    // the member's own pending reschedule ask — plus the LAST completed
    // visit with its AFTER photo as proof of service. The internal
    // worker pay and the before photo are never part of this payload.
    const yardTechName = (v) => { const w = v.assignedWorkerId ? db.users.find(x => x.id === v.assignedWorkerId) : null; return w ? (w.name || '') : ''; };
    const mine = db.yardVisits.filter(v => v.userId === user.id)
      .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : (a.createdAt < b.createdAt ? -1 : 1))
      .map(v => ({ id: v.id, date: v.date, status: v.status, notes: v.notes || '', assignedWorkerName: yardTechName(v), rescheduleAsk: v.rescheduleAsk ? { date: v.rescheduleAsk.date, at: v.rescheduleAsk.at || null } : null }));
    const doneList = db.yardVisits.filter(v => v.userId === user.id && v.status === 'done')
      .sort((a, b) => ((a.completedAt || a.date) < (b.completedAt || b.date) ? 1 : -1));
    const last = doneList[0] || null;
    return send(res, 200, { visits: mine, lastCompleted: last ? { id: last.id, date: last.date, completedAt: last.completedAt || null, afterPhoto: last.afterPhoto || null, assignedWorkerName: yardTechName(last) } : null });
  }
  // v80.26 (P1-13): the yard card's reschedule/help path. The member
  // ASKS — a date (+ optional note) recorded on the visit itself — and
  // the Team confirms: nothing moves until Gabriel reschedules from the
  // Yard Calendar (which clears the ask). The ask also lands in the
  // admin bell with a structured target on the Yard Calendar route.
  const yvAskMatch = p.match(/^\/api\/me\/yard-visits\/([\w-]+)\/reschedule$/);
  if (yvAskMatch && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    const v = db.yardVisits.find(x => x.id === yvAskMatch[1]);
    if (!v || v.userId !== user.id) return send(res, 404, { error: 'yard visit not found' });
    if (v.status === 'done' || v.status === 'cancelled') return send(res, 409, { error: 'this visit is already ' + v.status });
    const b = await readBody(req);
    if (b.clear) { v.rescheduleAsk = null; save(); return send(res, 200, { ok: true, rescheduleAsk: null }); }
    const date = yardDateOk(b.date);
    if (!date) return send(res, 400, { error: 'valid date required as YYYY-MM-DD' });
    v.rescheduleAsk = { date, note: cleanText(b.note, 300), at: new Date().toISOString() };
    save();
    notifyAdmins('yard', (user.name || 'A member') + ' asked to move their yard visit ' + v.id + ' from ' + v.date + ' to ' + date + (v.rescheduleAsk.note ? ' — "' + v.rescheduleAsk.note + '"' : '') + '. See the Yard Calendar.', { type: 'adminYard' });
    return send(res, 200, { ok: true, rescheduleAsk: { date: v.rescheduleAsk.date, at: v.rescheduleAsk.at } });
  }

  // ---------- Yard visits: worker flow (v25, B1) ----------
  // The assigned worker runs his visit from his own panel: Assigned ->
  // On my way -> Arrived -> Done, strictly in that order, and Done is
  // refused until a BEFORE and an AFTER photo are on the visit (same
  // data-URL photo pattern the request flow uses). Completing stamps
  // completedAt + the internal flat workerPay ($50) on the record — the
  // pay is only ever exposed by the ADMIN serializer above.
  if (p === '/api/worker/yard-visits' && req.method === 'GET') {
    if (!requireRole(user, ['worker'], res)) return;
    const mine = db.yardVisits.filter(v => v.assignedWorkerId === user.id)
      .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : (a.createdAt < b.createdAt ? -1 : 1))
      .map(workerYardVisit);
    return send(res, 200, { visits: mine });
  }
  const wYvMatch = p.match(/^\/api\/worker\/yard-visits\/([\w-]+)$/);
  if (wYvMatch && req.method === 'PATCH') {
    if (!requireRole(user, ['worker'], res)) return;
    const v = db.yardVisits.find(x => x.id === wYvMatch[1]);
    if (!v) return send(res, 404, { error: 'yard visit not found' });
    if (v.assignedWorkerId !== user.id) return send(res, 403, { error: 'not your yard visit' });
    const b = await readBody(req);
    const photoOk = isPhotoDataUrl; // v101: the one strict structural rule everywhere (ALTA-2/M21)
    for (const key of ['beforePhoto', 'afterPhoto']) {
      if (b[key] !== undefined) {
        if (v.status === 'done') return send(res, 409, { error: 'this visit is already done' });
        if (!photoOk(b[key])) return send(res, 400, { error: key + ' must be an image' });
        v[key] = b[key];
      }
    }
    if (b.status !== undefined) {
      const next = YARD_WORKER_FLOW[v.status] || [];
      if (!next.includes(b.status)) return send(res, 409, { error: 'cannot move a yard visit from "' + v.status + '" to "' + b.status + '"' });
      if (b.status === 'done') {
        if (!v.beforePhoto || !v.afterPhoto) return send(res, 400, { error: 'a BEFORE photo and an AFTER photo are required to finish a yard visit' });
        v.completedAt = new Date().toISOString();
        v.workerPay = YARD_WORKER_PAY;
        notifyAdmins('yard', user.name + ' completed yard visit ' + v.id + ' (' + v.date + ') — photos are in the Yard Calendar.', { type: 'adminYard' });
        const member = db.users.find(x => x.id === v.userId);
        if (member) notify(member.id, 'yard', 'Your yard visit on ' + v.date + ' is done — the after photo is in your membership card.', { type: 'yardVisit', id: v.id });
      }
      v.status = b.status;
    }
    save();
    return send(res, 200, { visit: workerYardVisit(v) });
  }

  // ---------- notifications ----------
  // ---------- Web Push subscriptions (v66) ----------
  if (p === '/api/push/key' && req.method === 'GET') {
    return send(res, 200, { publicKey: vapidKeys().publicKey });
  }
  if (p === '/api/push/subscribe' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    const b = await readBody(req);
    const sub = (b && b.subscription) || b || {};
    const endpoint = String(sub.endpoint || '');
    const p256dh = sub.keys && String(sub.keys.p256dh || '');
    const auth = sub.keys && String(sub.keys.auth || '');
    let okShape = /^https:\/\//.test(endpoint) || /^http:\/\/127\.0\.0\.1/.test(endpoint);
    try { if (Buffer.from(p256dh, 'base64url').length !== 65 || Buffer.from(auth, 'base64url').length < 12) okShape = false; } catch (e) { okShape = false; }
    if (!okShape) return send(res, 400, { error: 'invalid subscription' });
    if (!db.pushSubs) db.pushSubs = {};
    const mine = db.pushSubs[user.id] || (db.pushSubs[user.id] = []);
    const isNew = !mine.some(x => x.endpoint === endpoint);
    if (isNew) { mine.push({ endpoint, keys: { p256dh, auth }, at: new Date().toISOString() }); while (mine.length > 5) mine.shift(); }
    save();
    if (isNew) sendPushToUser(user.id, { type: 'welcome', text: '🔔 Push notifications are ON — job alerts will reach you even with the app closed. · Notificaciones push ACTIVADAS.' }).catch(() => {});
    return send(res, 200, { ok: true, isNew });
  }
  if (p === '/api/push/unsubscribe' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    const b = await readBody(req);
    if (db.pushSubs && db.pushSubs[user.id]) { db.pushSubs[user.id] = db.pushSubs[user.id].filter(x => x.endpoint !== String((b && b.endpoint) || '')); save(); }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/notifications' && req.method === 'GET') {
    if (!user) return send(res, 401, { error: 'login required' });
    const mine = (db.notifications || []).filter(n => n.userId === user.id).slice(-100).reverse();
    return send(res, 200, { notifications: mine, unread: mine.filter(n => !n.read).length });
  }
  if (p === '/api/notifications/read' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: 'login required' });
    const b = await readBody(req);
    (db.notifications || []).forEach(n => { if (n.userId === user.id && (!Array.isArray(b.ids) || b.ids.includes(n.id))) n.read = true; });
    save(); return send(res, 200, { ok: true });
  }

  // v111: unknown API paths keep the JSON error exactly as always; an
  // unknown WEB path gets the branded 404 (NOT_FOUND_HTML, above).
  if (p.startsWith('/api/')) return send(res, 404, { error: 'not found' });
  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
  return res.end(NOT_FOUND_HTML);
}

loadFromSupabase().then(() => { ensureWorkerClasses(); if (pruneExpiredSessions()) save(); server.listen(PORT, () => console.log('GHS app running on port ' + PORT)); });
