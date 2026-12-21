// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import * as fs from 'fs';
import * as path from 'path';
import {
  INDEX_PATH,
  INVERTED_INDEX_PATH,
  ORG_VAULT,
  PERSONAL_VAULT,
} from './paths.js';
import { clampImportanceScore } from './ebbinghaus.js';
import { memIndex, invertedIndex, recordError } from './state.js';
import type { Index } from './types.js';
import { rebuildInvertedIndex } from './tfidf.js';
import { isReservedKey } from './vault-walk.js';
import { applySpecFields } from './spec/fields.js';
import { atomicWrite as atomicWriteFile } from './atomic-write.js';
import { renderIndexCache as renderCache } from './index-cache.js';

// Debounce timers live here (only this module touches them).
let indexSaveTimer: ReturnType<typeof setTimeout> | null = null;
let idfTimer: ReturnType<typeof setTimeout> | null = null;

// #4: gate for the inverted-index rebuild. Set ONLY by the write path
// (scheduleSave → store/update/delete/reconcile); the read path
// (scheduleAccessSave → bumpAccess) leaves it false. The index-save timer
// consults this flag when it fires: a write (tokens changed) schedules the
// idf recalc + invertedIndex.json rewrite + cache rebuild; a read
// (only accessCount/lastAccessed moved) writes index.json and stops — no
// re-tokenization, no invertedIndex.json rewrite, no cache rebuild. Before #4,
// bumpAccess ran the SAME scheduleSave() as a store_memory, so every
// recall_memory(full) / get_memories_by_keys hit rebuilt the whole inverted
// index + rewrote invertedIndex.json on disk — O(N) work + disk I/O per read
// for a mutation that changes zero tokens. Reset to false once the recalc has
// reflected it (timer fires, or flushPending on exit).
let dirtyTokens = false;

// ─── Index persistence ───────────────────────────────────────────────────────

// On-disk index.json schema version. The file is wrapped as
// `{ v: INDEX_VERSION, entries: Record<key, MemoryMetadata> }`. loadMemIndex
// still reads the legacy flat `Record<key, MemoryMetadata>` shape (pre-9.2
// files) so an upgrade needs no migration step. A future incompatible format
// bumps INDEX_VERSION; loadMemIndex refuses a `v` higher than it knows and
// falls back to reconcileIndex's rebuild from the .md files, so a downgrade
// never silently misreads a newer index. REVIEW 9.2.
const INDEX_VERSION = 1;

function serializeIndex(): string {
  return JSON.stringify({ v: INDEX_VERSION, entries: memIndex }, null, 2);
}

// 2.2: concurrent-session clobber protection. Each Claude Code window spawns
// its own aide-memoire-ai stdio process; both load memIndex at boot, mutate in
// memory, and flush via atomicWrite (write-`.tmp`+rename) on exit / debounce.
// Last rename wins, so a flush from this process silently overwrites another
// process's recent writes — and the runtime-only accessCount/lastAccessed
// fields (Ebbinghaus retention signals NOT stored in .md frontmatter) cannot
// be recovered by reconcileIndex, which re-derives only the disk-durable
// title/tags/content/sessions from the .md files. Before writing, re-read the
// on-disk index and take the per-key max of those runtime-only fields, so a
// flush from this process never regresses another process's access/lastAccessed
// bumps. The disk-durable fields are intentionally NOT merged: a losing writer's
// stale title would regress the .md-truth, and a concurrent store's new entry is
// rebuilt from its .md on the next boot's reconcileIndex (the .md is written
// synchronously and is always durable, so the memory content is never lost —
// only its index entry can lag one boot). This is the minimal, no-lock fix the
// review scopes; a real CAS/flock would be needed to also preserve a concurrent
// store's index entry within the same session.
function mergeRuntimeFieldsFromDisk() {
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8')); }
  catch { return; } // ENOENT (cold start) or corrupt — nothing to merge
  const entries = unwrapIndexEntries(parsed);
  if (!entries) return;
  for (const [k, v] of Object.entries(entries)) {
    const mem = (memIndex as Record<string, any>)[k];
    if (!mem || typeof v !== 'object' || v === null || Array.isArray(v)) continue;
    const disk = v as Record<string, unknown>;
    if (typeof disk.accessCount === 'number' && Number.isFinite(disk.accessCount)) {
      mem.accessCount = Math.max(typeof mem.accessCount === 'number' ? mem.accessCount : 0, disk.accessCount);
    }
    if (typeof disk.lastAccessed === 'string' && disk.lastAccessed) {
      if (!mem.lastAccessed || disk.lastAccessed > mem.lastAccessed) mem.lastAccessed = disk.lastAccessed;
    }
  }
}

