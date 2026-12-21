// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveDataDir } from '../scripts/data-dir.mjs';

// ─── Paths ───────────────────────────────────────────────────────────────────

// process.env.HOME first: os.homedir() reads the OS-level environment, which a
// worker thread's process.env assignment does NOT reach. Tests redirect HOME this
// way, and Stryker's vitest runner forces pool:'threads' — with os.homedir() alone
// that redirect was ignored and the suite's rmSync(PERSONAL_VAULT) wiped the real
// ~/.aide-memoire-ai (2026-10-27). os.homedir() stays the fallback (unset HOME, Windows).
export const HOME = process.env.HOME || os.homedir();
// The data dir: ~/.aide-memoire-ai, or the legacy ~/.total-recall moved there on first
// use after the 3.0 upgrade (scripts/data-dir.mjs holds the rule, shared with hooks).
// DATA_DIR.state is 'conflict' or 'error' when the move could not happen.
export const DATA_DIR = resolveDataDir(HOME, process.env);
export const AIDE_MEMOIRE_AI_DIR = DATA_DIR.dir;
export const CONFIG_PATH = path.join(AIDE_MEMOIRE_AI_DIR, 'config.json');

export interface AideMemoireAiConfig {
  personalVault?: string;
  orgVault?: string;
  orgRepo?: string;
  allowedEmailDomains?: string[];
  embeddingModel?: string;
  enableMultilingualSearch?: boolean;
  // How the org part of the injected index is exposed: 'index' (default) | 'titles' | 'off'.
  orgInjection?: string;
  // Who pushes org memories: 'hook' (default, the PostToolUse hook) or 'server' (this MCP server).
  orgSync?: string;
  // Cap on the memories listed in the injected index (default 300, 0 = no cap). The rest stay
  // reachable through search_index / recall_memory.
  indexMaxEntries?: number;
  // Max characters of the rendered index; 0 = unlimited (default 7000)
  indexCharBudget?: number;
  // compact = "- key" (default); full = "- key: title [tags] (category)"
  indexLineFormat?: 'compact' | 'full';
  // Warn when a stored memory is larger than this many tokens (default 4000)
  largeMemoryTokens?: number;
  // false disables persisted tool-call telemetry in ~/.aide-memoire-ai/telemetry (default true)
  telemetry?: boolean;
  // false stops the server from installing missing vector deps on boot (default true;
  // install.sh --no-vector writes false)
  autoInstallVectorDeps?: boolean;
  // Spec-driven features; parsed by spec/config.ts (parseSpecConfig).
  specDriven?: unknown;
}

// Cache the parsed config by mtime. loadConfig() is a hot path — embeddings.ts
// calls it on every embed (3 sites) and tfidf.ts on every search (the multilingual
// toggle) — so the uncached version did an existsSync + readFileSync + JSON.parse
// per call. mtimeMs (nanosecond precision on Linux/macOS) keys the cache: an edit to
// config.json changes its mtime → the next loadConfig re-reads, so a runtime toggle
// of enableMultilingualSearch is picked up without a restart (tfidf.ts reads
// loadConfig() per search). NOTE: vault paths personalVault/orgVault are resolved
// ONCE at module load into the PERSONAL_VAULT/ORG_VAULT consts below, so changing
// those needs a restart — the cached loadConfig() re-read is moot for them. statSync replaces the existsSync+read
// pair (one syscall on a cache hit instead of two); ENOENT (no config / cold
// start) resets the cache and returns {}. A parse error also resets, so a later
// valid write re-reads. No test toggles config in-process within a sub-second
// same-mtime window (index.test.ts writes/removes config.json once per setup,
// each advancing mtime), so the cache is test-safe.
// The embedding model used when config.json sets none. Multilingual since 1.6.8:
// all-MiniLM-L6-v2 (the earlier default, 87 MB) only matched English reliably,
// while this one (449 MB, same 384 dimensions, mean pooling) ranks a question in
// 50+ languages against memories written in any of them. Single source for
// embeddings.ts (what new vectors use), vectorStore.ts (the vec_meta fingerprint)
// and get_stats, so the three can never name different defaults.
export const DEFAULT_EMBEDDING_MODEL = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2';

export function embeddingModel(): string {
  return loadConfig().embeddingModel || DEFAULT_EMBEDDING_MODEL;
}

let cachedConfig: AideMemoireAiConfig | null = null;
let cachedMtime = -1;

