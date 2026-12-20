// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import * as fs from 'fs';
import * as path from 'path';
import { parseFrontmatter } from './frontmatter.js';
import { applySpecFields } from './spec/fields.js';
import { clampImportanceScore } from './ebbinghaus.js';
import {
  PERSONAL_VAULT,
  ORG_VAULT,
  VECTORS_DB,
  ensureDir,
  embeddingModel,
  largeMemoryTokens,
} from './paths.js';
import { memIndex, recordError } from './state.js';
import { keyFromPath, deriveCategory, isReservedKey, RESERVED_KEY_SEGMENTS, listVaultFiles } from './vault-walk.js';
import { contentCache } from './lru-cache.js';
import { deleteVector, listVectorKeys, getVecMeta, dropVectorTable } from './vectorStore.js';
import { embedAndUpsert } from './embeddings.js';
import type { MemoryFrontmatter, MemoryMetadata } from './types.js';

// Re-exported so existing importers keep working; the definitions live in the vault-walk leaf.
export { keyFromPath, deriveCategory, isReservedKey, RESERVED_KEY_SEGMENTS };

// ─── Helpers ─────────────────────────────────────────────────────────────────

// #17: Memoized realpath of each vault root. indexFile is called once per .md
// in the walk, and `base` is one of two constants (PERSONAL_VAULT/ORG_VAULT), so
// realpathSync(base) resolved the identical string N times — N redundant
// lstat+readlink syscalls per scan. Resolve once per root and cache. A null
// entry means "realpath threw" (the vault root vanished mid-scan, or is on a
// FS that can't resolve it); indexFile treats null as "bail". The cache lives
// for the process — vault roots don't move — but is rebuilt if a root is seen
// null then later exists (e.g. ensureDir created it between scans).
const realBaseCache = new Map<string, string>();
function realBaseFor(base: string): string | null {
  // Cache ONLY a successful resolution. The prior form cached null permanently
  // (realBaseCache.set(base, null) on a realpath throw), so a vault root whose
  // FIRST realpathSync threw — a transient EACCES on a parent dir, the root
  // vanishing mid-scan, or an FS that can't resolve it — was cached null for
  // the entire process lifetime, and indexFile's `if (realBase === null) return`
  // bailed on EVERY file in that vault forever. The header comment already
  // promised "rebuilt if a root is seen null then later exists (e.g. ensureDir
  // created it between scans)" — but the old code never rebuilt it (the `has`
  // check returned the cached null without re-resolving). Re-resolve on every
  // call while the value is null so a transient failure self-heals on the next
  // scan; the common non-null success case still hits the cache (one realpath
  // per root per process — `base` is one of two constants).
  const cached = realBaseCache.get(base);
  if (cached !== undefined) return cached;
  let resolved: string | null;
  try {
    resolved = fs.realpathSync(base);
  } catch {
    resolved = null;
  }
  if (resolved !== null) realBaseCache.set(base, resolved);
  return resolved;
}

// Test seam: the realpath cache is module-level and persists across tests in a
// file, so a test that needs to observe the FIRST resolution of a root (e.g.
// the null-caching self-heal test, which spies on fs.realpathSync to throw on
// the first base call) would otherwise see a cache hit from an earlier test's
// resolve and never trigger the spy. Reset the cache between tests; production
// never calls this. Mirrors the __testSetEmbedder / __testsResetShutdownLatch
// seam pattern in embeddings.ts / index.ts.
export function __testClearRealBaseCache() {
  realBaseCache.clear();
}

export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  // An empty/whitespace title would otherwise produce a `.md` filename and a
  // key like `knowledge/.md`; fall back to a stable slug instead.
  return slug || 'untitled';
}

export function tokenEstimate(text: string): number {
  return Math.ceil(text.length / 4);
}

// A store/update result field: set only when the memory is larger than `largeMemoryTokens`.
export function sizeWarning(tokens: number): { warning?: string } {
  if (tokens <= largeMemoryTokens()) return {};
  return { warning: `This memory is ~${tokens} tokens; fetching it in full costs that much every time. Consider: split it or keep an executive summary at the top.` };
}

