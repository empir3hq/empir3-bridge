import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { createRequire } from 'node:module';
const { newChallenge, verifyIdentityProof } = createRequire(import.meta.url)('../src/local-token.js');
const KEY_IN_HANDOFF = /localStorage\.setItem\(STORE, "([0-9a-f]{32}\.[0-9a-f]{64})"\)/;

const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/(.:)/, '$1'));

async function waitForServer(baseUrl, child) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`isolated server exited with ${child.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/api/status`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolveWait => setTimeout(resolveWait, 100));
  }
  throw new Error('isolated server did not become ready');
}

function socketOutcome(url, origin, accepted, headers = {}) {
  return new Promise((resolveOutcome, reject) => {
    // A subprotocol is requested the way a browser does, so the client accepts
    // the server's echo.
    const { 'Sec-WebSocket-Protocol': protocol, ...rest } = headers;
    const ws = new WebSocket(url, protocol ? [protocol] : [], { ...(origin ? { origin } : {}), headers: rest });
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch {}
      reject(new Error(`websocket outcome timed out for ${url}`));
    }, 5_000);
    let opened = false;
    ws.on('unexpected-response', (_request, response) => {
      clearTimeout(timer);
      response.resume();
      ws.terminate();
      resolveOutcome({ opened, httpStatus: response.statusCode });
    });
    ws.on('open', () => {
      opened = true;
      if (accepted) ws.close(1000, 'test complete');
    });
    ws.on('error', error => {
      if (!accepted) return;
      clearTimeout(timer);
      reject(error);
    });
    ws.on('close', (code, reason) => {
      clearTimeout(timer);
      resolveOutcome({ opened, code, reason: reason.toString() });
    });
  });
}

