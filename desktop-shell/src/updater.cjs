'use strict';

const {
  createHash,
  createPublicKey,
  randomUUID,
  verify,
} = require('node:crypto');
const {
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} = require('node:fs');
const { dirname, join } = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const http = require('node:http');
const https = require('node:https');
const { isEligibleForRollout, isProductionAuthenticated, selectArtifact } = require('./release-index.cjs');

// This MUST stay separate from bridge-version.json. Installed legacy Windows
// bootstrappers do not understand staged/hold policy and would consume its
// payload fields immediately.
const DEFAULT_MANIFEST_URL = 'https://app.empir3.com/downloads/bridge-desktop-version.json';
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_INDEX_BYTES = 4 * 1024 * 1024;
const HEALTHY_RELEASE_STATES = new Set(['healthy', 'package-smoke-passed', 'release-approved']);
// Only the production channel installs by default. The same release key also
// signs test/held/staged candidates; channel binding keeps those off devices
// even when the download origin serves them.
const DEFAULT_ALLOWED_CHANNELS = Object.freeze(['production']);
const TARGET_PREFIX = {
  'desktop-win32-x64': 'desktopWin32X64',
  'desktop-darwin-universal': 'desktopDarwinUniversal',
  'desktop-linux-x64': 'desktopLinuxX64',
  'desktop-linux-arm64': 'desktopLinuxArm64',
  'headless-linux-x64': 'headlessLinuxX64',
  'headless-linux-arm64': 'headlessLinuxArm64',
};
const KIND_SUFFIX = {
  installer: 'Installer',
  archive: 'Archive',
  'update-package': 'UpdatePackage',
  'update-metadata': 'UpdateMetadata',
};

function canonicalizeManifest(fields) {
  const parts = [];
  for (const key of Object.keys(fields).filter((name) => name !== 'manifestSignature').sort()) {
    const value = fields[key];
    if (typeof value !== 'string' || /[^\x20-\x7e]/.test(key) || /[^\x20-\x7e]/.test(value)) {
      throw new Error(`Manifest field ${key} violates the flat printable-ASCII signing contract`);
    }
    parts.push(`${JSON.stringify(key)}:${JSON.stringify(value)}`);
  }
  return Buffer.from(`{${parts.join(',')}}`, 'utf8');
}

function parseAndVerifyManifest(raw, publicKeyHex) {
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  let fields;
  try { fields = JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error('Update manifest is not valid JSON'); }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('Update manifest root must be an object');
  const signature = Buffer.from(String(fields.manifestSignature || ''), 'base64');
  if (signature.length !== 64) throw new Error('Update manifest signature is malformed');
  const rawKey = Buffer.from(String(publicKeyHex || ''), 'hex');
  if (rawKey.length !== 32) throw new Error('Update trust key is malformed');
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), rawKey]);
  const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  if (!verify(null, canonicalizeManifest(fields), key, signature)) {
    throw new Error('Update manifest signature is invalid');
  }
  return fields;
}