// Assert the on-disk entry at `filePath` is a regular file, not a symlink or
// directory. Used at read sites (recall.ts, query.ts) to close the post-index-swap
// read leak that indexFile's scan-time lstat guard (Pass 1) does NOT cover. The MCP
// server is long-lived and reconcileIndex runs only at boot, so a SessionStart
// `git pull` on the shared org vault can swap an already-indexed regular file for a
// symlink (`org/existing.md` -> `~/.ssh/id_rsa` or any victim-readable file) WITHOUT
// re-scanning memIndex — the walk's e.isSymbolicLink() skip (above) never re-runs.
// A subsequent readFileSync(meta.filePath) would follow the link and dump the
// target into the MCP response (-> LLM context): the same Confidentiality class as
// SEC-001 (closed at scan time) but via the post-swap window. lstatSync stats the
// entry itself (not the target), so a symlink reports isFile()=false and is
// rejected regardless of what it points at — the caller's existing catch returns
// an error/empty fail-closed instead of following the link. ENOENT (the file was
// removed since the index loaded) is allowed to fall through to readFileSync,
// which throws a clear error the caller already handles. Mirrors the inline guards
// in store.ts:122-136 and mutate.ts:32-38 (the write path Pass 1 / Pass 5 closed);
// factored out so the read paths share one implementation.
export function assertRegularFile(filePath: string, key: string): void {
  try {
    if (!fs.lstatSync(filePath).isFile()) {
      throw new Error(`Memory "${key}" is not a regular file (symlink or directory) — refusing to follow a possible planted link in the shared org vault.`);
    }
  } catch (e: any) {
    if (!e || e.code !== 'ENOENT') throw e; // ENOENT = file removed since load, fine
  }
}

// Generalised form of assertRegularFile: stat the entry itself (lstat, not stat,
// so a symlink is judged on its identity as a link, not on the target's type)
// and apply a caller-supplied predicate. ENOENT is allowed through — the caller
// is expected to handle "this entry doesn't exist yet" (a new category dir, a
// fresh memory file) as the normal case. Used by the write path in store.ts,
// where the two arms (category dir must be a directory, existing target must
// be a regular file) share the same try/catch + rethrow-non-ENOENT shape.
export function assertLstat(
  filePath: string,
  predicate: (stats: fs.Stats) => boolean,
  errorIfFail: string
): void {
  try {
    if (!predicate(fs.lstatSync(filePath))) throw new Error(errorIfFail);
  } catch (e: any) {
    if (!e || e.code !== 'ENOENT') throw e; // ENOENT = entry doesn't exist yet, fine
  }
}

// Read a memory file's body (frontmatter stripped) with the symlink guard.
// Consolidates the assertRegularFile + readFileSync + parseFrontmatter + try/catch
// core that was inlined across recall_memory(full), get_memories_by_keys (summary
// AND full), and get_related_memories(includeContent) — four copies of the same
// symlink-guarded read. Returns the body string on success, which may be '' for an
// empty-bodied memory (a VALID result, NOT a failure), or null on any failure
// (assertRegularFile rejected a swapped symlink/dir, readFileSync threw, or
// parseFrontmatter threw). The null/'' split is the point: callers must NOT
// conflate an empty body with a failed read when deciding whether to cache the
// result or bump access — null means "don't cache, signal failure", '' means
// "cache it, it's a real empty body". The cache-check policy (truthy `!content`
// vs strict `=== undefined`) and the access-bump policy (unconditional / iff-readOk
// / none) differ per call site and are intentionally NOT unified here — callers
// keep their own; this helper owns only the safe read.
export function readMemoryContent(filePath: string, key: string): string | null {
  try {
    assertRegularFile(filePath, key);
    const raw = fs.readFileSync(filePath, 'utf8');
    return parseFrontmatter(raw).content;
  } catch {
    return null;
  }
}

