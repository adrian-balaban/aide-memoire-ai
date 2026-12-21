// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { readEvents, aggregate, telemetryEnabled } from '../telemetry.js';
import { computeRetentionStrength, daysSince } from '../ebbinghaus.js';
import { toCutoff, inDateWindow } from '../dates.js';
import { readdirSync } from 'node:fs';
import { memIndex, errors, perfSamples, recordError } from '../state.js';
import { bumpAccess } from '../persistence.js';
import { contentCache } from '../lru-cache.js';
import { isVectorAvailable, depsInstalled } from '../embeddings.js';
import { getVecMeta } from '../vectorStore.js';
import { readMemoryContent, readCachedOrFresh, isReservedKey } from '../vault-scan.js';
import { NO_PRUNE_TAG, VECTORS_DB, MODELS_DIR, embeddingModel, redactPaths, largeMemoryTokens } from '../paths.js';
import type { MemoryMetadata } from '../types.js';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { wrapHandler, TOOL_ANNOTATIONS } from './registry.js';
import { sharedElements } from '../spec/elements.js';

// Pagination bounds: the MCP schema advertises limit/offset as numbers, but a
// buggy/malicious caller can pass values that are huge, negative, or NaN.
// Coerce, clamp, and provide safe defaults at the query boundary.
const MAX_PAGE_LIMIT = 1000;
const MAX_PAGE_OFFSET = 1_000_000;

// #20: Schwartzian transform for the by-`updated`-descending sort shared by
// list_memories and get_timeline. The prior inline comparator constructed two
// `new Date` objects per comparison — ~2·N·log N Date allocations per
// paginated call (and the same work repeats on every page, since both tools
// re-filter + re-sort the whole memIndex each request). Parse `updated` to ms
// once per doc, sort by the precomputed number, then map back to the metadata.
// `new Date(m.updated).getTime()` is NaN for a missing/garbage `updated`; NaN
// sorts to the end under `b[0] - a[0]` (NaN comparisons return false → elements
// keep their relative order), matching the prior comparator's behavior.
function sortByUpdatedDesc(metas: MemoryMetadata[]): MemoryMetadata[] {
  return metas
    .map(m => [new Date(m.updated).getTime(), m] as const)
    .sort((a, b) => b[0] - a[0])
    .map(pair => pair[1]);
}

export function listMemories(args: any): any {
  const { category, tag } = args;
  const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(Number(args.limit)))) || 50;
  const offset = Math.max(0, Math.min(MAX_PAGE_OFFSET, Math.floor(Number(args.offset)))) || 0;
  const filtered = sortByUpdatedDesc(
    Object.values(memIndex)
      .filter(m => (!category || m.category === category) && (!tag || m.tags.includes(tag)))
  );
  const total = filtered.length;
  const items = filtered
    .slice(offset, offset + limit)
    .map(({ key, title, category, tags, updated, importanceScore, tokenEstimate }) => ({
      key, title, category, tags, updated, importanceScore, tokenEstimate,
    }));
  return { items, total, hasMore: offset + limit < total };
}

