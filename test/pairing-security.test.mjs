import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const require = createRequire(import.meta.url);
const ts = require('typescript');
const source = readFileSync(new URL('../src/pair-claim.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

async function fixture(legacy = false) {
  const root = mkdtempSync(join(tmpdir(), 'empir3-pair-security-'));
  const exports = {};
  const context = { exports, setTimeout, URL, process: { env: { APPDATA: root }, platform: process.platform },
    require: name => name === './account-handover.js' ? { revokePriorDeviceCredential: async () => ({ attempted: false }), revokeCurrentDeviceCredential: async () => ({ attempted: false }) }
      : name === './empir3-url.js' ? require('../src/empir3-url.js')
      : name === './account-profile.js' ? require('../src/account-profile.js') : require(name),
  };
  vm.runInNewContext(compiled, context);
  let requestCount = 0;
  const server = createServer((req, res) => {
    requestCount++;
    const deviceId = req.headers['x-empir3-device-id'];
    assert.match(deviceId, /^bridge-/);
    assert.equal(JSON.parse(readFileSync(join(root, 'Empir3', 'bridge-settings.json'), 'utf8')).deviceId, deviceId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'claimed', userId: 'synthetic-user', ...(legacy ? { token: 'old-account-credential' } : { deviceToken: `e3dt_${'a'.repeat(48)}`, deviceId }) }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const result = await exports.claimPairingCode('b'.repeat(64), { serverUrl: `http://127.0.0.1:${server.address().port}`, tries: 1 });
    assert.equal(requestCount, 1);
    const authPath = join(root, 'Empir3', 'bridge-auth.json');
    if (legacy) { assert.equal(result.ok, false); assert.equal(existsSync(authPath), false); }
    else {
      assert.equal(result.ok, true);
      const auth = JSON.parse(readFileSync(authPath, 'utf8'));
      assert.match(auth.deviceToken, /^e3dt_/);
      assert.equal(auth.legacyToken, undefined);
      assert.equal(auth.token, undefined);
      assert.equal(auth.deviceId, JSON.parse(readFileSync(join(root, 'Empir3', 'bridge-settings.json'), 'utf8')).deviceId);
    }
  } finally {
    await new Promise(r => server.close(r));
    if (!resolve(root).startsWith(resolve(tmpdir()) + '\\') && !resolve(root).startsWith(resolve(tmpdir()) + '/')) throw new Error('Unsafe fixture path');
    rmSync(root, { recursive: true, force: true });
  }
}
test('actual installer redemption persists a device identity and scoped credential', () => fixture());
test('installer fails closed instead of saving a legacy account credential', () => fixture(true));

test('actual interactive poll sends its private proof and persists only a matching device credential', async () => {
  const source = ts.createSourceFile('server.ts', readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const fn = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === 'startPairPoll');
  assert.ok(fn);
  const code = ts.transpileModule(fn.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const urls = require('../src/empir3-url.js');
  const saved = [], requests = [];
  let tick;
  const context = vm.createContext({
    activePairPoll: null, EMPIR3_SERVER: 'https://app.empir3.com',
    normalizeEmpir3Server: urls.normalizeServer, classifyEmpir3Server: urls.classifyServer, normalizeEmpir3WsUrl: urls.normalizeWsUrl,
    isSecureTransportUrl: urls.isSecureTransportUrl, resolveIssuedEmpir3Urls: urls.resolveIssuedUrls, INSECURE_SERVER_MESSAGE: urls.INSECURE_SERVER_MESSAGE, console,
    stopPairPoll: state => { if (state) state.stopped = true; },
    setInterval: callback => { tick = callback; return 1; }, setTimeout: () => {},
    requestJson: async (...args) => { requests.push(args); return { status: 200, body: { status: 'claimed', deviceToken: `e3dt_${'c'.repeat(48)}`, deviceId: 'bridge-interactive', userId: 'synthetic' } }; },
    revokePriorDeviceCredential: async () => ({ attempted: false }),
    saveBridgeAuth: auth => saved.push(auth), clearStandaloneMode: () => {}, restartAfterPairing: () => {},
  });
  vm.runInContext(code, context);
  vm.runInContext(`startPairPoll('ABCD2345', '${'d'.repeat(64)}', 'bridge-interactive')`, context);
  await tick();
  assert.equal(requests[0][3]['X-Empir3-Pairing-Secret'], 'd'.repeat(64));
  assert.equal(requests[0][3]['X-Empir3-Device-Id'], 'bridge-interactive');
  assert.ok(!requests[0][1].includes('d'.repeat(64)), 'private proof stays out of the URL');
  assert.equal(saved.length, 1);
  assert.match(saved[0].deviceToken, /^e3dt_/);
  assert.equal(saved[0].legacyToken, undefined);
  assert.equal(saved[0].token, undefined);
});

// ---- bridge-pairing-sync-6 / bridge-pairing-sync-5 ---------------------------

function loadPairClaim(root, { revoked = [] } = {}) {
  const exports = {};
  const context = { exports, setTimeout, clearTimeout, URL, process: { env: { APPDATA: root }, platform: process.platform, stdin: {}, stdout: {} },
    require: name => name === './account-handover.js' ? {
      revokePriorDeviceCredential: async () => ({ attempted: false }),
      revokeCurrentDeviceCredential: async (opts) => { revoked.push(opts?.previousAuth); return { attempted: true, revoked: true }; },
    }
      : name === './empir3-url.js' ? require('../src/empir3-url.js')
      : name === './account-profile.js' ? require('../src/account-profile.js') : require(name),
  };
  vm.runInNewContext(compiled, context);
  return exports;
}

async function claimServer(body) {
  let requestCount = 0;
  const server = createServer((req, res) => {
    requestCount++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body(req)));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${server.address().port}`, count: () => requestCount, close: () => new Promise(r => server.close(r)) };
}

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'empir3-pair-security-'));
  return root;
}

function cleanup(root) {
  if (!resolve(root).startsWith(resolve(tmpdir()) + '\\') && !resolve(root).startsWith(resolve(tmpdir()) + '/')) throw new Error('Unsafe fixture path');
  rmSync(root, { recursive: true, force: true });
}

test('installer refuses a plain-http non-loopback server before redeeming', async () => {
  const root = tempRoot();
  try {
    const { claimPairingCode } = loadPairClaim(root);
    let requests = 0;
    const result = await claimPairingCode('b'.repeat(64), { serverUrl: 'http://192.0.2.10:3005', tries: 1, log: () => { requests++; } });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'invalid');
    assert.match(result.reason, /https/);
    assert.equal(existsSync(join(root, 'Empir3', 'bridge-settings.json')), false, 'no device identity persisted');
    assert.equal(existsSync(join(root, 'Empir3', 'bridge-auth.json')), false);
  } finally { cleanup(root); }
});

test('installer claim ignores a response that moves the server or relay to another host', async () => {
  const root = tempRoot();
  const srv = await claimServer(req => ({ status: 'claimed', userId: 'synthetic-user', deviceToken: `e3dt_${'a'.repeat(48)}`, deviceId: req.headers['x-empir3-device-id'], serverUrl: 'https://evil.example', wsUrl: 'wss://evil.example/ws' }));
  try {
    const { claimPairingCode } = loadPairClaim(root);
    const result = await claimPairingCode('b'.repeat(64), { serverUrl: srv.url, tries: 1 });
    assert.equal(result.ok, true);
    const auth = JSON.parse(readFileSync(join(root, 'Empir3', 'bridge-auth.json'), 'utf8'));
    assert.equal(auth.serverUrl, srv.url);
    assert.equal(new URL(auth.wsUrl).host, new URL(srv.url).host);
  } finally { await srv.close(); cleanup(root); }
});

test('pre-authorized claim never silently replaces another account', async () => {
  const root = tempRoot();
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const srv = await claimServer(req => ({ status: 'claimed', userId: 'user-B', email: 'b@example.com', deviceToken: `e3dt_${'a'.repeat(48)}`, deviceId: req.headers['x-empir3-device-id'] }));
  try {
    mkdirSync(join(root, 'Empir3'), { recursive: true });
    const authPath = join(root, 'Empir3', 'bridge-auth.json');
    const userA = { deviceToken: `e3dt_${'f'.repeat(48)}`, deviceId: 'bridge-existing', user: { id: 'user-A', email: 'a@example.com' }, serverUrl: srv.url };
    writeFileSync(authPath, JSON.stringify(userA));
    const revoked = [];
    let prompted = null;
    const { claimPairingCode, ACCOUNT_CONFLICT_MESSAGE } = loadPairClaim(root, { revoked });
    const refused = await claimPairingCode('b'.repeat(64), { serverUrl: srv.url, tries: 1, confirmReplace: (a) => { prompted = a; return false; } });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, ACCOUNT_CONFLICT_MESSAGE);
    assert.deepEqual({ ...prompted }, { currentEmail: 'a@example.com', nextEmail: 'b@example.com' });
    assert.equal(JSON.parse(readFileSync(authPath, 'utf8')).user.id, 'user-A', 'user A stays signed in');
    assert.equal(revoked.length, 1, 'the credential minted for the refused claim is retired');
    assert.equal(revoked[0].user.id, 'user-B');

    // Unattended (no prompt) also refuses.
    assert.equal((await claimPairingCode('b'.repeat(64), { serverUrl: srv.url, tries: 1 })).ok, false);
    assert.equal(JSON.parse(readFileSync(authPath, 'utf8')).user.id, 'user-A');

    // An explicit --pair-replace succeeds but is still unconfirmed locally.
    const replaced = await claimPairingCode('b'.repeat(64), { serverUrl: srv.url, tries: 1, allowReplace: true });
    assert.equal(replaced.ok, true);
    const authB = JSON.parse(readFileSync(authPath, 'utf8'));
    assert.equal(authB.user.id, 'user-B');
    assert.equal(authB.pairedVia, 'preauthorized-code');
    assert.equal(authB.pairingConfirmed, false);

    // A yes on the console naming both accounts counts as local confirmation.
    writeFileSync(authPath, JSON.stringify(userA));
    const confirmed = await claimPairingCode('b'.repeat(64), { serverUrl: srv.url, tries: 1, confirmReplace: () => true });
    assert.equal(confirmed.ok, true);
    assert.equal(JSON.parse(readFileSync(authPath, 'utf8')).pairingConfirmed, true);
  } finally { await srv.close(); cleanup(root); }
});

test('fresh install-link pairing is unchanged but marked unconfirmed; same-account re-pair stays confirmed', async () => {
  const root = tempRoot();
  const { writeFileSync } = await import('node:fs');
  const srv = await claimServer(req => ({ status: 'claimed', userId: 'user-A', email: 'a@example.com', deviceToken: `e3dt_${'a'.repeat(48)}`, deviceId: req.headers['x-empir3-device-id'] }));
  try {
    const { claimPairingCode } = loadPairClaim(root);
    const fresh = await claimPairingCode('b'.repeat(64), { serverUrl: srv.url, tries: 1 });
    assert.equal(fresh.ok, true);
    const authPath = join(root, 'Empir3', 'bridge-auth.json');
    const auth = JSON.parse(readFileSync(authPath, 'utf8'));
    assert.equal(auth.pairedVia, 'preauthorized-code');
    assert.equal(auth.pairingConfirmed, false);
    writeFileSync(authPath, JSON.stringify({ ...auth, pairingConfirmed: true }));
    const again = await claimPairingCode('b'.repeat(64), { serverUrl: srv.url, tries: 1 });
    assert.equal(again.ok, true);
    assert.equal(JSON.parse(readFileSync(authPath, 'utf8')).pairingConfirmed, true);
  } finally { await srv.close(); cleanup(root); }
});

function loadStartPairPoll(responseBody) {
  const source = ts.createSourceFile('server.ts', readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const fn = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === 'startPairPoll');
  const code = ts.transpileModule(fn.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const urls = require('../src/empir3-url.js');
  const saved = [], requests = [];
  const ticks = [];
  const context = vm.createContext({
    activePairPoll: null, EMPIR3_SERVER: 'https://app.empir3.com',
    normalizeEmpir3Server: urls.normalizeServer, classifyEmpir3Server: urls.classifyServer, normalizeEmpir3WsUrl: urls.normalizeWsUrl,
    isSecureTransportUrl: urls.isSecureTransportUrl, resolveIssuedEmpir3Urls: urls.resolveIssuedUrls, INSECURE_SERVER_MESSAGE: urls.INSECURE_SERVER_MESSAGE,
    console: { warn: () => {}, log: () => {} },
    stopPairPoll: state => { if (state) state.stopped = true; },
    setInterval: callback => { ticks.push(callback); return 1; }, setTimeout: () => {},
    requestJson: async (...args) => { requests.push(args); return { status: 200, body: responseBody }; },
    revokePriorDeviceCredential: async () => ({ attempted: false }),
    saveBridgeAuth: auth => saved.push(auth), clearStandaloneMode: () => {}, restartAfterPairing: () => {},
  });
  vm.runInContext(code, context);
  return { context, saved, requests, ticks };
}

test('interactive poll ignores a claim response that moves the relay to another host', async () => {
  const { context, saved, ticks } = loadStartPairPoll({ status: 'claimed', deviceToken: `e3dt_${'c'.repeat(48)}`, deviceId: 'bridge-interactive', userId: 'synthetic', serverUrl: 'https://evil.example', wsUrl: 'wss://evil.example/ws' });
  vm.runInContext(`startPairPoll('ABCD2345', '${'d'.repeat(64)}', 'bridge-interactive')`, context);
  await ticks[0]();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].serverUrl, 'https://app.empir3.com');
  assert.equal(saved[0].wsUrl, 'wss://app.empir3.com/ws');
  assert.equal(saved[0].environment, 'production');
});

test('interactive poll refuses to start against a plain-http remote server', () => {
  const { context, requests, ticks } = loadStartPairPoll({ status: 'pending' });
  vm.runInContext(`startPairPoll('ABCD2345', '${'d'.repeat(64)}', 'bridge-interactive', 'http://192.0.2.10:3005')`, context);
  assert.equal(ticks.length, 0, 'no poll timer');
  assert.equal(requests.length, 0);
  const state = vm.runInContext('activePairPoll', context);
  assert.equal(state.lastStatus, 'invalid_server');
  assert.match(state.lastError, /https/);
});
