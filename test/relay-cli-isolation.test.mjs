// Lent CLI isolation rules (src/relay-cli-isolation.ts), exercised directly.
// Each test is named for the guarantee it protects, so a regression fails by
// name: another customer's prompt on a lent Bridge may use Empir3 MCP tools and
// nothing else.
import test from 'node:test';
import assert from 'node:assert/strict';
import isolation from '../src/relay-cli-isolation.ts';

const {
  relayTurnIsLent, lentTurnRefusal, LENT_ISOLATION_BY_PROVIDER, lentClaudeDisallowedTools, lentClaudeToolArgs,
  GEMINI_LENT_EXCLUDED_TOOLS, geminiBaseArgs, geminiTurnSettings, lentCliChildEnv, ownCliChildEnv,
  safeRelayCliModel, safeCliRunId, relayCliGate,
} = isolation;

test('a relay turn without an exact lent:false marker is treated as lent (fail closed)', () => {
  assert.equal(relayTurnIsLent({ lent: false }), false);
  for (const payload of [undefined, null, {}, { lent: true }, { lent: 'false' }, { lent: 0 }, { lent: null }, 'x']) {
    assert.equal(relayTurnIsLent(payload), true, JSON.stringify(payload));
  }
});

test('lent Codex and Antigravity turns are refused; the owner own turns are not', () => {
  for (const provider of ['codex', 'agy']) {
    assert.equal(LENT_ISOLATION_BY_PROVIDER[provider], false);
    const refusal = lentTurnRefusal(provider, { lent: true });
    assert.equal(refusal?.stage, 'lent_unsupported');
    assert.match(refusal.error, /lent turn/);
    assert.equal(lentTurnRefusal(provider, {})?.stage, 'lent_unsupported', 'absent marker is lent');
    assert.equal(lentTurnRefusal(provider, { lent: false }), null, 'own turn keeps working');
  }
  for (const provider of ['claude', 'gemini', 'grok']) {
    assert.equal(LENT_ISOLATION_BY_PROVIDER[provider], true);
    assert.equal(lentTurnRefusal(provider, { lent: true }), null);
  }
});

test('lent Claude turns deny every native shell, file and web tool, and the server can add but never remove', () => {
  const floor = lentClaudeDisallowedTools(undefined);
  for (const tool of ['Bash', 'PowerShell', 'REPL', 'Monitor', 'Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep', 'LS',
    'WebFetch', 'WebSearch', 'Task', 'Agent', 'NotebookEdit', 'KillShell', 'ListMcpResourcesTool', 'ReadMcpResourceTool']) {
    assert.ok(floor.includes(tool), `${tool} must be denied on a lent turn`);
  }
  const merged = lentClaudeDisallowedTools(['ExtraTool', 'bad name;rm', '--dangerously-skip-permissions', 42]);
  assert.ok(merged.includes('ExtraTool'));
  assert.ok(!merged.includes('bad name;rm'));
  assert.ok(!merged.some(name => name.startsWith('-')));
  for (const tool of floor) assert.ok(merged.includes(tool), 'server entries never shrink the floor');
  // An empty or hostile server list still yields the full floor.
  assert.deepEqual(lentClaudeDisallowedTools([]), floor);
});

test('lent Claude argv ends with --permission-mode default, never acceptEdits or a bypass', () => {
  const args = lentClaudeToolArgs(['ExtraTool']);
  assert.equal(args[0], '--disallowedTools');
  assert.match(args[1], /(^|,)Bash(,|$)/);
  assert.match(args[1], /(^|,)PowerShell(,|$)/);
  assert.deepEqual(args.slice(-2), ['--permission-mode', 'default']);
  assert.ok(!args.includes('acceptEdits'));
  assert.ok(!args.includes('bypassPermissions'));
  assert.ok(!args.includes('--dangerously-skip-permissions'));
});

