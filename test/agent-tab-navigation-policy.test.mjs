// Relay agent open/navigate/show used to create the agent's tab straight from
// the raw URL (cdpPost('/create-tab', { url: params.url })), skipping the
// navigation policy and the PC owner's local Write/Execute switches. These
// tests run the real server.ts routing in a vm with the real URL policy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { transformSync } from 'esbuild';
import { createBrowserTabIdentityGuard } from '../src/browser-tab-identity.js';
import { agentBrowserGateStubs } from './helpers/agent-browser-gate-stubs.mjs';

const source = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');

function harness({ policy = () => null, arm = () => null } = {}) {
  const code = source.slice(source.indexOf('const agentTabs ='), source.indexOf('function parseCdpJson'));
  const tabs = [{ targetId: 'chat', url: 'https://app.empir3.com/chat/test' }];
  const calls = [];
  const policyCalls = [];
  let current = 'chat';
  const context = vm.createContext({
    ...agentBrowserGateStubs(),
    enforceCommandPolicy: (cmd, from) => { policyCalls.push([cmd, from]); return policy(cmd, from); },
    createBrowserTabIdentityGuard,
    sanitizeAgentName: name => name,
    userFocusTarget: null, agentControlTarget: null,
    listBrowserTabs: async () => ({ tabs: [...tabs], currentTargetId: current }),
    broadcastBrowserTabState: async () => {},
    handleAgentBrowserAction: async (action) => { calls.push(['action', action]); return { success: true }; },
    armAgentTabGuard: async (targetId) => { calls.push(['/navigation-guard', { targetId }]); return arm(targetId); },
    cdpPost: async (path, params) => {
      calls.push([path, params]);
      if (path === '/create-tab') { current = `agent-${tabs.length}`; tabs.push({ targetId: current, url: params.url || 'about:blank' }); return { ...tabs.at(-1), url: params.url || 'about:blank' }; }
      return {};
    },
  });
  vm.runInContext(transformSync(code, { loader: 'ts', target: 'node18' }).code + '\nglobalThis.run = runAgentAttributedCommand; globalThis.owned = agentTabs;', context);
  let n = 0;
  return { tabs, calls, policyCalls, context, setCurrent: id => { current = id; },
    run: (action, params = {}) => context.run(`agent-${n++}`, action, { agentName: 'Koba', ...params }) };
}

const BLOCKED = [
  'file:///C:/Users/u/.ssh/id_ed25519',
  'chrome://settings',
  'http://127.0.0.1:8080/',
  'http://[::1]:3006/',
  'http://0.0.0.0/',
  'http://10.255.0.1/',
  'http://192.168.1.1/',
  'http://169.254.169.254/latest/user-data',
  'http://[::ffff:7f00:1]:9222/json',
  'http://localhost:3006/console',
  'http://127.0.0.1:9867/',
  'data:text/html,<h1>x</h1>',
];

test('relay agent open/navigate/show refuses file, chrome, loopback, LAN, metadata and console URLs before creating a tab', async () => {
  const h = harness();
  for (const url of BLOCKED) {
    for (const action of ['open', 'navigate', 'show']) {
      const result = await h.run(action, { url });
      assert.equal(result.success, false, `${action} ${url}`);
      assert.match(result.code, /^(navigation_blocked|bridge_console_protected)$/, `${action} ${url}`);
      assert.equal(result.inputMayHaveOccurred, false);
    }
  }
  assert.equal(h.calls.filter(([path]) => path === '/create-tab').length, 0);
  assert.equal(h.context.owned.size, 0);
});

test('relay agent open honours the local Write and Execute switches before creating a tab', async () => {
  for (const denied of ['navigate', 'desktop:browse']) {
    const h = harness({ policy: cmd => cmd.type === denied ? { success: false, error: `Permission denied: ${denied}` } : null });
    const result = await h.run('open', { url: 'https://example.com/' });
    assert.equal(result.success, false);
    assert.match(result.error, /Permission denied/);
    assert.equal(h.calls.some(([path]) => path === '/create-tab'), false, denied);
    assert.equal(h.context.owned.size, 0);
  }
  const h = harness();
  await h.run('show', { url: 'https://example.com/' });
  assert.deepEqual(h.policyCalls.map(([cmd, from]) => [cmd.type, cmd.action, from]), [['desktop:browse', 'show', 'empir3'], ['navigate', undefined, 'empir3']]);
});