function compareVersions(a, b) {
  const parse = (value) => {
    const match = String(value).match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
    if (!match) throw new Error(`Invalid release version: ${value}`);
    return match.slice(1).map(Number);
  };
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

async function fetchLimited(url, maxBytes, fetcher = globalThis.fetch) {
  if (typeof fetcher !== 'function') throw new Error('No update fetch implementation is available');
  const response = await fetcher(url, { redirect: 'follow', signal: AbortSignal.timeout(20_000) });
  if (!response?.ok) throw new Error(`Update request failed with HTTP ${response?.status || 'unknown'}`);
  const declared = Number(response.headers?.get?.('content-length') || 0);
  if (declared > maxBytes) throw new Error(`Update response is too large (${declared} bytes)`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > maxBytes) throw new Error(`Update response exceeded ${maxBytes} bytes`);
  return bytes;
}

function artifactFieldPrefix(artifact) {
  const target = TARGET_PREFIX[artifact.target];
  const kind = KIND_SUFFIX[artifact.kind];
  if (!target || !kind) throw new Error(`Unsupported update artifact ${artifact.target}/${artifact.kind}`);
  return `${target}${kind}`;
}

function assertIndexMatchesManifest(index, manifest) {
  if (index?.schemaVersion !== 1 || !Array.isArray(index.artifacts)) throw new Error('Update artifact index is malformed');
  if (index.version !== manifest.version) throw new Error('Update artifact index version does not match the signed manifest');
  const rollout = index.rollout || {};
  const pairs = [
    [String(rollout.channel), manifest.releaseChannel],
    [String(rollout.state), manifest.rolloutState],
    [String(rollout.percent), manifest.rolloutPercent],
    [String(rollout.seed), manifest.rolloutSeed],
    [String(rollout.previousVersion || ''), manifest.previousVersion],
  ];
  if (pairs.some(([actual, expected]) => actual !== expected)) {
    throw new Error('Update artifact index rollout policy does not match the signed manifest');
  }
}

function assertArtifactMatchesManifest(artifact, manifest) {
  const prefix = artifactFieldPrefix(artifact);
  const expected = {
    [`${prefix}Url`]: artifact.url,
    [`${prefix}Sha256`]: artifact.sha256,
    [`${prefix}Bytes`]: String(artifact.bytes),
    [`${prefix}Name`]: artifact.publicName,
    [`${prefix}Format`]: artifact.format,
    [`${prefix}Signed`]: artifact.signed === true ? 'true' : 'false',
    [`${prefix}AuthenticationScheme`]: artifact.authenticationScheme,
  };
  for (const [field, value] of Object.entries(expected)) {
    if (manifest[field] !== value) throw new Error(`Signed update field ${field} does not match the artifact index`);
  }
  return prefix;
}

function publishedAtMs(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return NaN;
  return Date.parse(value);
}

// Records the newest signed publishedAt this host has accepted. Callers pass the
// stored value back as minPublishedAt, so an older signed manifest (including an
// old rollback manifest) can never be replayed once a newer one was seen.
function advanceManifestHighWater(state, manifest) {
  const next = publishedAtMs(manifest?.publishedAt);
  if (!state || !Number.isFinite(next)) return false;
  const current = publishedAtMs(state.highestPublishedAt);
  if (Number.isFinite(current) && current >= next) return false;
  state.highestPublishedAt = manifest.publishedAt;
  return true;
}

// Results for which the manifest's publishedAt was NOT accepted (it must not
// move the high-water mark).
const UNACCEPTED_MANIFEST_STATUSES = new Set(['legacy-manifest', 'channel-blocked', 'stale-manifest']);

function recordCheckedManifest(state, result) {
  if (!result || UNACCEPTED_MANIFEST_STATUSES.has(result.status)) return false;
  return advanceManifestHighWater(state, result.manifest);
}

async function checkForReleaseUpdate({
  manifestUrl = DEFAULT_MANIFEST_URL,
  currentVersion,
  platform = process.platform,
  arch = process.arch,
  hostType = 'desktop',
  artifactKind = hostType === 'headless' ? 'archive' : 'installer',
  deviceId,
  publicKeyHex,
  allowedChannels = DEFAULT_ALLOWED_CHANNELS,
  minPublishedAt,
  fetcher = globalThis.fetch,
} = {}) {
  const rawManifest = await fetchLimited(manifestUrl, MAX_MANIFEST_BYTES, fetcher);
  const manifest = parseAndVerifyManifest(rawManifest, publicKeyHex);
  if (manifest.schemaVersion !== '3') return { status: 'legacy-manifest', manifest };
  // Signature proves origin, not intent or freshness: refuse other channels and
  // anything older than the newest manifest this host already accepted.
  if (!Array.isArray(allowedChannels) || !allowedChannels.includes(manifest.releaseChannel)) {
    return { status: 'channel-blocked', manifest };
  }
  const published = publishedAtMs(manifest.publishedAt);
  if (!Number.isFinite(published)) return { status: 'stale-manifest', manifest };
  const floor = minPublishedAt === undefined || minPublishedAt === null || minPublishedAt === ''
    ? NaN
    : publishedAtMs(String(minPublishedAt));
  if (Number.isFinite(floor) && published < floor) return { status: 'stale-manifest', manifest };
  const versionOrder = compareVersions(currentVersion, manifest.version);
  const rollbackAllowed = versionOrder > 0
    && manifest.rolloutState === 'rollback'
    && manifest.previousVersion === currentVersion;
  if (versionOrder === 0) return { status: 'up-to-date', manifest };
  if (versionOrder > 0 && !rollbackAllowed) return { status: 'newer-local-version', manifest };

  const rollout = {
    state: manifest.rolloutState,
    percent: Number(manifest.rolloutPercent),
    seed: manifest.rolloutSeed,
  };
  if (!Number.isInteger(rollout.percent) || rollout.percent < 0 || rollout.percent > 100) {
    throw new Error('Signed rollout percentage is invalid');
  }
  if (!isEligibleForRollout({ rollout }, deviceId)) {
    return { status: manifest.rolloutState === 'hold' ? 'held' : 'not-selected', manifest };
  }

  const rawIndex = await fetchLimited(manifest.artifactIndexUrl, MAX_INDEX_BYTES, fetcher);
  const indexSha = createHash('sha256').update(rawIndex).digest('hex');
  if (indexSha !== manifest.artifactIndexSha256) throw new Error('Update artifact index hash does not match the signed manifest');
  let index;
  try { index = JSON.parse(rawIndex.toString('utf8')); }
  catch { throw new Error('Update artifact index is not valid JSON'); }
  assertIndexMatchesManifest(index, manifest);
  const artifact = selectArtifact(index, { platform, arch, hostType, kind: artifactKind });
  const prefix = assertArtifactMatchesManifest(artifact, manifest);
  const health = manifest[`${TARGET_PREFIX[artifact.target]}Health`];
  if (!HEALTHY_RELEASE_STATES.has(health)) {
    return { status: 'health-blocked', manifest, index, artifact, health };
  }
  if (!isProductionAuthenticated(artifact) || manifest[`${prefix}Signed`] !== 'true') {
    return { status: 'unsigned-blocked', manifest, index, artifact };
  }
  return {
    status: rollbackAllowed ? 'rollback-available' : 'available',
    manifest,
    index,
    artifact,
  };
}

async function checkForDesktopUpdate(options = {}) {
  return checkForReleaseUpdate({ ...options, hostType: 'desktop', artifactKind: 'installer' });
}

async function fileMatchesArtifact(path, artifact) {
  let info;
  try { info = lstatSync(path); } catch { return false; }
  if (info.isSymbolicLink() || !info.isFile() || info.size !== artifact.bytes) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex') === artifact.sha256;
}

// The installer waits in a folder through a user prompt before it is opened.
// That folder must be private to this account (never a shared /tmp path that
// another local user could pre-create), or the verified file could be swapped.
function ensurePrivateDownloadDirectory(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('Update download folder is not private to this user; refusing to use it');
  }
  if (typeof process.getuid === 'function') {
    if (info.uid !== process.getuid() || (info.mode & 0o022) !== 0) {
      throw new Error('Update download folder is not private to this user; refusing to use it');
    }
  }
  return dir;
}

