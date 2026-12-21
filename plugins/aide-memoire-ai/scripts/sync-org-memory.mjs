#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parseFrontmatter, stringifyFrontmatter } from '../dist/frontmatter.mjs';
import { privacyCheck, sanitizeAllowedDomains } from '../dist/privacy-filter.mjs';
import { atomicWrite, cleanupInFlightTmp } from './atomic-write.mjs';
import { resolveDataDir } from './data-dir.mjs';

const AIDE_MEMOIRE_AI_DIR = resolveDataDir(os.homedir()).dir;

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(AIDE_MEMOIRE_AI_DIR, 'config.json'), 'utf8'));
  } catch { return {}; }
}
const config = loadConfig();

const PERSONAL_VAULT = config.personalVault 
  ? path.resolve(config.personalVault.replace(/^~(?=\/|$)/, os.homedir()))
  : path.join(AIDE_MEMOIRE_AI_DIR, 'personal-vault');

const ORG_VAULT = config.orgVault
  ? path.resolve(config.orgVault.replace(/^~(?=\/|$)/, os.homedir()))
  : path.join(AIDE_MEMOIRE_AI_DIR, 'org', 'org-vault');

const ORG_VAULT_DIR = path.dirname(ORG_VAULT);

// Org-vault branch. Configurable via `orgBranch` in ~/.aide-memoire-ai/config.json;
// auto-detected from the existing checkout when unset, so a repo cloned on a
// non-default branch syncs to the right ref without config.
// Falls back to `knowledge`, the same default as pull-org-vault.sh and install.sh.
// We switch to it with
// `git switch` (not `git checkout`): `git checkout <name>` is ambiguous when
// `<name>` also matches a path at the repo root — here `org-vault/` is a subdir
// of the repo toplevel (ORG_VAULT_DIR), so `git checkout org-vault` is silently
// interpreted as a PATHSPEC checkout (restoring the dir to the index), NOT a
// branch switch. The working tree stays on the real branch and the later
// `git push origin <name>` then fails ("src refspec <name> does not match any")
// because <name> is not a branch — the sync silently no-ops. `git switch` is
// branch-only and rejects that ambiguity. detectOrgBranch() returns the CURRENT
// local branch (which always exists locally), so `git switch <detected>` is a
// no-op success in steady state.
function detectOrgBranch(dir = ORG_VAULT_DIR) {
  try {
    const r = spawnSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: 'pipe' });
    if (r.status === 0) {
      const b = (r.stdout ?? '').trim();
      if (b && b !== 'HEAD') return b; // 'HEAD' = detached; not a branch name
    }
    // Detached HEAD: pull-org-vault.sh clones with --branch, so origin/HEAD names the
    // branch pull keeps refreshing. Use it so sync and pull agree (BACKLOG: detached HEAD).
    const o = spawnSync('git', ['-C', dir, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { encoding: 'utf8', stdio: 'pipe' });
    if (o.status === 0) {
      const ob = (o.stdout ?? '').trim().replace(/^origin\//, '');
      if (ob) return ob;
    }
  } catch {}
  return '';
}
const BRANCH = config.orgBranch || detectOrgBranch() || 'knowledge';

const ORG_REPO = config.orgRepo;
// NOTE: the `!ORG_REPO` precondition is checked at the top of main(), NOT here.
// At module scope it fired on IMPORT, so `import { guardTreeWipe } from
// './sync-org-memory.mjs'` in a test called process.exit(1) on any machine
// without orgRepo configured — defeating the main-guard at the bottom of this
// file and making sync-org-wipe-guard.test.ts pass only on a developer box that
// happened to have an org vault set up. It went unnoticed because CI never ran
// the full unit suite until v1.1.21. Keep preconditions inside main().

// Inject gh token so git push/pull authenticate without prompting
try {
  const token = execSync('gh auth token', { encoding: 'utf8', stdio: 'pipe' }).trim();
  if (token) process.env.GITHUB_TOKEN = token;
} catch {}

