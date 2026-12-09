// Relay values that reach CLI argv: prompts move to stdin, model ids and tool
// names must be plain identifiers, relay extra_args are not honoured.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import guards from '../src/cli-argv-guards.ts';
import isolation from '../src/relay-cli-isolation.ts';

const { safeCliModelId, isSafeCliToolName, firstUnsafeCliToolName } = guards;
// Relay turn starters validate through relay-cli-isolation's safeRelayCliModel,
// which delegates to safeCliModelId: one identifier shape for every argv path.
const { safeRelayCliModel } = isolation;
const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
const parsed = ts.createSourceFile('server.ts', server, ts.ScriptTarget.Latest, true);
const fnText = name => {
  const node = parsed.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
  assert.ok(node, `missing ${name}`);
  return node.getText(parsed);
};

test('safeCliModelId accepts real model ids and refuses shell/flag text', () => {
  for (const id of ['claude-sonnet-4-5', 'gpt-5.4', 'gemini-3.6-flash-high', 'opus[1m]', 'grok-4.20', 'vendor/model', 'model@2026-01-01', 'claude-opus-4-5:thinking']) {
    assert.equal(safeCliModelId(id), id);
  }
  assert.equal(safeCliModelId(undefined), '');
  assert.equal(safeCliModelId(''), '');
  assert.equal(safeCliModelId('  gpt-5.4  '), 'gpt-5.4');
  for (const bad of ['x&calc', 'a"b', '%PATH%', '--dangerously-skip-permissions', 'a b', 'x|y', 'm^', 'x\ny', 42, {}, 'a'.repeat(200)]) {
    assert.equal(safeCliModelId(bad), null, JSON.stringify(bad));
  }
});

test('tool names that would widen --allowedTools are refused', () => {
  assert.equal(isSafeCliToolName('write_file'), true);
  assert.equal(isSafeCliToolName('Read'), true);
  for (const bad of ['Read,Bash', 'a b', 'x"y', '', 'mcp__x__y*', null]) assert.equal(isSafeCliToolName(bad), false, JSON.stringify(bad));
  assert.equal(firstUnsafeCliToolName([{ name: 'ok' }, { name: 'Read,Bash' }]), 'Read,Bash');
  assert.equal(firstUnsafeCliToolName([{ name: 'ok' }]), null);
  assert.equal(firstUnsafeCliToolName(undefined), null);
});

