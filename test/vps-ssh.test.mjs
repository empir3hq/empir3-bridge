import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const handler = readFileSync(new URL('../src/handlers/vps-ssh.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('VPS SSH keeps credentials off argv and removes the ephemeral key', () => {
  assert.match(handler, /writeFileSync\(keyPath/);
  assert.match(handler, /hardenPrivateKeyFile\(keyPath\)/);
  assert.match(handler, /icacls\.exe/);
  assert.match(handler, /'\/inheritance:r'/);
  assert.match(handler, /'\/grant:r'/);
  assert.match(handler, /unlinkSync\(keyPath\)/);
  assert.match(handler, /child\.stdin\?\.end\(input\)/);
  assert.match(handler, /sudoPassword\}\\n\$\{stdin/);
  assert.match(handler, /exec sudo -kS -p '' --/);
  assert.doesNotMatch(handler, /sudo -n/);
  const argvBlock = handler.match(/const args = \[([\s\S]*?)\];\s*const result = await runProcess/)?.[1] || '';
  assert.ok(argvBlock, 'ssh argv block is present');
  assert.doesNotMatch(argvBlock, /sudoPassword|privateKey/);
});

test('VPS SSH has one explicit mutation route and bounded job polling', () => {
  assert.match(handler, /action !== 'exec'/);
  assert.match(handler, /action === 'status'/);
  assert.match(handler, /randomInt\(100_000_000, 1_000_000_000\)/);
  assert.match(handler, /Math\.min\(Number\(raw\.timeoutSec\) \|\| 60, 300\)/);
  assert.match(handler, /transportUncertain: result\.timedOut \|\| code === 255/);
});

test('relay dispatcher exposes desktop:vps through the execute permission gate', () => {
  assert.match(server, /type === 'desktop:vps'/);
  assert.match(server, /handleVpsSsh/);
  assert.match(server, /requiredBridgePermission\(syntheticCmd\)/);
});

// Security audit 2026-12-08 — bridge-cli-exec-5: the route ran ssh with
// StrictHostKeyChecking=no and a NUL / /dev/null known_hosts file, so any
// server answering at the VPS address received the sudo password.
test('VPS SSH never disables host key checking', () => {
  assert.doesNotMatch(handler, /StrictHostKeyChecking=no/);
  assert.doesNotMatch(handler, /UserKnownHostsFile=\$\{process\.platform === 'win32' \? 'NUL'/);
  assert.doesNotMatch(handler, /UserKnownHostsFile=(NUL|\/dev\/null)/);
  const argvBlock = handler.match(/const args = \[([\s\S]*?)\];\s*const result = await runProcess/)?.[1] || '';
  assert.match(argvBlock, /\.\.\.hostKeyCheckingArgs\(knownHostsFile, !!pinned\)/);
});

test('VPS SSH pins host keys', async () => {
  const {
    hostKeyCheckingArgs, pinnedKnownHostsLines, vpsKnownHostsFile, sshOptionPath, knownHostsPattern,
  } = await import('../src/handlers/vps-ssh.ts');
  const supplied = hostKeyCheckingArgs('/tmp/pin', true);
  assert.deepEqual(supplied.slice(0, 2), ['-o', 'StrictHostKeyChecking=yes']);
  assert.ok(supplied.includes('UserKnownHostsFile="/tmp/pin"'));
  const tofu = hostKeyCheckingArgs(vpsKnownHostsFile(), false);
  assert.deepEqual(tofu.slice(0, 2), ['-o', 'StrictHostKeyChecking=accept-new']);
  assert.match(vpsKnownHostsFile(), /\.empir3-bridge[\\/]vps_known_hosts$/);
  assert.ok(tofu.some(a => a.startsWith('UserKnownHostsFile=') && a.includes('vps_known_hosts')));
  assert.ok(!tofu.some(a => /NUL|\/dev\/null/.test(a)), 'the TOFU file is a real file');
  // Spaces in a Windows profile path survive OpenSSH option splitting.
  assert.equal(sshOptionPath('C:\\Users\\A B\\.empir3-bridge\\vps_known_hosts'), '"C:/Users/A B/.empir3-bridge/vps_known_hosts"');
  assert.equal(knownHostsPattern('203.0.113.5', 22), '203.0.113.5');
  assert.equal(knownHostsPattern('203.0.113.5', 2222), '[203.0.113.5]:2222');
  assert.deepEqual(
    pinnedKnownHostsLines('203.0.113.5', 2222, ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOk root@vps']),
    ['[203.0.113.5]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOk'],
  );
  assert.equal(pinnedKnownHostsLines('h', 22, ['ssh-ed25519 AAAA\n* ssh-rsa BBBB']), null, 'no injected known_hosts lines');
  assert.equal(pinnedKnownHostsLines('h', 22, ['garbage']), null);
});

test('VPS SSH rejects malformed server-supplied host keys before connecting', async () => {
  const { handleVpsSsh } = await import('../src/handlers/vps-ssh.ts');
  const r = await handleVpsSsh('exec', {
    host: '203.0.113.5', port: 22, username: 'empir3',
    privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----',
    sudoPassword: 'pw', argv: ['/bin/true'], hostKeys: ['not a key'],
  });
  assert.equal(r.success, false);
  assert.match(r.error, /host keys/i);
});

test('a changed VPS host key is reported as host_key_mismatch, never transportUncertain', async () => {
  const { isHostKeyFailure, hostKeyMismatchResult } = await import('../src/handlers/vps-ssh.ts');
  const changed = '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n...\nHost key verification failed.\n';
  assert.equal(isHostKeyFailure(changed), true);
  assert.equal(isHostKeyFailure('No ED25519 host key is known for [203.0.113.5]:2222 and you have requested strict checking.\nHost key verification failed.'), true);
  assert.equal(isHostKeyFailure('ssh: connect to host 203.0.113.5 port 22: Connection timed out'), false);
  assert.equal(isHostKeyFailure('Permission denied (publickey).'), false);
  const shaped = hostKeyMismatchResult(changed);
  assert.equal(shaped.success, false);
  assert.equal(shaped.stage, 'host_key_mismatch');
  assert.equal(shaped.transportUncertain, false);
  assert.equal(shaped.exitCode, undefined, 'the server treats it as "not started", not as a command result');
  assert.match(shaped.error, /refusing to send credentials/);
  assert.match(handler, /if \(isSshHostKeyRefusal\(result\)\) return hostKeyMismatchResult/);
});

// Review pass 2: the mapper used to fire on ANY stderr containing the words,
// including a remote command's own output (a nested ssh or git fetch), and
// then reported a command that ran as "not started".
test('remote stderr mentioning host key verification is not reported as host_key_mismatch', async () => {
  const { processFailure } = await import('../src/handlers/vps-ssh.ts');
  const remoteText = 'fatal: Could not read from remote repository.\nHost key verification failed.\n';
  for (const code of [0, 1, 128]) {
    const shaped = processFailure({ code, stdout: 'deploying\n', stderr: remoteText, timedOut: false, sessionStarted: true }, 65536);
    assert.notEqual(shaped.stage, 'host_key_mismatch', `exit ${code}`);
    assert.equal(shaped.exited, true);
    assert.equal(shaped.exitCode, code);
  }
  // Even exit 255 with the exact OpenSSH last line is a command result once the session started.
  const ran = processFailure({ code: 255, stdout: '', stderr: 'Host key verification failed.\n', timedOut: false, sessionStarted: true }, 65536);
  assert.notEqual(ran.stage, 'host_key_mismatch');
  assert.equal(ran.exitCode, 255);
  assert.equal(ran.transportUncertain, true, 'a 255 after the session started stays uncertain, never "not started"');
});

test('ssh refusing a changed host key before the session starts is host_key_mismatch', async () => {
  const { processFailure, isSshHostKeyRefusal } = await import('../src/handlers/vps-ssh.ts');
  const changed = '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n...\nHost key verification failed.\r\n';
  const refused = { code: 255, stdout: '', stderr: changed, timedOut: false, sessionStarted: false };
  assert.equal(isSshHostKeyRefusal(refused), true);
  const shaped = processFailure(refused, 65536);
  assert.equal(shaped.stage, 'host_key_mismatch');
  assert.equal(shaped.exitCode, undefined);
  assert.equal(shaped.transportUncertain, false);
  // Not 255, stdout present, or timed out: never the not-started shape.
  assert.equal(isSshHostKeyRefusal({ ...refused, code: 1 }), false);
  assert.equal(isSshHostKeyRefusal({ ...refused, stdout: 'x' }), false);
  assert.equal(isSshHostKeyRefusal({ ...refused, timedOut: true }), false);
  assert.equal(isSshHostKeyRefusal({ ...refused, stderr: 'Host key verification failed.\nsomething the command printed after\n' }), false);
});

test('the session marker proves the command started and is stripped from stderr', async () => {
  const { SESSION_MARKER, takeSessionMarker, buildSudoRootCommand } = await import('../src/handlers/vps-ssh.ts');
  const cmd = buildSudoRootCommand("'/bin/true'");
  assert.ok(cmd.startsWith(`printf '%s\\n' '${SESSION_MARKER}' >&2; exec sudo -kS -p '' -- `), cmd);
  assert.deepEqual(takeSessionMarker(`${SESSION_MARKER}\nreal error\n`), { stderr: 'real error\n', sessionStarted: true });
  assert.deepEqual(takeSessionMarker(`banner\n${SESSION_MARKER}\r\nx`), { stderr: 'banner\nx', sessionStarted: true });
  assert.deepEqual(takeSessionMarker('Host key verification failed.\n'), { stderr: 'Host key verification failed.\n', sessionStarted: false });
  assert.match(handler, /const marked = takeSessionMarker\(result\.stderr\)/);
});
