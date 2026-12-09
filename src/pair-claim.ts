/**
 * pair-claim.ts — redeem a PRE-AUTHORIZED Empir3 pairing code on first run.
 *
 * The standard pairing flow (server.ts `startPairPoll`) has the BRIDGE create a
 * session and the user approve it in a browser at `/connect-bridge?code=`. This
 * module is the inverse, used by the install one-liner:
 *
 *     Empir3Setup.exe --pair <code>
 *
 * In that flow the user is ALREADY logged into Empir3 (they got the install link
 * from Vincent in chat), so Empir3 pre-authorizes a pairing session for them and
 * bakes the `code` into the command. The bridge just CLAIMS it on first boot —
 * no second login, no browser round-trip.
 *
 * Deliberately self-contained:
 *   - It runs in the bootstrapper / first-run context BEFORE the daemon
 *     (server.ts) is listening. Importing server.ts would boot the whole bridge
 *     and bind ports, so this module re-implements the small slice it needs.
 *   - It writes `bridge-auth.json` in the EXACT shape and location server.ts
 *     reads (see server.ts `saveBridgeAuth` / `AUTH_FILE` / `BridgeAuth`). Keep
 *     these in sync if the auth schema changes.
 *
 * Contract with Empir3 (must match `startPairPoll` in server.ts):
 *   GET <server>/api/auth/pairing-sessions/<code>
 *     200 { status: 'pending' }                         → keep polling
 *     200 { status: 'claimed', deviceToken, deviceId, userId, email,
 *           name, role, channelId, serverUrl, wsUrl }   → write auth, done
 *     404                                                → expired / unknown code
 *
 * Never hangs the install: bounded poll, then a graceful give-up so first-run
 * falls through to the normal (interactive) pairing path.
 */

import { mkdirSync, writeFileSync, readFileSync, chmodSync } from 'fs';
import { homedir, hostname } from 'os';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { request as httpRequest } from 'http';
import { request as httpsRequest } from 'https';
import { normalizeServer, classifyServer, DEFAULT_EMPIR3_SERVER, isSecureTransportUrl, resolveIssuedUrls, INSECURE_SERVER_MESSAGE } from './empir3-url.js';
const { revokePriorDeviceCredential, revokeCurrentDeviceCredential } = require('./account-handover.js');
const { accountKeyFor } = require('./account-profile.js');

// Mirror server.ts: %APPDATA%\Empir3 on Windows, ~/.empir3/Empir3 elsewhere.
const SETTINGS_DIR = join(process.env.APPDATA || join(homedir(), '.empir3'), 'Empir3');
const AUTH_FILE = join(SETTINGS_DIR, 'bridge-auth.json');
const SETTINGS_FILE = join(SETTINGS_DIR, 'bridge-settings.json');

export interface ClaimResult {
  ok: boolean;
  status: 'claimed' | 'expired' | 'timed_out' | 'invalid' | 'error';
  reason?: string;
  user?: { id?: string; email?: string };
  authFile?: string;
}

/**
 * Write bridge-auth.json at 0600 inside a 0700 dir. Mirrors server.ts
 * `writeSecureJson` — this module is deliberately self-contained (it runs before
 * the daemon exists), so the small duplication is intentional; keep both in sync.
 *
 * The token in this file grants device access, so a default-mode (0644) write lets
 * every local user on a shared Linux box read it. Windows uses ACLs and ignores
 * POSIX modes, hence the platform guard; chmod is best-effort everywhere.
 */
function writeAuthFileSecurely(auth: unknown): void {
  mkdirSync(SETTINGS_DIR, { recursive: true });
  if (process.platform !== 'win32') {
    try { chmodSync(SETTINGS_DIR, 0o700); } catch { /* best-effort */ }
  }
  // writeFileSync's `mode` is ignored when the file already exists, so chmod
  // after the write to also repair a pre-existing world-readable file.
  writeFileSync(AUTH_FILE, JSON.stringify(auth, null, 2), { mode: 0o600 });
  if (process.platform !== 'win32') {
    try { chmodSync(AUTH_FILE, 0o600); } catch { /* best-effort */ }
  }
}

export type ReplaceAccountPrompt = (accounts: { currentEmail: string; nextEmail: string }) => Promise<boolean> | boolean;

type ClaimOptions = {
  serverUrl?: string;
  tries?: number;
  intervalMs?: number;
  log?: (msg: string) => void;
  /** Explicit `--pair-replace`: the person running the command chose to
   *  replace a different account already signed in on this computer. */
  allowReplace?: boolean;
  /** Interactive confirmation naming both accounts (console prompt). A true
   *  answer also counts as the local confirmation of the new pairing. */
  confirmReplace?: ReplaceAccountPrompt;
};

