// Guards for the per-user local credential (theme b3): the token file, the
// identity proof clients check before trusting a listener, the console session
// and launch links, and the places that must never carry the token.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const local = require('../src/local-token.js');
const root = fileURLToPath(new URL('..', import.meta.url));
// Sources are LF in git; a core.autocrlf checkout turns them CRLF on disk.
// The source-shape assertions below are written against LF.
const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const server = read('src/server.ts');

function tempHome() {
  return mkdtempSync(join(tmpdir(), 'empir3-local-token-'));
}

test('the token file is created owner-only, reused, and replaced when weak', () => {
  const home = tempHome();
  try {
    const first = local.ensureLocalToken({ env: {}, home });
    assert.equal(first.created, true);
    assert.match(first.token, /^[0-9a-f]{64}$/, '32 random bytes');
    assert.equal(local.readLocalToken({ env: {}, home }), first.token);
    if (process.platform === 'win32') {
      const acl = execFileSync('icacls', [first.file], { encoding: 'utf8' });
      assert.doesNotMatch(acl, /\(I\)/, 'no inherited ACEs');
      assert.doesNotMatch(acl, /Everyone|BUILTIN\\Users|Authenticated Users/i);
    } else {
      assert.equal(statSync(first.file).mode & 0o777, 0o600, 'nonce file is written 0600');
      assert.equal(statSync(local.localTokenDir(home)).mode & 0o022, 0, 'no one else can replace it');
    }
    const again = local.ensureLocalToken({ env: {}, home });
    assert.equal(again.created, false);
    assert.equal(again.token, first.token, 'a per-user token survives restarts (console sessions do not)');

    // Pre-0.4.14 files held a short per-launch nonce: replaced on upgrade.
    writeFileSync(first.file, '0123456789abcdef');
    const upgraded = local.ensureLocalToken({ env: {}, home });
    assert.equal(upgraded.created, true);
    assert.notEqual(upgraded.token, first.token);

    if (process.platform !== 'win32') {
      chmodSync(upgraded.file, 0o644);
      const repaired = local.ensureLocalToken({ env: {}, home });
      assert.equal(repaired.created, true, 'a token others could read is never reused');
      assert.equal(statSync(repaired.file).mode & 0o777, 0o600);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('an explicit EMPIR3_BRIDGE_NONCE never touches the owner file', () => {
  const home = tempHome();
  try {
    const result = local.ensureLocalToken({ env: { EMPIR3_BRIDGE_NONCE: 'f'.repeat(64) }, home });
    assert.equal(result.source, 'env');
    assert.equal(existsSync(local.localTokenFile(home)), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

const WRAPPER_3006 = { service: 'wrapper', host: '127.0.0.1', port: 3006 };

test('identity proofs name the listener: a proof for another port, service or address is rejected', () => {
  const token = 'a'.repeat(64);
  const challenge = local.newChallenge();
  const proof = local.identityProof(token, challenge, WRAPPER_3006);
  assert.ok(local.verifyIdentityProof(token, challenge, proof, WRAPPER_3006));
  assert.ok(local.verifyIdentityProof(token, challenge, proof, { service: 'wrapper', host: 'localhost', port: '3006' }), 'localhost is dialed as 127.0.0.1');
  assert.ok(local.verifyIdentityProof(token, challenge, local.identityProof(token, challenge, { service: 'wrapper', host: '::ffff:127.0.0.1', port: 3006 }), WRAPPER_3006), 'an IPv4-mapped socket address is the same listener');
  // A squatter on 3006 relaying the challenge to another live Bridge listener:
  assert.equal(local.verifyIdentityProof(token, challenge, local.identityProof(token, challenge, { ...WRAPPER_3006, port: 3106 }), WRAPPER_3006), false, 'a scale sibling proof is rejected for the primary');
  assert.equal(local.verifyIdentityProof(token, challenge, local.identityProof(token, challenge, { service: 'cdp', host: '127.0.0.1', port: 9867 }), WRAPPER_3006), false, 'a CDP bridge proof is rejected by a wrapper client');
  assert.equal(local.verifyIdentityProof(token, challenge, local.identityProof(token, challenge, { service: 'cdp', host: '127.0.0.1', port: 3006 }), WRAPPER_3006), false, 'the service is part of the proof');
  assert.equal(local.verifyIdentityProof(token, challenge, local.identityProof(token, challenge, { ...WRAPPER_3006, host: '::1' }), WRAPPER_3006), false, 'the address family is part of the proof');
  assert.equal(local.verifyIdentityProof('b'.repeat(64), challenge, proof, WRAPPER_3006), false);
  assert.equal(local.verifyIdentityProof(token, local.newChallenge(), proof, WRAPPER_3006), false);
  assert.equal(local.identityProof(token, 'not hex', WRAPPER_3006), '', 'only hex challenges are answered');
  assert.equal(local.identityProof(token, challenge, { service: 'other', host: '127.0.0.1', port: 3006 }), '', 'only known services');
  assert.equal(local.identityProof(token, challenge, undefined), '', 'an unbound proof is never produced');
  assert.ok(!proof.includes(token));
  assert.equal(local.canonicalBridgeBase('http://localhost:3106/'), 'http://127.0.0.1:3106', 'clients dial the IPv4 literal');
  assert.equal(local.canonicalBridgeBase('http://[::1]:3006'), 'http://[::1]:3006');

  const launch = local.mintUiLaunchToken(token);
  assert.ok(local.verifyUiLaunchToken(token, launch));
  assert.equal(local.verifyUiLaunchToken(token, proof), null, 'a proof is not a launch link');
  assert.equal(local.verifyUiLaunchToken(token, launch, { now: Date.now() + local.UI_LAUNCH_STARTUP_TTL_MS + 120_000 }), null, 'launch links expire');
  assert.equal(typeof local.mintUiSession, 'undefined', 'console sessions are never derived from the token');
});

test('console sessions live only in server memory: a restart signs every console out', () => {
  let now = 1_000_000;
  const clock = () => now;
  const store = local.createUiSessionStore({ now: clock });
  const session = store.create();
  assert.match(session.cookie, /^[0-9a-f]{32}\.[0-9a-f]{64}$/);
  assert.match(session.key, /^[0-9a-f]{32}\.[0-9a-f]{64}$/);
  assert.equal(session.cookie.slice(0, 32), session.key.slice(0, 32));
  assert.notEqual(session.cookie, session.key);
  assert.ok(store.page(session.cookie));
  assert.ok(store.api(session.key));
  assert.equal(store.api(session.cookie), false, 'the page cookie (sent to every localhost port) opens no API');
  assert.equal(store.page(session.key), false);
  assert.equal(store.pageCookieForKey(session.cookie), '', 'a page cookie cannot mint itself anything');
  assert.equal(store.pageCookieForKey(session.key), session.cookie);

  const restarted = local.createUiSessionStore({ now: clock });
  assert.equal(restarted.api(session.key), false, 'a session minted before a restart is refused afterwards');
  assert.equal(restarted.page(session.cookie), false);

  now += local.UI_SESSION_IDLE_MS - 1;
  assert.ok(store.api(session.key), 'use renews the idle window');
  now += local.UI_SESSION_IDLE_MS + 1;
  assert.equal(store.api(session.key), false, 'an idle session expires');

  const capped = store.create();
  for (let elapsed = 0; elapsed < local.UI_SESSION_MAX_MS; elapsed += local.UI_SESSION_IDLE_MS / 2) {
    now += local.UI_SESSION_IDLE_MS / 2;
    store.api(capped.key);
  }
  assert.equal(store.api(capped.key), false, 'a session never outlives the hard cap');
  assert.match(local.uiSessionCookieHeader(session.cookie), /HttpOnly; SameSite=Strict/);
  assert.equal(local.sessionKeyFromWebSocketProtocols(`chat, empir3.session.${session.key}`), session.key);
});

test('the server never serves the token: identity, console HTML and panels', () => {
  const identity = server.slice(server.indexOf("if (url.pathname === '/api/identity') {"), server.indexOf("if (url.pathname === '/api/identity') {") + 900);
  assert.ok(identity.length > 100);
  assert.doesNotMatch(identity, /nonce: BRIDGE_NONCE/);
  assert.match(identity, /wrapperIdentityProof\(req, challenge\)/);
  assert.match(server, /function wrapperIdentityProof\(req: IncomingMessage, challenge: string\): string \{\n\s+return identityProof\(BRIDGE_NONCE, challenge, listenerBinding\('wrapper', req\.socket/);
  assert.doesNotMatch(server, /identityProof\(BRIDGE_NONCE, challenge\)/, 'no unbound proof is served');
  const welcome = server.slice(server.indexOf('function getWelcomeHtml('), server.indexOf('function getLegacySettingsHtml('));
  assert.doesNotMatch(welcome, /BRIDGE_NONCE/, 'console HTML does not embed the secret');
  assert.match(welcome, /\$\{controlPanelHtml\(scriptNonce\)\}/);
  const { controlPanelHtml } = require('../src/control-panel.js');
  const panel = controlPanelHtml('scriptnonce');
  assert.doesNotMatch(panel, /X-Empir3-Nonce/);
  assert.match(panel, /<script nonce="scriptnonce">/);
  assert.doesNotMatch(server, /'-Nonce', BRIDGE_NONCE/, 'the token never goes on a command line');
  assert.match(server, /EMPIR3_BRIDGE_NONCE: BRIDGE_NONCE,\n/, 'scale siblings share the owner token');
  assert.doesNotMatch(server, /url\?\.searchParams\.get\('nonce'\)/);
  // Every serverUrl that reaches markup is escaped.
  assert.doesNotMatch(server, /value="\$\{EMPIR3_SERVER\}"|href="\$\{EMPIR3_SERVER\}"/);
  assert.match(server, /data-nav-remove="' \+ escapeAttr\(entry\) \+ '"/);
});

test('every launcher creates the owner-only token and proves listeners before trusting them', () => {
  for (const file of ['src/payload-daemon.ts', 'src/headless-entry.js', 'src/launch.js']) {
    const text = read(file);
    assert.match(text, /ensureLocalToken\(/, file);
    assert.match(text, /verifyIdentityProof\(/, `${file} verifies the bridge before handing it traffic`);
    assert.doesNotMatch(text, /randomBytes\(8\)/, `${file} no longer mints a short nonce`);
    assert.doesNotMatch(text, /nonce=\$\{nonce/, `${file} never logs the token`);
  }
  const stager = read('scripts/stage-bridge-runtime.cjs');
  assert.match(stager, /'local-token\.js'/, 'headless-entry.js can load the helper in packaged runtimes');
});

test('normalizeServer refuses hostnames that are not DNS names or IP literals', () => {
  const { normalizeServer, DEFAULT_EMPIR3_SERVER } = require('../src/empir3-url.js');
  for (const hostile of ['https://x"onmouseover="alert(1)"x="y.com', "https://a'b.com", 'https://a(b).com', 'https://a{b}.com', 'https://user:pw@app.example.test']) {
    assert.equal(normalizeServer(hostile), DEFAULT_EMPIR3_SERVER, hostile);
  }
  for (const [input, expected] of [
    ['https://app.empir3.com', 'https://app.empir3.com'],
    ['localhost:3005', 'http://localhost:3005'],
    ['http://127.0.0.1:3005', 'http://127.0.0.1:3005'],
    ['http://100.64.0.14:3005', 'http://100.64.0.14:3005'],
    ['http://[::1]:3005', 'http://[::1]:3005'],
    ['https://xn--bcher-kva.example', 'https://xn--bcher-kva.example'],
    ['http://my_host.lan', 'http://my_host.lan'],
    ['https://internal-host.corp:8443/base/', 'https://internal-host.corp:8443/base'],
  ]) assert.equal(normalizeServer(input), expected, input);
});

// A listener that answers /api/health but cannot prove it holds the token.
async function impostor(proof, port = 0) {
  const requests = [];
  const listener = createServer((req, res) => {
    requests.push({ url: req.url, token: req.headers['x-empir3-nonce'] || '' });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, engine: 'empir3-bridge', ...(proof ? { proof } : {}) }));
  });
  await new Promise(done => listener.listen(port, '127.0.0.1', done));
  return { requests, url: `http://127.0.0.1:${listener.address().port}`, close: () => new Promise(done => { listener.closeAllConnections?.(); listener.close(done); }) };
}

test('the CLI refuses to send the token or commands when the HMAC challenge fails', { timeout: 60_000 }, async () => {
  const token = '1'.repeat(64);
  for (const proof of ['', '0'.repeat(64)]) {
    const fake = await impostor(proof);
    try {
      // Async spawn: the fake listener lives in this process's event loop.
      const run = await new Promise((done, fail) => {
        const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'navigate', 'https://example.com'], {
          cwd: root, windowsHide: true,
          env: { ...process.env, BRIDGE_URL: fake.url, EMPIR3_BRIDGE_NONCE: token },
        });
        let stderr = '';
        child.stdout.resume(); child.stderr.on('data', b => { stderr += b; });
        child.on('error', fail); child.on('close', status => done({ status, stderr }));
      });
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /could not prove|did not prove/);
      assert.ok(fake.requests.length >= 1);
      assert.ok(fake.requests.every(r => r.url.startsWith('/api/health?challenge=')), JSON.stringify(fake.requests));
      assert.ok(fake.requests.every(r => !r.token), 'the token never left the CLI');
    } finally { await fake.close(); }
  }
});

test('the MCP shim refuses to send the token or commands when the HMAC challenge fails', { timeout: 60_000 }, async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const fake = await impostor('');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, 'node_modules/tsx/dist/cli.mjs'), resolve(root, 'src/mcp-server.ts')],
    cwd: root,
    env: { ...process.env, BRIDGE_URL: fake.url, EMPIR3_BRIDGE_NONCE: '2'.repeat(64) },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'impostor-test', version: '1.0.0' });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: 'browser_navigate', arguments: { url: 'https://example.com' } }).catch(error => ({ isError: true, content: [{ text: String(error?.message || error) }] }));
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /prove/);
    assert.ok(fake.requests.every(r => !r.token), 'the token never left the MCP shim');
    assert.ok(fake.requests.every(r => !r.url.startsWith('/api/command')), JSON.stringify(fake.requests));
  } finally {
    await client.close().catch(() => {});
    await fake.close();
  }
});

