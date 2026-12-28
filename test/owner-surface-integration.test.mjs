// bridge-server-5-3 / 6-6, through the agent-driven Chrome: the Bridge's own
// browser may hold a signed-in console tab (the tray opens it there). Agents
// must not read, script or operate that tab, while the 127.0.0.1 lab pages
// stay fully drivable. Real Chrome, dedicated profile and ports; never touches
// the maintained Bridge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

test('real Chrome: agent work is refused on the console origin and allowed on the lab origin', {
  skip: process.env.EMPIR3_RUN_BROWSER_INTEGRATION !== '1', timeout: 120_000,
}, async () => {
  const state = await mkdtemp(join(tmpdir(), 'empir3-owner-surface-'));
  // Stands in for the wrapper: serves a "console" on localhost and a lab page
  // on 127.0.0.1, both on the wrapper port the CDP bridge is told about.
  const wrapper = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<html><head><title>${req.headers.host}${req.url}</title></head><body><button id="b">${req.url}</button></body></html>`);
  });
  await new Promise(r => wrapper.listen(0, '127.0.0.1', r));
  const wrapperPort = wrapper.address().port;
  const portFor = async () => { const s = createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; };
  const port = await portFor(), cdpPort = await portFor();
  const token = 'a'.repeat(64);
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/bridge.ts'], {
    cwd: new URL('..', import.meta.url), windowsHide: true,
    env: { ...process.env, BRIDGE_PORT: String(port), PW_PORT: String(wrapperPort), CDP_PORT: String(cdpPort), BRIDGE_PROFILE: join(state, 'profile'), EMPIR3_BRIDGE_RUNTIME_DATA_DIR: join(state, 'runtime'), BRIDGE_HEADLESS: 'true', BRIDGE_TOKEN: '', EMPIR3_BRIDGE_NONCE: token, EMPIR3_CHROME_AUTOLAUNCH: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = ''; child.stdout.on('data', c => log += c); child.stderr.on('data', c => log += c);
  const call = async (path, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, body === undefined ? { headers: { 'X-Empir3-Nonce': token } } : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Empir3-Nonce': token }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  try {
    let ready = false;
    for (let i = 0; i < 150; i++) {
      if (child.exitCode !== null) throw Error(log);
      try { const h = await call('/health'); if (h.body?.browserRunning && h.body?.cdpConnected) { ready = true; break; } } catch {}
      await new Promise(r => setTimeout(r, 200));
    }
    assert.ok(ready, log);

    const consoleTab = await call('/create-tab', { url: `http://localhost:${wrapperPort}/console` });
    assert.equal(consoleTab.status, 200, JSON.stringify(consoleTab.body));
    for (const [method, path, body] of [
      ['POST', '/evaluate', { expression: 'document.title' }],
      ['POST', '/evaluate-on-target', { targetId: consoleTab.body.targetId, expression: 'localStorage.length' }],
      ['POST', '/action', { kind: 'click', selector: '#b' }],
      ['GET', '/snapshot'],
      ['GET', '/text'],
    ]) {
      const refused = await call(path, method === 'POST' ? body : undefined);
      assert.equal(refused.status, 403, `${method} ${path}: ${JSON.stringify(refused.body)}`);
      assert.equal(refused.body?.code, 'owner_surface', path);
    }

    const labTab = await call('/create-tab', { url: `http://127.0.0.1:${wrapperPort}/desktop-test` });
    assert.equal(labTab.status, 200, JSON.stringify(labTab.body));
    const evaluated = await call('/evaluate', { expression: 'location.pathname' });
    assert.equal(evaluated.status, 200, JSON.stringify(evaluated.body));
    assert.equal(evaluated.body?.result, '/desktop-test');
    assert.equal((await call('/snapshot')).status, 200, 'the lab page stays drivable');
    // An explicit target on the console tab is refused even when the current tab is a lab page.
    const explicit = await call('/evaluate-on-target', { targetId: consoleTab.body.targetId, expression: '1' });
    assert.equal(explicit.status, 403);
  } finally {
    try {
      const v = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
      await new Promise(resolve => { const ws = new WebSocket(v.webSocketDebuggerUrl); const timer = setTimeout(() => { ws.terminate(); resolve(); }, 2000); ws.on('error', () => { clearTimeout(timer); resolve(); }); ws.on('open', () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }))); ws.on('close', () => { clearTimeout(timer); resolve(); }); });
    } catch {}
    child.kill();
    await new Promise(r => setTimeout(r, 500));
    wrapper.closeAllConnections(); await new Promise(r => wrapper.close(r));
    await rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
});
