import assert from 'node:assert/strict';
import test from 'node:test';
import { findInlineSecrets, scanTrackedDocuments } from '../scripts/check-committed-secrets.mjs';

test('no inline passwords in tracked files', () => {
  assert.deepEqual(scanTrackedDocuments(), []);
});

test('inline credential scanner flags real values and ignores pointers', () => {
  assert.equal(findInlineSecrets('test account (`a@b.test`, password `Abc123!x`, created)').length, 1);
  assert.equal(findInlineSecrets("password: 'hunter2hunter2'").length, 1);
  for (const safe of [
    'password `<see secrets.md>`',
    'password: see secrets.md (test account entry)',
    'set `EMPIR3_MAC_CERT_PASSWORD` in the environment',
    'password `${PASSWORD}`',
    'password `***`',
  ]) {
    assert.deepEqual(findInlineSecrets(safe), [], safe);
  }
});
