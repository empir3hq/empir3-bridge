// requiredBridgePermission used to return null (no permission at all) for any
// command type it did not recognise. cursor_move then ran caller text as page
// JavaScript and delete_recording deleted any *.json via ../ with Read, Write
// and Execute all off. The choke point now fails closed, every dispatchable
// type is classified explicitly, and the two handlers validate their input.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { TOOL_FAMILY } from '../src/tool-defaults.js';

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');
const server = read('../src/server.ts');
const parsed = ts.createSourceFile('server.ts', server, ts.ScriptTarget.Latest, true);
const pick = name => {
  const node = parsed.statements.find(n => ts.isFunctionDeclaration(n) ? n.name?.text === name
    : ts.isVariableStatement(n) && n.declarationList.declarations.some(d => d.name.getText(parsed) === name));
  assert.ok(node, `missing ${name}`);
  return node.getText(parsed);
};
const POLICY = ['COMMAND_TOOL_MAP', 'TOOL_PERMISSION_REQUIREMENTS', 'BROWSER_READ_ACTIONS', 'BROWSER_WRITE_ACTIONS', 'DESKTOP_READ_ACTIONS',
  'commandToolName', 'requiredBridgePermission', 'parseRelayStyleDesktopCommand', 'sourceUsesLocalMcpPolicy', 'enforceCommandPolicy', 'enforceHandlerFamilyGate'];
const FAIL_CLOSED = "if (!relayStyle) return 'execute';";

function load({ permissions = {}, marker = false } = {}) {
  let code = POLICY.map(pick).join('\n');
  if (marker) {
    assert.equal(code.split(FAIL_CLOSED).length - 1, 1, 'the fail-closed default appears exactly once');
    code = code.replace(FAIL_CLOSED, "if (!relayStyle) return '__unclassified__';");
  }
  const context = vm.createContext({
    TOOL_FAMILY, hasBridgePermission: p => !!permissions[p], permissionDenied: p => ({ success: false, error: `Permission denied: ${p}` }),
    loadConfig: () => ({ enabledTools: {} }), readBridgeSettings: () => ({}),
    // Category (b5) and website-policy gates are covered by their own tests.
    enforceCategoryPolicy: () => null, hasEmpir3Permission: () => true, empir3PermissionDenied: p => ({ success: false, error: `empir3 policy denies ${p}` }),
  });
  vm.runInContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText.replace(/^const /gm, 'var '), context);
  return context;
}

function dispatchableTypes() {
  const core = parsed.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === 'executeCommandCore');
  const types = new Set();
  const walk = n => { if (ts.isCaseClause(n) && ts.isStringLiteral(n.expression)) types.add(n.expression.text); ts.forEachChild(n, walk); };
  walk(core);
  assert.ok(types.size > 50, 'executeCommandCore switch found');
  for (const rel of ['../src/mcp-server.ts', '../src/cli.ts']) {
    for (const m of read(rel).matchAll(/\btype\s*:\s*['"]([a-z_:\-]+)['"]/g)) types.add(m[1]);
  }
  return types;
}
// MCP content-block types that appear as `type:` literals but are not commands.
const NOT_COMMANDS = new Set(['image']);

test('every dispatchable command type has an explicit permission', () => {
  const ctx = load({ marker: true });
  const unclassified = [...dispatchableTypes()].filter(type => !NOT_COMMANDS.has(type))
    .filter(type => [null, undefined, '__unclassified__'].includes(ctx.requiredBridgePermission({ type })));
  assert.deepEqual(unclassified, [], 'classify new command types in requiredBridgePermission');
});

test('unknown command types fail closed', () => {
  const ctx = load();
  assert.equal(ctx.requiredBridgePermission({ type: 'made_up_command' }), 'execute');
  assert.equal(ctx.requiredBridgePermission({ type: 'cursor_move' }), 'execute');
  assert.equal(ctx.requiredBridgePermission({ type: 'delete_recording' }), 'write');
  for (const type of ['playback_resume', 'playback_step', 'playback_seek', 'playback_speed']) assert.equal(ctx.requiredBridgePermission({ type }), 'execute', type);
  const denied = load({ permissions: { read: true, write: true } }).enforceCommandPolicy({ type: 'made_up_command' }, 'http');
  assert.equal(denied.success, false);
});

test('cursor_move and delete_recording need their permissions; stop and pause always work', () => {
  const none = load();
  assert.equal(none.enforceCommandPolicy({ type: 'cursor_move', x: '0);alert(1)//' }, 'http').success, false);
  assert.equal(none.enforceCommandPolicy({ type: 'delete_recording', recording: '../config.json' }, 'http').success, false);
  assert.equal(none.enforceCommandPolicy({ type: 'playback_resume' }, 'http').success, false);
  for (const type of ['playback_stop', 'playback_pause', 'safety_lockdown']) assert.equal(none.enforceCommandPolicy({ type }, 'http'), null, type);
  const writer = load({ permissions: { read: true, write: true } });
  assert.equal(writer.enforceCommandPolicy({ type: 'delete_recording', recording: 'x.json' }, 'http'), null);
  assert.equal(writer.enforceCommandPolicy({ type: 'cursor_move', x: 1, y: 2 }, 'http').success, false);
});

function caseBody(label) {
  const core = pick('executeCommandCore');
  const start = core.indexOf(`case '${label}':`);
  assert.ok(start > 0, label);
  const ends = ['\n    case ', '\n    default:'].map(m => core.indexOf(m, start + 10)).filter(i => i > 0);
  return core.slice(start, Math.min(...ends));
}

test('cursor_move interpolates numbers only', () => {
  const body = caseBody('cursor_move');
  assert.match(body, /Number\.isFinite\(x\)/);
  assert.match(body, /moveCursor\(\$\{x\}, \$\{y\}\)/);
  assert.doesNotMatch(body, /\$\{cmd\.x/);
});

test('delete_recording cannot leave RECORDINGS_DIR', async () => {
  const body = caseBody('delete_recording');
  assert.match(body, /safeFlatResourceName\(candidate/);
  assert.match(body, /withinPath\(delFile, RECORDINGS_DIR\)/);
  assert.doesNotMatch(body, /delName\.endsWith\('\.json'\) \? delName/);
  // Run the actual case body with the real name policy and a fake filesystem.
  const { safeFlatResourceName } = await import('../src/local-resource-policy.mjs');
  const { join, resolve } = await import('node:path');
  const deleted = [];
  const fn = new vm.Script(ts.transpileModule(`(async (cmd) => { switch (cmd.type) { ${body} } })`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText);
  const root = resolve('fixture-recordings');
  const run = fn.runInNewContext({
    RECORDINGS_DIR: root, join, safeFlatResourceName, console: { log() {} },
    withinPath: (t, r) => resolve(t).toLowerCase().startsWith(resolve(r).toLowerCase() + (process.platform === 'win32' ? '\\' : '/')),
    existsSync: () => true, unlinkSync: p => deleted.push(p),
  });
  for (const bad of ['../x.json', '..\\x.json', 'a/b.json', 'C:\\Users\\x\\.claude.json', '/etc/x.json', '%2e%2e%2fx.json']) {
    await assert.rejects(run({ type: 'delete_recording', recording: bad }), /browser_recordings/, bad);
  }
  assert.deepEqual(deleted, []);
  await run({ type: 'delete_recording', recording: 'login_flow.json' });
  await run({ type: 'delete_recording', recording: 'Login Flow' });
  assert.deepEqual(deleted, [join(root, 'login_flow.json'), join(root, 'login flow.json')]);
});
