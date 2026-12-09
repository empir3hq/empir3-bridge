import { existsSync } from 'fs';
import { ensurePrivateDir, bridgeStateRoot } from './private-state.js';
import { execSync } from 'child_process';
import { join } from 'path';
const { configureAccountProfile } = require('./account-profile.js');
const { ensureLocalToken, newChallenge, verifyIdentityProof } = require('./local-token.js');

const PAYLOAD_DIR = process.env.EMPIR3_BRIDGE_PAYLOAD_DIR || __dirname;
const BRIDGE_BUNDLE = join(PAYLOAD_DIR, 'bundle-bridge.js');
const SERVER_BUNDLE = join(PAYLOAD_DIR, 'bundle-server.js');

// ── Single-instance guard ───────────────────────────────────────────
// This daemon binds the bridge + wrapper ports in-process. Only ONE bridge
// can own them, so any predecessor still holding a port must be reaped before
// we bind — otherwise a second daemon launched while a stale/wedged one is
// still up collides (EADDRINUSE, zombie Chrome, "CDP direct timeout"). A new
// daemon launch always means "replace whatever is there", so we reap then bind.
// (Callers only launch a fresh daemon when they want one — the MCP server
// reuses a daemon that already answers /api/status instead of relaunching.)

/** PIDs LISTENING on a TCP port (Windows). */
function listenerPids(port: number): number[] {
  if (process.platform !== 'win32') return [];
  try {
    const out = execSync('netstat -ano -p tcp', { encoding: 'utf-8' });
    const pids = new Set<number>();
    for (const line of out.split('\n')) {
      const parts = line.trim().split(/\s+/);
      // Proto  LocalAddress  ForeignAddress  State  PID
      if (parts.length >= 5 && /^LISTENING$/i.test(parts[3]) && parts[1].endsWith(`:${port}`)) {
        const pid = Number(parts[4]);
        if (pid > 0) pids.add(pid);
      }
    }
    return [...pids];
  } catch {
    return [];
  }
}

