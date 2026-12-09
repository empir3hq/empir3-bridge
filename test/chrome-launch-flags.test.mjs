// Agents browse untrusted sites in the controlled Chrome profile. Its launch
// flags used to switch off Safe Browsing list / CRLSet updates
// (--safebrowsing-disable-auto-update, --disable-background-networking), so
// phishing and malware-download warnings went stale.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const bridge = readFileSync(new URL('../src/bridge.ts', import.meta.url), 'utf8');

function launchArgs() {
  const launch = bridge.slice(bridge.indexOf('async function launchChrome('));
  const start = launch.indexOf('const args = [');
  assert.ok(start >= 0, 'launchChrome builds an args array');
  return launch.slice(start, launch.indexOf('];', start) + 2)
    .split('\n').filter(line => !line.trim().startsWith('//')).join('\n');
}

test('controlled Chrome keeps Safe Browsing and component updates on', () => {
  const args = launchArgs();
  assert.doesNotMatch(args, /--safebrowsing-disable-auto-update/, 'flag --safebrowsing-disable-auto-update must not be passed');
  assert.doesNotMatch(args, /--disable-background-networking/, 'flag --disable-background-networking must not be passed (it also stops Safe Browsing updates)');
  // The privacy-preserving flags stay.
  for (const flag of ['--disable-sync', '--disable-translate', '--deny-permission-prompts', '--disable-notifications']) {
    assert.match(args, new RegExp(flag), flag);
  }
});
