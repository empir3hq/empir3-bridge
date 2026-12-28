/**
 * Private Bridge state on POSIX (security audit 2026-12-08,
 * bridge-mcp-control-6 / bridge-cdp-8).
 *
 * Transcripts, chat logs, screenshots, recordings and cli_run prompts live
 * under ~/.empir3-bridge and the runtime data directory. They used to be
 * created with the default umask (0755 directories, 0644 files), so other
 * local accounts could read them on macOS and Linux.
 *
 * The choke point is the DIRECTORY: a 0700 parent blocks traversal, which
 * protects every child whatever its own mode. Files written through
 * writePrivate/appendPrivate are additionally created 0600.
 *
 * Deliberately NOT a process-wide umask: Chrome downloads, CLI agents writing
 * into the user's project folders and project file sync all inherit the
 * umask, and those files must keep the user's normal permissions.
 *
 * Every helper is best-effort and never throws: a failed chmod is logged and
 * startup continues, the same as repairSecureFileMode in server.ts. Windows
 * keeps its per-user profile ACLs and is left alone.
 *
 * Dependency-free CommonJS so headless-entry.js can require it before tsx is
 * registered (scripts/stage-bridge-runtime.cjs ships it next to that file).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const tightened = new Set();

function bridgeStateRoot() {
  return path.join(os.homedir(), '.empir3-bridge');
}

/** Create `dir` (recursively) and make sure it is 0700 on POSIX. Never throws. */
function ensurePrivateDir(dir) {
  if (!dir || typeof dir !== 'string') return false;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  } catch (e) {
    try { console.warn(`[Bridge] could not create private dir ${dir}: ${e && e.message ? e.message : e}`); } catch { /* ignore */ }
    return false;
  }
  if (process.platform === 'win32') return true;
  try {
    const mode = fs.statSync(dir).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      fs.chmodSync(dir, PRIVATE_DIR_MODE);
      if (!tightened.has(dir)) {
        tightened.add(dir);
        try { console.log(`[Bridge] tightened ${dir} to 700`); } catch { /* ignore */ }
      }
    }
    return true;
  } catch (e) {
    try { console.warn(`[Bridge] could not tighten ${dir}: ${e && e.message ? e.message : e}`); } catch { /* ignore */ }
    return false;
  }
}

/** writeFileSync that creates the file 0600 (existing files keep their mode). */
function writePrivate(file, data, encoding) {
  fs.writeFileSync(file, data, { encoding: encoding || (typeof data === 'string' ? 'utf-8' : undefined), mode: PRIVATE_FILE_MODE });
}

/** appendFileSync that creates the file 0600 (existing files keep their mode). */
function appendPrivate(file, data, encoding) {
  fs.appendFileSync(file, data, { encoding: encoding || (typeof data === 'string' ? 'utf-8' : undefined), mode: PRIVATE_FILE_MODE });
}

/** Best-effort chmod 0600 of a file another program (scrot, ffmpeg) created. Never throws. */
function makeFilePrivate(file) {
  if (process.platform === 'win32' || !file) return;
  try { fs.chmodSync(file, PRIVATE_FILE_MODE); } catch { /* best effort */ }
}

module.exports = {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  bridgeStateRoot,
  ensurePrivateDir,
  writePrivate,
  appendPrivate,
  makeFilePrivate,
};
