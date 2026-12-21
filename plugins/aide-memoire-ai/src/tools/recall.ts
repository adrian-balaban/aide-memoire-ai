// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { VECTORS_DB } from '../paths.js';
import { tfidfSearch } from '../tfidf.js';
import { toCutoff, inDateWindow } from '../dates.js';
import { memIndex, recordError } from '../state.js';
import { bumpAccess } from '../persistence.js';
import { embed } from '../embeddings.js';
import { searchVector } from '../vectorStore.js';
import { reciprocalRankFusion } from '../rrf.js';
import { readCachedOrFresh } from '../vault-scan.js';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { wrapHandler, TOOL_ANNOTATIONS } from './registry.js';
import { elementsArg, memoryMatches } from '../spec/elements.js';

// Pagination bounds (mirrors query.ts): MCP does not enforce the tool's
// inputSchema, so a buggy/malicious caller can pass a huge/negative/NaN limit.
// `.slice(0, -1)` would drop the last result and `.slice(0, NaN)` yields an
// empty array. Coerce + clamp at the query boundary; safe default when absent.
const MAX_PAGE_LIMIT = 1000;

export async function recallMemory(args: any): Promise<any> {
  const { full = false, since, before, excludeJournal = true, hybrid = true } = args;
  // Coerce `query` to a string at the boundary: a non-string value would otherwise
  // reach tokenize() and throw inside text.toLowerCase(). Default to empty string
  // (returns no results) rather than throwing.
  const query = String(args.query ?? '');
  const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(Number(args.limit)))) || 10;
  // Clamp minScore to a finite number; NaN silently disables the floor and
  // negative values keep every result. Default 0 = no filtering.
  const rawMinScore = Number(args.minScore);
  const minScore = Number.isFinite(rawMinScore) ? Math.max(0, rawMinScore) : 0;
  const tfidfResults = tfidfSearch(query, excludeJournal);

  // Optional hybrid path: fuse the TF-IDF rank (already decay-weighted by Ebbinghaus
  // inside tfidfSearch) with vector nearest-neighbour rank via Reciprocal Rank Fusion.
  // Falls back to TF-IDF only when embeddings are unavailable or the query fails to embed.
  let ranked: Array<{ key: string; score: number }>;
  // Always attempt the vector path when hybrid is requested; embed() returns null
  // (and stays a cheap cached no-op) when the optional deps are absent, so this
  // both triggers the lazy load on first use and degrades to TF-IDF gracefully.
  if (hybrid) {
    try {
      const qvec = await embed(query);
      if (qvec) {
        const vecResults = await searchVector(VECTORS_DB, qvec, 50);
        // 3.6: when the vector path returns nothing (cold store, dim mismatch,
        // optional deps absent), fusing TF-IDF with an empty list is wasted work
        // AND changes the scores: RRF still adds 1/(60+rank_tf) to every TF-IDF
        // hit, rescaling them onto the tiny fused scale — so a caller's minScore
        // tuned for raw TF-IDF silently drops everything. Skip the fusion entirely
        // and keep the TF-IDF ranking (and its score scale) when vectors
        // contribute nothing.
        if (vecResults.length > 0) {
          const fused = reciprocalRankFusion([tfidfResults, vecResults]);
          // RRF returns a Map keyed by first-seen order (TF-IDF rank), NOT by fused
          // score — sort by score desc before slicing so the top-N reflect the
          // fused ranking rather than the TF-IDF insertion order.
          ranked = [...fused.entries()].map(([key, score]) => ({ key, score }))
            .sort((a, b) => b.score - a.score);
        } else {
          ranked = tfidfResults;
        }
      } else {
        ranked = tfidfResults;
      }
    } catch (e) {
      // Every other write-path catch in the plugin routes through the bounded
      // error sink (state.ts recordError, surfaced via get_stats.recentErrors);
      // this read-path catch is the outlier. A recurring vector failure (corrupt
      // vectors.db, an optional dep that loaded once then broke) would otherwise
      // be invisible — the only signal "hybrid quietly degraded to TF-IDF". Log
      // it, then fall back to the TF-IDF ranking so the query still answers.
      recordError(`recall_memory hybrid: ${e instanceof Error ? e.message : String(e)}`);
      ranked = tfidfResults;
    }
  } else {
    ranked = tfidfResults;
  }

  // Hybrid fusion can surface journal entries via the vector ranking even when
  // excludeJournal=true: tfidfSearch excluded them, but searchVector does not, so
  // the fused list may contain journal keys. Re-apply the journal filter before
  // date/limit narrowing so recall_memory(hybrid=true, excludeJournal=true) does
  // not leak journal entries. (No-op for the TF-IDF-only and excludeJournal=false
  // paths: the former is already filtered, the latter opts in to journal.)
  if (excludeJournal) {
    ranked = ranked.filter(r => memIndex[r.key]?.category !== 'journal');
  }

  // Date filters silently exclude memories with a missing/Invalid `updated` —
  // mirrors `search_index` / `get_timeline` (see CLAUDE.md "Key Gotchas"). inDateWindow resolves
  // the cutoffs ONCE (toCutoff throws on a bad bound, same throw point as the old
  // per-block calls) and applies the [since, before) window in a single pass; a
  // missing `updated` returns false (the drop is the safest fallback for
  // externally-authored files that predate the field). The `if (lower || upper)`
  // guard preserves the no-filter behavior: when neither bound is given the old
  // code skipped both blocks and kept every entry, so we skip the filter too
  // (keeping memories that lack `updated`, which a window check would drop).
  const lower = since ? toCutoff(since) : null;
  const upper = before ? toCutoff(before) : null;
  if (lower || upper) {
    ranked = ranked.filter(r => inDateWindow(memIndex[r.key]?.updated, lower, upper));
  }

  // Minimum-score floor (mirrors danilop/claude-total-recall's `threshold`):
  // drop results whose (fused or TF-IDF) score is below this. Default 0 = no
  // filtering, byte-identical to prior behavior. NOTE scores are NOT comparable
  // across hybrid modes — RRF-fused scores are tiny (~1/(60+rank)) while raw
  // TF-IDF scores are larger; tune minScore for the mode you call with, or pass
  // hybrid=false for a predictable TF-IDF threshold scale.
  if (minScore > 0) {
    ranked = ranked.filter(r => r.score >= minScore);
  }

  // Spec-driven `elements` filter (only advertised when specDriven is on).
  const wanted = elementsArg(args.elements);
  if (wanted.length) ranked = ranked.filter(r => memoryMatches(memIndex[r.key], wanted));

  ranked = ranked.slice(0, limit);

  return ranked.map(r => {
    const meta = memIndex[r.key];
    if (!meta) return null;
    if (full) {
      // Only a real content retrieval counts as an "access" that resets the
      // Ebbinghaus decay clock (lastAccessed) and bumps accessCount. A
      // metadata-only recall must NOT — otherwise every lightweight search
      // refreshes lastAccessed, memories never decay, and prune_memories can
      // never nominate the rarely-read ones it's meant to surface.
      bumpAccess(meta);
      // LRU-or-read via the shared helper (vault-scan.ts readCachedOrFresh).
      // `onEmpty: 'reread'` preserves this site's truthy-`!content` policy: a
      // cached '' triggers a fresh fs read (the original behavior). The access
      // bump above is UNCONDITIONAL — even on a `failed` read the caller asked
      // for full content; the bump credits the intent. (Distinct from
      // get_memories_by_keys, which defers the bump until after a successful read.)
      const { content } = readCachedOrFresh(r.key, meta.filePath, 'reread');
      return { ...meta, content, score: r.score };
    }
    return { ...meta, score: r.score };
  }).filter(Boolean);
}

