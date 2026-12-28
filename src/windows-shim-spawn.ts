/**
 * Launch Windows `.cmd` / `.bat` CLI shims without letting cmd.exe re-parse
 * the arguments.
 *
 * Why this exists (BatBadBut, CVE-2024-27980): Node quotes each argv element
 * with the C-runtime rules (`"..."` with `\"` for an embedded quote). cmd.exe
 * does not honour backslash escapes, so an embedded `"` ends its quoted region
 * and any following `& | < > ^` runs as shell syntax; `%NAME%` is expanded even
 * inside quotes. Spawning `cmd.exe /d /s /c <shim> ...args` with relay or
 * prompt text in argv therefore ran arbitrary commands on the Bridge user's
 * machine and pasted the Bridge environment into prompts.
 *
 * The fix is structural: an npm cmd-shim is a two-line launcher for
 * `node <entry.js> %*` (or a native `<pkg>\bin\<cli>.exe %*`). We read the shim,
 * find that target, and spawn it directly, so every argument reaches the CLI
 * byte-for-byte and cmd.exe never sees it. A sibling `<name>.exe` is preferred
 * over a shim we cannot read. Only when neither works do we fall back to
 * cmd.exe, and then only for arguments containing no character cmd.exe would
 * interpret; anything else is refused with an error that names the cause.
 */
import { existsSync, readFileSync, statSync } from 'fs';
import { basename, dirname, join } from 'path';
import { resolveExecutableCandidates } from './executable-resolver.js';

/** Characters cmd.exe (or the shim's own `%*` re-parse) would interpret. */
export const CMD_SHIM_UNSAFE_CHARS = /["%!^&|<>()\r\n\0]/;

const SHIM_MAX_BYTES = 64 * 1024;

export interface WindowsShimSpawn {
  command: string;
  args: string[];
  /** Extra environment the launch needs (only ELECTRON_RUN_AS_NODE today). */
  env?: Record<string, string>;
  /** How the launch was resolved; useful in tests and diagnostics. */
  via: 'direct' | 'node-entry' | 'exe-target' | 'sibling-exe' | 'cmd-guarded';
}

export interface ResolveShimOptions {
  platform?: NodeJS.Platform;
  /** Node runtime used when the shim directory has no node.exe of its own. */
  nodeBin?: string;
  /** Override PATH lookup of `node.exe` (tests). Return null for "not found". */
  findNode?: () => string | null;
  /** Windows directory for the guarded cmd.exe fallback. */
  systemRoot?: string;
}

export interface ParsedCmdShim {
  kind: 'node' | 'exe';
  /** Absolute path of the JS entry (kind node) or native executable (kind exe). */
  target: string;
  /** Flags the shim passes to node before the entry (from the package shebang). */
  nodeArgs: string[];
}

/**
 * Refuse any argument cmd.exe would interpret. Used only on the cmd.exe
 * fallback path; callers turn the throw into their existing `stage:'spawn'`
 * error, so the refusal reaches the requester instead of running anything.
 */
export function assertCmdShimSafeArgs(args: readonly unknown[], label = 'Windows command shim'): void {
  args.forEach((arg, index) => {
    if (CMD_SHIM_UNSAFE_CHARS.test(String(arg ?? ''))) {
      throw new Error(`unsafe argument for ${label}: argument ${index + 1} contains a character cmd.exe would interpret ` +
        '(" % ! ^ & | < > ( ) or a line break). Send the text through stdin or a prompt file, or reinstall the CLI with npm.');
    }
  });
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

const SHIM_TARGET_LINE = /^(.*?)"(?:%~dp0|%dp0%)\\?([^"%]+)"\s+%\*\s*$/i;
const CMD_SHIM_PREAMBLE = /^\s*@?\s*endLocal\s*&\s*goto\s+#_undefined_#\s+2>NUL\s*\|\|\s*title\s+%COMSPEC%\s*&\s*/i;
const SAFE_NODE_FLAGS = /^[A-Za-z0-9_=.:+\- ]*$/;

/**
 * Parse an npm / pnpm / yarn cmd-shim. Returns null for anything we do not
 * recognise exactly; the caller then falls back to the guarded cmd.exe path.
 *
 * Recognised launch lines (the line that ends in `%*`):
 *   endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\pkg\cli.js" %*
 *   "%~dp0\node.exe"  "%~dp0\node_modules\pkg\cli.js" %*          (older npm)
 *   node  "%~dp0\node_modules\pkg\cli.js" %*                       (older npm)
 *   "%dp0%\node_modules\pkg\bin\cli.exe"   %*                      (native binary)
 */
