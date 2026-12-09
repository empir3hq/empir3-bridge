import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyBridgeWebSocket, isBridgeOwnerSurfaceUrl, isTrustedLocalBridgeOrigin, isTrustedLocalBridgeHost, localBridgeRequestRefusal, isLoopbackBindHost, isLoopbackRemoteAddress, redactLocalBridgeUrl, LOCAL_BRIDGE_PUBLIC_API_PATHS, LOCAL_CREDENTIAL_REQUIRED, LOCAL_BRIDGE_LAB_PATHS, LOCAL_BRIDGE_LAB_HOST } from '../src/browser-surface-security.mjs';
import { BRIDGE_AGENT_HARNESS_PATHS, classifyBridgeSurfaceUrl } from '../src/browser-navigation-policy.mjs';

const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('DNS rebinding and malformed authorities are rejected even with a nonce', () => {
  for (const host of ['evil.example:3006', 'localhost.evil.example:3006', 'localhost:3007', '127.0.0.2:3006', 'localhost:3006@evil.example', 'localhost:3006/path', '', undefined]) {
    assert.equal(isTrustedLocalBridgeHost(host, 3006), false);
    assert.equal(localBridgeRequestRefusal({ headers: { host }, port: 3006, hasNonce: true }), 'Untrusted Bridge host');
  }
  for (const host of ['localhost:3006', '127.0.0.1:3006', '[::1]:3006']) assert.equal(isTrustedLocalBridgeHost(host, 3006), true);
});

test('identity and other read routes reject cross-origin browser fetches', () => {
  const headers = { host: 'localhost:3006' };
  const pathname = '/api/identity';
  assert.equal(localBridgeRequestRefusal({ headers, port: 3006, pathname, hasNonce: true }), null);
  assert.ok(localBridgeRequestRefusal({ headers: { ...headers, origin: 'https://evil.example' }, port: 3006, pathname, hasNonce: true }));
  assert.ok(localBridgeRequestRefusal({ headers: { ...headers, 'sec-fetch-site': 'cross-site' }, port: 3006, pathname, hasNonce: true }));
  assert.ok(localBridgeRequestRefusal({ headers: { ...headers, origin: 'null' }, port: 3006, pathname, hasNonce: true }));
  assert.equal(localBridgeRequestRefusal({ headers: { ...headers, origin: 'http://localhost:3006' }, method: 'POST', port: 3006, pathname: '/api/settings/state', hasSession: true }), null);
  assert.equal(localBridgeRequestRefusal({ headers: { ...headers, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }, port: 3006, pathname: '/welcome' }), null);
});

// bridge-mcp-control-2, bridge-server-1-3, -5-4, -6-3, -8-1: loopback is shared
// by every OS account and process, so "no browser headers" is not ownership.
test('a native request without the Bridge token is refused', () => {
  const headers = { host: 'localhost:3006' };
  for (const [method, pathname] of [['POST', '/api/settings/state'], ['POST', '/api/command'], ['GET', '/api/identity'], ['GET', '/api/screenshot'], ['GET', '/api/chat'], ['POST', '/api/install/empir3-pair'], ['POST', '/api/install/sign-out'], ['POST', '/api/account-profile/recovery'], ['GET', '/api/tray/commands'], ['POST', '/api/shutdown'], ['GET', '/api/relay-status']]) {
    assert.equal(localBridgeRequestRefusal({ headers, method, port: 3006, pathname }), LOCAL_CREDENTIAL_REQUIRED, `${method} ${pathname}`);
    assert.equal(localBridgeRequestRefusal({ headers, method, port: 3006, pathname, hasNonce: true }), null, `${method} ${pathname} with the token`);
  }
});

test('a forged trusted Origin alone is refused; the console needs its session cookie', () => {
  const headers = { host: 'localhost:3006', origin: 'http://localhost:3006' };
  assert.equal(localBridgeRequestRefusal({ headers, method: 'POST', port: 3006, pathname: '/api/settings/state' }), LOCAL_CREDENTIAL_REQUIRED);
  assert.equal(localBridgeRequestRefusal({ headers, method: 'POST', port: 3006, pathname: '/api/settings/state', hasSession: true }), null);
  // A session cookie only counts on the console's own origin, never cross-site.
  assert.equal(localBridgeRequestRefusal({ headers: { host: 'localhost:3006' }, method: 'GET', port: 3006, pathname: '/api/tray/commands', hasSession: true }), LOCAL_CREDENTIAL_REQUIRED);
  assert.equal(localBridgeRequestRefusal({ headers: { host: 'localhost:3006', 'sec-fetch-site': 'same-origin' }, method: 'GET', port: 3006, pathname: '/api/settings/state', hasSession: true }), null);
});

