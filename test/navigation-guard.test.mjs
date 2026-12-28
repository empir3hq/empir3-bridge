// The wrapper validated only the first URL an agent asked for; a public page
// could then redirect, link or script the agent's tab into loopback/LAN space
// or the Bridge console. The CDP bridge now arms every agent-navigated tab
// with a Fetch request-stage guard. These tests drive the real guard with a
// fake CDP session that emits the events Chrome sends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createNavigationGuard, NAVIGATION_GUARD_PATTERNS, FRAME_AUTO_ATTACH } from '../src/browser-navigation-guard.mjs';

function fakeChrome({ dns = {}, enableFails = false, dnsTimeoutMs, respond = () => undefined } = {}) {
  const sessions = new Map();
  const lookups = [];
  const guard = createNavigationGuard({
    openSession: async (targetId) => {
      const listeners = new Set();
      const sent = [];
      const session = {
        targetId, sent, closed: false,
        // sessionId addresses a flattened child (cross-site frame) session.
        send: async (method, params, _timeoutMs, sessionId) => {
          sent.push(sessionId ? [method, params, sessionId] : [method, params]);
          if (method === 'Fetch.enable' && enableFails && !sessionId) throw new Error('Fetch unavailable');
          const answer = respond(method, params, sessionId);
          if (answer instanceof Error) throw answer;
          // Chrome: a page target's main frame id is its target id.
          if (answer === undefined && method === 'Page.getFrameTree') return { frameTree: { frame: { id: targetId } } };
          return answer ?? {};
        },
        onEvent: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
        close: () => { session.closed = true; for (const l of listeners) l({ method: 'Bridge.sessionClosed' }); listeners.clear(); },
        emit: (event) => { for (const l of listeners) l(event); },
      };
      sessions.set(targetId, session);
      return session;
    },
    lookup: async (hostname) => {
      lookups.push(hostname);
      const answer = dns[hostname];
      if (answer instanceof Error) throw answer;
      if (answer === 'hang') return new Promise(() => {});
      return (answer || ['93.184.216.34']).map(address => ({ address }));
    },
    ports: () => ({ allowedLocalPorts: [3006], protectedLocalPorts: [9867, 9222] }),
    devConsoleOverride: () => false,
    dnsTimeoutMs,
  });
  /** Emit a paused document request and wait for the guard's verdict. The
   *  page's own requests carry its main frame id (= the target id) unless the
   *  test says otherwise; `sessionId` emits it from a child frame session. */
  async function request(targetId, url, extra = {}, waitMs = 2000, sessionId) {
    const session = sessions.get(targetId);
    const requestId = `r-${session.sent.length}-${Math.random()}`;
    session.emit({ method: 'Fetch.requestPaused', ...(sessionId ? { sessionId } : {}), params: { requestId, request: { url }, frameId: targetId, resourceType: 'Document', ...extra } });
    for (const deadline = Date.now() + waitMs; Date.now() < deadline;) {
      const verdict = session.sent.find(([method, params]) => params?.requestId === requestId && method !== 'Fetch.enable');
      if (verdict) {
        assert.equal(verdict[2], sessionId, `${url}: answered on the session it was paused on`);
        return verdict[0] === 'Fetch.continueRequest' ? 'continue' : `fail:${verdict[1].errorReason}`;
      }
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error(`no verdict for ${url}`);
  }
  return { guard, sessions, lookups, request };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test('arming enables request-stage interception of the tab document loads', async () => {
  const c = fakeChrome();
  await c.guard.arm('tab', { allowedOrigins: [] });
  assert.deepEqual(c.sessions.get('tab').sent[0], ['Fetch.enable', { patterns: NAVIGATION_GUARD_PATTERNS }]);
  assert.deepEqual(NAVIGATION_GUARD_PATTERNS, [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }]);
  assert.equal(c.guard.isArmed('tab'), true);
  await Promise.all([c.guard.arm('tab'), c.guard.arm('tab')]);
  assert.equal(c.sessions.get('tab').sent.filter(([m]) => m === 'Fetch.enable').length, 1, 'one guard session per tab');
});

test('redirect into private space is blocked after the first URL', async () => {
  const c = fakeChrome();
  await c.guard.arm('tab', { allowedOrigins: [] });
  const started = Date.now();
  assert.equal(await c.request('tab', 'https://example.com/login'), 'continue');
  for (const hop of ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:8080/', 'http://10.255.0.1/', 'http://192.168.1.1/admin',
    'http://[::ffff:7f00:1]:3000/', 'http://[64:ff9b::a9fe:a9fe]/', 'file:///C:/Users/u/.ssh/id_rsa']) {
    assert.equal(await c.request('tab', hop, { redirectedRequestId: 'r0' }), 'fail:BlockedByClient', hop);
  }
  const blocked = c.guard.blockedSince('tab', started);
  assert.equal(blocked.url, 'file:///C:/Users/u/.ssh/id_rsa');
  assert.match(blocked.reason, /file: is blocked/);
});

