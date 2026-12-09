/**
 * Agent navigation guard (CDP bridge side).
 *
 * The wrapper checks the first URL an agent asks for (safeBrowserNavigationUrl).
 * That alone let a public page bounce the agent's tab somewhere private: a
 * 302 to http://169.254.169.254/, a link click or `location = ...` into a
 * router admin page, a meta refresh to http://localhost:3006/console. Every
 * tab an agent navigates is therefore "armed": a dedicated CDP session holds
 * each of that tab's document requests (main frame and same-process frames,
 * including every redirect hop) at Fetch's request stage, runs the same
 * navigation policy on it, resolves hostnames, and fails the request before it
 * leaves the machine when the policy refuses it.
 *
 * Tabs the person opened and drove by hand are never armed, so their own
 * localhost pages keep working. Popups opened by an armed tab are armed too.
 *
 * Only a refused MAIN-frame document is a refused navigation. A refused iframe
 * (an ad slot on a sinkholed or dead host, a frame pointed at a LAN device)
 * fails on its own while the page around it loads, so a public page with one
 * blocked embed stays usable. Cross-site (out-of-process) frames are separate
 * CDP targets: the guard auto-attaches each one paused, holds its document
 * requests to the same policy, and only then lets it run.
 */
import { validateBrowserNavigationUrl, isPrivateNetworkAddress, normalizeNavigationAllowlist } from './browser-navigation-policy.mjs';

export const NAVIGATION_GUARD_PATTERNS = Object.freeze([{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }]);
/** Auto-attach to cross-site frames paused, so their guard is in place before
 *  their first script runs. Workers and other related targets are released. */