test('only liveness and the locked page shells are served without a credential', () => {
  const headers = { host: 'localhost:3006' };
  for (const pathname of LOCAL_BRIDGE_PUBLIC_API_PATHS) assert.equal(localBridgeRequestRefusal({ headers, port: 3006, pathname }), null, pathname);
  assert.deepEqual([...LOCAL_BRIDGE_PUBLIC_API_PATHS].sort(), ['/api/health', '/api/status']);
  for (const pathname of ['/', '/welcome', '/console', '/dashboard']) assert.equal(localBridgeRequestRefusal({ headers, port: 3006, pathname }), null, pathname);
  assert.equal(localBridgeRequestRefusal({ headers, method: 'POST', port: 3006, pathname: '/api/health' }), LOCAL_CREDENTIAL_REQUIRED);
  assert.equal(localBridgeRequestRefusal({ headers, port: 3006, pathname: '/', websocket: true }), LOCAL_CREDENTIAL_REQUIRED, 'a socket upgrade never uses the page exemption');
});

// bridge-server-6-6, -7-2, -5-3: a leaked token must never authorize a page.
test('a valid nonce never admits a foreign browser origin', () => {
  const host = 'localhost:3006';
  for (const request of [
    { headers: { host, origin: 'https://evil.example' }, method: 'POST' },
    { headers: { host, origin: 'https://evil.example', 'access-control-request-headers': 'x-empir3-nonce' }, method: 'OPTIONS' },
    { headers: { host, 'sec-fetch-site': 'cross-site' }, method: 'POST' },
    { headers: { host, origin: 'http://localhost:3007' }, method: 'POST' },
  ]) assert.equal(localBridgeRequestRefusal({ ...request, port: 3006, pathname: '/api/settings/state', hasNonce: true, hasSession: true }), 'Untrusted browser request', JSON.stringify(request));
  assert.equal(localBridgeRequestRefusal({ headers: { host, origin: 'http://localhost:3006' }, method: 'POST', port: 3006, pathname: '/api/settings/state', hasSession: true }), null);
  assert.equal(localBridgeRequestRefusal({ headers: { host }, method: 'POST', port: 3006, pathname: '/api/settings/state', hasNonce: true }), null);
});

