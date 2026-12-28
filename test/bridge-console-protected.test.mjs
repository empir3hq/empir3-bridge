// The Bridge console (http://localhost:3006 and every other path on a loopback
// alias of a Bridge port) trusts its own Origin as the person at this PC.
// Agents used to be able to navigate there, click the permission switches and
// run script as the owner. These tests run the real wrapper gate, the real
// control-services guard and the CDP bridge's dispatch-time check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';
import { classifyBridgeSurfaceUrl, validateBrowserNavigationUrl, BRIDGE_CONSOLE_PROTECTED_MESSAGE } from '../src/browser-navigation-policy.mjs';
import { localBridgeRequestRefusal } from '../src/browser-surface-security.mjs';

const require_ = createRequire(import.meta.url);
const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
const bridge = readFileSync(new URL('../src/bridge.ts', import.meta.url), 'utf8');

function extract(source, names, context) {
  const tree = ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true);
  const code = names.map(name => {
    const node = tree.statements.find(n => ts.isFunctionDeclaration(n) ? n.name?.text === name : ts.isVariableStatement(n) && n.declarationList.declarations.some(d => d.name.getText(tree) === name));
    assert.ok(node, name);
    return node.getText(tree);
  }).join('\n');
  vm.runInContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  return context;
}

const CONSOLE = { targetId: 'console', url: 'http://localhost:3006/welcome?bridgeNonce=abc' };
const WORK = { targetId: 'work', url: 'https://example.com/' };
const HARNESS = { targetId: 'harness', url: 'http://127.0.0.1:3006/desktop-test' };

function wrapperGate({ tabs = [CONSOLE, WORK], current = 'console', env = {} } = {}) {
  const calls = [];
  const context = vm.createContext({
    classifyBridgeSurfaceUrl, validateBrowserNavigationUrl, BRIDGE_CONSOLE_PROTECTED_MESSAGE,
    PORT: 3006, EMPIR3_BRIDGE_PORT: 9867, CHROME_DEVTOOLS_PORT: 9222, process: { env },
    navigationAllowlistFromSettings: () => [],
    agentGuardedTabIds: new Set(), agentTabs: new Map(), browserTabIdentity: { has: () => false },
    listBrowserTabs: async () => { if (tabs === null) throw new Error('bridge down'); return { tabs, currentTargetId: current }; },
    cdpPost: async (path, body) => { calls.push([path, body]); return path === '/navigation-guard' ? { armed: true } : { targetId: 'new-work' }; },
  });
  extract(server, ['agentConsoleDevOverride', 'bridgeSurfacePorts', 'browserNavigationPolicyOptions', 'navigationGuardBody',
    'isBridgeConsoleUrl', 'bridgeConsoleRefusal', 'agentTabUrlRefused', 'agentTabNavigationBlocked', 'isAgentAssociatedTab',
    'armAgentTabGuard', 'rememberAgentGuardedTab', 'agentPageAccessRefusal', 'OWNER_CONSOLE_SOURCES', 'AGENT_PAGE_ACCESS_TYPES', 'agentPageGate', 'ensureAgentWorkTab'], context);
  return { context, calls };
}

const AGENT_SOURCES = ['mcp', 'empir3', 'http', 'direct', 'ws:cli'];
const PAGE_COMMANDS = ['click', 'click_ref', 'click_xy', 'type', 'type_ref', 'press', 'tap', 'swipe', 'scroll', 'highlight',
  'emulate_device', 'upload_file', 'evaluate', 'record_start', 'act_preflight', 'text', 'snapshot', 'screenshot', 'audit_page'];

