// bridge-mcp-control-3 (2026-12-08 audit), the MCP part. Three MCP tools
// bypassed /api/command: browser_screenshot (GET /api/screenshot had no policy
// check at all, so it ignored Read=off), browser_read_chat and
// browser_recordings (served while their default-off switches were off).
// Owner decision: the per-tool switches stay MCP/overlay-only, so the bundled
// CLI and raw HTTP keep owner power; these MCP paths must obey them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { policyFixture, serverSource } from './helpers/server-slice.mjs';

const mcp = readFileSync(new URL('../src/mcp-server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
function toolBlock(name) {
  const start = mcp.indexOf(`'${name}',`);
  assert.ok(start > 0, name);
  return mcp.slice(start, mcp.indexOf('\nserver.tool(', start) > 0 ? mcp.indexOf('\nserver.tool(', start) : start + 3000);
}

test('MCP browser_read_chat and browser_recordings go through the command policy', () => {
  for (const [tool, type] of [['browser_read_chat', 'read_chat'], ['browser_recordings', 'recordings']]) {
    const block = toolBlock(tool);
    assert.doesNotMatch(block, /bridgeApi\('\/api\/(chat|recordings)'\)/, tool);
    assert.match(block, new RegExp(`bridgeCommand\\(\\{ type: '${type}'`), tool);
  }
  const f = policyFixture({ enabledTools: { browser_read_chat: false, browser_recordings: false } });
  assert.match(f.policy({ type: 'read_chat', channel: 'mcp' }, 'mcp')?.error || '', /MCP tool disabled locally: browser_read_chat/);
  assert.match(f.policy({ type: 'recordings', channel: 'mcp' }, 'mcp')?.error || '', /MCP tool disabled locally: browser_recordings/);
  f.config.enabledTools.browser_read_chat = true;
  assert.equal(f.policy({ type: 'read_chat', channel: 'mcp' }, 'mcp'), null);
});

test('GET /api/screenshot enforces Read and the MCP screenshot switch before capturing', () => {
  const start = serverSource.indexOf("if (url.pathname === '/api/screenshot') {");
  const block = serverSource.slice(start, start + 2500);
  const gate = block.indexOf('enforceCommandPolicy(');
  assert.ok(gate > 0, 'policy check present');
  assert.ok(gate < block.indexOf("cdpGetRaw('/screenshot'"), 'policy check runs before capture');
  assert.match(block, /res\.writeHead\(403/);
  assert.match(mcp, /\/api\/screenshot\?maxWidth=1800&channel=mcp/);
  const f = policyFixture({ globalSafety: { read: false } });
  assert.match(f.policy({ type: 'screenshot', channel: 'http' }, 'http')?.error || '', /Read disabled/);
  const g = policyFixture({ enabledTools: { browser_screenshot: false } });
  assert.match(g.policy({ type: 'screenshot', channel: 'mcp' }, 'mcp')?.error || '', /MCP tool disabled locally: browser_screenshot/);
});

test('recordings lists never carry local file paths off the HTTP route either', () => {
  const lists = serverSource.match(/recordings: listRecordings\(\)[^}]*\}/g) || [];
  assert.ok(lists.length >= 2);
  for (const l of lists) assert.match(l, /\.map\(\(\{ path, \.\.\.metadata \}/);
});
