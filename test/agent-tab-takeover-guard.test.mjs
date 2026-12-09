// Only tabs an agent NAVIGATED used to be armed with the CDP bridge's
// navigation guard, and only those were drift-checked. A tab an agent took
// over with browser_tab_focus control (left by the person on a public page)
// was never armed, and every agent tab lost its guard when the CDP bridge
// restarted. The agent could then click a link or set location to a LAN or
// metadata address and read the result. These tests run the real wrapper
// gate and the real browser_tab_focus handler from src/server.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { classifyBridgeSurfaceUrl, validateBrowserNavigationUrl, BRIDGE_CONSOLE_PROTECTED_MESSAGE } from '../src/browser-navigation-policy.mjs';
import { createBrowserTabIdentityGuard } from '../src/browser-tab-identity.js';
import { findTabTarget, waitForActivation } from '../src/tab-activation.js';
import { redactLocalBridgeUrl } from '../src/browser-surface-security.mjs';

const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');

const GATE = ['agentConsoleDevOverride', 'bridgeSurfacePorts', 'browserNavigationPolicyOptions', 'navigationGuardBody',
  'isBridgeConsoleUrl', 'bridgeConsoleRefusal', 'agentTabUrlRefused', 'agentTabNavigationBlocked', 'isAgentAssociatedTab',
  'armAgentTabGuard', 'NEW_TAB_PAGE_URL', 'agentTakeoverGuard', 'rememberAgentGuardedTab', 'agentPageAccessRefusal', 'OWNER_CONSOLE_SOURCES',
  'AGENT_PAGE_ACCESS_TYPES', 'agentPageGate', 'setBrowserTabFocus'];

const CONSOLE = { targetId: 'console', url: 'http://localhost:3006/welcome' };

/** The wrapper gate and tab-focus handler over a stub CDP bridge. `arm`
 *  answers POST /navigation-guard; a successful arm marks the tab guarded,
 *  as the CDP bridge's /tabs then reports. */
function wrapper({ tabs, current, arm = () => ({ ok: true, success: true, armed: true }) }) {
  const calls = [];
  let currentTargetId = current;
  const list = async () => ({ tabs: tabs.map(t => ({ ...t })), currentTargetId });
  const context = vm.createContext({
    classifyBridgeSurfaceUrl, validateBrowserNavigationUrl, BRIDGE_CONSOLE_PROTECTED_MESSAGE, findTabTarget, waitForActivation,
    PORT: 3006, EMPIR3_BRIDGE_PORT: 9867, CHROME_DEVTOOLS_PORT: 9222, process: { env: {} }, Date,
    navigationAllowlistFromSettings: () => [],
    agentControlTarget: null, userFocusTarget: null,
    agentGuardedTabIds: new Set(), agentTabs: new Map(), browserTabIdentity: createBrowserTabIdentityGuard(),
    listBrowserTabs: list, browserTabState: list, broadcastBrowserTabState: async () => {},
    sameTabTarget: (a, b) => !!(a?.targetId && a.targetId === b?.targetId),
    cdpPost: async (path, body) => {
      calls.push([path, body]);
      if (path === '/navigation-guard') {
        const answer = arm(body.targetId);
        if (answer instanceof Error) throw answer;
        if (answer?.armed === true) { const tab = tabs.find(t => t.targetId === body.targetId); if (tab) { tab.guarded = true; delete tab.guardLive; } }
        return answer;
      }
      if (path === '/activate-target') { currentTargetId = body.targetId; return { targetId: body.targetId }; }
      throw new Error(`unexpected CDP call ${path}`);
    },
  });
  load(GATE, context);
  return { context, calls, tabs, current: () => currentTargetId, paths: () => calls.map(([path]) => path) };
}

const tree = ts.createSourceFile('server.ts', server, ts.ScriptTarget.Latest, true);
function load(names, context) {
  const code = names.map(name => {
    const node = tree.statements.find(n => ts.isFunctionDeclaration(n) ? n.name?.text === name : ts.isVariableStatement(n) && n.declarationList.declarations.some(d => d.name.getText(tree) === name));
    assert.ok(node, name);
    return node.getText(tree);
  }).join('\n');
  vm.runInContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  return context;
}