test('the tray computes the same listener-bound identity proof as the Bridge', { skip: spawnSync('python', ['--version']).status !== 0 && 'python unavailable' }, () => {
  const tray = read('tray/tray.py');
  const fn = tray.match(/def _identity_proof\(token: str, challenge: str, service: str = 'wrapper', host: str = '127\.0\.0\.1', port: int = 3006\) -> str:\n(?: {4}.*\n)+/)?.[0];
  assert.ok(fn, 'tray proof helper exists');
  const token = '3'.repeat(64), challenge = local.newChallenge();
  const out = spawnSync('python', ['-I', '-c', `import hashlib, hmac\n${fn}\nimport sys\nprint(_identity_proof(sys.argv[1], sys.argv[2], 'wrapper', '127.0.0.1', int(sys.argv[3])))`, token, challenge, '14167'], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout.trim(), local.identityProof(token, challenge, { service: 'wrapper', host: '127.0.0.1', port: 14167 }));
  assert.notEqual(out.stdout.trim(), local.identityProof(token, challenge, { service: 'wrapper', host: '127.0.0.1', port: 14267 }));
  // The tray sends the token only through the verified helper, which proves
  // the listener for its exact port before every request.
  const sends = [...tray.matchAll(/'X-Empir3-Nonce'/g)].length;
  assert.equal(sends, 1, 'one place adds the header');
  assert.match(tray, /def _bridge_request[\s\S]{0,400}_verify_bridge_identity\(port, token, timeout\)[\s\S]{0,200}'X-Empir3-Nonce': token/);
  assert.match(tray, /_identity_proof\(token, challenge, 'wrapper', '127\.0\.0\.1', port\)/);
});

