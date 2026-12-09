// BatBadBut (CVE-2024-27980) guard for Windows CLI launches.
//
// Relay and prompt text used to reach `cmd.exe /d /s /c <npm shim> ...args`.
// Node quotes argv for the C runtime, which cmd.exe does not honour, so a `"`
// followed by `&` ran a command and `%VAR%` expanded the Bridge environment.
// These tests pin the structural fix: npm shims are unwrapped to node + entry
// (or their native binary) and only an unrecognised shim may use cmd.exe, with
// every cmd metacharacter refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import shimModule from '../src/windows-shim-spawn.ts';

const { resolveWindowsShimSpawn, parseCmdShim, assertCmdShimSafeArgs } = shimModule;

const INJECTIONS = ['a" & echo INJECTED & "', '%EMPIR3_BRIDGE_NONCE%', 'x&y', '^', '!PATH!', '<in', '>out', 'a|b', '(x)', 'line\nbreak'];

// Byte-for-byte copies of the launch lines npm and older npm write today.
const NPM_SHIM = (entry) => `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${entry}" %*\r\n`;
const NATIVE_SHIM = (exe) => `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\${exe}"   %*\r\n`;
const OLD_NPM_SHIM = (entry) => `@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\${entry}" %*\r\n) ELSE (\r\n  @SETLOCAL\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  "%~dp0\\${entry}" %*\r\n)\r\n`;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'empir3-shim-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (rel, text = '') => {
    const parts = rel.split('\\');
    const path = join(dir, ...parts);
    mkdirSync(join(dir, ...parts.slice(0, -1)), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  return { dir, file };
}

const opts = { platform: 'win32', findNode: () => null, nodeBin: 'BRIDGE-NODE', systemRoot: 'C:\\Windows' };

test('npm shim is unwrapped to node + entry with arguments byte-identical', t => {
  const f = fixture(t);
  const entry = f.file('node_modules\\@google\\gemini-cli\\bundle\\gemini.js', '');
  const shim = f.file('gemini.cmd', NPM_SHIM('node_modules\\@google\\gemini-cli\\bundle\\gemini.js'));
  const r = resolveWindowsShimSpawn(shim, ['-p', ...INJECTIONS], opts);
  assert.equal(r.via, 'node-entry');
  assert.equal(r.command, 'BRIDGE-NODE');
  assert.deepEqual(r.args, [entry, '-p', ...INJECTIONS]);
  assert.doesNotMatch(r.command, /cmd\.exe$/i);
});

test('npm shim prefers its own node.exe, then node on PATH, like the shim itself', t => {
  const f = fixture(t);
  f.file('node_modules\\@openai\\codex\\bin\\codex.js', '');
  const shim = f.file('codex.cmd', NPM_SHIM('node_modules\\@openai\\codex\\bin\\codex.js'));
  assert.equal(resolveWindowsShimSpawn(shim, [], { ...opts, findNode: () => 'C:\\nodejs\\node.exe' }).command, 'C:\\nodejs\\node.exe');
  const local = f.file('node.exe', '');
  assert.equal(resolveWindowsShimSpawn(shim, [], { ...opts, findNode: () => 'C:\\nodejs\\node.exe' }).command, local);
});

test('native-binary shim (claude.exe) runs the binary directly', t => {
  const f = fixture(t);
  const exe = f.file('node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe', '');
  const shim = f.file('claude.cmd', NATIVE_SHIM('node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'));
  const r = resolveWindowsShimSpawn(shim, ['--model', 'opus[1m]', ...INJECTIONS], opts);
  assert.equal(r.via, 'exe-target');
  assert.deepEqual([r.command, ...r.args], [exe, '--model', 'opus[1m]', ...INJECTIONS]);
});

test('older npm and pnpm shim layouts are recognised', t => {
  const f = fixture(t);
  const npmEntry = f.file('node_modules\\npm\\bin\\npm-cli.js', '');
  const old = f.file('npm.cmd', OLD_NPM_SHIM('node_modules\\npm\\bin\\npm-cli.js'));
  assert.deepEqual(resolveWindowsShimSpawn(old, ['x"&y'], opts).args, [npmEntry, 'x"&y']);
  const pnpmEntry = f.file('store\\pkg\\cli.js', '');
  const pnpm = f.file('bin\\tool.cmd', NPM_SHIM('..\\store\\pkg\\cli.js'));
  assert.deepEqual(resolveWindowsShimSpawn(pnpm, ['a'], opts).args, [pnpmEntry, 'a']);
});

test('a shim whose interpreter is not node is not unwrapped', t => {
  const f = fixture(t);
  f.file('node_modules\\tool\\cli.py', '');
  const text = NPM_SHIM('node_modules\\tool\\cli.py').replace('SET "_prog=node"', 'SET "_prog=python"');
  const shim = f.file('tool.cmd', text);
  assert.equal(parseCmdShim(text, shim), null);
  assert.equal(resolveWindowsShimSpawn(shim, ['safe'], opts).via, 'cmd-guarded');
});