const READS_AND_INPUT = ['text', 'snapshot', 'screenshot', 'click', 'click_ref', 'type', 'press', 'evaluate'];

test('a controlled, unarmed tab at http://10.255.0.5/ cannot be read by an agent', async () => {
  for (const associate of [
    c => c.agentGuardedTabIds.add('taken'),
    c => c.agentTabs.set('koba', { targetId: 'taken', agentName: 'Koba' }),
    c => c.browserTabIdentity.remember('scope', 'taken'),
  ]) {
    const h = wrapper({ tabs: [CONSOLE, { targetId: 'taken', url: 'http://10.255.0.5/' }], current: 'taken' });
    associate(h.context);
    for (const type of READS_AND_INPUT) {
      const refusal = await h.context.agentPageGate({ type }, 'empir3');
      assert.equal(refusal?.code, 'navigation_blocked', type);
      assert.equal(refusal.inputMayHaveOccurred, false);
    }
    const explicit = await h.context.agentPageGate({ type: 'text', target: { surface: 'browser', tabId: 'taken' } }, 'mcp');
    assert.equal(explicit?.code, 'navigation_blocked');
    for (const metadata of ['http://169.254.169.254/latest/meta-data/', 'http://192.168.1.1/', 'file:///C:/Users/u/.ssh/id_rsa']) {
      h.tabs[1].url = metadata;
      assert.equal((await h.context.agentPageGate({ type: 'screenshot' }, 'mcp'))?.code, 'navigation_blocked', metadata);
    }
    assert.equal(h.calls.length, 0, 'refused before anything is armed or driven');
  }
});

test('agent tabs whose guard is missing are armed before an agent reads or drives them; a failed arm refuses', async () => {
  // Taken over, or the CDP bridge restarted: the wrapper still knows the tab is the agent's.
  const h = wrapper({ tabs: [CONSOLE, { targetId: 'agent', url: 'https://example.com/' }], current: 'agent' });
  h.context.agentGuardedTabIds.add('agent');
  assert.equal(await h.context.agentPageGate({ type: 'click' }, 'mcp'), null);
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls)), [['/navigation-guard', { targetId: 'agent', navigationGuard: { allowedOrigins: [], allowBridgeConsole: false } }]]);
  assert.equal(await h.context.agentPageGate({ type: 'text' }, 'mcp'), null);
  assert.equal(h.calls.length, 1, 'armed once; the CDP bridge now reports it guarded');

  // Marked guarded, but its guard session ended: armed again.
  const lapsed = wrapper({ tabs: [{ targetId: 'agent', url: 'https://example.com/', guarded: true, guardLive: false }], current: 'agent' });
  assert.equal(await lapsed.context.agentPageGate({ type: 'type' }, 'empir3'), null);
  assert.deepEqual(lapsed.paths(), ['/navigation-guard']);

  for (const arm of [
    () => ({ ok: false, success: false, armed: false, code: 'navigation_guard_unavailable', error: 'navigation_guard_unavailable: no Fetch' }),
    () => new Error('Empir3 Bridge POST /navigation-guard: 500'),
    () => ({ ok: true, success: true }), // an answer that does not say "armed" is not armed
  ]) {
    const failing = wrapper({ tabs: [{ targetId: 'agent', url: 'https://example.com/' }], current: 'agent', arm });
    failing.context.agentTabs.set('koba', { targetId: 'agent', agentName: 'Koba' });
    const refusal = await failing.context.agentPageGate({ type: 'evaluate' }, 'empir3');
    assert.equal(refusal?.code, 'navigation_guard_unavailable');
    assert.equal(refusal.inputMayHaveOccurred, false);
    assert.match(refusal.error, /browser_tab_open/);
  }
});

