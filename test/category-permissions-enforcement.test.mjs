// bridge-server-6-4 (2026-12-08 audit). The Browse / Desktop / Run-commands
// category switches were saved and displayed but never enforced. Owner
// decision: migrate installs that had Execute on to shell=true ONCE, then
// enforce all three for every source.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { policyFixture, loadServer, POLICY_NAMES, serverSource, serverFunctionText } from './helpers/server-slice.mjs';

const require = createRequire(import.meta.url);
const { controlStepCommandType } = require('../src/control-services.js');
const SOURCES = ['mcp', 'empir3', 'http', 'ws:cli', 'local-ui', 'overlay'];

test('Browse off blocks browser reads and input for every source', () => {
  const f = policyFixture({ categoryPermissions: { browser: false, desktop: true, shell: true }, enabledTools: { browser_text: true, browser_snapshot: true, browser_navigate: true, browser_click: true } });
  for (const source of SOURCES) {
    for (const cmd of [{ type: 'text' }, { type: 'snapshot' }, { type: 'navigate' }, { type: 'click' }, { type: 'desktop:browse', action: 'screenshot' },
      { type: 'control_run', target: { surface: 'browser', tabId: 't' } }]) {
      assert.match(f.policy({ ...cmd, channel: source === 'mcp' ? 'mcp' : undefined }, source)?.error || '', /Turned off on this PC: Browse the web/, `${source} ${cmd.type} ${cmd.action || ''}`);
    }
  }
  // Desktop is a separate switch.
  assert.equal(f.policy({ type: 'desktop:gui', action: 'screenshot' }, 'empir3'), null);
});

test('Desktop off blocks desktop:gui screenshot and desktop control steps', () => {
  const f = policyFixture({ categoryPermissions: { browser: true, desktop: false, shell: true } });
  for (const cmd of [{ type: 'desktop:gui', action: 'screenshot' }, { type: 'desktop_screenshot' }, { type: 'desktop:window', action: 'list' },
    { type: 'desktop:clipboard', action: 'read' }, { type: 'control_run', target: { surface: 'desktop', windowHandle: 1 } }]) {
    assert.match(f.policy(cmd, 'empir3')?.error || '', /Turned off on this PC: Desktop control/, `${cmd.type} ${cmd.action || ''}`);
  }
  assert.equal(f.policy({ type: 'snapshot' }, 'empir3'), null);
});

test('Run commands off blocks relay desktop:execute even with Execute on', async () => {
  const calls = [];
  const sent = [];
  const settings = { globalSafety: { read: true, write: true, execute: true }, empir3Permissions: { read: true, write: true, execute: true }, categoryPermissions: { browser: true, desktop: true, shell: false } };
  const ctx = loadServer([...POLICY_NAMES, 'COMPANION_COMMAND_PREFIXES', 'canonicalCompanionType', 'normalizeDesktopRelayMessage', 'RELAY_STOP_ONLY_ACTIONS', 'isRelayStopOnlyAction', 'relayEffectiveParams', 'relayWorkflowStepCommands', 'relayLocalCeilingDenial', 'localRunCommandsDenial', 'runVpsSshWithinLocalCeiling', 'handleDesktopRelayCommand'], {
    readBridgeSettings: () => settings, loadConfig: () => ({ enabledTools: {} }), TOOL_FAMILY: {}, controlStepCommandType,
    unsupportedDesktopCommand: () => null, getPlatformProfile: () => ({}), sendEmpir3: (type, payload) => sent.push(payload),
    normalizeCompanionResult: r => r, buildChunkedFilePullTransfer: () => null,
    handleExecuteCommand: async () => { calls.push('execute'); return { success: true }; },
    handleJobCommand: async (action) => { calls.push(`job:${action}`); return { success: true }; },
    handleVpsSsh: async () => { calls.push('vps'); return { success: true }; },
  });
  await ctx.handleDesktopRelayCommand('desktop:execute', { id: 'a', action: 'run', params: { command: 'echo hi' } });
  await ctx.handleDesktopRelayCommand('desktop:vps', { id: 'b', action: 'exec', params: { host: 'example.com' } });
  await ctx.handleDesktopRelayCommand('desktop:job', { id: 'c', action: 'start', params: { command: 'x' } });
  assert.deepEqual(calls, []);
  assert.equal(sent.length, 3);
  for (const payload of sent) assert.match(payload.error, /Turned off on this PC: Run commands/);
  // Reading a job and stopping one are not "running commands".
  await ctx.handleDesktopRelayCommand('desktop:job', { id: 'd', action: 'status', params: { jobId: 'j' } });
  await ctx.handleDesktopRelayCommand('desktop:job', { id: 'e', action: 'cancel', params: { jobId: 'j' } });
  assert.deepEqual(calls, ['job:status', 'job:cancel']);
  settings.categoryPermissions.shell = true;
  await ctx.handleDesktopRelayCommand('desktop:execute', { id: 'f', action: 'run', params: { command: 'echo hi' } });
  assert.deepEqual(calls.at(-1), 'execute');
});

