import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { isTrustedLocalBridgeHost, isLoopbackRemoteAddress, localBridgeRequestRefusal, browserSessionUsable, LOCAL_BRIDGE_LAB_HOST, LOCAL_CREDENTIAL_REQUIRED } from '../src/browser-surface-security.mjs';
const require = createRequire(import.meta.url);
const ts = require('typescript');
const { identityProof, isValidChallenge, listenerBinding, newChallenge, tokensEqual, verifyIdentityProof } = require('../src/local-token.js');
const source = ts.createSourceFile('server.ts', readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const declaration = source.statements.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations]).find(d => d.name.getText(source) === 'httpServer');
assert.ok(declaration && ts.isCallExpression(declaration.initializer));
const callback = declaration.initializer.arguments[0].getText(source);
const js = ts.transpileModule(`const handler = ${callback};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const TOKEN = 'c'.repeat(64);

function loadHandler() {
  const context = vm.createContext({ URL, PORT: 3006, BRIDGE_NONCE: TOKEN, BRIDGE_VERSION: 'test', process: { pid: 4242 },
    isTrustedLocalBridgeHost, localBridgeRequestRefusal, isLoopbackRemoteAddress, browserSessionUsable, LOCAL_CREDENTIAL_REQUIRED,
    isValidChallenge, LOCAL_BRIDGE_LAB_HOST,
    // The real helper: a proof bound to the listener that accepted the socket.
    wrapperIdentityProof: (req, challenge) => identityProof(TOKEN, challenge, listenerBinding('wrapper', req.socket, { host: '127.0.0.1', port: 3006 })),
    requestHasBridgeNonce: req => tokensEqual(req.headers['x-empir3-nonce'], TOKEN),
    requestHasUiSession: () => false,
    requestHasUiPageSession: () => false,
    applyCors: () => {},
    UI_LAUNCH_PATHS: new Set(['/', '/dashboard', '/welcome', '/console']),
    LAB_PAGE_PATHS: new Set(['/desktop-test', '/control-lab', '/accuracy-lab']),
    labPageOrigin: () => 'http://127.0.0.1:3006',
  });
  vm.runInContext(js, context);
  return vm.runInContext('handler', context);
}

async function withServer(fn) {
  const handler = loadHandler();
  const server = createServer((req, res) => { Promise.resolve(handler(req, res)).catch(() => { res.writeHead(500); res.end('fixture failed'); }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const call = (path, headers, method = 'GET') => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path, method, headers }, res => {
      let body = ''; res.on('data', b => { body += b; }); res.on('end', () => resolve({ status: res.statusCode, body, location: res.headers.location, port: server.address().port }));
    });
    req.on('error', reject); req.end();
  });
  try { await fn(call); } finally { await new Promise(resolve => server.close(resolve)); }
}

test('actual wrapper handler refuses hostile Host before identity or CORS is served', async () => {
  await withServer(async get => {
    const rebound = await get('/api/identity', { Host: 'attacker.invalid:3006', 'Sec-Fetch-Site': 'same-origin', 'X-Empir3-Nonce': TOKEN });
    assert.equal(rebound.status, 403);
    assert.ok(!rebound.body.includes(TOKEN));
    const foreign = await get('/api/identity', { Host: 'localhost:3006', Origin: 'https://attacker.invalid', 'X-Empir3-Nonce': TOKEN });
    assert.equal(foreign.status, 403);
  });
});

// bridge-server-5-4 / -8-1 / -6-3: native callers without the token cannot
// read the secret or change anything, and the secret never travels over HTTP.
test('a native caller without the Bridge token cannot change permissions or read the nonce', async () => {
  await withServer(async call => {
    const anonymous = await call('/api/identity', { Host: 'localhost:3006' });
    assert.equal(anonymous.status, 401);
    assert.ok(!anonymous.body.includes(TOKEN));
    const settings = await call('/api/settings/state', { Host: 'localhost:3006', 'Content-Type': 'application/json' }, 'POST');
    assert.equal(settings.status, 401);
    assert.equal(JSON.parse(settings.body).error, LOCAL_CREDENTIAL_REQUIRED);
    const forged = await call('/api/settings/state', { Host: 'localhost:3006', Origin: 'http://localhost:3006' }, 'POST');
    assert.equal(forged.status, 401, 'a forged console Origin is not a credential');

    const owner = await call('/api/identity', { Host: 'localhost:3006', 'X-Empir3-Nonce': TOKEN });
    assert.equal(owner.status, 200);
    assert.ok(!owner.body.includes(TOKEN), 'the token is never returned, even to its holder');
    assert.equal(Object.hasOwn(JSON.parse(owner.body), 'nonce'), false);
  });
});

test('liveness stays public and proves the server identity without revealing the token', async () => {
  await withServer(async call => {
    const challenge = newChallenge();
    const health = await call(`/api/health?challenge=${challenge}`, { Host: 'localhost:3006' });
    assert.equal(health.status, 200);
    const body = JSON.parse(health.body);
    assert.equal(body.engine, 'empir3-bridge');
    // The fixture listens on an ephemeral port: the proof names that port.
    const binding = { service: 'wrapper', host: '127.0.0.1', port: Number(health.port) };
    assert.ok(verifyIdentityProof(TOKEN, challenge, body.proof, binding), 'HMAC challenge round-trip, bound to the listener');
    assert.equal(verifyIdentityProof(TOKEN, challenge, body.proof, { ...binding, port: 3006 }), false, 'a proof from another port never verifies');
    assert.equal(verifyIdentityProof('d'.repeat(64), challenge, body.proof, binding), false);
    assert.ok(!health.body.includes(TOKEN));
  });
});

test('a cross-site navigation cannot drain the tray queue or reach any /api GET', async () => {
  await withServer(async call => {
    for (const path of ['/api/tray/commands', '/api/settings/state?fresh=1']) {
      const response = await call(path, { Host: 'localhost:3006', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' });
      assert.equal(response.status, 403, path);
    }
  });
});

// bridge-server-1-8 / -8-3: if EMPIR3_BRIDGE_HOST exposes the listener, an
// off-box peer is refused without the token even for liveness.
test('off-box peers need the token on every request', async () => {
  const handler = loadHandler();
  for (const [remoteAddress, headers, expected] of [
    ['192.168.1.20', { host: 'localhost:3006' }, 401],
    ['192.168.1.20', { host: 'localhost:3006', origin: 'http://localhost:3006' }, 401],
    ['192.168.1.20', { host: 'localhost:3006', 'x-empir3-nonce': TOKEN }, 200],
    ['::ffff:127.0.0.1', { host: 'localhost:3006' }, 200],
  ]) {
    let status = 0;
    await handler({ headers, method: 'GET', url: '/api/health', socket: { remoteAddress } }, { writeHead: value => { status = value; }, setHeader() {}, end() {} });
    assert.equal(status, expected, `${remoteAddress} ${JSON.stringify(headers)}`);
  }
});

// Lab pages are agent-driven: they are served only on the 127.0.0.1 origin,
// which never holds a console session (bridge-server-5-3 via the Bridge Chrome).
test('lab pages never render on the console origin', async () => {
  await withServer(async call => {
    for (const path of ['/desktop-test', '/accuracy-lab', '/control-lab']) {
      const onConsoleOrigin = await call(path, { Host: 'localhost:3006', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'none' });
      assert.equal(onConsoleOrigin.status, 302, path);
      assert.equal(onConsoleOrigin.location, `http://127.0.0.1:3006${path}`);
    }
  });
});
