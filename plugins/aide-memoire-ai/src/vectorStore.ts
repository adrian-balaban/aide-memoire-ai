// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
/**
 * Optional sqlite-vec vector store — lazy-loaded.
 * Gracefully degrades to no-op if sqlite-vec not installed.
 */

import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { recordError } from './state.js';
import { embeddingModel } from './paths.js';

let dbPromise: Promise<any> | null = null;
let cachedDbPath: string | null = null;

// ─── Native-binding self-heal ─────────────────────────────────────────────────
//
// Each plugin-cache version dir (~/.claude/plugins/cache/.../<VERSION>/) ships
// its OWN node_modules/better-sqlite3 — as source (binding.gyp + deps/ + src/,
// no prebuilds/). Its install script `prebuild-install || node-gyp rebuild
// --release` must run to produce build/Release/better_sqlite3.node. install.sh
// runs that on first install, but `claude plugin update` creates a fresh
// version dir and does NOT re-run install.sh; if better-sqlite3's own install
// script failed there (transient prebuild-download error, or no build tools
// for the node-gyp fallback), the dir is left source-only and `new Database()`
// throws ("Could not locate binding file build/Release/better_sqlite3.node").
// Vector search then silently stays off until someone hand-runs the rebuild.
//
// Self-heal: on the FIRST load failure, start `npm rebuild better-sqlite3` in the
// plugin dir (re-runs prebuild-install || node-gyp rebuild — the exact install.sh
// path) IN THE BACKGROUND and retry the load once it finishes. Latched
// per-process so a persistent failure (no build tools, offline) is tried once.
// sqlite-vec is pure JS (no native binding), so only better-sqlite3 needs this.
//
// Why background: with no prebuild for the running Node ABI the rebuild is a
// from-source compile that takes minutes. It used to run via spawnSync, freezing
// the event loop — the MCP server could not answer tools/list, so the client
// timed out and the session had no aide-memoire-ai tools at all. Now getDb returns
// null at once (callers degrade to TF-IDF) and vectors come back mid-session.
let rebuildAttempted = false;
let rebuildInFlight: Promise<void> | null = null;

// A from-source compile of better-sqlite3 took ~140s on a dev machine; nothing
// waits on it any more, so allow slow machines plenty of headroom.
const REBUILD_TIMEOUT_MS = 600_000;

type RebuildResult = { attempted: boolean; ok: boolean; detail?: string };

// Resolve the plugin root (where node_modules/better-sqlite3 lives). Under the
// esbuild ESM bundle, import.meta.url is the bundle file (dist/index.js); under
// tsx/dev it is the source file (src/vectorStore.ts). In both cases the parent
// of its directory is the plugin root. Returns null when better-sqlite3 isn't
// installed under that root (optional-dep-absent → nothing to rebuild).
function pluginRootForRebuild(): string | null {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const root = path.resolve(here, '..');
    return existsSync(path.join(root, 'node_modules', 'better-sqlite3')) ? root : null;
  } catch {
    return null;
  }
}

