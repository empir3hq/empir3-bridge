/**
 * Cross-platform process helpers for the launcher.
 *
 * WHY THIS EXISTS: `launch.js` was Windows-only in ways that ranged from
 * harmless to fatal. The fatal one — `spawn('cmd', ['/c','start',...])` with no
 * `'error'` listener — raised an unhandled ENOENT on Linux and killed the
 * process, so the systemd unit installed by the VPS flow crash-looped behind a
 * passing `sleep 4; systemctl is-active` check. The Linux bridge has therefore
 * never actually run.
 *
 * DESIGN NOTE — no port→pid lookup on POSIX. We deliberately do NOT shell out
 * to `lsof`, `ss`, `netstat` or `pgrep`:
 *   - none of them are guaranteed on a minimal Debian/Alpine image, which is
 *     exactly the kind of box this targets, and a missing binary would fail
 *     silently into "no processes found";
 *   - scanning /proc lets us match OUR OWN command lines, so we can only ever
 *     reap a process we positively identified as ours — which was always the
 *     stated intent of the old `isRepoBridgeProcess` guard;
 *   - one readdirSync('/proc') beats spawning two processes per port.
 */

const { spawn, execSync, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const IS_WINDOWS = process.platform === 'win32';

/**
 * Read a process's full command line.
 * Linux exposes it at /proc/<pid>/cmdline as NUL-separated argv.
 * Returns '' when the pid is gone or unreadable — never throws.
 */
function readProcCmdline(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8');
    return raw.replace(/\0/g, ' ').trim();
  } catch {
    return '';
  }
}

/**
 * Snapshot of visible processes as [{ pid, cmd }].
 * linux  → scan /proc (pure fs, no subprocess)
 * darwin → ps
 * win32  → PowerShell CIM, falling back to wmic.
 *
 * The Windows CIM-first order is deliberate: `wmic` is deprecated and is being
 * removed from Windows 11, so the old wmic-only path is a latent breakage.
 */