// Each verified download supersedes the installers kept from earlier checks.
// Remove them (files and links only, never through a link) so the private
// folder does not grow by one installer per release. Best effort.
function pruneSupersededInstallers(dir, keepName) {
  let entries;
  try { entries = readdirSync(dir); } catch { return []; }
  const removed = [];
  for (const name of entries) {
    if (name === keepName) continue;
    const path = join(dir, name);
    try {
      const info = lstatSync(path);
      if (!info.isFile() && !info.isSymbolicLink()) continue;
      unlinkSync(path);
      removed.push(name);
    } catch { /* in use or already gone: leave it */ }
  }
  return removed;
}

// Re-check immediately before handing the file to the OS installer.
async function assertArtifactFileVerified(path, artifact) {
  if (!(await fileMatchesArtifact(path, artifact))) {
    throw new Error('Installer changed after verification; refusing to open it');
  }
  return path;
}

// Node's bundled fetch can terminate the process when a peer closes while the
// response parser is paused by disk backpressure (undici#5360). Artifact bodies
// use native streams; size/hash verification below remains the promotion gate.
async function fetchArtifactStream(url, { signal }, redirectsLeft = 20) {
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
    throw new Error('Installer download URL must be HTTP(S) without credentials');
  }
  return new Promise((resolve, reject) => {
    const transport = target.protocol === 'https:' ? https : http;
    const request = transport.get(target, { signal, headers: { 'accept-encoding': 'identity' } }, (response) => {
      // Also handle an error between receiving headers and attaching pipeline.
      response.on('error', reject);
      const status = response.statusCode;
      if ([301, 302, 303, 307, 308].includes(status)) {
        response.destroy();
        try {
          if (!response.headers.location || redirectsLeft === 0) throw new Error('Installer redirect limit or missing location');
          const next = new URL(response.headers.location, target);
          if (target.protocol === 'https:' && next.protocol !== 'https:') throw new Error('Installer redirect would downgrade HTTPS');
          fetchArtifactStream(next, { signal }, redirectsLeft - 1).then(resolve, reject);
        } catch (error) { reject(error); }
        return;
      }
      if (status < 200 || status >= 300) {
        response.destroy();
        reject(new Error(`Installer download failed with HTTP ${status || 'unknown'}`));
        return;
      }
      resolve({ ok: true, status, body: response });
    });
    request.on('error', reject);
  });
}

