import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
const { blockedCredentialReadPath, canonicalReadablePath } = createRequire(import.meta.url)('../src/path-guard.js');

test('Bridge and CLI credentials are denied on Windows, Linux, and macOS', () => {
  for (const path of [
    'C:\\Users\\fixture\\AppData\\Roaming\\Empir3\\bridge-auth.json',
    'C:\\Users\\fixture\\.codex\\auth.json', 'C:\\Users\\fixture\\.claude\\.credentials.json',
    '/home/fixture/.codex/auth.json', '/home/fixture/.claude/.credentials.json',
    '/Users/fixture/.grok/auth.json', '/Users/fixture/.empir3-bridge/config.json.bak',
    '/home/fixture/.config/gemini/credentials.json', '/home/fixture/.claude/secrets.md',
    '/home/fixture/.gemini/oauth_creds.json',
    'C:\\Users\\fixture\\AppData\\Local\\Google\\Chrome\\User Data\\Local State',
  ]) assert.ok(blockedCredentialReadPath(path, path.startsWith('C:') ? 'win32' : 'linux'), path);
  for (const path of ['/home/fixture/project/auth.json', '/home/fixture/.claude/skills/work/SKILL.md', 'C:\\work\\authentication.md']) {
    assert.equal(blockedCredentialReadPath(path), null, path);
  }
  assert.ok(blockedCredentialReadPath('C:\\work\\file.txt:secret', 'win32'));
  assert.ok(blockedCredentialReadPath('\\\\server\\share\\file.txt', 'win32'));
});

