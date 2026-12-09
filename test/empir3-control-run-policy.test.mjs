// bridge-cdp-4 / bridge-server-1-6 / bridge-server-6-5 (2026-12-08 audit).
// control_run is 'read' on the outside; every step it runs reaches
// enforceCommandPolicy with source 'empir3'. Those steps must obey the
// website (Empir3) Read/Write/Execute policy. Owner decision: the local
// per-tool switches stay MCP/overlay-only, so Empir3 steps are NOT vetoed by
// them (that would break the app's core form workflow on default installs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { policyFixture, loadServer, POLICY_NAMES } from './helpers/server-slice.mjs';

const require = createRequire(import.meta.url);
const { createControlServices, controlStepCommandType } = require('../src/control-services.js');

const READ_ONLY_WEBSITE = { empir3Permissions: { read: true, write: false, execute: false } };

test('empir3 workflow step is refused when the website denies Execute', () => {
  const f = policyFixture(READ_ONLY_WEBSITE);
  for (const type of ['click', 'type', 'press', 'desktop_type', 'desktop_key', 'desktop_click_ref', 'desktop_scroll', 'desktop_drag']) {
    assert.match(f.policy({ type }, 'empir3')?.error || '', /empir3 policy denies Execute/, type);
  }
});

test('empir3 navigate step needs website Write', () => {
  const f = policyFixture(READ_ONLY_WEBSITE);
  assert.match(f.policy({ type: 'navigate' }, 'empir3')?.error || '', /empir3 policy denies Write/);
  f.settings.empir3Permissions.write = true;
  assert.equal(f.policy({ type: 'navigate' }, 'empir3'), null);
});

test('outer control_run stays read for empir3', () => {
  const f = policyFixture(READ_ONLY_WEBSITE);
  assert.equal(f.policy({ type: 'control_run', target: { surface: 'browser', tabId: 't' } }, 'empir3'), null);
  assert.equal(f.policy({ type: 'snapshot' }, 'empir3'), null);
});

test('release and stop stay ungated', () => {
  const f = policyFixture({ globalSafety: { read: false, write: false, execute: false }, empir3Permissions: { read: false, write: false, execute: false } });
  for (const type of ['desktop_release_focus', 'safety_lockdown', 'video_record_stop']) assert.equal(f.policy({ type }, 'empir3'), null, type);
});

test('mcp source unchanged: website policy does not apply, per-tool switch still does', () => {
  const f = policyFixture({ ...READ_ONLY_WEBSITE, enabledTools: { browser_click: true } });
  assert.equal(f.policy({ type: 'click', channel: 'mcp' }, 'mcp'), null);
  f.config.enabledTools.browser_click = false;
  assert.match(f.policy({ type: 'click', channel: 'mcp' }, 'mcp')?.error || '', /MCP tool disabled locally: browser_click/);
});

test('empir3 steps are not vetoed by local per-tool switches (owner decision)', () => {
  const f = policyFixture({ enabledTools: { browser_click: false, browser_type: false, desktop_type: false } });
  for (const type of ['click', 'type', 'desktop_type']) assert.equal(f.policy({ type }, 'empir3'), null, type);
});

test('relay control_run steps honour Empir3 Execute: refused before any input', async () => {
  const f = policyFixture(READ_ONLY_WEBSITE);
  const executed = [];
  const services = createControlServices({
    runtime: { check() {} }, policy: f.context.enforceCommandPolicy,
    execute: async (cmd) => { executed.push(cmd); return { success: true }; },
    cdpPost: async () => { executed.push('cdp'); return {}; },
    tabs: async () => ({ tabs: [{ targetId: 'tab' }], currentTargetId: 'tab' }), userTarget: () => null,
  });
  for (const step of [{ action: 'click', locator: { selector: '#x' } }, { action: 'fill', locator: { selector: '#x' }, value: 'v' }, { action: 'press', key: 'Enter' }]) {
    await assert.rejects(services.act({ surface: 'browser', tabId: 'tab' }, step, 'empir3'), (error) => {
      assert.match(error.message, /empir3 policy denies Execute/);
      assert.equal(error.inputMayHaveOccurred, false);
      return true;
    });
  }
  await assert.rejects(services.act({ surface: 'desktop', windowHandle: 1 }, { action: 'fill', locator: { name: 'x' }, value: 'v' }, 'empir3'), /empir3 policy denies Execute/);
  assert.deepEqual(executed, []);
});

test('relay control_run is refused up front, before the control lease, when a step needs more than the website allows', () => {
  const ctx = loadServer([...POLICY_NAMES, 'RELAY_STOP_ONLY_ACTIONS', 'isRelayStopOnlyAction', 'relayEffectiveParams', 'relayWorkflowStepCommands', 'relayLocalCeilingDenial'], {
    readBridgeSettings: () => ({ globalSafety: { read: true, write: true, execute: true }, empir3Permissions: { read: true, write: true, execute: false } }),
    loadConfig: () => ({ enabledTools: {} }), TOOL_FAMILY: {}, controlStepCommandType,
  });
  const observeOnly = { action: 'control_run', params: { target: { surface: 'browser', tabId: 't' }, steps: [{ action: 'observe' }, { action: 'navigate', url: 'https://example.com' }] } };
  assert.equal(ctx.relayLocalCeilingDenial('desktop:browse', observeOnly, { type: 'desktop:browse', action: 'control_run' }, false), null);
  const withClick = { action: 'control_run', params: { target: { surface: 'browser', tabId: 't' }, steps: [{ action: 'observe' }, { action: 'click', locator: { selector: '#go' } }] } };
  const denial = ctx.relayLocalCeilingDenial('desktop:browse', withClick, { type: 'desktop:browse', action: 'control_run' }, false);
  assert.match(denial?.error || '', /empir3 policy denies Execute/);
  assert.equal(denial.inputMayHaveOccurred, false);
  assert.equal(denial.refusedStep, 'click');
  const desktopRun = { action: 'run', steps: [{ action: 'fill', value: 'x' }] };
  assert.match(ctx.relayLocalCeilingDenial('desktop:gui', desktopRun, { type: 'desktop:gui', action: 'run' }, false)?.error || '', /empir3 policy denies Execute/);
});
