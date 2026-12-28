/**
 * GitHub CLI handler.
 *
 * Same mental model as cli-runner.ts / higgsfield-cli.ts: the user already
 * authenticated `gh` locally; the bridge is a permission gate + execution
 * surface, NOT a GitHub API client. This lets a REMOTE empir3 team agent
 * (Koba / Vincent) act on GitHub as the user through the user's local gh
 * auth, with NO token handoff — exactly parallel to lending Claude Max.
 *
 * Surface: remote / empir3 only (the `github:exec` relay command). It is
 * deliberately NOT exposed as a local MCP tool — local coding agents already
 * run `gh` straight from the shell, so a local wrapper would add nothing.
 *
 * ── This file is the SAFETY BOUNDARY ──────────────────────────────────────
 * Every `gh` invocation is classified into a *scope* (read / pr / issue /
 * repo / release / workflow / admin / api_write). The scope must be enabled
 * in `settings.githubScopes` or the call is refused. A small set of
 * subcommands are HARD-BLOCKED regardless of scopes because they defeat the
 * permission model itself (token exfil, de-auth, arbitrary-code aliases &
 * extensions). Unrecognized commands default-DENY.
 *
 * The consumer (empir3-server choosing to send `github:exec`) is DORMANT
 * until the server-side routing lands (other repo). Shipping this behind
 * `lendGitHubCli` (default OFF) is safe: nothing can invoke it yet.
 *
 * Spawn is argv-only (shell:false), so shell metacharacters inside a gh
 * argument are literal and cannot inject. gh.exe is preferred on Windows; if
 * only a .cmd/.bat shim exists (which cmd.exe re-parses), arguments carrying
 * cmd metacharacters are refused. Every lent command runs in a fresh, empty
 * temp directory that is removed afterwards, with a minimal environment.
 */

import { spawn } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveExecutableCandidates } from '../executable-resolver.js';
import { registerOwnedCliProcess, terminateCliProcessTree } from '../cli-process-tree.js';
import { resolveWindowsShimSpawn } from '../windows-shim-spawn.js';

const STATUS_TIMEOUT_MS = 10 * 1000;
const EXEC_TIMEOUT_MS = 90 * 1000;
const SIGTERM_GRACE_MS = 5000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 65536;

export type GhScope =
  | 'read' | 'pr' | 'issue' | 'repo' | 'release' | 'workflow' | 'admin' | 'api_write';

export const GH_SCOPES: GhScope[] = [
  'read', 'pr', 'issue', 'repo', 'release', 'workflow', 'admin', 'api_write',
];

// Default scope matrix when the lend is first switched on — the
// "write minus account-destroying" baseline. workflow/admin/api_write are
// off until the user opts in (they spend CI, touch secrets, or do raw
// writes). Mirrored by the settings UI defaults.
export function defaultGhScopes(): Record<GhScope, boolean> {
  return {
    read: true, pr: true, issue: true, repo: true, release: true,
    workflow: false, admin: false, api_write: false,
  };
}

export function normalizeGhScopes(raw: any): Record<GhScope, boolean> {
  const base = defaultGhScopes();
  if (raw && typeof raw === 'object') {
    for (const s of GH_SCOPES) {
      if (typeof raw[s] === 'boolean') base[s] = raw[s];
    }
  }
  return base;
}

// ── Binary discovery ────────────────────────────────────────────
//
// Centralized in executable-resolver.ts — an in-process PATH + well-known-dir
// scan (incl. the GitHub CLI install dir, winget Links/Packages, and a GH_BIN
// override) that doesn't depend on the daemon's inherited PATH. This avoids the
// class of bug where a winget-installed `gh` resolved from the user's shell but
// not from the tray-launched daemon's `where gh`.
//
// Unlike resolveExecutable(), gh prefers the real gh.exe on Windows: a .cmd
// shim must be run through cmd.exe, which re-parses quotes and metacharacters
// in the caller's argv (the BatBadBut class).
export function pickGhBinary(candidates: string[], platform: string = process.platform): string | null {
  if (!candidates.length) return null;
  if (platform === 'win32') {
    return candidates.find(p => p.toLowerCase().endsWith('.exe'))
      || candidates.find(p => /\.(cmd|bat)$/i.test(p))
      || candidates[0];
  }
  return candidates[0];
}

function findGhBinary(): string | null {
  return pickGhBinary(resolveExecutableCandidates('gh'));
}

/** cmd.exe metacharacters that a .cmd/.bat shim would re-interpret. */
const CMD_SHIM_UNSAFE = /["%^&|<>!\r\n]/;

export function isWindowsShim(bin: string, platform: string = process.platform): boolean {
  return platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
}

// ── Child environment ───────────────────────────────────────────
//
// gh runs with only what it needs to find its config, keyring and network,
// so a lent command cannot read unrelated secrets out of the Bridge process
// environment, and debug/editor/pager/browser overrides cannot be used to
// print requests or launch a program. GH_TOKEN and friends pass through
// because that is how some users authenticate gh; --jq expressions that read
// the environment are refused by the classifier.
const GH_ENV_ALLOW = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'USERNAME', 'USERDOMAIN', 'USER', 'LOGNAME',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'GH_CONFIG_DIR', 'GH_HOST', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'SSH_AUTH_SOCK', 'GIT_SSH', 'GIT_SSH_COMMAND',
]);