test('agent input, script and reads are refused on the Bridge console tab', async () => {
  const h = wrapperGate();
  for (const source of AGENT_SOURCES) {
    for (const type of PAGE_COMMANDS) {
      const refusal = await h.context.agentPageGate({ type }, source);
      assert.equal(refusal?.code, 'bridge_console_protected', `${source} ${type}`);
      assert.equal(refusal.inputMayHaveOccurred, false);
      assert.equal(refusal.success, false);
    }
    assert.equal((await h.context.agentPageGate({ type: 'dialog', dialogAction: 'accept' }, source))?.code, 'bridge_console_protected');
    for (const type of ['control_observe', 'control_run', 'control_activate']) {
      assert.equal((await h.context.agentPageGate({ type, target: { surface: 'browser', tabId: 'console' } }, source))?.code, 'bridge_console_protected', type);
    }
  }
  assert.equal(h.calls.length, 0);
});

test('the console gate leaves work tabs, rehearsal pages, desktop targets and the owner console clicks alone', async () => {
  const onWork = wrapperGate({ current: 'work' });
  for (const type of PAGE_COMMANDS) assert.equal(await onWork.context.agentPageGate({ type }, 'mcp'), null, type);
  const onHarness = wrapperGate({ tabs: [CONSOLE, HARNESS], current: 'harness' });
  for (const type of ['click', 'type', 'evaluate', 'snapshot']) assert.equal(await onHarness.context.agentPageGate({ type }, 'mcp'), null, type);
  const onConsole = wrapperGate();
  for (const source of ['local-ui', 'ws:overlay']) assert.equal(await onConsole.context.agentPageGate({ type: 'snapshot' }, source), null, source);
  assert.equal(await onConsole.context.agentPageGate({ type: 'dialog', dialogAction: 'status' }, 'mcp'), null);
  assert.equal(await onConsole.context.agentPageGate({ type: 'control_observe', target: { surface: 'desktop', windowHandle: 7 } }, 'mcp'), null);
  assert.equal(await onConsole.context.agentPageGate({ type: 'navigate' }, 'mcp'), null, 'navigate moves to a work tab instead');
  assert.equal(await onConsole.context.agentPageGate({ type: 'status' }, 'mcp'), null);
});

test('an explicit console target is refused even while a work tab is current', async () => {
  const h = wrapperGate({ current: 'work' });
  const refusal = await h.context.agentPageGate({ type: 'click_ref', ref: 'e1', target: { surface: 'browser', tabId: 'console' } }, 'empir3');
  assert.equal(refusal?.code, 'bridge_console_protected');
});

test('with no current tab the browser would fall back to the console, so agent page access is refused', async () => {
  const none = wrapperGate({ tabs: [CONSOLE], current: '' });
  assert.equal((await none.context.agentPageGate({ type: 'text' }, 'mcp'))?.code, 'bridge_console_protected');
  const stale = wrapperGate({ tabs: [CONSOLE], current: 'closed-agent-tab' });
  assert.equal((await stale.context.agentPageGate({ type: 'evaluate' }, 'mcp'))?.code, 'bridge_console_protected');
  const unknown = wrapperGate({ tabs: null });
  assert.equal((await unknown.context.agentPageGate({ type: 'click' }, 'mcp'))?.code, 'target_missing');
});

test('agent tab that drifted to a private origin cannot be read', async () => {
  const drifted = wrapperGate({ tabs: [CONSOLE, { targetId: 'agent', url: 'http://192.168.1.1/admin', guarded: true }], current: 'agent' });
  const refusal = await drifted.context.agentPageGate({ type: 'text' }, 'empir3');
  assert.equal(refusal?.code, 'navigation_blocked');
  // The person's own tab (never armed) at their dev server stays readable.
  const users = wrapperGate({ tabs: [CONSOLE, { targetId: 'mine', url: 'http://localhost:3000/' }], current: 'mine' });
  assert.equal(await users.context.agentPageGate({ type: 'text' }, 'mcp'), null);
  const blank = wrapperGate({ tabs: [{ targetId: 'agent', url: 'about:blank', guarded: true }], current: 'agent' });
  assert.equal(await blank.context.agentPageGate({ type: 'text' }, 'mcp'), null);
});

