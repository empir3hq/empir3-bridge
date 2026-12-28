// bridge-server-4-5 (2026-12-08 audit). The relay desktop dispatcher used to
// check only the website policy and leave the PC owner's Read/Write/Execute
// ceiling to each handler; VPS SSH, notify, capabilities, logs and inventory
// handlers had no local check. Owner decision: the local ceiling applies to
// every relay command type, and Stop-only actions stay exempt.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadServer, POLICY_NAMES, serverFunctionText } from './helpers/server-slice.mjs';

const require = createRequire(import.meta.url);
const { controlStepCommandType } = require('../src/control-services.js');

function relayHarness({ local = { read: true, write: true, execute: true }, categories } = {}) {
  const sent = [];
  const calls = [];
  const spy = (name, result = { success: true }) => async (...args) => { calls.push([name, ...args]); return result; };
  const settings = { globalSafety: { ...local }, empir3Permissions: { read: true, write: true, execute: true }, ...(categories ? { categoryPermissions: categories } : {}) };
  const ctx = loadServer([...POLICY_NAMES, 'COMPANION_COMMAND_PREFIXES', 'canonicalCompanionType', 'normalizeDesktopRelayMessage', 'RELAY_STOP_ONLY_ACTIONS', 'isRelayStopOnlyAction', 'relayEffectiveParams', 'relayWorkflowStepCommands', 'relayLocalCeilingDenial', 'localRunCommandsDenial', 'runVpsSshWithinLocalCeiling', 'handleDesktopRelayCommand'], {
    readBridgeSettings: () => settings, loadConfig: () => ({ enabledTools: {} }), TOOL_FAMILY: {}, controlStepCommandType,
    unsupportedDesktopCommand: () => null, getPlatformProfile: () => ({ os: 'windows' }),
    sendEmpir3: (type, payload) => sent.push({ type, payload }), sendEmpir3Await: async () => true,
    normalizeCompanionResult: r => r, buildChunkedFilePullTransfer: () => null,
    handleVpsSsh: spy('vps'), handleNotifyCommand: spy('notify'), handleExecuteCommand: spy('execute'),
    currentRemoteBridgeLogs: (...a) => { calls.push(['logs', ...a]); return { success: true }; },
    buildDesktopCapabilities: spy('capabilities'), getSystemInfo: spy('sysinfo'), handleJobCommand: spy('job'),
    handleGuiCommand: spy('gui'), handleAgentBrowser: spy('browse'), handleAppCommand: spy('app'),
    handleWindowCommand: spy('window'), handleClipboardCommand: spy('clipboard'), handleFileCommand: spy('file'),
    handleProjectCommand: spy('project'),
  });
  return { ctx, sent, calls, settings, run: (type, payload) => ctx.handleDesktopRelayCommand(type, { id: 'r1', ...payload }) };
}

test('relay desktop commands pass the local R/W/X ceiling', async () => {
  const h = relayHarness({ local: { read: true, write: false, execute: false } });
  await h.run('desktop:vps', { action: 'exec', params: { host: '192.168.1.5', command: 'id' } });
  await h.run('desktop:notify', { action: 'show', params: { title: 'x' } });
  await h.run('desktop:execute', { action: 'run', params: { command: 'whoami' } });
  assert.deepEqual(h.calls.map(c => c[0]), [], 'no handler may run');
  assert.match(h.sent[0].payload.error, /Permission denied: Execute disabled/);
  assert.match(h.sent[1].payload.error, /Permission denied: Write disabled/);
  assert.match(h.sent[2].payload.error, /Permission denied: Execute disabled/);
  assert.equal(h.sent.every(s => s.payload.success === false), true);
});

test('relay read commands are refused when local Read is off', async () => {
  const h = relayHarness({ local: { read: false, write: false, execute: false } });
  await h.run('desktop:logs', { lines: 50 });
  await h.run('desktop:capabilities', { action: 'quick' });
  await h.run('desktop:sysinfo', { action: 'overview' });
  await h.run('desktop:window', { action: 'list' });
  await h.run('desktop:app', { action: 'list_running' });
  assert.deepEqual(h.calls, []);
  assert.equal(h.sent.length, 5);
  for (const s of h.sent) assert.match(s.payload.error, /Read disabled/);
});