// Run a git command safely — args passed as array to avoid shell injection
function git(cwd, args, opts = {}) {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: opts.quiet ? 'pipe' : 'inherit',
    // Defense-in-depth against a teammate-pushed .gitmodules with an ext:: submodule
    // URL (ext:: is literal command execution). orgRepo is the user's configured
    // https/git@ remote, so ext:: can't enter via the remote URL; this blocks it for
    // any submodule fetch. Applied via env so checkout/pull/add/commit/push all
    // inherit it uniformly. protocol.file is left at its default so local bare-remote
    // clones (incl. the e2e test) keep working — the file:// submodule vector is
    // closed by --no-recurse-submodules on the pull below, not by blocking file://.
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'protocol.ext.allow',
      GIT_CONFIG_VALUE_0: 'never',
    },
  });
  if (result.status !== 0 && !opts.allowFail) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr?.trim()}`);
  }
  return result.stdout ?? '';
}

// H2 tripwire against a working-tree wipe. Root cause (2026-07-31 incident): the
// org-vault working tree was emptied of all 66 tracked .md files while git HEAD
// still referenced them (they showed as `D` deleted-in-worktree) — the classic
// signature of a tree restored against a stale/empty index (a pathspec-`checkout`,
// an interrupted operation, or a `switch` when the local branch pointer was
// transiently bad). No single line in this script provably causes it, so rather
// than "fix" an unreproducible bug we make its EFFECT non-silent and recoverable:
// before any tree-mutating git op, snapshot how many .md files HEAD has and how
// many are on disk; after, if the disk went to zero while HEAD still has files,
// abort loudly and restore the tree from HEAD. `git restore` (or checkout-- as a
// fallback) is safe here precisely because HEAD is intact.
function countHeadMd(cwd) {
  const out = git(cwd, ['ls-tree', '-r', '--name-only', 'HEAD'], { quiet: true, allowFail: true });
  return out.split('\n').filter((l) => l.trim().endsWith('.md')).length;
}
function countDiskMd(dir) {
  if (!fs.existsSync(dir)) return 0;
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) n += countDiskMd(p);
    else if (e.isFile() && e.name.endsWith('.md')) n++;
  }
  return n;
}
// Runs `fn` (a tree-mutating git op). If it collapses a non-empty working tree to
// zero .md files while HEAD still has some, restore from HEAD and throw. Returns
// fn's result otherwise. No-op guard when the tree was already empty (cold clone).
function guardTreeWipe(cwd, label, fn) {
  const headMd = countHeadMd(cwd);
  const beforeDisk = countDiskMd(cwd);
  const result = fn();
  if (headMd > 0 && beforeDisk > 0) {
    const afterDisk = countDiskMd(cwd);
    if (afterDisk === 0) {
      console.error(
        `org-sync: ABORT — '${label}' emptied the org working tree ` +
          `(${beforeDisk} → 0 .md files) while HEAD still has ${headMd}. ` +
          `Restoring the tree from HEAD; not committing anything this run.`,
      );
      git(cwd, ['restore', '--source=HEAD', '--worktree', '--', '.'], { quiet: true, allowFail: true });
      // Fallback for older git without `restore`: force-materialize HEAD to the tree.
      if (countDiskMd(cwd) === 0) git(cwd, ['checkout', 'HEAD', '--', '.'], { quiet: true, allowFail: true });
      throw new Error(`org working-tree wipe detected on '${label}' and restored from HEAD`);
    }
  }
  return result;
}

// Atomic write for the org index.json is shared via scripts/atomic-write.mjs
// (write-`.tmp` + rename, with #28 throw/signal leak cleanup). See that module.
// A plain writeFileSync could leave a half-written index.json if the process is
// interrupted mid-write (the PostToolUse hook backgrounds this script, so a
// SIGTERM mid-write is a real risk); a corrupt index.json breaks the next
// SessionStart index injection.
//
// #28: if killed between writeFileSync and renameSync, unlink the in-flight
// .tmp before exiting so it can't leak (one `index.json.tmp.<hex>` per
// interrupted sync otherwise). Registered once at module load, before any
// atomicWrite call; cleanupInFlightTmp is a no-op when no write is in flight.
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => { cleanupInFlightTmp(); process.exit(1); });
}

// Allowed email domains — emails at these domains are treated as non-personal and may
// be pushed to the shared org vault. Configurable via `allowedEmailDomains` in
// ~/.aide-memoire-ai/config.json (e.g. ["yourcompany.com"]). Default: empty → fail-closed,
// every email is flagged and blocked from org sync. sanitizeAllowedDomains (imported
// from dist/privacy-filter.mjs above) drops non-strings, empties, and bare TLDs — a
// "com" entry would otherwise allowlist all of *.com. The filter itself (secret + email
// checks) lives in src/privacy-filter.ts, built to dist/privacy-filter.mjs; the unit
// tests import the SAME source, so the old KEEP-IN-SYNC replica is gone.
const ALLOWED_DOMAINS = sanitizeAllowedDomains(config.allowedEmailDomains);

// On-disk org index.json schema version. The file is wrapped as
// `{ v: ORG_INDEX_VERSION, entries: Record<key, entry> }`. This mirrors the primary
// index versioning (src/persistence.ts INDEX_VERSION, landed c649bb7) but extends it
// to the WRITE side the 2nd-step plan calls out: a teammate on a NEWER client writes
// `{v:2, entries}` to the shared org branch, an OLDER client pulls it, and — without
// a version guard — would treat the wrapper itself as the entry map, mutate it, and
// commit a downgraded/corrupted index back to the shared branch (silently rewriting
// every teammate's org index on their next pull). The guard REFUSES to write when the
// on-disk `v` is higher than this client knows, leaving the newer file untouched for
// manual recovery (same fail-closed discipline as the corrupt-parse path below).
// Legacy flat `Record<key, entry>` files (pre-this-change) carry no numeric `v` at
// top level and are read as-is, then re-wrapped on the next write (no migration step).
const ORG_INDEX_VERSION = 1;

// Unwrap a parsed org index into the flat entries map. Returns null for a
// forward-incompatible version (caller refuses to write) or a structurally
// invalid shape. Accepts both the wrapped shape and the legacy flat shape.
function unwrapOrgIndex(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (typeof parsed.v === 'number') {
    if (parsed.v > ORG_INDEX_VERSION) return null; // forward-incompatible → refuse
    const e = parsed.entries;
    if (e && typeof e === 'object' && !Array.isArray(e)) return e;
    return null;
  }
  // Legacy flat shape: no numeric `v` at top level (keys are slugs), so the
  // whole object is the entries map.
  return parsed;
}

function wrapOrgIndex(entries) {
  return { v: ORG_INDEX_VERSION, entries };
}

// Load the shared org index.json, bailing (throwing) when it EXISTS but is corrupt
// OR forward-incompatible (a newer teammate's version this client would silently
// downgrade), rather than catch-wiping it. A teammate's interrupted atomicWrite, a
// bad manual edit, or a git-merge conflict marker left in index.json would parse to
// undefined → the old bare `catch {}` set `index = {}` and the function then wrote a
// one-entry (store) or empty (delete) index and commitAndPush committed it to the
// shared org-vault branch — every teammate's next pull replaced their full org index
// with the single-entry/empty one. Unlike the personal-vault loadMemIndex
// (self-healing via reconcileIndex from .md files), the org index.json IS the source
// of truth that gets committed, so a silent wipe propagates. The throw propagates to
// main().catch (logs to ~/.aide-memoire-ai/org/.sync-errors.log, exit 0 — non-blocking
// for the hook); the file on disk is left untouched for manual recovery. Cold start
// (no index.json yet) returns {} — there is nothing to corrupt, and the first sync
// must be allowed to create it. Returns the flat entries map (callers mutate + re-wrap).
function loadOrgIndex(indexPath) {
  if (!fs.existsSync(indexPath)) return {};
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  } catch (e) {
    throw new Error(`refusing to rewrite org index (parse failed: ${e.message})`);
  }
  const entries = unwrapOrgIndex(parsed);
  if (entries === null) {
    throw new Error(
      `refusing to rewrite org index (forward-incompatible or invalid shape; local ORG_INDEX_VERSION=${ORG_INDEX_VERSION})`,
    );
  }
  return entries;
}

function normalizeTags(data) {
  if (Array.isArray(data.tags)) return data.tags;
  if (typeof data.tags === 'string' && data.tags.length > 0) return [data.tags];
  return [];
}

function updateOrgIndex(key, data, content) {
  const indexPath = path.join(ORG_VAULT, 'index.json');
  const index = loadOrgIndex(indexPath);
  const now = new Date().toISOString();
  index[key] = {
    key,
    title: data.title ?? key,
    tags: normalizeTags(data),
    author: data.author ?? '',
    updated: data.updated ?? now,
    created: data.created ?? now,
    importanceScore: data.importanceScore ?? 0.5,
    contentPreview: content.trim().slice(0, 500),
  };
  atomicWrite(indexPath, JSON.stringify(wrapOrgIndex(index), null, 2));
}

function removeFromOrgIndex(key) {
  const indexPath = path.join(ORG_VAULT, 'index.json');
  const index = loadOrgIndex(indexPath);
  delete index[key];
  atomicWrite(indexPath, JSON.stringify(wrapOrgIndex(index), null, 2));
}

// Prototype-pollution guard: keys like `__proto__`, `constructor`, or `prototype`
// (or any segment containing them) must never become property names on the org
// index.json object. Reject both at the entry point and inside the delete/store paths.
const RESERVED_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
// path.join/resolve behave oddly on embedded nulls, so such a key is rejected outright.
function hasNulByte(key) {
  return typeof key === 'string' && key.includes('\0');
}
function isReservedKey(key) {
  if (typeof key !== 'string' || !key) return true;
  return key.split('/').some((s) => RESERVED_SEGMENTS.has(s));
}

// Symlink + realpath containment for an org-vault file (mirrors src/vault-scan.ts
// indexFile + src/tools/store.ts). The lexical path.resolve check in main() does NOT
// detect symlinks, and the org vault is a SHARED git repo: a teammate with push
// access can plant a symlink named `<relKey>.md` → any victim-readable file
// (`~/.ssh/id_rsa`, `/etc/passwd`); `git pull` preserves symlinks. Without this guard,
// readFileSync(orgFile) in store mode follows the link and reads the target into
// `raw`; if the target's first 500 chars contain no secret/email (e.g. /etc/passwd),
// privacyCheck passes and updateOrgIndex commits that content as `contentPreview`
// into the shared org index.json → a 500-char arbitrary-file leak to every teammate.
// The PostToolUse sync fires on tool invocation including errors, so this is
// reachable even when the originating store_memory threw on store.ts's own lstat
// guard. lstatSync stats the entry itself (not the target) → a symlink is rejected
// regardless of what it points at; realpathSync resolves through any link in the path
// and we re-check containment against the realpath'd org vault root. ENOENT
// (missing file) returns true: delete mode no-ops, store mode is gated by existsSync.
function orgFileIsSafe(p) {
  try {
    if (fs.lstatSync(p).isSymbolicLink()) return false;
  } catch (e) {
    if (e && e.code === 'ENOENT') return true; // missing = no link to follow
    throw e;
  }
  const realBase = fs.realpathSync(ORG_VAULT);
  const realFile = fs.realpathSync(p);
  return realFile === realBase || realFile.startsWith(realBase + path.sep);
}

// Stage, commit, and push the org-vault file + index. Returns true if a commit was
// made and pushed, false if nothing was staged (idempotent: a repeat on an unchanged
// or already-removed key is a no-op). On push failure the just-made commit is undone
// with `reset --soft HEAD~1` (keeps the change staged for a retry) so the branch stays
// clean for the next attempt; the error propagates to main()'s catch (logged to
// .sync-errors.log, exit 0 — non-blocking for the hook). Dedup of the store/delete
// commit-and-push dance.
function commitAndPush(relFile, relIndex, message) {
  // `allowFail`: a redundant re-sync of an already-removed key (delete mode, file already
  // gone from both working tree and index) makes `git add -- <gone-path>` exit 128 with
  // "fatal: pathspec did not match any files". That is not an error — nothing needs
  // staging — so swallow it and let the `git diff --cached` check below be the source of
  // truth for whether to commit. Without allowFail this redundant case threw a noisy fatal
  // (caught by main(), logged to .sync-errors.log) instead of being a graceful no-op.
  git(ORG_VAULT_DIR, ['add', '--', relFile, relIndex], { quiet: true, allowFail: true });
  // Only commit if something actually staged (the file change and/or the index change).
  // Idempotent: a repeat on an unchanged key (or an already-removed key in delete mode)
  // is a no-op.
  const staged = git(ORG_VAULT_DIR, ['diff', '--cached', '--name-only'], { quiet: true, allowFail: true }).trim();
  if (!staged) return false;
  git(ORG_VAULT_DIR, ['commit', '-m', message], { quiet: true });
  try {
    git(ORG_VAULT_DIR, ['push', 'origin', BRANCH], { quiet: true });
    return true;
  } catch (pushErr) {
    // Undo exactly our commit (soft keeps the change staged for a retry). Only safe
    // because we know HEAD advanced by one on the commit above; we never reach here if
    // commit itself failed (it would have thrown before push).
    git(ORG_VAULT_DIR, ['reset', '--soft', 'HEAD~1'], { quiet: true, allowFail: true });
    throw pushErr;
  }
}

async function main() {
  const cliArgs = process.argv.slice(2);
  // `--drain` (TR-W9): retry pending org sync work without a new org write —
  // commit and push whatever earlier failed syncs left staged. Their privacy/tag
  // checks already passed when they were staged (commitAndPush resets --soft
  // after a failed push, keeping the changes staged for exactly this retry).
  const drainMode = cliArgs[0] === '--drain';
  const key = drainMode ? undefined : cliArgs[0];
  const flags = cliArgs.slice(1);
  const deleteMode = flags.includes('--delete');
  const force = flags.includes('--force');

  if (!key && !drainMode) {
    console.error('Usage: sync-org-memory.mjs <key> [--delete] | sync-org-memory.mjs --drain');
    process.exit(1);
  }

  if (!ORG_REPO) {
    console.error('Error: orgRepo is not set. Add {"orgRepo": "https://github.com/you/your-vault.git"} to ~/.aide-memoire-ai/config.json');
    process.exit(1);
  }

  // Git pathspecs always use `/`; on Windows path.relative yields `\`-separated
  // paths that `git add --` treats as literal names (no match → sync no-op).
  const toGitPath = (p) => p.split(path.sep).join('/');
  const relIndex = toGitPath(path.relative(ORG_VAULT_DIR, path.join(ORG_VAULT, 'index.json')));

  // Key-dependent paths and guards: skipped entirely in drain mode, which never
  // stages a new file — it only commits what earlier failed syncs left staged.
  let relFile = relIndex;
  // Function-scoped on purpose, not block-scoped: the delete and store paths
  // below also read orgFile/relKey. This is plain .mjs — tsc never checks it,
  // so a block-scoping slip here only surfaces as a runtime ReferenceError.
  let relKey = '';
  let orgFile = '';
  if (!drainMode) {
    relKey = key.replace(/^org\//, '');
    orgFile = path.join(ORG_VAULT, relKey + '.md');
    // Path-traversal guard: `key` arrives from the hook (caller-supplied). A key like
    // `org/../../etc/passwd` or an absolute path would resolve `orgFile` outside the org
    // vault and let the script stage/commit/delete an arbitrary file. The realpath
    // containment check below subsumes the lexical `..` / isAbsolute arms (a `..` that
    // escapes, or an absolute path that path.join turns into a subpath, both fail the
    // startsWith containment), so they were redundant — kept only the explicit `\0`
    // rejection (path.join/resolve behave oddly on embedded nulls) plus the containment
    // check.
    if (hasNulByte(relKey)) {
      console.error(`Rejecting suspicious org key: ${key}`);
      process.exit(0);
    }
    if (isReservedKey(relKey)) {
      console.error(`Rejecting reserved org key: ${key}`);
      process.exit(0);
    }
    const resolvedOrgFile = path.resolve(orgFile);
    if (!resolvedOrgFile.startsWith(path.resolve(ORG_VAULT) + path.sep)) {
      console.error(`Org key escapes vault: ${key}`);
      process.exit(0);
    }
    relFile = toGitPath(path.relative(ORG_VAULT_DIR, orgFile));     // e.g. org-vault/architecture/foo.md

    // store_memory writes org memories DIRECTLY into the org-vault working tree (which
    // lives on the `org-vault` branch after pull-org-vault.sh runs at session start). The
    // old code read from PERSONAL_VAULT here — where org files never live — so
    // existsSync was always false and every org sync silently exited 0 (a no-op). Sync
    // now commits the file that is already on disk, not a copy from personal.
    if (!deleteMode) {
      if (!fs.existsSync(orgFile)) {
        console.error(`Org file not found: ${orgFile}`);
        process.exit(0);
      }
      if (!orgFileIsSafe(orgFile)) {
        console.error(`Rejecting org key ${key}: file is a symlink or resolves outside the org vault (possible planted link in the shared repo).`);
        process.exit(0);
      }
    }
  }

  // Keep the org vault on BRANCH (its steady state). We deliberately do NOT stash
  // or restore the original branch: store_memory writes into this working tree, so
  // staying on BRANCH means the next store lands in the right place and the next
  // sync commits it directly. Stashing would remove the very file we commit.
  // `git switch` (not `git checkout`): see the BRANCH comment above — `git checkout
  // <name>` is pathspec-ambiguous when <name> matches a root path (org-vault/ is a
  // subdir of the repo toplevel), silently staying on the wrong branch.
  try {
    // H2: wrap the only tree-mutating op in the wipe tripwire. A `switch` that
    // restores the tree against a stale/empty index would empty it; the guard
    // restores from HEAD and throws rather than proceeding to commit an empty tree.
    guardTreeWipe(ORG_VAULT_DIR, `switch ${BRANCH}`, () =>
      git(ORG_VAULT_DIR, ['switch', BRANCH], { quiet: true }),
    );
  } catch (e) {
    // switch can refuse if an untracked org file clashes with a tracked one on
    // BRANCH (rare, only if the working tree drifted off it), or if BRANCH doesn't
    // exist locally. Skip rather than risk pushing from the wrong branch.
    console.error(`Cannot switch org vault to '${BRANCH}': ${e.message}`);
    return;
  }
  // Best-effort fast-forward. If it fails (e.g. an untracked-file clash with an
  // incoming path, or the remote advanced non-ff) we still try to commit locally; the
  // push will fail loudly if the remote has advanced, and we reset the local commit on
  // failure so the branch stays clean for the next attempt.
  git(ORG_VAULT_DIR, ['pull', '--ff-only', '--no-recurse-submodules', 'origin', BRANCH], { quiet: true, allowFail: true });

  // TR-W9: the drain. Only what is already staged is committed — changes whose
  // privacy/tag checks ran when an earlier sync staged them, before its push
  // failed. A clean staging area means nothing is pending; exit 0 either way
  // (the hook contract keeps this script non-blocking).
  if (drainMode) {
    const pushed = commitAndPush(relFile, relIndex, 'chore(aide-memoire-ai): drain pending org sync');
    if (!pushed) {
      console.log('Nothing pending: the org sync staging area is clean.');
      return;
    }
    console.log('Drained the pending org sync (staged changes pushed).');
    return;
  }

  if (deleteMode) {
    if (fs.existsSync(orgFile)) {
      if (!orgFileIsSafe(orgFile)) {
        console.error(`Refusing to delete org key ${key}: file is a symlink or resolves outside the org vault.`);
        process.exit(0);
      }
      // Org-author guard (mirrors mutate.ts deleteMemory): only the original
      // author may delete an org memory. force=true overrides the no-prune guard
      // below, but it does NOT override authorship — a deliberate teardown must be
      // performed by the original author (or after correcting the author field).
      // The PostToolUse sync fires on tool invocation INCLUDING errors, so this
      // also runs when the originating delete_memory threw on the TS-side guard.
      try {
        const { data } = parseFrontmatter(fs.readFileSync(orgFile, 'utf8'));
        const fileAuthor = data.author ?? '';
        if (fileAuthor !== os.userInfo().username) {
          console.error(`Refusing to delete org key ${key}: authored by ${fileAuthor || '(unknown)'}.`);
          process.exit(0);
        }
        // Immortal-memory guard (mirrors mutate.ts deleteMemory + store.ts store
        // force-guard). An explicit --force overrides, so a deliberate teardown
        // still syncs. The force=true path usually arrives with the file already
        // unlinked by the TS side, so existsSync is false and this check is skipped
        // naturally — the guard only ever fires for the refused (force=false) case.
        if (!force) {
          const tags = normalizeTags(data);
          if (tags.includes('no-prune')) {
            console.error(`Refusing to delete org key ${key}: tagged 'no-prune' (immortal). Pass force=true to override.`);
            process.exit(0);
          }
        }
      } catch {
        // Unreadable/unparseable frontmatter: we can't confirm the memory isn't
        // immortal or who authored it. Fail safe by skipping the delete — the TS
        // side guards the canonical path; this is defense-in-depth for the shared-vault push.
        console.error(`Refusing to delete org key ${key}: frontmatter unreadable (cannot verify author/no-prune status).`);
        process.exit(0);
      }
      try { fs.unlinkSync(orgFile); } catch {}
    }
    removeFromOrgIndex(relKey);
    const pushed = commitAndPush(relFile, relIndex, `chore(aide-memoire-ai): remove ${key}`);
    if (!pushed) { console.log(`Nothing to delete for ${key}.`); return; }
    console.log(`Removed ${key} from org vault.`);
    return;
  }

  // Store mode: privacy + tag checks BEFORE staging anything (never stage a file that
  // fails — staging it would risk a later blind `git add -A` sweeping it up).
  const raw = fs.readFileSync(orgFile, 'utf8');
  const { data, content } = parseFrontmatter(raw);
  const tags = normalizeTags(data);

  if (!tags.includes('org')) {
    console.log(`Skipping ${key} — not tagged org`);
    return;
  }
  if (tags.includes('personal')) {
    console.error(`Rejecting ${key} — tagged both org and personal`);
    return;
  }

  const privacyIssue = privacyCheck(data, content, ALLOWED_DOMAINS);
  if (privacyIssue) {
    console.error(`Privacy filter blocked ${key}: ${privacyIssue}`);
    return;
  }

  updateOrgIndex(relKey, data, content);
  const pushed = commitAndPush(relFile, relIndex, `chore(aide-memoire-ai): sync ${key}`);
  if (!pushed) { console.log(`Nothing to sync for ${key} (already up to date).`); return; }
  console.log(`Synced ${key} to org vault.`);
}

