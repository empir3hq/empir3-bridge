// Security audit 2026-12-08 — bridge-cli-exec-3 / bridge-server-4-3, review pass 2.
//
// The lent-gh classifier refused the local-path flags someone had remembered
// to list. gh kept growing new ones (`repo read-file -o <path>`, `--attach
// <file>`, `--worktree <path>`, `gist edit <id> <local file>`), and every new
// verb used to fall through to its group's write scope. This contract walks the
// INSTALLED gh's own --help and fails by name when:
//   * gh has a verb the lend allow-list has not reviewed and the classifier
//     does not refuse it (unknown verbs must be default-deny);
//   * a lent verb has a flag typed file/path/directory (or described as a
//     local path) that the classifier does not refuse;
//   * a lent verb takes a <file>/<path>/<directory>-style positional that the
//     classifier does not refuse.
// Skipped when gh is not installed (CI without gh); the hand-written cases in
// github-cli-scope.test.mjs still run everywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { classifyGhCommand, lentGhVerbs } from '../src/handlers/github-cli.ts';

const probe = spawnSync('gh', ['--version'], { encoding: 'utf8', windowsHide: true });
const ghInstalled = probe.status === 0 && /gh version/i.test(probe.stdout || '');
const SKIP = ghInstalled ? false : 'gh is not installed on this machine';

const LOCAL = 'C:/Users/x/secret.txt';

// Positionals / flags whose "path" is a path in the REMOTE repository, not on
// this device. Each entry is a reviewed decision; add to it only with a reason.
const REMOTE_PATH_POSITIONALS = new Set([
  'repo read-dir',   // [<path>] inside the GitHub repository
  'repo read-file',  // <path> inside the GitHub repository (-o is the local side)
]);
const REMOTE_PATH_FLAGS = new Set([
  'codespace create --devcontainer-path', // devcontainer.json path inside the repository
]);
// string-typed flags whose value gh reads as a LOCAL file even though --help
// does not type it as one.
const KNOWN_STRING_PATH_FLAGS = { 'gist edit': ['add'] };

const ROOT_READ = new Set(['status', 'version', 'help', 'browse', 'api']);

function gh(args) {
  return new Promise(resolve => {
    execFile('gh', args, { encoding: 'utf8', windowsHide: true, timeout: 20_000, env: { ...process.env, GH_PAGER: '', NO_COLOR: '1' } },
      (_err, stdout, stderr) => resolve(`${stdout || ''}${stderr || ''}`));
  });
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

function sections(help) {
  const map = new Map();
  let cur = null;
  for (const line of help.split(/\r?\n/)) {
    if (/^[A-Z][A-Z ]+$/.test(line.trim()) && !/^\s/.test(line)) { cur = line.trim(); map.set(cur, []); continue; }
    if (cur) map.get(cur).push(line);
  }
  return map;
}

function subcommands(help) {
  const out = [];
  for (const [name, lines] of sections(help)) {
    if (!/COMMANDS$/.test(name)) continue;
    for (const l of lines) { const m = /^\s{2}([a-z][a-z0-9-]*):/.exec(l); if (m) out.push(m[1]); }
  }
  return out;
}

function flags(help) {
  const lines = sections(help).get('FLAGS') || [];
  const out = [];
  for (const l of lines) {
    const m = /^\s+(?:-([A-Za-z0-9]), )?--([a-z0-9][a-z0-9-]*)(?: (\S+))?\s{2,}(.*)$/.exec(l);
    if (m) out.push({ short: m[1] || '', long: m[2], type: m[3] || '', desc: m[4] || '' });
  }
  return out;
}

const PATH_TYPE = new Set(['file', 'path', 'directory']);
const PATH_DESC = /\b(path to|path of|path on|directory to|on disk|local (?:file|directory|path|repository)|from (?:a )?file|dotenv)\b/i;

/** key=value flags that honour gh's "@<path>" read-a-file syntax. */
function isAtFileFlag(f) {
  return f.type === 'key=value' && /@<path>|@ syntax/i.test(f.desc);
}

function isPathFlag(key, f) {
  if (!f.type) return false;
  if (isAtFileFlag(f)) return true;
  if (REMOTE_PATH_FLAGS.has(`${key} --${f.long}`)) return false;
  if ((KNOWN_STRING_PATH_FLAGS[key] || []).includes(f.long)) return true;
  return PATH_TYPE.has(f.type) || PATH_DESC.test(f.desc);
}

function usageLine(help) {
  const lines = sections(help).get('USAGE') || [];
  return (lines.find(l => l.trim()) || '').trim();
}

const PATH_TOKEN = /^(file|files|filename|file-path|key-file|path|directory|dir|source|sources|dest)$|-(file|path|dir)$/;

/** Positional argv built from a usage line, taking the first alternative of each group. */
function positionalsFromUsage(usage, prefixWords) {
  let u = usage.split(/\s+/).slice(prefixWords).join(' ').replace(/\[flags\]/g, '');
  for (let guard = 0; guard < 20; guard++) {
    const next = u.replace(/[[{]([^[\]{}]*)[\]}]/, (_m, inner) => inner.split('|')[0].trim());
    if (next === u) break;
    u = next;
  }
  const words = u.split(/\s+/).filter(Boolean);
  const argv = [];
  let hasPath = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.startsWith('-')) { if (words[i + 1]?.startsWith('<')) i++; continue; }
    const m = /^<([^>]+)>(?:\.\.\.)?$/.exec(w);
    if (!m) continue;
    const isPath = PATH_TOKEN.test(m[1]);
    hasPath ||= isPath;
    argv.push(isPath ? LOCAL : 'abc');
  }
  return { argv, hasPath };
}

