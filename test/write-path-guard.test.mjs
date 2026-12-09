/**
 * bridge-pairing-sync-3 + bridge-server-3-8 — relay writes into the project
 * mirror (desktop:sync:push, desktop:project:file) and desktop:file push
 * compared paths as text. On Windows '.GIT', 'GIT~1', 'x.bat::$DATA',
 * 'x.bat.' and device names reach a different file than the text says, and a
 * junction inside a project carried writes outside the Projects folder.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, extname, resolve } from 'node:path';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const guard = require('../src/write-path-guard.js');
const { unsafeWriteRelPath, projectWriteRefusal, writeExtension, linkedWriteRefusal } = guard;
const serverSource = fs.readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');

test('project writes refuse case and NTFS aliases of protected names', () => {
  for (const rel of ['.GIT/hooks/pre-commit', '.Git/config', 'GIT~1/hooks/post-checkout', 'a/.git./config', '.git /x',
    '.EMPIR3-PROJECT.JSON', '.Empir3-Sync-State.json', 'run.bat::$DATA', 'run.bat.', 'run.bat ', 'CON', 'nul.txt', 'COM1.log',
    'a//b', './x', 'a/../b', '.empir3-trash/x', 'sub/.GIT/hooks/pre-commit']) {
    assert.ok(unsafeWriteRelPath(rel, 'win32'), `win32 refuses ${rel}`);
  }
  assert.ok(unsafeWriteRelPath('.GIT/hooks/x', 'darwin'), 'darwin folds case too');
  assert.ok(unsafeWriteRelPath('a\u0000b', 'linux'), 'NUL refused everywhere');
  for (const platform of ['win32', 'darwin', 'linux']) {
    for (const rel of ['src/index.ts', 'Build/out.txt', 'notes~draft.md', 'docs/README.md', 'v2~final/a.txt', 'src/app.js', 'scripts/run.ps1', 'gradle/wrapper/gradle-wrapper.jar', 'sub/.empir3-project.json']) {
      assert.equal(unsafeWriteRelPath(rel, platform), null, `${platform} allows ${rel}`);
    }
  }
  // On Linux '.GIT' is a distinct directory (SYNC_IGNORED_NAMES covers '.git').
  assert.equal(unsafeWriteRelPath('.GIT/x', 'linux'), null);
});

test('Windows stream and device names are refused before the extension check', () => {
  for (const rel of ['tool.exe::$DATA', 'a/b.bat:x', 'CON.txt', 'dir/x.exe.', 'x.exe ']) {
    assert.ok(projectWriteRefusal(rel, 'win32'), rel);
  }
  assert.equal(projectWriteRefusal('notes/10:30.md', 'linux'), null, "':' is a legal name on Linux");
  assert.equal(projectWriteRefusal('src/app.js', 'win32'), null);
  assert.equal(projectWriteRefusal('scripts/run.ps1', 'win32'), null);
  // The type denylist reads the name Windows will actually create.
  assert.equal(writeExtension('RUN.BAT. '), '.bat');
  assert.equal(writeExtension('dir/x.exe.'), '.exe');
  assert.equal(writeExtension('a.Lnk'), '.lnk');
});

test('the executable-type denylist covers Windows double-click types and keeps project source writable', () => {
  const m = /const BLOCKED_EXT_WRITE = new Set\(\[([^\]]+)\]\);/.exec(serverSource);
  assert.ok(m);
  for (const ext of ['.exe', '.bat', '.cmd', '.hta', '.jse', '.vbe', '.lnk', '.cpl', '.msc', '.scf', '.appref-ms', '.settingcontent-ms']) {
    assert.match(m[1], new RegExp(`'\\${ext}'`), `${ext} blocked`);
  }
  for (const ext of ['.js', '.jar', '.ps1', '.html', '.css']) {
    assert.doesNotMatch(m[1], new RegExp(`'\\${ext}'`), `${ext} must stay writable`);
  }
});

test('source guard: writeCompanionProjectFile checks the name before the ignore list, extension, mkdir and write', () => {
  const start = serverSource.indexOf('function writeCompanionProjectFile(');
  const body = serverSource.slice(start, serverSource.indexOf('async function handleFileCommand', start));
  const nameCheck = body.indexOf('unsafeWriteRelPath(rel');
  assert.ok(nameCheck > 0);
  assert.ok(nameCheck < body.indexOf('shouldIgnoreSyncPath(rel)'));
  assert.ok(nameCheck < body.indexOf('writeExtension(rel)'));
  assert.ok(nameCheck < body.indexOf('join(projectDir, rel)'));
  assert.equal(body.indexOf('extname(rel)'), -1, 'the raw extname check is gone');
  const linked = body.indexOf('linkedWriteRefusal(');
  assert.ok(linked > 0 && linked < body.indexOf('writeProjectMeta(') && linked < body.indexOf('mkdirSync('));
  assert.ok(body.indexOf('linkedWriteRefusal(', linked + 1) > body.indexOf('mkdirSync('), 'checked again after the folders exist');
  assert.ok(body.indexOf('linkedWriteRefusal(', linked + 1) < body.indexOf('writeFileSync('));
  // desktop:file push uses the same normalised extension.
  const push = serverSource.slice(serverSource.indexOf("if (type === 'desktop:file' && (action === 'push' || !action))"), serverSource.indexOf("if (type === 'desktop:file:pull' || action === 'pull')"));
  assert.ok(push.includes('writeExtension(safeName)'));
  assert.ok(push.includes('unsafeWriteRelPath(subfolder'));
});

function extract(name) {
  const sf = ts.createSourceFile('server.ts', serverSource, ts.ScriptTarget.Latest, true);
  const fn = sf.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
  assert.ok(fn, name);
  return ts.transpileModule(fn.getText(sf), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

function loadWriter(root, projectDir) {
  const code = ['writeCompanionProjectFile', 'sanitizeRelativePath', 'withinPath', 'dedupePath', 'fileSha256'].map(extract).join('\n');
  const blocked = /const BLOCKED_EXT_WRITE = (new Set\(\[[^\]]+\]\));/.exec(serverSource)[1];
  const context = vm.createContext({
    BLOCKED_EXT_WRITE: vm.runInNewContext(blocked),
    CASE_INSENSITIVE_FS: process.platform === 'win32' || process.platform === 'darwin',
    unsafeWriteRelPath: guard.unsafeWriteRelPath, writeExtension: guard.writeExtension, linkedWriteRefusal: guard.linkedWriteRefusal,
    shouldIgnoreSyncPath: () => false,
    projectDirFor: () => ({ root, projectDir, folder: 'Proj' }),
    writeProjectMeta: () => {},
    existsSync: fs.existsSync, mkdirSync: fs.mkdirSync, writeFileSync: fs.writeFileSync, statSync: fs.statSync, readFileSync: fs.readFileSync,
    join, dirname, extname, resolve, createHash, Buffer,
    localSyncSeen: new Map(), localFileSignature: () => 'sig',
    recordSyncedHash: () => {}, lastSyncedHash: () => null, lastParkedHash: () => null, recordParkedHash: () => {},
    process,
  });
  vm.runInContext(code, context);
  return context.writeCompanionProjectFile;
}

function linkDir(target, at) {
  fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
}

test('writes never follow a link out of the project', () => {
  const base = fs.mkdtempSync(join(tmpdir(), 'empir3-write-guard-'));
  try {
    const root = join(base, 'Projects');
    const projectDir = join(root, 'Proj');
    const outside = join(base, 'outside');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    linkDir(outside, join(projectDir, 'escape'));
    const write = loadWriter(root, projectDir);

    const escaped = write('Proj', 'escape/x.txt', 'pwned');
    assert.equal(escaped.success, false);
    assert.match(escaped.error, /Refusing to write unsafe path/);
    const nested = write('Proj', 'escape/deeper/x.txt', 'pwned');
    assert.equal(nested.success, false);
    assert.deepEqual(fs.readdirSync(outside), [], 'nothing was created outside the project');

    // A project folder that is itself a link out of the Projects root.
    const linkedProject = join(root, 'Linked');
    linkDir(outside, linkedProject);
    const viaProject = loadWriter(root, linkedProject)('Linked', 'y.txt', 'pwned');
    assert.equal(viaProject.success, false);
    assert.deepEqual(fs.readdirSync(outside), []);

    // Ordinary writes, including new sub-folders, still land.
    const ok = write('Proj', 'src/deep/a.txt', 'hello');
    assert.equal(ok.success, true, ok.error);
    assert.equal(fs.readFileSync(join(projectDir, 'src', 'deep', 'a.txt'), 'utf8'), 'hello');
    if (process.platform === 'win32') {
      const stream = write('Proj', 'tool.exe::$DATA', 'MZ');
      assert.equal(stream.success, false);
      assert.equal(fs.existsSync(join(projectDir, 'tool.exe')), false);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a hard link or file link inside the project is never written through', () => {
  const base = fs.mkdtempSync(join(tmpdir(), 'empir3-write-guard-'));
  try {
    const root = join(base, 'Projects');
    const projectDir = join(root, 'Proj');
    fs.mkdirSync(projectDir, { recursive: true });
    const victim = join(base, 'victim.txt');
    fs.writeFileSync(victim, 'original');
    fs.linkSync(victim, join(projectDir, 'hard.txt'));
    assert.ok(linkedWriteRefusal({ root, projectDir, savePath: join(projectDir, 'hard.txt') }));
    assert.equal(linkedWriteRefusal({ root, projectDir, savePath: join(projectDir, 'fresh.txt') }), null);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'original');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