test('the PowerShell helpers refuse a listener without a valid proof, or with a relayed one', { skip: process.platform !== 'win32' && 'Windows only', timeout: 60_000 }, async () => {
  const tree = ts.createSourceFile('server.ts', server, ts.ScriptTarget.Latest, true);
  const declaration = tree.statements.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations]).find(d => d.name.getText(tree) === 'PS_BRIDGE_IDENTITY_FN');
  const fn = vm.runInNewContext(ts.transpileModule(declaration.initializer.getText(tree), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText);
  const token = '4'.repeat(64);
  for (const mode of ['honest', 'wrong', 'relayed']) {
    const listener = createServer((req, res) => {
      const challenge = new URL(req.url, 'http://x').searchParams.get('challenge');
      const port = listener.address().port;
      const proof = mode === 'honest' ? local.identityProof(token, challenge, { service: 'wrapper', host: '127.0.0.1', port })
        : mode === 'relayed' ? local.identityProof(token, challenge, { service: 'wrapper', host: '127.0.0.1', port: port + 100 })
          : '0'.repeat(64);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, proof }));
    });
    await new Promise(done => listener.listen(0, '127.0.0.1', done));
    try {
      const script = `${fn}\ntry { Test-BridgeIdentity 'http://localhost:${listener.address().port}' $env:EMPIR3_BRIDGE_NONCE; 'VERIFIED' } catch { 'REFUSED: ' + $_.Exception.Message }`;
      const out = await new Promise((done, fail) => {
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, EMPIR3_BRIDGE_NONCE: token }, windowsHide: true });
        let text = ''; child.stdout.on('data', b => { text += b; }); child.stderr.on('data', b => { text += b; });
        child.on('error', fail); child.on('close', () => done(text));
      });
      assert.match(out, mode === 'honest' ? /VERIFIED/ : /REFUSED: Another program/, `${mode}: ${out}`);
    } finally { await new Promise(done => listener.close(done)); }
  }
  assert.doesNotMatch(server, /bridgeVerified/, 'the toolbar proves the listener before every request');
});