function loadRunners() {
  const names = ['startClaudeCliTurn', 'startCodexCliTurn', 'startPlainCliTurn', 'startPtyCliTurn', 'runCliSee'];
  const code = ts.transpileModule(names.map(fnText).join('\n') + `\nglobalThis.api={${names.join(',')}};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const spawned = [];
  const refuse = name => () => { spawned.push(name); throw Error(`${name} must not run for an invalid payload`); };
  const sandbox = {
    console, setTimeout, clearTimeout, process,
    ...isolation, safeCliModelId, firstUnsafeCliToolName,
    claudeDeviceOptedIn: () => true, codexDeviceOptedIn: () => true,
    findPreferredExecutable: async () => 'C:/fixture/cli.exe',
    activeClaudeCliRuns: new Map(), activeCodexCliRuns: new Map(),
    spawnCli: refuse('spawnCli'), buildPtySpawnShape: refuse('buildPtySpawnShape'),
    buildClaudeCliStdin: refuse('buildClaudeCliStdin'), materializeTurnImages: refuse('materializeTurnImages'),
    buildPlainCliPrompt: refuse('buildPlainCliPrompt'), buildCodexBridgePrompt: refuse('buildCodexBridgePrompt'),
    providerConcurrencyGate: { tryAcquire: refuse('providerConcurrencyGate') },
  };
  vm.runInNewContext(code, sandbox);
  return { api: sandbox.api, spawned };
}

const spec = prefix => ({ wirePrefix: prefix, cliName: prefix, optedInCheck: () => true, optedOutMessage: 'off',
  activeRunMap: new Map(), baseArgs: [], modelFlag: { flag: '--model' } });

test('relay CLI turns refuse a non-identifier model id before anything runs', async () => {
  const { api, spawned } = loadRunners();
  // lent: false (the owner's own turn) so Codex and Antigravity, which refuse
  // every lent turn first, also reach the model check.
  const payload = { id: 'bad-model', lent: false, model: 'x" & calc & "', messages: [{ role: 'user', content: 'hi' }], tools: [] };
  const cases = [
    ['claude:cli:error', emit => api.startClaudeCliTurn(payload, emit)],
    ['codex:cli:error', emit => api.startCodexCliTurn(payload, emit)],
    ['gemini:cli:error', emit => api.startPlainCliTurn(payload, emit, spec('gemini'))],
    ['agy:cli:error', emit => api.startPtyCliTurn(payload, emit, spec('agy'))],
    ['gemini:cli:see:error', emit => api.runCliSee({ ...payload, prompt: 'p', image: { base64: 'AA==' } }, emit, spec('gemini'))],
  ];
  for (const [errType, run] of cases) {
    const events = [];
    const result = await run((type, value) => events.push({ type, value }));
    assert.equal(result.success, false, errType);
    assert.deepEqual(events.map(e => [e.type, e.value.stage, e.value.error]), [[errType, 'invalid_payload', 'invalid model id']], errType);
  }
  assert.deepEqual(spawned, []);
});

test('relay Claude turn refuses a tool name that would widen --allowedTools', async () => {
  const { api, spawned } = loadRunners();
  const events = [];
  const result = await api.startClaudeCliTurn({ id: 't', messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'write_file' }, { name: 'x,Bash' }] },
    (type, value) => events.push({ type, value }));
  assert.equal(result.success, false);
  assert.equal(events[0].value.stage, 'invalid_payload');
  assert.match(events[0].value.error, /invalid tool name: x,Bash/);
  assert.deepEqual(spawned, []);
});

test('the shared MCP shim refuses tool names outside the MCP name shape', async () => {
  const code = ts.transpileModule(fnText('startCliMcpShim') + '\nglobalThis.start=startCliMcpShim;', {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const sandbox = { MCP_TOOL_CALL_TIMEOUT_MS: 120000, cliTurnLifecycle: { captureToolAuthority: () => assert.fail('must refuse before serving') } };
  vm.runInNewContext(code, sandbox);
  await assert.rejects(sandbox.start('gemini', 'id', 'empir3', [{ name: 'Read,Bash' }], () => {}), /invalid tool name: Read,Bash/);
});

test('Gemini vision prompt never rides argv', () => {
  const vision = server.match(/async function runGeminiCliSee[\s\S]*?Generic plain-CLI turn runner/)?.[0] || '';
  assert.ok(vision);
  assert.doesNotMatch(vision, /'-p', fullPrompt/);
  assert.match(vision, /args\.push\('-p', `@\$\{imageRef\} Read the full task from stdin\.`\)/);
  assert.match(vision, /stdin: taskText/);
});

test('safeRelayCliModel is safeCliModelId with a result shape, not a second rule', () => {
  for (const id of ['claude-sonnet-4-5', 'gpt-5.4', 'opus[1m]', 'vendor/model', 'model@2026-01-01', '  gpt-5.4  ', '', undefined, null]) {
    assert.deepEqual(safeRelayCliModel(id), { ok: true, model: safeCliModelId(id) }, JSON.stringify(id));
  }
  for (const bad of ['x&calc', 'a"b', '%PATH%', '--dangerously-skip-permissions', 'a b', 'x|y', 'm^', 'x\ny', 42, {}, 'a'.repeat(200)]) {
    assert.equal(safeCliModelId(bad), null, JSON.stringify(bad));
    assert.deepEqual(safeRelayCliModel(bad), { ok: false, model: '', error: 'invalid model id' }, JSON.stringify(bad));
  }
});

test('relay turn starters do not honour payload.extra_args', () => {
  for (const name of ['startClaudeCliTurn', 'startCodexCliTurn', 'startPlainCliTurn', 'startPtyCliTurn', 'runCliSee']) {
    // Comments may explain the rule; the code itself never reads extra_args.
    const code = ts.transpileModule(fnText(name), { compilerOptions: { target: ts.ScriptTarget.ES2022, removeComments: true } }).outputText;
    assert.doesNotMatch(code, /extra_args/, name);
    assert.match(fnText(name), /safeRelayCliModel\(payload\?\.model\)/, name);
  }
});

test('cli_run sends Claude and Gemini prompts on stdin, never argv', () => {
  const cliRun = fnText('cliRun');
  assert.doesNotMatch(cliRun, /argv\.push\(promptText\)/);
  assert.doesNotMatch(cliRun, /\['-p', promptText\]/);
  assert.match(cliRun, /safeCliModelId\(typeof cmd\?\.modelId === 'string' \? cmd\.modelId : ''\)/);
});