async function downloadVerifiedArtifact(artifact, destination, { fetcher = fetchArtifactStream } = {}) {
  ensurePrivateDownloadDirectory(dirname(destination));
  try {
    if (lstatSync(destination).isSymbolicLink()) throw new Error('Update download target is a symbolic link; refusing to use it');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (await fileMatchesArtifact(destination, artifact)) return { path: destination, reused: true };
  const response = await fetcher(artifact.url, { redirect: 'follow', signal: AbortSignal.timeout(10 * 60_000) });
  if (!response?.ok) throw new Error(`Installer download failed with HTTP ${response?.status || 'unknown'}`);
  const partial = `${destination}.part-${process.pid}-${Date.now()}`;
  const hash = createHash('sha256');
  let bytes = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > artifact.bytes) {
        callback(new Error('Installer download exceeded its signed byte size'));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    const source = response.body && typeof response.body.getReader === 'function'
      ? Readable.fromWeb(response.body)
      : response.body instanceof Readable
        ? response.body
        : Readable.from([Buffer.from(await response.arrayBuffer())]);
    await pipeline(source, meter, createWriteStream(partial, { flags: 'wx', mode: 0o600 }));
    if (bytes !== artifact.bytes) throw new Error(`Installer byte size mismatch (${bytes} != ${artifact.bytes})`);
    if (hash.digest('hex') !== artifact.sha256) throw new Error('Installer SHA-256 does not match the signed release');
    if (existsSync(destination)) unlinkSync(destination);
    renameSync(partial, destination);
    return { path: destination, reused: false };
  } catch (error) {
    if (response.body instanceof Readable) response.body.destroy();
    try { if (existsSync(partial)) unlinkSync(partial); } catch {}
    throw error;
  }
}

function saveJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  if (existsSync(path)) unlinkSync(path);
  renameSync(temp, path);
}

function loadOrCreateUpdateState(path, { makeDeviceId = randomUUID } = {}) {
  let state = {};
  try { state = JSON.parse(readFileSync(path, 'utf8')); } catch {}
  if (!state || typeof state !== 'object' || Array.isArray(state)) state = {};
  if (typeof state.deviceId !== 'string' || !/^[\x20-\x7e]{8,200}$/.test(state.deviceId)) {
    state.deviceId = makeDeviceId();
  }
  saveJsonAtomic(path, state);
  return state;
}

function saveUpdateState(path, state) {
  saveJsonAtomic(path, state);
}

const UPDATE_CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const UPDATE_REMIND_EVERY_MS = 3 * 24 * 60 * 60 * 1000;

const elapsed = (since, now) => {
  const at = Date.parse(since || '');
  // A clock set back must not silence updates until the old date comes round.
  return Number.isFinite(at) && at <= now ? now - at : Infinity;
};

/** The app stays open for weeks, so one check at start is not enough. */
function isUpdateCheckDue(state, now = Date.now()) {
  return elapsed(state.lastCheckedAt, now) >= UPDATE_CHECK_EVERY_MS;
}

/** "Later" means later, not never: the same version is offered again. */
function shouldOfferUpdate(state, version, now = Date.now()) {
  return state.lastPromptedVersion !== version || elapsed(state.lastPromptedAt, now) >= UPDATE_REMIND_EVERY_MS;
}

/** Write down that the user has actually been asked. */
function recordUpdateOffered(state, version, now = Date.now()) {
  state.lastPromptedVersion = version;
  state.lastPromptedAt = new Date(now).toISOString();
}

function writeHealthReceipt(path, receipt) {
  saveJsonAtomic(path, {
    schemaVersion: 1,
    version: String(receipt.version),
    platform: String(receipt.platform),
    arch: String(receipt.arch),
    bridgeHealthy: receipt.bridgeHealthy === true,
    startupHealthyAt: new Date(receipt.startupHealthyAt || Date.now()).toISOString(),
  });
}

module.exports = {
  DEFAULT_ALLOWED_CHANNELS,
  DEFAULT_MANIFEST_URL,
  advanceManifestHighWater,
  assertArtifactFileVerified,
  recordCheckedManifest,
  recordUpdateOffered,
  shouldOfferUpdate,
  canonicalizeManifest,
  checkForDesktopUpdate,
  checkForReleaseUpdate,
  compareVersions,
  downloadVerifiedArtifact,
  ensurePrivateDownloadDirectory,
  isUpdateCheckDue,
  loadOrCreateUpdateState,
  parseAndVerifyManifest,
  pruneSupersededInstallers,
  saveUpdateState,
  writeHealthReceipt,
};
