// desktop:capabilities check_cli is Read-level. It used to resolve a
// caller-chosen name through `..` to any file on disk and then spawn the raw
// name, so Read (+ Write to plant a file) gave code execution with Execute off.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import resolver from '../src/executable-resolver.ts';
import shimModule from '../src/windows-shim-spawn.ts';

const { resolveExecutableCandidates, isBareExecutableName } = resolver;
const TRAVERSAL = ['..\\..\\..\\Users\\x\\a.txt', '../../tmp/a', 'C:\\x.exe', 'C:/x.bin', 'a/b', 'a\\b', 'x:y', '-rf', '..', 'a..b', 'git;calc', 'x’;calc'];

test('the executable resolver only looks up bare command names', () => {
  for (const name of TRAVERSAL) {
    assert.equal(isBareExecutableName(name), false, name);
    assert.deepEqual(resolveExecutableCandidates(name), [], name);
  }
  assert.deepEqual(resolveExecutableCandidates('..\\..\\Windows\\System32\\cmd'), []);
  assert.equal(isBareExecutableName(' git'), false);
  for (const name of ['git', 'yt-dlp', '7z', 'node', 'x-terminal-emulator', 'wkhtmltopdf', 'claude.cmd']) assert.equal(isBareExecutableName(name), true, name);
});

test('the real resolver still finds node by its bare name', t => {
  const found = resolveExecutableCandidates('node');
  if (!found.length) return t.skip('node is not on PATH for this process');
  assert.ok(found.every(p => /node(\.exe|\.cmd|\.bat|\.com)?$/i.test(p)));
});

function harness() {
  const source = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  const parsed = ts.createSourceFile('server.ts', source, ts.ScriptTarget.Latest, true);
  const pick = name => parsed.statements.find(n => ts.isFunctionDeclaration(n) ? n.name?.text === name
    : ts.isVariableStatement(n) && n.declarationList.declarations.some(d => d.name.getText(parsed) === name))?.getText(parsed);
  const code = ts.transpileModule(['CLI_CANDIDATES', 'probeCli', 'buildDesktopCapabilities'].map(pick).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText.replace(/^const /gm, 'var ');
  const calls = { find: [], run: [] };
  let readAllowed = true;
  const context = vm.createContext({
    isBareExecutableName, resolveWindowsShimSpawn: shimModule.resolveWindowsShimSpawn,
    hasBridgePermission: p => p === 'read' ? readAllowed : true,
    permissionDenied: p => ({ success: false, error: `Permission denied: ${p}` }),
    findExecutable: async name => { calls.find.push(name); return name === 'missing' ? null : `C:/tools/${name}.exe`; },
    runProcess: async (file, args) => { calls.run.push([file, ...args]); return { stdout: 'v1.2.3\n', stderr: '', code: 0 }; },
  });
  vm.runInContext(code, context);
  return { context, calls, setRead: v => { readAllowed = v; } };
}

test('check_cli never spawns a caller-chosen binary', async () => {
  const h = harness();
  for (const name of TRAVERSAL) {
    const result = await h.context.buildDesktopCapabilities('check_cli', name);
    assert.equal(result.success, false, name);
    assert.match(result.error, /bare CLI name only/, name);
  }
  assert.deepEqual(h.calls, { find: [], run: [] });

  const unlisted = await h.context.buildDesktopCapabilities('check_cli', 'blender');
  assert.equal(unlisted.success, true);
  assert.equal(unlisted.available, true);
  assert.equal(unlisted.version, null);
  assert.equal(unlisted.versionProbe, 'skipped_unlisted');
  assert.deepEqual(h.calls.run, [], 'an unlisted name is resolved, never run');

  const listed = await h.context.buildDesktopCapabilities('check_cli', 'node');
  assert.equal(listed.version, 'v1.2.3');
  assert.deepEqual(h.calls.run, [['C:/tools/node.exe', '--version']], 'catalogue CLI runs its resolved absolute path with fixed args');
});

test('check_cli honours the local Read switch', async () => {
  const h = harness();
  h.setRead(false);
  const result = await h.context.buildDesktopCapabilities('check_cli', 'git');
  assert.equal(result.success, false);
  assert.match(result.error, /read/);
  assert.deepEqual(h.calls, { find: [], run: [] });
});

test('probeCli refuses anything but a catalogue name and its own argv', async () => {
  const h = harness();
  await assert.rejects(h.context.probeCli('../x', ['../x', '--version']), /catalogue CLI name only/);
  await assert.rejects(h.context.probeCli('git', ['C:/evil.exe', '--version']), /catalogue CLI name only/);
  assert.deepEqual(h.calls, { find: [], run: [] });
});
