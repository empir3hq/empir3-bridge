/**
 * empir3-url — the ONE place server / ws URL normalization lives.
 *
 * Extracted (Phase 8) from the duplicated copies in `pair-claim.ts` and
 * `server.ts`, which had already been hand-synced once with a "keep these in
 * sync" comment — the third consumer (enroll.js) is why the extraction
 * happened now instead of a third copy.
 *
 * Pure CJS like platform-profile/sync-limits so it loads identically from the
 * TS daemon, the bootstrapper context, headless-entry.js, and the .mjs tests.
 */

'use strict';

const DEFAULT_EMPIR3_SERVER = 'https://app.empir3.com';
const LOCAL_DEV_EMPIR3_SERVER = 'http://localhost:3005';

const DNS_LABEL = '[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?';
const DNS_NAME = new RegExp(`^(?:${DNS_LABEL}[.])*${DNS_LABEL}[.]?$`);

/** DNS name (punycode included), IPv4 literal, or bracketed IPv6 literal. */
function isServerHostname(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host || host.length > 253) return false;
  if (/^\[[0-9a-f:.]+\]$/.test(host)) return true;
  return DNS_NAME.test(host);
}

/** Normalize any user/server-supplied base URL to `https://host[:port][/path]`
 *  with no trailing slash, defaulting to production on garbage. Bare
 *  localhost-ish hosts get http, everything else https. */
function normalizeServer(input) {
  const raw = String(input || '').trim();
  if (!raw) return DEFAULT_EMPIR3_SERVER;
  const withProtocol = /^https?:\/\//i.test(raw)
    ? raw
    : (/^(localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(raw) ? `http://${raw}` : `https://${raw}`);
  try {
    const u = new URL(withProtocol);
    // WHATWG URL keeps characters such as `"`, `=`, `(` in an opaque host.
    // A server address is a DNS name or an IP literal, nothing else: this
    // value reaches console markup and must never carry markup itself.
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || !isServerHostname(u.hostname)) return DEFAULT_EMPIR3_SERVER;
    u.pathname = u.pathname.replace(/\/+$/, '');
    if (u.pathname === '/') u.pathname = '';
    u.search = '';
    u.hash = '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return DEFAULT_EMPIR3_SERVER;
  }
}

function classifyServer(serverUrl) {
  const normalized = normalizeServer(serverUrl);
  let host = '';
  try { host = new URL(normalized).host.toLowerCase(); } catch { /* keep '' */ }
  if (normalized === DEFAULT_EMPIR3_SERVER || host === 'app.empir3.com') return 'production';
  if (normalized === LOCAL_DEV_EMPIR3_SERVER || host === 'localhost:3005' || host === '127.0.0.1:3005') return 'local-dev';
  return 'custom';
}

function defaultWsUrl(serverUrl) {
  try {
    const u = new URL(normalizeServer(serverUrl));
    u.protocol = u.protocol === 'http:' ? 'ws:' : 'wss:';
    u.pathname = '/ws';
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    return 'wss://app.empir3.com/ws';
  }
}

/** A stored/offered wsUrl wins unless it is missing, malformed, or points at
 *  the legacy /relay path (which direct-edit forwarding must not use). */
function normalizeWsUrl(wsUrl, serverUrl) {
  const fallback = defaultWsUrl(serverUrl);
  if (!wsUrl) return fallback;
  try {
    const u = new URL(wsUrl);
    if (u.pathname.replace(/\/+$/, '') === '/relay') return fallback;
    return u.toString();
  } catch {
    return fallback;
  }
}

const INSECURE_SERVER_MESSAGE = 'The Empir3 server address must use https:// (http:// is allowed only for localhost).';

/** True for the loopback names a dev lane uses. Exact match only: a prefix
 *  test would let `localhost.evil.com` or `127.0.0.1.evil.com` through. */
function isLoopbackHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (!h) return false;
  if (h === 'localhost' || h === '::1') return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return !!m && m.slice(1).every(part => Number(part) <= 255);
}

/** The ONE transport rule for anything that carries a Bridge credential:
 *  https/wss everywhere, plain http/ws only to a loopback address. */
function isSecureTransportUrl(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { return false; }
  if (u.protocol === 'https:' || u.protocol === 'wss:') return !!u.hostname;
  if (u.protocol === 'http:' || u.protocol === 'ws:') return isLoopbackHostname(u.hostname);
  return false;
}

function originOf(url) {
  try { return new URL(url).origin.toLowerCase(); } catch { return ''; }
}

function hostnameOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

/** Adopt the ISSUER's origin, not whatever URLs a pairing/enroll response
 *  offers. The server we contacted (and authenticated to) stays the server;
 *  an offered relay URL is kept only when it is on the same host and both it
 *  and the server use a secure transport. Anything else falls back to the
 *  default relay of the contacted server (this also refuses a wss -> ws
 *  downgrade on the same host). `ignored` is true when the response tried to
 *  move the server to another origin or the relay to another host/transport. */
function resolveIssuedUrls(contactedServer, offeredServerUrl, offeredWsUrl) {
  const serverUrl = normalizeServer(contactedServer);
  let ignored = false;
  if (offeredServerUrl) {
    const offered = normalizeServer(offeredServerUrl);
    if (originOf(offered) !== originOf(serverUrl)) ignored = true;
  }
  let wsUrl = defaultWsUrl(serverUrl);
  if (offeredWsUrl) {
    const candidate = normalizeWsUrl(offeredWsUrl, serverUrl);
    const sameHost = !!hostnameOf(candidate) && hostnameOf(candidate) === hostnameOf(serverUrl);
    let wsScheme = false;
    try { const p = new URL(candidate).protocol; wsScheme = p === 'ws:' || p === 'wss:'; } catch { /* keep false */ }
    const downgrade = (() => {
      try { return new URL(serverUrl).protocol === 'https:' && new URL(candidate).protocol !== 'wss:'; } catch { return true; }
    })();
    if (sameHost && wsScheme && !downgrade && isSecureTransportUrl(candidate) && isSecureTransportUrl(serverUrl)) {
      wsUrl = candidate;
    } else if (candidate !== wsUrl) {
      ignored = true;
    }
  }
  return { serverUrl, wsUrl, ignored };
}

module.exports = {
  INSECURE_SERVER_MESSAGE,
  isLoopbackHostname,
  isSecureTransportUrl,
  resolveIssuedUrls,
  DEFAULT_EMPIR3_SERVER,
  LOCAL_DEV_EMPIR3_SERVER,
  isServerHostname,
  normalizeServer,
  classifyServer,
  defaultWsUrl,
  normalizeWsUrl,
};
