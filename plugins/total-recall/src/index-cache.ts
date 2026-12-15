// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import * as fs from 'fs';
import * as path from 'path';
import { parseFrontmatter } from './frontmatter.js';
import { atomicWrite } from './atomic-write.js';
import { listVaultFiles, keyUnder, categoryUnder, isReservedKey } from './vault-walk.js';
import { INDEX_CACHE_PATH, NO_PRUNE_TAG, loadConfig } from './paths.js';

// The text injected at SessionStart (`.index-cache.txt`): a count line, then one line per
// memory. Its single writer is the build-index-cache bundle ([TR-W8]); the server renders
// the same text from memory for hosts that run no hooks (total-recall://index).
// May import only paths, the vault walk, frontmatter and atomic-write — never state,
// vectorStore, embeddings or persistence ([TR-S14]).

export interface CacheEntry {
  key: string;
  title: string;
  tags: string[];
  category: string;
  importance?: number;   // importanceScore (default 0.5): ranks entries when the cap applies
  updated?: string;      // ISO time: the tie-breaker, newest first
}

const DEFAULT_MAX_ENTRIES = 300;
// Claude Code replaces hook context above 10,000 chars with a ~2 KB preview (Task 0, step 3).
// The index shares that limit with the retrieval instructions (~1.2 KB) and the optional
// architecture summary, so it gets 7,000 chars by default.
const DEFAULT_CHAR_BUDGET = 7000;
// Room kept for the "(N more memories are not listed …)" footer.
const FOOTER_RESERVE = 120;

export type IndexLineFormat = 'compact' | 'full';

export function maxIndexEntries(): number {
  const v = loadConfig().indexMaxEntries;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_MAX_ENTRIES;
}

export function indexCharBudget(): number {
  const v = loadConfig().indexCharBudget;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_CHAR_BUDGET;
}

export function indexLineFormat(): IndexLineFormat {
  return loadConfig().indexLineFormat === 'full' ? 'full' : 'compact';
}

const byKey = (a: CacheEntry, b: CacheEntry): number => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

// Priority order: no-prune first, then importance, then newest, then key (stable).
function ranked(entries: CacheEntry[]): CacheEntry[] {
  const rank = (e: CacheEntry): [number, number, string] =>
    [e.tags.includes(NO_PRUNE_TAG) ? 1 : 0, e.importance ?? 0.5, e.updated ?? ''];
  return [...entries].sort((a, b) => {
    const [pa, ia, ua] = rank(a), [pb, ib, ub] = rank(b);
    return pb - pa || ib - ia || (ua < ub ? 1 : ua > ub ? -1 : 0) || byKey(a, b);
  });
}

function renderLine(m: CacheEntry, format: IndexLineFormat): string {
  if (format === 'compact') return `- ${m.key}`;
  const tags = m.tags.slice(0, 3).join(', ') + (m.tags.length > 3 ? ', ...' : '');
  return `- ${m.key}: ${m.title.slice(0, 40)} [${tags}] (${m.category})`;
}

// Progressive context disclosure: the index is injected into every session, so its size must
// not grow with the vault, and it must stay under the host's hook-output limit. Entries are
// taken in priority order until either the count cap (`max`, 0 = none) or the character
// budget (`budget`, 0 = none) is reached. Lines are then sorted by key so the file is stable.
export function renderIndexCache(
  entries: CacheEntry[],
  max: number = maxIndexEntries(),
  budget: number = indexCharBudget(),
  format: IndexLineFormat = indexLineFormat(),
): string {
  const total = entries.length;
  const header = `${total}`;
  // Only rank if we're actually cutting entries; otherwise preserve the given order
  const willCut = (max > 0 && total > max) || (budget > 0 && total > 0);
  const candidates = willCut ? ranked(entries).slice(0, max) : entries;
  const kept: CacheEntry[] = [];
  // Account for header + newline + footer reserve in the budget
  let used = header.length + 1 + FOOTER_RESERVE; // +1 for the header's newline
  for (const e of candidates) {
    const cost = renderLine(e, format).length + 1; // +1 for the newline
    if (budget > 0 && used + cost > budget) break;
    kept.push(e);
    used += cost;
  }
  // Always sort kept entries by key for a stable output
  const lines = [header, ...kept.sort(byKey).map((m) => renderLine(m, format))];
  if (kept.length < total) {
    lines.push(`(${total - kept.length} more memories are not listed here: use search_index or recall_memory to find them)`);
  }
  return lines.join('\n');
}

// importanceScore and updated from the frontmatter, only when present and usable.
function rankFields(data: Record<string, unknown>): Pick<CacheEntry, 'importance' | 'updated'> {
  const out: Pick<CacheEntry, 'importance' | 'updated'> = {};
  const imp = data.importanceScore;
  if (imp !== undefined && Number.isFinite(Number(imp))) out.importance = Number(imp);
  if (data.updated !== undefined) out.updated = String(data.updated);
  return out;
}

// One vault's entries, sorted by key so the file is stable between runs. Titles and tags
// are coerced the way reconcileIndex coerces them, so a hand-edited or teammate-pushed
// `title: 2026` or `tags: foo` cannot crash the builder or differ from list_memories.
export function readCacheEntries(
  base: string,
  isOrg: boolean,
  onError: (message: string) => void = () => {},
): CacheEntry[] {
  const out: CacheEntry[] = [];
  for (const fp of listVaultFiles(base, isOrg, onError)) {
    const key = keyUnder(base, fp, isOrg);
    if (isReservedKey(key)) continue;
    try {
      if (fs.lstatSync(fp).isSymbolicLink()) continue;
      const { data } = parseFrontmatter(fs.readFileSync(fp, 'utf8'));
      out.push({
        key,
        title: String(data.title ?? path.basename(fp, '.md')),
        tags: Array.isArray(data.tags) ? data.tags.map(String) : [],
        category: categoryUnder(base, fp),
        ...rankFields(data),
      });
    } catch (e) {
      // A file that vanished or became unreadable between the walk and the read is
      // skipped; the rest of the vault is still indexed.
      onError(`index-cache read ${fp}: ${(e as Error).message}`);
    }
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export interface BuildResult {
  count: number;
  errors: string[];
}

// Walk both vaults, render, and write atomically. A failed write leaves the previous
// cache in place and is reported in `errors`; per-file read failures are reported too
// but do not stop the build.
export function buildIndexCache(
  personalVault: string,
  orgVault: string,
  cachePath: string = INDEX_CACHE_PATH,
): BuildResult {
  const errors: string[] = [];
  const onError = (m: string): void => { errors.push(m); };
  const entries = [
    ...readCacheEntries(personalVault, false, onError),
    ...readCacheEntries(orgVault, true, onError),
  ];
  atomicWrite(cachePath, renderIndexCache(entries) + '\n', onError);
  return { count: entries.length, errors };
}