export function ghChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined && GH_ENV_ALLOW.has(k.toUpperCase())) env[k] = v;
  }
  env.GH_PROMPT_DISABLED = '1';
  env.GH_NO_UPDATE_NOTIFIER = '1';
  env.GH_NO_EXTENSION_UPDATE_NOTIFIER = '1';
  env.GH_SPINNER_DISABLED = '1';
  return env;
}

// ── Spawn helper ────────────────────────────────────────────────
interface SpawnResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  timedOut: boolean;
}

interface SpawnOptions {
  /** Working directory; githubExec always passes a fresh temp workspace. */
  cwd?: string;
}

function spawnCapture(bin: string, argv: string[], timeoutMs: number, opts: SpawnOptions = {}): Promise<SpawnResult> {
  return new Promise(resolve => {
    const start = Date.now();
    let child;
    try {
      // gh is normally gh.exe. A `.cmd` shim is unwrapped to its real target
      // (or refused for cmd-unsafe arguments) so relay-supplied argv is never
      // re-parsed by cmd.exe (BatBadBut); see windows-shim-spawn.ts. githubExec
      // has already refused cmd metacharacters for a shim as well. The child
      // gets the scrubbed gh environment and, for lent commands, the empty
      // temp workspace as its cwd.
      const invocation = resolveWindowsShimSpawn(bin, argv);
      child = registerOwnedCliProcess(spawn(invocation.command, invocation.args, {
        windowsHide: true,
        env: { ...ghChildEnv(), ...(invocation.env || {}) },
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
      }), 'github-cli');
    } catch (e: any) {
      resolve({ exitCode: -1, stdout: '', stderr: `spawn failed: ${e?.message || String(e)}`, elapsedMs: Date.now() - start, timedOut: false });
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killed = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const timer = setTimeout(() => {
      timedOut = true;
      killed = true;
      void terminateCliProcessTree(child, { signal: 'SIGTERM', reason: 'GitHub CLI timeout' });
      setTimeout(() => { void terminateCliProcessTree(child, { signal: 'SIGKILL', reason: 'GitHub CLI timeout force' }); }, SIGTERM_GRACE_MS);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= MAX_BUFFER_BYTES) stdout += chunk.toString('utf-8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= MAX_BUFFER_BYTES) stderr += chunk.toString('utf-8');
    });
    child.on('error', (err: any) => {
      stderr += `\n[spawn error] ${err?.message || String(err)}`;
    });
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      resolve({
        exitCode: killed ? -1 : (code ?? -1),
        stdout,
        stderr,
        elapsedMs: Date.now() - start,
        timedOut,
      });
    });
  });
}

function clamp(s: string): string {
  if (s.length <= MAX_OUTPUT_CHARS) return s;
  return `${s.slice(0, MAX_OUTPUT_CHARS)}\n… (truncated, ${s.length} total chars)`;
}

// ── Argv normalization ──────────────────────────────────────────
//
// Accept argv as a string[] (preferred — no ambiguity) or a single command
// string (tokenized quote-aware). A leading "gh" token is stripped so both
// ["gh","pr","list"] and ["pr","list"] work. Because the spawn is argv-only
// (shell:false), quote-tokenization only affects *which* gh subcommand we
// classify; it can never produce shell injection.
function toArgv(input: unknown): { argv: string[] | null; error?: string } {
  let argv: string[];
  if (Array.isArray(input)) {
    argv = input.map(x => String(x));
  } else if (typeof input === 'string') {
    argv = tokenize(input);
  } else {
    return { argv: null, error: 'github:exec requires `args` as a string[] (preferred) or a command string' };
  }
  argv = argv.filter(a => a.length > 0);
  if (argv.length && argv[0].toLowerCase() === 'gh') argv = argv.slice(1);
  if (!argv.length) return { argv: null, error: 'github:exec: empty gh command' };
  return { argv };
}

function tokenize(cmd: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd)) !== null) {
    out.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  return out;
}

// ── Scope classification — the safety boundary ──────────────────
//
// Security audit 2026-12-08 (bridge-cli-exec-3, bridge-server-4-3): the old
// classifier looked only at argv[0]/argv[1]. That let the default `read`
// scope print the OAuth token (`auth status --show-token`), let
// `release download -D <any dir>` drop attacker files into the Startup
// folder, and let `gist create ~/.ssh/id_ed25519` publish local secrets under
// the default `repo` scope. Classification now reads the WHOLE argv:
//
//   1. The command and its verb must be plain words in fixed positions, so
//      cobra's "flags before the subcommand" form cannot hide the real verb.
//   2. Flags are parsed shorthand-aware (`--flag=value`, `-Dpath`, `-iXPOST`
//      clusters), and every flag that reads or writes a LOCAL path is refused
//      (only `-`, meaning stdin/stdout, is allowed).
//   3. `auth` is lent only as `auth status` with an allow-list of flags;
//      `config` only for non-secret keys; `gh api` is `read` only when every
//      flag is on a read allow-list.
//   4. Disk-writing verbs (`download`) are no longer `read`.
//   5. Every verb comes from an explicit per-group allow-list (GH_VERBS); a
//      verb gh adds later is refused until it is reviewed, never mapped to
//      its group's write scope. test/github-cli-gh-help-contract.test.mjs
//      walks the installed gh's --help to catch new verbs and path flags.
//
// githubExec additionally runs gh in a fresh, empty temp directory (removed
// afterwards) with a minimal environment, so a relative path can only ever
// touch that throwaway directory.

