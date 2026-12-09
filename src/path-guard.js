/**
 * Path read-guard — decides whether an already-resolved absolute path may be
 * read by desktop:file:pull.
 *
 * Why this exists: validateReadableFilePath was written for Windows and its
 * blocklist compares lowercased `c:\windows`-shaped prefixes. On Linux zero
 * of those prefixes match, so the moment the POSIX shell/file branch works,
 * `cat /etc/sudoers` — and every other system file — is reachable with NO
 * guard at all. This module is the POSIX twin, shipped in the same commit as
 * the POSIX branch it protects.
 *
 * Design choices:
 *  - Block by PATH BOUNDARY, never bare substring: `/etc` catches `/etc` and
 *    `/etc/passwd` but not `/etcetera`. Substring matching both over-blocks
 *    (legitimate `/opt/etc-tools`) and is trivially bypassed.
 *  - Keep `/var/log /srv /opt /home /usr/local` READABLE. A fleet agent
 *    legitimately reads logs and app dirs; over-blocking drives users to
 *    disable the guard entirely, which is worse than a tuned blocklist.
 *  - EMPIR3_ALLOWED_ROOTS turns on allowlist mode for enterprises: if set,
 *    ONLY paths under one of those roots are readable (blocklist still also
 *    applies, so an allowlisted /home can't reach /home/user/.ssh).
 *  - As on Windows, a blocklist is a speed bump. The real boundary on Linux
 *    is the systemd service user + ProtectSystem=full. See docs/SAFETY.md.
 */

'use strict';

const path = require('path');
const fs = require('fs');

/** Credential stores are protected independently of optional allowed roots.
 * Match whole components so ordinary project names remain readable. */