// A real Bridge-like listener that proves its OWN identity (service, address,
// port) with `token`, and records what it receives.
async function genuine(token, service = 'wrapper', port = 0) {
  const requests = [];
  const listener = createServer((req, res) => {
    requests.push({ url: req.url, token: req.headers['x-empir3-nonce'] || '' });
    const url = new URL(req.url, 'http://x');
    const challenge = url.searchParams.get('challenge') || '';
    res.writeHead(200, { 'content-type': 'application/json' });
    if (challenge) {
      res.end(JSON.stringify({ ok: true, engine: 'empir3-bridge', proof: local.identityProof(token, challenge, local.listenerBinding(service, req.socket)) }));
    } else {
      res.end(JSON.stringify({ ok: true, result: { success: true, url: 'https://example.com/', title: 'Example', verified: true } }));
    }
  });
  await new Promise(done => listener.listen(port, '127.0.0.1', done));
  const actual = listener.address().port;
  return { requests, port: actual, url: `http://127.0.0.1:${actual}`, close: () => new Promise(done => { listener.closeAllConnections?.(); listener.close(done); }) };
}

// A squatter that forwards each challenge to another live listener and returns
// whatever proof that listener produced.
async function relay(targetUrl, targetPath) {
  const requests = [];
  const listener = createServer(async (req, res) => {
    requests.push({ url: req.url, token: req.headers['x-empir3-nonce'] || '' });
    const challenge = new URL(req.url, 'http://x').searchParams.get('challenge') || '';
    const upstream = await (await fetch(`${targetUrl}${targetPath}?challenge=${challenge}`)).json();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, engine: 'empir3-bridge', proof: upstream.proof }));
  });
  await new Promise(done => listener.listen(0, '127.0.0.1', done));
  return { requests, url: `http://127.0.0.1:${listener.address().port}`, close: () => new Promise(done => { listener.closeAllConnections?.(); listener.close(done); }) };
}