test("the person's own tabs are never armed or drift-checked by the agent gate", async () => {
  const h = wrapper({ tabs: [CONSOLE, { targetId: 'dev', url: 'http://localhost:3000/' }, { targetId: 'mail', url: 'https://mail.example/' }], current: 'dev' });
  assert.equal(await h.context.agentPageGate({ type: 'text' }, 'mcp'), null, 'their dev server stays readable');
  assert.equal(await h.context.agentPageGate({ type: 'click', target: { surface: 'browser', tabId: 'mail' } }, 'mcp'), null);
  assert.equal(h.calls.length, 0);
});

test('taking control of a tab arms it before control is claimed', async () => {
  for (const [source, tabAction] of [['mcp', 'control'], ['empir3', 'agent_control'], ['empir3', 'handoff'], ['empir3', undefined]]) {
    const h = wrapper({ tabs: [CONSOLE, { targetId: 'pub', url: 'https://example.com/' }], current: 'console' });
    const result = await h.context.setBrowserTabFocus({ tabAction, target: { surface: 'browser', tabId: 'pub' } }, source);
    assert.equal(result.success, true, `${source} ${tabAction}`);
    assert.equal(result.switched, true);
    assert.deepEqual(h.paths(), ['/navigation-guard', '/activate-target'], `${source} ${tabAction}: armed first`);
    assert.equal(h.calls[0][1].targetId, 'pub');
    assert.equal(h.context.agentGuardedTabIds.has('pub'), true);
    assert.equal(h.context.agentControlTarget.targetId, 'pub');
  }
  // Later drift on the taken-over tab is refused, armed or not.
  const h = wrapper({ tabs: [CONSOLE, { targetId: 'pub', url: 'https://example.com/' }], current: 'console' });
  await h.context.setBrowserTabFocus({ tabAction: 'control', target: { surface: 'browser', tabId: 'pub' } }, 'mcp');
  h.tabs[1].url = 'http://10.255.0.5/';
  h.tabs[1].guarded = false; // e.g. the CDP bridge restarted after the takeover
  assert.equal((await h.context.agentPageGate({ type: 'text' }, 'mcp'))?.code, 'navigation_blocked');
  // A blank new-tab page can be taken over (and is armed) before the agent navigates it.
  const ntp = wrapper({ tabs: [CONSOLE, { targetId: 'ntp', url: 'chrome://newtab/' }], current: 'console' });
  assert.equal((await ntp.context.setBrowserTabFocus({ tabAction: 'control', target: { surface: 'browser', tabId: 'ntp' } }, 'mcp')).success, true);
  assert.deepEqual(ntp.paths(), ['/navigation-guard', '/activate-target']);
});

test('agents may not take over a tab showing a blocked address; the owner may hand over their own private page', async () => {
  for (const url of ['http://192.168.1.1/', 'http://169.254.169.254/', 'file:///C:/Users/u/.ssh/id_rsa', 'chrome://settings/', 'http://localhost:3000/']) {
    const h = wrapper({ tabs: [CONSOLE, { targetId: 'lan', url }], current: 'console' });
    const refused = await h.context.setBrowserTabFocus({ tabAction: 'control', target: { surface: 'browser', tabId: 'lan' } }, 'mcp');
    assert.equal(refused.code, 'navigation_blocked', url);
    assert.equal(refused.switched, false);
    assert.equal(h.calls.length, 0, `${url}: nothing armed or activated`);
    assert.equal(h.context.agentControlTarget, null);
    assert.equal(h.current(), 'console');
  }
  // The person handing over their own dev page from the console: it stays
  // theirs (not armed, not drift-checked), like any tab they opened.
  const owner = wrapper({ tabs: [CONSOLE, { targetId: 'dev', url: 'http://localhost:3000/' }], current: 'console' });
  const handed = await owner.context.setBrowserTabFocus({ tabAction: 'handoff', target: { surface: 'browser', tabId: 'dev' } }, 'local-ui');
  assert.equal(handed.success, true);
  assert.deepEqual(owner.paths(), ['/activate-target']);
  assert.equal(owner.context.agentGuardedTabIds.has('dev'), false);
  assert.equal(await owner.context.agentPageGate({ type: 'text' }, 'mcp'), null);
  // The console itself is still never taken by an agent.
  const consoleTab = wrapper({ tabs: [CONSOLE], current: 'console' });
  assert.equal((await consoleTab.context.setBrowserTabFocus({ tabAction: 'control', target: { surface: 'browser', tabId: 'console' } }, 'mcp')).code, 'bridge_console_protected');
});