export function searchIndex(args: any): any {
  const { since, before, minScore = 0, excludeJournal = true, category } = args;
  // Coerce `query` to a string at the boundary: a non-string value would otherwise
  // reach tokenize() and throw inside text.toLowerCase(). Default to empty string
  // (returns no results) rather than throwing.
  const query = String(args.query ?? '');
  // Coerce `tags` at the boundary (mirrors get_memories_by_keys' keys coercion):
  // MCP does not enforce the inputSchema, so a caller can pass `tags: "org"` as
  // a scalar — `filterTags?.length` is truthy for a non-empty string and the
  // `.every` below then throws "filterTags.every is not a function", failing
  // the whole search. Wrap a scalar string; drop any other shape.
  const filterTags: string[] = Array.isArray(args.tags)
    ? args.tags
    : typeof args.tags === 'string' ? [args.tags] : [];
  const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(Number(args.limit)))) || 20;
  let results = tfidfSearch(query, excludeJournal);

  // Same single-pass date window as recall_memory above (see the comment there):
  // resolve the bounds once, apply the [since, before) window via inDateWindow,
  // and skip the filter entirely when neither bound is given (keeps entries
  // that lack `updated`, which a window check would silently drop).
  const lower = since ? toCutoff(since) : null;
  const upper = before ? toCutoff(before) : null;
  if (lower || upper) {
    results = results.filter(r => inDateWindow(memIndex[r.key]?.updated, lower, upper));
  }
  if (category) results = results.filter(r => memIndex[r.key]?.category === category);
  if (filterTags.length) results = results.filter(r => filterTags.every((t: string) => (memIndex[r.key]?.tags ?? []).includes(t)));

  // Minimum-score floor (mirrors danilop/claude-total-recall's `threshold`).
  // Default 0 = no filtering (current behavior). search_index is TF-IDF-only,
  // so scores are on the raw TF-IDF scale (no RRF rescale caveat here).
  if (minScore > 0) results = results.filter(r => r.score >= minScore);
  const wanted = elementsArg(args.elements);
  if (wanted.length) results = results.filter(r => memoryMatches(memIndex[r.key], wanted));

  return results.slice(0, limit).map(r => {
    const m = memIndex[r.key];
    return m
      ? { key: r.key, title: m.title, category: m.category, tags: m.tags, updated: m.updated, score: r.score, preview: m.contentPreview, estimatedTokens: m.tokenEstimate }
      : null;
  }).filter(Boolean);
}
// ─── Registration (Phase 6.1-6.3: schema co-located with handler) ──────────────
const recallMemorySchema = {
  query: z.string(),
  full: z.boolean().default(false),
  since: z.string().optional().describe('Relative (7d, 2w, 1m) or ISO date. Lower bound on updated.'),
  before: z.string().optional().describe('Relative (7d, 2w, 1m) or ISO date. Upper bound on updated (exclusive); combine with since for a date range.'),
  minScore: z.number().default(0).describe('Minimum score; drop results below this. Default 0 = no filtering. Scores are NOT comparable across hybrid modes (RRF-fused scores are tiny; use hybrid=false for predictable TF-IDF thresholds).'),
  limit: z.number().default(10),
  excludeJournal: z.boolean().default(true),
  hybrid: z.boolean().default(true).describe('Fuse TF-IDF with vector search (RRF) when available.'),
};