test('relay agent open still opens public pages and about:blank, and arms the navigation guard', async () => {
  const h = harness();
  const opened = await h.run('open', { url: 'https://example.com/path?q=1' });
  assert.equal(opened.success, true);
  assert.equal(opened.createdTab, true);
  const blank = await h.run('open');
  assert.equal(blank.success, true);
  const creates = h.calls.filter(([path]) => path === '/create-tab').map(([, body]) => body);
  assert.equal(creates[0].url, 'https://example.com/path?q=1');
  assert.equal(creates[1].url, '');
  for (const body of creates) assert.equal(typeof body.navigationGuard, 'object', 'every agent tab is created armed');
  assert.equal(h.context.owned.size, 2);
});

test('a guard block during the first load is returned without recording ownership', async () => {
  const h = harness();
  h.context.cdpPost = async (path, params) => { h.calls.push([path, params]); return { success: false, code: 'navigation_blocked', error: 'navigation_blocked: redirected to 10.255.0.1' }; };
  const result = await h.run('open', { url: 'https://example.com/' });
  assert.equal(result.code, 'navigation_blocked');
  assert.equal(h.context.owned.size, 0);
});

test("an agent's own tab that lost its navigation guard (CDP bridge restart) is armed again before the agent uses it", async () => {
  let armResult = null;
  const h = harness({ arm: () => armResult });
  const opened = await h.context.run('koba', 'open', { agentName: 'Koba', url: 'https://example.com/' });
  assert.equal(opened.success, true);
  // The harness tabs carry no guarded flag, as after the CDP bridge restarts.
  h.setCurrent('chat');
  h.calls.length = 0;
  assert.equal((await h.context.run('koba', 'navigate', { agentName: 'Koba', url: 'https://example.com/next' })).success, true);
  assert.deepEqual(h.calls.map(([path, body]) => path === 'action' ? `action:${body}` : `${path}:${body?.targetId || ''}`),
    [`/navigation-guard:${opened.targetId}`, `/activate-target:${opened.targetId}`, 'action:navigate', `/tab-badge:${opened.targetId}`], 'armed before it is made current and used');

  // A guard that cannot be armed refuses: the agent never drives the tab unguarded.
  armResult = { success: false, verified: false, code: 'navigation_guard_unavailable', inputMayHaveOccurred: false, error: 'navigation_guard_unavailable: no Fetch' };
  h.setCurrent('chat');
  h.calls.length = 0;
  const refused = await h.context.run('koba', 'click_ref', { agentName: 'Koba', ref: 'e1' });
  assert.equal(refused.code, 'navigation_guard_unavailable');
  assert.deepEqual(h.calls.map(([path]) => path), ['/navigation-guard'], 'no activation, no action');

  // A tab the CDP bridge reports guarded (and live) is not re-armed.
  h.tabs.find(t => t.targetId === opened.targetId).guarded = true;
  h.calls.length = 0;
  armResult = null;
  await h.context.run('koba', 'text', { agentName: 'Koba' });
  assert.equal(h.calls.some(([path]) => path === '/navigation-guard'), false);
  // ...unless its guard session has ended.
  h.tabs.find(t => t.targetId === opened.targetId).guardLive = false;
  await h.context.run('koba', 'text', { agentName: 'Koba' });
  assert.equal(h.calls.filter(([path]) => path === '/navigation-guard').length, 1);
});

