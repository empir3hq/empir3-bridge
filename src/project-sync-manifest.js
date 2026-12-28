'use strict';

const { readdir, readFile, stat } = require('node:fs/promises');
const fs = require('node:fs');
const { dirname, join } = require('node:path');

const DEFAULT_BATCH_SIZE = 64;
const ACCOUNT_KEY_RE = /^[a-f0-9]{20}$/;
const PROJECTS_ACCOUNT_MARKER_FILE = 'projects-account-marker.json';

// ---- Per-account mirror isolation -----------------------------------------
//
// A mirror folder belongs to the Empir3 account (user + server, see
// account-profile.js accountKeyFor) that created it: `.empir3-project.json`
// carries `accountKey`. After an account switch on one computer the next
// account must not receive the previous account's project names, file
// inventory or later edits. Folders from before this field existed
// ("unstamped legacy") are adopted ONCE by the first signed-in account,
// recorded in ~/.empir3-bridge/projects-account-marker.json (the same pattern
// as account-profile-migration.json), and never offered to another account.
// Nothing is moved or deleted. With no account (local-only), all folders stay
// visible, as before.

function validAccountKey(value) {
  return ACCOUNT_KEY_RE.test(String(value || ''));
}

/** Who may see this project folder's meta. */
function projectMetaVisibleTo(meta, access = {}) {
  const accountKey = String(access.accountKey || '');
  if (!accountKey) return true;
  const owner = String(meta?.accountKey || '');
  if (owner) return owner === accountKey;
  return !!access.legacyOwnerKey && access.legacyOwnerKey === accountKey;
}

function readLegacyProjectsOwner(markerFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    return validAccountKey(parsed?.accountKey) ? parsed.accountKey : '';
  } catch {
    return '';
  }
}

/** Return the account that owns unstamped legacy folders, claiming them for
 *  `accountKey` when nobody has yet. An unreadable existing marker is treated
 *  conservatively: no account adopts them. */
function adoptLegacyProjectsOwner(markerFile, accountKey) {
  if (fs.existsSync(markerFile)) return readLegacyProjectsOwner(markerFile);
  if (!validAccountKey(accountKey)) return '';
  try {
    fs.mkdirSync(dirname(markerFile), { recursive: true });
    const temp = `${markerFile}.tmp-${process.pid}`;
    fs.writeFileSync(temp, JSON.stringify({ version: 1, accountKey, adoptedAt: new Date().toISOString() }, null, 2), 'utf8');
    fs.renameSync(temp, markerFile);
    return accountKey;
  } catch {
    return '';
  }
}

function localFileSignature(file) {
  return `${Number(file?.size || 0)}:${Math.round(Number(file?.mtimeMs || 0))}`;
}

async function readProjectMeta(projectDir, metaFileName) {
  try {
    return JSON.parse(await readFile(join(projectDir, metaFileName), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Build the local project-mirror manifest without monopolizing the Bridge event
 * loop. Directory reads and file stats stay asynchronous, with a bounded batch
 * size so large workspaces remain responsive without issuing unbounded I/O.
 */
async function buildProjectManifest({
  root,
  metaFileName,
  shouldIgnorePath,
  maxFileBytes,
  onSkip = () => {},
  onError = () => {},
  batchSize = DEFAULT_BATCH_SIZE,
  includeMeta = null,
} = {}) {
  if (!root || !metaFileName || typeof shouldIgnorePath !== 'function') {
    throw new Error('root, metaFileName, and shouldIgnorePath are required');
  }
  const boundedBatchSize = Number.isInteger(batchSize) && batchSize > 0
    ? Math.min(batchSize, 256)
    : DEFAULT_BATCH_SIZE;
  const manifest = {};

  let projectFolders;
  try {
    projectFolders = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code !== 'ENOENT') onError({ path: root, error });
    return manifest;
  }

  for (const folderEntry of projectFolders) {
    // Junctions and symlinks are intentionally not followed: a project mirror
    // must never escape its approved root or recurse through a link cycle.
    if (!folderEntry.isDirectory()) continue;
    const folder = folderEntry.name;
    const projectDir = join(root, folder);
    const meta = await readProjectMeta(projectDir, metaFileName);
    if (!meta?.projectId) continue;
    // Another account's folder is not offered at all: no id, name or paths.
    if (typeof includeMeta === 'function' && !includeMeta(meta, folder)) continue;

    const files = [];
    const pendingDirectories = [{ directory: projectDir, prefix: '' }];
    while (pendingDirectories.length > 0) {
      const current = pendingDirectories.pop();
      let entries;
      try {
        entries = await readdir(current.directory, { withFileTypes: true });
      } catch (error) {
        onError({ path: current.directory, error });
        continue;
      }

      for (let offset = 0; offset < entries.length; offset += boundedBatchSize) {
        const batch = entries.slice(offset, offset + boundedBatchSize);
        const discovered = await Promise.all(batch.map(async (entry) => {
          const relativePath = current.prefix
            ? `${current.prefix}/${entry.name}`
            : entry.name;
          if (shouldIgnorePath(relativePath)) return null;
          const fullPath = join(current.directory, entry.name);
          if (entry.isDirectory()) {
            return { kind: 'directory', directory: fullPath, prefix: relativePath };
          }
          if (!entry.isFile()) return null;
          try {
            const fileStat = await stat(fullPath);
            if (!fileStat.isFile()) return null;
            if (fileStat.size > maxFileBytes) {
              onSkip({ path: relativePath, size: fileStat.size, maxFileBytes });
              // Still a REAL local file — it stays in the manifest, flagged,
              // so (a) the sync reconciler never reads "excluded by size" as
              // "user deleted it" and reverse-deletes the server's canonical
              // copy (2026-08-07: every server-generated video > the frame
              // cap was phantom-trashed one scan tick after landing — 25
              // files over 9 days, runway-turn.mp4 caught live), and (b) the
              // server sees it exists and skips redundant re-pushes. The
              // `oversize` flag tells the upload loop to skip content sync.
              return {
                kind: 'file',
                file: {
                  path: relativePath,
                  size: fileStat.size,
                  mtimeMs: fileStat.mtimeMs,
                  hash: '',
                  oversize: true,
                },
              };
            }
            return {
              kind: 'file',
              file: {
                path: relativePath,
                size: fileStat.size,
                mtimeMs: fileStat.mtimeMs,
                hash: '',
              },
            };
          } catch (error) {
            onError({ path: fullPath, error });
            return null;
          }
        }));

        for (const item of discovered) {
          if (!item) continue;
          if (item.kind === 'directory') pendingDirectories.push(item);
          else files.push(item.file);
        }
      }
    }

    const project = {
      projectId: meta.projectId,
      projectName: meta.projectName || folder,
      files,
    };
    manifest[folder] = project;
    manifest[meta.projectId] = project;
  }

  return manifest;
}

module.exports = {
  PROJECTS_ACCOUNT_MARKER_FILE,
  projectMetaVisibleTo,
  readLegacyProjectsOwner,
  adoptLegacyProjectsOwner,
  DEFAULT_BATCH_SIZE,
  buildProjectManifest,
  localFileSignature,
};