export function parseCmdShim(text: string, shimPath: string): ParsedCmdShim | null {
  const shimDir = dirname(shimPath);
  const lines = String(text || '').split(/\r?\n/);
  const launch = lines.find(line => /%\*\s*$/.test(line));
  if (!launch) return null;
  const match = SHIM_TARGET_LINE.exec(launch.trim());
  if (!match) return null;
  // pnpm shims point at `%~dp0\..\<pkg>\bin.js`; join() normalises that, and
  // the target must be an existing file either way.
  const segments = match[2].split(/[\\/]+/).filter(Boolean);
  if (!segments.length) return null;
  const target = join(shimDir, ...segments);
  if (!isFile(target)) return null;

  const prefix = match[1].replace(CMD_SHIM_PREAMBLE, '').trim();
  if (!prefix) {
    // No interpreter: the shim runs a native executable directly.
    return /\.(exe|com)$/i.test(target) ? { kind: 'exe', target, nodeArgs: [] } : null;
  }

  let rest: string;
  const progToken = /^"%_prog%"\s*/i.exec(prefix);
  const localNodeToken = /^"(?:%~dp0|%dp0%)\\?node\.exe"\s*/i.exec(prefix);
  const bareNodeToken = /^node(?:\.exe)?(?:\s+|$)/i.exec(prefix);
  if (progToken) {
    // The modern shim picks `%dp0%\node.exe` if present, else `node` on PATH.
    // Anything else in _prog (python, sh, ...) is not ours to unwrap.
    const setsProg = [...String(text).matchAll(/SET\s+"_prog=([^"]*)"/gi)].map(m => m[1].toLowerCase());
    if (!setsProg.length || !setsProg.every(p => p === 'node' || /^%~?dp0%?\\?node\.exe$/.test(p))) return null;
    rest = prefix.slice(progToken[0].length);
  } else if (localNodeToken) {
    rest = prefix.slice(localNodeToken[0].length);
  } else if (bareNodeToken) {
    rest = prefix.slice(bareNodeToken[0].length);
  } else {
    return null;
  }
  rest = rest.trim();
  if (!SAFE_NODE_FLAGS.test(rest)) return null;
  const nodeArgs = rest ? rest.split(/\s+/) : [];
  return { kind: 'node', target, nodeArgs };
}

function defaultFindNode(): string | null {
  try {
    return resolveExecutableCandidates('node').find(p => /\.exe$/i.test(p)) || null;
  } catch {
    return null;
  }
}

/** Same rule as the shim itself: `<shim dir>\node.exe`, else `node` on PATH;
 *  the Bridge's own runtime only when neither exists. */
function pickNode(shimPath: string, opts: ResolveShimOptions): { node: string; env?: Record<string, string> } {
  const local = join(dirname(shimPath), 'node.exe');
  if (isFile(local)) return { node: local };
  const onPath = (opts.findNode ?? defaultFindNode)();
  if (onPath) return { node: onPath };
  const fallback = opts.nodeBin ?? process.execPath;
  // An Electron-hosted Bridge (desktop shell) runs as node only with this flag.
  const env = fallback === process.execPath && process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : undefined;
  return { node: fallback, ...(env ? { env } : {}) };
}

/**
 * Resolve how to launch `cliPath` with `args`. On anything but a Windows
 * `.cmd`/`.bat`, returns the command unchanged. For a shim: node + entry, the
 * shim's native target, a sibling `.exe`, or (last resort) cmd.exe with every
 * argument checked by assertCmdShimSafeArgs.
 */
export function resolveWindowsShimSpawn(cliPath: string, args: readonly string[], opts: ResolveShimOptions = {}): WindowsShimSpawn {
  const platform = opts.platform ?? process.platform;
  const argv = args.map(a => String(a));
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(cliPath)) {
    return { command: cliPath, args: argv, via: 'direct' };
  }

  let text = '';
  try {
    if (statSync(cliPath).size <= SHIM_MAX_BYTES) text = readFileSync(cliPath, 'utf8');
  } catch { /* unreadable: treated as unrecognised */ }
  const parsed = text ? parseCmdShim(text, cliPath) : null;
  if (parsed?.kind === 'exe') return { command: parsed.target, args: argv, via: 'exe-target' };
  if (parsed?.kind === 'node') {
    const { node, env } = pickNode(cliPath, opts);
    return { command: node, args: [...parsed.nodeArgs, parsed.target, ...argv], ...(env ? { env } : {}), via: 'node-entry' };
  }

  const sibling = join(dirname(cliPath), basename(cliPath).replace(/\.(cmd|bat)$/i, '.exe'));
  if (isFile(sibling)) return { command: sibling, args: argv, via: 'sibling-exe' };

  // Unrecognised shim: cmd.exe is the only way to run it. Refuse every
  // argument (and the path itself) that cmd.exe could interpret. No `/s`:
  // with only Node's balanced quotes left, cmd's default rule keeps a quoted
  // shim path that contains spaces intact, where `/s` would strip its quotes.
  assertCmdShimSafeArgs([cliPath, ...argv], `${basename(cliPath)} (unrecognised Windows command shim)`);
  const systemRoot = opts.systemRoot ?? process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
  return { command: join(systemRoot, 'System32', 'cmd.exe'), args: ['/d', '/c', cliPath, ...argv], via: 'cmd-guarded' };
}
