import { isIP } from 'node:net';

function normalizedHost(hostname) {
  // "localhost." and "localhost" name the same host; a trailing root dot must
  // not move a loopback name out of the loopback checks below.
  return String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
}

function isPrivateIPv4Octets(octets) {
  const [a, b] = octets;
  return a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || a >= 224;
}

/**
 * Parse an IPv6 literal (brackets already stripped) into its 16 bytes, or
 * null. Classification works on bytes, never on string prefixes: the WHATWG
 * URL parser serialises an IPv4-mapped literal as hex ([::ffff:7f00:1]), so a
 * "::ffff:" + dotted-quad prefix test silently classifies loopback as public.
 */
export function parseIPv6Bytes(input) {
  let host = String(input || '').toLowerCase().replace(/^\[|\]$/g, '');
  const zone = host.indexOf('%');
  if (zone >= 0) host = host.slice(0, zone);
  if (isIP(host) !== 6) return null;
  const lastColon = host.lastIndexOf(':');
  const last = host.slice(lastColon + 1);
  if (last.includes('.')) {
    if (isIP(last) !== 4) return null;
    const o = last.split('.').map(Number);
    host = `${host.slice(0, lastColon + 1)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  let groups = head;
  if (halves.length === 2) {
    const tail = halves[1] ? halves[1].split(':') : [];
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;
    groups = [...head, ...Array(fill).fill('0'), ...tail];
  }
  if (groups.length !== 8) return null;
  const bytes = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value = parseInt(group, 16);
    bytes.push(value >> 8, value & 0xff);
  }
  return bytes;
}

const allZero = (bytes, from, to) => bytes.slice(from, to).every(byte => byte === 0);

/** The IPv4 address an IPv6 literal carries, when it is one of the
 *  translation/embedding forms a dual-stack or NAT64 network routes to that
 *  IPv4 host. Null for ordinary IPv6 addresses (and for :: / ::1). */
function embeddedIPv4(bytes) {
  if (allZero(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return bytes.slice(12, 16); // ::ffff:0:0/96 mapped
  if (allZero(bytes, 0, 8) && bytes[8] === 0xff && bytes[9] === 0xff && allZero(bytes, 10, 12)) return bytes.slice(12, 16); // ::ffff:0:0:0/96 SIIT
  if (allZero(bytes, 0, 12) && !(allZero(bytes, 12, 15) && bytes[15] <= 1)) return bytes.slice(12, 16); // ::/96 IPv4-compatible
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && allZero(bytes, 4, 12)) return bytes.slice(12, 16); // 64:ff9b::/96 NAT64
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return bytes.slice(2, 6); // 2002::/16 6to4
  return null;
}

function isPrivateIPv6Bytes(bytes) {
  if (allZero(bytes, 0, 15) && bytes[15] <= 1) return true; // :: and ::1
  const v4 = embeddedIPv4(bytes);
  if (v4) return isPrivateIPv4Octets(v4);
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && bytes[4] === 0x00 && bytes[5] === 0x01) return true; // 64:ff9b:1::/48 local-use NAT64
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) return true; // 2001::/32 Teredo
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true; // 2001:db8::/32 documentation
  if (bytes[0] === 0x01 && bytes[1] === 0x00 && allZero(bytes, 2, 8)) return true; // 100::/64 discard
  if ((bytes[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return true; // fec0::/10 site-local
  if (bytes[0] === 0xff) return true; // ff00::/8 multicast
  return false;
}

export function isPrivateNetworkAddress(address) {
  const host = normalizedHost(address);
  if (!host) return true;
  if (isIP(host) === 4) return isPrivateIPv4Octets(host.split('.').map(Number));
  const bytes = parseIPv6Bytes(host);
  if (bytes) return isPrivateIPv6Bytes(bytes);
  // A zone-qualified literal is link-scoped by definition.
  if (host.includes('%') && isIP(host.slice(0, host.indexOf('%'))) === 6) return true;
  return false;
}

/** Every spelling of "this machine": localhost names, 127/8, 0.0.0.0, ::, ::1
 *  and the IPv6 forms that embed a loopback or unspecified IPv4 address. */
export function isLoopbackHost(hostname) {
  const host = normalizedHost(hostname);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (isIP(host) === 4) {
    const octets = host.split('.').map(Number);
    return octets[0] === 127 || octets.every(octet => octet === 0);
  }
  const bytes = parseIPv6Bytes(host);
  if (!bytes) return false;
  if (allZero(bytes, 0, 15) && bytes[15] <= 1) return true;
  const v4 = embeddedIPv4(bytes);
  return !!v4 && (v4[0] === 127 || v4.every(octet => octet === 0));
}

// ─── The Bridge's own surface ───────────────────────────────────────
//
// The wrapper's localhost origin is the owner's control plane: its pages
// (/, /welcome, /console, /settings ...) and its /api/* routes trust the
// http://localhost:<port> Origin as the person at this PC. An agent must never
// load, read, click or script any of it. The only wrapper pages an agent may
// open are the bundled rehearsal pages below; they carry no settings code and
// are served sandboxed (opaque origin), so script there cannot call the API.
export const BRIDGE_AGENT_HARNESS_PATHS = Object.freeze(['/desktop-test', '/accuracy-lab', '/control-lab']);

/**
 * Classify a URL against the Bridge's own local surface.
 *   'console' — any loopback alias of a Bridge-owned port that is not a
 *               rehearsal page (the console, the dashboard, the local API,
 *               the CDP bridge, Chrome's DevTools endpoint)
 *   'harness' — one of BRIDGE_AGENT_HARNESS_PATHS on the wrapper port
 *   null      — not a Bridge surface
 * `harnessPorts` are wrapper ports (rehearsal pages exist there);
 * `protectedPorts` are other Bridge-owned ports with no agent-safe page.
 */
export function classifyBridgeSurfaceUrl(raw, { harnessPorts = [], protectedPorts = [], harnessPaths = BRIDGE_AGENT_HARNESS_PATHS } = {}) {
  let url;
  try { url = raw instanceof URL ? raw : new URL(String(raw || '')); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'ws:' && url.protocol !== 'wss:') return null;
  if (!isLoopbackHost(url.hostname)) return null;
  const secure = url.protocol === 'https:' || url.protocol === 'wss:';
  const port = url.port || (secure ? '443' : '80');
  const harness = harnessPorts.map(String).includes(port);
  if (!harness && !protectedPorts.map(String).includes(port)) return null;
  if (harness && url.protocol === 'http:' && harnessPaths.includes(url.pathname)) return 'harness';
  return 'console';
}

export const BRIDGE_CONSOLE_PROTECTED_MESSAGE = 'The Bridge console and its local API are owner-only; agents cannot open, read or operate them. Open a work tab with browser_tab_open (or browser_navigate to a website), or use /desktop-test or /accuracy-lab to rehearse.';

// ─── User-approved origin allowlist ─────────────────────────────────
//
// The default policy blocks loopback, private-network, link-local and file:
// navigation so an agent cannot use the Bridge browser as an SSRF pivot into
// the user's LAN or filesystem. The Bridge's primary audience, though, is a
// developer iterating on http://localhost:3000. Rather than a blanket
// unblock, the user approves exact origins on the Permissions page; they are
// persisted in bridge-settings.json (`navigationAllowlist`) and shown there.
// Nothing an agent does can add an entry — only the local dashboard can.
//
// Entry forms:
//   http://localhost:3000        exact scheme + host + port (default port
//                                filled in, so "http://localhost" == :80)
//   https://app.internal:8443    hostnames resolving to private space are
//                                allowed once the origin is listed
//   file:///home/me/project/     any file whose path starts with this prefix
//   file://                      every local file (broadest; still explicit)

export const NAVIGATION_ALLOWLIST_MAX_ENTRIES = 50;

/**
 * Canonicalise one allowlist entry, or explain why it is not acceptable.
 * @returns {{ok:true, entry:string, kind:'origin'|'file'} | {ok:false, error:string}}
 */
export function normalizeNavigationAllowlistEntry(raw) {
  const input = String(raw || '').trim();
  if (!input) return { ok: false, error: 'Allowlist entry is empty' };
  if (input.length > 512) return { ok: false, error: 'Allowlist entry exceeds 512 characters' };
  if (input === 'file://' || input === 'file:///') return { ok: true, entry: 'file://', kind: 'file' };
  let url;
  try { url = new URL(input); }
  catch { return { ok: false, error: `Allowlist entry must be an origin like http://localhost:3000 or a file:// prefix (got "${input}")` }; }
  if (url.protocol === 'file:') {
    if (url.hostname && url.hostname !== 'localhost') return { ok: false, error: 'file:// allowlist entries cannot name a remote host' };
    // Keep the path prefix as given (a trailing slash means "this folder").
    return { ok: true, entry: `file://${url.pathname}`, kind: 'file' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: `Only http, https and file entries are allowed (got ${url.protocol})` };
  }
  if (url.username || url.password) return { ok: false, error: 'Allowlist entries cannot embed credentials' };
  if (url.pathname !== '/' || url.search || url.hash) {
    return { ok: false, error: 'Allowlist entries are origins (scheme://host:port) — drop the path, query or fragment' };
  }
  const hostname = normalizedHost(url.hostname);
  if (!hostname) return { ok: false, error: 'Allowlist entry needs a host' };
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const hostPart = isIP(hostname) === 6 ? `[${hostname}]` : hostname;
  return { ok: true, entry: `${url.protocol}//${hostPart}:${port}`, kind: 'origin' };
}

/**
 * Validate a whole allowlist as submitted from the dashboard: canonicalise,
 * de-duplicate, cap the count, and reject on the first bad entry so the user
 * sees exactly which line is wrong.
 */
export function normalizeNavigationAllowlist(list) {
  if (list == null) return { ok: true, entries: [] };
  if (!Array.isArray(list)) return { ok: false, error: 'navigationAllowlist must be an array of origins' };
  if (list.length > NAVIGATION_ALLOWLIST_MAX_ENTRIES) {
    return { ok: false, error: `navigationAllowlist accepts at most ${NAVIGATION_ALLOWLIST_MAX_ENTRIES} entries` };
  }
  const entries = [];
  for (const raw of list) {
    const checked = normalizeNavigationAllowlistEntry(raw);
    if (!checked.ok) return checked;
    if (!entries.includes(checked.entry)) entries.push(checked.entry);
  }
  return { ok: true, entries };
}

function originOf(url) {
  const hostname = normalizedHost(url.hostname);
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const hostPart = isIP(hostname) === 6 ? `[${hostname}]` : hostname;
  return `${url.protocol}//${hostPart}:${port}`;
}

/** Is this parsed URL covered by a (canonicalised) allowlist? */
export function navigationAllowlisted(url, allowedOrigins = []) {
  const list = Array.isArray(allowedOrigins) ? allowedOrigins : [];
  if (!list.length) return false;
  if (url.protocol === 'file:') {
    if (list.includes('file://')) return true;
    const path = url.pathname || '';
    return list.some((entry) => entry.startsWith('file:///') && entry !== 'file://' && path.startsWith(entry.slice('file://'.length)));
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  return list.includes(originOf(url));
}

const ALLOWLIST_HINT = 'The user can approve this origin on the Bridge Permissions page under "Local & private origins".';

/**
 * Decide whether an agent may load `raw` in the Bridge browser.
 *
 * Options:
 *   allowedLocalPorts   the Bridge wrapper port(s). Only the rehearsal pages
 *                       (BRIDGE_AGENT_HARNESS_PATHS) are allowed there; every
 *                       other path is the owner-only console/API.
 *   protectedLocalPorts other Bridge-owned ports (CDP bridge, Chrome DevTools)
 *                       that are never agent-navigable.
 *   allowBridgeConsole  dev-only QA override (EMPIR3_DEV_ALLOW_AGENT_CONSOLE=1).
 *   allowedOrigins      the owner's canonical navigation allowlist. It cannot
 *                       re-open the Bridge surface: that check runs first.
 */
export function validateBrowserNavigationUrl(raw, { allowedLocalPorts = [], protectedLocalPorts = [], allowBridgeConsole = false, allowedOrigins = [] } = {}) {
  const input = String(raw || '').trim();
  if (!input) return { ok: false, error: 'URL is required' };
  if (input.length > 4_096) return { ok: false, error: 'URL exceeds 4096 characters' };
  if (input === 'about:blank') return { ok: true, url: input, hostname: '', requiresDnsCheck: false };

  let url;
  try { url = new URL(input); }
  catch { return { ok: false, error: 'URL must be an absolute http:// or https:// address' }; }
  const surface = classifyBridgeSurfaceUrl(url, { harnessPorts: allowedLocalPorts, protectedPorts: protectedLocalPorts });
  if (surface === 'console') {
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    const devConsole = allowBridgeConsole && url.protocol === 'http:' && allowedLocalPorts.map(String).includes(port);
    if (!devConsole) return { ok: false, code: 'bridge_console_protected', error: `${BRIDGE_CONSOLE_PROTECTED_MESSAGE} (${originOf(url)})` };
  }
  if (url.protocol === 'file:') {
    if (navigationAllowlisted(url, allowedOrigins)) {
      return { ok: true, url: url.href, hostname: '', requiresDnsCheck: false, allowlisted: true };
    }
    return { ok: false, code: 'navigation_blocked', error: `URL scheme file: is blocked; only http and https are allowed. ${ALLOWLIST_HINT.replace('this origin', `a file:// prefix such as file://${url.pathname.replace(/[^/]*$/, '')}`)}` };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, code: 'navigation_blocked', error: `URL scheme ${url.protocol} is blocked; only http and https are allowed` };
  }
  if (url.username || url.password) return { ok: false, code: 'navigation_blocked', error: 'Credentials embedded in URLs are blocked' };

  const hostname = normalizedHost(url.hostname);
  if (surface === 'harness' || surface === 'console') {
    return { ok: true, url: url.href, hostname, requiresDnsCheck: false, allowlisted: false, bridgeSurface: surface };
  }
  const allowlisted = navigationAllowlisted(url, allowedOrigins);
  const localName = hostname === 'localhost' || hostname.endsWith('.localhost');
  const literalPrivate = isPrivateNetworkAddress(hostname);
  if (localName || literalPrivate) {
    if (!allowlisted) {
      return { ok: false, code: 'navigation_blocked', error: `Loopback, private-network, and link-local navigation is blocked (${originOf(url)}). ${ALLOWLIST_HINT}` };
    }
    return { ok: true, url: url.href, hostname, requiresDnsCheck: false, allowlisted };
  }

  // A listed public-looking origin (e.g. https://app.internal:8443) is the
  // user's explicit decision; skip the private-DNS check for it.
  return { ok: true, url: url.href, hostname, requiresDnsCheck: isIP(hostname) === 0 && !allowlisted, allowlisted };
}
