'use strict';
/**
 * How the Bridge starts Windows PowerShell for its own fixed programs.
 *
 * Every program is a plain .ps1 file the owner of the PC, or their antivirus,
 * can open and read. The command line carries no encoded program, does not
 * bypass the execution policy and does not ask for a hidden window. Until
 * 0.4.18 it did all three, and Avast and AVG stopped the Bridge for it
 * (IDP.HELU.PSE90 on 2026-09-01, IDP.HELU.PSE97 on 2026-12-28).
 *
 * RemoteSigned lets Windows run a script written on this PC and still refuses
 * an unsigned one that came from the internet. A PC whose administrator has
 * turned script files off by policy cannot run a .ps1 at all; there, and only
 * there, the program goes on the command line as it always has.
 */
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');

const FILE_POLICY = ['-ExecutionPolicy', 'RemoteSigned'];
const STALE_TASK_MS = 60 * 60 * 1000;

let scriptDirectory = () => join(os.tmpdir(), 'empir3-bridge-scripts');
function setPowerShellScriptDirectory(resolve) { scriptDirectory = resolve; }

/** Does `reg query` output say an administrator turned script files off? */
function policyForbidsScripts(output) {
  const value = name => new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(\\S+)`, 'im').exec(output || '')?.[1];
  const enabled = value('EnableScripts');
  if (enabled !== undefined && Number(enabled) === 0) return true;
  return /^(AllSigned|Restricted)$/i.test(value('ExecutionPolicy') || '');
}

let scriptsForbidden = null;
function scriptFilesForbidden() {
  if (scriptsForbidden !== null) return scriptsForbidden;
  scriptsForbidden = false;
  // The machine's policy wins over the user's, so the first one that exists decides.
  for (const hive of ['HKLM', 'HKCU']) {
    try {
      const output = execFileSync('reg.exe', ['query', `${hive}\\SOFTWARE\\Policies\\Microsoft\\Windows\\PowerShell`],
        { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      if (!/^\s*(EnableScripts|ExecutionPolicy)\s/im.test(output)) continue;
      scriptsForbidden = policyForbidsScripts(output);
      break;
    } catch { /* no such key: no policy */ }
  }
  return scriptsForbidden;
}

/** PowerShell 5.1 reads a .ps1 without a byte-order mark as the local code page. */
const withBom = source => '\ufeff' + source;

/** Write a fixed program under its own name; rewrite only when it changed. */
function writeProgram(name, source) {
  const directory = scriptDirectory();
  const file = join(directory, `${name}.ps1`);
  const content = withBom(source);
  try { if (fs.readFileSync(file, 'utf8') === content) return file; } catch { /* first run */ }
  fs.mkdirSync(directory, { recursive: true });
  const temporary = join(directory, `${name}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(temporary, content, { mode: 0o600 });
  try { fs.renameSync(temporary, file); }
  catch {
    // Something has the old copy open for a moment (a scan, a second Bridge).
    try { fs.unlinkSync(temporary); } catch { /* best effort */ }
    fs.writeFileSync(file, content, { mode: 0o600 });
  }
  return file;
}

const encoded = source => ['-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')];

/** Arguments that run a long-lived fixed program, by its readable name. */
function programArgs(name, source, { flags = [], forbidden = scriptFilesForbidden() } = {}) {
  const base = ['-NoLogo', '-NoProfile', '-NonInteractive', ...flags];
  return forbidden ? [...base, ...encoded(source)] : [...base, ...FILE_POLICY, '-File', writeProgram(name, source)];
}

let sweptStaleTasks = false;
function sweepStaleTasks(directory) {
  if (sweptStaleTasks) return;
  sweptStaleTasks = true;
  try {
    for (const name of fs.readdirSync(directory)) {
      if (!/^task-[0-9a-f]{16}\.ps1$/.test(name)) continue;
      const file = join(directory, name);
      try { if (Date.now() - fs.statSync(file).mtimeMs > STALE_TASK_MS) fs.unlinkSync(file); } catch { /* in use */ }
    }
  } catch { /* nothing there yet */ }
}

/**
 * Arguments for a one-off program plus the cleanup to call when it has exited.
 * The file can hold what the program was asked to do, so it never outlives it;
 * one left by a crash is removed the next time the Bridge starts.
 */
function taskArgs(source, { forbidden = scriptFilesForbidden() } = {}) {
  const base = ['-NoProfile', '-NonInteractive'];
  if (forbidden) return { args: [...base, ...encoded(source)], done() {} };
  const directory = scriptDirectory();
  fs.mkdirSync(directory, { recursive: true });
  sweepStaleTasks(directory);
  const file = join(directory, `task-${randomBytes(8).toString('hex')}.ps1`);
  // -File reports success whatever the last statement did; the command form
  // reported failure, and callers rely on that.
  fs.writeFileSync(file, withBom(`${source}\nif (-not $?) { exit 1 }\n`), { mode: 0o600, flag: 'wx' });
  return {
    args: [...base, ...FILE_POLICY, '-File', file],
    done() { try { fs.unlinkSync(file); } catch { /* swept later */ } },
  };
}

module.exports = { setPowerShellScriptDirectory, programArgs, taskArgs, policyForbidsScripts, scriptFilesForbidden };