// Locate npm's CLI entry without relying on PATH. nvm / standard Node installs
// place it at <nodeDir>/../lib/node_modules/npm/bin/npm-cli.js. Spawning
// `process.execPath <npm-cli.js> rebuild ...` avoids the shell and the `npm`
// bin shim, so it works even when the MCP process inherited a stripped PATH.
function resolveNpmCli(): string | null {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

// Async (spawn, not spawnSync): the event loop keeps serving MCP requests while
// npm compiles. stdout is ignored — never inherited — because the server's own
// stdout is the MCP stdio channel and npm output there would corrupt it.
async function rebuildNativeBindings(): Promise<RebuildResult> {
  const root = pluginRootForRebuild();
  if (!root) return { attempted: false, ok: false }; // nothing to rebuild
  return runNpm(root, ['rebuild', 'better-sqlite3'], REBUILD_TIMEOUT_MS);
}

// ─── Auto-install of the optional vector deps ────────────────────────────────
//
// `claude plugin update` creates a fresh version dir with NO node_modules: the
// optional deps (@huggingface/transformers, better-sqlite3, sqlite-vec) are never
// installed there, install.sh is not re-run, and the rebuild self-heal above has
// nothing to rebuild. Vector search then silently stayed on TF-IDF. So on boot,
// when any of the three is missing from the plugin root, install them in the
// background, without asking (vector search is the default profile). Opt out with
// `"autoInstallVectorDeps": false` in config.json (install.sh --no-vector writes it).
// Same rules as the rebuild: async spawn so the MCP handshake is never blocked,
// stdout never inherited (it is the MCP channel), latched once per process, and the
// result is judged by a real load (depsInstalled re-probes), not npm's exit code.
export const VECTOR_DEPS = ['@huggingface/transformers', 'better-sqlite3', 'sqlite-vec'] as const;
const INSTALL_TIMEOUT_MS = 900_000;
let installAttempted = false;

function pluginRoot(): string | null {
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    return existsSync(path.join(root, 'package.json')) ? root : null;
  } catch {
    return null;
  }
}

export function missingVectorDeps(root: string): string[] {
  return VECTOR_DEPS.filter((d) => !existsSync(path.join(root, 'node_modules', ...d.split('/'))));
}

function runNpm(root: string, args: string[], timeoutMs: number): Promise<RebuildResult> {
  const npmCli = resolveNpmCli();
  const opts = { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] as ('ignore' | 'pipe')[] };
  try {
    const child = npmCli
      ? spawn(process.execPath, [npmCli, ...args], opts)
      : spawn('npm', args, { ...opts, shell: true });
    return new Promise<RebuildResult>((resolve) => {
      let stderr = '';
      let timedOut = false;
      let settled = false;
      const finish = (r: RebuildResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      // unref: a pending npm run must never keep the process alive on shutdown.
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeoutMs);
      timer.unref?.();
      child.stderr?.setEncoding('utf8');
      // Keep only a bounded tail — a full npm log is large.
      child.stderr?.on('data', (s: string) => { stderr = (stderr + s).slice(-500); });
      child.on('error', (e: Error) => finish({ attempted: true, ok: false, detail: `exit n/a: ${e.message}` }));
      child.on('close', (code: number | null) => {
        if (timedOut) finish({ attempted: true, ok: false, detail: `timed out after ${timeoutMs / 1000}s` });
        else if (code !== 0) finish({ attempted: true, ok: false, detail: `exit ${code ?? 'n/a'}: ${stderr}`.trim() });
        else finish({ attempted: true, ok: true });
      });
    });
  } catch (e: any) {
    return Promise.resolve({ attempted: true, ok: false, detail: `threw: ${e?.message ?? String(e)}` });
  }
}

