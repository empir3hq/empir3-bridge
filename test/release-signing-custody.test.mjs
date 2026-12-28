import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/signed-macos-candidate.yml', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n');
const RAW_SECRETS = ['EMPIR3_MAC_CERT_P12_B64', 'EMPIR3_MAC_CERT_PASSWORD', 'APPLE_API_KEY_P8_B64'];

function jobEnvBlock(text) {
  const match = text.match(/\n {4}env:\n((?: {6}.*\n| *#.*\n)+)/);
  assert.ok(match, 'job-level env block not found');
  return match[1];
}

function stepBlock(text, name) {
  const start = text.indexOf(`- name: ${name}`);
  assert.ok(start > 0, `step "${name}" not found`);
  const next = text.indexOf('\n      - ', start + 1);
  return text.slice(start, next === -1 ? undefined : next);
}

test('raw Apple signing secrets are scoped to the import step', () => {
  const jobEnv = jobEnvBlock(workflow);
  for (const name of RAW_SECRETS) {
    assert.doesNotMatch(jobEnv, new RegExp(`^\\s*${name}:`, 'm'), `${name} must not be in the job-level env`);
  }
  // Identifiers that signing-config.cjs and cleanup need stay available.
  for (const name of ['EMPIR3_MAC_SIGN_IDENTITY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']) {
    assert.match(jobEnv, new RegExp(`^\\s*${name}: \\$\\{\\{ secrets\\.${name} \\}\\}`, 'm'));
  }
  const importStep = stepBlock(workflow, 'Import ephemeral Developer ID identity and notary key');
  for (const name of RAW_SECRETS) {
    assert.match(importStep, new RegExp(`^\\s*${name}: \\$\\{\\{ secrets\\.${name} \\}\\}`, 'm'), `${name} belongs to the import step`);
  }
  // Every secret reference anywhere in the file is either job-level allowed or in the import step.
  const outside = workflow.replace(importStep, '');
  for (const name of RAW_SECRETS) {
    assert.doesNotMatch(outside, new RegExp(`secrets\\.${name}\\b`), `${name} referenced outside the import step`);
  }
  // The raw PKCS#12 never outlives the keychain import.
  const imported = importStep.indexOf('security import "$certificate_path"');
  const removed = importStep.indexOf('rm -f "$certificate_path"');
  assert.ok(imported > 0 && removed > imported, 'the .p12 is deleted right after it is imported');
  assert.doesNotMatch(importStep, /EMPIR3_MAC_CI_CERTIFICATE=/);
});

test('signing workflow installs dependencies without lifecycle scripts', () => {
  const runs = [...workflow.matchAll(/^\s+(?:run: |)(npm (?:ci|install)\b[^\n]*)$/gm)].map((m) => m[1]);
  assert.ok(runs.length >= 2, 'expected the Bridge and desktop installs');
  for (const line of runs) {
    assert.match(line, /^npm ci\b/, `lockfile-pinned install only: ${line}`);
    assert.match(line, /--ignore-scripts/, `install scripts must be off: ${line}`);
  }
  assert.match(workflow, /npm rebuild node-pty esbuild/);
  assert.match(workflow, /node desktop-shell\/scripts\/apply-packaging-patches\.cjs/);
  // Installs happen before any Apple material exists on the runner.
  assert.ok(workflow.indexOf('npm ci --prefix desktop-shell') < workflow.indexOf('Import ephemeral Developer ID identity'));
});