const searchIndexSchema = {
  query: z.string(),
  limit: z.number().default(20),
  since: z.string().optional().describe('Relative or ISO date. Lower bound on updated.'),
  before: z.string().optional().describe('Relative or ISO date. Upper bound on updated (exclusive); combine with since for a date range.'),
  minScore: z.number().default(0).describe('Minimum TF-IDF score; drop results below this. Default 0 = no filtering.'),
  excludeJournal: z.boolean().default(true).describe('Drop journal entries (auto-appended daily logs). Default true.'),
  category: z.string().optional(),
  tags: z.array(z.string()).optional(),
};

// specFields: advertise the `elements` filter (specDriven.enabled); see store.ts.
export function register(server: McpServer, specFields = false) {
  const elements = { elements: z.array(z.string()).optional().describe('Only memories linked to one of these architecture elements (e.g. "adl:org-vault", "assert:TR-S2", "REQ-7"); a parent such as "adl:testing" also matches its children.') };
  server.registerTool(
    'recall_memory',
    {
      annotations: TOOL_ANNOTATIONS.recall_memory,
      description: 'Full-text TF-IDF search with Ebbinghaus decay. Fuses with vector search via Reciprocal Rank Fusion when the optional embedding deps are installed (set hybrid=false to force TF-IDF only).',
      inputSchema: specFields ? { ...recallMemorySchema, ...elements } : recallMemorySchema,
    },
    wrapHandler('recall_memory', recallMemory),
  );
  server.registerTool(
    'search_index',
    {
      annotations: TOOL_ANNOTATIONS.search_index,
      description: 'Lightweight metadata-only search (no file reads). Returns key, title, preview, score.',
      inputSchema: specFields ? { ...searchIndexSchema, ...elements } : searchIndexSchema,
    },
    wrapHandler('search_index', searchIndex),
  );
}
