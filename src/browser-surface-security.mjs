/**
 * Trust boundary for the local Bridge server (127.0.0.1:3006).
 *
 * Two kinds of caller are hostile by default:
 *   - browser pages, even inside the Bridge-owned Chrome profile: only the
 *     localhost console origin may act as the owner, and a foreign origin is
 *     refused whatever credential it carries;
 *   - native programs: loopback is shared by every OS account and process,
 *     and any native client can forge Host, Origin or Fetch-Metadata headers.
 *     A native caller is the owner only when it presents the per-user token
 *     from the owner-only file (src/local-token.js) in the X-Empir3-Nonce
 *     header. The localhost console proves ownership with a session key held
 *     in its own origin's localStorage and sent in the X-Empir3-Session header
 *     (or a WebSocket subprotocol). Sessions exist only in the running
 *     server's memory and are created by consuming a single-use launch link
 *     that only token holders can mint. The console's HttpOnly page cookie
 *     only decides whether a page renders; browsers send cookies to every port
 *     of a host, so it never opens an API on its own.
 *
 * Without a credential, only liveness (GET /api/health, GET /api/status, which
 * reveal no account data to such callers) and the HTML page shells (which
 * render a locked "open from the tray" page) are served.
 *
 * The Bridge-controlled Chrome is driven by agents. Pages on the console's
 * origin are the owner's surface: agents may not navigate to them or read,
 * script or operate them (isBridgeOwnerSurfaceUrl). The diagnostic lab pages
 * agents do drive live on the separate 127.0.0.1 origin, which never holds a
 * console session.
 */

import { BRIDGE_AGENT_HARNESS_PATHS, classifyBridgeSurfaceUrl } from './browser-navigation-policy.mjs';

export const LOCAL_CREDENTIAL_REQUIRED = 'Bridge credential required';
export const UNTRUSTED_BROWSER_REQUEST = 'Untrusted browser request';
export const UNTRUSTED_BRIDGE_HOST = 'Untrusted Bridge host';

/** Read-only liveness routes callable without a credential. */
export const LOCAL_BRIDGE_PUBLIC_API_PATHS = Object.freeze(['/api/health', '/api/status']);
/** Diagnostic pages agents may open and drive. They are served only on the
 * 127.0.0.1 origin, never on the console's localhost origin. This is the same
 * list the agent navigation policy allows (BRIDGE_AGENT_HARNESS_PATHS), not a
 * copy: a path added there is redirected and classified here too. */
export const LOCAL_BRIDGE_LAB_PATHS = BRIDGE_AGENT_HARNESS_PATHS;
/** HTML shells a person may open from a link or the address bar. Only these
 * are exempt from the cross-site top-level navigation refusal. */
export const LOCAL_BRIDGE_PAGE_PATHS = Object.freeze(['/', '/dashboard', '/welcome', '/console', ...LOCAL_BRIDGE_LAB_PATHS]);
/** Host a lab page is served on. */
export const LOCAL_BRIDGE_LAB_HOST = '127.0.0.1';

const PUBLIC_API = new Set(LOCAL_BRIDGE_PUBLIC_API_PATHS);
const PAGES = new Set(LOCAL_BRIDGE_PAGE_PATHS);

export function isTrustedLocalBridgeOrigin(origin, port) {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const resolvedPort = url.port || (url.protocol === 'https:' ? '443' : '80');
    return origin === url.origin && url.protocol === 'http:'
      && ['localhost', '127.0.0.1', '::1'].includes(host)
      && resolvedPort === String(port);
  } catch {
    return false;
  }
}

/** Check the authority before returning ANY page, nonce, CORS reply, or WS
 * handshake. DNS resolving a hostile hostname to loopback does not trust it. */
export function isTrustedLocalBridgeHost(host, port) {
  if (typeof host !== 'string') return false;
  return ['localhost', '127.0.0.1', '[::1]'].some(name =>
    host.toLowerCase() === `${name}:${port}` || (String(port) === '80' && host.toLowerCase() === name));
}

