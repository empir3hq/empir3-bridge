// Security audit 2026-12-08 — bridge-mcp-control-6 / bridge-cdp-8.
// Bridge transcripts, chat logs, screenshots and recordings were written with
// the default umask (0755 dirs / 0644 files), readable by other local users.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { ensurePrivateDir, appendPrivate, writePrivate, makeFilePrivate, bridgeStateRoot } = require('../src/private-state.js');

const posixOnly = { skip: process.platform === 'win32' && 'POSIX modes only' };
const mode = (p) => statSync(p).mode & 0o777;

function withUmask(fn) {
  const old = process.umask(0o022);
  const dir = mkdtempSync(join(tmpdir(), 'empir3-private-'));
  try { return fn(dir); } finally {
    process.umask(old);
    rmSync(dir, { recursive: true, force: true });
  }
}

test('ensurePrivateDir creates a fresh state dir at 0700', posixOnly, () => withUmask((root) => {
  const dir = join(root, '.empir3-bridge', 'conversations');
  assert.equal(ensurePrivateDir(dir), true);
  assert.equal(mode(dir), 0o700, `${dir} must be 0700`);
}));

test('ensurePrivateDir tightens an existing 0755 Bridge state dir to 0700', posixOnly, () => withUmask((root) => {
  const dir = join(root, '.empir3-bridge');
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o755);
  assert.equal(mode(dir), 0o755, 'precondition: 0755');
  ensurePrivateDir(dir);
  assert.equal(mode(dir), 0o700, `${dir} must be tightened to 0700`);
}));

test('appendPrivate creates transcript files at 0600', posixOnly, () => withUmask((root) => {
  const file = join(root, 'chat.jsonl');
  appendPrivate(file, '{"a":1}\n');
  appendPrivate(file, '{"a":2}\n');
  assert.equal(mode(file), 0o600, `${file} must be 0600`);
  const recording = join(root, 'rec.json');
  writePrivate(recording, '{}');
  assert.equal(mode(recording), 0o600, `${recording} must be 0600`);
  const shot = join(root, 'shot.png');
  writeFileSync(shot, 'x', { mode: 0o644 });
  makeFilePrivate(shot);
  assert.equal(mode(shot), 0o600, `${shot} (written by another program) must be 0600`);
}));

test('ensurePrivateDir is idempotent', posixOnly, () => withUmask((root) => {
  const dir = join(root, 'state');
  ensurePrivateDir(dir);
  ensurePrivateDir(dir);
  assert.equal(mode(dir), 0o700);
}));

test('ensurePrivateDir never throws', () => {
  const root = mkdtempSync(join(tmpdir(), 'empir3-private-'));
  try {
    const file = join(root, 'a-file');
    writeFileSync(file, 'x');
    // A path under a regular file cannot be created; the helper reports false.
    assert.doesNotThrow(() => ensurePrivateDir(join(file, 'child')));
    assert.equal(ensurePrivateDir(join(file, 'child')), false);
    assert.equal(ensurePrivateDir(''), false);
    assert.equal(ensurePrivateDir(undefined), false);
    assert.equal(ensurePrivateDir(join(root, 'ok')), true);
    assert.ok(existsSync(join(root, 'ok')));
    assert.match(bridgeStateRoot(), /\.empir3-bridge$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