test('stop actions bypass the ceiling', async () => {
  const h = relayHarness({ local: { read: false, write: false, execute: false } });
  await h.run('desktop:job', { action: 'cancel', params: { jobId: 'j1' } });
  await h.run('desktop:gui', { action: 'release_focus' });
  assert.deepEqual(h.calls.map(c => c[0]), ['job', 'gui']);
});

test('a stop-sounding action does not exempt a handler that ignores it', async () => {
  // Reviewer repro: {type:'desktop:vps', action:'abort', params:{operation:'exec'}}
  // ran SSH with every local switch off, because 'abort' was exempt for every
  // relay type and the VPS handler takes its operation from params.
  const h = relayHarness({ local: { read: false, write: false, execute: false }, categories: { browser: false, desktop: false, shell: false } });
  for (const action of ['abort', 'video_record_stop', 'ABORT']) {
    await h.run('desktop:vps', { action, params: { operation: 'exec', host: 'example.com', argv: ['id'] } });
    await h.run('desktop:execute', { action, params: { command: 'whoami' } });
    await h.run('desktop:notify', { action, params: { message: 'hi' } });
  }
  assert.deepEqual(h.calls.map(c => c[0]), [], 'no handler may run with the switches off');
  assert.equal(h.sent.length, 9);
  assert.equal(h.sent.every(s => s.payload.success === false), true);
});

test('only real stop pairs are exempt', () => {
  const h = relayHarness();
  const stop = (type, action) => h.ctx.isRelayStopOnlyAction(type, { action }, false);
  assert.equal(stop('desktop:job', 'cancel'), true);
  assert.equal(stop('desktop:gui', 'release_focus'), true);
  assert.equal(stop('desktop:browse', 'video_record_stop'), true);
  assert.equal(stop('desktop:agent-browser', 'video_record_stop'), true);
  for (const type of ['desktop:vps', 'desktop:execute', 'desktop:notify', 'desktop:file', 'desktop:app', 'desktop:job']) {
    assert.equal(stop(type, 'abort'), false, type);
    if (type !== 'desktop:job') assert.equal(stop(type, 'cancel'), false, type);
  }
  assert.equal(stop('desktop:vps', 'video_record_stop'), false);
});