export const ACCOUNT_CONFLICT_MESSAGE = 'This computer is already signed in to another Empir3 account. Sign out in the Bridge first.';

function readExistingAuth(): any {
  try { return JSON.parse(readFileSync(AUTH_FILE, 'utf-8')); } catch { return null; }
}

function hasCredential(auth: any): boolean {
  return !!(auth && (auth.deviceToken || auth.legacyToken || auth.token));
}

function accountLabel(auth: any): string {
  return String(auth?.user?.email || auth?.user?.name || auth?.user?.id || 'an unknown account');
}

/** Interactive console confirmation for `--pair` on a computer that is already
 *  signed in to a different account. Only asks on a real terminal; anything
 *  unattended answers no, so the existing account stays. */
export function consoleConfirmReplace(timeoutMs = 120_000): ReplaceAccountPrompt {
  return async ({ currentEmail, nextEmail }) => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
    const { createInterface } = require('readline');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer: string = await new Promise((resolveAnswer) => {
        const timer = setTimeout(() => resolveAnswer(''), timeoutMs);
        rl.question(`This computer's Empir3 Bridge is signed in as ${currentEmail}.
This install link signs it in as ${nextEmail} instead, and that account gets this computer.
Replace ${currentEmail} with ${nextEmail}? Type yes to replace: `, (a: string) => {
          clearTimeout(timer);
          resolveAnswer(a);
        });
      });
      return /^\s*y(es)?\s*$/i.test(answer);
    } finally {
      rl.close();
    }
  };
}

// server-url helpers live in ./empir3-url.js (shared with server.ts + enroll.js)

