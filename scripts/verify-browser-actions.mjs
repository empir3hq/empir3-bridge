#!/usr/bin/env node

import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {installBridgeAuthFetch, isolatedBridgeToken} from './bridge-local-auth.mjs';

const root = resolve(import.meta.dirname, '..');
const offset = process.pid % 200;
const bridgePort = 19600 + offset;
const cdpPort = 19100 + offset;
const temp = await mkdtemp(join(tmpdir(), 'empir3-browser-action-'));
const stdoutPath = join(temp, 'stdout.log');
const stderrPath = join(temp, 'stderr.log');
const output = [];

function stopTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
  }
}

async function waitForHealth() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${bridgePort}/health`);
      if (response.ok) return await response.json();
    } catch {}
    await new Promise(resolvePromise => setTimeout(resolvePromise, 300));
  }
  throw new Error('isolated CDP bridge did not become healthy');
}

async function action(body, timeoutMs = 60_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`http://127.0.0.1:${bridgePort}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload?.error || `action HTTP ${response.status}`);
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

// The welcome page belongs to the owner. Exercise clicks and typing on a
// disposable work tab where a real click must reveal the field first.
const fixture = createServer((_req,res) => {
  res.writeHead(200, {'Content-Type':'text/html'});
  res.end(`<button id="show" onclick="document.getElementById('email').hidden=false">Show field</button><input id="email" hidden>`);
});
await new Promise(resolve => fixture.listen(0,'127.0.0.1',resolve));

const child = spawn(process.execPath, ['--import', 'tsx', 'src/bridge.ts'], {
  cwd: root,
  detached: process.platform !== 'win32',
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env,
    BRIDGE_PORT: String(bridgePort),
    PW_PORT: String(bridgePort),
    CDP_PORT: String(cdpPort),
    EMPIR3_BRIDGE_NONCE: installBridgeAuthFetch({ token: isolatedBridgeToken(), ports: [bridgePort] }),
    BRIDGE_PROFILE: join(temp, 'profile'),
    BRIDGE_HEADLESS: 'true',
    EMPIR3_CHROME_AUTOLAUNCH: '1',
  },
});
child.stdout.on('data', chunk => output.push(chunk.toString()));
child.stderr.on('data', chunk => output.push(chunk.toString()));

try {
  const health = await waitForHealth();
  const response = await fetch('http://127.0.0.1:'+bridgePort+'/create-tab', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({url:'http://127.0.0.1:'+fixture.address().port+'/fixture'}),
  });
  if (!response.ok || !(await response.json()).loaded) throw new Error('Test tab did not load');
  const clicked = await action({ kind: 'click', selector: '#show' }, 30_000);
  const typed = await action({ kind: 'type', selector: '#email', text: 'rn-web-receipt@example.test' });
  if (!typed?.verified || typed?.characters !== 27) throw new Error(`type receipt failed: ${JSON.stringify(typed)}`);
  if (!clicked?.verified || !clicked?.receivedEvents?.length) throw new Error(`click receipt failed: ${JSON.stringify(clicked)}`);
  console.log(JSON.stringify({ ok: true, health: health.status, typed, clicked }, null, 2));
} catch (error) {
  console.error(error?.stack || error);
  console.error(output.join('').slice(-4000).replace(/\?launch=[^\s]+/g,'?launch=[redacted]'));
  process.exitCode = 1;
} finally {
  fixture.closeAllConnections();
  fixture.close();
  stopTree(child);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try { await rm(temp, { recursive: true, force: true }); break; }
    catch { await new Promise(resolvePromise => setTimeout(resolvePromise, 200)); }
  }
}