test('a takeover whose guard cannot be armed is refused for agents; the owner handoff is then guarded at first use', async () => {
  const unavailable = () => ({ ok: false, success: false, armed: false, code: 'navigation_guard_unavailable', error: 'navigation_guard_unavailable: no Fetch' });
  const h = wrapper({ tabs: [CONSOLE, { targetId: 'pub', url: 'https://example.com/' }], current: 'console', arm: unavailable });
  const refused = await h.context.setBrowserTabFocus({ tabAction: 'control', target: { surface: 'browser', tabId: 'pub' } }, 'empir3');
  assert.equal(refused.code, 'navigation_guard_unavailable');
  assert.deepEqual(h.paths(), ['/navigation-guard'], 'control is not claimed');
  assert.equal(h.context.agentControlTarget, null);

  const owner = wrapper({ tabs: [CONSOLE, { targetId: 'pub', url: 'https://example.com/' }], current: 'console', arm: unavailable });
  assert.equal((await owner.context.setBrowserTabFocus({ tabAction: 'handoff', target: { surface: 'browser', tabId: 'pub' } }, 'local-ui')).success, true);
  assert.equal(owner.context.agentGuardedTabIds.has('pub'), true);
  assert.equal((await owner.context.agentPageGate({ type: 'click' }, 'mcp'))?.code, 'navigation_guard_unavailable', 'the agent never drives it unguarded');
});

test('a tab the CDP bridge reported guarded is armed again after the CDP bridge restarts', async () => {
  // An MCP agent's tab_open/navigate tab is in no relay list; the wrapper
  // remembers it the moment the CDP bridge reports it guarded.
  let response = { tabs: [{ id: 'mcp-tab', url: 'https://example.com/', type: 'page', active: true, guarded: true, guardLive: true },
    { id: 'mine', url: 'http://localhost:3000/', type: 'page' }], currentTargetId: 'mcp-tab' };
  // tabTargetFromRaw also strips console launch links from tab URLs (b3).
  const lister = load(['redactBridgeOwnUrl', 'tabTargetFromRaw', 'listBrowserTabs', 'rememberAgentGuardedTab'],
    vm.createContext({ Date, agentGuardedTabIds: new Set(), cdpGet: async () => response, redactLocalBridgeUrl, PORT: 3006, EMPIR3_BRIDGE_PORT: 9867 }));
  const listed = await lister.listBrowserTabs();
  assert.equal(listed.tabs[0].guarded, true);
  assert.equal(listed.tabs[0].guardLive, undefined);
  assert.deepEqual([...lister.agentGuardedTabIds], ['mcp-tab'], 'the person\'s own tab is not remembered');
  response.tabs[0].guardLive = false;
  assert.equal((await lister.listBrowserTabs()).tabs[0].guardLive, false, 'a guard whose session ended is reported');

  // The CDP bridge restarted: /tabs no longer says guarded. The gate arms it first.
  const h = wrapper({ tabs: [{ targetId: 'mcp-tab', url: 'https://example.com/' }], current: 'mcp-tab' });
  for (const id of lister.agentGuardedTabIds) h.context.agentGuardedTabIds.add(id);
  assert.equal(await h.context.agentPageGate({ type: 'click' }, 'mcp'), null);
  assert.deepEqual(h.paths(), ['/navigation-guard']);
  const restarted = wrapper({ tabs: [{ targetId: 'mcp-tab', url: 'http://169.254.169.254/latest/meta-data/' }], current: 'mcp-tab' });
  restarted.context.agentGuardedTabIds.add('mcp-tab');
  assert.equal((await restarted.context.agentPageGate({ type: 'text' }, 'mcp'))?.code, 'navigation_blocked');
});