export interface GhClassification {
  decision: 'allow' | 'block';
  scope?: GhScope;
  reason?: string;
}

// Explicit per-group verb allow-list (security audit 2026-12-08, review
// pass 2). A verb that is not listed here is REFUSED, never mapped to its
// group's write scope: gh keeps adding verbs (`repo read-file -o <path>`,
// `release verify-asset <file>`, `issue develop --worktree <path>`) and a
// new verb must be reviewed for local-path flags before it is lent.
// test/github-cli-gh-help-contract.test.mjs walks the installed gh's --help
// and fails when gh grows a verb or a path flag this table has not reviewed.
// Verbs that read or write local paths still pass localPathViolation first.
type VerbTable = Record<string, GhScope>;
const R: GhScope = 'read';
const GH_VERBS: Record<string, VerbTable> = {
  pr: {
    list: R, view: R, status: R, diff: R, checks: R,
    create: 'pr', checkout: 'pr', close: 'pr', comment: 'pr', edit: 'pr', lock: 'pr', merge: 'pr',
    ready: 'pr', reopen: 'pr', revert: 'pr', review: 'pr', unlock: 'pr', 'update-branch': 'pr',
  },
  issue: {
    list: R, view: R, status: R,
    create: 'issue', close: 'issue', comment: 'issue', develop: 'issue', edit: 'issue', lock: 'issue',
    pin: 'issue', reopen: 'issue', transfer: 'issue', unlock: 'issue', unpin: 'issue',
    delete: 'admin',
  },
  release: {
    // verify-asset hashes a LOCAL file: not lent.
    list: R, view: R, verify: R,
    // download writes to disk (only `-O -` / the temp workspace survive the path check).
    create: 'release', delete: 'release', 'delete-asset': 'release', download: 'release',
    edit: 'release', upload: 'release',
  },
  repo: {
    // read-file -o / --output is refused by the path check; plain read-file prints to stdout.
    list: R, view: R, 'read-dir': R, 'read-file': R,
    create: 'repo', archive: 'repo', unarchive: 'repo', clone: 'repo', edit: 'repo', fork: 'repo',
    rename: 'repo', 'set-default': 'repo', sync: 'repo',
    delete: 'admin',
  },
  run: { list: R, view: R, watch: R, cancel: 'workflow', delete: 'workflow', download: 'workflow', rerun: 'workflow' },
  workflow: { list: R, view: R, disable: 'workflow', enable: 'workflow', run: 'workflow' },
  cache: { list: R, delete: 'workflow' },
  label: { list: R, clone: 'repo', create: 'repo', delete: 'repo', edit: 'repo' },
  project: {
    list: R, view: R, 'field-list': R, 'item-list': R,
    close: 'repo', copy: 'repo', create: 'repo', delete: 'repo', edit: 'repo', 'field-create': 'repo',
    'field-delete': 'repo', 'item-add': 'repo', 'item-archive': 'repo', 'item-create': 'repo',
    'item-delete': 'repo', 'item-edit': 'repo', link: 'repo', 'mark-template': 'repo', unlink: 'repo',
  },
  gist: { list: R, view: R, clone: 'repo', create: 'repo', delete: 'repo', edit: 'repo', rename: 'repo' },
  // Account/infra surface: even reads stay behind admin (off by default).
  secret: { list: 'admin', set: 'admin', delete: 'admin' },
  variable: { list: 'admin', get: 'admin', set: 'admin', delete: 'admin' },
  org: { list: 'admin' },
  'ssh-key': { list: 'admin', add: 'admin', delete: 'admin' },
  'gpg-key': { list: 'admin', add: 'admin', delete: 'admin' },
  // code/cp/ssh/jupyter/ports touch this device and are hard-blocked.
  codespace: {
    list: 'admin', view: 'admin', logs: 'admin', create: 'admin', delete: 'admin', edit: 'admin',
    rebuild: 'admin', stop: 'admin',
  },
  ruleset: { list: R, view: R, check: R },
  config: { list: R, get: R, set: 'admin' },
  search: { code: R, commits: R, issues: R, prs: R, repos: R },
  auth: { status: R },
  alias: { list: R },
  extension: { list: R },
};

// `gh repo <verb> <sub>` groups.
const GH_REPO_SUBVERBS: Record<string, VerbTable> = {
  'deploy-key': { list: R, add: 'repo', delete: 'repo' },
  autolink: { list: R, view: R, create: 'repo', delete: 'repo' },
  gitignore: { list: R, view: R },
  license: { list: R, view: R },
};

// Root commands that take no subcommand.
const GH_ROOT_READ = new Set(['status', 'version', 'help', 'browse']);