async function installVectorDeps(): Promise<RebuildResult> {
  const root = pluginRoot();
  if (!root || missingVectorDeps(root).length === 0) return { attempted: false, ok: false };
  return runNpm(
    root,
    ['install', '--no-save', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error', ...VECTOR_DEPS],
    INSTALL_TIMEOUT_MS,
  );
}

let __installImpl: () => Promise<RebuildResult> = async () => {
  // Stryker disable next-line ConditionalExpression,EqualityOperator,StringLiteral: without this guard a test run would npm-install into the shared node_modules.
  if (process.env.NODE_ENV === 'test') return { attempted: false, ok: false };
  return installVectorDeps();
};
export function __testsSetInstallImpl(fn: () => Promise<RebuildResult>): void {
  if (process.env.NODE_ENV === 'test') { __installImpl = fn; installAttempted = false; }
}

/**
 * Install missing optional vector deps in the background. Resolves true when an
 * install ran and the deps now load; false when nothing was needed, it is opted
 * out, or it failed (the failure is recorded in get_stats.recentErrors).
 */
export async function autoInstallVectorDeps(enabled: boolean, depsLoad: () => Promise<boolean>): Promise<boolean> {
  if (!enabled || installAttempted) return false;
  installAttempted = true;
  const r = await __installImpl();
  if (!r.attempted) return false;
  if (r.ok && await depsLoad()) return true;
  recordError(
    `vectorStore: automatic install of the vector dependencies did not make them loadable ` +
    `(${r.ok ? 'npm exited 0 but they still fail to load' : `npm install failed (${r.detail ?? 'non-zero exit'})`}). ` +
    `Run 'npm install --no-save --omit=dev ${VECTOR_DEPS.join(' ')}' in the plugin dir and restart. ` +
    `TF-IDF search still works.`
  );
  return false;
}

// Test seam (mirrors __testsSetEmbedder in embeddings.ts). The default impl is
// a no-op under NODE_ENV=test so existing degrade tests stay silent (no spawn,
// no recordError); self-heal tests inject a fake to exercise the retry/latch.
let __rebuildImpl: () => Promise<RebuildResult> = async () => {
  // Stryker disable next-line ConditionalExpression,EqualityOperator,StringLiteral: a mutant that removes this guard starts a real `npm rebuild better-sqlite3` in the node_modules every sandbox shares, which rewrites the native binary under the other worker (SIGSEGV) and leaves it broken on a dev machine.
  if (process.env.NODE_ENV === 'test') return { attempted: false, ok: false };
  return rebuildNativeBindings();
};
export function __testsSetRebuildImpl(fn: () => Promise<RebuildResult>): void {
  if (process.env.NODE_ENV === 'test') __rebuildImpl = fn;
}
// Test-only handle to the real rebuild (the default impl is a no-op under test).
export const __testRebuildNativeBindings = rebuildNativeBindings;
// Test-only handle to drive getDb directly without going through upsert/search.
export async function __testsGetDb(dbPath: string): Promise<any> {
  return getDb(dbPath);
}
// Test-only: wait for a background self-heal rebuild (and its retry) to settle.
export async function __testsAwaitRebuild(): Promise<void> {
  if (rebuildInFlight) await rebuildInFlight;
}

async function openDb(dbPath: string): Promise<any> {
  const sqliteVec = await import('sqlite-vec');
  const Database = (await import('better-sqlite3')).default;
  const d = new Database(dbPath);
  sqliteVec.load(d);
  return d;
}

// Background half of the self-heal: rebuild, then retry the load.
//
// CAVEAT: `npm rebuild better-sqlite3` can exit 0 ("rebuilt dependencies
// successfully") WITHOUT producing the binding — its install script is
// `prebuild-install || node-gyp rebuild --release`, and prebuild-install
// fails offline (ECONNREFUSED to the GitHub releases host) while the
// source-compile fallback may be unable to run. npm treats the failed install
// script as non-fatal and still exits 0. So the load RETRY is the ground truth —
// never claim success from npm's exit code alone. When the retry still fails,
// record an honest, actionable error (not "succeeded").
async function selfHealInBackground(dbPath: string, loadErr: any): Promise<void> {
  const r = await __rebuildImpl();
  // r.attempted === false (test default, or no node_modules/better-sqlite3
  // found): silent degrade — preserves the pre-self-heal optional-dep-absent
  // behavior, no recordError.
  if (!r.attempted) return;
  try {
    const d = await openDb(dbPath);
    // A getDb that ran while we were rebuilding found the binding still missing
    // and left dbPromise unset; install the healed db unless someone beat us to it.
    if (dbPromise === null && (cachedDbPath === null || cachedDbPath === dbPath)) {
      cachedDbPath = dbPath;
      dbPromise = Promise.resolve(d);
    } else {
      try { d.close(); } catch { /* best effort */ }
    }
  } catch (retryErr: any) {
    recordHealFailure(r, loadErr, retryErr);
  }
}

function recordHealFailure(r: RebuildResult, loadErr: any, retryErr: any): void {
  const outcome = r.ok
    ? `npm rebuild reported success (exit 0) but the binding is still absent ` +
      `(prebuild-install likely failed to download — offline or no matching prebuild ` +
      `for this Node ABI — and the node-gyp source compile did not produce it)`
    : `npm rebuild failed (${r.detail ?? 'non-zero exit'})`;
  recordError(
    `vectorStore: better-sqlite3 native binding missing and in-process rebuild did ` +
    `not restore it (${outcome}; original load error: ${loadErr?.message ?? loadErr}; ` +
    `retry load error: ${retryErr?.message ?? retryErr}). Run 'npm rebuild better-sqlite3' ` +
    `in the plugin dir to restore vector search. TF-IDF search still works.`
  );
}

async function getDb(dbPath: string): Promise<any> {
  if (cachedDbPath !== null && cachedDbPath !== dbPath) {
    throw new Error(`vectorStore already initialized with ${cachedDbPath}, cannot switch to ${dbPath}`);
  }
  // Cache the *promise*, not the resolved db. The previous code set a `loadAttempted`
  // boolean synchronously before the dynamic import resolved, so a concurrent upsert
  // arriving mid-import saw a transient null db and silently dropped its write.
  // Awaiting one shared promise means every concurrent caller gets the same outcome.
  if (dbPromise) return dbPromise;
  cachedDbPath = dbPath;
  dbPromise = (async () => {
    try {
      return await openDb(dbPath);
    } catch (loadErr: any) {
      // Self-heal: a fresh plugin dir can ship better-sqlite3 source-only — its
      // install script didn't produce build/Release/better_sqlite3.node. Start
      // one background `npm rebuild better-sqlite3` (latched per process) and
      // degrade NOW; the rebuild installs the db when it finishes.
      if (!rebuildAttempted) {
        rebuildAttempted = true;
        rebuildInFlight = selfHealInBackground(dbPath, loadErr).finally(() => { rebuildInFlight = null; });
      }
      // Only cache successful loads; a transient failure (missing optional dep,
      // sqlite I/O error) should not permanently disable vector search until restart.
      dbPromise = null;
      cachedDbPath = null;
      return null;
    }
  })();
  return dbPromise;
}

function parseExistingDimension(sql: string): number | null {
  const match = sql.match(/embedding\s+FLOAT\[(\d+)\]/i);
  return match ? parseInt(match[1] as string, 10) : null;
}

// sqlite-vec requires a fixed dimension declared at table creation. The table is
// created lazily on the first upsert/search that provides an embedding length, so
// the dimension is driven by the incoming vectors rather than hardcoded to 384.
// If an existing table was created with a different dimension or without the cosine
// metric (pre-fix tables), drop and recreate it so scores stay comparable.
//
// The DROP-on-mismatch is correct on the WRITE path (upsertVector): the new
// vectors use the new dim, so recreating is the right move. It is destructive
// on the READ path (searchVector): a single recall with a query whose dim
// differs from the stored table (e.g. the user switched embedding model) would
// wipe every stored vector. REVIEW 1.5 splits the two: ensureVecTableForRead
// creates-if-missing but never drops on a dim mismatch — it returns false so
// the caller can recordError + return [] instead of nuking the index.
function ensureVecTable(d: any, dim: number): void {
  const existing = d.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='vec_memories'"
  ).get() as { sql: string } | undefined;
  if (existing) {
    const existingDim = parseExistingDimension(existing.sql);
    const hasCosine = /distance_metric\s*=\s*cosine/i.test(existing.sql);
    if (existingDim === dim && hasCosine) return;
    // 3.1: the DROP here is correct (the write path is about to re-insert vectors
    // at the new dim), but it wipes every stored vector — record it so a user
    // wondering where their vector index went sees an actionable entry in
    // get_stats.recentErrors instead of a silent disappearance.
    recordError(
      `vector index rebuilt: stored vec_memories dim ${existingDim} != new dim ${dim} ` +
      `(embedding model changed?) — old table dropped; memories are re-embedded lazily on their next write/rerank, not all at once`
    );
    d.exec("DROP TABLE vec_memories");
  }
  d.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS vec_memories ` +
    `USING vec0(key TEXT PRIMARY KEY, embedding FLOAT[${dim}] distance_metric=cosine);`
  );
  // 3.7: fingerprint the table with the model + dim that created it, so get_stats
  // can report which model/dim the stored vectors actually belong to (the config
  // model may have changed since they were embedded — the fingerprint is the
  // ground truth, not the live config). Best-effort: a write failure leaves
  // vec_meta absent and getVecMeta returns null (reported as "unknown").
  writeVecMeta(d, dim);
}

// 3.7: vec_meta is a tiny key/value table recording the embedding model + dim
// that built vec_memories. get_stats surfaces it so a user can see "vectors
// were embedded with model X at dim N" — distinguishing the live config model
// (what NEW embeds use) from the stored fingerprint (what EXISTING rows are).
// A mismatch between the two is exactly the dim-correctness bug class 3.1/3.2
// guard against; making it visible turns a silent degradation into a diagnosable
// state.
function writeVecMeta(d: any, dim: number): void {
  try {
    d.exec('CREATE TABLE IF NOT EXISTS vec_meta (key TEXT PRIMARY KEY, value TEXT)');
    const model = embeddingModel();
    d.prepare("INSERT OR REPLACE INTO vec_meta(key, value) VALUES ('model', ?), ('dim', ?)")
      .run(model, String(dim));
  } catch {
    // best-effort fingerprint; absence is handled by getVecMeta returning null
  }
}

export async function getVecMeta(
  dbPath: string
): Promise<{ model: string; dim: number | null } | null> {
  const d = await getDb(dbPath);
  if (!d) return null;
  try {
    const exists = d
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='vec_meta'")
      .get();
    if (!exists) return null;
    const rows = d
      .prepare("SELECT key, value FROM vec_meta WHERE key IN ('model', 'dim')")
      .all() as Array<{ key: string; value: string }>;
    const m: Record<string, string> = {};
    for (const r of rows) m[r.key] = r.value;
    return { model: m.model ?? '', dim: m.dim ? Number(m.dim) : null };
  } catch {
    return null;
  }
}

// Read-path variant: create the table if it doesn't exist yet (so the MATCH
// query doesn't throw `no such table`), but NEVER drop an existing table whose
// dim differs from the query. Returns true when the table is usable for this
// query dim, false on a dim mismatch (caller bails to [] + recordError).
function ensureVecTableForRead(d: any, dim: number): boolean {
  const existing = d.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='vec_memories'"
  ).get() as { sql: string } | undefined;
  if (existing) {
    const existingDim = parseExistingDimension(existing.sql);
    const hasCosine = /distance_metric\s*=\s*cosine/i.test(existing.sql);
    if (existingDim !== null && (existingDim !== dim || !hasCosine)) return false;
    return true;
  }
  d.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS vec_memories ` +
    `USING vec0(key TEXT PRIMARY KEY, embedding FLOAT[${dim}] distance_metric=cosine);`
  );
  // 3.7: fingerprint the freshly-created table (cold read path) too, so get_stats
  // can report the model/dim even before any upsert lands a row.
  writeVecMeta(d, dim);
  return true;
}