test('a proof relayed from another live Bridge listener does not verify', { timeout: 30_000 }, async () => {
  const token = '5'.repeat(64);
  const sibling = await genuine(token, 'wrapper');
  const cdp = await genuine(token, 'cdp');
  try {
    assert.ok((await local.verifyBridgeIdentity(sibling.url, { token, service: 'wrapper' })).ok, 'the honest listener verifies');
    for (const [label, target, path] of [['a scale sibling wrapper', sibling.url, '/api/health'], ['the CDP bridge', cdp.url, '/identity']]) {
      const squatter = await relay(target, path);
      try {
        const result = await local.verifyBridgeIdentity(squatter.url, { token, service: 'wrapper' });
        assert.equal(result.ok, false, `${label} proof relayed to a wrapper client`);
        assert.equal(result.reason, 'wrong-proof');
        assert.ok(squatter.requests.every(r => !r.token));
      } finally { await squatter.close(); }
    }
    const cdpSquatter = await relay(sibling.url, '/api/health');
    try {
      assert.equal((await local.verifyBridgeIdentity(cdpSquatter.url, { token, service: 'cdp' })).ok, false, 'a wrapper proof relayed to a CDP client');
    } finally { await cdpSquatter.close(); }
  } finally { await sibling.close(); await cdp.close(); }
});

