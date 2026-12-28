/** A Chrome the Bridge did not start can hold its profile (Work Board eb83f5f3). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import holder from '../src/chrome-profile-holder.js';

const { findProfileHolder, profileHolderMessage } = holder;
const PROFILE = 'C:\\Users\\you\\.empir3-bridge\\profile';
const chrome = '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"';
const find = cmd => findProfileHolder(PROFILE, [{ pid: 9, cmd }]);

test('the customer\'s case: an installed-app shortcut on the Bridge profile', () => {
  const found = find(`${chrome} --source-shortcut="C:\\Users\\you\\Desktop\\Empir3.lnk" --user-data-dir="${PROFILE}" --profile-directory=Default --app-id=abc`);
  assert.deepEqual(found, { pid: 9, app: true });
  assert.match(profileHolderMessage(found), /started from an app shortcut/);
});

test('a plain Chrome on the profile is named too', () => {
  const found = find(`${chrome} --user-data-dir=${PROFILE}`);
  assert.deepEqual(found, { pid: 9, app: false });
  assert.match(profileHolderMessage(found), /started outside the Bridge/);
});

test('the Bridge\'s own Chrome, its helpers and other profiles are left alone', () => {
  for (const cmd of [
    `${chrome} --remote-debugging-port=9222 --user-data-dir=${PROFILE}`,
    `${chrome} --type=renderer --user-data-dir="${PROFILE}" --lang=en`,
    `${chrome} --user-data-dir="${PROFILE}-test"`,
    `${chrome} --user-data-dir="C:\\Users\\you\\AppData\\Local\\Google\\Chrome\\User Data"`,
    chrome, '',
  ]) assert.equal(find(cmd), null, cmd);
});

test('a profile path with spaces works on every system', () => {
  assert.equal(findProfileHolder('/Users/you/.empir3 bridge/profile', [{ pid: 3, cmd: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/you/.empir3 bridge/profile --app-id=x' }])?.pid, 3);
});

test('the message tells the user what to do and is not mistaken for "still starting"', () => {
  const message = profileHolderMessage({ app: true });
  assert.match(message, /Close every window of that Chrome, then choose Open browser/);
  // server.ts retries on this wording; the refusal must come back at once.
  assert.doesNotMatch(message, /Not connected|CDP not connected|Browser WS not connected/i);
});

test('the reason reaches the health answer and the status answer', () => {
  const read = name => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(read('bridge.ts'), /profileHeldMessage \? \{ browserProblem: profileHeldMessage \} : \{\}/);
  assert.equal(read('server.ts').match(/browserProblem \? \{ browserProblem \} : \{\}/g).length, 2);
});