test('a blocked subframe fails only that frame; the page navigation is not reported as blocked', async () => {
  // DNS sinkholes (Pi-hole, AdGuard Home, NextDNS) answer 0.0.0.0 for ad and
  // tracker hosts; dead ad hosts do not resolve at all. A public page that
  // embeds one must still load for the agent.
  const c = fakeChrome({ dns: { 'ads.does-not-exist.invalid': new Error('ENOTFOUND'), 'tracker.example': ['0.0.0.0'] } });
  await c.guard.arm('tab', { allowedOrigins: [] });
  const started = Date.now();
  assert.equal(await c.request('tab', 'https://news.example/article'), 'continue');
  for (const frame of ['http://ads.does-not-exist.invalid/slot', 'http://0.0.0.0/slot', 'https://tracker.example/pixel', 'http://192.168.1.1/']) {
    assert.equal(await c.request('tab', frame, { frameId: 'ad-frame' }), 'fail:BlockedByClient', `${frame}: the frame itself is still refused`);
  }
  assert.equal(c.guard.blockedSince('tab', started), null, 'refused frames are not a refused navigation');
  assert.deepEqual(c.guard.frameBlocksSince('tab', started).map(b => b.url),
    ['http://ads.does-not-exist.invalid/slot', 'http://0.0.0.0/slot', 'https://tracker.example/pixel', 'http://192.168.1.1/']);
  // The tab's own navigation (main frame id = target id) is still a refused navigation.
  assert.equal(await c.request('tab', 'http://10.255.0.1/'), 'fail:BlockedByClient');
  assert.equal(c.guard.blockedSince('tab', started)?.url, 'http://10.255.0.1/');
  // No frame id on the request: read as the main frame (refusing is the safe reading).
  const unknown = Date.now();
  assert.equal(await c.request('tab', 'http://10.255.0.2/', { frameId: undefined }), 'fail:BlockedByClient');
  assert.equal(c.guard.blockedSince('tab', unknown)?.url, 'http://10.255.0.2/');
  // A flood of refused frames cannot push out the record of a refused navigation.
  for (let i = 0; i < 30; i++) await c.request('tab', `http://0.0.0.0/slot${i}`, { frameId: 'ad-frame' });
  assert.equal(c.guard.blockedSince('tab', unknown)?.url, 'http://10.255.0.2/');
});

test('when the frame id is not the target id, the live frame tree decides whether it is the main frame', async () => {
  const c = fakeChrome({ respond: (method) => method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'swapped-main' } } } : undefined });
  await c.guard.arm('tab', {});
  const started = Date.now();
  assert.equal(await c.request('tab', 'http://10.255.0.1/', { frameId: 'child' }), 'fail:BlockedByClient');
  assert.equal(c.guard.blockedSince('tab', started), null);
  assert.equal(await c.request('tab', 'http://10.255.0.3/', { frameId: 'swapped-main' }), 'fail:BlockedByClient');
  assert.equal(c.guard.blockedSince('tab', started)?.url, 'http://10.255.0.3/');
  const broken = fakeChrome({ respond: (method) => method === 'Page.getFrameTree' ? new Error('no frame tree') : undefined });
  await broken.guard.arm('tab', {});
  const t = Date.now();
  assert.equal(await broken.request('tab', 'http://10.255.0.4/', { frameId: 'who-knows' }), 'fail:BlockedByClient');
  assert.equal(broken.guard.blockedSince('tab', t)?.url, 'http://10.255.0.4/', 'unknown frame tree: refuse the navigation');
});