test('the MCP shim proves the listener before every request: a swapped listener gets no token', { timeout: 90_000 }, async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const token = '6'.repeat(64);
  const honest = await genuine(token, 'wrapper');
  const port = honest.port;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, 'node_modules/tsx/dist/cli.mjs'), resolve(root, 'src/mcp-server.ts')],
    cwd: root,
    // `localhost` on purpose: the shim must dial the IPv4 literal.
    env: { ...process.env, BRIDGE_URL: `http://localhost:${port}`, EMPIR3_BRIDGE_NONCE: token },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'swap-test', version: '1.0.0' });
  let squatter = null;
  try {
    await client.connect(transport);
    await client.callTool({ name: 'browser_navigate', arguments: { url: 'https://example.com' } }).catch(() => null);
    assert.ok(honest.requests.some(r => r.url.startsWith('/api/command') && r.token === token), JSON.stringify(honest.requests));
    // The daemon restarts (an update) and another program takes the port.
    await honest.close();
    squatter = await impostor('0'.repeat(64), port);
    const result = await client.callTool({ name: 'browser_navigate', arguments: { url: 'https://example.com' } }).catch(error => ({ isError: true, content: [{ text: String(error?.message || error) }] }));
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /prove/);
    assert.ok(squatter.requests.length >= 1, 'the shim asked the new listener to prove itself');
    assert.ok(squatter.requests.every(r => !r.token), 'the replacement listener never received the token');
    assert.ok(squatter.requests.every(r => !r.url.startsWith('/api/command')), JSON.stringify(squatter.requests));
  } finally {
    await client.close().catch(() => {});
    if (squatter) await squatter.close();
  }
});

test('scale sibling probes send the token only to a listener that proved itself on that port', { timeout: 30_000 }, async () => {
  const source = read('scripts/scale.js');
  const start = source.indexOf('function rawGetJson(');
  const end = source.indexOf('async function health(inst) {');
  const context = vm.createContext({ http: require('node:http'), URL, readLocalToken: () => '7'.repeat(64), newChallenge: local.newChallenge, verifyIdentityProof: local.verifyIdentityProof });
  vm.runInContext(`${source.slice(start, end)}\nthis.getJson = getJson;`, context);
  const squatter = await impostor('0'.repeat(64));
  const honest = await genuine('7'.repeat(64), 'wrapper');
  try {
    assert.equal(await context.getJson(`${squatter.url.replace('127.0.0.1', 'localhost')}/api/status`), null, 'an unproven sibling reads as down');
    assert.ok(squatter.requests.every(r => !r.token), JSON.stringify(squatter.requests));
    assert.ok((await context.getJson(`${honest.url}/api/status`))?.ok);
    assert.ok(honest.requests.some(r => r.url === '/api/status' && r.token === '7'.repeat(64)));
  } finally { await squatter.close(); await honest.close(); }
});