// Export the H2 wipe-tripwire helpers for unit testing. Guard the top-level
// main() run behind an "invoked as a script" check so importing this module in a
// test does NOT kick off a real org sync (which would need HOME/config/git set up).
export { countHeadMd, countDiskMd, guardTreeWipe, detectOrgBranch, hasNulByte, unwrapOrgIndex };

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (!invokedDirectly) {
  // imported (e.g. by a test) — do not auto-run main()
} else main().then(() => {
  // 4.4 (REVIEW 1.6): stamp a success marker on any non-throwing main() resolution
  // (a clean sync, "nothing to sync", or a privacy-blocked early return — none of
  // those is a push failure). The SessionStart check-sync-errors.sh hook compares
  // this marker's mtime to .sync-errors.log's mtime: errors logged AFTER the last
  // success mean a push failed since the vault was last healthy → surface a
  // one-line warning on next session start. Without this stamp the check could
  // only see "errors exist" (which includes stale, already-recovered failures),
  // not "errors arrived since the last good sync". Best-effort: a stamp failure
  // must not turn a successful sync into a reported failure.
  try {
    const okPath = path.join(AIDE_MEMOIRE_AI_DIR, 'org', '.sync-ok');
    fs.mkdirSync(path.dirname(okPath), { recursive: true });
    fs.writeFileSync(okPath, new Date().toISOString());
  } catch {}
}).catch(e => {
  // Log to a persistent file so sync failures are discoverable — the PostToolUse hook
  // backgrounds this process, so stderr is otherwise lost. Exit 0 keeps the hook
  // non-blocking (see setup/SKILL.md "Hook output format" gotcha).
  const logPath = path.join(AIDE_MEMOIRE_AI_DIR, 'org', '.sync-errors.log');
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${e.message}\n`);
  } catch {}
  console.error(e.message);
  process.exit(0);
});