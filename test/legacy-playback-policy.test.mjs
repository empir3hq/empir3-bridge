// bridge-server-6-8 (2026-12-08 audit). Legacy (v1) recordings replay through
// raw CDP calls. Each step must now re-check the owner's pause/lockdown and
// the step's own command policy, like a v2 step, and stop at the first refusal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadServer, serverFunctionText } from './helpers/server-slice.mjs';

function playbackHarness({ policy = () => null, check = () => {}, recording } = {}) {
  const cdp = [];
  const playbackControl = { stop: false, paused: false, seekTo: null, stepOnce: false, speed: 10, current: 0, total: 0, name: '', action: '', ref: '' };
  const legacy = recording || { name: 'legacy', actions: [1, 2, 3].map(n => ({ action: 'click', ref: `e${n}`, delay: 0 })), variables: [] };
  const ctx = loadServer(['LEGACY_PLAYBACK_STEP_TYPES', 'legacyPlaybackStepDenial', 'playRecording'], {
    cdpConnected: true, isPlaying: false, RECORDINGS_DIR: '/rec', join: (...p) => p.join('/'),
    safeFlatResourceName: name => (name.endsWith('.json') ? name : `${name}.json`), existsSync: () => true,
    readFileSync: () => JSON.stringify(legacy),
    getControlLimits: () => ({ recordingSteps: 100, recordingTimeoutMs: 60000 }),
    playbackControl, resetPlaybackControl: () => Object.assign(playbackControl, { stop: false, paused: false, seekTo: null, stepOnce: false }),
    broadcastToOverlay: () => {}, transportSnapshot: () => ({}),
    safeBrowserNavigationUrl: async u => u,
    cdpPost: async (path, body) => { cdp.push([path, body?.ref]); return {}; },
    cdpGet: async () => ({ tabs: [] }), getSnapshot: async () => [],
    console: { log() {} }, setTimeout, Date, URL,
    controlRuntime: { check },
    enforceCommandPolicy: policy,
  });
  return { ctx, cdp, play: (source = 'empir3') => ctx.playRecording('legacy', 10, {}, source, 100) };
}

test('legacy playback stops when a step permission is revoked mid-run', async () => {
  let n = 0;
  const h = playbackHarness({ policy: (cmd) => (cmd.type === 'click' && ++n === 2 ? { success: false, error: 'empir3 policy denies Execute — change at app.empir3.com/settings' } : null) });
  const result = await h.play();
  assert.equal(h.cdp.filter(c => c[0] === '/action').length, 1);
  assert.equal(result.stopped, true);
  assert.match(result.results.at(-1).error, /empir3 policy denies Execute/);
  assert.equal(result.results.at(-1).ok, false);
});

test('legacy playback stops when control is paused between steps', async () => {
  let n = 0;
  const h = playbackHarness({ check: () => { if (++n === 2) throw new Error('control_paused: the owner paused agent control'); } });
  const result = await h.play();
  assert.equal(h.cdp.filter(c => c[0] === '/action').length, 1);
  assert.match(result.results.at(-1).error, /control_paused/);
});

test('legacy playback still replays an older recording when everything is allowed', async () => {
  const h = playbackHarness();
  const result = await h.play();
  assert.equal(h.cdp.filter(c => c[0] === '/action').length, 3);
  assert.equal(result.passed, 3);
  assert.equal(result.stopped, false);
});

test('legacy playback refuses the start navigation without Write', async () => {
  const h = playbackHarness({
    recording: { name: 'legacy', startUrl: 'https://example.com/app', actions: [{ action: 'click', ref: 'e1', delay: 0 }], variables: [] },
    policy: (cmd) => (cmd.type === 'navigate' ? { success: false, error: 'Permission denied: Write disabled' } : null),
  });
  const result = await h.play();
  assert.equal(result.success, false);
  assert.match(result.error, /Write disabled/);
  assert.deepEqual(h.cdp, []);
});

test('the legacy loop gates each step before it acts', () => {
  const text = serverFunctionText('playRecording');
  const legacyStart = text.indexOf('const goToStart');
  const gate = text.indexOf('legacyPlaybackStepDenial(act.action', legacyStart);
  assert.ok(gate > legacyStart, 'per-step gate present');
  assert.ok(gate < text.indexOf('switch (act.action)', legacyStart), 'gate runs before the step acts');
});
