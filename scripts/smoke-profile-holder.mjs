// Real Chrome holding a throwaway Bridge profile without a control connection
// (Work Board eb83f5f3). Never uses the installed profile or the user's tabs.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { installBridgeAuthFetch, isolatedBridgeToken } from './bridge-local-auth.mjs';
import { findChromePath } from '../src/chrome-path.js';
import procUtil from '../src/proc-util.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runtimeRoot = process.env.EMPIR3_TEST_RUNTIME_ROOT ? resolve(process.env.EMPIR3_TEST_RUNTIME_ROOT) : root;
const state = mkdtempSync(join(tmpdir(), 'empir3-profile-holder-'));
const profile = join(state, 'chrome-profile');
const freePort = async () => { const s = createServer(); await new Promise(ok => s.listen(0, '127.0.0.1', ok)); const { port } = s.address(); await new Promise(ok => s.close(ok)); return port; };
const [bridgePort, cdpPort, wrapperPort] = [await freePort(), await freePort(), await freePort()];
const base = `http://127.0.0.1:${bridgePort}`;
const token = isolatedBridgeToken(); installBridgeAuthFetch({ token, ports: [bridgePort] });
const offscreen = ['--window-position=-32000,-32000', '--window-size=400,300', '--no-first-run', '--no-default-browser-check'];
const ours = () => procUtil.psSnapshot().filter(p => p.cmd.includes(state) && p.pid !== process.pid);
const closeChromes = () => { for (const p of ours()) if (!/--type=/.test(p.cmd)) { try { process.kill(p.pid); } catch {} } };
const post = async (path, body = {}) => { const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, text: await r.text() }; };
const health = async () => (await fetch(`${base}/health`)).json();
const until = async (check, what, tries = 100) => { for (let i = 0; i < tries; i++) { try { const v = await check(); if (v) return v; } catch {} await delay(200); } throw new Error(what); };

let bridge, logs = '';
const foreign = spawn(findChromePath(), [...offscreen, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
try {
  await until(() => ours().length > 1, 'The foreign Chrome did not start');
  await delay(1500);
  bridge = spawn(process.execPath, runtimeRoot === root ? ['--import', 'tsx', 'src/bridge.ts'] : ['bundle-bridge.js'], {
    cwd: runtimeRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, BRIDGE_PORT: String(bridgePort), PW_PORT: String(wrapperPort), CDP_PORT: String(cdpPort), BRIDGE_PROFILE: profile, EMPIR3_BRIDGE_PROFILE: profile, EMPIR3_BRIDGE_NONCE: token, EMPIR3_BRIDGE_CONFIG_DIR: join(state, 'config') },
  });
  bridge.stdout.on('data', d => { logs += d; }); bridge.stderr.on('data', d => { logs += d; });
  await until(health, `The isolated Bridge did not answer\n${logs.slice(-1500)}`);

  const started = Date.now();
  const refused = await post('/create-tab', { url: 'https://example.com' });
  const took = Date.now() - started;
  assert.ok(refused.status >= 400, refused.text);
  assert.match(refused.text, /Close every window of that Chrome, then choose Open browser/);
  assert.ok(took < 15_000, `answered in ${took} ms`);
  assert.match((await health()).browserProblem, /cannot control it/);

  foreign.kill(); closeChromes();
  await until(() => ours().every(p => p.pid === bridge.pid || !/user-data-dir/.test(p.cmd)), 'The foreign Chrome did not close');
  await delay(500);
  const shown = await post('/show');
  assert.equal(shown.status, 200, shown.text);
  const after = await until(async () => { const h = await health(); return h.cdpConnected && h; }, 'The Bridge did not recover');
  assert.equal(after.browserProblem, undefined);
  console.log(JSON.stringify({ passed: true, refusedInMs: took, message: JSON.parse(refused.text).error, recovered: true }));
} catch (error) {
  console.error(logs.slice(-3000)); throw error;
} finally {
  closeChromes(); bridge?.kill(); foreign.kill();
}
process.exit(0);