function blockedCredentialReadPath(target, platform = process.platform, opts = {}) {
  const raw = String(target);
  if (raw.includes('\0')) return 'Invalid file path';
  // opts.resolvedNetworkPath: the long-name form of a MAPPED drive path
  // (Y:/x resolves to //server/share/x). The caller asked for a drive path,
  // which the raw check already accepted; only the component rules apply.
  if (platform === 'win32' && !opts.resolvedNetworkPath && (/^\\\\/.test(raw) || raw.slice(2).includes(':'))) return 'Device, network and alternate-stream paths are not readable';
  const p = raw.replace(/\\/g, '/').toLowerCase();
  const base = p.slice(p.lastIndexOf('/') + 1);
  if (/^\.env(\.|$)/.test(base) || /\.(pem|key|pfx|p12|jks|keystore)$/.test(base)) return 'Cannot read credential/key file';
  if (/^(bridge-auth\.json|bridge-settings\.json)(\.|$)/.test(base)) return 'Cannot read Bridge credentials or private settings';
  if (/(^|\/)\.(codex|claude|grok|gemini|agy|antigravity)\/(auth\.json|\.?credentials\.json|oauth_creds\.json|secrets\.md)(\.|$)/.test(p)) return 'Cannot read agent credentials';
  if (/(^|\/)\.config\/(agy|gemini|gcloud|antigravity)\//.test(p)) return 'Cannot read provider credentials';
  if (/(^|\/)(\.empir3-bridge|\.claude-bridge)\/config\.json(\.|$)/.test(p)) return 'Cannot read Bridge API keys';
  if (/(^|\/)(\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.docker)\//.test(p)) return 'Cannot read credential directory';
  if (/(^|\/)(\.npmrc|\.netrc|\.pgpass|\.git-credentials)(\.|$)/.test(p)) return 'Cannot read credential file';
  if (/\/(appdata\/(local|roaming)|library\/application support)\/(google\/chrome|microsoft\/edge|chromium|bravesoftware|firefox|mozilla|microsoft\/credentials|microsoft\/vault)\//.test(p)
    || /\/\.config\/(google-chrome|chromium|microsoft-edge|brave-browser)\//.test(p)
    || /\/\.mozilla\//.test(p)) return 'Cannot read browser or operating-system credential stores';
  return blockedBridgePrivateStatePath(p, base);
}

/** The Bridge's own private state, its Chrome profiles, CLI transcripts and the
 * GitHub CLI token. `p` is the lowercased forward-slash path, `base` its last
 * component. Component-anchored so ordinary files such as cookies.md or
 * web-data.json stay readable, and ~/.empir3-bridge/runtime/videos plus
 * feedback screenshots stay pullable. */
function blockedBridgePrivateStatePath(p, base) {
  // Settings dir: %APPDATA%/Empir3 on Windows, ~/.empir3/Empir3 elsewhere
  // (auth, settings, pending-retire tokens, enroll token, Obsidian index, logs).
  if (/\/appdata\/roaming\/empir3(\/|$)/.test(p) || /(^|\/)\.empir3\/empir3(\/|$)/.test(p)) return 'Cannot read Bridge private state';
  if (/(^|\/)(\.empir3-bridge|\.claude-bridge)\/(profile[^/]*|profiles)(\/|$)/.test(p)) return 'Cannot read the Bridge browser profile (it holds your sign-ins and cookies)';
  if (/(^|\/)\.empir3-bridge\/(cli-runs|conversations|jobs)(\/|$)/.test(p)) return 'Cannot read Bridge private state';
  if (/(^|\/)\.empir3-bridge\/(account-profile-[a-z-]+\.json|nonce)$/.test(p)) return 'Cannot read Bridge private state';
  if (/(^|\/)\.empir3-bridge\/runtime\/feedback\/[^/]*\.jsonl$/.test(p)) return 'Cannot read Bridge private state';
  if (/(^|\/)\.claude\/projects\//.test(p) || /(^|\/)\.codex\/(sessions|archived_sessions)\//.test(p) || /(^|\/)\.gemini\/tmp\//.test(p)) return 'Cannot read agent CLI transcripts';
  if (/(^|\/)\.config\/gh\/hosts\.yml$/.test(p) || /\/appdata\/roaming\/github cli\/hosts\.yml$/.test(p)) return 'Cannot read GitHub CLI credentials';
  // Chromium credential stores in ANY profile (portable or otherwise).
  if (/^(cookies|login data|login data for account|web data|local state|extension cookies|safe browsing cookies|trust tokens)(-journal)?$/.test(base)) return 'Cannot read browser cookie or password stores';
  if (/\/(local storage\/leveldb|session storage|indexeddb)\//.test(p)) return 'Cannot read browser site storage';
  return null;
}

/** Every real name of an existing path. On Windows the JS fs.realpathSync
 * keeps 8.3 short names (<home>/EMPIR3~1 is ~/.empir3-bridge), so the
 * component rules and the protected-directory comparison were bypassed by
 * asking for the short name (bridge-pairing-sync-1 / bridge-server-3-6
 * follow-up). fs.realpathSync.native returns the long final path; both forms
 * are checked. Guarded by test/path-guard-short-names.test.mjs. */
function realPathForms(p, realpath = fs.realpathSync) {
  const forms = [realpath(p)];
  if (process.platform === 'win32' && typeof realpath.native === 'function') {
    try {
      const long = realpath.native(p);
      if (long && long !== forms[0]) forms.push(long);
    } catch { /* the JS form still applies */ }
  }
  return forms;
}

/** realPathForms for a configured location that may not exist yet. */
function configuredPathForms(p) {
  try { if (fs.existsSync(p)) return realPathForms(p); } catch { /* fall through */ }
  return [path.resolve(p)];
}

const isUncPath = p => /^[\\/]{2}/.test(String(p));

/** Resolve both file and allowlist roots before authorizing any exported bytes.
 * The caller still applies its system/extension policy to the returned path. */
function canonicalReadablePath(target, opts = {}) {
  const platform = opts.platform || process.platform;
  const deny = blockedCredentialReadPath(target, platform);
  if (deny) return { ok: false, error: deny };
  try {
    const forms = realPathForms(target);
    const canonical = forms[0];
    for (const form of forms) {
      // A mapped drive's long form is its UNC path; the device/network rule
      // already ran on what the caller asked for.
      const resolvedNetworkPath = form !== canonical && isUncPath(form) && !isUncPath(canonical);
      const blocked = blockedCredentialReadPath(form, platform, { resolvedNetworkPath });
      if (blocked) return { ok: false, error: blocked };
      if (platform !== 'win32') {
        const system = blockedPosixReadPath(form);
        if (system) return { ok: false, error: system };
      }
    }
    const normalize = p => platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p;
    const resolvedForms = forms.map(normalize);
    for (const secret of opts.protectedPaths || []) {
      // Protect configured paths too, including nonstandard config locations.
      if (!secret) continue;
      const secretForms = configuredPathForms(secret).map(normalize);
      if (resolvedForms.some(form => secretForms.includes(form))) return { ok: false, error: 'Cannot read Bridge credential/config file' };
    }
    for (const dir of opts.protectedDirs || []) {
      // Whole directories of private state (the live Chrome profile, the
      // settings dir, transcripts), compared after realpath so a junction,
      // symlink or 8.3 short-name alias into them is refused too.
      if (!dir) continue;
      const dirForms = configuredPathForms(dir).map(normalize);
      if (resolvedForms.some(form => dirForms.some(d => isUnder(form, d)))) return { ok: false, error: 'Cannot read Bridge private state' };
    }
    const roots = opts.allowedRoots || [];
    if (roots.length && !roots.some(root => {
      const rootForms = realPathForms(root).map(normalize);
      return resolvedForms.some(form => rootForms.some(r => isUnder(form, r)));
    })) {
      return { ok: false, error: 'Access denied: resolved path is outside the configured allowed roots' };
    }
    const stat = fs.statSync(canonical);
    if (!stat.isFile() || stat.nlink > 1) return { ok: false, error: 'Only regular files without hard links may be exported' };
    // Hand back the long name so the caller's own system-directory and name
    // rules see it too, except where a mapped drive would become a UNC path.
    const long = forms[forms.length - 1];
    return { ok: true, target: isUncPath(long) && !isUncPath(canonical) ? canonical : long };
  } catch {
    return { ok: false, error: 'File or allowed root is unavailable' };
  }
}

// Directory roots that must never be read on POSIX. Matched at a path
// boundary (the dir itself or anything beneath it).
const POSIX_BLOCKED_ROOTS = [
  '/etc', '/root', '/boot', '/sys', '/proc', '/dev',
  '/bin', '/sbin', '/usr/bin', '/usr/sbin', '/lib', '/lib64',
  '/var/lib', '/var/run', '/run',
];

// Fragments that mark a credential/secret file anywhere in the path.
// Directory fragments end in '/' and match as substrings; file fragments
// match only at a path-component boundary (`/environ` catches
// /proc/self/environ but NOT /notes/environment.md).
const POSIX_BLOCKED_FRAGMENTS = [
  '/.ssh/', '/.aws/', '/.gnupg/', '/.kube/', '/.azure/', '/.docker/',
  '/.npmrc', '/.netrc', '/.pgpass', '/.git-credentials',
  '/id_rsa', '/id_ed25519', '/id_ecdsa', '/id_dsa',
  '/shadow', '/gshadow', '/sudoers', '/environ',
  '/authorized_keys', '/known_hosts',
];

/** Fragment test with component-boundary semantics for file fragments. */
function containsBlockedFragment(p, frag) {
  if (frag.endsWith('/')) return p.includes(frag);
  return p.endsWith(frag) || p.includes(frag + '/') || p.includes(frag + '.');
}

// Basenames (case-insensitive) that are secrets wherever they live.
const BLOCKED_BASENAMES = /^(shadow|gshadow|passwd|sudoers|\.pgpass|\.netrc|\.npmrc|id_rsa|id_ed25519|id_ecdsa|id_dsa|authorized_keys|known_hosts)$/i;

function toPosixLower(p) {
  return String(p).replace(/\\/g, '/');
}

/**
 * Boundary-aware prefix test: is `target` equal to `root` or nested under it?
 * Both are forward-slash strings. Comparison is case-sensitive (correct for
 * POSIX; the Windows guard has its own case-insensitive path).
 */
function isUnder(target, root) {
  if (target === root) return true;
  const withSlash = root.endsWith('/') ? root : root + '/';
  return target.startsWith(withSlash);
}

/**
 * Decide whether a resolved absolute POSIX path is blocked for reading.
 *
 * @param {string} target   already-resolved absolute path (POSIX form)
 * @param {object} [opts]
 * @param {string[]} [opts.allowedRoots]  EMPIR3_ALLOWED_ROOTS list; when
 *                                        non-empty, allowlist mode is on.
 * @returns {string|null}   block reason, or null when readable
 */
function blockedPosixReadPath(target, opts = {}) {
  const p = toPosixLower(target);
  const base = p.slice(p.lastIndexOf('/') + 1);

  // Allowlist mode (enterprise): must be under an allowed root first.
  const allowedRoots = (opts.allowedRoots || []).map(toPosixLower).filter(Boolean);
  if (allowedRoots.length && !allowedRoots.some(root => isUnder(p, root))) {
    return 'Access denied: path is outside the configured allowed roots';
  }

  for (const root of POSIX_BLOCKED_ROOTS) {
    if (isUnder(p, root)) return `Access denied: system directory (${root})`;
  }
  for (const frag of POSIX_BLOCKED_FRAGMENTS) {
    if (containsBlockedFragment(p, frag)) return `Cannot read credential/secret file (${frag})`;
  }
  if (BLOCKED_BASENAMES.test(base)) return 'Cannot read credential/system file';

  return null;
}

/**
 * Parse EMPIR3_ALLOWED_ROOTS (path-separator or comma delimited) into a
 * resolved list. Returns [] when unset.
 */
function parseAllowedRoots(env = process.env) {
  const raw = env.EMPIR3_ALLOWED_ROOTS;
  if (!raw) return [];
  return String(raw)
    .split(/[;,\n]|:(?=\/)/) // comma/newline, or a colon that precedes an absolute path
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => {
      try { return path.resolve(s); } catch { return s; }
    });
}

module.exports = {
  blockedCredentialReadPath,
  blockedBridgePrivateStatePath,
  canonicalReadablePath,
  blockedPosixReadPath,
  parseAllowedRoots,
  isUnder,
  POSIX_BLOCKED_ROOTS,
  POSIX_BLOCKED_FRAGMENTS,
  BLOCKED_BASENAMES,
};