test('Release and lockdown stay allowed with every category off', () => {
  const f = policyFixture({ categoryPermissions: { browser: false, desktop: false, shell: false } });
  for (const type of ['desktop_release_focus', 'safety_lockdown', 'video_record_stop']) assert.equal(f.policy({ type }, 'empir3'), null, type);
  assert.equal(f.context.categoryForCommand({ type: 'desktop:gui', action: 'release_focus' }), null);
  assert.equal(f.context.categoryForCommand({ type: 'desktop:browse', action: 'status' }), null);
  assert.equal(f.context.categoryForCommand({ type: 'desktop:browse', action: 'show' }), null, 'raising the Bridge window is not browsing');
  assert.equal(f.context.categoryForCommand({ type: 'desktop:browse', action: 'show', params: { url: 'https://x.example' } }), 'browser');
});

test('Default categories leave today\'s browser and desktop behaviour unchanged', () => {
  const f = policyFixture();
  for (const cmd of [{ type: 'text' }, { type: 'click' }, { type: 'desktop:gui', action: 'screenshot' }, { type: 'desktop_click' }]) {
    assert.equal(f.policy(cmd, 'empir3'), null, cmd.type);
  }
  assert.match(f.policy({ type: 'desktop:execute', action: 'run' }, 'empir3')?.error || '', /Run commands/, 'shell defaults off');
});

function migrationHarness(stored) {
  const writes = [];
  const ctx = loadServer(['DEFAULT_BRIDGE_SAFETY', 'normalizeRwe', 'ensureSettingsFile'], {
    ensureSecureSettingsDir: () => {}, existsSync: () => false, repairSecureFileMode: () => {},
    SETTINGS_FILE: 'settings.json', SETTINGS_BACKUP_FILE: 'settings.json.bak', SECURE_FILE_MODE: 0o600,
    readPersistentJson: () => JSON.parse(JSON.stringify(stored)), defaultBridgeSettings: () => ({}),
    randomUUID: () => 'uuid', hostname: () => 'host', join: (...p) => p.join('/'), homedir: () => '/home/u',
    defaultDesktopSetupState: () => ({}), normalizeDesktopSetupState: s => s,
    writeSecureJson: (_file, value) => writes.push(JSON.parse(JSON.stringify(value))),
  });
  return { result: JSON.parse(JSON.stringify(ctx.ensureSettingsFile())), writes };
}

test('Migration preserves Execute-on installs exactly once', () => {
  const base = { deviceId: 'd', deviceName: 'n', homeDirectory: '/h', empir3Permissions: { read: true }, desktopSetup: {} };
  const executeOn = migrationHarness({ ...base, globalSafety: { read: true, write: true, execute: true } });
  assert.equal(executeOn.result.categoryPermissions.shell, true);
  assert.equal(executeOn.result.categoryPermissions.browser, true);
  assert.ok(executeOn.result.categoryEnforcementV1);
  assert.equal(executeOn.writes.length, 1);
  // A deliberate Browse-off choice survives the migration.
  const browseOff = migrationHarness({ ...base, globalSafety: { execute: true }, categoryPermissions: { browser: false, shell: false } });
  assert.deepEqual(browseOff.result.categoryPermissions, { browser: false, shell: true, desktop: true });
  // Execute off: nothing to preserve, shell stays off.
  const executeOff = migrationHarness({ ...base, globalSafety: { read: true, write: false, execute: false } });
  assert.notEqual(executeOff.result.categoryPermissions?.shell, true);
  assert.ok(executeOff.result.categoryEnforcementV1);
  // Once the marker exists, turning shell off sticks even with Execute on.
  const after = migrationHarness({ ...base, globalSafety: { execute: true }, categoryPermissions: { browser: true, desktop: true, shell: false }, categoryEnforcementV1: '2026-12-08T00:00:00Z' });
  assert.equal(after.result.categoryPermissions.shell, false);
  assert.equal(after.writes.length, 0);
});

test('splash Browse off no longer forces Read on', () => {
  const start = serverSource.indexOf('function patchFor(key, on) {');
  assert.ok(start > 0);
  const end = serverSource.indexOf('\n  }\n', start) >= 0 ? serverSource.indexOf('\n  }\n', start) : serverSource.indexOf('\r\n  }\r\n', start);
  const code = serverSource.slice(start, end) + '\n}';
  const ctx = vm.createContext({ settings: { bridge: { globalSafety: { read: false, write: false, execute: false } } } });
  vm.runInContext(code, ctx);
  const off = JSON.parse(JSON.stringify(ctx.patchFor('browse', false)));
  assert.deepEqual(off, { categoryPermissions: { browser: false } });
  const on = JSON.parse(JSON.stringify(ctx.patchFor('browse', true)));
  assert.equal(on.globalSafety.read, true);
  assert.equal(on.categoryPermissions.browser, true);
});

test('the device report carries the category switches to the server', () => {
  assert.match(serverFunctionText('reportEmpir3Device'), /categoryPermissions: bridgeCategoryPermissions\(settings\)/);
});