test('wiring: takeover state is pruned with the tabs, and /tabs guard liveness reaches the gate', () => {
  const prune = server.slice(server.indexOf('function pruneDeadTabTargets('), server.indexOf('async function browserTabState('));
  assert.match(prune, /for \(const id of agentGuardedTabIds\) if \(!tabs\.some\(t => t\.targetId === id\)\) agentGuardedTabIds\.delete\(id\);/);
  assert.match(server, /if \(mapped && t\.guarded === true && t\.guardLive === false\) mapped\.guardLive = false;/);
  const navigate = server.slice(server.indexOf("    case 'navigate': {"), server.indexOf("    case 'click': {"));
  assert.match(navigate, /if \(result\?\.targetId\) rememberAgentGuardedTab\(String\(result\.targetId\)\);/, 'an agent-navigated tab is remembered');
  const focus = server.slice(server.indexOf('async function setBrowserTabFocus('), server.indexOf('const outcome = await waitForActivation'));
  const takeover = focus.indexOf('agentTakeoverGuard(target, source)');
  assert.ok(takeover > 0 && takeover < focus.lastIndexOf("cdpPost('/activate-target'"), 'armed before activation');
  const run = server.slice(server.indexOf('async function runAgentAttributedCommand('), server.indexOf('async function finishAgentDrive('));
  assert.ok(run.indexOf('armAgentTabGuard(entry.targetId)') > 0 && run.indexOf('armAgentTabGuard(entry.targetId)') < run.lastIndexOf("cdpPost('/activate-target'"));
});

test('the owner console opens in a tab of its own, never in a tab an agent drives', async () => {
  const run = async (tabs, associate = () => {}) => {
    const calls = [];
    const context = vm.createContext({
      classifyBridgeSurfaceUrl, PORT: 3006, EMPIR3_BRIDGE_PORT: 9867, CHROME_DEVTOOLS_PORT: 9222,
      agentGuardedTabIds: new Set(), agentTabs: new Map(), browserTabIdentity: createBrowserTabIdentityGuard(),
      listBrowserTabs: async () => ({ tabs, currentTargetId: tabs[0]?.targetId || '' }),
      cdpPost: async (path, body) => { calls.push([path, body]); return path === '/create-tab' ? { targetId: 'new-console' } : { ok: true }; },
    });
    load(['bridgeSurfacePorts', 'isAgentAssociatedTab', 'openOwnerConsoleTab'], context);
    associate(context);
    const opened = await context.openOwnerConsoleTab('http://localhost:3006/welcome?launch=l1.x');
    return { opened, calls };
  };
  const launch = 'http://localhost:3006/welcome?launch=l1.x';
  // The person's own console tab is reused and selected.
  let r = await run([{ targetId: 'work', url: 'https://example.com/' }, { targetId: 'mine', url: 'http://localhost:3006/welcome' }]);
  assert.equal(r.opened, 'mine');
  assert.equal(JSON.stringify(r.calls), JSON.stringify([["/navigate", { url: launch, targetId: "mine" }], ["/activate-target", { targetId: "mine", bringToFront: true }]]));
  // A guarded tab, or any tab an agent is associated with, is never reused,
  // even when it shows a console address; a new tab opens instead.
  for (const associate of [
    () => {},
    c => c.agentGuardedTabIds.add('agent'),
    c => c.agentTabs.set('koba', { targetId: 'agent', agentName: 'Koba' }),
    c => c.browserTabIdentity.remember('scope', 'agent'),
  ]) {
    const guarded = associate.length === 0;
    r = await run([{ targetId: 'agent', url: 'http://localhost:3006/welcome', ...(guarded ? { guarded: true } : {}) }, { targetId: 'work', url: 'https://example.com/' }], associate);
    assert.equal(r.opened, 'new-console');
    assert.equal(JSON.stringify(r.calls), JSON.stringify([["/create-tab", { url: launch }]]), "no navigation guard, no agent tab");
  }
});
