'use strict';

const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync } = require('node:crypto');
const {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const { buildArtifactIndex } = require('../src/release-index.cjs');
const {
  advanceManifestHighWater,
  assertArtifactFileVerified,
  canonicalizeManifest,
  checkForDesktopUpdate,
  checkForReleaseUpdate,
  downloadVerifiedArtifact,
  loadOrCreateUpdateState,
  parseAndVerifyManifest,
  pruneSupersededInstallers,
  recordCheckedManifest,
  writeHealthReceipt,
} = require('../src/updater.cjs');
const buildCanonical = require('../../build/manifest-canonical.js');
const { buildReleaseManifestV3 } = require('../../build/release-manifest-v3.js');

const H = 'c'.repeat(64);
const keys = generateKeyPairSync('ed25519');
const publicHex = keys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');

function receipt(platform, packageArch, names, hostType = 'desktop') {
  const signingScheme = platform === 'win32'
    ? 'authenticode-azure-trusted-signing'
    : platform === 'darwin'
      ? 'apple-developer-id-notarized-stapled'
      : 'ed25519-manifest-sha256';
  return {
    schemaVersion: 1, version: '0.3.55', platform, packageArch, hostArch: packageArch, hostType, signed: true, signingScheme,
    artifacts: names.map((name, i) => ({ name, path: `out/${name}`, bytes: i + 10, sha256: H })),
  };
}

function makeWorld({
  rolloutState = 'live', rolloutPercent = 100, previousVersion = '', channel = 'production',
  publishedAt = '2026-08-04T00:00:00.000Z', version = '0.3.55',
} = {}) {
  const index = buildArtifactIndex([
    receipt('win32', 'x64', ['setup.exe', 'full.nupkg', 'RELEASES', 'portable.zip']),
    receipt('darwin', 'universal', ['bridge.dmg', 'bridge.zip']),
    receipt('linux', 'x64', ['bridge.deb', 'bridge.zip']),
    receipt('linux', 'arm64', ['bridge.deb', 'bridge.zip']),
    receipt('linux', 'x64', ['bridge-headless-x64.tar.gz'], 'headless'),
    receipt('linux', 'arm64', ['bridge-headless-arm64.tar.gz'], 'headless'),
  ], {
    rolloutState, rolloutPercent, rolloutSeed: 'release-a', previousVersion,
    channel, health: 'release-approved', baseUrl: 'https://cdn.example.test/',
  });
  index.version = version;
  const indexBytes = Buffer.from(`${JSON.stringify(index, null, 2)}\n`);
  const base = {
    version, payloadUrl: 'https://cdn/payload.tgz', signatureUrl: 'https://cdn/payload.sig', sha256: H,
    schemaVersion: '2', nodeUrl: 'https://cdn/node.tgz', nodeSignatureUrl: 'https://cdn/node.sig', nodeSha256: H,
    nodeVersion: '22.17.0', nodeAbi: '127', platform: 'win32', arch: 'x64', publishedAt,
  };
  const manifest = buildReleaseManifestV3(base, index, {
    artifactIndexUrl: 'https://cdn.example.test/index.json',
    artifactIndexSha256: createHash('sha256').update(indexBytes).digest('hex'),
  });
  manifest.manifestSignature = buildCanonical.signManifest(manifest, keys.privateKey);
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const fetcher = async (url) => {
    if (url === 'https://cdn.example.test/manifest.json') return new Response(manifestBytes);
    if (url === manifest.artifactIndexUrl) return new Response(indexBytes);
    return new Response('missing', { status: 404 });
  };
  return { index, indexBytes, manifest, manifestBytes, fetcher };
}

test('desktop verifier stays byte-identical to the build signer canonicalizer', () => {
  const fields = { z: 'a&b<c>d', a: 'https://x/y?v=1&t=2', manifestSignature: 'ignored' };
  assert.deepEqual(canonicalizeManifest(fields), buildCanonical.canonicalizeManifest(fields));
});

test('selects the exact signed healthy installer for the current target', async () => {
  const world = makeWorld();
  const result = await checkForDesktopUpdate({
    manifestUrl: 'https://cdn.example.test/manifest.json', currentVersion: '0.3.54',
    platform: 'linux', arch: 'arm64', deviceId: 'device-123', publicKeyHex: publicHex, fetcher: world.fetcher,
  });
  assert.equal(result.status, 'available');
  assert.equal(result.artifact.target, 'desktop-linux-arm64');
  assert.equal(result.artifact.format, 'deb');
});

test('selects the exact signed headless archive for a Linux server', async () => {
  const world = makeWorld();
  const result = await checkForReleaseUpdate({
    manifestUrl: 'https://cdn.example.test/manifest.json', currentVersion: '0.3.54',
    platform: 'linux', arch: 'x64', hostType: 'headless', artifactKind: 'archive',
    deviceId: 'server-123', publicKeyHex: publicHex, fetcher: world.fetcher,
  });
  assert.equal(result.status, 'available');
  assert.equal(result.artifact.target, 'headless-linux-x64');
  assert.equal(result.artifact.format, 'tar.gz');
});

test('held release stops before fetching the artifact index', async () => {
  const world = makeWorld({ rolloutState: 'hold', rolloutPercent: 0 });
  const calls = [];
  const result = await checkForDesktopUpdate({
    manifestUrl: 'https://cdn.example.test/manifest.json', currentVersion: '0.3.54',
    platform: 'win32', arch: 'x64', deviceId: 'device-123', publicKeyHex: publicHex,
    fetcher: async (url, init) => { calls.push(url); return world.fetcher(url, init); },
  });
  assert.equal(result.status, 'held');
  assert.deepEqual(calls, ['https://cdn.example.test/manifest.json']);
});

test('signed rollback only allows the explicitly named bad current version', async () => {
  const world = makeWorld({ rolloutState: 'rollback', rolloutPercent: 100, previousVersion: '0.3.56' });
  world.manifest.version = '0.3.54';
  world.index.version = '0.3.54';
  world.indexBytes = Buffer.from(`${JSON.stringify(world.index, null, 2)}\n`);
  world.manifest.artifactIndexSha256 = createHash('sha256').update(world.indexBytes).digest('hex');
  world.manifest.manifestSignature = buildCanonical.signManifest(world.manifest, keys.privateKey);
  const manifestBytes = Buffer.from(JSON.stringify(world.manifest));
  const fetcher = async (url) => url.endsWith('manifest.json') ? new Response(manifestBytes) : new Response(world.indexBytes);
  const result = await checkForDesktopUpdate({
    manifestUrl: 'https://cdn.example.test/manifest.json', currentVersion: '0.3.56',
    platform: 'darwin', arch: 'arm64', deviceId: 'device-123', publicKeyHex: publicHex, fetcher,
  });
  assert.equal(result.status, 'rollback-available');
});

test('tampering any signed desktop field is rejected', () => {
  const world = makeWorld();
  world.manifest.desktopLinuxX64InstallerUrl += '?tampered=1';
  assert.throws(() => parseAndVerifyManifest(Buffer.from(JSON.stringify(world.manifest)), publicHex), /signature is invalid/);
});

test('downloads to a temporary file and verifies bytes before promoting', async () => {
  const root = mkdtempSync(join(tmpdir(), 'empir3-update-'));
  try {
    const bytes = Buffer.from('signed installer bytes');
    const artifact = {
      url: 'https://cdn.example.test/setup.exe', bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    const destination = join(root, 'setup.exe');
    const result = await downloadVerifiedArtifact(artifact, destination, {
      fetcher: async () => new Response(bytes),
    });
    assert.equal(result.reused, false);
    assert.deepEqual(readFileSync(destination), bytes);
    const reused = await downloadVerifiedArtifact(artifact, destination, {
      fetcher: async () => { throw new Error('should not fetch'); },
    });
    assert.equal(reused.reused, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('corrupt installer never replaces the final path', async () => {
  const root = mkdtempSync(join(tmpdir(), 'empir3-update-bad-'));
  try {
    const destination = join(root, 'setup.exe');
    await assert.rejects(downloadVerifiedArtifact({
      url: 'https://cdn.example.test/setup.exe', bytes: 4, sha256: H,
    }, destination, { fetcher: async () => new Response('evil') }), /SHA-256/);
    assert.equal(existsSync(destination), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('update identity is stable and startup health receipt is local', () => {
  const root = mkdtempSync(join(tmpdir(), 'empir3-update-state-'));
  try {
    const statePath = join(root, 'update-state.json');
    assert.equal(loadOrCreateUpdateState(statePath, { makeDeviceId: () => 'device-fixed' }).deviceId, 'device-fixed');
    assert.equal(loadOrCreateUpdateState(statePath, { makeDeviceId: () => 'different-id' }).deviceId, 'device-fixed');
    const receiptPath = join(root, 'update-health.json');
    writeHealthReceipt(receiptPath, { version: '0.3.55', platform: 'win32', arch: 'x64', bridgeHealthy: true, startupHealthyAt: 0 });
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    assert.equal(receipt.bridgeHealthy, true);
    assert.equal(receipt.version, '0.3.55');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── Update channel binding and replay protection (bridge-update-supply-3) ──

const MANIFEST_URL = 'https://cdn.example.test/manifest.json';

test('rejects a validly signed manifest from a non-production channel', async () => {
  for (const channel of ['test', 'stable', 'beta']) {
    const world = makeWorld({ channel });
    const calls = [];
    const result = await checkForDesktopUpdate({
      manifestUrl: MANIFEST_URL, currentVersion: '0.3.54', platform: 'linux', arch: 'x64',
      deviceId: 'device-123', publicKeyHex: publicHex,
      fetcher: async (url, init) => { calls.push(url); return world.fetcher(url, init); },
    });
    assert.equal(result.status, 'channel-blocked', `channel ${channel} must not install`);
    assert.deepEqual(calls, [MANIFEST_URL], 'a blocked channel never fetches the artifact index');
  }
  // A caller may opt a dedicated trust root into a named channel explicitly.
  const acceptance = makeWorld({ channel: 'acceptance' });
  const allowed = await checkForReleaseUpdate({
    manifestUrl: MANIFEST_URL, currentVersion: '0.3.54', platform: 'linux', arch: 'x64', hostType: 'headless',
    artifactKind: 'archive', deviceId: 'server-1', publicKeyHex: publicHex, fetcher: acceptance.fetcher,
    allowedChannels: ['production', 'acceptance'],
  });
  assert.equal(allowed.status, 'available');
});

test('rejects a validly signed manifest older than the highest one seen', async () => {
  const world = makeWorld({ publishedAt: '2026-08-04T00:00:00.000Z' });
  const result = await checkForDesktopUpdate({
    manifestUrl: MANIFEST_URL, currentVersion: '0.3.54', platform: 'linux', arch: 'x64',
    deviceId: 'device-123', publicKeyHex: publicHex, fetcher: world.fetcher,
    minPublishedAt: '2026-09-01T00:00:00.000Z',
  });
  assert.equal(result.status, 'stale-manifest');
  // The same manifest fetched again (equal publishedAt) is still current.
  const same = await checkForDesktopUpdate({
    manifestUrl: MANIFEST_URL, currentVersion: '0.3.54', platform: 'linux', arch: 'x64',
    deviceId: 'device-123', publicKeyHex: publicHex, fetcher: world.fetcher,
    minPublishedAt: '2026-08-04T00:00:00.000Z',
  });
  assert.equal(same.status, 'available');
});

test('rejects a signed schema 3 manifest without a valid publishedAt', async () => {
  for (const publishedAt of ['', 'yesterday']) {
    const world = makeWorld({ publishedAt });
    const result = await checkForDesktopUpdate({
      manifestUrl: MANIFEST_URL, currentVersion: '0.3.54', platform: 'linux', arch: 'x64',
      deviceId: 'device-123', publicKeyHex: publicHex, fetcher: world.fetcher,
    });
    assert.equal(result.status, 'stale-manifest', `publishedAt ${JSON.stringify(publishedAt)}`);
  }
});

test('an old signed rollback manifest cannot be replayed after a newer live manifest was seen', async () => {
  const state = {};
  // 1. A rollback 0.3.56 -> 0.3.55 was signed on 08-04 and honoured then.
  const rollback = makeWorld({ rolloutState: 'rollback', previousVersion: '0.3.56', publishedAt: '2026-08-04T00:00:00.000Z' });
  const first = await checkForReleaseUpdate({
    manifestUrl: MANIFEST_URL, currentVersion: '0.3.56', platform: 'linux', arch: 'x64', hostType: 'headless',
    artifactKind: 'archive', deviceId: 'server-1', publicKeyHex: publicHex, fetcher: rollback.fetcher,
    minPublishedAt: state.highestPublishedAt,
  });
  assert.equal(first.status, 'rollback-available');
  assert.equal(recordCheckedManifest(state, first), true);
  // 2. A newer live 0.3.56 was published and seen later.
  const live = makeWorld({ version: '0.3.56', publishedAt: '2026-09-01T00:00:00.000Z' });
  const second = await checkForReleaseUpdate({
    manifestUrl: MANIFEST_URL, currentVersion: '0.3.56', platform: 'linux', arch: 'x64', hostType: 'headless',
    artifactKind: 'archive', deviceId: 'server-1', publicKeyHex: publicHex, fetcher: live.fetcher,
    minPublishedAt: state.highestPublishedAt,
  });
  assert.equal(second.status, 'up-to-date');
  assert.equal(recordCheckedManifest(state, second), true);
  assert.equal(state.highestPublishedAt, '2026-09-01T00:00:00.000Z');
  // 3. The origin replays the old rollback manifest: it must be refused.
  const replay = await checkForReleaseUpdate({
    manifestUrl: MANIFEST_URL, currentVersion: '0.3.56', platform: 'linux', arch: 'x64', hostType: 'headless',
    artifactKind: 'archive', deviceId: 'server-1', publicKeyHex: publicHex, fetcher: rollback.fetcher,
    minPublishedAt: state.highestPublishedAt,
  });
  assert.equal(replay.status, 'stale-manifest');
  assert.equal(recordCheckedManifest(state, replay), false, 'a refused manifest never moves the high-water');
  assert.equal(state.highestPublishedAt, '2026-09-01T00:00:00.000Z');
});

test('the manifest high-water only moves forward', () => {
  const state = {};
  assert.equal(advanceManifestHighWater(state, { publishedAt: '2026-09-01T00:00:00.000Z' }), true);
  assert.equal(advanceManifestHighWater(state, { publishedAt: '2026-08-01T00:00:00.000Z' }), false);
  assert.equal(advanceManifestHighWater(state, { publishedAt: 'not-a-date' }), false);
  assert.equal(state.highestPublishedAt, '2026-09-01T00:00:00.000Z');
  for (const status of ['legacy-manifest', 'channel-blocked', 'stale-manifest']) {
    assert.equal(recordCheckedManifest(state, { status, manifest: { publishedAt: '2027-01-01T00:00:00.000Z' } }), false);
  }
});

test('desktop and headless callers bind the channel and persist the high-water', () => {
  const main = readFileSync(join(__dirname, '..', 'src', 'main.cjs'), 'utf8');
  assert.match(main, /minPublishedAt: updateState\.highestPublishedAt/);
  assert.match(main, /recordCheckedManifest\(updateState, result\)/);
  const headless = readFileSync(join(__dirname, '..', '..', 'headless-package', 'assets', 'headless-update.cjs'), 'utf8');
  assert.match(headless, /minPublishedAt: state\.highestPublishedAt/);
  assert.match(headless, /allowedChannels: allowedChannelsFor\(trust\)/);
  assert.match(headless, /if \(recordCheckedManifest\(state, result\)\) saveUpdateState\(statePath, state\);/);
  // Only an acceptance-only (ephemeral) trust root may widen the channel set.
  assert.match(headless, /trust\?\.acceptanceOnly === true\s*\?\s*\[\.\.\.DEFAULT_ALLOWED_CHANNELS, 'acceptance'\]/);
  // Recording must precede any download/install.
  assert.ok(headless.indexOf('recordCheckedManifest(state, result)') < headless.indexOf('downloadVerifiedArtifact('));
});

// ── Private download folder (bridge-update-supply-2) ──

const posixOnly = process.platform === 'win32' ? 'POSIX ownership/mode checks do not apply on Windows' : false;

function signedBytesArtifact(text) {
  const bytes = Buffer.from(text);
  return {
    bytes,
    artifact: {
      url: 'https://cdn.example.test/bridge.deb', bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    },
  };
}

test('downloadVerifiedArtifact refuses a shared or foreign-writable download folder', { skip: posixOnly }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'empir3-update-shared-'));
  try {
    const shared = join(root, 'empir3-bridge-updates');
    mkdirSync(shared);
    chmodSync(shared, 0o777);
    const { artifact } = signedBytesArtifact('signed installer bytes');
    let fetched = false;
    await assert.rejects(downloadVerifiedArtifact(artifact, join(shared, 'bridge.deb'), {
      fetcher: async () => { fetched = true; return new Response('x'); },
    }), /not private/);
    assert.equal(fetched, false, 'the download never starts in a shared folder');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('downloadVerifiedArtifact refuses a symlinked download folder', { skip: posixOnly }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'empir3-update-link-'));
  try {
    const real = join(root, 'real');
    mkdirSync(real, { mode: 0o700 });
    const link = join(root, 'updates');
    symlinkSync(real, link);
    const { artifact } = signedBytesArtifact('signed installer bytes');
    await assert.rejects(downloadVerifiedArtifact(artifact, join(link, 'bridge.deb'), {
      fetcher: async () => { throw new Error('should not fetch'); },
    }), /not private/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a downloaded installer swapped after verification is refused before opening', async () => {
  const root = mkdtempSync(join(tmpdir(), 'empir3-update-swap-'));
  try {
    const { bytes, artifact } = signedBytesArtifact('signed installer bytes');
    const destination = join(root, 'updates', 'bridge.deb');
    const downloaded = await downloadVerifiedArtifact(artifact, destination, { fetcher: async () => new Response(bytes) });
    assert.equal(await assertArtifactFileVerified(downloaded.path, artifact), destination);
    writeFileSync(destination, 'attacker installer bytes');
    await assert.rejects(assertArtifactFileVerified(destination, artifact), /Installer changed after verification/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a verified download removes the installers it supersedes, never through a folder link', () => {
  const root = mkdtempSync(join(tmpdir(), 'empir3-updater-prune-'));
  try {
    const dir = join(root, 'updates');
    const outside = join(root, 'outside');
    mkdirSync(dir);
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep-me.txt'), 'not ours');
    writeFileSync(join(dir, 'Empir3-Bridge-0.4.13.exe'), 'old');
    writeFileSync(join(dir, 'Empir3-Bridge-0.4.14.exe'), 'current');
    mkdirSync(join(dir, 'nested'));
    let linked = false;
    try { symlinkSync(outside, join(dir, 'link'), 'junction'); linked = true; } catch { /* no link rights here */ }
    const removed = pruneSupersededInstallers(dir, 'Empir3-Bridge-0.4.14.exe');
    assert.deepEqual(removed.filter((name) => name !== 'link'), ['Empir3-Bridge-0.4.13.exe']);
    assert.equal(readFileSync(join(dir, 'Empir3-Bridge-0.4.14.exe'), 'utf8'), 'current');
    assert.ok(existsSync(join(dir, 'nested')), 'folders are left alone');
    assert.equal(readFileSync(join(outside, 'keep-me.txt'), 'utf8'), 'not ours', 'never deletes through a link');
    if (linked) assert.ok(existsSync(join(outside, 'keep-me.txt')));
    assert.deepEqual(pruneSupersededInstallers(join(root, 'missing'), 'x'), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the desktop shell prunes superseded installers only after a verified download', () => {
  const main = readFileSync(join(__dirname, '..', 'src', 'main.cjs'), 'utf8');
  const download = main.indexOf('const downloaded = await downloadVerifiedArtifact(result.artifact, destination);');
  const prune = main.indexOf("pruneSupersededInstallers(join(app.getPath('userData'), 'updates'), result.artifact.publicName);");
  assert.ok(download > 0 && prune > download, 'prune runs after the verified download');
});

test('the desktop shell keeps installers in a per-user folder and re-checks before opening', () => {
  const main = readFileSync(join(__dirname, '..', 'src', 'main.cjs'), 'utf8');
  assert.doesNotMatch(main, /getPath\('temp'\)[^\n]*empir3-bridge-updates/);
  assert.match(main, /join\(app\.getPath\('userData'\), 'updates', result\.artifact\.publicName\)/);
  const prompt = main.indexOf("buttons: ['Open installer', 'Keep for later']");
  const recheck = main.indexOf('await assertArtifactFileVerified(downloaded.path, result.artifact);');
  const open = main.indexOf('shell.openPath(downloaded.path)');
  assert.ok(prompt > 0 && recheck > prompt && open > recheck, 'installer is re-verified after the prompt and before it opens');
});

// ── The app stays open for weeks and "Later" is not "never" (0.4.19) ──

const { isUpdateCheckDue, recordUpdateOffered, shouldOfferUpdate } = require('../src/updater.cjs');
const DAY = 24 * 60 * 60 * 1000;
const NOON = Date.parse('2026-12-28T12:00:00Z');
const daysAgo = (days) => new Date(NOON - days * DAY).toISOString();

test('an open app looks for updates every day, not only when it starts', () => {
  assert.equal(isUpdateCheckDue({}, NOON), true);
  assert.equal(isUpdateCheckDue({ lastCheckedAt: daysAgo(0.5) }, NOON), false);
  assert.equal(isUpdateCheckDue({ lastCheckedAt: daysAgo(1) }, NOON), true);
  assert.equal(isUpdateCheckDue({ lastCheckedAt: daysAgo(-30) }, NOON), true, 'a clock that was wrong does not stop updates');
});

test('the same version is offered again after a few days, a new one at once', () => {
  const state = {};
  assert.equal(shouldOfferUpdate(state, '0.4.19', NOON), true);
  recordUpdateOffered(state, '0.4.19', NOON);
  assert.equal(shouldOfferUpdate(state, '0.4.19', NOON + DAY), false);
  assert.equal(shouldOfferUpdate(state, '0.4.19', NOON + 3 * DAY), true);
  assert.equal(shouldOfferUpdate(state, '0.4.20', NOON + DAY), true);
  // Saved by an app before 0.4.19, which asked once and kept no date.
  assert.equal(shouldOfferUpdate({ lastPromptedVersion: '0.4.19' }, '0.4.19', NOON), true);
});

test('the update question is never attached to a hidden window', () => {
  const main = readFileSync(join(__dirname, '..', 'src', 'main.cjs'), 'utf8').replace(/\r\n/g, '\n');
  const check = main.slice(main.indexOf('async function runDesktopUpdateCheck'), main.indexOf('async function createWindow'));
  assert.doesNotMatch(check, /dialog\.showMessageBox\(mainWindow/);
  assert.match(check, /if \(!manual && !consoleWindowVisible\(\)\) \{\n\s+announceWaitingUpdate/);
  assert.ok(check.indexOf('announceWaitingUpdate') < check.indexOf('recordUpdateOffered'), 'a note nobody clicked does not count as asked');
});