test('isolated server rejects hostile browser roles and tombstones overlay scripts', { timeout: 60_000 }, async () => {
  const tempRoot = realpathSync(tmpdir());
  const state = realpathSync(mkdtempSync(join(tempRoot, 'empir3-browser-boundary-')));
  assert.equal(dirname(state), tempRoot);
  assert.ok(basename(state).startsWith('empir3-browser-boundary-'));
  const port = 34_000 + Math.floor(Math.random() * 1_000);
  const cdpPort = port + 1_500;
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = 'e'.repeat(64);
  const auth = { 'X-Empir3-Nonce': token };
  // Import the loader in the owned server process, without a launcher child.
  const startServer = () => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      cwd: root,
      env: {
        ...process.env,
        PW_PORT: String(port),
        EMPIR3_BRIDGE_PORT: String(cdpPort),
        EMPIR3_BRIDGE_RUNTIME_DATA_DIR: join(state, 'runtime'),
        APPDATA: join(state, 'appdata'),
        LOCALAPPDATA: join(state, 'localappdata'),
        EMPIR3_WS_URL: '',
        EMPIR3_AUTH_TOKEN: '',
        EMPIR3_BRIDGE_NO_CHROME_AUTOLAUNCH: '1',
        // Isolated token: the test never reads or rewrites the owner's file.
        EMPIR3_BRIDGE_NONCE: token,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.resume();
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    const close = new Promise(resolveClose => child.once('close', resolveClose));
    const stop = async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      let timer;
      try { await Promise.race([close, new Promise(resolveWait => { timer = setTimeout(resolveWait, 3_000); })]); }
      finally { clearTimeout(timer); }
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await close; }
    };
    return { child, stop, closed: () => child.exitCode !== null || child.signalCode !== null };
  };
  let stderr = '';
  let server = startServer();
  let child = server.child;

  const consoleBase = `http://localhost:${port}`;
  try {
    await waitForServer(baseUrl, child);

    // Without a console session the page is a locked notice: no control
    // socket, no account data, no token.
    const locked = await fetch(`${baseUrl}/`);
    assert.equal(locked.status, 200);
    assert.match(locked.headers.get('content-security-policy') || '', /script-src 'nonce-/);
    const lockedHtml = await locked.text();
    assert.doesNotMatch(lockedHtml, /role=control/);
    assert.ok(!lockedHtml.includes(token));

    // Native callers without the token: liveness only.
    const publicStatus = await (await fetch(`${baseUrl}/api/status`)).json();
    assert.equal(publicStatus.engine, 'empir3-bridge');
    assert.equal(Object.hasOwn(publicStatus, 'currentUrl'), false, 'no tab URLs for anonymous callers');
    assert.equal((await fetch(`${baseUrl}/api/settings/state`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bridge: { globalSafety: { execute: true } } }) })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/settings/state`, { method: 'POST', headers: { Origin: `http://localhost:${port}`, 'Content-Type': 'application/json' }, body: '{}' })).status, 401, 'a forged console Origin is not a credential');
    // A leaked token is useless to a web page: query strings and foreign
    // origins never authorize, and preflights get no CORS grant.
    const evilPost = await fetch(`${baseUrl}/api/settings/state?nonce=${token}`, { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'text/plain', ...auth }, body: '{"bridge":{"globalSafety":{"execute":true}}}' });
    assert.equal(evilPost.status, 403);
    const preflight = await fetch(`${baseUrl}/api/settings/state`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Headers': 'x-empir3-nonce' } });
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);
    const settingsAfter = await (await fetch(`${baseUrl}/api/settings/state`, { headers: auth })).json();
    assert.notEqual(settingsAfter.bridge?.globalSafety?.execute, true, 'refused requests changed nothing');

    // Identity: HMAC proof of a fresh challenge, the token never returned.
    const challenge = newChallenge();
    const health = await (await fetch(`${baseUrl}/api/health?challenge=${challenge}`)).json();
    assert.ok(verifyIdentityProof(token, challenge, health.proof, { service: 'wrapper', host: '127.0.0.1', port }));
    const identity = await fetch(`${baseUrl}/api/identity`, { headers: auth });
    assert.equal(identity.status, 200);
    assert.ok(!(await identity.text()).includes(token));

    // Identity proofs name the listener: one from this wrapper is useless to a
    // client that dialed a scale sibling's port or the CDP bridge.
    const relayChallenge = newChallenge();
    const relayed = await (await fetch(`${baseUrl}/api/health?challenge=${relayChallenge}`)).json();
    assert.equal(verifyIdentityProof(token, relayChallenge, relayed.proof, { service: 'wrapper', host: '127.0.0.1', port: port + 100 }), false);
    assert.equal(verifyIdentityProof(token, relayChallenge, relayed.proof, { service: 'cdp', host: '127.0.0.1', port }), false);

    // Console sign-in: a single-use launch link minted by a token holder.
    assert.equal((await fetch(`${baseUrl}/api/ui-session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"path":"/"}' })).status, 401);
    const minted = await (await fetch(`${baseUrl}/api/ui-session`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{"path":"/"}' })).json();
    const launch = new URL(minted.url);
    assert.equal(launch.hostname, 'localhost');
    assert.ok(!minted.url.includes(token));
    const launchPath = `${consoleBase}${launch.pathname}${launch.search}`;
    const signIn = await fetch(launchPath, { redirect: 'manual' });
    assert.equal(signIn.status, 200, 'the launch link renders the page itself (no extra navigation)');
    assert.match(signIn.headers.get('content-security-policy') || '', /script-src 'nonce-[^']+'.*frame-ancestors 'none'/);
    const setCookie = signIn.headers.get('set-cookie') || '';
    assert.match(setCookie, /^empir3_bridge_ui=[0-9a-f]{32}\.[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+/);
    const cookie = setCookie.split(';')[0];
    const handoff = await signIn.text();
    assert.ok(!handoff.includes(token), 'the handoff never carries the token');
    const sessionKey = handoff.match(KEY_IN_HANDOFF)?.[1];
    assert.ok(sessionKey, 'the API key goes to localStorage, not a cookie');
    assert.notEqual(sessionKey, cookie.split('=')[1], 'the page cookie and the API key are different secrets');
    assert.match(handoff, /history\.replaceState\(null, '', "\/"\)/, 'the launch link leaves the address bar');
    assert.match(handoff, /role=control/, 'the signed-in dashboard itself');
    const replay = await fetch(launchPath, { redirect: 'manual' });
    assert.equal(replay.status, 302);
    assert.equal(replay.headers.get('set-cookie'), null, 'a launch link works once');
    const sameOrigin = { Origin: `http://localhost:${port}`, 'Sec-Fetch-Site': 'same-origin' };
    const keyed = { ...sameOrigin, 'X-Empir3-Session': sessionKey };

    const dashboard = await fetch(`${baseUrl}/`, { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(dashboard.status, 200);
    assert.match(dashboard.headers.get('content-security-policy') || '', /script-src 'nonce-/);
    const dashboardHtml = await dashboard.text();
    assert.match(dashboardHtml, /role=control/);
    assert.ok(!dashboardHtml.includes(token));
    assert.ok(!dashboardHtml.includes(sessionKey), 'pages never embed the session key');

    const consolePage = await fetch(`${baseUrl}/console`, { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(consolePage.status, 200);
    assert.match(consolePage.headers.get('content-security-policy') || '', /script-src 'nonce-[^']+'.*frame-ancestors 'none'/);
    assert.equal(consolePage.headers.get('x-frame-options'), 'DENY');
    const consoleHtml = await consolePage.text();
    assert.ok(!consoleHtml.includes(token), 'console HTML does not embed the secret');
    assert.doesNotMatch(consoleHtml, / on(click|change|input|submit|load|error)="/);
    for (const tag of consoleHtml.matchAll(/<script\b[^>]*>/g)) assert.match(tag[0], /nonce="/, tag[0]);

    // the page cookie alone never opens an API: browsers send it to every
    // localhost port, so a listener another account runs may receive it.
    assert.equal((await fetch(`${baseUrl}/api/settings/state`, { headers: { Cookie: cookie, ...sameOrigin } })).status, 401, 'a replayed page cookie opens no API');
    assert.equal((await fetch(`${baseUrl}/api/settings/state`, { headers: keyed })).status, 200, 'the console session key from its own origin works');
    assert.equal((await fetch(`${baseUrl}/api/settings/state`, { headers: { 'X-Empir3-Session': sessionKey } })).status, 401, 'the session key is a same-origin browser credential');
    assert.equal((await fetch(`${baseUrl}/api/settings/state`, { headers: { ...keyed, 'X-Empir3-Session': `${sessionKey.slice(0, 33)}${'0'.repeat(64)}` } })).status, 401);
    // A console reached from another site's link trades its key for a page cookie.
    const pageCookie = await fetch(`${baseUrl}/api/ui-session/page`, { method: 'POST', headers: keyed });
    assert.equal(pageCookie.status, 200);
    assert.match(pageCookie.headers.get('set-cookie') || '', /^empir3_bridge_ui=[0-9a-f]{32}\.[0-9a-f]{64};/);
    assert.equal((await fetch(`${baseUrl}/api/ui-session/page`, { method: 'POST', headers: { ...sameOrigin, Cookie: cookie } })).status, 401, 'a page cookie cannot mint itself an API key');
    // The owner-only console opener needs the token, not a console session.
    assert.equal((await fetch(`${baseUrl}/api/browser/open-console`, { method: 'POST', headers: { ...keyed, 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
    // Owner approval of a browser prompt needs the human console, not a token.
    const approve = await fetch(`${baseUrl}/api/browser-prompt-approve`, { method: 'POST', headers: { ...auth, Origin: `http://localhost:${port}`, 'Content-Type': 'application/json' }, body: '{"requestId":"invented"}' });
    assert.equal(approve.status, 400);
    assert.match((await approve.json()).error, /owner panel/);

    // Lab pages agents drive live on 127.0.0.1, never the console's origin.
    const labRedirect = await fetch(`${consoleBase}/desktop-test`, { redirect: 'manual' });
    assert.equal(labRedirect.status, 302);
    assert.equal(labRedirect.headers.get('location'), `http://127.0.0.1:${port}/desktop-test`);
    const labPage = await fetch(`${baseUrl}/desktop-test`, { redirect: 'manual' });
    assert.equal(labPage.status, 200);
    // Sandboxed (opaque origin, b4) and unframeable (b3) in one CSP header.
    const labCsp = labPage.headers.get('content-security-policy') || '';
    assert.match(labCsp, /^sandbox allow-scripts[^;]*;/);
    assert.doesNotMatch(labCsp, /allow-same-origin/);
    assert.match(labCsp, /frame-ancestors 'none'/);
    assert.equal(labPage.headers.get('x-frame-options'), 'DENY');

    assert.equal((await fetch(`${baseUrl}/overlay.js`)).status, 401, 'nothing beyond liveness and page shells without a credential');
    const overlay = await fetch(`${baseUrl}/overlay.js`, { headers: auth });
    assert.equal(overlay.status, 410);
    assert.equal((await overlay.json()).controlUrl, `http://localhost:${port}/`);

    const wsBase = `ws://127.0.0.1:${port}`;
    const hostileCli = await socketOutcome(`${wsBase}?role=cli`, 'https://malicious.example', false, auth);
    assert.equal(hostileCli.opened, false);
    assert.equal(hostileCli.httpStatus, 403);

    const hostileControl = await socketOutcome(`${wsBase}?role=control`, 'https://malicious.example', false, { Cookie: cookie, 'Sec-WebSocket-Protocol': `empir3.session.${sessionKey}` });
    assert.equal(hostileControl.opened, false);
    assert.equal(hostileControl.httpStatus, 403);

    const anonymousControl = await socketOutcome(`${wsBase}?role=control`, `http://localhost:${port}`, false);
    assert.equal(anonymousControl.opened, false);
    assert.equal(anonymousControl.httpStatus, 401, 'a forged console Origin cannot open the control socket');

    const cookieOnlyControl = await socketOutcome(`${wsBase}?role=control`, `http://localhost:${port}`, false, { Cookie: cookie });
    assert.equal(cookieOnlyControl.httpStatus, 401, 'the page cookie cannot open the control socket');

    const retiredOverlay = await socketOutcome(`${wsBase}?role=overlay`, `http://localhost:${port}`, false, { 'Sec-WebSocket-Protocol': `empir3.session.${sessionKey}` });
    assert.equal(retiredOverlay.code, 1008);
    assert.match(retiredOverlay.reason, /unsupported browser socket role/);

    const trustedControl = await socketOutcome(`${wsBase}?role=control`, `http://localhost:${port}`, true, { 'Sec-WebSocket-Protocol': `empir3.session.${sessionKey}` });
    assert.equal(trustedControl.opened, true, 'the console key, offered as a subprotocol, opens the control socket');

    const anonymousCli = await socketOutcome(`${wsBase}?role=cli`, '', false);
    assert.equal(anonymousCli.opened, false);
    assert.equal(anonymousCli.httpStatus, 401, 'native cli needs the token');

    const queryTokenCli = await socketOutcome(`${wsBase}?role=cli&nonce=${token}`, '', false);
    assert.equal(queryTokenCli.httpStatus, 401, 'the token is never accepted from a URL');

    const nativeCli = await socketOutcome(`${wsBase}?role=cli`, '', true, auth);
    assert.equal(nativeCli.opened, true);

    // a Bridge restart signs every console out: sessions live only in the
    // running server's memory, even though the token is unchanged.
    await server.stop();
    server = startServer();
    child = server.child;
    await waitForServer(baseUrl, child);
    assert.equal((await fetch(`${baseUrl}/api/settings/state`, { headers: keyed })).status, 401, 'a session key from before the restart is refused');
    const afterRestart = await fetch(`${baseUrl}/`, { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' } });
    assert.doesNotMatch(await afterRestart.text(), /role=control/, 'a page cookie from before the restart renders the locked page');
    assert.equal((await fetch(`${baseUrl}/api/ui-session/page`, { method: 'POST', headers: keyed })).status, 401);
    const staleControl = await socketOutcome(`${wsBase}?role=control`, `http://localhost:${port}`, false, { 'Sec-WebSocket-Protocol': `empir3.session.${sessionKey}` });
    assert.equal(staleControl.httpStatus, 401);
  } finally {
    await server.stop();
    assert.equal(server.closed(), true, 'preserve fixture files until the owned server closes');
    assert.equal(realpathSync(state), state, 'fixture path must not be replaced');
    assert.equal(dirname(state), tempRoot);
    rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  assert.equal(stderr.includes('EADDRINUSE'), false, stderr);
});