// handleAgentBrowserAction('show') is shared by the owner's Open Bridge (no URL)
// and relay agents (a URL). Only the agent URL is policed.
function actionHarness({ tabs = [{ targetId: 'work', url: 'https://example.com/' }], current = 'work', policy = () => null } = {}) {
  const actions = source.slice(source.indexOf('async function handleAgentBrowserAction('), source.indexOf('function normalizeDesktopRelayMessage('));
  const helper = source.slice(source.indexOf('async function checkedAgentNavigation('), source.indexOf('async function runAgentAttributedCommand('));
  const calls = [];
  const context = vm.createContext({
    ...agentBrowserGateStubs(),
    enforceCommandPolicy: policy,
    listBrowserTabs: async () => ({ tabs, currentTargetId: current }),
    cdpPost: async (path, params) => { calls.push([path, params]); return { ok: true, url: params?.url || 'http://localhost:3006/welcome' }; },
    BRIDGE_URL: 'http://127.0.0.1:9867', sessionCtx: { pages: [] }, saveSessionContext: () => {}, currentUrl: '', console,
  });
  vm.runInContext(transformSync(helper + actions, { loader: 'ts', target: 'node18' }).code, context);
  return { calls, context };
}

test('agent show refuses a blocked URL and never posts /show; the owner Open Bridge (no URL) still works', async () => {
  for (const url of ['file:///C:/Users/u/.ssh/id_rsa', 'http://127.0.0.1:9222/json', 'http://localhost:3006/console']) {
    const h = actionHarness();
    const result = await h.context.handleAgentBrowserAction('show', { url }, 'empir3');
    assert.equal(result.success, false, url);
    assert.equal(h.calls.some(([path]) => path === '/show'), false, url);
  }
  const owner = actionHarness();
  const shown = await owner.context.handleAgentBrowserAction('show', {});
  assert.equal(shown.success, true);
  assert.deepEqual(JSON.parse(JSON.stringify(owner.calls)), [['/show', { url: '' }]]);
  const agent = actionHarness();
  await agent.context.handleAgentBrowserAction('show', { url: 'https://example.com/' }, 'empir3');
  assert.equal(agent.calls[0][1].url, 'https://example.com/');
  assert.equal(typeof agent.calls[0][1].navigationGuard, 'object');
});

test('agent close of an arbitrary tab takes the tab_close gate and never closes the console', async () => {
  const denied = actionHarness({ policy: cmd => cmd.type === 'tab_close' ? { success: false, error: 'Permission denied: Execute disabled' } : null });
  assert.equal((await denied.context.handleAgentBrowserAction('close', { targetId: 'work' }, 'empir3')).success, false);
  assert.equal(denied.calls.length, 0);
  const console = actionHarness({ tabs: [{ targetId: 'console', url: 'http://localhost:3006/welcome' }], current: 'console' });
  assert.equal((await console.context.handleAgentBrowserAction('close', {}, 'empir3')).code, 'bridge_console_protected');
  assert.equal(console.calls.length, 0);
  const ok = actionHarness();
  await ok.context.handleAgentBrowserAction('close', { targetId: 'work' }, 'empir3');
  assert.deepEqual(ok.calls.map(([path]) => path), ['/close-target']);
});