// Unwrap the on-disk object into the entries map, accepting both the current
// wrapped shape and the legacy flat shape. Returns null for a forward-
// incompatible version (caller bails to the reconcileIndex rebuild).
function unwrapIndexEntries(parsed: unknown): Record<string, unknown> | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  // Wrapped shape: { v: number, entries: {...} }. A flat legacy index never
  // has a numeric `v` at top level (keys are slugs like `knowledge/x`), so the
  // `typeof obj.v === 'number'` guard cleanly distinguishes the two shapes.
  if (typeof obj.v === 'number') {
    if (obj.v > INDEX_VERSION) return null;
    const entries = obj.entries;
    if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
      return entries as Record<string, unknown>;
    }
    return null;
  }
  // Legacy flat shape: the whole object is the entries map.
  return obj;
}

// Write-then-rename so a SIGKILL / power loss mid-write can't leave index.json or
// invertedIndex.json half-truncated. The implementation (tmp + fsync + rename) lives in
// the atomic-write leaf, shared with the SessionStart index-cache bundle; here every
// failure is routed to recordError so it shows up in get_stats.recentErrors.
function atomicWrite(p: string, data: string) {
  atomicWriteFile(p, data, recordError);
}

// Per-entry coercion on the memIndex restore path. A pre-v1.0.6 install may
// have written a Number title (`title: 2026` from a teammate-pushed org file
// before indexFile's String() coercion landed) or a scalar-string tags value
// into index.json. The in-memory type is strict (`MemoryMetadata.title: string`,
// `tags: string[]`), so a raw JSON.parse would re-introduce those bad values
// on the very first boot after upgrade. Coerce on restore so the read-side
// callers — buildIndexCache (`m.title.slice`), tfidfSearch
// (`meta.title.toLowerCase`, `meta.tags.some/join`), getRelatedMemories
// (`Set(m.tags)`), query (`m.tags.includes`) — never see a non-string title or
// non-array tags. Mirrors the indexFile read-path hardening for the
// load-from-on-disk-cache path.
// Re-derive filePath from the memIndex key, discarding any persisted filePath.
// The key is the trusted lookup token — a vault-relative path (`knowledge/foo`)
// with an `org/` prefix for org memories — so filePath must always be
// `<vault>/<rel>.md`. A poisoned index.json could set `filePath: '/etc/shadow'`;
// worse, the ORG vault's `index.json` IS git-synced, so a teammate with push
// access can plant one. Tools pass `meta.filePath` straight to fs.*Sync
// (query.ts get_memories_by_keys, recall.ts, mutate.ts delete_memory) →
// arbitrary read AND arbitrary delete. Never trust a persisted filePath:
// rebuild it from the validated key and containment-check the result. Reject
// keys that could escape when joined (`..`/`.` segments, leading `/`, `\`,
// null bytes, empty segments); return null on any failure so the caller drops
// the entry rather than indexing a path that points outside the vault.
export function deriveFilePathFromKey(key: unknown): string | null {
  if (typeof key !== 'string' || !key) return null;
  // Prototype-pollution guard: keys like `__proto__`, `constructor`, or
  // `prototype` (or any segment containing them) must never become property
  // names on memIndex or the serialized index.json.
  if (isReservedKey(key)) return null;
  if (key.includes('\0') || key.includes('\\')) return null;
  const isOrg = key.startsWith('org/');
  const rel = isOrg ? key.slice('org/'.length) : key;
  if (!rel || rel.startsWith('/') || rel.includes('//')) return null;
  const segments = rel.split('/');
  if (segments.some(s => s === '..' || s === '.' || s === '')) return null;
  const base = isOrg ? ORG_VAULT : PERSONAL_VAULT;
  const filePath = path.join(base, rel + '.md');
  const vaultRoot = path.resolve(base);
  const resolved = path.resolve(filePath);
  if (resolved !== vaultRoot && !resolved.startsWith(vaultRoot + path.sep)) return null;
  return filePath;
}