/** Lent verbs per group, for the gh --help contract test. */
export function lentGhVerbs(): { groups: Record<string, string[]>; repoSubverbs: Record<string, string[]> } {
  const groups: Record<string, string[]> = {};
  for (const [g, t] of Object.entries(GH_VERBS)) groups[g] = Object.keys(t);
  const repoSubverbs: Record<string, string[]> = {};
  for (const [v, t] of Object.entries(GH_REPO_SUBVERBS)) repoSubverbs[v] = Object.keys(t);
  return { groups, repoSubverbs };
}

// Cobra aliases that would otherwise slip past a verb-keyed rule
// (`gist new <file>` is `gist create <file>`).
const VERB_ALIASES: Record<string, string> = { new: 'create', ls: 'list', co: 'checkout', rm: 'delete' };
const CMD_ALIASES: Record<string, string> = { cs: 'codespace', extensions: 'extension', ext: 'extension' };


const LOCAL_FILE_REASON = (cmd: string, verb: string) =>
  `gh ${cmd}${verb ? ` ${verb}` : ''} would read or write a local file on this device; that is not lent. ` +
  'Pass text inline (e.g. --body "...") or print to stdout instead.';

// Long flags that take a LOCAL path on any gh command that has them. `-`
// (stdin/stdout) is the only value allowed.
const PATH_LONG_FLAGS = new Set(['body-file', 'notes-file', 'input', 'dir', 'output', 'env-file', 'recover', 'from-file']);
// Long flags whose value is always a local path, with no stdio form:
// --attach uploads a local image/video (pr/issue create, comment, edit) and
// --worktree checks a branch out at a local path (pr checkout, issue develop).
const PATH_ONLY_LONG_FLAGS = new Set(['attach', 'worktree']);

interface FlagSpec {
  /** Short letters that take a value (used only to find positionals). */
  valueShort: string;
  /** Long names that take a value (used only to find positionals). */
  valueLong: string[];
  /** Short letters whose value is a local path. */
  pathShort?: string;
  /** Extra long names (beyond PATH_LONG_FLAGS) whose value is a local path. */
  pathLong?: string[];
  /** Short/long flags whose `key=@file` value reads a local file. */
  atFileShort?: string;
  atFileLong?: string[];
}

// Value-taking flags are listed only for the commands whose POSITIONALS are
// checked (gist/release/key files, clone destinations), and only where gh's
// grammar is certain: a boolean wrongly listed as value-taking would swallow
// the next word and hide it from the positional check.
function flagSpecFor(cmd: string, verb: string, sub: string): FlagSpec {
  const none: FlagSpec = { valueShort: '', valueLong: [] };
  switch (`${cmd} ${verb}`) {
    case 'gist create':
      return { valueShort: 'df', valueLong: ['desc', 'filename'] };
    case 'gist edit':
      // `gist edit <id> [<filename>]`: a second positional is a LOCAL file uploaded into the gist.
      return { valueShort: 'adfr', valueLong: ['add', 'desc', 'filename', 'remove'], pathShort: 'a', pathLong: ['add'] };
    case 'pr create':
      // -T/--template is a template FILE; -F/--body-file reads a local file.
      return { valueShort: '', valueLong: [], pathShort: 'FT', pathLong: ['template'] };
    case 'repo read-file':
      return { valueShort: '', valueLong: [], pathShort: 'o' };
    case 'release create':
      return { valueShort: 'RFnt', valueLong: ['repo', 'notes-file', 'notes', 'title', 'target', 'discussion-category', 'notes-start-tag'], pathShort: 'F' };
    case 'release edit':
      return { valueShort: '', valueLong: [], pathShort: 'F' };
    case 'release upload':
      return { valueShort: 'R', valueLong: ['repo'] };
    case 'release download':
      return { valueShort: '', valueLong: [], pathShort: 'DO' };
    case 'run download':
      return { valueShort: '', valueLong: [], pathShort: 'D' };
    case 'repo clone':
      return { valueShort: 'u', valueLong: ['upstream-remote-name'] };
    case 'repo create':
      return { valueShort: '', valueLong: [], pathShort: 's', pathLong: ['source'] };
    case 'secret set':
    case 'variable set':
      return { valueShort: '', valueLong: [], pathShort: 'f' };
    case 'ssh-key add':
      return { valueShort: 't', valueLong: ['title', 'type'] };
    case 'gpg-key add':
      return { valueShort: 't', valueLong: ['title'] };
    case 'workflow run':
      return { valueShort: '', valueLong: [], atFileShort: 'F', atFileLong: ['field'] };
    case 'repo deploy-key':
      return sub === 'add' ? { valueShort: 'Rt', valueLong: ['repo', 'title'] } : none;
    default:
      break;
  }
  // -F is --body-file on every pr/issue verb that has it.
  if (cmd === 'pr' || cmd === 'issue') return { valueShort: '', valueLong: [], pathShort: 'F' };
  if (cmd === 'api') {
    return {
      valueShort: 'XHFfqtp',
      valueLong: ['method', 'header', 'field', 'raw-field', 'jq', 'template', 'preview', 'input', 'hostname', 'cache'],
      atFileShort: 'F', atFileLong: ['field'],
    };
  }
  return none;
}

interface ParsedFlag { name: string; long: boolean; value?: string }
interface ParsedArgs { flags: ParsedFlag[]; positionals: string[] }