test('canonical containment rejects directory junctions, renamed hard links, and credential aliases', () => {
  const root = mkdtempSync(join(tmpdir(), 'empir3-read-guard-'));
  try {
    const allowed = join(root, 'project');
    const outside = join(root, 'outside');
    const creds = join(root, '.codex');
    for (const dir of [allowed, outside, creds]) mkdirSync(dir);
    writeFileSync(join(allowed, 'notes.txt'), 'ordinary fixture');
    writeFileSync(join(outside, 'private.txt'), 'synthetic');
    writeFileSync(join(creds, 'auth.json'), 'synthetic, not a credential');
    symlinkSync(outside, join(allowed, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    symlinkSync(creds, join(allowed, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(canonicalReadablePath(join(allowed, 'notes.txt'), { allowedRoots: [allowed] }).ok, true);
    assert.equal(canonicalReadablePath(join(allowed, 'escape', 'private.txt'), { allowedRoots: [allowed] }).ok, false);
    assert.equal(canonicalReadablePath(join(allowed, 'alias', 'auth.json')).ok, false);
    linkSync(join(creds, 'auth.json'), join(allowed, 'innocent.txt'));
    assert.equal(canonicalReadablePath(join(allowed, 'innocent.txt')).ok, false);
    assert.equal(canonicalReadablePath(join(allowed, 'notes.txt'), { protectedPaths: [join(allowed, 'notes.txt')] }).ok, false);
  } finally {
    // root is a freshly created fixture directory. Node removes junctions
    // themselves, never follows them to their targets.
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('empir3-read-guard-'));
    rmSync(root, { recursive: true, force: true });
  }
});
// bridge-pairing-sync-1 / bridge-server-3-6 (2026-12-08 audit). File pull is
// Read (on by default); the Bridge's own private state, its Chrome profiles
// and the CLI transcripts it can reach must never be exported by it.
test('Bridge private state and CLI transcripts are never exported by file pull', () => {
  const win = [
    'C:\\Users\\fixture\\AppData\\Roaming\\Empir3\\bridge-pending-retire.json',
    'C:\\Users\\fixture\\AppData\\Roaming\\Empir3\\bridge-enroll.json',
    'C:\\Users\\fixture\\AppData\\Roaming\\Empir3\\obsidian-index.json',
    'C:\\Users\\fixture\\AppData\\Roaming\\Empir3\\bridge.log',
    'C:\\Users\\fixture\\AppData\\Roaming\\Empir3\\tray.log',
    'C:\\Users\\fixture\\.empir3-bridge\\profiles\\account-0123456789abcdef0123\\Default\\Network\\Cookies',
    'C:\\Users\\fixture\\.empir3-bridge\\profile\\Local State',
    'C:\\Users\\fixture\\.empir3-bridge\\account-profile-active.json',
    'C:\\Users\\fixture\\.empir3-bridge\\nonce',
    'C:\\Users\\fixture\\.empir3-bridge\\cli-runs\\x.prompt.txt',
    'C:\\Users\\fixture\\.empir3-bridge\\jobs\\j.log',
    'C:\\Users\\fixture\\.empir3-bridge\\runtime\\feedback\\chat.jsonl',
    'C:\\Users\\fixture\\.claude\\projects\\slug\\a.jsonl',
    'C:\\Users\\fixture\\.codex\\sessions\\2026\\x.jsonl',
    'C:\\Users\\fixture\\AppData\\Roaming\\GitHub CLI\\hosts.yml',
  ];
  const posix = [
    '/home/fixture/.empir3/Empir3/bridge-pending-retire.json',
    '/home/fixture/.empir3/Empir3/bridge-enroll.json',
    '/home/fixture/.empir3-bridge/profiles/account-0123456789abcdef0123/Default/Login Data',
    '/home/fixture/.empir3-bridge/profile/Local State',
    '/home/fixture/.empir3-bridge/account-profile-active.json',
    '/home/fixture/.empir3-bridge/cli-runs/x.prompt.txt',
    '/home/fixture/.empir3-bridge/jobs/j.log',
    '/home/fixture/.claude/projects/slug/a.jsonl',
    '/home/fixture/.codex/archived_sessions/x.jsonl',
    '/home/fixture/.gemini/tmp/chat.json',
    '/home/fixture/.config/gh/hosts.yml',
  ];
  for (const p of win) assert.ok(blockedCredentialReadPath(p, 'win32'), p);
  for (const p of posix) assert.ok(blockedCredentialReadPath(p, 'linux'), p);
  for (const p of ['/home/fixture/.empir3-bridge/runtime/videos/clip.mp4', '/home/fixture/.empir3-bridge/runtime/feedback/shot.png',
    '/home/fixture/.claude/skills/w/SKILL.md', '/home/fixture/Documents/Empir3/Projects/p/a.md']) {
    assert.equal(blockedCredentialReadPath(p, 'linux'), null, p);
  }
});

test('Bridge-owned and generic Chromium profiles are not exportable', () => {
  assert.ok(blockedCredentialReadPath('C:\\Users\\fixture\\.empir3-bridge\\profile\\Default\\Network\\Cookies', 'win32'));
  for (const p of ['/home/fixture/.empir3-bridge/profiles/account-abc/Default/Login Data', '/home/fixture/.empir3-bridge/profile-2/Local State',
    '/home/fixture/.empir3-bridge/profile-electron-dev/Default/Local Storage/leveldb/000003.log', '/opt/portable/User Data/Default/Web Data',
    '/opt/portable/User Data/Default/IndexedDB/https_x/1.log', '/opt/portable/User Data/Default/Cookies-journal']) {
    assert.ok(blockedCredentialReadPath(p, 'linux'), p);
  }
  for (const p of ['/home/fixture/project/cookies.md', '/home/fixture/project/web-data.json', '/home/fixture/.empir3-bridge/runtime/recordings/a.json']) {
    assert.equal(blockedCredentialReadPath(p, 'linux'), null, p);
  }
});

test('protectedDirs refuses a live profile directory, including through a junction alias', () => {
  const root = mkdtempSync(join(tmpdir(), 'empir3-read-guard-'));
  try {
    const profile = join(root, 'live-profile');
    const project = join(root, 'project');
    mkdirSync(join(profile, 'Default'), { recursive: true });
    mkdirSync(project);
    writeFileSync(join(profile, 'Default', 'Preferences'), 'synthetic');
    writeFileSync(join(project, 'notes.txt'), 'ordinary');
    symlinkSync(profile, join(project, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(canonicalReadablePath(join(profile, 'Default', 'Preferences'), { protectedDirs: [profile] }).ok, false);
    assert.equal(canonicalReadablePath(join(project, 'alias', 'Default', 'Preferences'), { protectedDirs: [profile] }).ok, false);
    assert.equal(canonicalReadablePath(join(project, 'notes.txt'), { protectedDirs: [profile] }).ok, true);
  } finally {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('empir3-read-guard-'));
    rmSync(root, { recursive: true, force: true });
  }
});

test('every export path shares one read-protection policy, and file pull has its own switch', async () => {
  const { readFileSync } = await import('node:fs');
  const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  const uses = server.match(/canonicalReadablePath\([^;]*?\.\.\.bridgeReadProtection\(\)/gs) || [];
  assert.equal(uses.length, 3, 'file pull, mirror upload and job output push');
  assert.equal((server.match(/canonicalReadablePath\(/g) || []).length, 3);
  const { policyFixture } = await import('./helpers/server-slice.mjs');
  const f = policyFixture();
  assert.equal(f.context.commandToolName({ type: 'desktop:file:pull' }), 'desktop_file_pull');
  assert.equal(f.context.commandToolName({ type: 'desktop:sync:complete', action: 'pull' }), 'desktop_file_pull');
  assert.equal(f.context.requiredBridgePermission({ type: 'desktop:file:pull' }), 'read');
  // A real, persistable switch: hydrate() keeps only TOOL_META names.
  const { TOOL_META } = await import('../src/tool-defaults.ts');
  const meta = TOOL_META.find(t => t.name === 'desktop_file_pull');
  assert.ok(meta, 'desktop_file_pull has a switch');
  assert.equal(meta.defaultEnabled, true, 'on by default: no behaviour change until the owner turns it off');
});