export async function upsertVector(dbPath: string, key: string, embedding: number[]): Promise<void> {
  const d = await getDb(dbPath);
  if (!d) return;
  if (!Array.isArray(embedding) || embedding.length === 0) return;
  ensureVecTable(d, embedding.length);
  // vec0 virtual tables don't honor INSERT OR REPLACE on their PRIMARY KEY the
  // way a regular table does — it still throws UNIQUE constraint failed on an
  // existing key, so a re-embed (e.g. from update_memory) on a key that
  // already has a row fails. Delete first, then insert, as one write.
  d.prepare(`DELETE FROM vec_memories WHERE key = ?`).run(key);
  d.prepare(`INSERT INTO vec_memories(key, embedding) VALUES (?, ?)`).run(
    key,
    JSON.stringify(embedding)
  );
}

export async function searchVector(
  dbPath: string,
  queryEmbedding: number[],
  limit = 20
): Promise<Array<{ key: string; score: number }>> {
  // 3.5: a non-array or empty query embedding (a degenerate model output that
  // slipped past embed()'s guard, or a caller that bypassed it) would reach
  // ensureVecTableForRead with queryEmbedding.length = 0 / undefined and either
  // create a FLOAT[0] table or throw inside MATCH. Bail to [] so recall degrades
  // to TF-IDF rather than corrupting the table or crashing the query.
  if (!Array.isArray(queryEmbedding) || queryEmbedding.length === 0) return [];
  const d = await getDb(dbPath);
  if (!d) return [];
  // Read path: never DROP the stored table on a dim mismatch (REVIEW 1.5). A
  // mismatch means the embedding model changed since the vectors were stored —
  // surface it via recordError and return [] so recall degrades to TF-IDF; the
  // next upsertVector (write path) or an explicit rebuild_index recreates the
  // table with the new dim. Dropping here would wipe every stored vector off a
  // single recall attempt.
  if (!ensureVecTableForRead(d, queryEmbedding.length)) {
    recordError(
      `vector search skipped: query embedding dim ${queryEmbedding.length} != stored vec_memories dim ` +
      `(embedding model changed?) — recall degrades to TF-IDF. NOTE: rebuild_index backfills MISSING vectors only; ` +
      `it does NOT re-embed existing vectors stored at the old dim. To re-embed at the new dim, store/update each memory (or drop vec_memories so they backfill)`
    );
    return [];
  }
  const rows = d
    .prepare(
      `SELECT key, distance FROM vec_memories
       WHERE embedding MATCH ?
       ORDER BY distance LIMIT ?`
    )
    .all(JSON.stringify(queryEmbedding), limit);
  return rows.map((r: any) => ({ key: r.key, score: 1 - r.distance }));
}

