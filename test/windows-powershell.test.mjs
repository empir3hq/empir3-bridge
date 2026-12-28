import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import launcher from '../src/windows-powershell.js';
import workerModule from '../src/windows-control-worker.js';
import awakeModule from '../src/windows-desktop-awake.js';

const { programArgs, taskArgs, policyForbidsScripts, setPowerShellScriptDirectory } = launcher;
const windows = process.platform === 'win32';
const directory = mkdtempSync(join(tmpdir(), 'empir3-powershell-'));
setPowerShellScriptDirectory(() => directory);
test.after(() => rmSync(directory, { recursive: true, force: true }));
const run = args => spawnSync('powershell.exe', args, { encoding: 'utf8', windowsHide: true, timeout: 30_000 });

// What Avast and AVG stopped the Bridge for (IDP.HELU.PSE90 / PSE97).
const flagged = args => args.filter(a => /^-e(nc|ncodedcommand)?$/i.test(a) || /^bypass$/i.test(a) || /^hidden$/i.test(a));

test('a fixed program is a readable file, named for what it does', () => {
  const args = programArgs('control-worker', 'Write-Output "café ✓"', { flags: ['-Mta'], forbidden: false });
  assert.deepEqual(flagged(args), []);
  const file = args[args.indexOf('-File') + 1];
  assert.equal(file, join(directory, 'control-worker.ps1'));
  assert.equal(readFileSync(file, 'utf8'), '\ufeffWrite-Output "café ✓"');
  assert.ok(args.includes('-Mta'));
});

test('an unchanged program is not rewritten, a changed one is', () => {
  programArgs('stable', 'one', { forbidden: false });
  const file = join(directory, 'stable.ps1');
  const old = new Date(Date.now() - 60_000);
  utimesSync(file, old, old);
  const before = statSync(file).mtimeMs;
  programArgs('stable', 'one', { forbidden: false });
  assert.equal(statSync(file).mtimeMs, before);
  programArgs('stable', 'two', { forbidden: false });
  assert.equal(readFileSync(file, 'utf8'), '\ufefftwo');
  assert.deepEqual(readdirSync(directory).filter(n => n.endsWith('.tmp')), []);
});

test('a one-off program is removed when it is done, and a crashed one at the next start', () => {
  const stale = join(directory, 'task-0123456789abcdef.ps1');
  writeFileSync(stale, 'left behind');
  const old = new Date(Date.now() - 2 * 60 * 60_000);
  utimesSync(stale, old, old);
  const task = taskArgs('Write-Output 1', { forbidden: false });
  assert.deepEqual(flagged(task.args), []);
  assert.equal(existsSync(stale), false);
  const file = task.args.at(-1);
  assert.equal(existsSync(file), true);
  task.done();
  assert.equal(existsSync(file), false);
});

test('exit codes match what callers were written against', { skip: !windows }, () => {
  for (const [source, code] of [
    ['Write-Output ok', 0], ["throw 'no'", 1], ["Write-Error 'soft'", 1], ['exit 7', 7], ['cmd /c exit 3', 1],
    ["& {\n  Get-Item 'C:\\no\\such\\file' -ErrorAction SilentlyContinue\n}", 0],
  ]) {
    const task = taskArgs(source, { forbidden: false });
    const old = run(['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')]);
    const now = run(task.args);
    task.done();
    assert.equal(old.status, code, `old form: ${source}`);
    assert.equal(now.status, code, `file form: ${source}: ${now.stderr}`);
  }
});

test('an administrator policy that forbids script files is recognised, and nothing else is', () => {
  const key = 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Microsoft\\Windows\\PowerShell\r\n';
  assert.equal(policyForbidsScripts(`${key}    EnableScripts    REG_DWORD    0x0\r\n`), true);
  assert.equal(policyForbidsScripts(`${key}    EnableScripts    REG_DWORD    0x1\r\n    ExecutionPolicy    REG_SZ    AllSigned\r\n`), true);
  assert.equal(policyForbidsScripts(`${key}    EnableScripts    REG_DWORD    0x1\r\n    ExecutionPolicy    REG_SZ    RemoteSigned\r\n`), false);
  assert.equal(policyForbidsScripts(key), false);
  assert.equal(policyForbidsScripts(''), false);
});

test('where policy forbids script files the program still runs, still without a bypass', { skip: !windows }, () => {
  const args = programArgs('blocked', "Write-Output 'still works'", { forbidden: true });
  assert.equal(args.includes('-File'), false);
  assert.equal(args.some(a => /bypass/i.test(a)), false);
  assert.equal(run(args).stdout.trim(), 'still works');
});

test('the real control worker and keep-awake helper start clean and work', { skip: !windows }, async () => {
  const seen = [];
  const { spawn } = await import('node:child_process');
  const spawnProcess = (exe, args, options) => { seen.push(args); return spawn(exe, args, options); };
  const worker = workerModule.createWindowsControlWorker({ spawnProcess });
  try { assert.deepEqual(await worker.run('@{text="café ✓"} | ConvertTo-Json -Compress', 20_000), { text: 'café ✓' }); }
  finally { worker.stop(); }
  const awake = awakeModule.createWindowsDesktopAwakeController({
    platform: 'win32', spawnProcess: (exe, args) => { seen.push(args); return { once() {}, unref() {}, kill() {} }; },
  });
  assert.equal(awake.startLease(), true);
  awake.release?.();
  assert.equal(seen.length, 2);
  for (const args of seen) assert.deepEqual(flagged(args), []);
});

test('no Bridge source starts PowerShell encoded, bypassed or hidden', () => {
  const root = new URL('../', import.meta.url);
  const sources = readdirSync(new URL('src/', root)).filter(n => /\.(js|ts)$/.test(n)).map(n => `src/${n}`).concat('tray/tray.py');
  for (const name of sources) {
    const text = readFileSync(new URL(name, root), 'utf8').replace(/^\s*(\/\/|\*|#).*$/gm, '');
    assert.doesNotMatch(text, /['"]-ExecutionPolicy['"],\s*['"]Bypass['"]/, name);
    assert.doesNotMatch(text, /['"]-WindowStyle['"],\s*['"]Hidden['"]/, name);
    if (name !== 'src/windows-powershell.js') assert.doesNotMatch(text, /-EncodedCommand/, name);
  }
});