/**
 * pflag-style parse used to find POSITIONALS and to read `gh api` flags. An
 * unknown short letter is treated as a boolean (the rest of its cluster is
 * still read), and an unknown long flag without `=` as a boolean (the next
 * word is then checked as a positional). Both can only cause a refusal.
 */
export function parseGhArgs(args: string[], spec: FlagSpec): ParsedArgs {
  const flags: ParsedFlag[] = [];
  const positionals: string[] = [];
  const valueShort = new Set(spec.valueShort.split(''));
  const valueLong = new Set(spec.valueLong);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { positionals.push(...args.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = (eq === -1 ? a.slice(2) : a.slice(2, eq)).toLowerCase();
      if (eq !== -1) { flags.push({ name, long: true, value: a.slice(eq + 1) }); continue; }
      if (valueLong.has(name)) { flags.push({ name, long: true, value: args[i + 1] ?? '' }); i++; continue; }
      flags.push({ name, long: true });
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      // Single-dash cluster: -abc, -Dpath, -D=path, -iXPOST.
      for (let j = 1; j < a.length; j++) {
        const ch = a[j];
        if (valueShort.has(ch)) {
          let value = a.slice(j + 1);
          if (value.startsWith('=')) value = value.slice(1);
          if (!value && j === a.length - 1) { value = args[i + 1] ?? ''; i++; }
          flags.push({ name: ch, long: false, value });
          break;
        }
        flags.push({ name: ch, long: false });
      }
      continue;
    }
    positionals.push(a);
  }
  return { flags, positionals };
}

/**
 * Grammar-free scan for the values of specific flags. Every dash-prefixed
 * token is read as a flag (even one that is really another flag's value),
 * and every letter of a short cluster is checked, so `-wF x`, `-Dpath`,
 * `-D=path`, `--dir=path` and `--dir path` are all found. This errs only
 * toward refusing.
 */
function scanFlagValues(args: string[], shortLetters: string, longNames: Set<string>): string[] {
  const letters = new Set(shortLetters.split('').filter(Boolean));
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = (eq === -1 ? a.slice(2) : a.slice(2, eq)).toLowerCase();
      if (longNames.has(name)) out.push(eq === -1 ? (args[i + 1] ?? '') : a.slice(eq + 1));
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        if (!letters.has(a[j])) continue;
        let v = a.slice(j + 1);
        if (v.startsWith('=')) v = v.slice(1);
        out.push(v || (args[i + 1] ?? ''));
        break;
      }
    }
  }
  return out;
}

function isStdio(value: string | undefined): boolean {
  return value === '-';
}

/** Absolute, home-relative, UNC or parent-escaping path. */
function escapesWorkspace(p: string): boolean {
  if (!p) return false;
  if (/^[A-Za-z]:/.test(p) || /^[\\/]/.test(p) || /^~/.test(p)) return true;
  return p.split(/[\\/]+/).some(seg => seg === '..');
}

const GITHUB_HOST_RE = /^(?:github\.com|[a-z0-9-]+\.github\.com|[a-z0-9-]+\.ghe\.com)$/i;

// gh's gojq exposes the process environment through `env` / `$ENV`; the
// environment may carry GH_TOKEN, so a --jq expression that reads it is refused.
const JQ_ENV_RE = /\$ENV\b|(^|[^A-Za-z0-9_$.])env\b/;

function usesJq(args: string[]): boolean {
  return args.some(a => a === '--jq' || a.startsWith('--jq=') || (/^-[A-Za-z]+/.test(a) && !a.startsWith('--') && a.slice(1).split('=')[0].includes('q')));
}

function localPathViolation(cmd: string, verb: string, sub: string, rest: string[], spec: FlagSpec): string | null {
  const label = [cmd, verb, sub].filter(Boolean).join(' ');
  if (rest.includes('--')) {
    return `gh ${label}: the "--" separator passes raw flags to git/ssh and is not lent.`;
  }
  if (usesJq(rest) && rest.some(a => JQ_ENV_RE.test(a))) {
    return `gh ${label}: a --jq expression that reads the environment (env / $ENV) is not lent.`;
  }
  const pathValues = scanFlagValues(rest, spec.pathShort || '', new Set([...PATH_LONG_FLAGS, ...(spec.pathLong || [])]));
  if (pathValues.some(v => !isStdio(v))) return LOCAL_FILE_REASON(cmd, [verb, sub].filter(Boolean).join(' '));
  if (scanFlagValues(rest, '', PATH_ONLY_LONG_FLAGS).length) return LOCAL_FILE_REASON(cmd, [verb, sub].filter(Boolean).join(' '));
  const atValues = scanFlagValues(rest, spec.atFileShort || '', new Set(spec.atFileLong || []));
  for (const fv of atValues) {
    const eq = fv.indexOf('=');
    const v = eq === -1 ? fv : fv.slice(eq + 1);
    if (v.startsWith('@') && v !== '@-') return LOCAL_FILE_REASON(cmd, verb);
  }
  const pos = parseGhArgs(rest, spec).positionals;
  const key = `${cmd} ${verb}`;
  // Positional arguments that are local files.
  if (key === 'gist create' && pos.some(p => !isStdio(p))) return LOCAL_FILE_REASON(cmd, verb);
  if (key === 'gist edit' && pos.length > 1) return LOCAL_FILE_REASON(cmd, verb);
  if ((key === 'release create' || key === 'release upload') && pos.length > 1) return LOCAL_FILE_REASON(cmd, verb);
  if ((key === 'ssh-key add' || key === 'gpg-key add') && pos.some(p => !isStdio(p))) return LOCAL_FILE_REASON(cmd, verb);
  if (key === 'repo deploy-key' && sub === 'add' && pos.some(p => !isStdio(p))) return LOCAL_FILE_REASON(cmd, `${verb} add`);
  // Clone destinations may only be relative to the throwaway workspace.
  if ((key === 'repo clone' || key === 'gist clone') && pos.slice(1).some(escapesWorkspace)) {
    return `gh ${cmd} ${verb} may only write inside the Bridge's temporary GitHub workspace; absolute or parent paths are refused.`;
  }
  return null;
}

