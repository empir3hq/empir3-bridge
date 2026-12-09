import test from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateNetworkAddress, isLoopbackHost, validateBrowserNavigationUrl, classifyBridgeSurfaceUrl, BRIDGE_AGENT_HARNESS_PATHS } from '../src/browser-navigation-policy.mjs';
import { LOCAL_BRIDGE_LAB_PATHS } from '../src/browser-surface-security.mjs';

const BRIDGE_PORTS = { allowedLocalPorts: [3006], protectedLocalPorts: [9867, 9222] };

test('browser navigation permits public http(s) and the Bridge rehearsal pages only', () => {
  assert.equal(validateBrowserNavigationUrl('https://example.com/path').ok, true);
  assert.equal(validateBrowserNavigationUrl('http://localhost:3006/desktop-test', BRIDGE_PORTS).ok, true);
  assert.equal(validateBrowserNavigationUrl('about:blank').ok, true);
});

test('agent navigation refuses the Bridge console and its local API on every loopback alias', () => {
  for (const url of [
    'http://localhost:3006/', 'http://localhost:3006/console', 'http://localhost:3006/welcome', 'http://localhost:3006/settings',
    'http://localhost:3006/api/identity', 'http://localhost:3006/api/settings/state', 'http://localhost:3006/api/log/tail',
    'http://127.0.0.1:3006/console', 'http://[::1]:3006/api/conversations', 'http://127.0.0.2:3006/welcome',
    'http://localhost.:3006/console', 'http://[::ffff:7f00:1]:3006/console', 'http://0.0.0.0:3006/', 'http://bridge.localhost:3006/',
    'http://localhost:3006/desktop-test/', 'https://localhost:3006/desktop-test', 'http://localhost:9867/', 'http://127.0.0.1:9222/json',
  ]) {
    const checked = validateBrowserNavigationUrl(url, BRIDGE_PORTS);
    assert.equal(checked.ok, false, url);
    assert.equal(checked.code, 'bridge_console_protected', url);
  }
  for (const url of ['http://localhost:3006/desktop-test?x=1', 'http://127.0.0.1:3006/accuracy-lab', 'http://[::1]:3006/control-lab']) {
    assert.equal(validateBrowserNavigationUrl(url, BRIDGE_PORTS).ok, true, url);
  }
  // The owner allowlist cannot reopen the console; only the dev override can.
  assert.equal(validateBrowserNavigationUrl('http://localhost:3006/console', { ...BRIDGE_PORTS, allowedOrigins: ['http://localhost:3006'] }).ok, false);
  assert.equal(validateBrowserNavigationUrl('http://localhost:3006/console', { ...BRIDGE_PORTS, allowBridgeConsole: true }).ok, true);
  assert.equal(validateBrowserNavigationUrl('http://localhost:9867/', { ...BRIDGE_PORTS, allowBridgeConsole: true }).ok, false);
});

test('bridge surface classification names console, harness and foreign URLs', () => {
  const ports = { harnessPorts: [3006], protectedPorts: [9867] };
  assert.equal(classifyBridgeSurfaceUrl('http://localhost:3006/welcome?bridgeNonce=x', ports), 'console');
  assert.equal(classifyBridgeSurfaceUrl('http://127.0.0.1:3006/desktop-test', ports), 'harness');
  assert.equal(classifyBridgeSurfaceUrl('http://localhost:9867/desktop-test', ports), 'console');
  assert.equal(classifyBridgeSurfaceUrl('http://localhost:3007/console', ports), null);
  assert.equal(classifyBridgeSurfaceUrl('https://example.com/console', ports), null);
  assert.equal(classifyBridgeSurfaceUrl('not a url', ports), null);
  for (const host of ['localhost', 'LOCALHOST.', 'a.localhost', '127.9.9.9', '0.0.0.0', '[::1]', '::', '[::ffff:7f00:1]', '::ffff:127.0.0.1']) assert.equal(isLoopbackHost(host), true, host);
  for (const host of ['example.com', '10.255.0.1', '[::ffff:808:808]', 'localhost.example.com']) assert.equal(isLoopbackHost(host), false, host);
});