test('an unrecognised shim prefers a sibling .exe', t => {
  const f = fixture(t);
  const shim = f.file('codex.cmd', '@echo off\r\n"%~dp0\\..\\app\\codex-launcher.exe" %*\r\n');
  const exe = f.file('codex.exe', '');
  const r = resolveWindowsShimSpawn(shim, ['-c', 'mcp_servers.x.url="http://127.0.0.1:1/mcp"'], opts);
  assert.equal(r.via, 'sibling-exe');
  assert.deepEqual([r.command, ...r.args], [exe, '-c', 'mcp_servers.x.url="http://127.0.0.1:1/mcp"']);
});

test('cmd fallback refuses metacharacters by name and never runs cmd from PATH', t => {
  const f = fixture(t);
  const shim = f.file('mystery.cmd', '@echo off\r\ncall "%~dp0\\something else.bat" %*\r\n');
  const ok = resolveWindowsShimSpawn(shim, ['--version', 'plain text'], opts);
  assert.equal(ok.via, 'cmd-guarded');
  assert.equal(ok.command, join('C:\\Windows', 'System32', 'cmd.exe'));
  assert.deepEqual(ok.args, ['/d', '/c', shim, '--version', 'plain text']);
  for (const bad of INJECTIONS) {
    assert.throws(() => resolveWindowsShimSpawn(shim, ['-p', bad], opts), /unsafe argument for mystery\.cmd/, JSON.stringify(bad));
  }
  assert.throws(() => assertCmdShimSafeArgs(['a" & calc']), /unsafe argument for Windows command shim: argument 1/);
  assert.doesNotThrow(() => assertCmdShimSafeArgs(['--model', 'claude-sonnet-4-5', 'C:/Users/x/AppData/Local/Temp/a.png']));
});

test('non-Windows platforms and real executables launch unchanged', () => {
  assert.deepEqual(resolveWindowsShimSpawn('/usr/bin/gemini', ['a"&b'], { platform: 'linux' }), { command: '/usr/bin/gemini', args: ['a"&b'], via: 'direct' });
  assert.deepEqual(resolveWindowsShimSpawn('C:\\x\\grok.exe', ['%PATH%'], { platform: 'win32' }), { command: 'C:\\x\\grok.exe', args: ['%PATH%'], via: 'direct' });
});

test('Windows CLI launches never route arguments through an unguarded cmd.exe', () => {
  const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const runner = readFileSync(new URL('../src/cli-runner.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const github = readFileSync(new URL('../src/handlers/github-cli.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // (execute:run's deliberate `cmd.exe /c <command>` shell is Execute-gated
  // shell access, not a CLI launch, and is not covered here.)
  assert.doesNotMatch(server, /'cmd\.exe', \['\/d', '\/s', '\/c'/);
  assert.doesNotMatch(server, /file: 'cmd\.exe', args: \['\/d'/);
  const spawnCli = server.match(/function spawnCli\([\s\S]*?\n}\r?\n/)?.[0] || '';
  const pty = server.match(/function buildPtySpawnShape\([\s\S]*?\n}\r?\n/)?.[0] || '';
  assert.match(spawnCli, /resolveWindowsShimSpawn\(cliPath, args\)/);
  assert.match(pty, /resolveWindowsShimSpawn\(normalizeCliShim\(command\), args\)/);
  for (const [name, text] of [['cli-runner.ts', runner], ['github-cli.ts', github]]) {
    assert.doesNotMatch(text, /spawn\('cmd\.exe'/, name);
    assert.match(text, /resolveWindowsShimSpawn\(/, name);
  }
  // The only other cmd.exe launch (app `start`) is guarded too.
  const launch = server.match(/async function launchAppCandidate[\s\S]*?\n}\r?\n/)?.[0] || '';
  assert.match(launch, /assertCmdShimSafeArgs\(\[candidate\.command, \.\.\.args\]/);
});

test('Windows: a fixture npm shim receives injection text literally and runs nothing else', { skip: process.platform !== 'win32' }, t => {
  const f = fixture(t);
  const marker = join(f.dir, 'pwned.txt');
  f.file('node_modules\\probe\\argv.js', 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  const shim = f.file('probe.cmd', NPM_SHIM('node_modules\\probe\\argv.js'));
  const args = [`x" & echo INJECTED > "${marker}" & "`, '%USERNAME%', 'a&b', '^&'];
  const r = resolveWindowsShimSpawn(shim, args, { findNode: () => process.execPath });
  assert.equal(r.via, 'node-entry');
  const out = spawnSync(r.command, r.args, { encoding: 'utf8', windowsHide: true, shell: false });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), args);
  assert.equal(existsSync(marker), false, 'no command ran');
});

test('Windows: installed npm CLIs on this machine resolve without cmd.exe', { skip: process.platform !== 'win32' }, t => {
  const npmDir = join(process.env.APPDATA || '', 'npm');
  const shims = ['claude', 'codex', 'gemini', 'higgsfield'].map(n => join(npmDir, `${n}.cmd`)).filter(existsSync);
  if (!shims.length) return t.skip('no npm-installed CLI shims on this machine');
  for (const shim of shims) {
    const r = resolveWindowsShimSpawn(shim, ['--version']);
    assert.notEqual(r.via, 'cmd-guarded', shim);
    assert.ok(existsSync(r.via === 'node-entry' ? r.args[0] : r.command), shim);
  }
});
