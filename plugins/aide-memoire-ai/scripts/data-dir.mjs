// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
//
// The data directory, and the one-time move from the 2.x name.
//
// 3.0.0 renamed the plugin total-recall → aide-memoire-ai, and its data dir
// ~/.total-recall → ~/.aide-memoire-ai. Every reader of the data dir applies this one
// rule: the bundled server (src/paths.ts), the .mjs scripts, and the hook scripts
// through hooks/scripts/_resolve-data-dir.sh (which calls `--resolve` below only
// when a real legacy directory is present). Whoever runs first after the upgrade
// moves the directory; the others then see the result.
//
//  1. AIDE_MEMOIRE_AI_DIR (or, for 3.x, the legacy TOTAL_RECALL_DIR) set → use it.
//  2. ~/.total-recall is not a real directory → ~/.aide-memoire-ai, created lazily by
//     the writers. Exception: a legacy SYMLINK with no ~/.aide-memoire-ai is a user's
//     own setup (data elsewhere) → keep using the legacy path, move nothing.
//  3. ~/.total-recall real, ~/.aide-memoire-ai absent → rename (atomic, same parent),
//     then a RELATIVE symlink at the old path, so absolute personalVault/orgVault
//     paths written into config.json by 2.x keep resolving; one line in
//     .migration.log.
//  4. As 3, with an EMPTY ~/.aide-memoire-ai → remove it, then 3.
//  5. Both hold data → conflict: keep the legacy dir (the user's memories stay
//     visible), delete nothing, warn. load-memory-index.sh tells the user.
//  6. The move fails → check once more (a concurrent caller may have moved it
//     first); still failing → the legacy dir, with a warning.
//
// Remove the legacy handling in 4.0 (plan step E8).
import * as nodeFs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DATA_DIR_NAME = '.aide-memoire-ai';
export const LEGACY_DIR_NAME = '.total-recall';

const defaultWarn = (msg) => process.stderr.write(`aide-memoire-ai: ${msg}\n`);

function kind(fs, p) {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return 'link';
    return st.isDirectory() ? 'dir' : 'other';
  } catch {
    return 'none';
  }
}

function isEmptyDir(fs, p) {
  try {
    return fs.readdirSync(p).length === 0;
  } catch {
    return false;
  }
}

// What to do, from what is on disk.
function classify(fs, oldDir, newDir) {
  const o = kind(fs, oldDir);
  const n = kind(fs, newDir);
  if (o !== 'dir') return o === 'link' && n === 'none' ? 'legacy-link' : 'current';
  if (n === 'none') return 'migrate';
  if (n === 'dir' && isEmptyDir(fs, newDir)) return 'migrate-into-empty';
  return 'conflict';
}

function migrate(fs, oldDir, newDir, intoEmpty, warn) {
  if (intoEmpty) fs.rmdirSync(newDir);
  fs.renameSync(oldDir, newDir);
  try {
    fs.symlinkSync(path.basename(newDir), oldDir);
  } catch (e) {
    warn(`moved ${oldDir} to ${newDir} but could not leave a symlink at the old path: ${e.message}`);
  }
  try {
    fs.appendFileSync(path.join(newDir, '.migration.log'),
      `${new Date().toISOString()} moved ${oldDir} -> ${newDir} (aide-memoire-ai 3.0 rename)\n`);
  } catch { /* the log is informational */ }
}

function conflictMessage(oldDir, newDir) {
  return `both ${oldDir} and ${newDir} hold data; still using ${oldDir}. ` +
    `Merge them by hand and remove one, then restart.`;
}

function decide(fs, oldDir, newDir, warn, mayRetry) {
  const what = classify(fs, oldDir, newDir);
  if (what === 'current') return { dir: newDir, state: 'current' };
  if (what === 'legacy-link') return { dir: oldDir, state: 'legacy-link' };
  if (what === 'conflict') {
    warn(conflictMessage(oldDir, newDir));
    return { dir: oldDir, state: 'conflict' };
  }
  try {
    migrate(fs, oldDir, newDir, what === 'migrate-into-empty', warn);
    return { dir: newDir, state: 'migrated' };
  } catch (e) {
    if (mayRetry) return decide(fs, oldDir, newDir, warn, false);
    warn(`could not move ${oldDir} to ${newDir} (${e.message}); still using ${oldDir}.`);
    return { dir: oldDir, state: 'error' };
  }
}

export function resolveDataDir(home, env = process.env, warn = defaultWarn, fs = nodeFs) {
  const explicit = env.AIDE_MEMOIRE_AI_DIR || env.TOTAL_RECALL_DIR;
  if (explicit) return { dir: path.resolve(explicit), state: 'env' };
  return decide(fs, path.join(home, LEGACY_DIR_NAME), path.join(home, DATA_DIR_NAME), warn, true);
}

// CLI for the hook helper: prints the directory, then the state.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === '--resolve') {
  const r = resolveDataDir(process.env.HOME || os.homedir());
  process.stdout.write(`${r.dir}\n${r.state}\n`);
}
