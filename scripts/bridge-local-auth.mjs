/**
 * Authentication for dev, smoke and certification scripts that drive a local
 * Bridge.
 *
 * The Bridge (127.0.0.1:3006 and its CDP bridge on :9867) refuses native
 * callers without the per-user token in ~/.empir3-bridge/nonce (see
 * src/local-token.js and docs/SAFETY.md). A script either reads that file
 * (useLocalBridge) or, when it launches its own isolated Bridge, generates a
 * token, passes it to the children as EMPIR3_BRIDGE_NONCE and installs it
 * here (installBridgeAuthFetch).
 *
 * The fetch wrapper adds X-Empir3-Nonce only to loopback URLs on the listed
 * Bridge ports, and only after the listener on that port proves, for that
 * very request, that it is this user's Bridge wrapper or CDP bridge (the proof
 * names the service, address and port). A listener that cannot prove it gets
 * the request without the token. Fixture servers, Chrome's DevTools port and
 * remote hosts never receive it. `localhost` is dialed as 127.0.0.1.
 */
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';

const require = createRequire(import.meta.url);
const localToken = require('../src/local-token.js');

export const readLocalToken = localToken.readLocalToken;
export const verifyBridgeIdentity = localToken.verifyBridgeIdentity;

/** A throwaway token for a Bridge the script launches itself. */
export function isolatedBridgeToken() {
  return randomBytes(32).toString('hex');
}

export function bridgeAuthHeaders(extra = {}, token = readLocalToken()) {
  return token ? { ...extra, 'X-Empir3-Nonce': token } : { ...extra };
}

function isLoopbackBridgeUrl(raw, ports) {
  let url;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'ws:') return false;
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return false;
  return ports.map(String).includes(url.port || '80');
}

async function listenerProves(fetchImpl, url, token) {
  const port = Number(url.port || 80);
  for (const [service, path] of [['wrapper', '/api/health'], ['cdp', '/identity']]) {
    const challenge = localToken.newChallenge();
    try {
      const response = await fetchImpl(`${url.protocol}//${url.host}${path}?challenge=${challenge}`);
      const body = await response.json().catch(() => null);
      if (localToken.verifyIdentityProof(token, challenge, body?.proof, { service, host: url.hostname, port })) return true;
    } catch { /* unreachable or not JSON */ }
  }
  return false;
}

/** Wrap globalThis.fetch so calls to the given loopback Bridge ports carry
 * the token once the listener proves itself. Without an explicit token the
 * owner file is read per request (the Bridge may create it after the script
 * starts). Returns the token. */
export function installBridgeAuthFetch({ token, ports = [3006, 9867] } = {}) {
  const original = globalThis.fetch.__empir3Original || globalThis.fetch;
  const wrapped = async (input, init = {}) => {
    const raw = typeof input === 'string' || input instanceof URL ? String(input) : input?.url;
    const current = token || readLocalToken();
    if (!current || !isLoopbackBridgeUrl(raw, ports)) return original(input, init);
    const target = new URL(raw);
    if (target.hostname === 'localhost') target.hostname = '127.0.0.1';
    const headers = new Headers(init.headers || (typeof input === 'object' && !(input instanceof URL) ? input.headers : undefined) || {});
    const request = typeof input === 'object' && !(input instanceof URL) ? new Request(target.toString(), input) : target.toString();
    if (await listenerProves(original, target, current)) {
      if (!headers.has('x-empir3-nonce')) headers.set('X-Empir3-Nonce', current);
    } else {
      // Unproven listener: the request goes without any token, including one
      // the caller added itself.
      headers.delete('x-empir3-nonce');
    }
    return original(request, { ...init, headers });
  };
  wrapped.__empir3Original = original;
  globalThis.fetch = wrapped;
  return token;
}

/**
 * For a Bridge the script did not launch: read the owner's token, check the
 * listener at `base` proves it holds it, then install the fetch wrapper.
 */
export async function useLocalBridge(base, { ports, token = readLocalToken() } = {}) {
  if (!token) throw new Error('The Bridge token (~/.empir3-bridge/nonce) is missing. Start the Bridge as this user first.');
  const identity = await verifyBridgeIdentity(base, { token, service: 'wrapper', fetchImpl: globalThis.fetch.__empir3Original || globalThis.fetch });
  if (!identity.ok) throw new Error(identity.reachable ? localToken.impostorMessage(base) : `No Bridge answers at ${base}`);
  const port = Number(new URL(base).port || 80);
  return installBridgeAuthFetch({ token, ports: ports || [port] });
}