export const FRAME_AUTO_ATTACH = Object.freeze({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
const FRAME_AUTO_ATTACH_FILTER = Object.freeze([{ type: 'iframe', exclude: false }, { exclude: true }]);
const DNS_TTL_MS = 30_000;
const DNS_FAILURE_TTL_MS = 2_000;
const DNS_TIMEOUT_MS = 5_000;
const CHILD_COMMAND_TIMEOUT_MS = 3_000;
const FRAME_TREE_TIMEOUT_MS = 1_000;
const MAX_BLOCKS_PER_TARGET = 20;

/**
 * @param {{
 *   openSession: (targetId: string) => Promise<{ send: (method: string, params?: any, timeoutMs?: number, sessionId?: string) => Promise<any>, onEvent: (listener: (event: any) => void) => () => void, close: () => void }>,
 *   lookup: (hostname: string) => Promise<Array<{ address: string }>>,
 *   ports: () => { allowedLocalPorts: number[], protectedLocalPorts: number[] },
 *   devConsoleOverride?: () => boolean,
 *   now?: () => number,
 *   dnsTimeoutMs?: number,
 *   log?: (message: string) => void,
 * }} deps
 */
export function createNavigationGuard(deps) {
  const now = deps.now || (() => Date.now());
  let policy = { allowedOrigins: [], allowBridgeConsole: false };
  const sessions = new Map();
  const attaching = new Map();
  const armed = new Set();
  // Refused main-frame loads (what makes a navigation "blocked") and refused
  // frame loads (reported, never treated as the page being refused) are kept
  // apart, so a page full of blocked ad frames cannot push out the record of
  // a refused navigation.
  const blocks = new Map();
  const frameBlocks = new Map();
  const dns = new Map();

  /** Only the wrapper sends this (built from local settings); a malformed or
   *  missing allowlist narrows to "nothing allowlisted", never widens. */
  function setPolicy(raw) {
    if (!raw || typeof raw !== 'object') return;
    const checked = normalizeNavigationAllowlist(raw.allowedOrigins);
    policy = { allowedOrigins: checked.ok ? checked.entries : [], allowBridgeConsole: raw.allowBridgeConsole === true };
  }

  function policyOptions() {
    const ports = deps.ports();
    return {
      allowedLocalPorts: ports.allowedLocalPorts,
      protectedLocalPorts: ports.protectedLocalPorts,
      // The QA override needs the operator's env in this process as well.
      allowBridgeConsole: policy.allowBridgeConsole && !!deps.devConsoleOverride?.(),
      allowedOrigins: policy.allowedOrigins,
    };
  }

  async function hostRefusal(hostname, origin) {
    const cached = dns.get(hostname);
    if (cached && now() < cached.expires) return cached.verdict;
    let verdict = null;
    let ttl = DNS_TTL_MS;
    try {
      // A paused document request must always be answered; a resolver that
      // hangs fails closed instead of freezing the tab.
      let timer;
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('DNS lookup timed out')), deps.dnsTimeoutMs || DNS_TIMEOUT_MS); });
      const answers = await Promise.race([deps.lookup(hostname), timeout]).finally(() => clearTimeout(timer));
      if (!answers?.length || answers.some(answer => isPrivateNetworkAddress(answer.address))) {
        verdict = `Navigation host resolves to a loopback, private-network, or link-local address (${origin})`;
      }
    } catch (error) {
      // Fail closed: a host Node cannot resolve is not proven public.
      verdict = `Could not resolve navigation host (${origin}): ${error?.message || error}`;
      ttl = DNS_FAILURE_TTL_MS;
    }
    if (dns.size > 500) dns.clear();
    dns.set(hostname, { verdict, expires: now() + ttl });
    return verdict;
  }

  /** Null when the document request may proceed, else the refusal reason. */
  async function requestRefusal(rawUrl) {
    let parsed;
    try { parsed = new URL(String(rawUrl || '')); } catch { return null; }
    // data:, blob:, about:, chrome-error: never reach the network.
    if (!['http:', 'https:', 'file:'].includes(parsed.protocol)) return null;
    // The policy depends on scheme, credentials, host, port and path only.
    // Long OAuth/SAML query strings must not trip the 4 KB input cap.
    const probe = new URL(parsed.href);
    probe.search = '';
    probe.hash = '';
    if (probe.href.length > 4_000) probe.pathname = '/';
    const checked = validateBrowserNavigationUrl(probe.href, policyOptions());
    if (!checked.ok) return checked.error;
    if (checked.requiresDnsCheck) return hostRefusal(checked.hostname, parsed.origin);
    return null;
  }

  function recordBlock(targetId, url, reason, mainFrame) {
    const store = mainFrame ? blocks : frameBlocks;
    const list = store.get(targetId) || [];
    list.push({ url, reason, at: now(), mainFrame });
    while (list.length > MAX_BLOCKS_PER_TARGET) list.shift();
    store.set(targetId, list);
    deps.log?.(`[Empir3 Bridge] Navigation guard blocked ${mainFrame ? 'navigation' : 'frame load'} in ${targetId}: ${reason}`);
  }

  /**
   * Is this paused document request the tab's own (main-frame) navigation?
   * A page target's id is its main frame's id. Requests from a cross-site
   * frame's own session are never the main frame. When the frame id differs
   * from the target id, the live frame tree decides; if it cannot be read,
   * the request is treated as the main frame (refusing the navigation is the
   * safe reading).
   */
  async function isMainFrameRequest(targetId, entry, params, sessionId) {
    if (sessionId) return false;
    const frameId = String(params?.frameId || '');
    if (!frameId || frameId === targetId) return true;
    try {
      const tree = await entry.session.send('Page.getFrameTree', {}, FRAME_TREE_TIMEOUT_MS);
      const rootId = String(tree?.frameTree?.frame?.id || '');
      return !rootId || rootId === frameId;
    } catch {
      return true;
    }
  }

  async function decide(targetId, entry, params, sessionId) {
    const requestId = params?.requestId;
    if (!requestId) return;
    const url = String(params?.request?.url || '');
    let reason;
    try { reason = await requestRefusal(url); }
    catch (error) { reason = `Navigation guard could not check ${url}: ${error?.message || error}`; }
    // Recorded before the request is answered, so the caller waiting on the
    // navigation always sees the record once Chrome reports the failure.
    if (reason) recordBlock(targetId, url, reason, await isMainFrameRequest(targetId, entry, params, sessionId));
    try {
      if (reason) await entry.session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, undefined, sessionId);
      else await entry.session.send('Fetch.continueRequest', { requestId }, undefined, sessionId);
    } catch { /* the request or the tab is already gone */ }
  }

  /** Ask Chrome to attach cross-site frames of this page (or of a frame, for
   *  nested ones) paused. Best-effort: without it, same-process frames and
   *  every frame's first load are still held by the page's own session. */
  async function enableFrameAutoAttach(targetId, entry, sessionId) {
    try {
      await entry.session.send('Target.setAutoAttach', { ...FRAME_AUTO_ATTACH, filter: FRAME_AUTO_ATTACH_FILTER }, CHILD_COMMAND_TIMEOUT_MS, sessionId);
      return;
    } catch { /* an older Chrome without target filters: attach everything, release non-frames */ }
    try { await entry.session.send('Target.setAutoAttach', { ...FRAME_AUTO_ATTACH }, CHILD_COMMAND_TIMEOUT_MS, sessionId); }
    catch (error) { deps.log?.(`[Empir3 Bridge] Navigation guard cannot follow cross-site frames in ${targetId}: ${error?.message || error}`); }
  }

  /**
   * A cross-site frame (its own CDP target) attached paused: hold its
   * document requests to the policy, follow its own cross-site frames, then
   * let it run. A frame whose requests cannot be held is left paused, so it
   * never runs unguarded. Any other auto-attached target is released at once.
   */
  async function guardChildTarget(targetId, entry, params, parentSessionId) {
    const childId = String(params?.sessionId || '');
    if (!childId || entry.closed) return;
    const send = (method, body = {}) => entry.session.send(method, body, CHILD_COMMAND_TIMEOUT_MS, childId);
    if (params?.targetInfo?.type !== 'iframe') {
      if (params?.waitingForDebugger) { try { await send('Runtime.runIfWaitingForDebugger'); } catch { /* gone */ } }
      try { await entry.session.send('Target.detachFromTarget', { sessionId: childId }, CHILD_COMMAND_TIMEOUT_MS, parentSessionId); } catch { /* gone */ }
      return;
    }
    try {
      await send('Fetch.enable', { patterns: NAVIGATION_GUARD_PATTERNS });
    } catch (error) {
      deps.log?.(`[Empir3 Bridge] Navigation guard left a cross-site frame in ${targetId} paused; its requests could not be held: ${error?.message || error}`);
      return;
    }
    await enableFrameAutoAttach(targetId, entry, childId);
    if (params?.waitingForDebugger) { try { await send('Runtime.runIfWaitingForDebugger'); } catch { /* gone */ } }
  }

  /** Arm before the agent's navigation starts. Throws when the guard cannot
   *  attach, so the caller refuses rather than navigating unguarded. */
  async function arm(targetId, rawPolicy) {
    if (!targetId) throw new Error('navigation guard requires a target');
    setPolicy(rawPolicy);
    armed.add(targetId);
    const existing = sessions.get(targetId);
    if (existing && !existing.closed) return;
    if (attaching.has(targetId)) return attaching.get(targetId);
    const attach = attachSession(targetId).finally(() => attaching.delete(targetId));
    attaching.set(targetId, attach);
    return attach;
  }

  async function attachSession(targetId) {
    const session = await deps.openSession(targetId);
    const entry = { session, closed: false };
    sessions.set(targetId, entry);
    session.onEvent((event) => {
      if (event?.method === 'Bridge.sessionClosed') {
        entry.closed = true;
        if (sessions.get(targetId) === entry) sessions.delete(targetId);
        return;
      }
      // Flattened child sessions (cross-site frames) report on this same
      // connection with their sessionId; their requests are answered there.
      if (event?.method === 'Fetch.requestPaused') void decide(targetId, entry, event.params, event.sessionId);
      else if (event?.method === 'Target.attachedToTarget') void guardChildTarget(targetId, entry, event.params, event.sessionId);
    });
    try {
      await session.send('Fetch.enable', { patterns: NAVIGATION_GUARD_PATTERNS });
    } catch (error) {
      entry.closed = true;
      if (sessions.get(targetId) === entry) sessions.delete(targetId);
      try { session.close(); } catch { /* already closed */ }
      throw error;
    }
    await enableFrameAutoAttach(targetId, entry);
  }

  /** A popup opened by an armed tab belongs to the same agent flow. */
  function adoptPopup(openerId, targetId) {
    if (!openerId || !targetId || !armed.has(openerId)) return false;
    arm(targetId).catch((error) => deps.log?.(`[Empir3 Bridge] Navigation guard could not arm popup ${targetId}: ${error?.message || error}`));
    return true;
  }

  function forget(targetId) {
    armed.delete(targetId);
    blocks.delete(targetId);
    frameBlocks.delete(targetId);
    const entry = sessions.get(targetId);
    sessions.delete(targetId);
    if (entry) { entry.closed = true; try { entry.session.close(); } catch { /* already closed */ } }
  }

  /** The most recent refused NAVIGATION (main-frame document) on this tab at
   *  or after `since`, if any. Refused frame loads never count. */
  function blockedSince(targetId, since) {
    const list = blocks.get(targetId) || [];
    for (let i = list.length - 1; i >= 0; i--) if (list[i].at >= since) return list[i];
    return null;
  }

  /** Frame loads refused on this tab at or after `since` (the page itself
   *  loaded); reported to the agent so a missing embed is explained. */
  function frameBlocksSince(targetId, since) {
    return (frameBlocks.get(targetId) || []).filter(block => block.at >= since).map(({ url, reason }) => ({ url, reason }));
  }

  return {
    arm,
    adoptPopup,
    forget,
    blockedSince,
    frameBlocksSince,
    requestRefusal,
    setPolicy,
    isArmed: (targetId) => armed.has(targetId),
    isLive: (targetId) => !!sessions.get(targetId) && !sessions.get(targetId).closed,
  };
}
