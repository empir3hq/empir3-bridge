#!/usr/bin/env node
/**
 * check-committed-secrets.mjs — fail when a tracked document records a
 * credential inline ("password `...`", "password: '...'").
 *
 * Operational notes are written in a hurry and end up in git history, then in
 * every clone. Credentials belong in the secrets store; documents point at it.
 *
 *   node scripts/check-committed-secrets.mjs      exit 1 on any hit
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOCUMENT = /\.md$/i;
// "password", "passphrase", "passwd" or "pwd", then a short separator, then a
// quoted or back-ticked value.
const INLINE_SECRET = /\b(?:password|passphrase|passwd|pwd)\b[^`'"\n]{0,16}[`'"]([^`'"\n]{4,})[`'"]/gi;
// Values that are clearly not secrets: placeholders, variables, env names.
const PLACEHOLDER = /^(?:<[^>]*>|\$\{?[A-Za-z_][\w]*\}?|%[A-Za-z_]+%|\*+|x+|\.{3}|secret|password|changeme|redacted|\[redacted\]|see secrets\.md.*|example.*|your[-_ ].*)$/i;
// Environment-variable names (case-sensitive: EMPIR3_MAC_CERT_PASSWORD).
const ENV_NAME = /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/;

/** Inline credential values found in one document's text. */
export function findInlineSecrets(text) {
  const hits = [];
  String(text).split('\n').forEach((line, index) => {
    for (const match of line.matchAll(INLINE_SECRET)) {
      const value = match[1].trim();
      if (PLACEHOLDER.test(value) || ENV_NAME.test(value)) continue;
      hits.push({ line: index + 1, value });
    }
  });
  return hits;
}

/** Scan every tracked document. Returns "file:line" strings (values masked). */
export function scanTrackedDocuments(root = ROOT) {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root }).toString('utf-8').split('\0').filter(Boolean);
  const findings = [];
  for (const rel of files) {
    if (!DOCUMENT.test(rel)) continue;
    let text;
    try { text = readFileSync(join(root, rel), 'utf-8'); } catch { continue; }
    for (const hit of findInlineSecrets(text)) {
      findings.push(`${rel}:${hit.line}  inline credential (${hit.value.slice(0, 2)}${'*'.repeat(Math.max(0, hit.value.length - 2))})`);
    }
  }
  return findings;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const findings = scanTrackedDocuments();
  if (findings.length) {
    console.error('Inline credentials in tracked documents (move them to the secrets store):');
    for (const finding of findings) console.error(`  ${finding}`);
    process.exit(1);
  }
  console.log('No inline credentials in tracked documents.');
}