export function getMemoriesByKeys(args: any): any {
  // keys may arrive as a single string, a mixed array, or missing. Coerce to a
  // clean string array at the boundary so the read path never throws on a
  // non-iterable value and non-string elements are safely stringified.
  const rawKeys = Array.isArray(args.keys)
    ? args.keys
    : typeof args.keys === 'string'
      ? [args.keys]
      : [];
  const keys = rawKeys.map((k: unknown) => (typeof k === 'string' ? k : String(k)));
  const { summary = false } = args;
  return keys.map((key: string) => {
    if (isReservedKey(key)) return { key, error: 'Invalid key: reserved key segment.' };
    const meta = memIndex[key];
    if (!meta) return { key, error: 'Not found' };
    // Defer the access-count bump until a read actually succeeds. Previously the
    // bump + scheduleSave ran unconditionally before the read, so a vanished file
    // (meta present, file gone) inflated accessCount/lastAccessed and triggered a
    // debounced save for a memory that just errored — skewing retention/pruning
    // stats and persisting state for a broken key.
    if (summary) {
      // readMemoryContent owns the swapped-symlink guard (see vault-scan.ts):
      // null = failed read (vanished file, swapped symlink, parse error) → surface
      // a per-key error rather than crashing the whole batch; '' = a real empty body
      // → the exec-summary regex misses and falls back to slice(0,500) of ''. No
      // cache on the summary path.
      const body = readMemoryContent(meta.filePath, key);
      if (body === null) return { key, error: 'Failed to read memory file' };
      bumpAccess(meta);
      // Capture lazily and stop at the next `## ` heading. The prior greedy
      // `[\s\S]{0,500}` had no section boundary, so the common case (a short
      // summary) swallowed the FOLLOWING section's heading + body up to the
      // 500-char cap — `withExecutiveSummary` lays bodies out as
      // `## Executive Summary\n\n<summary>\n\n## <next>…`, so the leak was the
      // rule, not the edge case. That text is surfaced in the SessionStart
      // injected index, so every session paid tokens for it. The `\n*$` arm
      // terminates a body whose exec summary is the last (or only) section.
      // Legacy bodies with no header still fall back to slice(0,500); the cap
      // is re-applied after the match so a pathologically long summary section
      // stays bounded. Never drop the lookahead — the bleed returns silently.
      const execSummary = (
        body.match(/^## Executive Summary\n+([\s\S]*?)(?=\n##\s|\n*$)/m)?.[1] ?? body.slice(0, 500)
      ).slice(0, 500);
      return { key, title: meta.title, category: meta.category, tags: meta.tags, summary: execSummary.trim() };
    }
    // LRU-or-read via the shared helper (see vault-scan.ts readCachedOrFresh).
    // `onEmpty: 'reread'` preserves this site's truthy-`!content` policy: a cached
    // '' triggers a fresh fs read (the original behavior). bumpAccess runs only
    // on hit OR fresh-success (status: 'failed' means the read returned null —
    // vanished file, swapped symlink, parse error — and the prior code deferred
    // the bump in that case so a broken key can't inflate accessCount).
    const { status, content } = readCachedOrFresh(key, meta.filePath, 'reread');
    if (status === 'failed') return { key, error: 'Failed to read memory file' };
    bumpAccess(meta);
    return { ...meta, key, content };
  });
}

const PERIOD_DAYS = { today: 0, '7d': 6, '30d': 29 } as const;
type Period = keyof typeof PERIOD_DAYS;

function usageFor(period: Period): any {
  if (!telemetryEnabled()) return { period, disabled: true };
  const to = new Date();
  const from = new Date(to);
  from.setHours(0, 0, 0, 0);
  from.setDate(from.getDate() - PERIOD_DAYS[period]);
  const events = readEvents(from, to);
  const cache = events.filter((e) => e.tool === '_cache').reduce(
    (s, e) => ({ hits: s.hits + (e.cache?.hits ?? 0), misses: s.misses + (e.cache?.misses ?? 0) }),
    { hits: 0, misses: 0 },
  );
  return { period, ...aggregate(events.filter((e) => e.tool !== '_cache')), cache };
}

// `claude plugin update` makes a fresh version dir and never installs the
// optional vector deps there (install.sh is not re-run), so a machine that had
// vector search silently drops to TF-IDF. The npm-rebuild self-heal cannot help:
// there is no node_modules/better-sqlite3 to rebuild. The model cache in
// ~/.aide-memoire-ai/models is the signal that this machine chose vector search
// (a --no-vector install never creates it), so only then is "deps absent" a
// problem worth reporting. Recorded once per process.
let missingDepsRecorded = false;
const VECTOR_DEPS_INSTALL =
  "npm install --no-save --omit=dev @huggingface/transformers better-sqlite3 sqlite-vec";

export function missingDepsHint(): string | null {
  let used = false;
  try { used = readdirSync(MODELS_DIR).length > 0; } catch { used = false; }
  if (!used) return null;
  const hint =
    `vector search was used on this machine (model cache in ~/.aide-memoire-ai/models) but its ` +
    `optional dependencies are not installed in this plugin version's dir, as after ` +
    `'claude plugin update'. The server installs them on start unless config.json sets ` +
    `autoInstallVectorDeps: false; if this persists, run '${VECTOR_DEPS_INSTALL}' in the plugin dir ` +
    `(or './install.sh --complete'), then restart. TF-IDF search still works.`;
  if (!missingDepsRecorded) {
    missingDepsRecorded = true;
    recordError(`vectorStore: ${hint}`);
  }
  return hint;
}

export function __testsResetMissingDepsHint(): void {
  missingDepsRecorded = false;
}

async function vectorReport(): Promise<any> {
  const depsPresent = await depsInstalled();
  const enabled = isVectorAvailable() || depsPresent;
  let stored: { model: string; dim: number | null } | null = null;
  try { stored = await getVecMeta(VECTORS_DB); } catch { stored = null; }
  const hint = depsPresent ? null : missingDepsHint();
  return {
    enabled,
    depsPresent,
    model: embeddingModel(),
    storedModel: stored?.model ?? null,
    dim: stored?.dim ?? null,
    ...(hint ? { hint } : {}),
  };
}

export async function getStats(args: any = {}): Promise<any> {
  const period: Period = args?.period in PERIOD_DAYS ? args.period : '7d';
  const byCategory: Record<string, number> = {};
  for (const m of Object.values(memIndex)) {
    byCategory[m.category] = (byCategory[m.category] ?? 0) + 1;
  }
  const perf = [...perfSamples].sort((a, b) => a - b);
  const pct = (p: number) => perf[Math.floor(perf.length * p)] ?? 0;
  // 3.8: report the vector index's actual state, not a single boolean. The old
  // `vectorSearchEnabled` answered only "is the pipeline loaded?" — it stayed
  // true after a model change while every stored vector was now the wrong dim,
  // and gave no way to see WHICH model/dim the stored rows belong to. Surface
  // a structured block: `enabled` (vector search usable), `depsPresent` (the
  // optional deps are installed AND loadable — incl. the better-sqlite3 native
  // binding), `model`/`dim` — the live config model (what NEW embeds use) vs
  // the stored fingerprint (what EXISTING rows are, from vec_meta 3.7). A
  // model/dim mismatch between `model` and the stored fingerprint is the
  // dim-correctness bug class 3.1/3.2 guard against — making it visible turns a
  // silent degrade into a diagnosable state.
  //
  // `depsPresent` is the depsInstalled() probe (are @huggingface/transformers,
  // sqlite-vec, and the better-sqlite3 native binding all loadable), NOT the old
  // isVectorAvailable() ("has the HF pipeline lazy-loaded yet"). The old wiring
  // reported `depsPresent: false` on every fresh session until something
  // triggered embed() — vector search looked disabled when it was merely idle.
  // `enabled` is "usable now": either the pipeline already loaded, OR the deps
  // are present (the lazy load will succeed on first use). So a fresh session
  // with deps installed reports `enabled: true` (vector search defaults to on),
  // while a truly broken env (missing better-sqlite3 binding — the post-
  // `claude plugin update` source-only footgun) honestly reports `false`.
  const vector = await vectorReport();
  return {
    total: Object.keys(memIndex).length,
    byCategory,
    cache: contentCache.stats(),
    performance: { samples: perf.length, p50: pct(0.5), p95: pct(0.95), p99: pct(0.99) },
    usage: usageFor(period),
    // accessCount moves only on get_memories_by_keys and recall_memory(full=true), not on
    // search_index or a metadata-only recall. So this counts memories never fetched, not never seen.
    neverFetched: Object.values(memIndex).filter((m) => !m.accessCount).length,
    largest: Object.values(memIndex)
      .sort((a, b) => (b.tokenEstimate ?? 0) - (a.tokenEstimate ?? 0))
      .slice(0, 5)
      .map((m) => ({ key: m.key, tokens: m.tokenEstimate ?? 0 })),
    oversized: Object.values(memIndex).filter((m) => (m.tokenEstimate ?? 0) > largeMemoryTokens()).length,
    // 7.1 (REVIEW 7.3): redact absolute vault/HOME paths before surfacing to an
    // MCP client — a teammate calling get_stats must not read another user's
    // $HOME or vault root out of an error message. The in-memory `errors` array
    // (and any stderr log) keeps the full path; only this MCP-exposed view is
    // redacted via redactPaths (paths.ts).
    recentErrors: errors.slice(-10).map(e => ({ time: e.time, msg: redactPaths(e.msg) })),
    vector,
    // Back-compat alias: callers/tests that read the old boolean still get it.
    vectorSearchEnabled: vector.enabled,
  };
}

export function getTimeline(args: any): any {
  const { since, before, category } = args;
  const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(Number(args.limit)))) || 50;
  const offset = Math.max(0, Math.min(MAX_PAGE_OFFSET, Math.floor(Number(args.offset)))) || 0;
  // Default the lower bound to the epoch so a timeline with no `since` still
  // excludes entries lacking a valid `updated`: inDateWindow returns false for a
  // missing `updated` whenever a lower bound is present (and `cutoff` is never
  // null here), matching the prior `new Date(m.updated) >= new Date(0)` behavior.
  // `upper` is the symmetric exclusive upper bound; combine for a date-range window.
  const cutoff = since ? toCutoff(since) : new Date(0);
  const upper = before ? toCutoff(before) : null;
  const filtered = sortByUpdatedDesc(
    Object.values(memIndex)
      .filter(m => inDateWindow(m.updated, cutoff, upper) && (!category || m.category === category))
  );
  const total = filtered.length;
  const items = filtered
    .slice(offset, offset + limit)
    .map(m => ({ key: m.key, title: m.title, category: m.category, tags: m.tags, updated: m.updated }));
  return { items, total, hasMore: offset + limit < total };
}

