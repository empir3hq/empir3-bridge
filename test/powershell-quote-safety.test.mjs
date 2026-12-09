// PowerShell treats U+2018, U+2019, U+201A and U+201B as single quotes, so a
// literal built by doubling only the ASCII apostrophe could be closed by
// caller text (`x’; Start-Process calc; ’`). Read-level screenshot markers,
// Write-level toasts and app names all reached such literals.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const parsed = ts.createSourceFile('server.ts', server, ts.ScriptTarget.Latest, true);
const statement = name => {
  const node = parsed.statements.find(n => ts.isFunctionDeclaration(n) ? n.name?.text === name
    : ts.isVariableStatement(n) && n.declarationList.declarations.some(d => d.name.getText(parsed) === name));
  assert.ok(node, `missing ${name}`);
  return node.getText(parsed);
};
function load(names, bindings = {}) {
  const code = ts.transpileModule(names.map(statement).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = vm.createContext({ ...bindings });
  vm.runInContext(code.replace(/^const /gm, 'var '), context);
  return context;
}

const QUOTES = ["'", '\u2018', '\u2019', '\u201A', '\u201B'];
const { psString } = load(['psString']);

/** Minimal PowerShell single-quoted-literal reader: any of the five quote
 *  characters opens/closes; two in a row are one literal quote. Returns the
 *  decoded value and whatever follows the literal. */
function readSingleQuoted(text) {
  assert.ok(QUOTES.includes(text[0]), 'starts with a quote');
  let value = '';
  for (let i = 1; i < text.length; i++) {
    if (QUOTES.includes(text[i])) {
      if (QUOTES.includes(text[i + 1])) { value += text[i]; i++; continue; }
      return { value, rest: text.slice(i + 1) };
    }
    value += text[i];
  }
  return { value, rest: null };
}

test('psString escapes every PowerShell single-quote character', () => {
  for (const q of QUOTES) assert.equal(psString(`a${q}b`), `'a${q}${q}b'`, `U+${q.charCodeAt(0).toString(16)}`);
  for (const sample of ['x\u2019; Start-Process calc; \u2019', "a\u2019;b\u2018c'd", 'Here\u2019s your report', 'O\u2019Brien', '\u201A\u201B', '', 'plain']) {
    const { value, rest } = readSingleQuoted(psString(sample));
    assert.equal(rest, '', `one literal for ${JSON.stringify(sample)}`);
    assert.equal(value, sample);
  }
  assert.equal(psString(42), "'42'");
  assert.equal(psString(undefined), "''");
  assert.equal(psString('a\0b'), "'ab'");
});

test('no ASCII-only single-quote escaping remains in Bridge source', () => {
  const offenders = [];
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { walk(path); continue; }
      if (!/\.(ts|js|mjs|cjs)$/.test(name)) continue;
      if (/replace\(\/'\/g, "''"\)/.test(readFileSync(path, 'utf8').replace(/\r\n/g, '\n'))) offenders.push(path);
    }
  };
  walk(fileURLToPath(new URL('../src', import.meta.url)));
  assert.deepEqual(offenders, []);
  assert.match(statement('psString'), /\\u2018\\u2019\\u201A\\u201B/);
});

test('CLI update preflight and certify script double every quote variant', () => {
  const { windowsHolderProbeScript } = require('../src/cli-update-preflight.js');
  const script = windowsHolderProbeScript('C:\\Users\\O\u2019Brien\\x\u2019; calc; \u2019');
  const literal = script.split('\n')[0].slice('$root = '.length);
  const { value, rest } = readSingleQuoted(literal);
  assert.equal(rest, '');
  assert.equal(value, 'C:\\Users\\O\u2019Brien\\x\u2019; calc; \u2019');
  const certify = readFileSync(new URL('../scripts/certify-bridge.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(certify, /function psQuote\(value\) \{[\s\S]*?\\u2018\\u2019\\u201A\\u201B/);
});

test('screenshot overlay values are reduced to drawable shapes', () => {
  const ctx = load(['DRAW_COLOR', 'safeDrawColor', 'safeDrawLabel', 'clampInt', 'normalizeMarkers', 'normalizeGrid', 'DESKTOP_MONITOR_ID', 'assertDesktopMonitorId']);
  const [m] = ctx.normalizeMarkers({ x: 1, y: 2, color: 'red\u2019;calc;\u2019', label: 'a\r\nb', size: 'big' });
  assert.equal(m.color, '#FF7A33');
  assert.equal(m.label, 'a  b');
  assert.equal(m.size, 28);
  assert.equal(ctx.normalizeMarkers({ x: 1, y: 2, color: '#64DC8C', label: '' })[0].color, '#64DC8C');
  assert.equal(ctx.normalizeMarkers({ x: 1, y: 2, label: '' })[0].label, '');
  assert.equal(ctx.normalizeMarkers({ x: 1, y: 2, color: 'red' })[0].color, 'red');
  const grid = ctx.normalizeGrid({ color: "#fff'; calc", labelEvery: 'x', step: 'y' });
  assert.equal(grid.color, '#7AC8FF');
  assert.equal(grid.labelEvery, 2);
  assert.equal(grid.step, 50);
  for (const ok of ['all', 'primary', 'DISPLAY1', 'display12', '\\\\.\\DISPLAY2', '1']) assert.equal(ctx.assertDesktopMonitorId(ok, 't'), ok);
  for (const bad of ['x\u2019;calc;\u2019', "all'", 'DISPLAY1; calc', '', '\\\\server\\share']) {
    assert.throws(() => ctx.assertDesktopMonitorId(bad, 'desktop_screenshot'), /desktop_screenshot: unknown monitor/, JSON.stringify(bad));
  }
  const shot = statement('takeDesktopScreenshot');
  assert.match(shot, /\$wanted = \$\{psString\(wantedMonitor\)\}/);
  assert.match(shot, /safeDrawColor\(b\?\.color, '#FFCC33'\)/);
});

test('desktop_drag keeps monitor, space and button to their known values', async () => {
  const scripts = [];
  const ctx = load(['psString', 'DESKTOP_MONITOR_ID', 'assertDesktopMonitorId', 'desktopDrag'], {
    resolveSpaceXY: (x, y) => ({ x, y }), beginDesktopInputFeedback() {}, desktopPreamble: () => '', NATIVE_INPUT_PS: '',
    runDesktopPowerShellJson: async script => { scripts.push(script); return { ok: true }; },
  });
  const base = { x: 1, y: 2, toX: 3, toY: 4 };
  await assert.rejects(ctx.desktopDrag({ ...base, button: "left\u2019; calc; \u2019" }), /button must be left, right or middle/);
  await assert.rejects(ctx.desktopDrag({ ...base, space: 'x\u2019;y' }), /space must be desktop, monitor or focus/);
  await assert.rejects(ctx.desktopDrag({ ...base, monitor: 'x\u2019;y' }), /unknown monitor/);
  assert.equal(scripts.length, 0);
  await ctx.desktopDrag({ ...base, monitor: 'DISPLAY2', button: 'Right' });
  assert.match(scripts[0], /\$monitor = 'DISPLAY2'\r?\n\$space = 'monitor'\r?\n\$button = 'right'/);
});

test('app names reach PowerShell only as plain process names', async () => {
  const scripts = [];
  const ctx = load(['psString', 'findProcessesByName'], { runPowerShellJson: async script => { scripts.push(script); return []; } });
  for (const bad of ['a\u2019; calc; \u2019', '*', 'x$y', 'a`b', 'c:\\x', 'a"b', 'x\ny']) {
    assert.deepEqual({ ...(await ctx.findProcessesByName(bad)) }, { success: false, error: 'Invalid app name' }, JSON.stringify(bad));
  }
  assert.equal(scripts.length, 0);
  for (const ok of ['notepad++', 'Code - Insiders', 'msedge.exe', 'O\u2019Brien Tool']) assert.equal((await ctx.findProcessesByName(ok)).success, true, ok);
});

test('toast text is passed as data on stdin, never as script source, and needs local Write', async () => {
  const calls = [];
  let allowWrite = true;
  const ctx = load(['handleNotifyCommand'], {
    hasBridgePermission: p => p === 'write' ? allowWrite : true,
    permissionDenied: p => ({ success: false, error: `Permission denied: ${p}` }),
    runPowerShellText: async (script, timeout, input) => { calls.push({ script, input }); return { success: true, stdout: '', stderr: '' }; },
  });
  const title = 'Hi\u2019; Start-Process calc; \u2019';
  const message = "Here's caf\u00e9 \u2018quoted\u2019 \ud83d\ude00";
  assert.deepEqual({ ...(await ctx.handleNotifyCommand('show', { title, message })) }, { success: true });
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].script, /calc|caf/);
  assert.match(calls[0].script, /\[Console\]::In\.ReadToEnd\(\) \| ConvertFrom-Json/);
  assert.match(calls[0].input, /^[\x20-\x7e]*$/, 'stdin is plain ASCII JSON');
  assert.deepEqual(JSON.parse(calls[0].input), { title, message });
  allowWrite = false;
  assert.equal((await ctx.handleNotifyCommand('show', { message: 'x' })).success, false);
  assert.equal(calls.length, 1);
});

test('Windows: PowerShell parses each psString output as exactly one literal', { skip: process.platform !== 'win32' }, () => {
  const samples = ['a\u2019; Get-Date #', 'Here\u2019s your report', 'x\u2018y\u201Az\u201B', "it's", 'O\u2019Brien'];
  const parser = `$ErrorActionPreference='Stop'
$out = foreach ($b64 in ($env:E3_SAMPLES -split ',')) {
  $src = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
  $tokens = $null; $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$tokens, [ref]$errors)
  $expr = $ast.EndBlock.Statements[0].PipelineElements[0].Expression
  [pscustomobject]@{ errors = $errors.Count; statements = $ast.EndBlock.Statements.Count; kind = $expr.GetType().Name; value = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$expr.Value)) }
}
@($out) | ConvertTo-Json -Compress`;
  const encoded = Buffer.from(parser, 'utf16le').toString('base64');
  const env = { ...process.env, E3_SAMPLES: samples.map(s => Buffer.from(psString(s), 'utf8').toString('base64')).join(',') };
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  const rows = JSON.parse(r.stdout.trim());
  rows.forEach((row, i) => {
    assert.equal(row.errors, 0, samples[i]);
    assert.equal(row.statements, 1, samples[i]);
    assert.equal(row.kind, 'StringConstantExpressionAst', samples[i]);
    assert.equal(Buffer.from(row.value, 'base64').toString('utf8'), samples[i]);
  });
});