test('cross-site frames are attached paused, guarded, then released; their own navigations are held to the policy', async () => {
  const c = fakeChrome();
  await c.guard.arm('tab', { allowedOrigins: ['http://localhost:4100'] });
  const page = c.sessions.get('tab');
  assert.deepEqual(page.sent[1], ['Target.setAutoAttach', { ...FRAME_AUTO_ATTACH, filter: [{ type: 'iframe', exclude: false }, { exclude: true }] }],
    'the page session follows cross-site frames, paused on start');
  assert.deepEqual(FRAME_AUTO_ATTACH, { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });

  page.emit({ method: 'Target.attachedToTarget', params: { sessionId: 'S1', targetInfo: { type: 'iframe', targetId: 'F1' }, waitingForDebugger: true } });
  await settle();
  const child = page.sent.filter(([, , sessionId]) => sessionId === 'S1').map(([method]) => method);
  assert.deepEqual(child, ['Fetch.enable', 'Target.setAutoAttach', 'Runtime.runIfWaitingForDebugger'], 'guard first (nested frames too), then let it run');
  assert.deepEqual(page.sent.find(([m, , s]) => m === 'Fetch.enable' && s === 'S1')[1], { patterns: NAVIGATION_GUARD_PATTERNS });

  const started = Date.now();
  // The frame navigates itself (location = ...) to a loopback service.
  assert.equal(await c.request('tab', 'http://127.0.0.1:8080/admin', { frameId: 'F1' }, 2000, 'S1'), 'fail:BlockedByClient');
  assert.equal(await c.request('tab', 'http://localhost:3006/console', { frameId: 'F1' }, 2000, 'S1'), 'fail:BlockedByClient');
  assert.equal(await c.request('tab', 'http://localhost:4100/inner', { frameId: 'F1' }, 2000, 'S1'), 'continue', 'owner-approved origin');
  assert.equal(await c.request('tab', 'https://widgets.example/next', { frameId: 'F1' }, 2000, 'S1'), 'continue');
  assert.equal(c.guard.blockedSince('tab', started), null, 'a frame is never the page navigation');
  assert.equal(c.guard.frameBlocksSince('tab', started).length, 2);

  // An existing frame (attached when an existing tab is armed) is not paused.
  page.emit({ method: 'Target.attachedToTarget', params: { sessionId: 'S2', targetInfo: { type: 'iframe' }, waitingForDebugger: false } });
  await settle();
  assert.deepEqual(page.sent.filter(([, , s]) => s === 'S2').map(([m]) => m), ['Fetch.enable', 'Target.setAutoAttach']);
});

test('a cross-site frame whose requests cannot be held never runs; other auto-attached targets are released', async () => {
  const c = fakeChrome({ respond: (method, _p, sessionId) => method === 'Fetch.enable' && sessionId === 'S1' ? new Error('no Fetch in frame') : undefined });
  await c.guard.arm('tab', {});
  const page = c.sessions.get('tab');
  page.emit({ method: 'Target.attachedToTarget', params: { sessionId: 'S1', targetInfo: { type: 'iframe' }, waitingForDebugger: true } });
  page.emit({ method: 'Target.attachedToTarget', params: { sessionId: 'W1', targetInfo: { type: 'worker' }, waitingForDebugger: true } });
  await settle();
  assert.deepEqual(page.sent.filter(([, , s]) => s === 'S1').map(([m]) => m), ['Fetch.enable'], 'left paused, never released unguarded');
  assert.deepEqual(page.sent.filter(([, , s]) => s === 'W1').map(([m]) => m), ['Runtime.runIfWaitingForDebugger']);
  assert.ok(page.sent.some(([m, p, s]) => m === 'Target.detachFromTarget' && p.sessionId === 'W1' && s === undefined));
});