// Batch-read stored vectors by key (REVIEW 1.6). rerank_memories previously
// re-embedded every candidate on every call even though embedAndUpsert already
// wrote its vector to vec_memories on store/update — up to MAX_KEYS fresh
// embed() calls per rerank, repeated identically on the next call with the
// same candidates. vec_to_json() converts sqlite-vec's internal BLOB encoding
// back to a JSON array string; keys with no stored vector (not yet embedded,
// or vector deps absent) are simply absent from the returned map, and the
// caller falls back to embed() only for those.
export async function getVectors(
  dbPath: string,
  keys: string[],
  expectedDim?: number
): Promise<Map<string, number[]>> {
  const result = new Map<string, number[]>();
  if (keys.length === 0) return result;
  const d = await getDb(dbPath);
  if (!d) return result;
  // 3.2: when the caller knows the dim it will score against (rerank passes its
  // query vector's length), refuse to return rows from a table built with a
  // different dim. cosineSimilarity would otherwise silently truncate via
  // Math.min(a.length, b.length) and score garbage, AND the per-row dim guard
  // below would re-embed every candidate one-by-one. Detecting the mismatch
  // once here lets rerank short-circuit to fresh embeds (and record the model
  // change) instead of reading incomparable rows. The vec_memories table
  // enforces a single fixed dim, so a table-level check covers every row.
  if (expectedDim !== undefined) {
    try {
      const existing = d
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='vec_memories'")
        .get() as { sql: string } | undefined;
      if (existing) {
        const existingDim = parseExistingDimension(existing.sql);
        if (existingDim !== null && existingDim !== expectedDim) {
          recordError(
            `getVectors skipped: stored vec_memories dim ${existingDim} != expected ${expectedDim} ` +
            `(embedding model changed? returning no stored vectors so rerank re-embeds fresh; run rebuild_index to re-embed with the new model)`
          );
          return result;
        }
      }
    } catch {
      // best-effort dim check; fall through to the read
    }
  }
  try {
    const placeholders = keys.map(() => '?').join(',');
    const rows = d
      .prepare(`SELECT key, vec_to_json(embedding) AS embedding FROM vec_memories WHERE key IN (${placeholders})`)
      .all(...keys) as Array<{ key: string; embedding: string }>;
    for (const r of rows) {
      const vec = JSON.parse(r.embedding);
      // 3.2 per-row guard: a row whose stored length disagrees with the expected
      // dim (shouldn't happen — the table enforces one dim — but defend against
      // a corrupt/half-migrated row) is skipped; the caller falls back to a fresh
      // embed for that key rather than scoring an incomparable vector.
      if (expectedDim !== undefined && Array.isArray(vec) && vec.length !== expectedDim) {
        recordError(
          `getVectors: stored vector dim ${vec.length} != expected ${expectedDim} for key ${r.key} ` +
          `(skipped; rerank will re-embed this key)`
        );
        continue;
      }
      result.set(r.key, vec);
    }
  } catch (e: any) {
    // A freshly-created db with no vectors yet has no vec_memories table.
    if (e && typeof e.message === 'string' && /no such table/i.test(e.message)) return result;
    throw e;
  }
  return result;
}

