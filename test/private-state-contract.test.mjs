// Security audit 2026-12-08 — bridge-mcp-control-6 / bridge-cdp-8.
// Source contract: every writer of private Bridge state goes through the
// private-state helpers, and packaged runtimes ship the helper module.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const server = read('src/server.ts');
const chat = read('src/chat.ts');
const x11 = read('src/desktop-x11.js');
const headless = read('src/headless-entry.js');
const stage = read('scripts/stage-bridge-runtime.cjs');
const daemon = read('src/payload-daemon.ts');
const video = read('src/video-recorder.ts');
const bridge = read('src/bridge.ts');

test('server.ts writes the chat log and CLI transcripts privately', () => {
  assert.doesNotMatch(server, /appendFileSync\(CHAT_LOG/, 'chat log appends must use appendPrivate');
  assert.doesNotMatch(server, /writeFileSync\(CHAT_LOG/, 'chat log rewrites must use writePrivate');
  assert.doesNotMatch(server, /mkdirSync\(CLI_RUNS_DIR/, 'cli-runs must be created with ensurePrivateDir');
  assert.match(server, /ensurePrivateDir\(CLI_RUNS_DIR\)/);
  assert.doesNotMatch(server, /writeFileSync\(tmpPromptFile/);
  assert.doesNotMatch(server, /writeFileSync\(join\(RECORDINGS_DIR/);
  assert.doesNotMatch(server, /writeFileSync\(CONTEXT_FILE/);
});

test('server.ts creates FEEDBACK_DIR, RECORDINGS_DIR and VIDEO_DIR privately', () => {
  for (const dir of ['FEEDBACK_DIR', 'RECORDINGS_DIR', 'VIDEO_DIR']) {
    assert.match(server, new RegExp(`ensurePrivateDir\\(${dir}\\)`), `${dir} must go through ensurePrivateDir`);
  }
  assert.doesNotMatch(server, /mkdirSync\(FEEDBACK_DIR/);
  assert.doesNotMatch(server, /mkdirSync\(RECORDINGS_DIR/);
  assert.match(server, /ensurePrivateDir\(bridgeStateRoot\(\)\)/);
});

test('chat.ts ensureConvDir calls ensurePrivateDir', () => {
  const fn = chat.slice(chat.indexOf('function ensureConvDir'), chat.indexOf('function persistTurn'));
  assert.match(fn, /ensurePrivateDir\(CONV_DIR\)/);
  assert.match(chat, /appendPrivate\(join\(CONV_DIR/);
});

test('desktop-x11.js screenshot calls ensurePrivateDir', () => {
  const fn = x11.slice(x11.indexOf('async function screenshot'));
  assert.match(fn.slice(0, 400), /ensurePrivateDir\(outDir\)/);
  assert.match(fn, /makeFilePrivate\(file\)/);
});

test('headless-entry.js calls ensurePrivateDir(bridgeStateRoot())', () => {
  assert.match(headless, /require\('\.\/private-state\.js'\)/);
  assert.match(headless, /ensurePrivateDir\(bridgeStateRoot\(\)\)/);
});

test('scripts/stage-bridge-runtime.cjs ships private-state.js', () => {
  assert.match(stage, /'private-state\.js'/);
});

test('payload daemon writes the nonce privately', () => {
  // The token is owned by src/local-token.js (0600 file, owner-only ACL on
  // Windows); the daemon additionally keeps the whole state dir at 0700.
  const localToken = read('src/local-token.js');
  assert.match(daemon, /ensurePrivateDir\(bridgeStateRoot\(\)\)/);
  assert.match(daemon, /ensureLocalToken\(/);
  assert.match(localToken, /mode: 0o600/);
});

test('video recorder and Chrome profile directories are private', () => {
  assert.match(video, /await this\.privateDir\(this\.root\)/);
  assert.match(video, /await this\.privateDir\(r\.dir\)/);
  assert.match(video, /'recording\.json'\),JSON\.stringify\(\{\.\.\.result,frames:r\.frames\},null,2\),\{mode:0o600\}/);
  assert.match(video, /await this\.privateFile\(output\)/);
  assert.match(bridge, /mkdirSync\(PROFILE_DIR, \{ recursive: true, mode: 0o700 \}\)/);
});
