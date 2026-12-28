import test from 'node:test';
import assert from 'node:assert/strict';
import {cdpHttpRefusal,cdpTokenRefusal} from '../src/cdp-http-boundary.js';
import {readFileSync} from 'node:fs';
const opts={port:9867};
test('native wrapper and MCP HTTP clients remain available on exact local hosts',()=>{
 for(const host of ['127.0.0.1:9867','localhost:9867','[::1]:9867'])assert.equal(cdpHttpRefusal({host},opts),null);
 assert.equal(cdpHttpRefusal({host:'localhost:9867','sec-fetch-mode':'cors'},opts),null,'Node native fetch remains available');
});
// bridge-server-1-8 / -8-3: a widened bind never widens the accepted Host names.
test('a LAN Host header is refused even when EMPIR3_BRIDGE_HOST names it',()=>{
 assert.ok(cdpHttpRefusal({host:'192.168.1.10:9867'},{...opts,host:'192.168.1.10'}));
 assert.ok(cdpHttpRefusal({host:'192.168.1.5:9867'},{port:9867,host:'192.168.1.5'}));
});
// bridge-cdp-3 / bridge-mcp-control-2: :9867 drives the owner's logged-in
// Chrome; another account or process without the token gets nothing.
test('the CDP bridge refuses every command without the Bridge token',()=>{
 const token='a'.repeat(64);
 for(const [method,pathname] of [['POST','/evaluate'],['POST','/navigate'],['POST','/register-auto-inject'],['POST','/api/command'],['GET','/screenshot'],['GET','/cookies'],['POST','/browser-prompts'],['POST','/browser-prompts/approve'],['GET','/tabs']]){
  assert.ok(cdpTokenRefusal({host:'localhost:9867'},{token,method,pathname}),`${method} ${pathname}`);
  assert.ok(cdpTokenRefusal({host:'localhost:9867','x-empir3-nonce':'b'.repeat(64)},{token,method,pathname}),`${method} ${pathname} wrong token`);
  assert.equal(cdpTokenRefusal({host:'localhost:9867','x-empir3-nonce':token},{token,method,pathname}),null,`${method} ${pathname} with token`);
  assert.equal(cdpTokenRefusal({host:'localhost:9867',authorization:`Bearer ${token}`},{token,method,pathname}),null,`${method} ${pathname} legacy bearer`);
 }
 assert.equal(cdpTokenRefusal({host:'localhost:9867'},{token,method:'GET',pathname:'/health'}),null,'liveness stays public on loopback');
 assert.ok(cdpTokenRefusal({host:'localhost:9867'},{token,method:'GET',pathname:'/health',loopbackPeer:false}),'off-box peers need the token even for liveness');
 assert.ok(cdpTokenRefusal({host:'localhost:9867','x-empir3-nonce':''},{token:'',method:'POST',pathname:'/evaluate'}),'no configured token fails closed');
 const bridge=readFileSync(new URL('../src/bridge.ts',import.meta.url),'utf8').replace(/\r\n/g, '\n');
 assert.match(bridge,/cdpTokenRefusal\(req\.headers, \{ token: SESSION_TOKEN, method, pathname: path, loopbackPeer: isLoopbackRemoteAddress\(req\.socket\?\.remoteAddress\) \}\)/);
 assert.doesNotMatch(bridge,/No token configured = no auth/);
 // A squatter on the port is never adopted as "the existing bridge".
 assert.match(bridge,/if \(!ownsHttpPort\) \{[\s\S]{0,800}verifyBridgeIdentity\(`http:\/\/\$\{dialHost\}:\$\{PORT\}`, \{ token: SESSION_TOKEN, service: 'cdp' \}\)[\s\S]{0,300}process\.exit\(1\)/);
 // The identity proof is cheap, public on loopback, and names this listener.
 assert.equal(cdpTokenRefusal({host:'localhost:9867'},{token,method:'GET',pathname:'/identity'}),null,'the identity proof stays public on loopback');
 assert.ok(cdpTokenRefusal({host:'localhost:9867'},{token,method:'GET',pathname:'/identity',loopbackPeer:false}));
 assert.match(bridge,/function cdpIdentityProof\(req: IncomingMessage, challenge: string\): string \{\n\s+return identityProof\(SESSION_TOKEN, challenge, listenerBinding\('cdp', req\.socket/);
 assert.doesNotMatch(bridge,/identityProof\(SESSION_TOKEN, challenge\)/,'no unbound proof is served');
 // Owner approval of a browser prompt is a separate route, never a generic action.
 assert.match(bridge,/if\(action==='approve'\)throw new Error\('Approve from the local Bridge owner panel\.'\)/);
 const server=readFileSync(new URL('../src/server.ts',import.meta.url),'utf8').replace(/\r\n/g, '\n');
 for(const name of ['cdpGet','cdpGetRaw','cdpPost']){
  const body=server.slice(server.indexOf(`async function ${name}(`),server.indexOf(`async function ${name}(`)+2600);
  assert.match(body,/await ensureCdpIdentity\(\)/,`${name} proves the listener first`);
  assert.match(body,/cdpAuthHeaders\(/,`${name} sends the token`);
 }
});
test('browser requests cannot reach commands, screenshots or setup proxy routes',()=>{
 for(const pathname of ['/evaluate','/snapshot','/screenshot','/api/command','/api/install/sign-out','/health']){
  for(const browser of [{origin:'https://untrusted.example'},{origin:'http://localhost:3006'},{origin:'null'},{origin:''},{'sec-fetch-site':'cross-site'},{'sec-fetch-mode':'no-cors'},{'sec-fetch-dest':'image'}]){
   assert.match(cdpHttpRefusal({host:'localhost:9867',...browser},{...opts,pathname,method:'POST'}),/Browser pages/);
  }
 }
 assert.match(cdpHttpRefusal({host:'localhost:9867',origin:'https://untrusted.example'},{...opts,method:'OPTIONS'}),/Browser pages/);
});
test('DNS rebinding and malformed Host headers cannot name the internal service',()=>{
 for(const host of [undefined,['localhost:9867'],'evil.example:9867','localhost.evil.example:9867','localhost:9868','user@localhost:9867','localhost:9867/path','localhost:9867?x','localhost:9867#x','0.0.0.0:9867'])assert.ok(cdpHttpRefusal({host},opts),String(host));
});
test('legacy setup navigations can redirect to the maintained console',()=>{
 assert.equal(cdpHttpRefusal({host:'localhost:9867','sec-fetch-mode':'navigate','sec-fetch-site':'cross-site'},{...opts,pathname:'/welcome'}),null);
 assert.ok(cdpHttpRefusal({host:'localhost:9867',origin:'https://untrusted.example'},{...opts,pathname:'/welcome',method:'POST'}));
});

// bridge-server-5-3 / 6-6 via the agent-driven Chrome: a tab on the console
// origin is the owner's surface. Every executor that reads, scripts or operates
// a page refuses it, whichever command vocabulary reached it.
test('the CDP bridge refuses agent work on the owner console tab', () => {
 const bridge=readFileSync(new URL('../src/bridge.ts',import.meta.url),'utf8').replace(/\r\n/g, '\n');
 const set=bridge.match(/const OWNER_SURFACE_PATHS = new Set\(\[([^\]]+)\]\)/)?.[1]||'';
 for(const path of ['/action','/evaluate','/evaluate-on-target','/upload-file','/dialog','/act-preflight','/record-start','/monitor/input'])assert.ok(set.includes(`'${path}'`),path);
 assert.ok(bridge.includes("const body = await parseBody(req);\n      if (OWNER_SURFACE_PATHS.has(path) && await refuseOwnerSurface(res, String(body?.targetId || currentTargetId || ''))) return;"),'every POST executor checks its target first');
 assert.ok(bridge.includes(`path === '/snapshot') {\n      await ensureChromeReady();\n      if (await refuseOwnerSurface(res, currentTargetId)) return;`),'/snapshot');
 const textRoute=bridge.slice(bridge.indexOf("path === '/text') {"),bridge.indexOf("path === '/tabs') {"));
 assert.match(textRoute,/const targetId = url.searchParams.get\('targetId'\) \?\? currentTargetId;[\s\S]+if \(await refuseOwnerSurface\(res, targetId\)\) return;[\s\S]+openPageCdpSession\(targetId\)/);
 // Same rule as the navigation policy, including the CDP bridge and DevTools ports.
 assert.ok(bridge.includes("isBridgeOwnerSurfaceUrl(String(target.url || ''), WRAPPER_PORT, [PORT, CDP_PORT])"));
});