// `gh auth status` flags that cannot reveal the token.
function authStatusViolation(rest: string[]): string | null {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '-a' || a === '--active') continue;
    if (a === '-h' || a === '--hostname') {
      const host = rest[i + 1] || '';
      if (!/^[A-Za-z0-9][A-Za-z0-9.-]*(?::\d+)?$/.test(host)) return 'gh auth status: invalid --hostname value.';
      i++;
      continue;
    }
    if (/^--hostname=[A-Za-z0-9][A-Za-z0-9.-]*(?::\d+)?$/.test(a)) continue;
    return 'gh auth status is lent only as plain `auth status` (optionally --hostname/--active); ' +
      '--show-token / -t and other flags can print the access token and are never lent.';
  }
  return null;
}

// `gh config` keys that never hold a credential and never name a program.
const CONFIG_READ_KEYS = new Set([
  'git_protocol', 'prompt', 'prefer_editor_prompt', 'color_labels', 'accessible_colors',
  'accessible_prompter', 'spinner', 'telemetry',
]);
// Keys that are safe to SET: not editor/browser/pager (those name a program
// gh will later run on this device) and not credentials.
const CONFIG_SET_KEYS = new Set([
  'git_protocol', 'prompt', 'prefer_editor_prompt', 'color_labels', 'accessible_colors',
  'accessible_prompter', 'spinner',
]);

function configViolation(verb: string, rest: string[]): string | null {
  const parsed = parseGhArgs(rest, { valueShort: 'h', valueLong: ['host'] });
  const unknownFlag = parsed.flags.find(f => !(f.name === 'h' || f.name === 'host'));
  if (unknownFlag) return `gh config ${verb}: flag --${unknownFlag.name} is not lent.`;
  if (verb === 'list') return parsed.positionals.length ? 'gh config list takes no arguments.' : null;
  if (verb === 'get') {
    const k = (parsed.positionals[0] || '').toLowerCase();
    if (parsed.positionals.length !== 1 || !CONFIG_READ_KEYS.has(k)) {
      return `gh config get ${k || ''} is not lent: only non-secret settings (${[...CONFIG_READ_KEYS].join(', ')}) can be read; tokens are never lent.`;
    }
    return null;
  }
  if (verb === 'set') {
    const k = (parsed.positionals[0] || '').toLowerCase();
    if (!CONFIG_SET_KEYS.has(k)) {
      return `gh config set ${k || ''} is not lent: editor/browser/pager name a program gh would run on this device, and credentials are never lent.`;
    }
    return null;
  }
  return `gh config ${verb} is not lent.`;
}

// Subcommands that defeat the permission model itself — refused regardless
// of any scope. Token exfil + de-auth + identity swap + arbitrary code.
function hardBlock(cmd: string, verb: string, rest: string[]): string | null {
  if (cmd === 'auth') {
    if (verb === 'status') return authStatusViolation(rest);
    return 'gh auth ' + (verb || '') + ' is blocked: it can print/rotate/revoke the access token or swap the active identity. This is never lent.';
  }
  if (cmd === 'alias') {
    if (verb === 'list' && rest.length === 0) return null;
    return 'gh alias is blocked: aliases can embed shell commands (`!...`) and run arbitrary code.';
  }
  if (cmd === 'extension') {
    if (verb === 'list' && rest.length === 0) return null;
    return 'gh extension is blocked: installing/running an extension executes arbitrary third-party code.';
  }
  if (cmd === 'config') return configViolation(verb, rest);
  if (cmd === 'codespace' && ['cp', 'ssh', 'code', 'jupyter', 'ports'].includes(verb)) {
    return `gh codespace ${verb} is blocked: it copies local files, opens a shell or editor, or forwards ports on this device.`;
  }
  return null;
}

// `gh api` is `read` only when EVERY flag is on this allow-list.
const API_READ_BOOL = new Set(['paginate', 'include', 'i', 'silent', 'slurp']);
const API_READ_VALUE = new Set(['jq', 'q', 'template', 't', 'cache', 'hostname', 'preview', 'p']);
const API_READ_HEADERS = /^\s*(accept|x-github-api-version)\s*:/i;