/** Image name for a PID (e.g. "node.exe"), lowercased. */
function processName(pid: number): string {
  try {
    const out = execSync(`tasklist /FI "PID eq ${pid}" /FO CSV /NH`, { encoding: 'utf-8' });
    const m = out.match(/^"([^"]+)"/);
    return m ? m[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

function killPid(pid: number): void {
  // A holder we cannot stop (another account's process) is not ours; startup
  // then fails closed at the identity check instead of adopting it.
  try { execSync(`taskkill /PID ${pid} /F /T`, { stdio: 'ignore' }); }
  catch (e: any) { console.warn(`[empir3-bridge] could not stop PID ${pid} holding a Bridge port: ${e?.message || e}`); }
}

function chooseCdpPort(preferred: number, bridgePort: number, wrapperPort: number): number {
  if (process.platform !== 'win32') return preferred;
  const holders = listenerPids(preferred);
  // Existing Bridge Node/Chrome processes are reaped below. Only relocate for
  // an unrelated owner (the observed Stoic failure was Fifine/Genie on 9222).
  const unrelated = holders.some((pid) => !['node.exe', 'chrome.exe'].includes(processName(pid)));
  if (!unrelated) return preferred;
  for (let offset = 1; offset <= 100; offset++) {
    const candidate = preferred + offset;
    if (candidate > 65535 || candidate === bridgePort || candidate === wrapperPort) continue;
    if (listenerPids(candidate).length === 0) {
      console.log(`[empir3-bridge] CDP port ${preferred} belongs to another app; selected ${candidate}`);
      return candidate;
    }
  }
  throw new Error(`Chrome CDP port ${preferred} belongs to another app and no fallback port is available`);
}

/**
 * Reap any predecessor bridge holding our ports so we can bind a fresh one.
 * Only kills node.exe (a bridge daemon) and chrome.exe (its driven Chrome) —
 * never an unrelated app that merely happens to use the port.
 */
function reapPredecessors(bridgePort: number, wrapperPort: number, cdpPort: number): void {
  if (process.platform !== 'win32') return;
  const pids = new Set<number>([
    ...listenerPids(bridgePort),
    ...listenerPids(wrapperPort),
    ...listenerPids(cdpPort),
  ]);
  pids.delete(process.pid);
  let reaped = 0;
  for (const pid of pids) {
    const name = processName(pid);
    if (name === 'node.exe' || name === 'chrome.exe') {
      console.log(`[empir3-bridge] reaping predecessor ${name} PID ${pid} (held bridge port)`);
      killPid(pid);
      reaped++;
    } else if (name) {
      console.log(`[empir3-bridge] port held by ${name} PID ${pid} — leaving it alone`);
    }
  }
  if (reaped > 0) {
    // Give the OS a moment to release the ports (TIME_WAIT) before we bind.
    const until = Date.now() + 1500;
    while (Date.now() < until) { /* brief spin so binding doesn't race the kill */ }
  }
}

/**
 * The per-user local token (src/local-token.js): ~/.empir3-bridge/nonce,
 * 0600 in a 0700 directory on POSIX and owner-only ACL on Windows. Native
 * clients (MCP shim, CLI, tray, desktop app) read it from there; the bundles
 * loaded below share it through the environment. Never logged.
 */
function ensureBridgeNonce(): string {
  // Bridge state (transcripts, chat logs, screenshots, recordings, the token)
  // is private to the OS user: ~/.empir3-bridge is 0700 on POSIX even when an
  // explicit EMPIR3_BRIDGE_NONCE means the token file itself is not touched.
  ensurePrivateDir(bridgeStateRoot());
  const { token } = ensureLocalToken({ log: (message: string) => console.warn(`[empir3-bridge] ${message}`) });
  process.env.EMPIR3_BRIDGE_NONCE = token;
  return token;
}

function wait(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(
  url: string,
  label: string,
  maxWaitMs: number,
  isReady: (body: any) => boolean = () => true,
  token = '',
): Promise<void> {
  const start = Date.now();
  let impostor = false;
  while (Date.now() - start < maxWaitMs) {
    try {
      // With a token, the listener must prove it holds it: a program squatting
      // on the port must never receive the wrapper's commands or the token.
      // The proof names the service, address and port dialed, so it cannot be
      // relayed from another Bridge listener.
      const challenge = token ? newChallenge() : '';
      const target = new URL(url);
      if (challenge) target.searchParams.set('challenge', challenge);
      const res = await fetch(target.toString());
      if (res.ok) {
        const text = await res.text();
        let body: any = null;
        try { body = text ? JSON.parse(text) : null; } catch {}
        const binding = { service: target.pathname === '/health' ? 'cdp' as const : 'wrapper' as const, host: target.hostname, port: Number(target.port || 80) };
        impostor = !!token && !verifyIdentityProof(token, challenge, body?.proof, binding);
        if (!impostor && isReady(body)) return;
      }
    } catch {}
    await wait(500);
  }
  if (impostor) throw new Error(`${label} at ${url} is answered by a program that could not prove it is this user's Bridge`);
  throw new Error(`${label} did not become ready at ${url}`);
}

function loadBundle(script: string, label: string): void {
  if (!existsSync(script)) {
    throw new Error(`Missing ${label} bundle: ${script}`);
  }
  console.log(`[empir3-bridge] loading ${label}: ${script}`);
  require(script);
}

export async function start() {
  const bridgePort = Number(process.env.EMPIR3_BRIDGE_PORT || process.env.EMPIR3_BRIDGE_HTTP_PORT || 9867);
  const wrapperPort = Number(process.env.EMPIR3_PW_PORT || process.env.PW_PORT || 3006);
  const requestedCdpPort = Number(process.env.EMPIR3_CDP_PORT || process.env.CDP_PORT || 9222);
  const cdpPort = chooseCdpPort(requestedCdpPort, bridgePort, wrapperPort);
  process.env.EMPIR3_BRIDGE_PORT = String(bridgePort);
  process.env.BRIDGE_PORT = String(bridgePort);
  process.env.PW_PORT = String(wrapperPort);
  process.env.EMPIR3_CDP_PORT = String(cdpPort);
  process.env.CDP_PORT = String(cdpPort);
  const token = ensureBridgeNonce();

  console.log(`[empir3-bridge] starting payload runtime v${process.env.EMPIR3_BRIDGE_PAYLOAD_VERSION || 'dev'} (local token ready)`);

  // Replace any stale/wedged predecessor holding our ports before we bind.
  reapPredecessors(bridgePort, wrapperPort, cdpPort);

  const profile = configureAccountProfile({
    log: (message: string) => console.log(`[empir3-bridge] ${message}`),
  });
  console.log(`[empir3-bridge] controlled-browser profile=${profile.paired ? 'account-scoped' : (profile.explicit ? 'explicit' : 'unpaired')}`);

  loadBundle(BRIDGE_BUNDLE, 'cdp bridge');
  await waitFor(
    `http://127.0.0.1:${bridgePort}/health`,
    'CDP bridge HTTP server',
    30_000,
    (body) => body?.port === bridgePort && typeof body?.status === 'string',
    token,
  );

  loadBundle(SERVER_BUNDLE, 'http wrapper');
  await waitFor(`http://127.0.0.1:${wrapperPort}/api/health`, 'HTTP wrapper', 30_000, (body) => body?.engine === 'empir3-bridge', token);

  await new Promise<void>(() => {});
}

if (require.main === module) {
  start().catch((e) => {
    console.error('[empir3-bridge] payload runtime failed:', e?.stack || e?.message || e);
    process.exit(1);
  });
}