export function getRelatedMemories(args: any): any {
  const { key, includeContent = false } = args;
  if (typeof key !== 'string' || isReservedKey(key)) {
    throw new Error(`Invalid key "${key}": reserved key segment or not a string.`);
  }
  // Coerce + clamp limit (mirrors listMemories above): MCP does not enforce
  // the inputSchema, so a negative/NaN/huge limit must not produce a wrong slice.
  const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(Number(args.limit)))) || 10;
  const source = memIndex[key];
  if (!source) throw new Error(`Memory not found: ${key}`);

  const srcTags = new Set(source.tags);
  return Object.values(memIndex)
    .filter(m => m.key !== key)
    .map(m => {
      // Dedupe m.tags before Jaccard: the union/intersection cardinalities must be
      // over SETS, but `srcTags` is a Set and `m.tags` is an Array — a tag repeated
      // in m.tags would inflate the denominator (union) without adding to the
      // intersection, deflating the score. Normalize both sides.
      const mTags = new Set(m.tags);
      let shared = 0;
      for (const t of mTags) if (srcTags.has(t)) shared++;
      // Jaccard similarity on TAGS with a same-category boost. A memory with no
      // shared tags is not "related" — the same-category boost must amplify an
      // existing tag overlap, not manufacture a relation from nothing. Without
      // this guard, every same-category memory with disjoint tags leaks in at
      // score 0.2 (0 Jaccard + 0.2 boost).
      // Shared architecture elements (spec-driven `elements` field) relate two
      // memories on their own, and add up to 0.3 on top of a tag overlap.
      const els = sharedElements(source.elements, m.elements);
      if (shared === 0 && els.shared === 0) return null;
      const elementBoost = els.shared ? 0.3 * (els.shared / els.union) : 0;
      const categoryBoost = m.category === source.category ? 0.2 : 0;
      const jaccard = shared ? shared / (srcTags.size + mTags.size - shared) : 0;
      return { key: m.key, title: m.title, category: m.category, tags: m.tags, score: jaccard + categoryBoost + elementBoost };
    })
    .filter((m): m is NonNullable<typeof m> => m !== null)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(m => {
      // `includeContent` is advertised in the schema but was previously
      // ignored — callers that opted in got the same payload as default. Honor
      // it now: read through the LRU first (mirrors recall_memory's full path)
      // and fall back to a one-shot fs read. Do NOT bump accessCount / lastAccessed
      // here — get_related_memories is a discovery query, not a "read"; an entry
      // surfaced as related-but-never-read should still decay (mirrors the
      // recall_memory(full=false) policy in recall.ts).
      if (!includeContent) return m;
      const meta = memIndex[m.key];
      if (!meta) return m;
      // LRU-or-read via the shared helper (vault-scan.ts readCachedOrFresh).
      // Default `onEmpty: 'hit'` preserves this site's strict-`=== undefined`
      // policy: a cached '' is a HIT and is NOT re-read (intentional difference
      // from recall_memory / get_memories_by_keys, which re-read a cached empty).
      // No access bump regardless of status — this is a discovery query.
      const { status, content } = readCachedOrFresh(m.key, meta.filePath);
      if (status === 'failed') return { ...m, error: 'Failed to read memory file' };
      return { ...m, content };
    });
}