/** True for 127.0.0.0/8, ::1 and IPv4-mapped loopback peers. */
export function isLoopbackRemoteAddress(address) {
  if (typeof address !== 'string' || !address) return false;
  const value = address.toLowerCase().replace(/^\[|\]$/g, '');
  if (value === '::1' || value === '0:0:0:0:0:0:0:1') return true;
  const v4 = value.startsWith('::ffff:') ? value.slice(7) : value;
  const parts = v4.split('.');
  return parts.length === 4 && parts[0] === '127' && parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

/** True for bind hosts that keep the listener on this machine. */
export function isLoopbackBindHost(host) {
  const value = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return value === 'localhost' || isLoopbackRemoteAddress(value);
}

/** Same-origin browser use of a console session: the trusted Origin, or a
 * Fetch-Metadata header saying the request did not come from another site. */
export function browserSessionUsable(headers = {}, port) {
  const origin = headers.origin;
  if (origin) return isTrustedLocalBridgeOrigin(origin, port);
  const site = String(headers['sec-fetch-site'] || '');
  return site === 'same-origin' || site === 'none';
}

/**
 * The single request gate. Returns null to serve, or a refusal string.
 *  - hasNonce:   a valid per-user token in the X-Empir3-Nonce header
 *  - hasSession: a valid console session key (X-Empir3-Session header or the
 *                WebSocket subprotocol; same-origin use is checked here). The
 *                page cookie is never a hasSession credential.
 *  - loopbackPeer: false when EMPIR3_BRIDGE_HOST exposed the listener and the
 *                peer is off-box; such peers need the token on every request
 *  - websocket:  upgrade requests never use the page or liveness exemptions
 */
export function localBridgeRequestRefusal({
  headers = {}, method = 'GET', port, pathname = '', hasNonce = false, hasSession = false,
  loopbackPeer = true, websocket = false,
}) {
  if (!isTrustedLocalBridgeHost(headers.host, port)) return UNTRUSTED_BRIDGE_HOST;
  const verb = String(method || 'GET').toUpperCase();
  const origin = headers.origin;
  const site = String(headers['sec-fetch-site'] || '');
  // A foreign browser origin is refused whatever it presents: a token that
  // leaked into a page must never become a CORS or form-POST credential.
  if (origin && !isTrustedLocalBridgeOrigin(origin, port)) return UNTRUSTED_BROWSER_REQUEST;
  if (site === 'cross-site' || site === 'same-site') {
    // Opening a Bridge page from a link is allowed. Any other cross-site
    // request (subresource, iframe, top-level navigation to an /api route
    // with a state-changing GET) is refused.
    const pageNavigation = !websocket && !origin && verb === 'GET'
      && headers['sec-fetch-mode'] === 'navigate' && headers['sec-fetch-dest'] === 'document'
      && PAGES.has(pathname);
    if (!pageNavigation) return UNTRUSTED_BROWSER_REQUEST;
  }
  if (!loopbackPeer) return hasNonce ? null : LOCAL_CREDENTIAL_REQUIRED;
  if (hasNonce) return null;
  if (hasSession && browserSessionUsable(headers, port)) return null;
  if (websocket) return LOCAL_CREDENTIAL_REQUIRED;
  // A preflight reveals nothing; only the trusted origin receives CORS grants.
  if (verb === 'OPTIONS') return null;
  if ((verb === 'GET' || verb === 'HEAD') && (PUBLIC_API.has(pathname) || PAGES.has(pathname))) return null;
  return LOCAL_CREDENTIAL_REQUIRED;
}

/** Role check after the gate admitted the upgrade. */
export function classifyBridgeWebSocket({ role, origin, port, hasNonce = false, hasSession = false }) {
  if (role === 'cli') {
    if (origin) return { accepted: false, reason: 'browser origins cannot claim the cli role' };
    return hasNonce
      ? { accepted: true, role: 'cli' }
      : { accepted: false, reason: 'the cli role requires the Bridge token' };
  }
  if (role === 'control') {
    if (!isTrustedLocalBridgeOrigin(origin, port)) return { accepted: false, reason: 'control role requires the trusted localhost origin' };
    return hasSession || hasNonce
      ? { accepted: true, role: 'control' }
      : { accepted: false, reason: 'control role requires a Bridge console session' };
  }
  return { accepted: false, reason: 'unsupported browser socket role' };
}

/**
 * True when an agent-driven browser tab shows the owner's Bridge surface.
 * Built on the navigation policy's classifyBridgeSurfaceUrl, so the CDP
 * bridge's read/script refusal and the agent navigation policy cannot disagree
 * about what the console is: every loopback alias of the wrapper port (and of
 * `protectedPorts`, the CDP bridge and DevTools ports) except a lab page. A lab
 * page counts as the agent's only on 127.0.0.1, the one origin it is served
 * on; on the console's localhost origin the wrapper only redirects it, so a
 * tab still showing that address is treated as the owner's.
 */
export function isBridgeOwnerSurfaceUrl(raw, port, protectedPorts = []) {
  if (typeof raw !== 'string' || !raw || !port) return false;
  const surface = classifyBridgeSurfaceUrl(raw, { harnessPorts: [port], protectedPorts });
  if (surface === 'console') return true;
  if (surface !== 'harness') return false;
  return new URL(raw).hostname !== LOCAL_BRIDGE_LAB_HOST;
}

/** Strip credentials (launch links, legacy nonces) from URLs on the Bridge's
 * own origin before they are reported to agents, logs or session files. */
export function redactLocalBridgeUrl(raw, ports = []) {
  if (typeof raw !== 'string' || !raw) return raw;
  let url;
  try { url = new URL(raw); } catch { return raw; }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '::1'].includes(host)) return raw;
  const port = url.port || '80';
  if (ports.length && !ports.map(String).includes(port)) return raw;
  let changed = false;
  for (const key of ['launch', 'bridgeNonce', 'nonce']) {
    if (url.searchParams.has(key)) { url.searchParams.delete(key); changed = true; }
  }
  return changed ? url.toString() : raw;
}
