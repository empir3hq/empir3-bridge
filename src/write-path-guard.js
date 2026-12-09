/**
 * write-path-guard — validate a relative path BEFORE the Bridge writes a file
 * that came from the relay (project mirror hydration `desktop:sync:push`, agent
 * writes `desktop:project:file`, `desktop:file` push).
 *
 * The ignore list and the executable-type denylist used to compare the path as
 * plain text. On Windows (and case-insensitive macOS volumes) the filesystem
 * normalises names the text compare never saw:
 *
 *   '.GIT/hooks/pre-commit', 'GIT~1/hooks/...'  -> the project's real .git dir
 *   'run.bat::$DATA', 'run.bat:x'               -> the default/alt NTFS stream
 *   'run.bat.', 'run.bat '                      -> 'run.bat' (trailing dot/space)
 *   'CON', 'nul.txt', 'COM1.log'                -> a device, not a file
 *
 * and a junction or symlink inside a project redirects a write outside the
 * Projects folder. This module is the one place those rules live; server.ts
 * calls it right after sanitizeRelativePath and before anything is created.
 *
 * Pure CJS (like empir3-url / sync-limits) so the daemon bundle and the .mjs
 * tests load the same code. Every function takes the platform and fs as
 * parameters so each platform's rules are testable on any host.
 */

'use strict';

const nodeFs = require('node:fs');
const nodePath = require('node:path');

const PROJECT_META_FILE = '.empir3-project.json';
const SYNC_STATE_FILE = '.empir3-sync-state.json';

/** Directories a relay write must never land in, at any depth. */
const PROTECTED_DIR_NAMES = ['.git', '.empir3-trash'];
/** Bridge bookkeeping files at the project root. */
const PROTECTED_ROOT_FILES = [PROJECT_META_FILE, SYNC_STATE_FILE, `${SYNC_STATE_FILE}.tmp`];

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
// 8.3 short-name shape (GIT~1, PROGRA~1.EXE). Deliberately narrow so names a
// person uses ('notes~draft.md', 'v2~final') stay writable.
const WINDOWS_SHORT_NAME = /^[^.~]{1,6}~\d+(\.[^.]{0,3})?$/i;
// eslint-disable-next-line no-control-regex
const WINDOWS_ILLEGAL_CHARS = /[<>:"|?*\u0000-\u001f]/;
// eslint-disable-next-line no-control-regex
const NUL_CHAR = /\u0000/;

function caseInsensitive(platform) {
  return platform === 'win32' || platform === 'darwin';
}

/** Basename with the trailing dots/spaces Windows strips, lowercased, then its
 *  extension: 'RUN.BAT. ' -> '.bat'. Used for the executable-type denylist on
 *  every platform so a Windows mirror cannot be reached by a trailing dot. */
function writeExtension(name) {
  const base = String(name || '').split(/[\\/]/).pop() || '';
  const trimmed = base.replace(/[. ]+$/, '').toLowerCase();
  return nodePath.extname(trimmed);
}

/**
 * Return a short reason when `rel` (already through sanitizeRelativePath, so
 * '/'-separated) must not be written on `platform`; null when it is fine.
 */
function unsafeWriteRelPath(rel, platform = process.platform) {
  const text = String(rel == null ? '' : rel);
  if (!text) return 'empty path';
  if (NUL_CHAR.test(text)) return 'path contains a NUL character';
  const parts = text.split('/');
  const fold = caseInsensitive(platform);
  const same = (a, b) => (fold ? a.toLowerCase() === b.toLowerCase() : a === b);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === '' || part === '.' || part === '..') return `invalid path component "${part}"`;
    if (platform === 'win32') {
      if (WINDOWS_ILLEGAL_CHARS.test(part)) return `invalid file name for Windows: ${part}`;
      if (/[. ]$/.test(part)) return `invalid file name for Windows: ${part}`;
      if (WINDOWS_RESERVED_NAME.test(part)) return `reserved Windows device name: ${part}`;
      if (WINDOWS_SHORT_NAME.test(part)) return `Windows short-name alias: ${part}`;
    }
    if (PROTECTED_DIR_NAMES.some(name => same(part, name))) return `protected folder: ${part}`;
    if (i === 0 && PROTECTED_ROOT_FILES.some(name => same(part, name))) return `protected Bridge file: ${part}`;
  }
  return null;
}

/** Alias kept for the server-3-8 finding's name; same rules. */
function projectWriteRefusal(rel, platform = process.platform) {
  return unsafeWriteRelPath(rel, platform);
}

function isWithin(target, root, platform = process.platform) {
  let t = nodePath.resolve(target);
  let r = nodePath.resolve(root);
  if (caseInsensitive(platform)) { t = t.toLowerCase(); r = r.toLowerCase(); }
  if (t === r) return true;
  const base = r.replace(/[\\/]+$/, '');
  return t.startsWith(base + '/') || t.startsWith(base + '\\');
}

function realpathOf(p, fs) {
  const native = fs.realpathSync && fs.realpathSync.native;
  try { return native ? native(p) : fs.realpathSync(p); }
  catch { return fs.realpathSync(p); }
}

/** Deepest ancestor of `p` (inclusive) that exists, without following a
 *  dangling link past itself. */
function existingAncestor(p, fs) {
  let current = nodePath.resolve(p);
  for (;;) {
    try { fs.lstatSync(current); return current; } catch { /* walk up */ }
    const parent = nodePath.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

/**
 * Refuse a write whose real location (after junctions, symlinks and 8.3
 * names) leaves the project folder, or whose project folder leaves the
 * Projects root, or whose target is itself a link / hard link. Safe to call
 * before anything is created: it resolves the deepest EXISTING ancestor.
 */
function linkedWriteRefusal({ root, projectDir, savePath, platform = process.platform, fs = nodeFs }) {
  try {
    const realRoot = realpathOf(existingAncestor(root, fs), fs);
    const projectAnchor = existingAncestor(projectDir, fs);
    const realProjectAnchor = realpathOf(projectAnchor, fs);
    if (!isWithin(realProjectAnchor, realRoot, platform)) return 'the project folder resolves outside the Projects folder';
    const projectExists = nodePath.resolve(projectAnchor) === nodePath.resolve(projectDir);
    const realProject = projectExists ? realProjectAnchor : null;
    const dirAnchor = existingAncestor(nodePath.dirname(savePath), fs);
    const realDir = realpathOf(dirAnchor, fs);
    if (!isWithin(realDir, realProject || realRoot, platform)) return 'the path resolves outside the project folder';
    let st = null;
    try { st = fs.lstatSync(savePath); } catch { st = null; }
    if (st) {
      if (st.isSymbolicLink()) return 'the target is a link';
      if (!st.isFile()) return 'the target is not a regular file';
      if (Number(st.nlink) > 1) return 'the target is a hard link';
    }
    return null;
  } catch (error) {
    return `could not verify the write location (${(error && error.code) || (error && error.message) || error})`;
  }
}

module.exports = {
  PROTECTED_DIR_NAMES,
  PROTECTED_ROOT_FILES,
  unsafeWriteRelPath,
  projectWriteRefusal,
  writeExtension,
  linkedWriteRefusal,
  isWithin,
};