function psSnapshot() {
  if (process.platform === 'linux') {
    const out = [];
    let entries = [];
    try { entries = fs.readdirSync('/proc'); } catch { return out; }
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const cmd = readProcCmdline(name);
      if (cmd) out.push({ pid: Number(name), cmd });
    }
    return out;
  }

  if (process.platform === 'darwin') {
    try {
      const raw = execSync('ps -A -o pid=,command=', { encoding: 'utf-8', maxBuffer: 8 * 1024 * 1024 });
      return raw.split('\n').map(line => {
        const m = line.trim().match(/^(\d+)\s+(.*)$/);
        return m ? { pid: Number(m[1]), cmd: m[2] } : null;
      }).filter(Boolean);
    } catch {
      return [];
    }
  }

  // Windows — CIM first, wmic as the legacy fallback.
  //
  // execFileSync, never execSync: the expression contains `|`, and the cmd.exe
  // layer execSync adds mangled it. Verified: that form silently failed and
  // psSnapshot returned ZERO processes, which would have made the launcher's
  // reap a no-op and let bridges stack on one port. Without a shell in between
  // it can be passed as plain text; an encoded command is what antivirus
  // products stop the Bridge for (IDP.HELU.PSE97).
  try {
    const expr = "Get-CimInstance Win32_Process | ForEach-Object { [string]$_.ProcessId + '|' + [string]$_.CommandLine }";
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', expr], {
      encoding: 'utf-8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const rows = raw.split('\n').map(line => {
      const i = line.indexOf('|');
      if (i < 0) return null;
      const pid = Number(line.slice(0, i).trim());
      const cmd = line.slice(i + 1).trim();
      return Number.isFinite(pid) && cmd ? { pid, cmd } : null;
    }).filter(Boolean);
    if (rows.length) return rows;
  } catch { /* fall through to wmic */ }

  try {
    const raw = execSync('wmic process get ProcessId,CommandLine /format:csv', {
      encoding: 'utf-8',
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return raw.split('\n').map(line => {
      const parts = line.split(',');
      if (parts.length < 3) return null;
      const pid = Number(parts[parts.length - 1].trim());
      const cmd = parts.slice(1, -1).join(',').trim();
      return Number.isFinite(pid) && cmd ? { pid, cmd } : null;
    }).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Read a process's environment (Linux only — /proc/<pid>/environ).
 * Returns {} when unavailable. This is how we tell a bridge running on OUR
 * ports from a parallel bridge on different ones: the ports are passed by env,
 * never on the command line.
 */
function readProcEnviron(pid) {
  if (process.platform !== 'linux') return {};
  try {
    const raw = fs.readFileSync(`/proc/${pid}/environ`, 'utf-8');
    const env = {};
    for (const pair of raw.split('\0')) {
      const i = pair.indexOf('=');
      if (i > 0) env[pair.slice(0, i)] = pair.slice(i + 1);
    }
    return env;
  } catch {
    return {};
  }
}

/**
 * Parse the PIDs listening on a requested set of TCP ports from Windows
 * `netstat -ano -p tcp` output.
 *
 * Keeping this parser pure makes the safety boundary directly testable. The
 * local address may be IPv4 (`127.0.0.1:3006`) or IPv6 (`[::]:3006`), so the
 * final colon-delimited component is the only port value we trust.
 */
function parseWindowsListeningPids(raw, ports) {
  const requested = new Set(
    [...(ports || [])]
      .map(port => String(port))
      .filter(port => /^\d+$/.test(port)),
  );
  const pids = new Set();
  if (requested.size === 0 || typeof raw !== 'string') return pids;

  for (const line of raw.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    // Proto  Local Address  Foreign Address  State  PID
    if (parts.length < 5 || !/^tcp$/i.test(parts[0]) || !/^listening$/i.test(parts[3])) continue;
    const portMatch = parts[1].match(/:(\d+)$/);
    if (!portMatch || !requested.has(portMatch[1])) continue;
    const pid = Number(parts[4]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return pids;
}

/**
 * Return the Windows PIDs proven to own one of the requested listening ports.
 * `null` means the lookup itself failed; callers must fail closed rather than
 * widen the reap to every Bridge-looking process on the machine.
 */
function windowsListeningPids(ports) {
  if (process.platform !== 'win32') return new Set();
  try {
    const raw = execSync('netstat -ano -p tcp', {
      encoding: 'utf-8',
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseWindowsListeningPids(raw, ports);
  } catch {
    return null;
  }
}

/**
 * Classify a command line against THIS bridge install.
 * Returns 'repo' | 'payload' | 'chrome' | null.
 *
 * Kept intentionally specific so an unrelated app that merely happens to hold
 * one of our ports is never touched.
 *
 * Chrome is matched ONLY by `--remote-debugging-port=<cdpPort>` — i.e. the
 * parent we launched. Matching on the profile path too would also sweep up
 * Chrome's renderer/gpu/utility children, which is pointless (killing the
 * parent takes them with it) and needlessly widens the blast radius.
 */
function classifyBridgeProcess(cmd, { root, cdpPort } = {}) {
  if (!cmd) return null;
  const norm = cmd.toLowerCase().replace(/\\/g, '/');

  if (cdpPort && norm.includes(`--remote-debugging-port=${cdpPort}`)) return 'chrome';

  // The installed payload daemon, wherever it was launched from.
  if (norm.includes('.empir3-bridge/payload') || norm.includes('.empir3-bridge/node/')) return 'payload';

  if (root) {
    const r = String(root).toLowerCase().replace(/\\/g, '/');
    const isOurs = norm.includes(r) && (
      norm.includes('src/bridge.ts') ||
      norm.includes('src/server.ts') ||
      norm.includes('src/launch.js') ||
      norm.includes('src/headless-entry.js')
    );
    if (isOurs) return 'repo';
  }
  return null;
}

/**
 * Bridge processes this launcher owns AND may reap.
 *
 * PORT SCOPING MATTERS: the header of launch.js documents running a second
 * bridge alongside the first on other ports (EMPIR3_PW_PORT=3106 …). A reap
 * that ignored ports would make `npm start` on the parallel bridge kill the
 * main one. The old netstat-based code was port-scoped by construction; this
 * keeps that property by reading each candidate's environment on Linux, where
 * the ports actually live, and by resolving the exact Windows listener PIDs.
 * Windows fails closed if its listener lookup is unavailable: an honest
 * EADDRINUSE is safer than killing the installed payload, MCP servers, or CLI
 * children merely because their command lines live under `.empir3-bridge`.
 */
function listOwnedProcesses({
  root,
  cdpPort,
  pwPort,
  bridgePort,
  platform = process.platform,
  processRows,
  environmentForPid,
  windowsPortOwners,
} = {}) {
  const self = process.pid;
  const out = [];
  const rows = processRows || psSnapshot();
  const requestedPorts = [pwPort, bridgePort].filter(Boolean);
  const provenWindowsOwners = platform === 'win32' && requestedPorts.length
    ? (windowsPortOwners === undefined ? windowsListeningPids(requestedPorts) : windowsPortOwners)
    : null;

  for (const { pid, cmd } of rows) {
    if (pid === self) continue;
    const kind = classifyBridgeProcess(cmd, { root, cdpPort });
    if (!kind) continue;

    // Chrome already carries our CDP port in its command line, so it is
    // port-scoped by construction.
    if (kind !== 'chrome' && (pwPort || bridgePort)) {
      const env = environmentForPid ? environmentForPid(pid) : readProcEnviron(pid);
      const theirPw = env.EMPIR3_PW_PORT || env.PW_PORT;
      const theirBridge = env.EMPIR3_BRIDGE_HTTP_PORT || env.EMPIR3_BRIDGE_PORT || env.BRIDGE_PORT;
      if (theirPw || theirBridge) {
        const sharesPort =
          (pwPort && String(theirPw) === String(pwPort)) ||
          (bridgePort && String(theirBridge) === String(bridgePort));
        if (!sharesPort) continue; // a parallel bridge on other ports — leave it
      } else if (platform === 'win32') {
        // Windows has no /proc environment. Require positive proof that this
        // exact PID owns one of this launcher's requested ports. A failed
        // lookup is represented by null and therefore matches nothing.
        if (!provenWindowsOwners || !provenWindowsOwners.has(pid)) continue;
      }
    }
    out.push({ pid, cmd, kind });
  }
  return out;
}

/** SIGTERM, wait, then SIGKILL. Windows uses taskkill. */
function reapProcesses(pids, { graceMs = 2000, log = () => {} } = {}) {
  const killed = [];
  const skipped = [];
  for (const pid of pids) {
    try {
      if (IS_WINDOWS) {
        execSync(`taskkill /PID ${pid} /F`, { stdio: 'ignore' });
      } else {
        process.kill(pid, 'SIGTERM');
      }
      killed.push(pid);
      log(`  Stopped bridge PID ${pid}`);
    } catch {
      skipped.push(pid);
    }
  }
  if (!IS_WINDOWS && killed.length) {
    const deadline = Date.now() + graceMs;
    // Busy-wait is fine here: this runs once at startup, for at most graceMs.
    while (Date.now() < deadline) {
      const alive = killed.filter(pid => {
        try { process.kill(pid, 0); return true; } catch { return false; }
      });
      if (alive.length === 0) break;
    }
    for (const pid of killed) {
      try { process.kill(pid, 0); process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
  return { killed, skipped };
}

/**
 * spawn() that ALWAYS attaches an 'error' listener.
 *
 * THIS IS THE P0 FIX. A ChildProcess is an EventEmitter: an 'error' event with
 * no listener is re-thrown as an uncaught exception. `spawn('cmd', ...)` on
 * Linux fails with ENOENT, and with no listener that killed the launcher — the
 * whole reason the Linux bridge never started.
 *
 * Returns the child, or null when the spawn could not even be attempted.
 */
function spawnDetached(file, args, opts = {}) {
  let child;
  try {
    child = spawn(file, args, opts);
  } catch (err) {
    console.error(`  ✗ could not spawn ${file}: ${err && err.message ? err.message : err}`);
    return null;
  }
  child.on('error', (err) => {
    console.error(`  ✗ ${file} failed to start: ${err && err.message ? err.message : err}`);
    process.exitCode = 1;
  });
  return child;
}

/**
 * Locate the tsx CLI without shelling through `npx`.
 * `npx tsx` costs a resolution round-trip and, on POSIX, needed a shell to be
 * found at all — which is what forced the `cmd /c` spawn shape in the first
 * place. Resolving the real entry lets us spawn node directly on every OS.
 */
function resolveTsx(root) {
  const candidates = [
    path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    path.join(root, 'node_modules', 'tsx', 'cli.mjs'),
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) return { file: process.execPath, args: [file] };
  }
  const bin = path.join(root, 'node_modules', '.bin', IS_WINDOWS ? 'tsx.cmd' : 'tsx');
  if (fs.existsSync(bin)) return { file: bin, args: [] };
  return null;
}

module.exports = {
  IS_WINDOWS,
  readProcCmdline,
  readProcEnviron,
  parseWindowsListeningPids,
  windowsListeningPids,
  psSnapshot,
  classifyBridgeProcess,
  listOwnedProcesses,
  reapProcesses,
  spawnDetached,
  resolveTsx,
};