test('the dev-only QA override reopens the console, and only through the environment', async () => {
  const h = wrapperGate({ env: { EMPIR3_DEV_ALLOW_AGENT_CONSOLE: '1' } });
  assert.equal(await h.context.agentPageGate({ type: 'click' }, 'mcp'), null);
  const off = wrapperGate({ env: { EMPIR3_DEV_ALLOW_AGENT_CONSOLE: 'true' } });
  assert.equal((await off.context.agentPageGate({ type: 'click' }, 'mcp'))?.code, 'bridge_console_protected');
});

test('the console is never an agent default tab: navigation and playback open a guarded work tab', async () => {
  const onConsole = wrapperGate();
  await onConsole.context.ensureAgentWorkTab();
  assert.equal(onConsole.calls.length, 1);
  assert.equal(onConsole.calls[0][0], '/create-tab');
  assert.equal(onConsole.calls[0][1].url, '');
  assert.equal(typeof onConsole.calls[0][1].navigationGuard, 'object');
  assert.equal(onConsole.context.agentGuardedTabIds.has('new-work'), true, 'remembered, so it is re-armed if the CDP bridge restarts');
  const onWork = wrapperGate({ current: 'work' });
  await onWork.context.ensureAgentWorkTab();
  assert.equal(onWork.calls.length, 0);
  const unknown = wrapperGate({ tabs: null });
  await unknown.context.ensureAgentWorkTab();
  assert.equal(unknown.calls[0][0], '/create-tab');
  // Wiring: the shared gate runs first in executeCommandCore, and navigate /
  // play move off the console instead of replacing it.
  const core = server.slice(server.indexOf('async function executeCommandCore('), server.indexOf("if(cmd.type==='browser_prompts')"));
  assert.match(core, /enforceCommandPolicy\(cmd, source\);\s*if \(policyError\) return policyError;[\s\S]*?agentPageGate\(cmd, source\)/);
  const navigate = server.slice(server.indexOf("    case 'navigate': {"), server.indexOf("    case 'click': {"));
  assert.match(navigate, /else \{\s*await ensureAgentWorkTab\(\);/);
  assert.match(navigate, /if \(explicitTabId\) \{[\s\S]*?if \(isBridgeConsoleUrl\(.*\)\) return bridgeConsoleRefusal\(\);/);
  assert.match(server, /case 'play': \{[\s\S]{0,120}await ensureAgentWorkTab\(\);/);
  assert.match(server, /cdpPost\('\/evaluate', \{ expression, agentInput: !OWNER_CONSOLE_SOURCES\.has\(source\) \}\)/);
});

test('other agent entry points share the console gate', () => {
  const focus = server.slice(server.indexOf('async function setBrowserTabFocus('), server.indexOf('const outcome = await waitForActivation'));
  assert.match(focus, /!OWNER_CONSOLE_SOURCES\.has\(source\) && isBridgeConsoleUrl\(target\.url\)\) return bridgeConsoleRefusal\(\)/);
  const screenshotRoute = server.slice(server.indexOf("if (url.pathname === '/api/screenshot')"), server.indexOf("if (url.pathname.startsWith('/feedback/'))"));
  assert.match(screenshotRoute, /await agentPageAccessRefusal\(\)/);
  const actions = server.slice(server.indexOf('async function handleAgentBrowserAction('), server.indexOf('function normalizeDesktopRelayMessage('));
  assert.match(actions, /case 'screenshot': \{\s*if \(!OWNER_CONSOLE_SOURCES\.has\(source\)\) \{\s*const pageRefusal = await agentPageAccessRefusal\(/);
  assert.match(actions, /case 'audit_page': \{\s*const pageRefusal = OWNER_CONSOLE_SOURCES\.has\(source\) \? null : await agentPageAccessRefusal\(\)/);
  const monitor = server.slice(server.indexOf('const handleMonitorControl = createMonitorControl('), server.indexOf('input: async (surface: string'));
  assert.match(monitor, /if\(surface==='browser'\) \{[\s\S]*?agentPageAccessRefusal\(\)[\s\S]*?cdpPost\('\/monitor\/frame'/);
  assert.match(server, /isLocalBridgeOrigin\(String\(req\.headers\.origin \|\| ''\)\) \? 'local-ui' : 'http'/);
  assert.match(server, /isProtectedTab:isBridgeConsoleUrl/);
});

test('rehearsal pages are served sandboxed, so script there cannot act as the owner', () => {
  const csp = server.match(/const AGENT_HARNESS_CSP = '([^']+)'/)?.[1];
  assert.ok(csp, 'AGENT_HARNESS_CSP');
  assert.match(csp, /(^|\s)sandbox(\s|$)/);
  assert.doesNotMatch(csp, /allow-same-origin|allow-popups-to-escape-sandbox|allow-top-navigation/);
  // One header set for every lab page: the sandbox first, then the frame
  // protection (LAB_PAGE_FRAME_HEADERS), in a single CSP header.
  assert.match(server, /const AGENT_HARNESS_PAGE_HEADERS = \{\s+\.\.\.LAB_PAGE_FRAME_HEADERS,\s+'Content-Security-Policy': `\$\{AGENT_HARNESS_CSP\}; \$\{LAB_PAGE_FRAME_HEADERS\['Content-Security-Policy'\]\}`,\s+\} as const;/);
  for (const path of ['/desktop-test', '/control-lab', '/accuracy-lab']) {
    const at = server.indexOf(`if (url.pathname === '${path}') {`);
    assert.ok(at > 0, path);
    const route = server.slice(at, server.indexOf('return;', server.indexOf('res.writeHead(200', at)));
    assert.match(route, /res\.writeHead\(200, ?\{ ?'Content-Type': ?'text\/html; charset=utf-8', ?\.\.\.AGENT_HARNESS_PAGE_HEADERS ?\}\)/, path);
    assert.doesNotMatch(route, /'Content-Security-Policy'/, `${path}: no later CSP key replaces the sandbox`);
  }
  // An opaque-origin page's fetches carry Origin: null, which the wrapper refuses.
  assert.equal(localBridgeRequestRefusal({ headers: { host: 'localhost:3006', origin: 'null' }, method: 'POST', port: 3006 }), 'Untrusted browser request');
  assert.equal(localBridgeRequestRefusal({ headers: { host: 'localhost:3006', origin: 'null' }, method: 'GET', port: 3006 }), 'Untrusted browser request');
});

test('the console cannot be framed, like / and /welcome', () => {
  for (const [marker, page] of [["if (url.pathname === '/console') {", 'getWelcomeHtml('], ["if (url.pathname === '/' || url.pathname === '/dashboard') {", 'getDashboardHtml('], ["if (url.pathname === '/welcome') {", 'getSplashHtml(']]) {
    const at = server.indexOf(marker);
    assert.ok(at > 0, marker);
    const route = server.slice(at, server.indexOf(page, at));
    assert.match(route, /frame-ancestors 'none'/, marker);
  }
  const consoleRoute = server.slice(server.indexOf("if (url.pathname === '/console') {"), server.indexOf('res.end(getWelcomeHtml());'));
  assert.match(consoleRoute, /'X-Frame-Options': 'DENY'/);
});

test('control-services refuses agent input on a console tab before any page script runs', async () => {
  const { createControlServices } = require_('../src/control-services.js');
  const executed = [];
  const evaluated = [];
  const services = createControlServices({
    runtime: { check() {} }, policy: () => null, userTarget: () => null, cursor: async () => {},
    tabs: async () => ({ tabs: [{ targetId: 'console', url: 'http://localhost:3006/console' }, { targetId: 'work', url: 'https://example.com/' }], currentTargetId: 'console' }),
    isProtectedTab: url => classifyBridgeSurfaceUrl(url, { harnessPorts: [3006], protectedPorts: [9867] }) === 'console',
    execute: async cmd => { executed.push(cmd); return { success: true }; },
    cdpPost: async (path, body) => { evaluated.push([path, body]); return { ok: true, result: { selector: '#x' } }; },
  });
  const consoleTarget = { surface: 'browser', tabId: 'console' };
  await assert.rejects(services.target(consoleTarget, true), /bridge_console_protected/);
  await services.target(consoleTarget, false); // validation alone is not input
  for (const step of [{ action: 'click', locator: { role: 'button', name: 'Enable all' } }, { action: 'check', value: true, locator: { role: 'checkbox', name: 'Execute' } }]) {
    await assert.rejects(services.act(consoleTarget, step, 'mcp'), /bridge_console_protected/);
  }
  assert.equal(executed.length, 0);
  assert.equal(evaluated.length, 0);
});

test('the CDP bridge re-checks the live tab before agent input and script', async () => {
  // Every input route calls the dispatch-time check before acting.
  const route = (path) => bridge.slice(bridge.indexOf(path), bridge.indexOf(path) + 1400);
  assert.match(route("if (path === '/action') {"), /const kind = body\.kind;[\s\S]{0,200}await refuseBridgeConsoleTarget\(currentTargetId\);[\s\S]*switch \(kind\)/);
  assert.match(route("if (path === '/evaluate') {"), /if \(body\.agentInput === true\) await refuseBridgeConsoleTarget\(currentTargetId\);[\s\S]*cdpEvaluate\(body\.expression\)/);
  assert.match(route("if (path === '/evaluate-on-target') {"), /if \(body\.observeDialogs === true \|\| body\.agentInput === true\) await refuseBridgeConsoleTarget\(targetId\);[\s\S]*evaluateOnTarget/);
  assert.match(route("if (path === '/upload-file') {"), /await refuseBridgeConsoleTarget\(targetId\);[\s\S]*uploadBrowserFiles/);
  assert.match(route("if (path === '/dialog') {"), /await refuseBridgeConsoleTarget\(body\.targetId\);[\s\S]*browserDialogs\.handle/);
  assert.match(route("if (path === '/monitor/frame' || path === '/monitor/input') {"), /if\(path==='\/monitor\/input'\)await refuseBridgeConsoleTarget\(targetId\);[\s\S]*browserMonitorInput/);
  assert.match(route("if(path==='/video-start') {"), /await refuseBridgeConsoleTarget\(targetId\);[\s\S]*browserVideo\.start/);
  assert.match(route("if(path==='/record-start') {"), /isBridgeConsoleTargetUrl\(String\(target\.url\|\|''\)\)\)throw[\s\S]*browserRecorder\.start/);

  const { browserActionFailure } = await import('../src/browser-refusal.ts');
  let pages = [{ id: 'console', type: 'page', url: 'http://[::1]:3006/settings' }, { id: 'work', type: 'page', url: 'https://example.com/' }, { id: 'lab', type: 'page', url: 'http://localhost:3006/accuracy-lab' }];
  const env = {};
  const context = vm.createContext({
    classifyBridgeSurfaceUrl, BRIDGE_CONSOLE_PROTECTED_MESSAGE, browserActionFailure, WRAPPER_PORT: 3006, PORT: 9867, CDP_PORT: 9222, process: { env },
    fetchJSON: async () => { if (!pages) throw new Error('down'); return pages; },
  });
  extract(bridge, ['agentConsoleDevOverride', 'isBridgeConsoleTargetUrl', 'refuseBridgeConsoleTarget'], context);
  await assert.rejects(context.refuseBridgeConsoleTarget('console'), error => error.code === 'bridge_console_protected' && error.inputMayHaveOccurred === false);
  await assert.rejects(context.refuseBridgeConsoleTarget(''), error => error.code === 'bridge_console_protected', 'a missing current tab would fall back to the console');
  await context.refuseBridgeConsoleTarget('work');
  await context.refuseBridgeConsoleTarget('lab');
  pages = null;
  await assert.rejects(context.refuseBridgeConsoleTarget('work'), error => error.code === 'target_missing');
  pages = [{ id: 'console', type: 'page', url: 'http://localhost:3006/console' }];
  env.EMPIR3_DEV_ALLOW_AGENT_CONSOLE = '1';
  await context.refuseBridgeConsoleTarget('console');
});