// bridge-server-5-6: no state-changing GET is reachable by a cross-site navigation.
test('cross-site navigation is exempt only for HTML pages', () => {
  const nav = { host: 'localhost:3006', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
  for (const pathname of ['/', '/welcome', '/console']) assert.equal(localBridgeRequestRefusal({ headers: nav, port: 3006, pathname }), null, pathname);
  for (const pathname of ['/api/tray/commands', '/api/settings/state', '/api/identity', '/api/screenshot', '/api/health']) {
    assert.equal(localBridgeRequestRefusal({ headers: nav, port: 3006, pathname, hasNonce: true, hasSession: true }), 'Untrusted browser request', pathname);
    assert.equal(localBridgeRequestRefusal({ headers: { ...nav, 'sec-fetch-site': 'same-site' }, port: 3006, pathname, hasSession: true }), 'Untrusted browser request', pathname);
    assert.equal(localBridgeRequestRefusal({ headers: { host: 'localhost:3006' }, port: 3006, pathname, hasNonce: true }), null, `${pathname} native with the token`);
    assert.equal(localBridgeRequestRefusal({ headers: { host: 'localhost:3006', 'sec-fetch-site': 'same-origin' }, port: 3006, pathname, hasSession: true }), null, `${pathname} same-origin console`);
  }
  assert.match(server, /localBridgeRequestRefusal\(\{\s*headers: req\.headers, method: req\.method, port: PORT, pathname: url\.pathname,/);
});

// bridge-server-1-8, -8-3: an exposed bind never serves off-box peers without the token.
test('off-box peers need the token on every request; only loopback binds are quiet', () => {
  const headers = { host: 'localhost:3006' };
  for (const pathname of ['/api/health', '/api/status', '/welcome', '/api/command']) {
    assert.equal(localBridgeRequestRefusal({ headers, port: 3006, pathname, loopbackPeer: false }), LOCAL_CREDENTIAL_REQUIRED, pathname);
    assert.equal(localBridgeRequestRefusal({ headers, port: 3006, pathname, loopbackPeer: false, hasSession: true }), LOCAL_CREDENTIAL_REQUIRED, `${pathname} cookie is not enough off-box`);
    assert.equal(localBridgeRequestRefusal({ headers, port: 3006, pathname, loopbackPeer: false, hasNonce: true }), null, `${pathname} with the token`);
  }
  for (const address of ['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopbackRemoteAddress(address), true, address);
  for (const address of ['192.168.1.10', '::ffff:10.255.0.2', '10.255.0.40', '', undefined]) assert.equal(isLoopbackRemoteAddress(address), false, String(address));
  for (const host of ['127.0.0.1', '::1', '[::1]', 'localhost']) assert.equal(isLoopbackBindHost(host), true, host);
  for (const host of ['0.0.0.0', '::', '192.168.1.10', 'example.com']) assert.equal(isLoopbackBindHost(host), false, host);
  assert.match(server, /loopbackPeer: isLoopbackRemoteAddress\(req\.socket\?\.remoteAddress\)/);
});

test('the Bridge nonce never travels in a URL or a CORS grant', () => {
  const bridge = readFileSync(new URL('../src/bridge.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.doesNotMatch(bridge, /bridgeNonce=/);
  const requestNonce = server.match(/function requestNonce\([^)]*\): string \{([\s\S]*?)\n\}/)?.[1] || '';
  assert.ok(requestNonce, 'requestNonce exists');
  assert.doesNotMatch(requestNonce, /searchParams/);
  const applyCors = server.match(/function applyCors\([^)]*\) \{([\s\S]*?)\n\}/)?.[1] || '';
  assert.ok(applyCors, 'applyCors exists');
  assert.doesNotMatch(applyCors, /nonceHeaderRequested|requestHasBridgeNonce|chrome-extension/);
  assert.equal(redactLocalBridgeUrl('http://localhost:3006/welcome?launch=l1.x&pane=clis', [3006]), 'http://localhost:3006/welcome?pane=clis');
  assert.equal(redactLocalBridgeUrl('http://127.0.0.1:3006/welcome?bridgeNonce=old', [3006]), 'http://127.0.0.1:3006/welcome');
  assert.equal(redactLocalBridgeUrl('https://example.com/?launch=keep', [3006]), 'https://example.com/?launch=keep');
});

test('only the exact localhost dashboard origin can claim browser control', () => {
  assert.equal(isTrustedLocalBridgeOrigin('http://localhost:3006', 3006), true);
  assert.equal(isTrustedLocalBridgeOrigin('http://127.0.0.1:3006', 3006), true);
  assert.equal(isTrustedLocalBridgeOrigin('https://localhost:3006', 3006), false);
  assert.equal(isTrustedLocalBridgeOrigin('http://localhost.evil.example:3006', 3006), false);
  assert.equal(isTrustedLocalBridgeOrigin('https://evil.example', 3006), false);
});

test('a malicious page cannot claim cli, control, or retired overlay roles', () => {
  const hostileOrigin = 'https://malicious.example';
  assert.deepEqual(
    classifyBridgeWebSocket({ role: 'cli', origin: hostileOrigin, port: 3006 }),
    { accepted: false, reason: 'browser origins cannot claim the cli role' },
  );
  assert.deepEqual(
    classifyBridgeWebSocket({ role: 'control', origin: hostileOrigin, port: 3006 }),
    { accepted: false, reason: 'control role requires the trusted localhost origin' },
  );
  assert.deepEqual(
    classifyBridgeWebSocket({ role: 'overlay', origin: hostileOrigin, port: 3006 }),
    { accepted: false, reason: 'unsupported browser socket role' },
  );
});

test('native cli needs the token and the dashboard needs its session', () => {
  assert.deepEqual(
    classifyBridgeWebSocket({ role: 'cli', origin: '', port: 3006 }),
    { accepted: false, reason: 'the cli role requires the Bridge token' },
  );
  assert.deepEqual(
    classifyBridgeWebSocket({ role: 'cli', origin: '', port: 3006, hasNonce: true }),
    { accepted: true, role: 'cli' },
  );
  assert.deepEqual(
    classifyBridgeWebSocket({ role: 'control', origin: 'http://localhost:3006', port: 3006 }),
    { accepted: false, reason: 'control role requires a Bridge console session' },
  );
  assert.deepEqual(
    classifyBridgeWebSocket({ role: 'control', origin: 'http://localhost:3006', port: 3006, hasSession: true }),
    { accepted: true, role: 'control' },
  );
  assert.match(server, /verifyClient: \(info, done\) => \{[\s\S]{0,400}websocket: true,[\s\S]{0,200}hasNonce: requestHasBridgeNonce\(info\.req\)/);
});

test('legacy page-world transports are unreachable and receive no broadcasts', () => {
  assert.match(server, /if \(url\.pathname === '\/overlay\.js'\)[\s\S]{0,700}res\.writeHead\(410/);
  assert.match(server, /if \(url\.pathname === '\/api\/overlay-script'[\s\S]{0,500}res\.writeHead\(410/);
  assert.match(server, /window\.empir3BridgeSocket\('ws:\/\/localhost:\$\{PORT\}\?role=control'\)/);

  const broadcast = server.match(/function broadcastToOverlay\(msg: any\) \{([\s\S]*?)\n\}/)?.[1] || '';
  assert.ok(broadcast, 'broadcast function should exist');
  assert.doesNotMatch(broadcast, /pushToCdpOverlay|__empir3_inbox/);

  const injectCurrent = server.match(/async function injectOverlay\([^]*?\n\}/)?.[0] || '';
  const injectAll = server.match(/async function injectOverlayAll\([^]*?\n\}/)?.[0] || '';
  assert.match(injectCurrent, /return retireLegacyPageOverlay\(\)/);
  assert.match(injectAll, /return retireLegacyPageOverlay\(\)/);
  assert.doesNotMatch(injectCurrent + injectAll, /getOverlayScript|getStandaloneOverlayScript|register-auto-inject.*overlayScript/);
});

test('hostile chat markup is rendered as text, never dashboard HTML', () => {
  const addChat = server.match(/function addChatMsg\(msg\) \{([\s\S]*?)\n  \}/)?.[1] || '';
  assert.ok(addChat, 'dashboard chat renderer should exist');
  assert.match(addChat, /body\.textContent = String\(msg\.text \|\| ''\)/);
  assert.doesNotMatch(addChat, /innerHTML|insertAdjacentHTML|document\.write/);
  assert.match(server, /Content-Security-Policy[^\n]+script-src 'nonce-/);

  const hostile = '<img src=x onerror="fetch(\'/api/command\')">';
  assert.equal(String(hostile), hostile, 'the payload remains inert text for textContent');
});

// bridge-server-5-3: which tabs in the agent-driven Chrome are the owner's.
test('owner surface: every page on the console origin, never the 127.0.0.1 lab pages', () => {
  // https on the wrapper port and the other loopback spellings are the owner's
  // too: the same rule the agent navigation policy (classifyBridgeSurfaceUrl) uses.
  const owner = ['http://localhost:3006/', 'http://localhost:3006/console', 'http://localhost:3006/welcome?launch=l1.x', 'http://localhost:3006/desktop-test', 'http://localhost:3006/api/status', 'http://127.0.0.1:3006/console', 'http://[::1]:3006/welcome',
    'https://localhost:3006/', 'http://[::ffff:127.0.0.1]:3006/welcome', 'http://localhost.:3006/console', 'http://[::1]:3006/desktop-test'];
  const notOwner = ['http://127.0.0.1:3006/desktop-test', 'http://127.0.0.1:3006/accuracy-lab', 'http://127.0.0.1:3006/control-lab', 'http://127.0.0.1:3006/control-lab?x=1', 'http://localhost:3106/console', 'https://example.com/', 'about:blank', '', 'not a url'];
  for (const url of owner) assert.equal(isBridgeOwnerSurfaceUrl(url, 3006), true, url);
  for (const url of notOwner) assert.equal(isBridgeOwnerSurfaceUrl(url, 3006), false, url);
  // The CDP bridge's API and DevTools endpoint, when the caller names them.
  for (const url of ['http://127.0.0.1:9867/tabs', 'http://localhost:9222/json']) assert.equal(isBridgeOwnerSurfaceUrl(url, 3006, [9867, 9222]), true, url);

  // b3's owner surface and b4's navigation policy are one rule: one lab list,
  // and the owner surface is exactly the policy's 'console' class plus a lab
  // path on any host other than 127.0.0.1 (where the wrapper only redirects).
  assert.equal(LOCAL_BRIDGE_LAB_PATHS, BRIDGE_AGENT_HARNESS_PATHS);
  for (const url of [...owner, ...notOwner]) {
    const surface = classifyBridgeSurfaceUrl(url, { harnessPorts: [3006] });
    const expected = surface === 'console' || (surface === 'harness' && new URL(url).hostname !== LOCAL_BRIDGE_LAB_HOST);
    assert.equal(isBridgeOwnerSurfaceUrl(url, 3006), expected, url);
  }

  // Agent navigation runs the one policy: the wrapper port is the only port
  // with agent pages (the lab paths), the CDP bridge and DevTools ports have none.
  assert.match(server, /const checked = validateBrowserNavigationUrl\(raw, browserNavigationPolicyOptions\(\)\);/);
  assert.match(server, /return \{ harnessPorts: \[PORT\], protectedPorts: \[EMPIR3_BRIDGE_PORT, CHROME_DEVTOOLS_PORT\] \};/);
  // The tray opens the signed-in console through an owner-only route, in a
  // tab of the console's own (never an agent's tab).
  const start = server.indexOf("if (url.pathname === '/api/browser/open-console' && req.method === 'POST') {");
  const route = server.slice(start, start + 900);
  assert.match(route, /if \(!hasNonce\) \{\s+res\.writeHead\(403/);
  assert.ok(route.indexOf('if (!hasNonce) {') < route.indexOf('await openOwnerConsoleTab(launchUrl);'));
  const tray = readFileSync(new URL('../tray/tray.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(tray, /_bridge_request\(port, '\/api\/browser\/open-console', method='POST', body=\{'path': path\}/);
});