test('an older Chrome without target filters still follows cross-site frames', async () => {
  const c = fakeChrome({ respond: (method, params) => method === 'Target.setAutoAttach' && params.filter ? new Error('Invalid parameters: filter') : undefined });
  await c.guard.arm('tab', {});
  const attach = c.sessions.get('tab').sent.filter(([m]) => m === 'Target.setAutoAttach').map(([, p]) => p);
  assert.deepEqual(attach, [{ ...FRAME_AUTO_ATTACH, filter: [{ type: 'iframe', exclude: false }, { exclude: true }] }, { ...FRAME_AUTO_ATTACH }]);
  // Frame following is best-effort; it never turns arming into a failure.
  const none = fakeChrome({ respond: (method) => method === 'Target.setAutoAttach' ? new Error('unsupported') : undefined });
  await none.guard.arm('tab', {});
  assert.equal(none.guard.isLive('tab'), true);
});

test('link clicks and in-page navigation into the Bridge console are blocked even when the owner allowlisted the origin', async () => {
  const c = fakeChrome();
  await c.guard.arm('tab', { allowedOrigins: ['http://localhost:3006', 'http://localhost:3000'] });
  for (const url of ['http://localhost:3006/console', 'http://127.0.0.1:3006/api/settings/state', 'http://[::1]:3006/welcome', 'http://localhost:9867/', 'http://127.0.0.1:9222/json']) {
    assert.equal(await c.request('tab', url), 'fail:BlockedByClient', url);
  }
  assert.equal(await c.request('tab', 'http://localhost:3006/desktop-test'), 'continue', 'sandboxed rehearsal page');
  assert.equal(await c.request('tab', 'http://localhost:3000/app'), 'continue', 'owner-approved dev origin');
});

test('hostnames are resolved: private answers and unresolvable hosts are refused', async () => {
  const c = fakeChrome({ dns: { 'rebind.example': ['93.184.216.34', '127.0.0.1'], 'nx.example': new Error('ENOTFOUND'), 'internal.example': ['10.1.2.3'], 'mapped.example': ['::ffff:192.168.0.1'] } });
  await c.guard.arm('tab', { allowedOrigins: ['https://internal.example'] });
  assert.equal(await c.request('tab', 'https://rebind.example/'), 'fail:BlockedByClient');
  assert.equal(await c.request('tab', 'https://mapped.example/'), 'fail:BlockedByClient');
  assert.equal(await c.request('tab', 'https://nx.example/'), 'fail:BlockedByClient');
  assert.equal(await c.request('tab', 'https://internal.example/'), 'continue', 'allowlisted origin skips the private-DNS check');
  assert.equal(await c.request('tab', 'https://public.example/'), 'continue');
  await c.request('tab', 'https://public.example/again');
  assert.equal(c.lookups.filter(h => h === 'public.example').length, 1, 'answers are cached briefly');
});

test('long OAuth query strings and non-network schemes are not refused', async () => {
  const c = fakeChrome();
  await c.guard.arm('tab', {});
  assert.equal(await c.request('tab', `https://accounts.example/callback?state=${'x'.repeat(9000)}`), 'continue');
  for (const url of ['about:blank', 'data:text/html,hi', 'blob:https://example.com/0f0e', 'chrome-error://chromewebdata/']) {
    assert.equal(await c.request('tab', url), 'continue', url);
  }
});

test('a malformed policy narrows to "nothing allowlisted"; it never widens', async () => {
  const c = fakeChrome();
  await c.guard.arm('tab', { allowedOrigins: ['http://localhost:3000'] });
  await c.guard.arm('tab', { allowedOrigins: 'http://localhost:3000' });
  assert.equal(await c.request('tab', 'http://localhost:3000/'), 'fail:BlockedByClient');
  await c.guard.arm('tab', { allowedOrigins: ['http://localhost:3006'], allowBridgeConsole: true });
  assert.equal(await c.request('tab', 'http://localhost:3006/console'), 'fail:BlockedByClient', 'the QA override also needs the env in this process');
});