export async function deleteVector(dbPath: string, key: string): Promise<void> {
  const d = await getDb(dbPath);
  if (!d) return;
  try {
    d.prepare(`DELETE FROM vec_memories WHERE key = ?`).run(key);
  } catch (e: any) {
    // A freshly-created db with no vectors yet has no vec_memories table.
    // Treat a missing table as a no-op delete, not a fatal error.
    if (e && typeof e.message === 'string' && /no such table/i.test(e.message)) return;
    throw e;
  }
}

// Drop the vec_memories (and vec_meta fingerprint) tables, used by the opt-in
// `rebuild_index { forceReembed: true }` path (mutate.ts reembedAll) to clear
// every stored vector so each memory re-embeds at the CURRENT model's dim on
// the backfill. After a model switch the old-dim rows are already unusable —
// searchVector returns [] on a dim mismatch (ensureVecTableForRead) and recall
// degrades to TF-IDF — so dropping them costs zero recall quality; the next
// upsert recreates the table at the new dim (ensureVecTable) and re-fingerprints
// vec_meta (writeVecMeta). No-op when the optional sqlite-vec deps are absent
// (getDb resolves to null) — there's nothing to drop. Best-effort: a DROP failure
// is recorded, not thrown, so a re-embed run isn't aborted by a sqlite I/O error.
export async function dropVectorTable(dbPath: string): Promise<void> {
  const d = await getDb(dbPath);
  if (!d) return;
  try {
    d.exec('DROP TABLE IF EXISTS vec_memories');
    d.exec('DROP TABLE IF EXISTS vec_meta');
  } catch (e) {
    recordError(`dropVectorTable: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// All keys currently present in the vector store. Returns null when the optional
// sqlite-vec deps are absent (getDb resolves to null) — callers treat null as
// "no vector store, skip vector work" rather than "empty store". Used by
// reconcileIndex's boot backfill (vault-scan.ts) to find memIndex keys that
// have a .md file but no vec_memories row — left by a prior SIGTERM that killed
// a fire-and-forget embedAndUpsert before it landed (#3).
export async function listVectorKeys(dbPath: string): Promise<string[] | null> {
  const d = await getDb(dbPath);
  if (!d) return null;
  try {
    const rows = d.prepare(`SELECT key FROM vec_memories`).all() as Array<{ key: string }>;
    return rows.map(r => r.key);
  } catch (e: any) {
    // A freshly-created db may not have the vec table yet if no upsert/search
    // has run. Treat a missing table as an empty store, not a fatal error.
    if (e && typeof e.message === 'string' && /no such table/i.test(e.message)) return [];
    throw e;
  }
}