test('gh --help contract: every lent verb refuses local-path flags and positionals; unreviewed verbs are refused', { skip: SKIP, timeout: 240_000 }, async () => {
  const { groups, repoSubverbs } = lentGhVerbs();
  const failures = [];

  // Root commands gh offers that the lend does not know are refused.
  const rootHelp = await gh(['--help']);
  for (const cmd of subcommands(rootHelp)) {
    if (ROOT_READ.has(cmd) || groups[cmd]) continue;
    for (const argv of [[cmd], [cmd, 'list']]) {
      if (classifyGhCommand(argv).decision !== 'block') failures.push(`unreviewed root command allowed: gh ${argv.join(' ')}`);
    }
  }

  // Every (group, verb) and (repo, verb, sub) gh offers.
  const targets = [];
  const groupHelps = await pool(Object.keys(groups), 6, async g => [g, await gh([g, '--help'])]);
  for (const [g, help] of groupHelps) {
    for (const v of subcommands(help)) {
      if (g === 'repo' && repoSubverbs[v]) {
        const subHelp = await gh(['repo', v, '--help']);
        for (const s of subcommands(subHelp)) targets.push({ words: ['repo', v, s], lent: repoSubverbs[v].includes(s) });
        continue;
      }
      targets.push({ words: [g, v], lent: groups[g].includes(v) });
    }
  }
  targets.push({ words: ['api'], lent: true });

  let checkedFlags = 0;
  await pool(targets, 8, async t => {
    const key = t.words.join(' ');
    if (!t.lent) {
      if (classifyGhCommand([...t.words, 'abc']).decision !== 'block') failures.push(`unreviewed verb allowed: gh ${key}`);
      return;
    }
    const help = await gh([...t.words, '--help']);
    for (const f of flags(help)) {
      if (!isPathFlag(key, f)) continue;
      checkedFlags++;
      const value = isAtFileFlag(f) ? `k=@${LOCAL}` : LOCAL;
      const forms = [[`--${f.long}`, value], [`--${f.long}=${value}`]];
      if (f.short) forms.push([`-${f.short}`, value], [`-${f.short}${value}`]);
      for (const form of forms) {
        const argv = [...t.words, ...form];
        if (classifyGhCommand(argv).decision !== 'block') failures.push(`local-path flag allowed: gh ${argv.join(' ')}`);
      }
    }
    if (REMOTE_PATH_POSITIONALS.has(key)) return;
    const { argv: pos, hasPath } = positionalsFromUsage(usageLine(help), 1 + t.words.length);
    if (hasPath) {
      const argv = [...t.words, ...pos];
      if (classifyGhCommand(argv).decision !== 'block') failures.push(`local-path positional allowed: gh ${argv.join(' ')}`);
    }
  });

  assert.ok(targets.length > 100, `walked ${targets.length} gh verbs; the help parser found too few`);
  assert.ok(checkedFlags >= 10, `found only ${checkedFlags} path-typed flags; the help parser is broken`);
  assert.deepEqual(failures, [], `gh surfaces that would read or write this device:\n${failures.join('\n')}`);
});
