import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// ws < 8.23.0 is affected by GHSA-37g9-w4hg-h9qr (HIGH: memory exhaustion via
// unbounded automatic pong replies). The Bridge bundles ws into every runtime
// it ships (Windows payload, desktop and headless), so the locked version is
// what customers run.
function atLeast(version, floor) {
  const parse = (value) => String(value).split(/[.+-]/).slice(0, 3).map(Number);
  const [a, b] = [parse(version), parse(floor)];
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

test('shipped ws is past GHSA-37g9-w4hg-h9qr (>= 8.23.0)', () => {
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  const locked = lock.packages?.['node_modules/ws']?.version;
  assert.ok(locked, 'package-lock.json must pin node_modules/ws');
  assert.ok(atLeast(locked, '8.23.0'), `package-lock.json pins ws ${locked}`);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const range = String(pkg.dependencies?.ws || '');
  assert.match(range, /^\^?8\.(?:2[3-9]|[3-9]\d)\.\d+$/, `package.json ws range ${range} must not admit < 8.23.0`);
  for (const [path, entry] of Object.entries(lock.packages || {})) {
    if (!path.endsWith('node_modules/ws') || entry.dev) continue;
    if (String(entry.version).startsWith('8.')) assert.ok(atLeast(entry.version, '8.23.0'), `${path} pins ws ${entry.version}`);
  }
});