export function loadConfig(): AideMemoireAiConfig {
  let mtime: number;
  try {
    mtime = fs.statSync(CONFIG_PATH).mtimeMs;
  } catch {
    cachedConfig = null;
    cachedMtime = -1;
    return {};
  }
  if (cachedConfig !== null && mtime === cachedMtime) return cachedConfig;
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    cachedConfig = parsed;
    cachedMtime = mtime;
    return parsed;
  } catch {
    cachedConfig = null;
    cachedMtime = -1;
    return {};
  }
}

const config = loadConfig();

export const PERSONAL_VAULT = config.personalVault 
  ? path.resolve(config.personalVault.replace(/^~(?=\/|$)/, HOME))
  : path.join(AIDE_MEMOIRE_AI_DIR, 'personal-vault');

export const ORG_VAULT = config.orgVault
  ? path.resolve(config.orgVault.replace(/^~(?=\/|$)/, HOME))
  : path.join(AIDE_MEMOIRE_AI_DIR, 'org', 'org-vault');

export const VECTORS_DB = path.join(PERSONAL_VAULT, 'vectors.db');
export const INDEX_PATH = path.join(AIDE_MEMOIRE_AI_DIR, 'index.json');
export const INVERTED_INDEX_PATH = path.join(AIDE_MEMOIRE_AI_DIR, 'invertedIndex.json');
export function largeMemoryTokens(): number {
  const v = loadConfig().largeMemoryTokens;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 4000;
}

// Embedding model cache, shared by every plugin version dir (no re-download on update).
export const MODELS_DIR = path.join(AIDE_MEMOIRE_AI_DIR, 'models');
export const TELEMETRY_DIR =path.join(AIDE_MEMOIRE_AI_DIR, 'telemetry');
export const INDEX_CACHE_PATH = path.join(AIDE_MEMOIRE_AI_DIR, '.index-cache.txt');
export const RECONCILE_REQUEST_FLAG = path.join(AIDE_MEMOIRE_AI_DIR, '.reconcile-requested');

export const EXCLUDED_DIRS = new Set([
  'projects', 'templates', '.obsidian', 'reference-docs', 'in-progress', 'completed',
  // Graphiti "supersede, don't overwrite" archive (Tech Radar vol.34 #45): on a
  // store_memory(force=true) overwrite, the prior body is archived here. The
  // archive is a provenance sidecar — never re-indexed — so the superseded fact
  // stays recoverable ("what did I believe and when") without polluting search.
  '.superseded',
]);

// 7.1 (REVIEW 7.3): redact absolute vault/HOME paths from strings surfaced to MCP
// clients (get_stats.recentErrors). recordError keeps the FULL path in the
// in-memory `errors` array for stderr diagnostics; only the MCP-exposed view is
// redacted, so a teammate calling get_stats can't read another user's $HOME or
// vault root out of an error message. Order matters: replace the longest/most-
// specific path first (PERSONAL_VAULT, then ORG_VAULT, then HOME) so a vault
// nested under HOME collapses to `<personal-vault>/...` before HOME is touched,
// instead of leaving a partial `~/.aide-memoire-ai/personal-vault` fragment. A
// missing/empty path is skipped (split on '' would shred the string). The
// basename is used as the label so a redacted message still names which vault
// the path was in (personal-vault vs org-vault) — useful context, not PII.
const REDACT_PAIRS: Array<[string, string]> = [];
for (const p of [PERSONAL_VAULT, ORG_VAULT, HOME]) {
  if (p) REDACT_PAIRS.push([p, p === HOME ? '~' : `<${path.basename(p)}>`]);
}
export function redactPaths(msg: string): string {
  let out = String(msg);
  for (const [p, label] of REDACT_PAIRS) out = out.split(p).join(label);
  return out;
}
export const DEFAULT_CATEGORIES = [
  'architecture', 'decisions', 'troubleshooting', 'meetings', 'knowledge', 'journal',
];

// Opt-in immortality tag. A memory carrying this tag is:
//  - excluded from `prune_memories` candidates (query.ts), and
//  - refused by `delete_memory` unless `force=true` is passed (mutate.ts).
// Tag-only by design: the `decisions` category is NOT auto-protected, because not
// every decision is immortal — immortality is an explicit per-memory opt-in (e.g.
// an ADR you never want pruned or removed). Single-sourced here so the two tools
// agree on the literal string.
export const NO_PRUNE_TAG = 'no-prune';

export function ensureDir(p: string) {
  fs.mkdirSync(p, { recursive: true });
}