test('a popup opened by an armed tab is armed; other new tabs are not', async () => {
  const c = fakeChrome();
  await c.guard.arm('agent', { allowedOrigins: [] });
  assert.equal(c.guard.adoptPopup('agent', 'popup'), true);
  assert.equal(c.guard.adoptPopup('users-tab', 'other'), false);
  assert.equal(c.guard.adoptPopup(undefined, 'other'), false);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(c.guard.isArmed('popup'), true);
  assert.equal(c.guard.isArmed('other'), false);
  assert.equal(await c.request('popup', 'http://192.168.1.1/'), 'fail:BlockedByClient');
});

test('the guard fails closed: no Fetch, no navigation; a hung resolver still answers', async () => {
  const c = fakeChrome({ enableFails: true });
  await assert.rejects(c.guard.arm('tab', {}), /Fetch unavailable/);
  assert.equal(c.guard.isLive('tab'), false);
  const slow = fakeChrome({ dns: { 'slow.example': 'hang' }, dnsTimeoutMs: 50 });
  await slow.guard.arm('tab', {});
  assert.equal(await slow.request('tab', 'https://slow.example/'), 'fail:BlockedByClient');
});

test('closing or forgetting a tab drops its guard', async () => {
  const c = fakeChrome();
  await c.guard.arm('tab', {});
  c.sessions.get('tab').close();
  assert.equal(c.guard.isLive('tab'), false);
  assert.equal(c.guard.isArmed('tab'), true, 'still reported guarded for the read-time drift check');
  c.guard.forget('tab');
  assert.equal(c.guard.isArmed('tab'), false);
});