function getJson(urlStr: string, timeoutMs: number, deviceId: string): Promise<{ status: number; body: any }> {
  return new Promise((resolvePromise, reject) => {
    let u: URL;
    try { u = new URL(urlStr); } catch (e) { reject(e); return; }
    const lib = u.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = lib({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''),
      method: 'GET',
      headers: { 'User-Agent': 'empir3-bridge-pair', Accept: 'application/json', 'X-Empir3-Device-Id': deviceId },
    }, (response) => {
      let chunks = '';
      response.on('data', (c) => { chunks += c; });
      response.on('end', () => {
        let parsed: any = null;
        try { parsed = JSON.parse(chunks); } catch { /* leave null */ }
        resolvePromise({ status: response.statusCode || 0, body: parsed });
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('request timed out')));
    req.end();
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A pairing code is opaque but should look sane before we put it in a URL. */
function looksLikeCode(code: string): boolean {
  return /^[A-Za-z0-9._-]{6,128}$/.test(code);
}

/**
 * Claim a pre-authorized pairing code and persist bridge-auth.json.
 *
 * Bounded: at most `tries` polls (default 10) spaced `intervalMs` (default
 * 1500ms) apart — ~15s worst case. A pre-authorized session normally returns
 * `claimed` on the first poll; the loop only exists to absorb a brief
 * server-side propagation delay. Returns a structured result; never throws for
 * an expected outcome (expired / timeout / bad code).
 */
export async function claimPairingCode(code: string, opts: ClaimOptions = {}): Promise<ClaimResult> {
  const log = opts.log || (() => {});
  const trimmed = String(code || '').trim();
  if (!looksLikeCode(trimmed)) {
    return { ok: false, status: 'invalid', reason: 'pairing code missing or malformed' };
  }

  const serverUrl = normalizeServer(opts.serverUrl || process.env.EMPIR3_SERVER || DEFAULT_EMPIR3_SERVER);
  // The claim response carries a bearer device token: refuse a cleartext
  // non-loopback server before persisting anything or sending any request.
  if (!isSecureTransportUrl(serverUrl)) {
    return { ok: false, status: 'invalid', reason: INSECURE_SERVER_MESSAGE };
  }
  const tries = Math.max(1, opts.tries ?? 10);
  const intervalMs = Math.max(250, opts.intervalMs ?? 1500);
  const sessionUrl = `${serverUrl}/api/auth/pairing-sessions/${encodeURIComponent(trimmed)}`;

  // Persist the device identity before spending the one-time capability. A failed
  // settings write must not leave a credential bound to an unremembered device.
  let deviceId: string;
  try {
    let settings: Record<string, any> = {};
    try { settings = JSON.parse(readFileSync(SETTINGS_FILE, 'utf-8')); }
    catch (error: any) { if (error?.code !== 'ENOENT') throw error; }
    deviceId = typeof settings.deviceId === 'string' && /^[A-Za-z0-9_.:-]{8,80}$/.test(settings.deviceId)
      ? settings.deviceId : `bridge-${randomUUID()}`;
    mkdirSync(SETTINGS_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(SETTINGS_FILE, JSON.stringify({ ...settings, deviceId, deviceName: settings.deviceName || hostname() }, null, 2), { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(SETTINGS_FILE, 0o600);
  } catch { return { ok: false, status: 'error', reason: 'Could not save the device identity. Pairing was not redeemed.' }; }

  let lastReason = 'no response';
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const r = await getJson(sessionUrl, 5000, deviceId);

      if (r.status === 404) {
        log(`pairing code expired or unknown (404) after ${attempt} attempt(s)`);
        return { ok: false, status: 'expired', reason: 'code expired or unknown' };
      }

      const status = r.body?.status;

      if (r.status === 200 && status === 'claimed' && /^e3dt_[a-f0-9]{48}$/.test(r.body?.deviceToken || '') && r.body.deviceId === deviceId && typeof r.body.userId === 'string') {
        // Keep the issuer's origin: the response cannot move the server or
        // send the relay (and its bearer token) to another host.
        const issued = resolveIssuedUrls(serverUrl, r.body.serverUrl, r.body.wsUrl || r.body.relayUrl);
        if (issued.ignored) log(`warning: pairing response offered another server/relay; keeping ${issued.serverUrl}`);
        const sUrl = issued.serverUrl;
        const auth: Record<string, any> = {
          deviceToken: r.body.deviceToken as string,
          deviceId,
          deviceTokenMintedAt: new Date().toISOString(),
          user: {
            id: r.body.userId,
            email: r.body.email,
            name: r.body.name,
            role: r.body.role,
          },
          channelId: r.body.channelId || null,
          serverUrl: sUrl,
          wsUrl: issued.wsUrl,
          environment: classifyServer(sUrl),
          // An install link signs in whichever account minted the code, with
          // nobody at this computer having confirmed it. The Bridge asks the
          // person here to Keep or Sign out, and holds the one-time copy of
          // the unpaired browser profile until they keep it.
          pairedVia: 'preauthorized-code',
          pairingConfirmed: false,
        };
        const existing = readExistingAuth();
        const existingKey = accountKeyFor(existing);
        const nextKey = accountKeyFor(auth);
        if (hasCredential(existing) && existingKey !== nextKey) {
          let confirmed = false;
          if (!opts.allowReplace && opts.confirmReplace) {
            try { confirmed = !!(await opts.confirmReplace({ currentEmail: accountLabel(existing), nextEmail: accountLabel(auth) })); } catch { confirmed = false; }
          }
          if (!opts.allowReplace && !confirmed) {
            // Never silently move a signed-in computer to another account.
            // Retire the credential this claim just minted so it is not left
            // live on the server, and keep the existing sign-in untouched.
            try { await revokeCurrentDeviceCredential({ previousAuth: auth }); } catch { /* best-effort */ }
            log(`refused: this computer is signed in as ${accountLabel(existing)}; the install link was for ${accountLabel(auth)}. Sign out in the Bridge first, or rerun with --pair-replace.`);
            return { ok: false, status: 'invalid', reason: ACCOUNT_CONFLICT_MESSAGE };
          }
          if (confirmed) auth.pairingConfirmed = true;
        } else if (hasCredential(existing) && existingKey && existingKey === nextKey && existing?.pairingConfirmed !== false) {
          // Re-pairing the account that is already confirmed here.
          auth.pairingConfirmed = true;
        }
        const handover = await revokePriorDeviceCredential(auth);
        if (handover.attempted && !handover.revoked) {
          log(`warning: prior device credential could not be retired during account switch (HTTP ${handover.status || 'unavailable'})`);
        }
        writeAuthFileSecurely(auth);
        log(`paired as ${auth.user.email || auth.user.id || 'unknown user'} → ${AUTH_FILE}`);
        return { ok: true, status: 'claimed', user: { id: auth.user.id, email: auth.user.email }, authFile: AUTH_FILE };
      }

      if (status === 'pending') {
        lastReason = 'session still pending authorization';
      } else {
        lastReason = r.body?.error || `unexpected response (HTTP ${r.status}${status ? `, status=${status}` : ''})`;
      }
      log(`attempt ${attempt}/${tries}: ${lastReason}`);
    } catch (e: any) {
      lastReason = e?.message || String(e);
      log(`attempt ${attempt}/${tries} errored: ${lastReason}`);
    }

    if (attempt < tries) await sleep(intervalMs);
  }

  return { ok: false, status: 'timed_out', reason: lastReason };
}
