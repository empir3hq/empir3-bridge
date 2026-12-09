/**
 * bridge-pairing-sync-6 — the device token rides the relay WebSocket's
 * Authorization header and the install routes' requests, so neither may use a
 * cleartext non-loopback address. This runs the shipping connectToEmpir3 (cut
 * out of src/server.ts) against a WebSocket stub that records constructions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const urls = require('../src/empir3-url.js');
const serverSource = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const sf = ts.createSourceFile('server.ts', serverSource, ts.ScriptTarget.Latest, true);
const fn = sf.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === 'connectToEmpir3');
const code = ts.transpileModule(fn.getText(sf), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function run(wsUrl) {
  const constructed = [];
  class WebSocketStub {
    static OPEN = 1;
    static CONNECTING = 0;
    constructor(url, options) { constructed.push({ url, options }); this.readyState = 0; }
    on() { return this; }
  }
  const context = vm.createContext({
    empir3RestartRequired: false,
    process: { env: {} },
    currentEmpir3AuthToken: () => `e3dt_${'a'.repeat(48)}`,
    EMPIR3_WS_URL: wsUrl,
    isSecureTransportUrl: urls.isSecureTransportUrl,
    empir3Ws: null,
    empir3ReconnectTimer: null,
    empir3LastCloseReason: '',
    WebSocket: WebSocketStub,
    readBridgeSettings: () => ({ deviceId: 'bridge-test', deviceName: 'test' }),
    hostname: () => 'test',
    createRelayLiveness: () => ({ received() {}, tick() {} }),
    EMPIR3_PONG_TIMEOUT_MS: 1000,
    clearTimeout, setTimeout, encodeURIComponent,
    console: { log() {}, warn() {}, error() {} },
  });
  vm.runInContext(code, context);
  vm.runInContext('connectToEmpir3()', context);
  return { constructed, closeReason: context.empir3LastCloseReason };
}

test('relay refuses to send the device credential to a cleartext remote address', () => {
  const r = run('ws://192.0.2.10/ws');
  assert.equal(r.constructed.length, 0);
  assert.equal(r.closeReason, 'insecure-relay-url');
});

test('relay connects over wss with the bearer header, and to a loopback dev relay', () => {
  const prod = run('wss://app.empir3.com/ws');
  assert.equal(prod.constructed.length, 1);
  assert.match(prod.constructed[0].options.headers.Authorization, /^Bearer e3dt_/);
  // scripts/gh-wire-test.mjs pairs ws://127.0.0.1:<wsPort> with another loopback port.
  assert.equal(run('ws://127.0.0.1:9999').constructed.length, 1);
  assert.equal(run('ws://localhost:3005/ws').constructed.length, 1);
});

function routeBody(pathname) {
  const start = serverSource.indexOf(`url.pathname === '${pathname}' && req.method === 'POST'`);
  assert.ok(start > 0, `${pathname} route present`);
  const end = serverSource.indexOf('\n  if (url.pathname ===', start + 10);
  return serverSource.slice(start, end);
}

test('install sign-in routes check the transport before their first request', () => {
  for (const route of ['/api/install/empir3-pair', '/api/install/empir3-login']) {
    const body = routeBody(route);
    const guard = body.indexOf('isSecureTransportUrl(serverUrl)');
    const firstRequest = body.indexOf('requestJson(');
    assert.ok(guard > 0, `${route} calls isSecureTransportUrl`);
    assert.ok(firstRequest > guard, `${route} refuses before its first requestJson`);
    assert.match(body.slice(guard, firstRequest), /writeHead\(400/);
  }
});