export function pruneMemories(args: any): any {
  const rawThreshold = Number(args.threshold);
  // Clamp threshold to a finite [0, 1] number; NaN/negative values produce confusing
  // candidate sets, and values above 1 never match a valid retention strength.
  const threshold = Number.isFinite(rawThreshold) ? Math.max(0, Math.min(1, rawThreshold)) : 0.1;
  // Coerce + clamp limit (mirrors listMemories above): MCP does not enforce the
  // inputSchema, so a negative/NaN/huge limit must not produce a wrong slice.
  const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(Number(args.limit)))) || 20;
  return Object.values(memIndex)
    .map(m => ({
      key: m.key, title: m.title, category: m.category,
      retentionStrength: computeRetentionStrength(
        m.importanceScore,
        daysSince(m.lastAccessed || m.updated),
        m.accessCount,
        m.confirmations,
        m.flags,
      ),
      lastAccessed: m.lastAccessed, importanceScore: m.importanceScore,
      tags: m.tags,
    }))
    // Exclude immortal memories BEFORE the retention filter so they never count
    // toward `limit` either. The `no-prune` tag is an explicit per-memory opt-in
    // (e.g. an ADR); the `decisions` category is intentionally NOT auto-protected
    // — not every decision is immortal. See NO_PRUNE_TAG in paths.ts.
    .filter(m => !m.tags.includes(NO_PRUNE_TAG))
    .filter(m => m.retentionStrength < threshold)
    .sort((a, b) => a.retentionStrength - b.retentionStrength)
    .slice(0, limit);
}
// ─── Registration (Phase 6.1-6.3: schema co-located with handler) ──────────────
const listMemoriesSchema = {
  category: z.string().optional(),
  tag: z.string().optional(),
  limit: z.number().default(50),
  offset: z.number().default(0).describe('Skip the first N results (for pagination; combine with limit).'),
};

