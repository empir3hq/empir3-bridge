/**
 * empir3-url — the shared server/ws URL normalizer (Phase 8 extraction).
 *
 * These helpers were duplicated in pair-claim.ts and server.ts with a
 * "keep in sync" comment; now that three consumers exist (enroll.js is the
 * third) the behavior is pinned here once.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  DEFAULT_EMPIR3_SERVER,
  normalizeServer,
  classifyServer,
  defaultWsUrl,
  normalizeWsUrl,
} = require('../src/empir3-url.js');

test('normalizeServer: bare hosts get https, localhost-ish get http, garbage falls back to production', () => {
  assert.equal(normalizeServer('app.empir3.com'), 'https://app.empir3.com');
  assert.equal(normalizeServer('localhost:3005'), 'http://localhost:3005');
  assert.equal(normalizeServer('127.0.0.1:3005'), 'http://127.0.0.1:3005');
  assert.equal(normalizeServer('https://my.example.com/'), 'https://my.example.com');
  assert.equal(normalizeServer('https://my.example.com/base/'), 'https://my.example.com/base');
  assert.equal(normalizeServer(''), DEFAULT_EMPIR3_SERVER);
  // Only inputs the WHATWG URL parser REJECTS fall back (spaces make an
  // invalid host); merely weird-looking hosts parse and pass through — that
  // is the helper's long-standing behavior, preserved by the extraction.
  assert.equal(normalizeServer('not a url at all'), DEFAULT_EMPIR3_SERVER);
  assert.equal(normalizeServer('https://x.com/?q=1#frag'), 'https://x.com');
});

test('classifyServer: production / local-dev / custom', () => {
  assert.equal(classifyServer('https://app.empir3.com'), 'production');
  assert.equal(classifyServer(undefined), 'production');
  assert.equal(classifyServer('localhost:3005'), 'local-dev');
  assert.equal(classifyServer('http://127.0.0.1:3005'), 'local-dev');
  assert.equal(classifyServer('https://selfhost.example.com'), 'custom');
});

test('defaultWsUrl mirrors the http-ness of the server', () => {
  assert.equal(defaultWsUrl('https://app.empir3.com'), 'wss://app.empir3.com/ws');
  assert.equal(defaultWsUrl('http://localhost:3005'), 'ws://localhost:3005/ws');
});

test('normalizeWsUrl: keeps a good url, replaces /relay and garbage with the default', () => {
  assert.equal(normalizeWsUrl('wss://app.empir3.com/ws', 'https://app.empir3.com'), 'wss://app.empir3.com/ws');
  assert.equal(normalizeWsUrl('wss://app.empir3.com/relay', 'https://app.empir3.com'), 'wss://app.empir3.com/ws');
  assert.equal(normalizeWsUrl('not a url', 'https://app.empir3.com'), 'wss://app.empir3.com/ws');
  assert.equal(normalizeWsUrl(null, 'http://localhost:3005'), 'ws://localhost:3005/ws');
});

// ---- bridge-pairing-sync-6: one transport rule for anything carrying a credential ----
const { isSecureTransportUrl, resolveIssuedUrls, INSECURE_SERVER_MESSAGE } = require('../src/empir3-url.js');

test('isSecureTransportUrl: TLS everywhere, plain http only for loopback', () => {
  for (const ok of ['https://app.empir3.com', 'wss://app.empir3.com/ws', 'http://localhost:3005', 'http://127.0.0.1:3005', 'http://[::1]:3005', 'ws://localhost:3005/ws', 'ws://127.0.0.1:9999']) {
    assert.equal(isSecureTransportUrl(ok), true, ok);
  }
  for (const bad of ['http://192.168.1.5:3005', 'ws://evil.example/ws', 'http://localhost.evil.com', 'http://127.0.0.1.evil.com', 'ftp://app.empir3.com', 'not a url', '', null, 'http://127.0.0.999:3005']) {
    assert.equal(isSecureTransportUrl(bad), false, String(bad));
  }
  assert.match(INSECURE_SERVER_MESSAGE, /https:\/\//);
});

test('resolveIssuedUrls keeps the issuer origin', () => {
  assert.deepEqual(resolveIssuedUrls('https://app.empir3.com', 'https://evil.example', 'wss://evil.example/ws'),
    { serverUrl: 'https://app.empir3.com', wsUrl: 'wss://app.empir3.com/ws', ignored: true });
  // A downgrade from wss to ws on the same host is refused.
  const downgrade = resolveIssuedUrls('https://app.empir3.com', 'https://app.empir3.com', 'ws://app.empir3.com/ws');
  assert.equal(downgrade.serverUrl, 'https://app.empir3.com');
  assert.equal(downgrade.wsUrl, 'wss://app.empir3.com/ws');
  // An unconfigured dev server answering with its LAN address keeps localhost.
  const lan = resolveIssuedUrls('http://localhost:3005', 'http://192.168.1.5:3005', 'ws://192.168.1.5:3005/ws');
  assert.equal(lan.serverUrl, 'http://localhost:3005');
  assert.equal(lan.wsUrl, 'ws://localhost:3005/ws');
  assert.equal(lan.ignored, true);
  // Production's real answer is adopted unchanged.
  assert.deepEqual(resolveIssuedUrls('https://app.empir3.com', 'https://app.empir3.com', 'wss://app.empir3.com/ws'),
    { serverUrl: 'https://app.empir3.com', wsUrl: 'wss://app.empir3.com/ws', ignored: false });
  // Same host, different path or port on TLS is still that issuer.
  assert.equal(resolveIssuedUrls('https://app.empir3.com', undefined, 'wss://app.empir3.com/ws?x=1').wsUrl, 'wss://app.empir3.com/ws?x=1');
  // The dev lane's own answer is adopted.
  assert.deepEqual(resolveIssuedUrls('http://localhost:3005', 'http://localhost:3005', 'ws://localhost:3005/ws'),
    { serverUrl: 'http://localhost:3005', wsUrl: 'ws://localhost:3005/ws', ignored: false });
});
