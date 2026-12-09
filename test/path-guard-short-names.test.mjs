// bridge-pairing-sync-1 / bridge-server-3-6 follow-up (2026-12-08 review).
// On Windows the JS fs.realpathSync keeps 8.3 short names, so
// <home>\EMPIR3~1\nonce or <home>\CLAUDE~1\projects\x.jsonl slipped past the
// component rules and the protected-directory comparison. canonicalReadablePath
// now also checks the long name from fs.realpathSync.native.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { canonicalReadablePath } = createRequire(import.meta.url)('../src/path-guard.js');

/** The 8.3 short name of `name` inside `parent`, or '' when the volume does
 *  not generate short names (8.3 creation can be turned off per volume). */
function shortNameOf(parent, name) {
  let listing = '';
  try { listing = execFileSync('cmd.exe', ['/d', '/c', 'dir', '/x', '/a', parent], { encoding: 'utf8' }); } catch { return ''; }
  for (const line of listing.split(/\r?\n/)) {
    if (!line.endsWith(` ${name}`)) continue;
    const before = line.slice(0, -name.length).trim().split(/\s+/);
    const candidate = before[before.length - 1] || '';
    return /~\d+/.test(candidate) ? candidate : '';
  }
  return '';
}

const onWindows = process.platform === 'win32';

test('a Bridge private-state file is refused under its 8.3 short name', { skip: !onWindows && 'Windows 8.3 names only' }, (t) => {
  const home = mkdtempSync(join(tmpdir(), 'empir3-short-'));
  try {
    const bridgeDir = join(home, '.empir3-bridge');
    mkdirSync(join(bridgeDir, 'cli-runs'), { recursive: true });
    writeFileSync(join(bridgeDir, 'nonce'), 'synthetic');
    writeFileSync(join(bridgeDir, 'cli-runs', 'run.json'), '{}');
    const claudeProjects = join(home, '.claude', 'projects');
    mkdirSync(claudeProjects, { recursive: true });
    writeFileSync(join(claudeProjects, 'session.jsonl'), '{}');
    const shortBridge = shortNameOf(home, '.empir3-bridge');
    const shortClaude = shortNameOf(home, '.claude');
    if (!shortBridge || !shortClaude) { t.skip('8.3 short names are disabled on this volume'); return; }
    for (const p of [
      join(home, shortBridge, 'nonce'),
      join(home, shortBridge, 'cli-runs', 'run.json'),
      join(home, shortClaude, 'projects', 'session.jsonl'),
    ]) {
      assert.equal(canonicalReadablePath(p).ok, false, p);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('protectedDirs and protectedPaths hold against an 8.3 alias', { skip: !onWindows && 'Windows 8.3 names only' }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'empir3-short-'));
  try {
    const privateDir = join(root, 'bridge private settings');
    mkdirSync(privateDir);
    writeFileSync(join(privateDir, 'index.txt'), 'synthetic');
    const shortDir = shortNameOf(root, 'bridge private settings');
    if (!shortDir) { t.skip('8.3 short names are disabled on this volume'); return; }
    const viaShort = join(root, shortDir, 'index.txt');
    assert.equal(canonicalReadablePath(viaShort, { protectedDirs: [privateDir] }).ok, false);
    assert.equal(canonicalReadablePath(viaShort, { protectedPaths: [join(privateDir, 'index.txt')] }).ok, false);
    // The protected location named by its short alias still covers the long name.
    assert.equal(canonicalReadablePath(join(privateDir, 'index.txt'), { protectedDirs: [join(root, shortDir)] }).ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an ordinary file reached by a short name stays readable and comes back under its long name', { skip: !onWindows && 'Windows 8.3 names only' }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'empir3-short-'));
  try {
    const project = join(root, 'my long project folder');
    mkdirSync(project);
    writeFileSync(join(project, 'notes.txt'), 'ordinary');
    const shortDir = shortNameOf(root, 'my long project folder');
    if (!shortDir) { t.skip('8.3 short names are disabled on this volume'); return; }
    const checked = canonicalReadablePath(join(root, shortDir, 'notes.txt'), { allowedRoots: [project] });
    assert.equal(checked.ok, true, checked.error);
    assert.match(checked.target, /my long project folder[\\/]notes\.txt$/);
    // And the long name is inside an allowed root given by its short name.
    assert.equal(canonicalReadablePath(join(project, 'notes.txt'), { allowedRoots: [join(root, shortDir)] }).ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