test('Gemini relay turns and vision never run yolo when lent', () => {
  const lent = geminiBaseArgs(true);
  assert.ok(!lent.some(arg => /yolo/i.test(arg)), 'no yolo');
  assert.ok(!lent.includes('-y'));
  assert.deepEqual(lent.slice(-2), ['--approval-mode', 'default']);
  // The owner's own turn keeps today's shape.
  assert.deepEqual(geminiBaseArgs(false), ['--skip-trust', '--approval-mode', 'yolo']);
});

test('lent Gemini settings exclude native tools, disable sub-agents and trust only the Empir3 server', () => {
  const settings = geminiTurnSettings({ bridgeName: 'empir3', shimUrl: 'http://127.0.0.1:1/mcp/x', lent: true, timeoutMs: 1000 });
  for (const tool of ['run_shell_command', 'write_file', 'replace', 'web_fetch', 'google_web_search', 'save_memory', 'invoke_agent']) {
    assert.ok(settings.tools.exclude.includes(tool), `${tool} excluded`);
    assert.ok(settings.excludeTools.includes(tool), `${tool} excluded (legacy key)`);
  }
  assert.equal(settings.experimental.enableAgents, false);
  assert.equal(settings.mcpServers.empir3.trust, true);
  assert.equal(settings.mcpServers.empir3.url, 'http://127.0.0.1:1/mcp/x');
  assert.equal(settings.mcpServers.empir3.httpUrl, 'http://127.0.0.1:1/mcp/x');
  assert.equal(Object.keys(settings.mcpServers).length, 1);
  // Empir3's own MCP tool names never collide with an excluded built-in name
  // (Gemini also matches an MCP tool's unqualified name against the list).
  for (const empir3Tool of ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'ListFiles', 'dispatch_specialist', 'generate_image', 'web_research']) {
    assert.ok(!GEMINI_LENT_EXCLUDED_TOOLS.includes(empir3Tool), `${empir3Tool} must stay callable`);
  }
  const own = geminiTurnSettings({ bridgeName: 'empir3', shimUrl: 'http://127.0.0.1:1/mcp/x', lent: false, timeoutMs: 1000 });
  assert.equal(own.tools, undefined);
  assert.equal(own.mcpServers.empir3.trust, undefined);
  const textOnly = geminiTurnSettings({ bridgeName: 'empir3', shimUrl: '', lent: true, timeoutMs: 1000 });
  assert.deepEqual(textOnly.mcpServers, {});
});

test('lent CLI children never inherit Bridge secrets or unrelated tokens', () => {
  const base = {
    PATH: '/usr/bin', Path: 'C:/Windows', SystemRoot: 'C:/Windows', HTTPS_PROXY: 'http://proxy', LANG: 'en_US.UTF-8',
    EMPIR3_BRIDGE_NONCE: 'nonce', EMPIR3_AUTH_TOKEN: 'token', EMPIR3_DECISION_API_KEY: 'k', BRIDGE_SECRET: 's',
    GITHUB_TOKEN: 'gh', AWS_SECRET_ACCESS_KEY: 'aws', OPENAI_API_KEY: 'sk', ANTHROPIC_API_KEY: 'sk-ant', NPM_TOKEN: 'npm',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth', HOME: '/home/lender',
  };
  const env = lentCliChildEnv(base, { keep: ['CLAUDE_CODE_OAUTH_TOKEN'], set: { HOME: '/tmp/turn-home', GEMINI_CLI_TRUSTED_FOLDERS_PATH: '/tmp/t.json' } });
  for (const key of ['EMPIR3_BRIDGE_NONCE', 'EMPIR3_AUTH_TOKEN', 'EMPIR3_DECISION_API_KEY', 'BRIDGE_SECRET', 'GITHUB_TOKEN',
    'AWS_SECRET_ACCESS_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'NPM_TOKEN']) {
    assert.equal(env[key], undefined, `${key} must not reach a lent child`);
  }
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.Path, 'C:/Windows');
  assert.equal(env.SystemRoot, 'C:/Windows');
  assert.equal(env.HTTPS_PROXY, 'http://proxy');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'oauth');
  assert.equal(env.HOME, '/tmp/turn-home', 'the runner isolation HOME wins');
  assert.equal(env.GEMINI_CLI_TRUSTED_FOLDERS_PATH, '/tmp/t.json');
  // A `set` key replaces a differently-cased inherited copy (Windows).
  const win = lentCliChildEnv({ USERPROFILE: 'C:/Users/lender' }, { set: { userprofile: 'C:/tmp/turn' } });
  assert.deepEqual(Object.entries(win), [['userprofile', 'C:/tmp/turn']]);
});