// `key` is the memIndex key (the JSON object key in index.json) — the trusted
// identity of the entry, independent of any (possibly poisoned) `key`/`filePath`
// fields inside the entry. filePath is re-derived from it (see
// deriveFilePathFromKey); the inner `key` field is normalized to match.
function coerceMemEntry(raw: unknown, key: string): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  const filePath = deriveFilePathFromKey(key);
  if (!filePath) return null;
  // applySpecFields replaces the raw spec fields carried by the spread with sanitised ones.
  return applySpecFields({
    ...e,
    key,        // normalize to the trusted memIndex key (discard any inner key)
    filePath,   // re-derived + containment-checked; discards any persisted filePath
    title: String(e.title ?? ''),
    tags: Array.isArray(e.tags)
      ? e.tags
          .map((t: unknown) => (t === null || t === undefined ? '' : typeof t === 'string' ? t : String(t)))
          .filter(Boolean)
      : [],
    sessions: Array.isArray(e.sessions) ? e.sessions : [],
    // Graphiti supersede provenance (Tech Radar vol.34 #45): coerce the chain
    // to a string array so a corrupt/hand-edited index.json (scalar, non-string
    // items) can't poison the in-memory meta. The spread above already carried
    // the raw value through; this overrides it with a sanitized copy. Absent on
    // pre-upgrade index.json → undefined (no supersession history yet).
    supersededAt: Array.isArray(e.supersededAt)
      ? e.supersededAt.filter((t: unknown): t is string => typeof t === 'string')
      : undefined,
    // Clamp + coerce importanceScore to a finite [0, 1] number — see
    // clampImportanceScore in ebbinghaus.ts.
    importanceScore: clampImportanceScore(e.importanceScore),
    // Provide safe defaults for fields added after earlier index.json formats so
    // a pre-upgrade entry never carries undefined through to search/pruning.
    accessCount: typeof e.accessCount === 'number' && Number.isFinite(e.accessCount) ? Math.max(0, e.accessCount) : 0,
    lastAccessed: typeof e.lastAccessed === 'string' ? e.lastAccessed : '',
    isOrg: typeof e.isOrg === 'boolean' ? e.isOrg : key.startsWith('org/'),
    category: typeof e.category === 'string' ? e.category : 'knowledge',
    // #19: preserve persisted mtimeMs/size so reconcileIndex can skip
    // unchanged files across boots. A pre-#19 index.json (or a corrupted
    // non-numeric value) yields 0 — the "no stat" sentinel that forces a
    // full re-read on the next reconcile, so the skip path never fires on
    // stale/corrupt data.
    mtimeMs: typeof e.mtimeMs === 'number' && Number.isFinite(e.mtimeMs) ? e.mtimeMs : 0,
    size: typeof e.size === 'number' && Number.isFinite(e.size) ? e.size : 0,
  }, e);
}

function loadMemIndex() {
  for (const k of Object.keys(memIndex)) delete (memIndex as any)[k];
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8')); }
  catch (e) {
    // ENOENT is the expected cold start (no index.json yet — the first store
    // creates it); stay silent so a fresh install doesn't log a spurious error.
    // Any OTHER failure (corrupt JSON from an interrupted atomicWrite, a bad
    // manual edit, an EACCES on the file) is worth surfacing: the personal
    // index is self-healing (reconcileIndex rebuilds from the .md files next),
    // but the user would otherwise have NO signal that their index.json is
    // corrupt and that the rebuild just discarded the runtime-only
    // accessCount/lastAccessed fields. Distinct from the org-index guard (#2),
    // which throws on a corrupt committed index that propagates via git; this
    // is local-only and benign, but the silent discard hides a real condition.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      recordError(`loadMemIndex parse failed (rebuilding from .md files): ${(e as Error).message}`);
    }
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const entries = unwrapIndexEntries(parsed);
  if (entries === null) {
    // Forward-incompatible index.json (a `v` higher than we know) or a
    // malformed wrapper. Bail to the reconcileIndex rebuild from the .md files
    // rather than risk misreading a newer shape; record it so get_stats shows
    // the user their index.json was ignored.
    recordError('loadMemIndex: index.json schema version newer than known or malformed wrapper; rebuilding from .md files');
    return;
  }
  for (const [k, v] of Object.entries(entries)) {
    const coerced = coerceMemEntry(v, k);
    if (coerced) (memIndex as any)[k] = coerced;
  }
}

