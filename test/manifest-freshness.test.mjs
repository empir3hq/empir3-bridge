import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { freshnessRefusal, freshPublishedAt, publishedAtMs } = require('../scripts/manifest-freshness.cjs');
const { signManifest, verifyManifestBytes } = require('../build/manifest-canonical.js');

const root = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const live = (publishedAt, version = '0.4.13') => JSON.stringify({ version, publishedAt });

test('a fixed manifest older than the live one is refused', () => {
  const refusal = freshnessRefusal({
    name: 'bridge-version.json',
    outgoing: { version: '0.4.14', publishedAt: '2026-12-01T00:00:00.000Z' },
    liveText: live('2026-12-02T00:00:00.000Z', '0.4.13'),
  });
  assert.match(refusal, /bridge-version\.json publishedAt 2026-12-01T00:00:00\.000Z \(v0\.4\.14\) is earlier than the live manifest's 2026-12-02T00:00:00\.000Z \(v0\.4\.13\)/);
  assert.match(refusal, /release:promote-desktop/);
});

test('an equal or newer publishedAt, or no live manifest, may be published', () => {
  const outgoing = { version: '0.4.14', publishedAt: '2026-12-02T00:00:00.000Z' };
  assert.equal(freshnessRefusal({ name: 'x.json', outgoing, liveText: live('2026-12-02T00:00:00.000Z') }), null);
  assert.equal(freshnessRefusal({ name: 'x.json', outgoing, liveText: live('2026-12-01T23:59:59.999Z') }), null);
  assert.equal(freshnessRefusal({ name: 'x.json', outgoing, liveText: null }), null);
  // A live manifest from before publishedAt existed sets no floor.
  assert.equal(freshnessRefusal({ name: 'x.json', outgoing, liveText: JSON.stringify({ version: '0.3.1' }) }), null);
});

test('a manifest without a valid publishedAt, or an unreadable live manifest, is refused', () => {
  for (const publishedAt of [undefined, '', 'yesterday', '2026-12-02', 1765000000000]) {
    assert.match(freshnessRefusal({ name: 'x.json', outgoing: { version: '1', publishedAt }, liveText: null }), /no valid RFC 3339 publishedAt/, String(publishedAt));
  }
  assert.match(freshnessRefusal({ name: 'x.json', outgoing: { version: '1', publishedAt: '2026-12-02T00:00:00Z' }, liveText: '<html>' }), /not valid JSON/);
});

test('a re-signed publishedAt is now, and never earlier than the manifest it replaces', () => {
  const now = Date.parse('2026-12-08T00:00:00.000Z');
  assert.equal(freshPublishedAt('2026-12-01T00:00:00.000Z', now), '2026-12-08T00:00:00.000Z');
  assert.equal(freshPublishedAt('2026-12-09T00:00:00.000Z', now), '2026-12-09T00:00:00.000Z');
  assert.equal(freshPublishedAt(undefined, now), '2026-12-08T00:00:00.000Z');
  assert.ok(Number.isFinite(publishedAtMs(freshPublishedAt('2026-12-01T00:00:00.000Z'))));
});

test('desktop promotion stamps a fresh publishedAt instead of keeping the build time', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'empir3-promote-fresh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keys = crypto.generateKeyPairSync('ed25519');
  const publicKeyHex = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const keyPath = path.join(dir, 'key.pem');
  fs.writeFileSync(keyPath, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const trustPath = path.join(dir, 'trust.json');
  fs.writeFileSync(trustPath, JSON.stringify({ publicKeyHex }));
  const base = 'https://example.test/downloads';
  const hash = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const native = Buffer.from('native');
  const releases = Buffer.from('releases');
  const index = {
    schemaVersion: 1, version: '0.4.14',
    rollout: { channel: 'production', state: 'live', percent: 100, seed: 'fixture', previousVersion: '0.4.13' },
    artifacts: [
      { target: 'desktop-linux-x64', platform: 'linux', kind: 'installer', publicName: 'empir3-bridge-linux-x64-0.4.14.deb', format: 'deb', sha256: hash(native), bytes: native.length, signed: true, authenticationScheme: 'ed25519-manifest-sha256', url: `${base}/empir3-bridge-linux-x64-0.4.14.deb` },
      { target: 'desktop-win32-x64', platform: 'win32', kind: 'update-metadata', publicName: 'RELEASES', format: 'squirrel-releases', sha256: hash(releases), bytes: releases.length, signed: true, authenticationScheme: 'authenticode-azure-trusted-signing', url: `${base}/RELEASES` },
    ],
  };
  const indexPath = path.join(dir, 'index.json');
  fs.writeFileSync(indexPath, JSON.stringify(index));
  const buildTime = '2026-12-01T00:00:00.000Z';
  const source = {
    version: '0.4.14', payloadUrl: `${base}/bridge-payload-v0.4.14.tar.gz`, signatureUrl: `${base}/bridge-payload-v0.4.14.sig`,
    sha256: 'a'.repeat(64), schemaVersion: '2', nodeUrl: `${base}/node-win-x64-v24.13.0.tar.gz`, nodeSignatureUrl: `${base}/node-win-x64-v24.13.0.sig`,
    nodeSha256: 'b'.repeat(64), nodeVersion: '24.13.0', nodeAbi: '137', platform: 'win32', arch: 'x64', publishedAt: buildTime,
  };
  source.manifestSignature = signManifest(source, fs.readFileSync(keyPath));
  const sourcePath = path.join(dir, 'source.json');
  fs.writeFileSync(sourcePath, JSON.stringify(source));
  const out = path.join(dir, 'out');
  const before = Date.now();
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'promote-desktop-channel.mjs'),
    '--manifest', sourcePath, '--artifact-index', indexPath, '--out-dir', out,
    '--private-key', keyPath, '--trust', trustPath, '--public-base', base], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  for (const name of ['bridge-desktop-version.json', 'bridge-version.json']) {
    const bytes = fs.readFileSync(path.join(out, name));
    assert.ok(verifyManifestBytes(bytes, publicKeyHex), `${name} is signed`);
    const manifest = JSON.parse(bytes);
    assert.notEqual(manifest.publishedAt, buildTime, `${name} publishedAt was re-stamped`);
    assert.ok(publishedAtMs(manifest.publishedAt) >= before, `${name} publishedAt is the promotion time`);
    assert.equal(manifest.sha256, source.sha256, 'payload bytes unchanged');
  }
});