// LRU-or-read: try the shared contentCache first, fall back to readMemoryContent
// on a miss, and cache successful reads (but NOT failed reads — a transient fs
// failure must not poison the LRU with '' for 30 min). Returns a tri-state
// result so callers can branch on access-bump policy without conflating a real
// empty body with a failed read:
//   - { status: 'hit',     content } — LRU had the body (may be '' for an
//     empty-bodied memory). The two sites with this contract differ only on
//     whether a cached '' re-reads: recall_memory / get_memories_by_keys want
//     truthy `!content` → reread; get_related_memories wants strict
//     `=== undefined` → hit. Pass `onEmpty: 'reread'` to choose the truthy
//     policy; default is `hit`. Either way, on a hit we return 'hit' — the
//     policy decides whether we GET HERE.
//   - { status: 'fresh',   content } — LRU miss and readMemoryContent returned
//     a real body (may be '' for an empty file). Cache populated; caller may
//     want to bump access on this fresh read.
//   - { status: 'failed',  content: '' } — LRU miss and readMemoryContent
//     returned null (assertRegularFile rejected a swapped symlink/dir,
//     readFileSync threw ENOENT/EACCES, or parseFrontmatter threw). NOT
//     cached. Caller may want to skip the access bump (the original
//     get_memories_by_keys deferred its bump until after a successful read).
// Empty-bodied memories are vanishingly rare (every store_memory writes a body),
// so the wasted fs call on cached '' for the truthy-policy sites is a non-issue.
export function readCachedOrFresh(
  key: string,
  filePath: string,
  onEmpty: 'hit' | 'reread' = 'hit'
): { status: 'hit' | 'fresh' | 'failed'; content: string } {
  const hit = contentCache.get(key);
  if (hit !== undefined && !(onEmpty === 'reread' && hit === '')) {
    return { status: 'hit', content: hit };
  }
  const body = readMemoryContent(filePath, key);
  if (body !== null) {
    contentCache.set(key, body);
    return { status: 'fresh', content: body };
  }
  return { status: 'failed', content: '' };
}

// ─── Full vault scan ─────────────────────────────────────────────────────────

// Reconcile the in-memory index against disk: add new/updated files, drop keys
// whose file no longer exists, and preserve runtime access stats for survivors.
// Used both at boot (so orphaned files from a missed flush and newly pulled org
// memories surface) and by rebuild_index (so it no longer wipes accessCount).
export function reconcileIndex() {
  const before = new Set(Object.keys(memIndex));
  const seen = new Set<string>();
  const scan = (base: string, isOrg: boolean) => {
    for (const fp of listVaultFiles(base, isOrg, recordError)) {
      indexFile(fp, isOrg);
      seen.add(keyFromPath(fp, isOrg));
    }
  };
  ensureDir(PERSONAL_VAULT);
  ensureDir(ORG_VAULT);
  scan(PERSONAL_VAULT, false);
  scan(ORG_VAULT, true);
  // Drop index entries whose file vanished since the last scan, AND purge their
  // cached content + vector embedding so a deleted/orphaned memory can't resurface
  // through the vector search path (searchVector reads vec_memories directly and
  // does not consult memIndex). Fire-and-forget: deleteVector no-ops when the
  // optional sqlite-vec deps are absent.
  for (const key of before) {
    if (!seen.has(key)) {
      delete memIndex[key];
      contentCache.delete(key);
      deleteVector(VECTORS_DB, key).catch(() => {});
    }
  }
  // Close pre-existing vector-index holes before any hybrid search can miss them,
  // and sweep stale rows the exit path may have left behind. Fire-and-forget: the
  // re-embeddings are tracked + drained by flushEmbeddings() on the next exit
  // (index.ts), so a SIGTERM racing this loop only re-opens the hole (re-closed on
  // the boot after that).
  reconcileVectors().catch(() => {});
}