test('the device owner own CLI child keeps its environment minus Bridge secrets', () => {
  const env = ownCliChildEnv({ PATH: '/bin', GITHUB_TOKEN: 'gh', EMPIR3_BRIDGE_NONCE: 'n', EMPIR3_AUTH_TOKEN: 't' }, { EMPIR3_CODEX_MCP_TOKEN: 'turn' });
  assert.equal(env.PATH, '/bin');
  assert.equal(env.GITHUB_TOKEN, 'gh');
  assert.equal(env.EMPIR3_BRIDGE_NONCE, undefined);
  assert.equal(env.EMPIR3_AUTH_TOKEN, undefined);
  assert.equal(env.EMPIR3_CODEX_MCP_TOKEN, 'turn', 'a runner-set turn secret survives');
});

test('relay cannot change CLI lend consent, and Execute still gates work but never Stop', () => {
  const denied = 'Execute revoked';
  for (const execute of [true, false]) {
    const gate = relayCliGate('set_opted_in', execute, denied);
    assert.equal(gate.allow, false);
    assert.equal(gate.stage, 'set_opted_in');
    assert.match(gate.error, /only be switched on or off on this PC/);
  }
  for (const action of ['abort', 'execution:inspect', 'execution:fence', 'execution:stop', 'probe']) {
    assert.equal(relayCliGate(action, false, denied).allow, true, action);
  }
  for (const action of ['turn', 'see', 'gen', 'run', 'tool:result', 'opted_in']) {
    assert.deepEqual(relayCliGate(action, false, denied), { allow: false, stage: action, error: denied });
    assert.equal(relayCliGate(action, true, denied).allow, true);
  }
});

test('relay model ids that could reach a shell are refused', () => {
  for (const model of ['claude-sonnet-4-5', 'gpt-5.4', 'gemini-3.6-flash-high', 'claude-opus-4-8[1m]', 'models/gemini-2.5-pro', 'claude-sonnet-4@20250514']) {
    assert.deepEqual(safeRelayCliModel(model), { ok: true, model });
  }
  assert.deepEqual(safeRelayCliModel(undefined), { ok: true, model: '' });
  assert.deepEqual(safeRelayCliModel(''), { ok: true, model: '' });
  for (const model of ['x & calc', 'a"b', '%PATH%', 'x|y', 'm\nn', '--dangerously-skip-permissions', '-c', 'x'.repeat(200), 42]) {
    assert.equal(safeRelayCliModel(model).ok, false, JSON.stringify(model));
  }
});

test('cli_run ids cannot carry path segments', () => {
  const backslash = String.fromCharCode(92);
  for (const bad of ['../x', '../../.empir3/Empir3/bridge-auth', 'a/b', `..${backslash}..${backslash}AppData${backslash}Roaming${backslash}Empir3${backslash}bridge-auth`,
    'a:b', '', '   ', '.hidden', 'x'.repeat(97), null, 7]) {
    assert.equal(safeCliRunId(bad), null, JSON.stringify(bad));
  }
  for (const good of ['grok-run-1765190000000-abc123', 'clirun-1733650000000-ab12c', 'grok-research-1-abcdef', 'x'.repeat(96)]) {
    assert.equal(safeCliRunId(good), good);
  }
  assert.equal(safeCliRunId('  grok-run-1-a  '), 'grok-run-1-a');
});