const getMemoriesByKeysSchema = {
  keys: z.array(z.string()),
  summary: z.boolean().default(false),
};

const getStatsSchema = {
  period: z.enum(['today', '7d', '30d']).default('7d').describe('Window for persisted usage statistics.'),
};

const getTimelineSchema = {
  since: z.string().optional().describe('Relative or ISO date. Lower bound on updated.'),
  before: z.string().optional().describe('Relative or ISO date. Upper bound on updated (exclusive); combine with since for a date range.'),
  limit: z.number().default(50),
  offset: z.number().default(0).describe('Skip the first N results (for pagination; combine with limit).'),
  category: z.string().optional(),
};

const getRelatedMemoriesSchema = {
  key: z.string(),
  limit: z.number().default(10),
  includeContent: z.boolean().default(false),
};

const pruneMemoriesSchema = {
  threshold: z.number().default(0.1),
  limit: z.number().default(20),
};

export function register(server: McpServer) {
  server.registerTool(
    'list_memories',
    {
      annotations: TOOL_ANNOTATIONS.list_memories,
      description: 'Metadata-only listing with optional category/tag filter.',
      inputSchema: listMemoriesSchema,
    },
    wrapHandler('list_memories', listMemories),
  );
  server.registerTool(
    'get_memories_by_keys',
    {
      annotations: TOOL_ANNOTATIONS.get_memories_by_keys,
      description: 'Batch fetch by keys. Use summary=true for executive summary only (~500 chars).',
      inputSchema: getMemoriesByKeysSchema,
    },
    wrapHandler('get_memories_by_keys', getMemoriesByKeys),
  );
  server.registerTool(
    'get_stats',
    {
      annotations: TOOL_ANNOTATIONS.get_stats,
      description: 'Total memories, by-category breakdown, cache stats, performance percentiles, and persisted usage (calls, tokens returned, latency, search precision) for a period.',
      inputSchema: getStatsSchema,
    },
    wrapHandler('get_stats', getStats),
  );
  server.registerTool(
    'get_timeline',
    {
      annotations: TOOL_ANNOTATIONS.get_timeline,
      description: 'Chronological view with date grouping and optional filtering.',
      inputSchema: getTimelineSchema,
    },
    wrapHandler('get_timeline', getTimeline),
  );
  server.registerTool(
    'get_related_memories',
    {
      annotations: TOOL_ANNOTATIONS.get_related_memories,
      description: 'Jaccard similarity on tags with same-category boost.',
      inputSchema: getRelatedMemoriesSchema,
    },
    wrapHandler('get_related_memories', getRelatedMemories),
  );
  server.registerTool(
    'prune_memories',
    {
      annotations: TOOL_ANNOTATIONS.prune_memories,
      description: 'List low-retention candidates using Ebbinghaus model. Does NOT auto-delete. Excludes memories tagged "no-prune" (immortal, e.g. ADRs).',
      inputSchema: pruneMemoriesSchema,
    },
    wrapHandler('prune_memories', pruneMemories),
  );
}