// Boot reconciliation for the vector index — two directions, one listVectorKeys
// call. No-op when the optional sqlite-vec deps are absent (listVectorKeys returns
// null): no vector search runs in that case, so neither holes nor stale rows
// matter.
//
// #3 (backfill): flushEmbeddings (index.ts) closes holes created by an exit
// mid-write going forward, but pre-existing holes — left by a prior SIGTERM that
// killed a fire-and-forget embedAndUpsert before it landed, or by a transient
// model-load failure cached as null with no retry — were never closed: the loop
// above only DELETES vectors for vanished .md files, never backfilling keys
// present in memIndex but missing from vec_memories. Re-embed those keys (tracked
// + drained by flushEmbeddings on the next exit). Embeds the contentPreview (first
// ~500 chars) — MiniLM-L6 truncates to 256 tokens, so the preview and the full
// body produce an equivalent vector (no need to re-read the whole file). 3.3:
// embedAndUpsert now internally builds the canonical `embedTextFor(title, body)`
// text (title looked up from memIndex), so the backfill vector matches what
// store/update would have written — the (key, contentPreview) call site is
// unchanged because the title prefix is folded in internally.
//
// #16 (stale sweep): delete_memory calls deleteVector fire-and-forget, then
// `delete memIndex[key]` + scheduleSave. If the process exits before deleteVector
// resolves, the row persists in vec_memories. On the next boot the loop above
// iterates `before` (memIndex keys) — the deleted key is no longer there, so its
// stale vector is never reached by the vanished-file branch. A store/update at the
// same key self-heals (INSERT OR REPLACE), but a deleted key is never rewritten,
// so the row bloats vec_memories forever and wastes search work. Sweep keys that
// exist in vec_memories but not in memIndex and delete them.
//
// [TR-R6] Model switch: vectors from two models live in different spaces, and both
// the old default (all-MiniLM-L6-v2) and the new one are 384-dim, so the dim guard
// in vectorStore.ts never fires and a query from the new model would be ranked
// against the old model's vectors — silently wrong results. When the vec_meta
// fingerprint names a different model than the one configured now, drop the table
// so the loop below re-embeds every memory with the live model. A missing
// fingerprint (pre-3.7 DB, or deps absent) is left alone: nothing to compare.
async function dropVectorsFromOtherModel(): Promise<void> {
  const stored = await getVecMeta(VECTORS_DB);
  const live = embeddingModel();
  if (!stored?.model || stored.model === live) return;
  await dropVectorTable(VECTORS_DB);
  recordError(
    `vector index rebuilt: stored vectors came from ${stored.model}, the configured model is ${live} — ` +
    're-embedding every memory in the background',
  );
}

async function reconcileVectors(): Promise<void> {
  await dropVectorsFromOtherModel();
  const existing = await listVectorKeys(VECTORS_DB);
  if (existing === null) return;
  const have = new Set(existing);
  const want = new Set(Object.keys(memIndex));
  for (const key of existing) {
    if (!want.has(key)) deleteVector(VECTORS_DB, key).catch(() => {});
  }
  for (const key of want) {
    if (have.has(key)) continue;
    const meta = memIndex[key];
    if (meta?.contentPreview) embedAndUpsert(key, meta.contentPreview);
  }
}

