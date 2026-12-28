import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const require = createRequire(import.meta.url);
const script = readFileSync(new URL('../scripts/self-update.sh', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const verifierPath = fileURLToPath(new URL('../scripts/verify-release-manifest.cjs', import.meta.url));
const { authorizedVersion, highestAuthorizedVersion } = require('../scripts/verify-release-manifest.cjs');
const { signManifest } = require('../build/manifest-canonical.js');

test('self-update never falls back to an unpinned npm install', () => {
  assert.doesNotMatch(script, /\|\|\s*npm install/);
  assert.doesNotMatch(script, /\bnpm install\b/);
});

test('self-update installs dependencies without lifecycle scripts', () => {
  assert.match(script, /^DEPS_INSTALL="npm ci --ignore-scripts >\/dev\/null 2>&1 && npm rebuild node-pty esbuild >\/dev\/null 2>&1"$/m);
  // Every dependency install (update and both rollbacks) goes through it.
  const installs = script.match(/npm_o "[^"\n]*"/g) || [];
  assert.equal(installs.length, 3);
  for (const call of installs) assert.equal(call, 'npm_o "$DEPS_INSTALL"');
});

test('self-update checks the tag against the signed manifest before checkout', () => {
  const verify = script.indexOf('node_o scripts/verify-release-manifest.cjs --key "$PINNED_KEY"');
  const fetch = script.indexOf('git_o fetch --depth 1 origin "refs/tags/$latest:refs/tags/$latest"');
  const checkout = script.indexOf('git_o checkout -f "$latest"');
  assert.ok(verify > 0, 'signed manifest verification is present');
  assert.ok(fetch > verify && checkout > verify, 'verification precedes fetch and checkout of the tag');
  // The target is derived from the signed version, never from the highest origin tag.
  assert.match(script, /^ {2}local latest="v\$authorized"$/m);
  assert.doesNotMatch(script, /latest="\$\(git_o ls-remote/);
  assert.match(script, /release tag not authorized by the signed manifest/);
  // A failed verification is a quiet no-op, never an update.
  assert.match(script, /if ! authorized="\$\(node_o scripts\/verify-release-manifest\.cjs --key "\$PINNED_KEY"\)"; then\n\s+log "release tag not authorized by the signed manifest[^\n]*exit 0/);
});

test('self-update pins the release key outside the tree it updates', () => {
  assert.match(script, /^PINNED_KEY="\$TRUST_DIR\/update-public-key\.json"$/m);
  assert.match(script, /^TRUST_DIR=\/etc\/empir3-bridge$/m);
  assert.match(script, /install -m 0644 -o root -g root "\$pub" "\$PINNED_KEY"/);
  assert.doesNotMatch(script, /--key "\$DIR/);
});

function signedManifest(fields, privateKey) {
  const manifest = { ...fields };
  manifest.manifestSignature = signManifest(manifest, privateKey);
  return Buffer.from(JSON.stringify(manifest));
}

const keys = generateKeyPairSync('ed25519');
const publicKeyHex = keys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
const other = generateKeyPairSync('ed25519');
const legacy = { version: '0.4.13', payloadUrl: 'https://x/p', signatureUrl: 'https://x/s', sha256: 'a'.repeat(64), schemaVersion: '2', publishedAt: '2026-11-09T00:00:00.000Z' };
const live3 = { ...legacy, version: '0.4.14', schemaVersion: '3', releaseChannel: 'production', rolloutState: 'live', rolloutPercent: '100' };

test('signed manifest verifier authorizes only fully-live production releases', () => {
  assert.equal(authorizedVersion(legacy), '0.4.13');
  assert.equal(authorizedVersion(live3), '0.4.14');
  assert.equal(authorizedVersion({ ...live3, rolloutState: 'hold' }), null);
  assert.equal(authorizedVersion({ ...live3, rolloutState: 'staged', rolloutPercent: '25' }), null);
  assert.equal(authorizedVersion({ ...live3, rolloutState: 'rollback' }), null);
  assert.equal(authorizedVersion({ ...live3, releaseChannel: 'test' }), null);
  assert.equal(authorizedVersion({ ...live3, version: '0.4.14-rc1' }), null);
  const best = highestAuthorizedVersion([
    signedManifest(legacy, keys.privateKey),
    signedManifest(live3, keys.privateKey),
    signedManifest({ ...live3, version: '9.9.9', releaseChannel: 'test' }, keys.privateKey),
  ], publicKeyHex);
  assert.equal(best.version, '0.4.14');
});

test('signed manifest verifier refuses manifests signed by any other key', () => {
  const forged = highestAuthorizedVersion([signedManifest({ ...live3, version: '9.9.9' }, other.privateKey)], publicKeyHex);
  assert.equal(forged.version, null);
  assert.match(forged.reasons.join(' '), /signature is invalid/);
  const tampered = JSON.parse(signedManifest(live3, keys.privateKey).toString());
  tampered.version = '9.9.9';
  assert.equal(highestAuthorizedVersion([Buffer.from(JSON.stringify(tampered))], publicKeyHex).version, null);
});

test('signed manifest verifier CLI fails closed without a pinned key or HTTPS', () => {
  const root = mkdtempSync(join(tmpdir(), 'empir3-self-update-'));
  try {
    const noKey = spawnSync(process.execPath, [verifierPath], { encoding: 'utf8' });
    assert.notEqual(noKey.status, 0);
    assert.match(noKey.stderr, /--key/);
    const keyPath = join(root, 'key.json');
    writeFileSync(keyPath, JSON.stringify({ publicKeyHex }));
    const plain = spawnSync(process.execPath, [verifierPath, '--key', keyPath, '--url', 'http://example.test/m.json'], { encoding: 'utf8' });
    assert.notEqual(plain.status, 0);
    assert.match(plain.stderr, /HTTPS/);
    assert.equal(plain.stdout, '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