test('relay open and show map to browser_tab_open (Execute), so the local per-tool switch applies', () => {
  const tree = ts.createSourceFile('server.ts', source, ts.ScriptTarget.Latest, true);
  const names = ['COMMAND_TOOL_MAP', 'TOOL_PERMISSION_REQUIREMENTS', 'BROWSER_READ_ACTIONS', 'BROWSER_WRITE_ACTIONS', 'DESKTOP_READ_ACTIONS', 'parseRelayStyleDesktopCommand', 'commandToolName', 'requiredBridgePermission'];
  const declarations = names.map(name => {
    const node = tree.statements.find(n => ts.isFunctionDeclaration(n) ? n.name?.text === name : ts.isVariableStatement(n) && n.declarationList.declarations.some(d => d.name.getText(tree) === name));
    assert.ok(node, name);
    return node.getText(tree);
  }).join('\n');
  const context = vm.createContext({});
  vm.runInContext(ts.transpileModule(declarations, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText + '\nglobalThis.tool = commandToolName; globalThis.permission = requiredBridgePermission;', context);
  for (const action of ['open', 'show']) {
    for (const type of ['desktop:browse', 'desktop:agent-browser']) {
      assert.equal(context.tool({ type, action }), 'browser_tab_open', `${type} ${action}`);
      assert.equal(context.permission({ type, action }), 'execute', `${type} ${action}`);
    }
  }
  assert.equal(context.permission({ type: 'desktop:browse', action: 'navigate' }), 'write');
  // b5 (bridge-server-4-6): the relay close alias is tab_close under another
  // name, so it needs Execute like tab_close (stricter than the old Read gate).
  assert.equal(context.permission({ type: 'desktop:browse', action: 'close' }), 'execute', 'relay close needs Execute like tab_close');
});

test('every wrapper navigation that carries an agent URL is policy-checked and arms the navigation guard', () => {
  // Balanced-paren extraction of each cdpPost('/create-tab'|'/navigate'|'/show', ...) call.
  const sites = [];
  for (const match of source.matchAll(/cdpPost\('\/(create-tab|navigate|show)',/g)) {
    let depth = 0, end = match.index + 'cdpPost'.length;
    for (; end < source.length; end++) {
      if (source[end] === '(') depth++;
      else if (source[end] === ')' && --depth === 0) break;
    }
    sites.push({ path: match[1], call: source.slice(match.index, end + 1), before: source.slice(Math.max(0, match.index - 60), match.index) });
  }
  assert.ok(sites.length >= 14, `found ${sites.length} navigation call sites`);
  const ownerConsoleSites = [];
  for (const { path, call, before } of sites) {
    assert.doesNotMatch(call, /\.\.\./, `${call}: agent parameters must never be spread into a navigation body`);
    if (call === "cdpPost('/show', {})") continue; // owner Open Bridge after login, no URL
    // The owner's console launch link (minted by the wrapper for a token
    // holder, never an agent URL): checked separately below.
    if (/^cdpPost\('\/(navigate|create-tab)', \{ url: launchUrl(, targetId: reusable\.targetId)? \}\)$/.test(call)) { ownerConsoleSites.push(call); continue; }
    if (/createTab: async \(url\) =>/.test(before)) continue; // reliability smoke's own data: scratch tab
    if (path === 'show') {
      assert.match(call, /shownUrl \? \{ url: shownUrl, navigationGuard: navigationGuardBody\(\) \} : \{ url: '' \}/, call);
      continue;
    }
    assert.match(call, /navigationGuard:\s*navigationGuardBody\(\)/, `${call} must arm the navigation guard`);
    assert.match(call, /url:\s*(await safeBrowserNavigationUrl\(|checked\.url|safeUrl|'')/, `${call} must post a policy-checked URL`);
  }
  // Owner console launch links are only loaded by openOwnerConsoleTab, which
  // only the token-holder open-console route calls, with a URL the wrapper
  // minted, and never into a tab an agent drives or the guard holds.
  assert.equal(ownerConsoleSites.length, 2, ownerConsoleSites.join(' | '));
  const ownerTab = source.slice(source.indexOf('async function openOwnerConsoleTab('), source.indexOf('/** A URL an agent-guarded tab is showing'));
  assert.ok(ownerConsoleSites.every(call => ownerTab.includes(call)), 'launch links are loaded only in openOwnerConsoleTab');
  assert.match(ownerTab, /!tab\.guarded && !isAgentAssociatedTab\(tab\.targetId\)/);
  assert.deepEqual([...source.matchAll(/openOwnerConsoleTab\(/g)].length, 2, 'declaration plus the one owner route');
  const route = source.slice(source.indexOf("if (url.pathname === '/api/browser/open-console' && req.method === 'POST') {"));
  assert.ok(route.indexOf('if (!hasNonce) {') >= 0 && route.indexOf('if (!hasNonce) {') < route.indexOf('await openOwnerConsoleTab(launchUrl)'), 'token holders only');
  assert.match(route, /const launchUrl = mintUiLaunchUrl\(/);
  // The raw relay URL never reaches the CDP bridge.
  assert.doesNotMatch(source, /cdpPost\('\/create-tab', \{ url: params\?\.url/);
  assert.doesNotMatch(source, /cdpPost\('\/show', \{ url: params\?\.url/);
  // The unreachable desktop:browse:show switch case (which reported a policy
  // refusal as a successful "warning") is gone; one implementation remains.
  assert.doesNotMatch(source, /case 'desktop:browse:show':/);
});