export function loadIndexes() {
  loadMemIndex();
  // #18: do NOT load invertedIndex.json here. main() rebuilds the inverted index
  // synchronously from memIndex right after reconcileIndex (recalcIdfNow), so
  // the on-disk copy is dead I/O at every boot — JSON.parse + populate, then
  // immediately clear-then-rebuild. main() is synchronous until server.connect,
  // so no query can arrive between a hypothetical load and the rebuild; the load
  // can never serve a read. Reconcile + recalcIdfNow repopulate from the source
  // of truth (the .md files via memIndex), so dropping the load changes nothing
  // observable except boot time.
}

// Write path (store/update/delete/reconcile): tokens changed, so the inverted
// index + cache are stale — flag dirty so the save timer schedules an idf
// recalc when it flushes. The recalc is still debounced (+2s after the 1s
// index write) so a burst of writes does one rebuild, not N.
export function scheduleSave() {
  dirtyTokens = true;
  scheduleIndexSave();
}

// Read path (bumpAccess, below): only accessCount/lastAccessed moved on
// disk — tokens unchanged, the inverted index + cache stay valid. Persist the
// access bump WITHOUT rebuilding the inverted index. See the dirtyTokens flag
// comment above for the full rationale.
export function scheduleAccessSave() {
  scheduleIndexSave();
}

// Bump the access-tracking fields (accessCount + lastAccessed) on a memory entry
// and schedule a lightweight index save. Three call sites share the exact same
// triple:
//   - get_memories_by_keys(full)         — deferred to after a successful read
//   - recall_memory(full=true)           — unconditional, BEFORE the read
//   - (update_memory / delete_memory bypass — they replace the whole metadata object)
// Each site calls this on its own schedule (some pre-read, some post-read, some
// never — get_related_memories' includeContent path never bumps because that
// tool is a discovery query, not a "read"); this helper owns the
// micro-mutation + save only. Centralized so the save cadence is in one place
// and a future "also bump X" change happens once, not three times.
//
// #4: this is the READ path. scheduleAccessSave (not scheduleSave) persists
// accessCount/lastAccessed to index.json WITHOUT rebuilding the inverted index
// — a read changes zero tokens, so the invertedIndex.json + cache rebuild that
// scheduleSave would trigger is pure waste (O(N) re-tokenization + a disk
// rewrite per access on a read-heavy session). Writes (store/update/delete/
// reconcile) still call scheduleSave, which sets the dirtyTokens flag and
// schedules the rebuild.
export function bumpAccess(meta: Index[string]): void {
  meta.accessCount++;
  meta.lastAccessed = new Date().toISOString();
  scheduleAccessSave();
}

// Shared 1s-debounced index.json write, shared by the write and read paths.
// The dirtyTokens gate decides whether the (expensive) inverted-index rebuild
// follows: writes set it, reads don't, so a read never triggers the rebuild.
function scheduleIndexSave() {
  if (indexSaveTimer) clearTimeout(indexSaveTimer);
  indexSaveTimer = setTimeout(() => {
    // A throw inside a setTimeout callback fires uncaughtException (index.ts
    // registers no handler) and kills the stdio server mid-session. atomicWrite
    // now falls back rather than throwing on transient I/O, but JSON.stringify
    // of an odd memIndex shape or a scheduleIdfRecalc failure could still throw
    // — record to the shared `errors` singleton (bounded in state.ts via
    // recordError) and never rethrow from an async timer.
    try {
      mergeRuntimeFieldsFromDisk();
      atomicWrite(INDEX_PATH, serializeIndex());
      if (dirtyTokens) {
        dirtyTokens = false;
        scheduleIdfRecalc();
      }
    } catch (e) {
      recordError(`scheduleSave: ${(e as Error).message}`);
      try { console.error(e); } catch { /* stderr closed — ignore */ }
    }
  }, 1000);
}

export function scheduleIdfRecalc() {
  if (idfTimer) clearTimeout(idfTimer);
  idfTimer = setTimeout(() => {
    try {
      // Inverted index is already updated incrementally in-memory during mutations
      atomicWrite(INVERTED_INDEX_PATH, JSON.stringify(invertedIndex, null, 2));
    } catch (e) {
      recordError(`scheduleIdfRecalc: ${(e as Error).message}`);
      try { console.error(e); } catch { /* stderr closed — ignore */ }
    }
  }, 2000);
}

// ─── Flush on exit ────────────────────────────────────────────────────────────
// The MCP stdio server is killed when the client disconnects, so debounced
// save/IDF timers (1s + 2s) can be lost. Flush pending writes synchronously on
// SIGTERM/SIGINT/beforeExit so the index never lags behind the .md files (which
// are written synchronously and are always durable).

