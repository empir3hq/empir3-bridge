// Source and behaviour contracts for lent CLI turns: another customer's prompt
// on a lent Bridge reaches Empir3 MCP tools only. Each test is named for the
// guarantee it protects and fails by name if a runner regresses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';
import isolation from '../src/relay-cli-isolation.ts';

const require = createRequire(import.meta.url);
const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const parsed = ts.createSourceFile('server.ts', server, ts.ScriptTarget.Latest, true);
const fn = name => {
  const node = parsed.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
  assert.ok(node, `${name} must exist`);
  return node.getText(parsed);
};
const block = (from, to) => server.match(new RegExp(`${from}[\\s\\S]*?${to}`))?.[0] || '';

test('relay CLI turns never append caller-supplied argv', () => {
  assert.doesNotMatch(server, /for \(const arg of payload\.extra_args\)/);
  assert.doesNotMatch(server, /extra_args[\s\S]{0,240}args\.push\(arg\)/);
});

test('lent Claude turns carry the native-tool floor outside the tool-shim branch (text-only included)', () => {
  const turn = fn('startClaudeCliTurn');
  const floorAt = turn.indexOf('args.push(...lentClaudeToolArgs(payload?.disallowed_tools))');
  assert.ok(floorAt > 0, 'lent floor applied to base args');
  assert.ok(floorAt < turn.indexOf('const setupToolShim'), 'applied before (outside) the tool-shim setup');
  assert.match(turn, /const lent = relayTurnIsLent\(payload\)/);
  // acceptEdits and the narrow owner list only on the owner's own turn.
  assert.match(turn, /if \(!lent\) \{[\s\S]{0,400}'--permission-mode', 'acceptEdits'/);
  assert.match(turn, /'--no-session-persistence'/);
});

test('Claude vision never skips permissions on a lent call and never persists sessions', () => {
  const vision = fn('runClaudeCliSee');
  const lentBranch = vision.match(/if \(lent\) \{[\s\S]*?\n {6}\}/)?.[0] || '';
  assert.ok(lentBranch, 'lent branch exists');
  assert.doesNotMatch(lentBranch, /dangerously-skip-permissions/);
  assert.match(lentBranch, /\.\.\.lentClaudeToolArgs\(disallowedTools\)/);
  assert.match(lentBranch, /'--no-session-persistence'/);
  // A lent call sends its message on stdin (the image ref leads it), so no
  // positional follows the variadic deny list at all.
  assert.match(lentBranch, /stdin: lentClaudeSeeStdin\(/);
  assert.doesNotMatch(lentBranch, /@\$\{promptRef\}/);
  assert.equal((vision.match(/'--no-session-persistence'/g) || []).length, 2, 'own call also stops persisting');
});

test('Gemini relay turns and vision never run yolo when lent', () => {
  const spec = block('const GEMINI_PLAIN_CLI_SPEC', 'async function handleGeminiCliCommand');
  assert.match(spec, /baseArgs: geminiBaseArgs\(false\)/);
  assert.match(spec, /lentBaseArgs: geminiBaseArgs\(true\)/);
  const vision = fn('runGeminiCliSee');
  const lentArgs = vision.match(/const args = lent\s*\?\s*(\[[^\]]*\])/)?.[1] || '';
  assert.ok(lentArgs, 'lent args exist');
  assert.doesNotMatch(lentArgs, /yolo|'-y'/);
  for (const runner of ['startPlainCliTurn', 'startPtyCliTurn']) {
    assert.match(fn(runner), /const args = \[\.\.\.\(lent && spec\.lentBaseArgs \? spec\.lentBaseArgs : spec\.baseArgs\)\]/, runner);
  }
});

test('Codex, Antigravity vision and imagegen refuse lent calls before anything runs', () => {
  assert.match(fn('startCodexCliTurn'), /lentTurnRefusal\('codex', payload\)/);
  const see = fn('runCliSee');
  assert.ok(see.indexOf('lentTurnRefusal(spec.wirePrefix, payload)') < see.indexOf('findPreferredExecutable'));
  const agySee = fn('runAgyCliSee');
  assert.ok(agySee.indexOf("lentTurnRefusal('agy', payload)") > 0);
  assert.ok(agySee.indexOf("lentTurnRefusal('agy', payload)") < agySee.indexOf('providerConcurrencyGate.tryAcquire'));
  assert.match(agySee, /lent: payload\?\.lent/);
  const gen = fn('runAgyCliImageGen');
  assert.ok(gen.indexOf("lentTurnRefusal('agy', payload)") > 0);
  assert.ok(gen.indexOf("lentTurnRefusal('agy', payload)") < gen.indexOf('agyGenerateImage'));
  for (const runner of ['startPlainCliTurn', 'startPtyCliTurn']) assert.match(fn(runner), /lentTurnRefusal\(spec\.wirePrefix, payload\)/);
});

test('every relay CLI spawn site builds its child environment through the lent-aware builder', () => {
  for (const runner of ['runCliSee', 'startPlainCliTurn', 'startPtyCliTurn']) {
    const body = fn(runner);
    assert.match(body, /relayCliChildEnv\(spec\.wirePrefix, lent,/, runner);
    assert.doesNotMatch(body, /\{ \.\.\.process\.env/, runner + ' must not spread process.env');
  }
  assert.match(fn('startClaudeCliTurn'), /const turnEnv = lent\s*\?\s*relayCliChildEnv\('claude', true,/);
  assert.match(fn('codexCliEnv'), /ownCliChildEnv\(process\.env\)/);
  assert.match(fn('cliRun'), /opts\.relay\s*\?\s*relayCliChildEnv\(/);
});

test('the relay handler gates every CLI frame through relayCliGate and nothing else dispatches them', () => {
  const handler = fn('handleEmpir3Message');
  assert.match(handler, /relayCliGate\(action, hasEmpir3Permission\('execute'\)/);
  assert.match(handler, /\^\(claude\|codex\|gemini\|grok\|agy\):cli:\(\.\*\)\$/);
  for (const name of ['Claude', 'Codex', 'Gemini', 'Grok', 'Agy']) {
    assert.doesNotMatch(handler, new RegExp(`handle${name}CliCommand\\(action, payload, \\(eventType`), `${name} dispatched only through the gate`);
  }
});

test('every CLI probe reports whether this Bridge isolates lent turns', () => {
  for (const cli of ['claude', 'codex', 'gemini', 'grok', 'agy']) {
    const name = `handle${cli[0].toUpperCase()}${cli.slice(1)}CliCommand`;
    const body = fn(name);
    assert.match(body, new RegExp(`LENT_ISOLATION_BY_PROVIDER\\['${cli}'\\]`), name);
    assert.match(body, /lent_isolation: lentIsolation/, name);
  }
  assert.deepEqual({ ...isolation.LENT_ISOLATION_BY_PROVIDER }, { claude: true, gemini: true, grok: true, codex: false, agy: false });
});

test('relay grok:cli:run is text-only, cannot choose a cwd, and validates its run id', () => {
  const grok = fn('handleGrokCliCommand');
  const run = grok.match(/case 'run': \{[\s\S]*?case 'abort'/)?.[0] || '';
  assert.match(run, /mode: 'text'/);
  assert.doesNotMatch(run, /payload\?\.cwd|payload\?\.mode/);
  assert.match(run, /safeCliRunId\(relayId\)/);
  assert.match(run, /emit\('grok:cli:error', refusal\)/);
  assert.match(run, /\{ relay: true \}/);
});

test('cliRun validates runId before touching CLI_RUNS_DIR and every run file goes through cliRunFile', () => {
  const body = fn('cliRun');
  const check = body.indexOf('safeCliRunId(cmd.runId)');
  assert.ok(check > 0);
  // CLI_RUNS_DIR is created private (b6, ensurePrivateDir), still after the id check.
  assert.ok(check < body.indexOf('ensurePrivateDir(CLI_RUNS_DIR'));
  assert.equal(body.indexOf('mkdirSync(CLI_RUNS_DIR'), -1);
  assert.ok(check < body.indexOf("cliRunFile(id, '.prompt.txt')"));
  assert.match(body, /cliRunFile\(id, '\.json'\)/);
  assert.doesNotMatch(body, /join\(CLI_RUNS_DIR, `\$\{id\}/);
});

test('transcript paths stay inside CLI_RUNS_DIR', t => {
  const dir = mkdtempSync(join(tmpdir(), 'empir3-cli-runs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const code = ts.transpileModule(fn('cliRunFile') + '\nglobalThis.cliRunFile=cliRunFile;', {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const sandbox = { CLI_RUNS_DIR: dir, join, dirname, resolve };
  vm.runInNewContext(code, sandbox);
  assert.equal(dirname(sandbox.cliRunFile('grok-run-1-a', '.json')), resolve(dir));
  assert.throws(() => sandbox.cliRunFile('../config', '.json'), /escapes/);
  // A backslash separates paths only on Windows. Elsewhere `..\x` is one
  // ordinary file name, which must still land inside CLI_RUNS_DIR.
  const backslashName = `..${String.fromCharCode(92)}x`;
  if (process.platform === 'win32') assert.throws(() => sandbox.cliRunFile(backslashName, '.json'), /escapes/);
  else assert.equal(dirname(sandbox.cliRunFile(backslashName, '.json')), resolve(dir));
});

test('codex MCP secret never rides argv', () => {
  const turn = fn('startCodexCliTurn');
  assert.match(turn, /startCliMcpShim\('codex', id, bridgeName, turnTools, emit, \{ requireBearer: true \}\)/);
  assert.match(turn, /bearer_token_env_var="\$\{CODEX_MCP_TOKEN_ENV\}"/);
  assert.match(turn, /\[CODEX_MCP_TOKEN_ENV\]: mcpShim\.bearerToken/);
  assert.doesNotMatch(turn, /args\.push\([^)]*bearerToken/);
  assert.doesNotMatch(turn, /`[^`]*\$\{mcpShim\.bearerToken\}[^`]*`/);
});

test('lent Claude transcripts in relay temp dirs fall under the retention sweep', () => {
  const roots = fn('relayClaudeTurnTempRoots');
  assert.match(roots, /'empir3-bridge-mcp'/);
  assert.match(roots, /'empir3-bridge-claude'/);
  assert.match(roots, /realpathSync\.native/);
  const sweep = server.match(/const runLentTranscriptSweep = \(\) => \{[\s\S]*?\n\};/)?.[0] || '';
  assert.match(sweep, /\.\.\.relayClaudeTurnTempRoots\(\)/);
});

test('turn cwd never contains copied credentials (Gemini home/work split, real filesystem)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'empir3-gemini-split-'));
  const fakeHome = join(root, 'lender-home');
  mkdirSync(join(fakeHome, '.gemini'), { recursive: true });
  writeFileSync(join(fakeHome, '.gemini', 'oauth_creds.json'), '{"refresh_token":"LENDER-SECRET"}');
  writeFileSync(join(fakeHome, '.gemini', 'google_accounts.json'), '{}');
  const turnRoot = join(root, 'turn');
  mkdirSync(turnRoot);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const code = ts.transpileModule(fn('copyTurnAuthFile') + '\n' + fn('populateGeminiTurnHome') + '\nglobalThis.populate=populateGeminiTurnHome;', {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const sandbox = { require, join, dirname, homedir: () => fakeHome, geminiTurnSettings: isolation.geminiTurnSettings, MCP_TOOL_CALL_TIMEOUT_MS: 1000, JSON, Promise };
  vm.runInNewContext(code, sandbox);
  const turn = await sandbox.populate(turnRoot, 'empir3', 'http://127.0.0.1:9/mcp/x', { lent: true });
  assert.notEqual(turn.work, turn.home);
  assert.ok(existsSync(join(turn.home, '.gemini', 'oauth_creds.json')), 'auth reaches the turn HOME');
  assert.ok(!existsSync(join(turn.work, '.gemini')), 'nothing Gemini-private in the workspace');
  assert.ok(!existsSync(join(turn.work, 'oauth_creds.json')));
  const settings = JSON.parse(readFileSync(join(turn.home, '.gemini', 'settings.json'), 'utf8'));
  assert.ok(settings.tools.exclude.includes('run_shell_command'));
  assert.equal(settings.mcpServers.empir3.trust, true);
  const trust = JSON.parse(readFileSync(turn.trustedFoldersPath, 'utf8'));
  assert.deepEqual(Object.keys(trust), [turn.work.replace(/\\/g, '/').toLowerCase()]);
});

test('relay Grok turns run in an empty work dir, never next to the copied auth.json', () => {
  assert.match(fn('grokMcpSetup'), /cwd: await grokTurnWorkDir\(isolation\.root\)/);
  assert.doesNotMatch(fn('grokMcpSetup'), /cwd: isolation\.root/);
  assert.match(fn('grokTurnWorkDir'), /join\(root, 'work'\)/);
  assert.match(fn('cliRun'), /opts\.relay \? await grokTurnWorkDir\(grokIsolation\.root\)/);
});