test('the CDP bridge arms agent tabs before their first load and reports guarded tabs', () => {
  const bridge = readFileSync(new URL('../src/bridge.ts', import.meta.url), 'utf8');
  const createTab = bridge.slice(bridge.indexOf("if (path === '/create-tab') {"), bridge.indexOf("if (path === '/close-target') {"));
  assert.match(createTab, /armNavigationGuardFor\(targetId, body\)[\s\S]*navigatePageSession\(session, url\)/);
  assert.match(createTab, /Target\.closeTarget[\s\S]*navigationBlockedRefusal\(blocked, targetId\)/);
  const navigate = bridge.slice(bridge.indexOf("if (path === '/navigate') {"), bridge.indexOf("if (path === '/upload-file') {"));
  assert.match(navigate, /if \(body\.navigationGuard\) await refuseBridgeConsoleTarget\(guardTargetId\);\s*const guarded = await armNavigationGuardFor\(guardTargetId, body\);[\s\S]*navigatePageSession\(session, targetUrl\)[\s\S]*cdpNavigate\(targetUrl\)/);
  assert.match(bridge, /navigationGuard\.adoptPopup\(info\.openerId, info\.targetId\)/);
  assert.match(bridge, /navigationGuard\.forget\(msg\.params\?\.targetId\)/);
  assert.equal((bridge.match(/guarded: navigationGuard\.isArmed\(/g) || []).length, 2, '/tabs reports guarded on both inventory paths');
  assert.equal((bridge.match(/guardLive: navigationGuard\.isArmed\((t\.)?id\) \? navigationGuard\.isLive\((t\.)?id\) : undefined/g) || []).length, 2, '/tabs reports a guard whose session ended');
  // Refused frames are reported on a successful navigation, never as its refusal.
  assert.match(createTab, /if \(!blocked\) return \{ \.\.\.navigation, ok: true, created: true, \.\.\.blockedFramesReport\(guarded, targetId, startedAt\) \};/);
  assert.match(navigate, /return \(await guardRefusal\(\)\) \|\| \{ \.\.\.result, \.\.\.blockedFramesReport\(guarded, guardTargetId, startedAt\) \};/);
  // Child (cross-site frame) sessions are addressed on the page connection.
  assert.match(bridge, /ws\.send\(JSON\.stringify\(sessionId \? \{ id, method, params, sessionId \} : \{ id, method, params \}\)\);/);
  const show = bridge.slice(bridge.indexOf('async function showChromeWindow('), bridge.indexOf('// ─── CDP Connection'));
  assert.match(show, /if \(preferredUrl && navigationGuardPolicy\) \{[\s\S]*navigationGuard\.arm\(target\.id, navigationGuardPolicy\);[\s\S]*\}\s*await cdpNavigate\(href\);/);
});

test('the CDP bridge arms an existing tab on request, never the console, and reports a failed arm', async () => {
  const { default: ts } = await import('typescript');
  const vm = await import('node:vm');
  const { browserActionFailure } = await import('../src/browser-refusal.ts');
  const bridge = readFileSync(new URL('../src/bridge.ts', import.meta.url), 'utf8');
  const route = bridge.slice(bridge.indexOf("if (path === '/navigation-guard') {"), bridge.indexOf("if (path === '/show') {"));
  assert.match(route, /if \(!targetId\) \{\s*navigationGuard\.setPolicy\(body\.navigationGuard\);/);
  // Run the route body against a stub Chrome.
  const body = route.slice(route.indexOf('{') + 1, route.lastIndexOf('}'));
  const javascript = ts.transpileModule(`async function routeFor(body){ ${body} }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const run = async (requestBody, { pages, armFails = false } = {}) => {
    const out = { sent: null, armed: [] };
    const context = vm.createContext({
      CDP_PORT: 9222, browserActionFailure, BRIDGE_CONSOLE_PROTECTED_MESSAGE: 'owner-only',
      res: {}, sendJSON: (_res, value) => { out.sent = value; },
      ensureChromeReady: async () => {}, fetchJSON: async () => pages,
      isBridgeConsoleTargetUrl: url => url.startsWith('http://localhost:3006/'),
      armNavigationGuardFor: async (id, b) => { out.armed.push([id, b.navigationGuard]); if (armFails) throw new Error('no Fetch'); return true; },
      navigationGuard: { setPolicy: (p) => { out.policy = p; } },
    });
    vm.runInContext(javascript, context);
    try { await context.routeFor(requestBody); } catch (error) { out.error = error; }
    return out;
  };
  const pages = [{ id: 'work', type: 'page', url: 'https://example.com/' }, { id: 'console', type: 'page', url: 'http://localhost:3006/console' }];
  const policy = { allowedOrigins: [] };
  const ok = await run({ targetId: 'work', navigationGuard: policy }, { pages });
  assert.deepEqual(JSON.parse(JSON.stringify(ok.sent)), { ok: true, success: true, armed: true, targetId: 'work' });
  assert.equal(ok.armed[0][0], 'work');
  const consoleTab = await run({ targetId: 'console', navigationGuard: policy }, { pages });
  assert.equal(consoleTab.error?.code, 'bridge_console_protected');
  assert.equal(consoleTab.armed.length, 0, 'the console is never armed');
  const gone = await run({ targetId: 'closed', navigationGuard: policy }, { pages });
  assert.equal(gone.error?.code, 'target_closed');
  const failed = await run({ targetId: 'work', navigationGuard: policy }, { pages, armFails: true });
  assert.equal(failed.sent.code, 'navigation_guard_unavailable');
  assert.equal(failed.sent.armed, false);
  const noPolicy = await run({ targetId: 'work' }, { pages });
  assert.match(String(noPolicy.error?.message), /requires the navigation policy/);
  const policyOnly = await run({ navigationGuard: policy }, { pages });
  assert.deepEqual(policyOnly.policy, policy);
  assert.equal(policyOnly.armed.length, 0);
});

test('Open Bridge never points an armed agent tab at the console; the console opens in its own tab', async () => {
  const { default: ts } = await import('typescript');
  const vm = await import('node:vm');
  const bridge = readFileSync(new URL('../src/bridge.ts', import.meta.url), 'utf8');
  const tree = ts.createSourceFile('bridge.ts', bridge, ts.ScriptTarget.Latest, true);
  const fn = tree.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === 'showChromeWindow');
  const javascript = ts.transpileModule(fn.getText(tree), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const run = (armed) => {
    const calls = [];
    const show = vm.runInNewContext(`${javascript};showChromeWindow;`, {
      WRAPPER_PORT: 3006, PORT: 9867, currentTargetId: 'agent', chromeProcess: null, console,
      ensureChromeReady: async () => {}, ensureBrowserWsReady: async () => {},
      cdpEvaluate: async () => 'about:blank',
      cdpNavigate: async (url) => { calls.push(['navigate', url]); },
      cdpSend: async (method) => { calls.push([method]); return {}; },
      browserSend: async (method, params) => { calls.push([method, params]); return { targetId: 'console-2' }; },
      navigationGuard: { isArmed: id => armed && id === 'agent', arm: async () => { throw new Error('owner path must not arm'); } },
      isBridgeConsoleTargetUrl: () => false, currentPageTarget: async () => ({ id: 'agent', url: 'about:blank' }),
    });
    return show().then(href => ({ href, calls }));
  };
  const agentTab = await run(true);
  assert.equal(agentTab.href, 'http://localhost:3006/welcome');
  assert.equal(agentTab.calls.some(([m]) => m === 'navigate'), false, 'the agent tab is not navigated to the console');
  assert.deepEqual(JSON.parse(JSON.stringify(agentTab.calls.find(([m]) => m === 'Target.createTarget'))), ['Target.createTarget', { url: 'http://localhost:3006/welcome' }]);
  assert.ok(agentTab.calls.some(([m, p]) => m === 'Target.activateTarget' && p.targetId === 'console-2'));
  // A blank tab nobody armed keeps the original behaviour: show the console there.
  const plain = await run(false);
  assert.deepEqual(plain.calls.filter(([m]) => m === 'navigate').map(([, url]) => url), ['http://localhost:3006/welcome']);
  assert.equal(plain.calls.some(([m]) => m === 'Target.createTarget'), false);
});

test('popups and target=_blank tabs from an armed tab are held paused until their own guard is armed', async () => {
  const { default: ts } = await import('typescript');
  const vm = await import('node:vm');
  const bridge = readFileSync(new URL('../src/bridge.ts', import.meta.url), 'utf8');
  const tree = ts.createSourceFile('bridge.ts', bridge, ts.ScriptTarget.Latest, true);
  const fn = tree.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === 'holdNewPageForNavigationGuard');
  assert.ok(fn, 'holdNewPageForNavigationGuard');
  const javascript = ts.transpileModule(fn.getText(tree), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const run = async ({ openerArmed, armFails = false }) => {
    const calls = [];
    const hold = vm.runInNewContext(`${javascript};holdNewPageForNavigationGuard;`, {
      console: { warn: () => {} },
      navigationGuard: {
        isArmed: id => openerArmed && id === 'agent',
        arm: async id => { calls.push(['arm', id]); if (armFails) throw new Error('no Fetch'); },
      },
      browserSend: async (method, params) => { calls.push([method, params.targetId || params.sessionId]); return {}; },
      browserSendWithSession: async (sessionId, method) => { calls.push([method, sessionId]); return {}; },
    });
    await hold({ sessionId: 'S', waitingForDebugger: true, targetInfo: { type: 'page', targetId: 'popup', openerId: 'agent', url: '' } });
    return calls.map(([m, id]) => `${m}:${id}`);
  };
  assert.deepEqual(await run({ openerArmed: true }), ['arm:popup', 'Runtime.runIfWaitingForDebugger:S', 'Target.detachFromTarget:S'], 'guard first, then release');
  assert.deepEqual(await run({ openerArmed: false }), ['Runtime.runIfWaitingForDebugger:S', 'Target.detachFromTarget:S'], 'the person\'s own new tabs are released at once');
  assert.deepEqual(await run({ openerArmed: true, armFails: true }), ['arm:popup', 'Target.closeTarget:popup', 'Target.detachFromTarget:S'], 'an unguardable popup is closed, never run');

  assert.match(bridge, /await navigationGuard\.arm\(targetId, policy\);\s*await ensurePopupGuardAutoAttach\(\);/);
  assert.match(bridge, /Target\.setAutoAttach', \{\s*autoAttach: true, waitForDebuggerOnStart: true, flatten: true,/);
  assert.match(bridge, /msg\.method === 'Target\.attachedToTarget' && msg\.params\?\.waitingForDebugger === true\) \{\s*void holdNewPageForNavigationGuard\(msg\.params\);/);
});