test('IPv4-embedding IPv6 literals are classified by their embedded address', () => {
  for (const url of [
    'http://[::ffff:127.0.0.1]:8080/', 'http://[::ffff:7f00:1]/', 'http://[0:0:0:0:0:ffff:a9fe:a9fe]/latest/meta-data/',
    'http://[::ffff:c0a8:101]/', 'http://[64:ff9b::a00:1]/', 'http://[::7f00:1]/', 'http://[2002:c0a8:101::]/',
    'http://[::ffff:0:a9fe:a9fe]/', 'http://[64:ff9b:1::1]/', 'http://[fec0::1]/', 'http://[ff02::1]/', 'http://[2001::1]/',
  ]) {
    assert.equal(validateBrowserNavigationUrl(url, BRIDGE_PORTS).ok, false, url);
  }
  for (const address of ['::ffff:7f00:1', '64:ff9b::a9fe:a9fe', '::ffff:127.0.0.1', '2002:a00:1::', 'fe80::1%eth0', '::']) {
    assert.equal(isPrivateNetworkAddress(address), true, address);
  }
  for (const address of ['::ffff:808:808', '64:ff9b::808:808', '2606:4700:4700::1111', '2002:808:808::1']) {
    assert.equal(isPrivateNetworkAddress(address), false, address);
  }
  for (const url of ['http://[2606:4700:4700::1111]/', 'http://[::ffff:808:808]/', 'http://[64:ff9b::808:808]/']) {
    assert.equal(validateBrowserNavigationUrl(url, BRIDGE_PORTS).ok, true, url);
  }
});

test('browser navigation blocks active-content, file, credential, and private-network URLs', () => {
  for (const url of [
    'file:///C:/Users/test/.ssh/id_rsa',
    'data:text/html,<script>alert(1)</script>',
    'javascript:alert(1)',
    'http://user:pass@example.com/',
    'http://127.0.0.1:8080/admin',
    'http://10.2.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.1/',
    'http://[::1]:8080/',
    'http://printer.localhost/',
  ]) {
    assert.equal(validateBrowserNavigationUrl(url, { allowedLocalPorts: [3006] }).ok, false, url);
  }
});
test('private and special-use literal addresses are recognized', () => {
  for (const address of ['0.0.0.0', '10.2.3.4', '100.64.0.1', '127.0.0.1', '169.254.1.2', '172.31.0.1', '192.168.2.2', '224.0.0.1', '::1', 'fd00::1', 'fe80::1']) {
    assert.equal(isPrivateNetworkAddress(address), true, address);
  }
  for (const address of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) {
    assert.equal(isPrivateNetworkAddress(address), false, address);
  }
});

// bridge-server-5-3: the Bridge-controlled Chrome is agent-driven, so agents
// may open the lab pages on the Bridge port but never the owner's console,
// and no allowlist entry re-opens it. The lab list is the surface module's
// LOCAL_BRIDGE_LAB_PATHS (the wrapper serves and redirects exactly these).
test('agents can open the lab pages but never the Bridge console', () => {
  const policy = { ...BRIDGE_PORTS, allowedOrigins: ['http://localhost:3006', 'http://127.0.0.1:3006', 'http://127.0.0.1:9867'] };
  assert.equal(LOCAL_BRIDGE_LAB_PATHS, BRIDGE_AGENT_HARNESS_PATHS);
  for (const path of LOCAL_BRIDGE_LAB_PATHS) {
    for (const url of [`http://localhost:3006${path}`, `http://127.0.0.1:3006${path}`, `http://127.0.0.1:3006${path}?x=1`]) {
      assert.equal(validateBrowserNavigationUrl(url, policy).ok, true, url);
    }
  }
  for (const url of ['http://localhost:3006/', 'http://localhost:3006/console', 'http://127.0.0.1:3006/welcome?pane=permissions', 'http://[::1]:3006/dashboard', 'http://localhost:3006/api/settings/state', 'http://localhost:3006/api/videos/x', 'http://127.0.0.1:9867/tabs', 'https://127.0.0.1:3006/desktop-test']) {
    const checked = validateBrowserNavigationUrl(url, policy);
    assert.equal(checked.ok, false, url);
    assert.equal(checked.code, 'bridge_console_protected', url);
    assert.match(checked.error, /agents cannot open/, url);
  }
});
