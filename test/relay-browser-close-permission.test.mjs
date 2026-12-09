// bridge-server-4-6 (2026-12-08 audit). The relay 'close' alias was classed
// Read and closed whatever tab it was given (or the current one). It is
// tab_close under another name: Execute, the browser_tab_close switch, and
// it only closes a tab this agent owns.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { transformSync } from 'esbuild';
import { createBrowserTabIdentityGuard } from '../src/browser-tab-identity.js';
import { policyFixture } from './helpers/server-slice.mjs';

test('relay browse/agent-browser close needs Execute, same as tab_close', () => {
  const f = policyFixture({ globalSafety: { read: true, write: true, execute: false } });
  const c = f.context;
  assert.equal(c.BROWSER_READ_ACTIONS.has('close'), false);
  for (const type of ['desktop:agent-browser', 'desktop:browse']) {
    assert.equal(c.commandToolName({ type, action: 'close' }), 'browser_tab_close');
    assert.equal(c.requiredBridgePermission({ type, action: 'close' }), 'execute');
    assert.equal(c.requiredBridgePermission({ type, action: 'close' }), c.requiredBridgePermission({ type: 'tab_close' }));
    assert.match(f.policy({ type, action: 'close' }, 'mcp')?.error || '', /Execute disabled/);
  }
  f.settings.globalSafety.execute = true;
  f.settings.empir3Permissions.execute = false;
  assert.match(f.policy({ type: 'desktop:browse', action: 'close' }, 'empir3')?.error || '', /empir3 policy denies Execute/);
  // A flat 'close' keeps its own meaning (not remapped globally).
  assert.equal(c.commandToolName({ type: 'close' }), null);
});

function coreHarness() {
  const source = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('const agentTabs ='), source.indexOf('function parseCdpJson'));
  const tabs = [{ targetId: 'chat', url: 'https://app.empir3.com/chat/test' }, { targetId: 'console', url: 'http://localhost:3006/welcome' }];
  const calls = [];
  let current = 'chat';
  const context = vm.createContext({
    createBrowserTabIdentityGuard, sanitizeAgentName: name => name, userFocusTarget: null, agentControlTarget: null,
    readBridgeAuth: () => ({ serverUrl: 'https://app.empir3.com', user: { id: 'u' } }), readBridgeSettings: () => ({ deviceId: 'd' }),
    listBrowserTabs: async () => ({ tabs: [...tabs], currentTargetId: current }),
    broadcastBrowserTabState: async () => {},
    // Navigation-policy gates from the merged b4 theme (checkedAgentNavigation):
    // allowed here, they are covered by agent-tab-navigation-policy.test.mjs.
    enforceCommandPolicy: () => null,
    safeBrowserNavigationUrl: async (url) => url,
    navigationGuardBody: () => ({}),
    controlRuntime: { exclusive: (_meta, fn) => fn() },
    executeCommand: async (cmd) => {
      calls.push(['execute', cmd.type]);
      if (cmd.type === 'tab_open') { const id = `agent-${tabs.length}`; tabs.push({ targetId: id, url: cmd.url }); current = id; return { success: true, target: { surface: 'browser', tabId: id } }; }
      return { success: true };
    },
    handleAgentBrowserAction: async (action, params) => {
      calls.push(['action', action, params?.target?.tabId || params?.targetId || '']);
      if (action === 'close') { const id = params?.target?.tabId || params?.targetId || current; const i = tabs.findIndex(t => t.targetId === id); if (i >= 0) tabs.splice(i, 1); return { closed: i >= 0 }; }
      return { success: true };
    },
    cdpPost: async (path, params) => {
      calls.push([path, params?.targetId]);
      if (path === '/create-tab') { current = `agent-${tabs.length}`; tabs.push({ targetId: current, url: params.url }); return tabs.at(-1); }
      if (path === '/activate-target') { current = params.targetId; return {}; }
      if (path === '/close-target') { const i = tabs.findIndex(t => t.targetId === params.targetId); if (i >= 0) tabs.splice(i, 1); return { closed: i >= 0 }; }
      return {};
    },
  });
  vm.runInContext(transformSync(code, { loader: 'ts', target: 'node18' }).code + '\nglobalThis.relay = (action, params) => handleAgentBrowser(action, params, "relay");', context);
  return { tabs, calls, relay: (action, params = {}) => context.relay(action, params), ids: () => tabs.map(t => t.targetId) };
}

test('agent close with a target never closes a tab the agent did not open', async () => {
  const h = coreHarness();
  const result = await h.relay('close', { agentId: 'ceo', agentName: 'Vincent', target: { surface: 'browser', tabId: 'chat' } });
  assert.equal(result.success, false);
  assert.equal(result.code, 'close_not_owned');
  assert.deepEqual(h.ids(), ['chat', 'console']);
  assert.equal(h.calls.some(c => c[0] === '/close-target'), false);
});

test('agentless relay close of an unowned or current tab is refused', async () => {
  const h = coreHarness();
  assert.equal((await h.relay('close', {})).code, 'close_not_owned');
  assert.equal((await h.relay('close', { targetId: 'console' })).code, 'close_not_owned');
  assert.deepEqual(h.ids(), ['chat', 'console']);
});

test('targeted close closes the named owned tab, not the current one', async () => {
  const h = coreHarness();
  const opened = await h.relay('tab_open', { url: 'https://example.com' });
  const tabId = opened.target.tabId;
  // The user moves back to their chat tab; the close must still hit the named tab.
  const closed = await h.relay('close', { target: { surface: 'browser', tabId } });
  assert.equal(closed.success, true);
  assert.deepEqual(h.ids(), ['chat', 'console']);
  assert.deepEqual(h.calls.filter(c => c[0] === '/close-target'), [['/close-target', tabId]]);
});

test('an agent still closes its own tab through the attributed path', async () => {
  const h = coreHarness();
  await h.relay('open', { agentId: 'ceo', agentName: 'Vincent', url: 'https://example.com' });
  const own = h.ids().at(-1);
  const result = await h.relay('close', { agentId: 'ceo', agentName: 'Vincent' });
  assert.equal(result.success, true);
  assert.deepEqual(h.ids(), ['chat', 'console']);
  assert.deepEqual(h.calls.filter(c => c[0] === '/close-target'), [['/close-target', own]]);
});