export function saveNow() {
  mergeRuntimeFieldsFromDisk();
  atomicWrite(INDEX_PATH, serializeIndex());
}

export function recalcIdfNow() {
  rebuildInvertedIndex();
  atomicWrite(INVERTED_INDEX_PATH, JSON.stringify(invertedIndex, null, 2));
}

// #18: Clear the dirtyTokens flag after the boot sync-rebuild. main() calls
// recalcIdfNow() (synchronous rebuild + persist of invertedIndex.json + cache)
// right after reconcileIndex, then scheduleSave() to flush index.json, then
// this. The 1s-later scheduleIndexSave callback sees dirtyTokens=false, writes
// index.json, and does NOT chain scheduleIdfRecalc — the +3s boot recalc that
// previously re-derived the same inverted index (the dead load's only
// side-effect) is skipped. Tokens did not change between the sync rebuild and
// the timer fire (no tool call can arrive: main() is synchronous until
// server.connect), so clearing the flag loses nothing.
export function markIndexFresh() {
  dirtyTokens = false;
}

export function flushPending() {
  if (!indexSaveTimer && !idfTimer && !dirtyTokens) return;
  if (indexSaveTimer) clearTimeout(indexSaveTimer);
  // Capture whether a recalc was queued BEFORE clearing idfTimer. After clearing,
  // `idfTimer` is null, so `idfTimer !== null` is always false — reading it after
  // the clear would silently skip recalcIdfNow() in the 1-second window between
  // the index.json write (which fires scheduleIdfRecalc + clears dirtyTokens) and
  // the IDF recalc itself. A process exit in that window needs the recalc:
  // dirtyTokens is false (the index timer cleared it) but the tokens DID change
  // earlier (that's what triggered scheduleSave → scheduleIdfRecalc). Capture
  // before clearing, not after.
  const idfWasQueued = idfTimer !== null;
  if (idfTimer) clearTimeout(idfTimer);
  indexSaveTimer = null;
  idfTimer = null;
  // Gate the O(N) recalc on whether tokens actually changed OR a recalc was
  // already queued. The old "always recalc as a once-per-session backstop" paid
  // a full rebuildInvertedIndex + invertedIndex.json write + cache rebuild on
  // EVERY exit — including a pure read-only session whose only pending timer was
  // a scheduleAccessSave (an accessCount bump: zero token changes). When
  // dirtyTokens is false and no idfTimer was queued, the inverted index already
  // reflects memIndex's tokens, so the backstop is redundant. saveNow still runs
  // (it persists the accessCount/lastAccessed bumps to index.json). recalcIdfNow
  // reflects the current memIndex tokens, so when it does run the dirty flag is
  // satisfied — clear it either way so a subsequent (theoretical) same-process
  // save doesn't carry a stale "tokens changed" into an unneeded rebuild.
  const needRecalc = dirtyTokens || idfWasQueued;
  dirtyTokens = false;
  // Isolate the two writes: if saveNow throws (transient I/O), recalcIdfNow
  // must still run, and the throw must not propagate out of the SIGTERM/SIGINT
  // handler in index.ts (which would skip process.exit(0) and die via
  // uncaughtException). atomicWrite already swallows its own throws; this belt-
  // and-braces catch guards anything atomicWrite doesn't (e.g. a throw inside
  // rebuildInvertedIndex/buildIndexCache). Log to stderr + record; both writes
  // are best-effort and reconcileIndex rebuilds on next boot.
  try { saveNow(); } catch (e) { recordError(`flushPending saveNow: ${(e as Error).message}`); try { console.error('flushPending saveNow:', e); } catch { /* stderr closed */ } }
  if (needRecalc) {
    try { recalcIdfNow(); } catch (e) { recordError(`flushPending recalcIdfNow: ${(e as Error).message}`); try { console.error('flushPending recalcIdfNow:', e); } catch { /* stderr closed */ } }
  }
}

// ─── Index cache text ─────────────────────────────────────────────────────────
// `.index-cache.txt` is written ONLY by the SessionStart hook (build-memory-index.sh):
// one writer, so the hooks<->server shared-file channel shrinks. The server keeps the
// same text for hosts that run no hooks (the aide-memoire-ai://index resource), rendered
// from memory instead of from a file.

export function renderIndexCache(): string {
  return renderCache(Object.values(memIndex).map((m) => ({
    key: m.key, title: m.title, tags: m.tags ?? [], category: m.category, importance: m.importanceScore, updated: m.updated,
  })));
}