test('every remaining token sender proves the listener for that request first', () => {
  const launch = read('src/launch.js');
  const status = launch.slice(launch.indexOf('async function status() {'), launch.indexOf('async function kill() {'));
  assert.ok(status.indexOf("provenGet(`http://${LOOPBACK}:${PW_PORT}/api/health`, 'wrapper'") < status.indexOf("'X-Empir3-Nonce': token"), 'launch.js status proves the wrapper before sending the token');
  assert.doesNotMatch(launch, /http:\/\/localhost:\$\{(BRIDGE_PORT|PW_PORT)\}\/(health|api)/, 'launch.js dials IP literals');
  const bridge = read('src/bridge.ts');
  const proxy = bridge.slice(bridge.indexOf('async function proxyWrapperRequest('), bridge.indexOf('async function handleRequest('));
  assert.ok(proxy.indexOf("verifyBridgeIdentity(`http://127.0.0.1:${WRAPPER_PORT}`, { token: SESSION_TOKEN, service: 'wrapper' })") >= 0);
  assert.ok(proxy.indexOf('verifyBridgeIdentity(') < proxy.indexOf("'X-Empir3-Nonce': SESSION_TOKEN"), 'the CDP proxy proves the wrapper before forwarding the token');
  const mcp = read('src/mcp-server.ts');
  const cli = read('src/cli.ts');
  for (const [name, text] of [['mcp-server', mcp], ['cli', cli]]) {
    assert.doesNotMatch(text, /verifiedBridge(At)?\s*=/, `${name} keeps no cached trust`);
    assert.match(text, /canonicalBridgeBase\(raw\)/, `${name} dials an IP literal`);
  }
  assert.match(mcp, /async function bridgeFetch\(url: string, init: RequestInit\): Promise<Response> \{\n\s+await ensureVerifiedBridge\(\);/);
  const ensureCdp = server.slice(server.indexOf('async function ensureCdpIdentity('), server.indexOf('function ownerSurfaceRefusal('));
  assert.doesNotMatch(ensureCdp, /Verified\) return|cdpIdentityVerified/, 'the wrapper proves the CDP bridge before every call');
  assert.match(ensureCdp, /service: 'cdp'/);
  assert.doesNotMatch(server, /bridgeBaseUrl: `http:\/\/localhost:/, 'the chat loop calls its own listener by IP literal');
  const desktop = read('desktop-shell/src/main.cjs');
  assert.doesNotMatch(desktop, /bridgeIdentityVerified/, 'the desktop shell keeps no cached trust');
  const smoke = read('desktop-shell/src/browser-smoke.cjs');
  assert.match(smoke, /if \(token\) await verify\(\);/);
});

test('the desktop shell proves the Bridge before every request it sends the token in', async () => {
  const source = read('desktop-shell/src/main.cjs');
  const start = source.indexOf('async function bridgeRequest(');
  const end = source.indexOf('\n}\n', start) + 3;
  let proofs = 0;
  const sent = [];
  const context = vm.createContext({
    AbortController, setTimeout, clearTimeout, ports: { wrapper: 54321 }, JSON,
    ensureVerifiedBridge: async () => { proofs += 1; if (proofs > 1) throw Error('Another program is answering on port 54321'); },
    localToken: () => ({ readLocalToken: () => '8'.repeat(64) }),
    fetch: async (url, init) => { sent.push({ url, token: init.headers['X-Empir3-Nonce'] }); return { ok: true, status: 200, json: async () => ({ ok: true }) }; },
  });
  vm.runInContext(`${source.slice(start, end)}\nthis.bridgeRequest = bridgeRequest;`, context);
  await context.bridgeRequest('/api/relay-status');
  await assert.rejects(context.bridgeRequest('/api/relay-status'), /Another program/);
  assert.equal(proofs, 2, 'one proof per request, no cached trust');
  assert.equal(sent.length, 1, 'nothing was sent after the listener changed');
});