export function indexFile(filePath: string, isOrg: boolean) {
  try {
    // Defense-in-depth against symlink traversal. The reconcileIndex walk skips
    // symlinks (e.isSymbolicLink() above), but indexFile is exported and could
    // be called with a caller-supplied path, so guard here too. lstatSync stats
    // the path itself (not the target): a symlink — dangling or pointing at
    // `~/.ssh/id_rsa` or any victim-readable file — returns isSymbolicLink()=true
    // and is rejected, so readFileSync below can't follow a link out of the vault
    // and leak the target into contentPreview. realpathSync then resolves through
    // any link in the path and we re-check containment against the realpath'd
    // vault root — closing the lexical-only gap of path.resolve for the read
    // path. (A teammate can plant a symlink via the org vault's `git pull`, which
    // preserves symlinks; the privacy filter never runs on pulled content.)
    const base = isOrg ? ORG_VAULT : PERSONAL_VAULT;
    // #19: capture the lstat once and reuse it for both the symlink guard and
    // the mtimeMs/size identity check below (one syscall per file instead of
    // two). lstatSync stats the path itself, not the target — a symlink
    // returns isSymbolicLink()=true and is rejected, so readFileSync can't
    // follow a link out of the vault and leak the target into contentPreview.
    let st: fs.Stats;
    try {
      st = fs.lstatSync(filePath);
    } catch { return; }
    if (st.isSymbolicLink()) return;

    const key = keyFromPath(filePath, isOrg);
    // Prototype-pollution guard: a teammate-pushed file named `__proto__.md` or
    // under a `constructor/` directory would index to a reserved object-key name
    // and pollute every object's prototype. Skip silently — the file stays on
    // disk but never enters memIndex or the serialized index.json.
    if (isReservedKey(key)) {
      recordError(`indexFile: reserved key skipped: ${key}`);
      return;
    }
    // Re-index from disk but preserve runtime stats (accessCount, lastAccessed)
    // accumulated since the last scan. Applies to personal AND org memories — org
    // entries are now refreshed too (previously skipped via the !memIndex[key] guard,
    // which left org contentPreview/tags stale after a git pull).
    const existing = memIndex[key];
    // #19 + 9.2: skip the readFileSync + parseFrontmatter when
    // the file is unchanged since the last scan, AND skip the per-file realpathSync
    // too. mtimeMs+size identify the file body cheaply from the lstat above; an
    // unchanged file has the same contentPreview/tokenEstimate/tags/title/updated
    // as the cached entry, so re-reading + re-parsing is pure boot cost (the
    // dominant cost at personal scale — linear in file count × size). The
    // per-file realpathSync was the OTHER per-file syscall on this hot path: it
    // ran BEFORE the mtime/size skip, so even unchanged files paid a readlink
    // resolution just to immediately short-circuit. Move the fast-path ABOVE
    // realpathSync (guarded by the existing lstat, which already rejected
    // symlinks at line 340): the cached entry was containment-checked via
    // realpathSync when it was FIRST indexed, and a same-mtime/same-size regular
    // file (lstat already confirmed it's not a symlink) can't have become an
    // escape since, so refreshing filePath and keeping the cached body is safe
    // without re-resolving. The slow path (changed/new file) keeps the full
    // realpath containment check below. Caveat: mtime is filesystem-local, so
    // the skip only helps same-machine session-to-session boots — a git pull
    // changes mtime and forces a re-read (correct: pulled content must be
    // re-indexed). Pre-#19 index.json entries have mtimeMs=0/size=0
    // (coerceMemEntry default), so the first reconcile after upgrade re-reads
    // once and backfills real values; subsequent boots skip. The 0 sentinel never
    // matches a real file, so corrupt/missing stats always force a full read —
    // the skip never fires on stale data.
    if (existing && existing.mtimeMs === st.mtimeMs && existing.size === st.size) {
      memIndex[key] = { ...existing, filePath };
      return;
    }

    // Slow path: changed or new file. NOW resolve the vault root once (memoized
    // per root — `base` is one of two constants, so realBase is identical for
    // every file in the walk) and realpath the file for the defense-in-depth
    // symlink-traversal containment check. realpathSync throws ENOENT/TMPRESOLVED
    // if the vault root or file vanished mid-scan; treat that as "nothing to
    // index here" and bail, matching the lstat guard's swallow. This per-file
    // syscall now runs ONLY for files that actually changed — the unchanged-file
    // majority never reaches here.
    const realBase = realBaseFor(base);
    if (realBase === null) return;
    const realFile = fs.realpathSync(filePath);
    if (realFile !== realBase && !realFile.startsWith(realBase + path.sep)) return;

    const raw = fs.readFileSync(filePath, 'utf8');
    const { data, content } = parseFrontmatter(raw);
    const fm = data as Partial<MemoryFrontmatter>;
    // Single scan-time "now" per file. Without this, `created`, `updated`, and
    // `lastAccessed` each call `new Date()` independently — across an N-file
    // reconcileIndex sweep, two fallbacks in the same file can land on either
    // side of a millisecond boundary, producing a `created` later than
    // `updated` (impossible ordering) and a `lastAccessed` distinct from both.
    // Capture once; reuse for the three fallback fields.
    const now = new Date().toISOString();
    // Build the metadata object, then conditionally attach optional fields. Under
    // exactOptionalPropertyTypes, `author: undefined` is NOT assignable to
    // `author?: string` (a present-but-undefined key differs from an absent key);
    // omitting the key when the frontmatter lacks it is the type-correct path.
    const meta: MemoryMetadata = {
      key,
      filePath,
      // Coerce title to a string: a hand-edited (or teammate-pushed, via the shared
      // org vault) frontmatter with an UNQUOTED numeric title (`title: 2026`) is
      // parsed by coerceScalar into a Number. That would later crash tfidfSearch's
      // `meta.title.toLowerCase()` and buildIndexCache's `m.title.slice()` (the
      // latter in a debounced timer → uncaught throw → process crash). The writer
      // always quotes numeric-looking titles, so this only affects externally
      // authored files — but the threat model is the same as the frontmatter-key
      // ReDoS hardening (teammate-pushed malformed frontmatter).
      title: String(fm.title ?? path.basename(filePath, '.md')),
      // Coerce arrays defensively: a teammate-pushed (or hand-edited) frontmatter
      // with a scalar `tags: foo` or `sessions: bar` would otherwise crash
      // tfidfSearch (meta.tags.some/join) and getRelatedMemories (Set(m.tags)) —
      // the same externally-authored threat model as the numeric-title coercion.
      tags: Array.isArray(fm.tags) ? fm.tags : [],
      sessions: Array.isArray(fm.sessions) ? fm.sessions : [],
      created: String(fm.created ?? existing?.created ?? now),
      updated: String(fm.updated ?? existing?.updated ?? now),
      // Coerce + clamp importanceScore to a finite [0, 1] number — see
      // clampImportanceScore in ebbinghaus.ts.
      importanceScore: clampImportanceScore(fm.importanceScore),
      category: deriveCategory(filePath, isOrg),
      contentPreview: content.trim().slice(0, 500),
      accessCount: existing?.accessCount ?? 0,
      lastAccessed: existing?.lastAccessed ?? now,
      tokenEstimate: tokenEstimate(raw),
      isOrg,
      mtimeMs: st.mtimeMs,
      size: st.size,
    };
    if (fm.author !== undefined) meta.author = String(fm.author);
    if (fm.confirmations !== undefined && Number.isFinite(fm.confirmations) && fm.confirmations > 0) {
      meta.confirmations = Math.max(0, fm.confirmations);
    }
    if (fm.flags !== undefined && Number.isFinite(fm.flags) && fm.flags > 0) {
      meta.flags = Math.max(0, fm.flags);
    }
    // Graphiti supersede provenance (Tech Radar vol.34 #45): carry the
    // supersededAt chain into the in-memory meta so it survives a reconcile /
    // rebuild_index and is visible via get_memories_by_keys. The chain is only
    // ever read back on the next store_memory(force=true) overwrite (store.ts
    // reads it from disk, not from meta), but keeping it in meta makes the
    // provenance inspectable without a re-parse. Coerce to a string array: a
    // hand-edited/teammate-pushed frontmatter with a scalar or non-string value
    // would otherwise corrupt the chain.
    if (Array.isArray(fm.supersededAt)) {
      meta.supersededAt = fm.supersededAt.filter((t): t is string => typeof t === 'string');
    }
    // Spec-driven links: sanitised copy of whatever the file carries.
    applySpecFields(meta, data);
    memIndex[key] = meta;
    // Invalidate any cached content for this key: indexFile re-reads from disk
    // (boot, reconcile, rebuild_index), so the cached body may now be stale (e.g.
    // an org git pull updated the file, or an external edit changed it).
    // recall_memory(full=true) and get_memories_by_keys read through contentCache —
    // drop the entry so they re-read fresh content instead of serving the old body
    // for up to the 30-min LRU TTL.
    contentCache.delete(key);
  } catch (e: any) {
    recordError(`indexFile ${filePath}: ${e.message}`);
  }
}
