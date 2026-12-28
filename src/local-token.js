/**
 * local-token — the per-user credential for the Bridge's local API.
 *
 * Loopback TCP is shared by every account and every process on the machine,
 * so "the request came from 127.0.0.1" proves nothing about who sent it. The
 * Bridge therefore accepts a native caller only when it presents this token,
 * which lives in a file only the owning OS user can read:
 *
 *   ~/.empir3-bridge/nonce        (POSIX 0600 in a 0700 directory,
 *                                  Windows: inheritance removed, owner-only ACL)
 *
 * The file name is historical (it used to hold a per-launch browser nonce);
 * keeping it lets existing first-party clients find the token unchanged.
 * Clients send it in the `X-Empir3-Nonce` header, never in a URL.
 *
 * The same secret is the root for derived keys, each bound to its own label
 * so one can never stand in for another:
 *   - identity proofs: a client sends a random challenge to the listener it
 *     dialed and checks HMAC(identity key, "service|host|port|challenge")
 *     before it sends the token, commands or typed text. The proof names the
 *     listener that produced it, so a program squatting on a free Bridge port
 *     cannot relay a proof from another Bridge listener (the CDP bridge, a
 *     scale sibling, the other address family). Clients check before EVERY
 *     credentialed request and dial an IP literal, never `localhost`.
 *   - console launch links: single-use, short-lived `?launch=` tokens that the
 *     tray, the desktop app and the Bridge itself mint to open the console.
 * Console sessions are NOT derived from the token: they are random values held
 * in the running server's memory (createUiSessionStore), so a Bridge restart
 * signs every console out and a value captured by an impostor is worthless.
 *
 * Pure CommonJS so the TypeScript daemon, the plain-JS launchers, the Electron
 * shell and the .mjs tests all load the same code.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const LOCAL_TOKEN_HEADER = 'X-Empir3-Nonce';
const LOCAL_TOKEN_ENV = 'EMPIR3_BRIDGE_NONCE';
const LOCAL_TOKEN_FILE_NAME = 'nonce';
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const CHALLENGE_PATTERN = /^[0-9a-f]{32,128}$/;
const PROOF_PATTERN = /^[0-9a-f]{64}$/;

/** HttpOnly page cookie: decides only whether a console page renders. */
const UI_SESSION_COOKIE = 'empir3_bridge_ui';
/** Header the console sends on every same-origin API call. Its value lives in
 * the console origin's localStorage, which no other port, origin or local
 * account can read; the cookie alone grants no API access. */
const UI_SESSION_HEADER = 'X-Empir3-Session';
const UI_SESSION_STORAGE_KEY = 'empir3_bridge_session';
const UI_SESSION_WS_PROTOCOL_PREFIX = 'empir3.session.';
/** A console unused for this long signs out (each authenticated use renews). */
const UI_SESSION_IDLE_MS = 12 * 60 * 60 * 1000;
/** Hard cap on one console session, renewed or not. */
const UI_SESSION_MAX_MS = 7 * 24 * 60 * 60 * 1000;
const UI_LAUNCH_TTL_MS = 2 * 60 * 1000;
/** The Bridge's own browser may open its first tab before the wrapper listens. */
const UI_LAUNCH_STARTUP_TTL_MS = 10 * 60 * 1000;

const LABEL_IDENTITY = 'empir3-bridge/identity/v2';
const LABEL_UI_LAUNCH = 'empir3-bridge/ui-launch/v1';

function localTokenDir(home) {
  return path.join(home || os.homedir(), '.empir3-bridge');
}

function localTokenFile(home) {
  return path.join(localTokenDir(home), LOCAL_TOKEN_FILE_NAME);
}

