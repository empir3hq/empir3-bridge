#!/usr/bin/env node
'use strict';

// verify-release-manifest.cjs — print the Bridge version the signed release
// channel currently authorizes, for scripts/self-update.sh.
//
// A git tag on origin proves nothing about who published it. The Windows,
// desktop and headless updaters only install what an Ed25519-signed manifest
// names; this gives Linux git clones the same trust root. It downloads the
// signed manifests, verifies each against a PINNED public key (installed under
// /etc by `self-update.sh install`, never read from the tree being updated),
// and prints the highest version that is a fully-live production release.
// Exit 0 with the version on stdout, or exit 1 with a reason on stderr.
//
// Node built-ins only: this runs before dependencies are installed.
//
//   node scripts/verify-release-manifest.cjs --key /etc/empir3-bridge/update-public-key.json

const { createPublicKey, verify } = require('node:crypto');
const { readFileSync } = require('node:fs');

const DEFAULT_URLS = [
  'https://app.empir3.com/downloads/bridge-version.json',
  'https://app.empir3.com/downloads/bridge-desktop-version.json',
];
const MAX_MANIFEST_BYTES = 1024 * 1024;
const VERSION_RE = /^\d+\.\d+\.\d+$/;

// Byte-identical to build/manifest-canonical.js and the Go stub verifier.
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

function parseAndVerify(bytes, publicKeyHex) {
  let fields;
  try { fields = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { throw new Error('manifest is not valid JSON'); }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('manifest root must be an object');
  const signature = Buffer.from(String(fields.manifestSignature || ''), 'base64');
  if (signature.length !== 64) throw new Error('manifest signature is malformed');
  const rawKey = Buffer.from(String(publicKeyHex || ''), 'hex');
  if (rawKey.length !== 32) throw new Error('pinned update key is malformed');
  const key = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), rawKey]),
    format: 'der',
    type: 'spki',
  });
  if (!verify(null, canonicalizeManifest(fields), key, signature)) throw new Error('manifest signature is invalid');
  return fields;
}

// Fully-live production only: schema 2 (the legacy Windows channel), or schema 3
// that is production, live and at 100%. Held, staged, test and rollback
// manifests never authorize a forward git update.
function authorizedVersion(manifest) {
  const version = String(manifest.version || '');
  if (!VERSION_RE.test(version)) return null;
  if (manifest.schemaVersion === '2') return version;
  if (manifest.schemaVersion === '3'
    && manifest.releaseChannel === 'production'
    && manifest.rolloutState === 'live'
    && manifest.rolloutPercent === '100') return version;
  return null;
}

function compareVersions(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  return 0;
}

function highestAuthorizedVersion(manifestBytesList, publicKeyHex) {
  let best = null;
  const reasons = [];
  for (const bytes of manifestBytesList) {
    try {
      const version = authorizedVersion(parseAndVerify(bytes, publicKeyHex));
      if (!version) { reasons.push('manifest is not a fully-live production release'); continue; }
      if (!best || compareVersions(version, best) > 0) best = version;
    } catch (error) {
      reasons.push(error.message);
    }
  }
  return { version: best, reasons };
}

async function fetchLimited(url) {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_MANIFEST_BYTES) throw new Error(`manifest too large at ${url}`);
  return bytes;
}

function readPinnedKey(path) {
  const trust = JSON.parse(readFileSync(path, 'utf8'));
  const hex = String(trust.publicKeyHex || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`pinned update key at ${path} is malformed`);
  return hex;
}

async function main(argv) {
  const keyIndex = argv.indexOf('--key');
  const keyPath = keyIndex >= 0 ? argv[keyIndex + 1] : '';
  if (!keyPath) throw new Error('--key <pinned public key json> is required');
  const urls = [];
  for (let i = 0; i < argv.length; i += 1) if (argv[i] === '--url') urls.push(argv[i + 1]);
  for (const url of urls) {
    if (!/^https:\/\//.test(String(url))) throw new Error('manifest URLs must be HTTPS');
  }
  const publicKeyHex = readPinnedKey(keyPath);
  const manifests = [];
  const reasons = [];
  for (const url of urls.length ? urls : DEFAULT_URLS) {
    try { manifests.push(await fetchLimited(url)); } catch (error) { reasons.push(error.message); }
  }
  const result = highestAuthorizedVersion(manifests, publicKeyHex);
  if (!result.version) throw new Error(`no signed production release found (${[...reasons, ...result.reasons].join('; ')})`);
  process.stdout.write(`${result.version}\n`);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`[verify-release-manifest] ${error.message}\n`);
    process.exit(1);
  });
}

module.exports = { authorizedVersion, canonicalizeManifest, highestAuthorizedVersion, parseAndVerify };