test('VPS SSH also checks Execute and Run commands itself', async () => {
  const h = relayHarness({ local: { read: true, write: true, execute: false }, categories: { browser: true, desktop: true, shell: true } });
  const viaWrapper = await h.ctx.runVpsSshWithinLocalCeiling('exec', { host: 'example.com' });
  assert.equal(viaWrapper.success, false);
  assert.match(viaWrapper.error, /Execute disabled/);
  h.settings.globalSafety.execute = true;
  h.settings.categoryPermissions.shell = false;
  const shellOff = await h.ctx.runVpsSshWithinLocalCeiling('status', { host: 'example.com' });
  assert.equal(shellOff.code, 'category_disabled');
  assert.deepEqual(h.calls, []);
  h.settings.categoryPermissions.shell = true;
  await h.ctx.runVpsSshWithinLocalCeiling('exec', { host: 'example.com' });
  assert.deepEqual(h.calls.map(c => c[0]), ['vps']);
  assert.match(serverFunctionText('executeRelayStyleDesktopCommand'), /runVpsSshWithinLocalCeiling\(/);
  assert.doesNotMatch(serverFunctionText('executeRelayStyleDesktopCommand'), /handleVpsSsh\(/);
  assert.doesNotMatch(serverFunctionText('handleDesktopRelayCommand'), /handleVpsSsh\(/);
});

test('execute and notify handlers check their own local switch', () => {
  assert.match(serverFunctionText('handleExecuteCommand'), /localRunCommandsDenial\(\)/);
  assert.match(serverFunctionText('handleNotifyCommand'), /hasBridgePermission\('write'\)/);
});

test('relay browse show reads the URL the handler will use', async () => {
  // Reviewer repro: top-level url:'' with params.url set skipped the Browse
  // category, while the handler (params merged over the envelope) navigated.
  const h = relayHarness({ categories: { browser: false, desktop: true, shell: true } });
  await h.run('desktop:browse', { action: 'show', url: '', params: { url: 'https://example.com' } });
  await h.run('desktop:browse', { action: 'show', params: { url: 'https://example.com' } });
  assert.deepEqual(h.calls, [], 'Browse off must stop a navigating show');
  assert.equal(h.sent.every(s => s.payload.code === 'category_disabled'), true);
  // A bare show (raise the window) is still outside the category.
  await h.run('desktop:browse', { action: 'show', url: 'https://example.com', params: { url: '' } });
  assert.deepEqual(h.calls.map(c => c[0]), ['browse']);
  assert.equal(h.calls[0][2].url, '');
});

test('relay workflow steps are read from the merged params the handler runs', () => {
  const h = relayHarness();
  const steps = h.ctx.relayWorkflowStepCommands('desktop:browse', { action: 'control_run', steps: [{ action: 'click' }], params: { steps: [{ action: 'fill' }, { action: 'navigate' }] } });
  assert.deepEqual(Array.from(steps, s => s.type), [controlStepCommandType('browser', 'fill'), controlStepCommandType('browser', 'navigate')]);
});

test('relay commands still work when the PC owner allows them', async () => {
  const h = relayHarness({ categories: { browser: true, desktop: true, shell: true } });
  await h.run('desktop:vps', { action: 'exec', params: { host: 'example.com' } });
  await h.run('desktop:logs', {});
  assert.deepEqual(h.calls.map(c => c[0]), ['vps', 'logs']);
});

test('the dispatcher calls the shared ceiling before any handler', () => {
  const text = serverFunctionText('handleDesktopRelayCommand');
  const gate = text.indexOf('relayLocalCeilingDenial(');
  assert.ok(gate > 0);
  assert.ok(gate < text.indexOf('runVpsSshWithinLocalCeiling('));
  assert.match(serverFunctionText('relayLocalCeilingDenial'), /enforceCommandPolicy\([^)]*'empir3'\)/);
});

test('check_cli accepts only a bare program name and never spawns an unlisted one', async () => {
  // Merged with test/check-cli-name-guard.test.mjs: a catalogue CLI runs its
  // fixed probe; a name outside the catalogue is resolved for presence only
  // and never spawned (stricter than running the resolved file).
  const spawned = [];
  const ctx = loadServer(['buildDesktopCapabilities'], {
    isBareExecutableName: (name) => /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(String(name ?? '')) && !String(name ?? '').includes('..'),
    hasBridgePermission: () => true,
    permissionDenied: (p) => ({ success: false, error: `Permission denied: ${p}` }),
    CLI_CANDIDATES: [['node', ['node', '--version']]],
    findExecutable: async (name) => (name === 'mytool' ? 'C:\\Tools\\mytool.exe' : null),
    probeCli: async (name, args) => { spawned.push(JSON.parse(JSON.stringify(args))); return { available: true, path: 'x', version: '1' }; },
  });
  for (const bad of ['..\\..\\x', 'C:\\x\\y', 'a/b', '..', 'a..b', '', ' ']) {
    const result = await ctx.buildDesktopCapabilities('check_cli', bad);
    assert.equal(result.success, false, bad);
  }
  assert.deepEqual(spawned, []);
  const unlisted = await ctx.buildDesktopCapabilities('check_cli', 'mytool');
  assert.equal(unlisted.available, true);
  assert.equal(unlisted.versionProbe, 'skipped_unlisted');
  assert.deepEqual(spawned, [], 'an unlisted name is resolved, never run');
  const missing = await ctx.buildDesktopCapabilities('check_cli', 'nothere');
  assert.equal(missing.available, false);
  await ctx.buildDesktopCapabilities('check_cli', 'node');
  assert.deepEqual(spawned[0], ['node', '--version']);
});