function apiClassification(rest: string[]): GhClassification {
  const spec = flagSpecFor('api', '', '');
  const violation = localPathViolation('api', '', '', rest, spec);
  if (violation) return { decision: 'block', reason: violation };
  const parsed = parseGhArgs(rest, spec);
  if (parsed.flags.some(f => f.name === 'verbose')) {
    return { decision: 'block', reason: 'gh api --verbose prints the full HTTP request and is not lent.' };
  }
  const hosts: string[] = [];
  for (const f of parsed.flags) if (f.name === 'hostname' && f.value) hosts.push(f.value);
  for (const p of parsed.positionals) {
    const abs = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(p);
    if (!abs) continue;
    if (!/^https:/i.test(p)) return { decision: 'block', reason: 'gh api only reaches GitHub over https.' };
    hosts.push(abs[1].replace(/^[^@]*@/, '').replace(/:\d+$/, ''));
  }
  for (const h of hosts) {
    if (!GITHUB_HOST_RE.test(h)) {
      return { decision: 'block', reason: `gh api to host "${h}" is not lent: requests may only go to github.com or a *.ghe.com host.` };
    }
  }
  if (parsed.positionals.length > 1) return { decision: 'allow', scope: 'api_write' };
  for (const f of parsed.flags) {
    if (f.name === 'method' || (!f.long && f.name === 'X')) {
      if ((f.value || '').toUpperCase() !== 'GET') return { decision: 'allow', scope: 'api_write' };
      continue;
    }
    if (f.name === 'header' || (!f.long && f.name === 'H')) {
      if (!API_READ_HEADERS.test(f.value || '')) return { decision: 'allow', scope: 'api_write' };
      continue;
    }
    if (API_READ_BOOL.has(f.name) && f.value === undefined) continue;
    if (API_READ_VALUE.has(f.name) && f.value !== undefined) continue;
    // Fields, body input, unknown flags — anything not provably a GET.
    return { decision: 'allow', scope: 'api_write' };
  }
  return { decision: 'allow', scope: 'read' };
}

function isPlainWord(s: string | undefined): boolean {
  return !!s && /^[a-z][a-z0-9-]*$/.test(s);
}

const notLent = (what: string): GhClassification => ({
  decision: 'block',
  reason: `gh ${what} is not a recognized command in the lend allowlist — refused (default-deny).`,
});

export function classifyGhCommand(argv: string[]): GhClassification {
  const rawCmd = argv[0] || '';
  // Root-level meta flags.
  if (argv.length === 1 && (rawCmd === '--version' || rawCmd === '--help')) return { decision: 'allow', scope: 'read' };
  if (!isPlainWord(rawCmd)) return notLent(rawCmd);
  const cmd = CMD_ALIASES[rawCmd] || rawCmd;

  if (cmd === 'api') return apiClassification(argv.slice(1));

  if (GH_ROOT_READ.has(cmd)) {
    const violation = localPathViolation(cmd, '', '', argv.slice(1), flagSpecFor(cmd, '', ''));
    if (violation) return { decision: 'block', reason: violation };
    return { decision: 'allow', scope: 'read' };
  }

  const table = GH_VERBS[cmd];
  if (!table) return notLent(cmd);

  const rawVerb = argv[1];
  if (rawVerb === undefined || (argv.length === 2 && (rawVerb === '--help' || rawVerb === '-h'))) {
    // `gh pr` / `gh pr --help` only prints usage.
    return { decision: 'allow', scope: 'read' };
  }
  if (!isPlainWord(rawVerb)) {
    // Cobra accepts flags before the subcommand (`gh release -R o/r download`),
    // which would hide the real verb from a position-based rule.
    return { decision: 'block', reason: `gh ${cmd}: put the subcommand directly after "${cmd}" (flags after it); "${rawVerb}" was refused.` };
  }
  const verb = VERB_ALIASES[rawVerb] || rawVerb;
  let rest = argv.slice(2);

  let scope: GhScope | undefined;
  let sub = '';
  const subTable = cmd === 'repo' ? GH_REPO_SUBVERBS[verb] : undefined;
  if (subTable) {
    const rawSub = rest[0];
    if (rawSub === undefined) return { decision: 'allow', scope: 'read' };
    if (!isPlainWord(rawSub)) {
      return { decision: 'block', reason: `gh repo ${verb}: put the subcommand directly after "${verb}".` };
    }
    sub = VERB_ALIASES[rawSub] || rawSub;
    rest = rest.slice(1);
    scope = Object.prototype.hasOwnProperty.call(subTable, sub) ? subTable[sub] : undefined;
    if (!scope) return notLent(`repo ${verb} ${sub}`);
  } else {
    scope = Object.prototype.hasOwnProperty.call(table, verb) ? table[verb] : undefined;
    // hardBlock gives the specific reason for auth/alias/extension/config/codespace verbs.
    if (!scope) {
      const blocked = hardBlock(cmd, verb, rest);
      return blocked ? { decision: 'block', reason: blocked } : notLent(`${cmd} ${verb}`);
    }
  }

  const blocked = hardBlock(cmd, verb, rest);
  if (blocked) return { decision: 'block', reason: blocked };

  const violation = localPathViolation(cmd, verb, sub, rest, flagSpecFor(cmd, verb, sub));
  if (violation) return { decision: 'block', reason: violation };

  return { decision: 'allow', scope };
}

// ── Public handlers ─────────────────────────────────────────────

