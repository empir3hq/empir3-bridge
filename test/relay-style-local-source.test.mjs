// 2026-12-08 review follow-up to bridge-cdp-4. The website (Empir3) R/W/X
// policy is keyed on source 'empir3'. handleAgentBrowserCore and
// handleGuiCommand used to pass 'empir3' downstream whatever the origin, so a
// LOCAL relay-style call (/api/command, ws:cli or the CLI sending
// desktop:browse tab_open / control_run) was refused by the website policy,
// which broke the packaged-build browser smoke. Only relay work speaks as
// 'empir3'; a local caller keeps its own source.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadServer, POLICY_NAMES, serverFunctionText } from './helpers/server-slice.mjs';

const require = createRequire(import.meta.url);
const { controlStepCommandType } = require('../src/control-services.js');

function harness() {
  const settings = {
    globalSafety: { read: true, write: true, execute: true },
    // The website lets this device be observed only.
    empir3Permissions: { read: true, write: false, execute: false },
  };
  const seen = [];
  const ctx = loadServer([...POLICY_NAMES, 'handleAgentBrowser', 'closeNotOwned', 'handleAgentBrowserCore', 'handleGuiCommand', 'executeRelayStyleDesktopCommand'], {
    readBridgeSettings: () => settings, loadConfig: () => ({ enabledTools: {} }), TOOL_FAMILY: {},
    readBridgeAuth: () => null, desktopCapabilityRefusal: () => null, normalizeCompanionResult: r => r,
    controlRuntime: { exclusive: (_owner, fn) => fn(), check() {} },
    browserTabIdentity: { isInput: () => false, check: () => null, remember() {}, forget() {}, clear() {}, owns: () => false },
    agentTabs: new Map(), browserTabIdentityAccount: '', agentControlTarget: null, userFocusTarget: null,
    isPassiveGuiObservation: () => false, desktopFocus: null,
    handleAgentBrowserAction: async (action, _params, source) => ctx.executeCommand({ type: action }, source),
    // Stand-in for executeCommand: the real policy for the outer command, then
    // for what executeCommandCore checks inside it (tab_open's navigate and
    // each control_run step through controlServices.act).
    executeCommand: async (cmd, source) => {
      seen.push([cmd.type, source]);
      const policy = (c) => ctx.enforceCommandPolicy(c, source);
      const outer = policy(cmd);
      if (outer) return outer;
      if (cmd.type === 'tab_open') {
        const nav = policy({ type: 'navigate' });
        if (nav) return nav;
        return { success: true, target: { surface: 'browser', tabId: 't1' } };
      }
      if (cmd.type === 'control_run') {
        const surface = cmd.target?.surface;
        for (const step of cmd.steps || []) {
          const denial = policy({ type: controlStepCommandType(surface, step.action), target: { surface } });
          if (denial) return { ...denial, refusedStep: step.action };
        }
      }
      return { success: true };
    },
  });
  return { ctx, settings, seen };
}

const browserTarget = { surface: 'browser', tabId: 't1' };
const formSteps = [{ action: 'fill', value: 'x' }, { action: 'select', value: 'a' }, { action: 'click' }];

test('a local relay-style browse call is not refused by the website policy', async () => {
  const h = harness();
  const parse = (cmd) => h.ctx.parseRelayStyleDesktopCommand(cmd);
  for (const source of ['http', 'ws:cli', 'direct']) {
    const opened = await h.ctx.executeRelayStyleDesktopCommand(parse({ type: 'desktop:browse', action: 'tab_open', params: { url: 'https://example.com' } }), source);
    assert.equal(opened.success, true, `${source}: ${opened.error}`);
    const ran = await h.ctx.executeRelayStyleDesktopCommand(parse({ type: 'desktop:browse', action: 'control_run', params: { target: browserTarget, steps: formSteps } }), source);
    assert.equal(ran.success, true, `${source}: ${ran.error}`);
  }
  assert.equal(h.seen.every(([, source]) => source !== 'empir3'), true, JSON.stringify(h.seen));
});

test('the same work from the relay is still held to the website policy', async () => {
  const h = harness();
  const opened = await h.ctx.handleAgentBrowser('tab_open', { url: 'https://example.com' }, 'relay');
  assert.equal(opened.success, false);
  assert.match(opened.error, /website|Empir3|Execute/i);
  h.settings.empir3Permissions.execute = true;
  const ran = await h.ctx.handleAgentBrowser('control_run', { target: browserTarget, steps: [{ action: 'navigate', url: 'https://example.com' }] }, 'relay');
  assert.equal(ran.success, false, 'navigate needs website Write');
  assert.equal(h.seen.every(([, source]) => source === 'empir3'), true);
  // A local caller can never claim the relay's identity by naming it.
  const h2 = harness();
  await h2.ctx.handleAgentBrowser('status', {}, 'relay', 'http');
  await h2.ctx.handleAgentBrowser('tab_open', { url: 'https://example.com' }, 'relay', 'http');
  assert.equal(h2.seen.every(([, source]) => source === 'empir3'), true);
});

test('local desktop gui run keeps its caller source; relay gui run does not', async () => {
  const h = harness();
  const target = { surface: 'desktop', windowId: 'w1' };
  const local = await h.ctx.executeRelayStyleDesktopCommand(h.ctx.parseRelayStyleDesktopCommand({ type: 'desktop:gui', action: 'run', params: { target, steps: [{ action: 'click' }] } }), 'http');
  assert.equal(local.success, true, local.error);
  const relay = await h.ctx.handleGuiCommand('run', { target, steps: [{ action: 'click' }] });
  assert.equal(relay.success, false, 'a relay gui run still needs website Execute');
});

test('executeCommandCore hands its own source to the relay-style dispatcher', () => {
  const core = serverFunctionText('executeCommandCore');
  const calls = core.match(/executeRelayStyleDesktopCommand\([^)]*\)/g) || [];
  assert.ok(calls.length >= 3);
  for (const call of calls) assert.match(call, /, source\)$/);
  assert.match(serverFunctionText('executeRelayStyleDesktopCommand'), /handleAgentBrowser\([^)]*origin, source\)/);
  assert.match(serverFunctionText('executeRelayStyleDesktopCommand'), /handleGuiCommand\([^)]*source\)/);
  assert.doesNotMatch(serverFunctionText('handleAgentBrowserCore'), /'empir3'\)/);
});