function isWellFormedLocalToken(value) {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

/** Token for a client: an explicit env override, else the owner-only file. */
function readLocalToken({ env = process.env, home } = {}) {
  const explicit = String(env[LOCAL_TOKEN_ENV] || env.BRIDGE_NONCE || '').trim();
  if (explicit) return explicit;
  try {
    return fs.readFileSync(localTokenFile(home), 'utf8').trim();
  } catch {
    return '';
  }
}

function currentWindowsUserSid() {
  try {
    const out = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
    const match = out.match(/"(S-1-[0-9-]+)"/);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

/** Windows: drop inherited ACEs and grant only the current user. Best effort —
 * the per-user profile ACL already keeps other non-admin accounts out. */
function restrictWindowsAcl(file, { log } = {}) {
  const sid = currentWindowsUserSid();
  const principal = sid ? `*${sid}` : (process.env.USERNAME ? `${process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\` : ''}${process.env.USERNAME}` : '');
  if (!principal) {
    log?.('could not resolve the current Windows user; the token file keeps the profile ACL');
    return false;
  }
  try {
    execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${principal}:F`], { windowsHide: true, timeout: 15_000, stdio: 'ignore' });
    return true;
  } catch (error) {
    log?.(`could not restrict the token file ACL: ${error?.message || error}`);
    return false;
  }
}

function ensurePrivateDir(dir, platform) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform === 'win32') return;
  try {
    const st = fs.statSync(dir);
    // Others must never be able to replace the token file.
    if ((st.mode & 0o022) !== 0) fs.chmodSync(dir, (st.mode & 0o777) & ~0o022);
  } catch { /* best effort */ }
}

/** POSIX: the file must belong to us and be unreadable by anyone else. */
function filePrivate(file, platform) {
  if (platform === 'win32') return true;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    return (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

function writePrivateFile(file, content, { platform, log, hardenAcl = true } = {}) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    if (platform === 'win32') {
      if (hardenAcl) restrictWindowsAcl(tmp, { log });
    } else {
      fs.chmodSync(tmp, 0o600);
    }
    try {
      fs.renameSync(tmp, file);
    } catch (error) {
      // A replaced file must never survive with a weaker ACL/mode.
      try { fs.rmSync(file, { force: true }); } catch {}
      fs.renameSync(tmp, file);
    }
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

/**
 * Daemon side: the token every launcher hands its bundles. An explicit
 * EMPIR3_BRIDGE_NONCE (a sibling inheriting its parent's token, an isolated
 * test) wins and leaves the owner's file untouched. Otherwise reuse the
 * owner-only file, or create a fresh 32-byte token when it is missing,
 * malformed (pre-0.4.14 files held a short per-launch nonce), or readable by
 * someone else.
 */
function ensureLocalToken({ env = process.env, home, platform = process.platform, log, hardenAcl = true } = {}) {
  const explicit = String(env[LOCAL_TOKEN_ENV] || '').trim();
  if (explicit) return { token: explicit, source: 'env', file: null, created: false };
  const dir = localTokenDir(home);
  const file = localTokenFile(home);
  ensurePrivateDir(dir, platform);
  let existing = '';
  try { existing = fs.readFileSync(file, 'utf8').trim(); } catch { /* missing */ }
  if (isWellFormedLocalToken(existing) && filePrivate(file, platform)) {
    return { token: existing, source: 'file', file, created: false };
  }
  const token = crypto.randomBytes(32).toString('hex');
  writePrivateFile(file, token, { platform, log, hardenAcl });
  return { token, source: 'file', file, created: true };
}

function deriveKey(token, label) {
  return crypto.createHmac('sha256', String(token)).update(label).digest();
}

function mac(token, label, message) {
  return crypto.createHmac('sha256', deriveKey(token, label)).update(String(message)).digest('hex');
}

function equalHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

/** Constant-time comparison for a presented token. */
function tokensEqual(presented, expected) {
  if (!presented || !expected) return false;
  const a = Buffer.from(String(presented), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); } catch { return false; }
}

function newChallenge() {
  return crypto.randomBytes(32).toString('hex');
}

function isValidChallenge(value) {
  return typeof value === 'string' && CHALLENGE_PATTERN.test(value);
}

const IDENTITY_SERVICES = new Set(['wrapper', 'cdp']);

/** Canonical form of a listener or dialed address: brackets and the IPv4
 * mapping prefix removed, `localhost` as the IPv4 literal clients dial. */
function normalizeListenerHost(host) {
  let value = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (value.startsWith('::ffff:') && value.includes('.')) value = value.slice(7);
  if (value === 'localhost') value = '127.0.0.1';
  if (value === '0:0:0:0:0:0:0:1') value = '::1';
  return value;
}

/** "service|host|port" for a listener, or '' when any part is missing. */
function identityBinding({ service, host, port } = {}) {
  if (!IDENTITY_SERVICES.has(service)) return '';
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) return '';
  const h = normalizeListenerHost(host);
  if (!h || !/^[0-9a-f.:]+$/.test(h)) return '';
  return `${service}|${h}|${p}`;
}

/** The listener an accepted socket belongs to (server side). */
function listenerBinding(service, socket, fallback = {}) {
  return {
    service,
    host: (socket && socket.localAddress) || fallback.host,
    port: (socket && socket.localPort) || fallback.port,
  };
}

/** HMAC proof that the listener named by `binding` holds the token. */
function identityProof(token, challenge, binding) {
  const bound = identityBinding(binding);
  if (!token || !bound || !isValidChallenge(challenge)) return '';
  return mac(token, LABEL_IDENTITY, `${bound}|${challenge}`);
}

function verifyIdentityProof(token, challenge, proof, binding) {
  if (typeof proof !== 'string' || !PROOF_PATTERN.test(proof)) return false;
  const expected = identityProof(token, challenge, binding);
  return !!expected && equalHex(expected, proof);
}

/**
 * Where a client should actually connect. `localhost` resolves to ::1 first
 * on many systems, and another account may hold [::1]:<port> while the
 * Bridge holds 127.0.0.1:<port>; dialing the literal leaves no such gap.
 */
function canonicalBridgeBase(baseUrl) {
  const url = new URL(String(baseUrl || ''));
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return `${url.protocol}//${url.host}`;
}

/** The binding a client expects from the listener at `baseUrl`. */
function bridgeEndpoint(baseUrl, service = 'wrapper') {
  const base = canonicalBridgeBase(baseUrl);
  const url = new URL(base);
  const port = url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? '443' : '80');
  return { base, binding: { service, host: url.hostname, port: Number(port) } };
}

function signedValue(prefix, label, token, { now = Date.now(), ttlMs }) {
  const exp = (now + ttlMs).toString(36);
  const id = crypto.randomBytes(16).toString('hex');
  const body = `${prefix}.${exp}.${id}`;
  return `${body}.${mac(token, label, body)}`;
}

function verifySignedValue(prefix, label, token, value, { now = Date.now(), maxTtlMs }) {
  if (!token || typeof value !== 'string' || value.length > 200) return null;
  const match = value.match(new RegExp(`^(${prefix}\\.([0-9a-z]{1,12})\\.([0-9a-f]{32}))\\.([0-9a-f]{64})$`));
  if (!match) return null;
  const exp = parseInt(match[2], 36);
  if (!Number.isFinite(exp) || exp <= now || exp > now + maxTtlMs + 60_000) return null;
  if (!equalHex(mac(token, label, match[1]), match[4])) return null;
  return { id: match[3], exp };
}

function mintUiLaunchToken(token, { now = Date.now(), ttlMs = UI_LAUNCH_TTL_MS } = {}) {
  return signedValue('l1', LABEL_UI_LAUNCH, token, { now, ttlMs: Math.min(ttlMs, UI_LAUNCH_STARTUP_TTL_MS) });
}

/** Returns { id, exp } for a genuine unexpired launch token, else null. The
 * server enforces single use by remembering consumed ids until they expire. */
function verifyUiLaunchToken(token, value, { now = Date.now() } = {}) {
  return verifySignedValue('l1', LABEL_UI_LAUNCH, token, value, { now, maxTtlMs: UI_LAUNCH_STARTUP_TTL_MS });
}

function uiSessionCookieHeader(value, { maxAgeMs = UI_SESSION_MAX_MS } = {}) {
  return `${UI_SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}`;
}

const SESSION_PART = /^([0-9a-f]{32})\.([0-9a-f]{64})$/;

/**
 * Console sessions, held only in this process. Each session has two halves:
 *   - page: the HttpOnly SameSite=Strict cookie that lets a console page
 *     render. Browsers send cookies to every port of a host, so this half may
 *     reach another local listener; on its own it opens no API.
 *   - key:  the API credential (X-Empir3-Session header or the WebSocket
 *     subprotocol), kept in the console origin's localStorage.
 * Both are random, created only when a launch link is consumed, renewed by
 * use within an idle window and a hard cap, and lost when the process exits.
 */
function createUiSessionStore({ idleMs = UI_SESSION_IDLE_MS, maxMs = UI_SESSION_MAX_MS, maxSessions = 32, now = () => Date.now() } = {}) {
  const sessions = new Map(); // id -> { page, key, created, expires }
  const prune = () => {
    const t = now();
    for (const [id, s] of sessions) if (s.expires <= t || s.created + maxMs <= t) sessions.delete(id);
  };
  const touch = (s) => { s.expires = Math.min(now() + idleMs, s.created + maxMs); };
  const find = (value, half) => {
    if (typeof value !== 'string' || value.length > 200) return null;
    const match = value.match(SESSION_PART);
    if (!match) return null;
    prune();
    const s = sessions.get(match[1]);
    if (!s || !equalHex(s[half], match[2])) return null;
    return s;
  };
  return {
    create() {
      prune();
      while (sessions.size >= maxSessions) {
        let oldest = null;
        for (const [id, s] of sessions) if (!oldest || s.created < sessions.get(oldest).created) oldest = id;
        sessions.delete(oldest);
      }
      const id = crypto.randomBytes(16).toString('hex');
      const s = { page: crypto.randomBytes(32).toString('hex'), key: crypto.randomBytes(32).toString('hex'), created: now(), expires: 0 };
      touch(s);
      sessions.set(id, s);
      return { cookie: `${id}.${s.page}`, key: `${id}.${s.key}` };
    },
    /** Page cookie check; renews the session. */
    page(value) {
      const s = find(value, 'page');
      if (!s) return false;
      touch(s);
      return true;
    },
    /** API key check (header or socket subprotocol); renews the session. */
    api(value) {
      const s = find(value, 'key');
      if (!s) return false;
      touch(s);
      return true;
    },
    /** A fresh page cookie for the session that owns this API key. */
    pageCookieForKey(value) {
      const s = find(value, 'key');
      if (!s) return '';
      touch(s);
      return `${String(value).slice(0, 32)}.${s.page}`;
    },
    size() { prune(); return sessions.size; },
    clear() { sessions.clear(); },
  };
}

/** The console session key a WebSocket offered as a subprotocol. */
function sessionKeyFromWebSocketProtocols(header) {
  const raw = Array.isArray(header) ? header.join(',') : String(header || '');
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (value.startsWith(UI_SESSION_WS_PROTOCOL_PREFIX)) return value.slice(UI_SESSION_WS_PROTOCOL_PREFIX.length);
  }
  return '';
}

function readCookie(header, name) {
  const raw = Array.isArray(header) ? header.join('; ') : String(header || '');
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return '';
}

function impostorMessage(baseUrl) {
  let where = String(baseUrl || '');
  try { where = `port ${new URL(baseUrl).port || '80'}`; } catch { /* keep raw */ }
  return `Another program is answering on ${where}, and it could not prove it is your Empir3 Bridge. Nothing was sent to it. Quit that program, or restart the Empir3 Bridge from its tray icon or app.`;
}

/**
 * Client side: prove the listener at `baseUrl` is this user's Bridge `service`
 * ('wrapper' on /api/health, 'cdp' on /identity) before trusting it. Sends
 * only a random challenge; the token never leaves this process. Call it before
 * every credentialed request and send that request to the returned `base`:
 * a cached "verified" flag would trust whatever answers the port later.
 */
async function verifyBridgeIdentity(baseUrl, { token, service = 'wrapper', fetchImpl = globalThis.fetch, timeoutMs = 3000, path: healthPath } = {}) {
  let endpoint;
  try { endpoint = bridgeEndpoint(baseUrl, service); } catch (error) {
    return { ok: false, reachable: false, reason: 'bad-url', error: error?.message || String(error) };
  }
  const probePath = healthPath || (service === 'cdp' ? '/identity' : '/api/health');
  const challenge = newChallenge();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let response;
  try {
    response = await fetchImpl(`${endpoint.base}${probePath}${probePath.includes('?') ? '&' : '?'}challenge=${challenge}`, controller ? { signal: controller.signal } : {});
  } catch (error) {
    return { ok: false, reachable: false, reason: 'unreachable', error: error?.message || String(error), base: endpoint.base };
  } finally {
    if (timer) clearTimeout(timer);
  }
  let body = null;
  try { body = await response.json(); } catch { /* not JSON */ }
  if (!response.ok || !body || typeof body !== 'object') return { ok: false, reachable: true, reason: 'bad-response', status: response.status, base: endpoint.base };
  if (!token) return { ok: false, reachable: true, reason: 'no-token', body, base: endpoint.base };
  if (!verifyIdentityProof(token, challenge, body.proof, endpoint.binding)) {
    return { ok: false, reachable: true, reason: body.proof ? 'wrong-proof' : 'no-proof', body, base: endpoint.base };
  }
  return { ok: true, reachable: true, body, base: endpoint.base };
}

module.exports = {
  LOCAL_TOKEN_HEADER,
  LOCAL_TOKEN_ENV,
  LOCAL_TOKEN_FILE_NAME,
  UI_SESSION_COOKIE,
  UI_SESSION_HEADER,
  UI_SESSION_STORAGE_KEY,
  UI_SESSION_WS_PROTOCOL_PREFIX,
  UI_SESSION_IDLE_MS,
  UI_SESSION_MAX_MS,
  UI_LAUNCH_TTL_MS,
  UI_LAUNCH_STARTUP_TTL_MS,
  localTokenDir,
  localTokenFile,
  isWellFormedLocalToken,
  readLocalToken,
  ensureLocalToken,
  restrictWindowsAcl,
  tokensEqual,
  newChallenge,
  isValidChallenge,
  normalizeListenerHost,
  identityBinding,
  listenerBinding,
  identityProof,
  verifyIdentityProof,
  canonicalBridgeBase,
  bridgeEndpoint,
  mintUiLaunchToken,
  verifyUiLaunchToken,
  uiSessionCookieHeader,
  createUiSessionStore,
  sessionKeyFromWebSocketProtocols,
  readCookie,
  impostorMessage,
  verifyBridgeIdentity,
};