export interface GithubStatusResult {
  installed: boolean;
  version?: string | null;
  authenticated?: boolean;
  account?: string | null;     // active GitHub login, for the empir3 capability report
  accounts?: string[];         // all logged-in logins
}

export async function githubStatus(_params: Record<string, unknown> = {}): Promise<{ success: true; result: GithubStatusResult }> {
  const bin = findGhBinary();
  if (!bin) return { success: true, result: { installed: false, authenticated: false } };

  const ver = await spawnCapture(bin, ['--version'], STATUS_TIMEOUT_MS);
  const vMatch = /gh version (\S+)/i.exec(ver.stdout || '');

  // `gh auth status` exits 0 iff logged in. Parse the login(s); never surface
  // the token (gh self-masks it as gho_*** anyway, but we don't echo that
  // line regardless).
  const auth = await spawnCapture(bin, ['auth', 'status'], STATUS_TIMEOUT_MS);
  const authedText = `${auth.stdout}\n${auth.stderr}`;
  const accounts: string[] = [];
  const re = /Logged in to \S+ account (\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(authedText)) !== null) accounts.push(m[1]);
  // Active account: the login whose block carries "Active account: true".
  let active: string | null = accounts[0] || null;
  const activeBlock = /account (\S+)[^]*?Active account:\s*true/i.exec(authedText);
  if (activeBlock) active = activeBlock[1];

  return {
    success: true,
    result: {
      installed: true,
      version: vMatch?.[1] || null,
      authenticated: auth.exitCode === 0 && accounts.length > 0,
      account: active,
      accounts,
    },
  };
}

export interface GithubExecParams {
  args?: string[] | string;
  scopes?: Record<string, boolean>;
  /**
   * Accepted for wire compatibility and IGNORED: a remote caller must not
   * choose where on this device gh reads or writes. Every lent command runs
   * in a fresh, empty temp workspace (pass --repo owner/name instead).
   */
  cwd?: string;
}

/** Fresh, private (mkdtemp is 0700 on POSIX), empty working directory for one gh run. */
export function createGhWorkspace(): string {
  return mkdtempSync(join(tmpdir(), 'empir3-gh-'));
}

function removeGhWorkspace(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* best effort */ }
}

/**
 * Run a gh command on behalf of a remote/team agent, gated by the scope
 * matrix. The caller (server dispatch) MUST have already confirmed the
 * master `lendGitHubCli` opt-in; this function enforces the per-scope layer.
 */
export async function githubExec(params: GithubExecParams): Promise<any> {
  const bin = findGhBinary();
  if (!bin) return { success: false, error: 'gh (GitHub CLI) not installed', stage: 'not_installed' };

  const { argv, error } = toArgv(params?.args);
  if (!argv) return { success: false, error, stage: 'bad_args' };

  const scopes = normalizeGhScopes(params?.scopes);
  const klass = classifyGhCommand(argv);
  if (klass.decision === 'block') {
    return { success: false, error: klass.reason || 'gh command refused', stage: 'blocked', command: argv.join(' ') };
  }
  const scope = klass.scope as GhScope;
  if (!scopes[scope]) {
    return {
      success: false,
      stage: 'scope_disabled',
      scope,
      error: `gh ${argv[0]} maps to the "${scope}" scope, which is not enabled for this device. Turn it on in the bridge GitHub CLI settings.`,
      command: argv.join(' '),
    };
  }

  if (isWindowsShim(bin) && argv.some(a => CMD_SHIM_UNSAFE.test(a))) {
    return {
      success: false,
      stage: 'blocked',
      scope,
      error: 'gh is installed only as a .cmd/.bat shim on this device, which cmd.exe would re-parse; arguments containing " % ^ & | < > ! or line breaks are refused. Install the GitHub CLI (gh.exe) to lend such commands.',
      command: argv.join(' '),
    };
  }

  const workspace = createGhWorkspace();
  let r: SpawnResult;
  try {
    r = await spawnCapture(bin, argv, EXEC_TIMEOUT_MS, { cwd: workspace });
  } finally {
    removeGhWorkspace(workspace);
  }
  if (r.timedOut) {
    return { success: false, stage: 'timeout', scope, error: `gh timed out after ${r.elapsedMs}ms`, command: argv.join(' ') };
  }
  return {
    success: r.exitCode === 0,
    scope,
    command: argv.join(' '),
    exitCode: r.exitCode,
    stdout: clamp(r.stdout),
    stderr: clamp(r.stderr),
    durationMs: r.elapsedMs,
    ...(r.exitCode === 0 ? {} : { stage: 'cli_error', error: (r.stderr.trim() || r.stdout.trim() || `gh exited ${r.exitCode}`).slice(0, 2000) }),
  };
}

/** Lightweight presence/auth probe for the capability announcement + UI row. */
export async function probeGithubCli(deviceOptedIn: boolean, scopes: Record<GhScope, boolean>) {
  const status = await githubStatus();
  const r = status.result;
  return {
    available: !!r.installed,
    path: findGhBinary(),
    version: r.version || null,
    authenticated: !!r.authenticated,
    account: r.account || null,
    accounts: r.accounts || [],
    device_opted_in: deviceOptedIn,
    scopes,
  };
}
