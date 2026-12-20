# Index budget + persisted telemetry — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make sure the SessionStart memory index reaches the model whole and cheaply. Keep per-tool usage (calls, latency, tokens returned, search precision) on disk so it survives restarts. Make "never accessed" and oversized memories visible and actionable.

**Architecture:** Three independent phases, each one PR.

- **A** changes the index cache rendering from a count cap to a character budget with a compact line format. It also adds a hard cap in the hook script.
- **B** adds a call observer to the tool registry and a new `src/telemetry.ts` that appends one JSONL line per tool call under `~/.total-recall/telemetry/`. `get_stats` aggregates those lines.
- **C** pins the `accessCount` semantics with tests and adds size warnings for large memories.

**Tech Stack:** TypeScript (ESM, Node ≥ 22), vitest, esbuild, bash hooks, archunit fitness tests (`src/__tests__/architecture/`), ADL files (`architecture/adl/`).

All paths below are relative to `plugins/total-recall/` unless they start with `~` or `backlog-and-plans/`.

**Run after every task, not only at the end:** `HOME=$(mktemp -d) npm test && npm run typecheck && npm run test:architecture-checks`. The architecture suite has ratchets ([TR-S12] file partition, [TR-Q9] complexity, [TR-Q10] duplicate lines) that a single new file or a longer function can trip.

## Review corrections (2026-12-15)

This plan was reviewed against the code before Phase A2. The corrections are already folded into the tasks below:

- **A1 is done** (`6f4ab5b`, plus a fix-up): the commit used `ranked(entries).slice(0, max)`, which lists nothing when `max = 0`; one test had been loosened until it no longer tested the ranking; the new test helper did not typecheck (`exactOptionalPropertyTypes`); the `[TR-C7]` resource test still expected the full line format.
- **A3** cut the context from the end. The end is the architecture summary and the org block, so the cut could drop `</org-memory-data>` ([TR-D12]). The cap now trims raw index lines *before* framing.
- **B1/B3**: `recall_memory` defaults to `full=false` (metadata only, no access bump), so it is not a fetch. Only `get_memories_by_keys` and `recall_memory(full=true)` count.
- **B2/B6**: `[TR-S18]` is taken (K1 partition); the new rule is `[TR-S19]`. `telemetry.ts` must not import from `tools/` ([TR-S2], type-only imports count). The component entry ships with `telemetry.ts` ([TR-S12]).
- **Real budget**: compact lines average 83.5 chars on the real vault (long slug keys), so 7,000 chars lists about 80 keys, not 100.

---

## Problems this plan solves (measured 2026-12-15 with `~/bin/total-recall stats`)

1. **The injected index never reaches the model whole.** `load-memory-index.sh` emits about 63 KB of `additionalContext` (300 of 381 memories, about 180 chars per line). Claude Code caps hook context output: anything over the cap is written to a file and replaced by a ~2 KB preview. Over the last 7 days, **49 of 49 injections were truncated**. About 670k tokens were generated and only about 28k reached the model. The "already in context, free" retrieval rule in the injected instructions is therefore false. `DEFAULT_MAX_ENTRIES = 300` assumed 30–40 tokens per line. The real figure is about 45–50, and a count cap is the wrong unit anyway: the host limit is in characters.
2. **Usage counters disappear with the process.** `get_stats.cache` and `get_stats.performance` live in `state.ts` and reset with every server process (one per session). The server records neither tokens returned per call nor whether a `search_index` result was used afterwards.
3. **Data quality signals are unclear.**
   - 345 of 381 memories show `accessCount = 0`. `search_index` is annotated READ and does not call `bumpAccess`. So "never accessed" really means "never fetched by `recall_memory` / `get_memories_by_keys`". That is unverified and undocumented.
   - Some memories are huge: `architecture/arch-index-ael` is about 62k tokens, and the `org/knowledge/apache-flink-2-3-docs-*` memories are 14–17k each. Fetching one with `summary=false` costs more than a whole session's index.

## File structure

| File | Phase | Responsibility |
|---|---|---|
| `src/paths.ts` | A, B, C | new config keys `indexCharBudget`, `indexLineFormat`, `telemetry`, `largeMemoryTokens` |
| `src/index-cache.ts` | A | budgeted rendering, compact line format |
| `hooks/scripts/load-memory-index.sh` | A | honest instructions, hard cap of `additionalContext` |
| `hooks/scripts/frame-org-index.mjs` + `src/host-context.ts` | A | `titles` mode tolerates compact lines (kept byte-identical) |
| `src/tools/registry.ts` | B | `setCallObserver`, which emits one `CallEvent` per call |
| `src/telemetry.ts` (new) | B | append and read JSONL events, aggregation, retention |
| `src/server.ts` | B | wire the observer to telemetry |
| `src/tools/query.ts` | B, C | `get_stats` gains `period`, `usage`, `searchPrecision`, `largest` |
| `src/tools/store.ts`, `src/tools/mutate.ts` | C | `warning` on oversized content |
| `architecture/adl/structure.adl` + `src/__tests__/architecture/*` | B | new component + fitness rule `[TR-S19]` |
| `README.md` (repo root), `INSTALL.md` | A, B, C | document the new config keys |
| `~/bin/total-recall` | D | read the telemetry files (personal script, outside the repo) |

## Phase 0 — Setup

### Task 0: Branch and baseline

- [ ] **Step 1: Branch from main** (the current branch `feat/ptc-1a-composite-tools` is unrelated)

```bash
cd ~/_/in-progress/total-recall
git switch main && git pull --ff-only
git switch -c feat/index-budget-and-telemetry
```

- [ ] **Step 2: Record the baseline**

```bash
cd plugins/total-recall
npm ci && npm run build
HOME=$(mktemp -d) npm test 2>&1 | tail -5          # expect: all green
wc -c ~/.total-recall/.index-cache.txt              # expect: ~55–60 KB today
total-recall stats --days 7 | sed -n 1,12p          # expect: "truncated to preview: N" with N == injections
```

- [ ] **Step 3: Confirm the host limit**

Look up the hook output cap in the Claude Code hooks reference (`claude-code-guide` agent, or <https://code.claude.com/docs> hooks page, section on `additionalContext`/output limits). Expected answer: **10,000 characters**. Above that, the output is saved to a file and replaced by a preview. (Observed on 2026-12-15: a 53.1 KB SessionStart output was saved to `tool-results/hook-…-additionalContext.txt` and replaced by a 2 KB preview.) If the documented number differs, use it as `HOOK_CONTEXT_LIMIT` in Task A3 and as the base for `DEFAULT_CHAR_BUDGET` in Task A1 (budget = limit − 3,000).

---

## Phase A — Index fits the host limit

### Task A1: Character budget and compact line format in `index-cache.ts` — DONE (`6f4ab5b` + fix-up)

**Files:**

- Modify: `src/paths.ts` (`TotalRecallConfig`, about line 31)
- Modify: `src/index-cache.ts:24-58`
- Test: `src/__tests__/index-cache.test.ts`

- [ ] **Step 1: Write the failing tests** (append to `src/__tests__/index-cache.test.ts`)

```ts
describe('renderIndexCache — character budget and compact format', () => {
  const mk = (i: number, extra: Partial<{ importance: number; tags: string[]; updated: string }> = {}) => ({
    key: `knowledge/memory-number-${String(i).padStart(4, '0')}`,
    title: `Title ${i}`,
    tags: extra.tags ?? ['a', 'b'],
    category: 'knowledge',
    importance: extra.importance,
    updated: extra.updated ?? `2026-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
  });

  it('compact format lists keys only', () => {
    const out = renderIndexCache([mk(1)], 0, 0, 'compact');
    expect(out).toBe('1\n- knowledge/memory-number-0001');
  });

  it('full format keeps the legacy line shape', () => {
    const out = renderIndexCache([mk(1)], 0, 0, 'full');
    expect(out).toBe('1\n- knowledge/memory-number-0001: Title 1 [a, b] (knowledge)');
  });

  it('never exceeds the character budget and says how many were left out', () => {
    const entries = Array.from({ length: 500 }, (_, i) => mk(i));
    const out = renderIndexCache(entries, 0, 2000, 'compact');
    expect(out.length).toBeLessThanOrEqual(2000);
    expect(out.split('\n')[0]).toBe('500');
    expect(out).toMatch(/\(\d+ more memories are not listed here: use search_index or recall_memory to find them\)$/);
  });

  it('spends the budget on no-prune, then importance, then newest', () => {
    const entries = [
      mk(1, { importance: 0.1 }),
      mk(2, { importance: 0.9 }),
      mk(3, { importance: 0.1, tags: ['no-prune'] }),
    ];
    // room for the header, the footer and exactly two lines
    const out = renderIndexCache(entries, 0, '3\n'.length + 2 * 33 + 120, 'compact');
    expect(out).toContain('memory-number-0003');
    expect(out).toContain('memory-number-0002');
    expect(out).not.toContain('memory-number-0001');
  });

  it('budget 0 means no character limit', () => {
    const entries = Array.from({ length: 50 }, (_, i) => mk(i));
    expect(renderIndexCache(entries, 0, 0, 'compact').split('\n')).toHaveLength(51);
  });

  it('lines stay sorted by key whatever the ranking', () => {
    const entries = [mk(3, { importance: 1 }), mk(1, { importance: 0.2 }), mk(2, { importance: 0.5 })];
    const lines = renderIndexCache(entries, 0, 0, 'compact').split('\n').slice(1);
    expect(lines).toEqual([...lines].sort());
  });
});
```

- [ ] **Step 2: Run them, expect failures**

Run: `HOME=$(mktemp -d) npx vitest run src/__tests__/index-cache.test.ts -t "character budget"`
Expected: FAIL (compact format and budget arguments do not exist; the output has the `: Title` suffix).

- [ ] **Step 3: Add the config keys to `src/paths.ts`** (inside `TotalRecallConfig`, next to `indexMaxEntries?: number;`)

```ts
  indexCharBudget?: number;              // max chars of the rendered index; 0 = unlimited (default 7000)
  indexLineFormat?: 'compact' | 'full';  // compact = "- key" (default); full = "- key: title [tags] (category)"
```

- [ ] **Step 4: Implement in `src/index-cache.ts`**

Replace everything from `const DEFAULT_MAX_ENTRIES` through the end of `renderIndexCache` (lines 24–58) with:

```ts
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
    // max = 0 means no count cap: rank everything, never slice(0, 0).
  const candidates = max > 0 ? ranked(entries).slice(0, max) : ranked(entries);
  const kept: CacheEntry[] = [];
  let used = header.length + FOOTER_RESERVE;
  for (const e of candidates) {
    const cost = renderLine(e, format).length + 1; // +1 for the newline
    if (budget > 0 && used + cost > budget) break;
    kept.push(e);
    used += cost;
  }
  const lines = [header, ...kept.sort(byKey).map((m) => renderLine(m, format))];
  if (kept.length < total) {
    lines.push(`(${total - kept.length} more memories are not listed here: use search_index or recall_memory to find them)`);
  }
  return lines.join('\n');
}
```

Delete the old `keepTop` function: `ranked` replaces it.

- [ ] **Step 5: Run the whole file**

Run: `HOME=$(mktemp -d) npx vitest run src/__tests__/index-cache.test.ts`
Expected: the new tests PASS. These older tests break and need the changes listed:

- Tests that assert the `: title [tags] (category)` line shape: pass the format explicitly (`renderIndexCache(x, max, 0, 'full')`).
- "leaves the given order alone when nothing is cut": the output is now always sorted by key. Rename it and expect key order.
- The parity tests (`buildIndexCache` vs `renderFromMemory`, cache keys vs `reconcileIndex`): their key-extraction helpers slice up to `':'`, which a compact line does not have. Make them accept both shapes.
- `host-context.test.ts` `[TR-C7]`: the resource now holds compact lines; expect `/^- knowledge\/hookless$/m`.
- The new `mk` helper must not set `importance: undefined` (`exactOptionalPropertyTypes`): spread it in only when defined.
- Add a regression test: `max = 0` with a budget still lists entries.
- Keep "spends the budget on no-prune…" exact: budget = `'3'.length + 120 + 3 * line - 1`, where `line` is one compact line plus its newline. A looser budget lets all three in and tests nothing.

Then run `npm run typecheck` too: vitest does not typecheck.

- [ ] **Step 6: Commit**

```bash
git add src/paths.ts src/index-cache.ts src/__tests__/index-cache.test.ts
git commit -m "feat(index): cap the injected index by characters and default to compact key-only lines"
```

### Task A2: `titles` org mode must not mangle compact lines

**Files:**

- Modify: `hooks/scripts/frame-org-index.mjs` (the `mode === 'titles'` map)
- Modify: `src/host-context.ts` (the matching `titles` branch in `frameOrgIndex`)
- Test: `src/__tests__/host-context.test.ts`

- [ ] **Step 1: Write the failing test** (append to `src/__tests__/host-context.test.ts`, reusing that file's existing helper that spawns `frame-org-index.mjs`; if it has none, copy its existing parity test and change the input)

```ts
it('titles mode leaves compact org lines (no ":") unchanged, script and server alike', () => {
  const raw = '2\n- knowledge/a\n- org/knowledge/b';
  const server = frameOrgIndex(raw, 'titles');
  expect(server).toContain('- org/knowledge/b');
  expect(server).not.toContain('- - org/');
  expect(runFrameScript(raw, 'titles')).toBe(server);   // byte-identical with the hook script
});
```

- [ ] **Step 2: Run it, expect failure**

Run: `HOME=$(mktemp -d) npx vitest run src/__tests__/host-context.test.ts -t "compact org lines"`
Expected: FAIL. `indexOf(':')` returns -1, so the line becomes `- - org/knowledge/b`.

- [ ] **Step 3: Fix both copies identically**

In `hooks/scripts/frame-org-index.mjs` replace the `titles` map with:

```js
    org = org.map((l) => (l.includes(':')
      ? '- ' + l.slice(l.indexOf(':') + 1).replace(/\s*\[[^\]]*\]\s*\([^)]*\)\s*$/, '').trim()
      : l));
```

In `src/host-context.ts`, apply the same expression to the `titles` branch of `frameOrgIndex` (same regex, same ternary).

Note: in compact mode the cache holds no titles, so `orgInjection: "titles"` now gives the same lines as `"index"`. Say so in the comment at the top of `frame-org-index.mjs` and in the README's `orgInjection` row; it matters only with `indexLineFormat: "full"`.

- [ ] **Step 4: Run it, expect a pass**

Run: `HOME=$(mktemp -d) npx vitest run src/__tests__/host-context.test.ts`
Expected: PASS (including the existing byte-identical parity test).

- [ ] **Step 5: Commit**

```bash
git add hooks/scripts/frame-org-index.mjs src/host-context.ts src/__tests__/host-context.test.ts
git commit -m "fix(org): titles mode leaves compact index lines intact"
```

### Task A3: Honest instructions and a hard cap in `load-memory-index.sh`

**Files:**

- Modify: `hooks/scripts/load-memory-index.sh` (the `INSTRUCTIONS=` block, the framing step, `ARCH_SUMMARY`)
- Modify: `skills/memory-workflow/SKILL.md` (step 1), `src/host-context.ts` (`WORKFLOW_RULES` step 1, the `index` resource description), `CLAUDE.md` (Memory Workflow step 1, the `index-cache.ts` bullet)
- Test: `src/__tests__/hook-scripts.test.ts`

Why the cap must not cut from the end: the context ends with the org block (`<org-memory-data>` … `</org-memory-data>`) and then the architecture summary. In this repo the parts already add up to about 10.0k chars (instructions ~1.2k, index 7.0k, org framing ~0.33k, architecture summary 1.5k). A cut from the end would chop the summary while saying "index truncated", and a larger overflow (MCP warning, `indexCharBudget: 0`, `full` format) would remove the closing tag and leave the note inside the untrusted block ([TR-D12]). So: trim the *raw index* to the room that is left, then frame it, which always closes the block.

- [ ] **Step 1: Write the failing tests** (append inside the existing suite). `runLoad(orgInjection?)` writes a fixed two-line cache, so first add a helper next to it that takes the cache text:

```ts
function runLoadWithCache(cache: string, orgInjection?: string) {
  const home = fs.mkdtempSync(path.join(tmpHome, 'cap-'));
  const pluginRoot = path.join(home, 'plug');
  fs.mkdirSync(pluginRoot, { recursive: true });
  fs.writeFileSync(path.join(pluginRoot, 'package.json'), '{"version":"9.9.9"}');
  fs.mkdirSync(path.join(home, '.total-recall'), { recursive: true });
  fs.writeFileSync(path.join(home, '.total-recall', '.index-cache.txt'), cache);
  if (orgInjection) fs.writeFileSync(path.join(home, '.total-recall', 'config.json'), JSON.stringify({ orgInjection }));
  const r = spawnSync('bash', [LOAD_SCRIPT], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, HOME: home, CLAUDE_PLUGIN_ROOT: pluginRoot } });
  return JSON.parse(r.stdout).hookSpecificOutput.additionalContext as string;
}

it('load-memory-index.sh: additionalContext stays under 9,500 chars and the org block stays closed', () => {
  const personal = Array.from({ length: 1500 }, (_, i) => `- knowledge/k-${i}`);
  const org = Array.from({ length: 500 }, (_, i) => `- org/knowledge/o-${i}`);
  const ctx = runLoadWithCache(['2000', ...personal, ...org].join('\n'));
  expect(ctx.length).toBeLessThanOrEqual(9500);
  expect(ctx).toMatch(/index truncated to fit the session-start limit/);
  const open = ctx.indexOf('<org-memory-data>');
  expect(open).toBeGreaterThan(-1);
  expect(ctx.indexOf('</org-memory-data>')).toBeGreaterThan(open);   // [TR-D12] the block is always closed
  expect(ctx.slice(open)).not.toMatch(/index truncated/);              // the note is outside the untrusted block
});

it('load-memory-index.sh: the instructions no longer claim the whole vault is in context', () => {
  const ctx = runLoadWithCache('1\n- knowledge/a');
  expect(ctx).not.toMatch(/already in context/);
  expect(ctx).toMatch(/top memories by importance/);
});
```

- [ ] **Step 2: Run them, expect failures**

Run: `HOME=$(mktemp -d) npx vitest run src/__tests__/hook-scripts.test.ts -t "9,500|no longer claim"`
Expected: both FAIL.

- [ ] **Step 3: Rewrite the instructions.** Replace the line `Total Recall v$VERSION active. The following memories are already in context. Use keys with get_memories_by_keys before searching.` with `Total Recall v$VERSION active. The index below lists the top memories by importance, not the whole vault.`, and the `### Retrieval Decision Tree` lines with:

```bash
### Retrieval Decision Tree
1. The index below lists the top memories by importance (first line = total in the vault). Scan it first.
2. If a key fits → get_memories_by_keys(summary=true); summary=false only when full depth is needed
3. If no key fits → search_index (cheap), then recall_memory
```

Apply the same meaning to `skills/memory-workflow/SKILL.md` step 1 (drop "free, zero tokens"), `WORKFLOW_RULES` step 1 in `src/host-context.ts` (drop "already free"), the `index` resource description (`'Top memory keys by importance, with org entries framed as untrusted data.'`) and the plugin `CLAUDE.md` (Memory Workflow step 1; the `index-cache.ts` bullet now names `indexCharBudget`).

- [ ] **Step 4: Cap before framing.** Build the instructions with a placeholder first, so the room left for the index is known, then trim the raw index lines, then frame:

```bash
# Claude Code replaces hook context above 10,000 chars with a short preview, so the model would
# see almost nothing. Keep the total under 9,500: the architecture summary is capped on its own,
# and the raw index is trimmed to the room that is left BEFORE org framing, so the
# <org-memory-data> block is always closed ([TR-D12]).
HOOK_CONTEXT_LIMIT=9500
ORG_FRAMING_RESERVE=400          # the org block heading, notice and the two tags
ARCH_SUMMARY_MAX=2000
ARCH_SUMMARY=$(printf '%s' "$ARCH_SUMMARY" | head -c "$ARCH_SUMMARY_MAX")
FIXED_LEN=$(( ${#INSTRUCTIONS_WITHOUT_INDEX} + ${#ARCH_SUMMARY} + ORG_FRAMING_RESERVE ))
INDEX_ROOM=$(( HOOK_CONTEXT_LIMIT - FIXED_LEN ))
INDEX_CONTENT=$(printf '%s' "$INDEX_CONTENT" | INDEX_ROOM="$INDEX_ROOM" "$NODE_BIN" -e '
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  const room = Math.max(0, Number(process.env.INDEX_ROOM));
  const note = "(index truncated to fit the session-start limit: use search_index or recall_memory for the rest)";
  if (s.length <= room) { process.stdout.write(s); return; }
  const lines = s.split("\n");
  const out = [];
  let used = note.length + 1;
  for (const l of lines) { if (used + l.length + 1 > room) break; out.push(l); used += l.length + 1; }
  // The note is a personal (non "- org/") line, so framing keeps it outside the org block.
  process.stdout.write([...out, note].join("\n"));
})') || INDEX_CONTENT=""
```

Then run the existing `frame-org-index.mjs` step on the trimmed `INDEX_CONTENT`, build `INSTRUCTIONS` as today, and keep the plain `ADDCONTEXT=$(… JSON.stringify …)` line. `INSTRUCTIONS_WITHOUT_INDEX` is the `INSTRUCTIONS` string built with an empty `$INDEX_CONTENT` (move the `MCP_WARNING`/`VERSION` lines above it). Bash `${#var}` counts characters in a UTF-8 locale; the hook already runs under the user's locale, so add `export LC_ALL=C.UTF-8` at the top if the test machine uses `C`.

- [ ] **Step 5: Run the hook tests, expect a pass**

Run: `HOME=$(mktemp -d) npx vitest run src/__tests__/hook-scripts.test.ts src/__tests__/hooks-parity.test.ts src/__tests__/host-context.test.ts`
Expected: PASS. If `hooks-parity.test.ts` or a skill test pins the instruction text, update its expected string.

- [ ] **Step 6: Commit**

```bash
git add hooks/scripts/load-memory-index.sh skills/memory-workflow/SKILL.md src/host-context.ts CLAUDE.md src/__tests__/hook-scripts.test.ts src/__tests__/hooks-parity.test.ts
git commit -m "fix(hooks): keep SessionStart context under the host limit without breaking the org block; stop claiming the whole index is in context"
```

### Task A4: Docs, version, end-to-end check

**Files:** `README.md` (repo root, lines 23 and 201), `INSTALL.md`, `package.json`

- [ ] **Step 1: README line 23.** Replace the bullet with:

```markdown
- **The index fits the session-start limit:** it lists keys only (`indexLineFormat: "compact"`, or `"full"` for title/tags/category) and stops at `indexCharBudget` characters (default 7,000, about 1.8k tokens; about 80 keys with typical slug-length keys); `indexMaxEntries` (default 300) still caps the count. No-prune memories go first, then the most important, then the newest; the rest stay findable through search.
```

- [ ] **Step 2: README line 201.** Change `capped at \`indexMaxEntries\`` to `capped at \`indexCharBudget\` characters and \`indexMaxEntries\` entries`.

- [ ] **Step 2b: README `orgInjection`.** Note that `"titles"` equals `"index"` unless `indexLineFormat` is `"full"`.

- [ ] **Step 3: INSTALL.md.** Wherever `config.json` keys are listed, add `indexCharBudget` and `indexLineFormat` with the defaults above. (`grep -n indexMaxEntries INSTALL.md` finds the spot; if there is none, add both keys to the config example.)

- [ ] **Step 4: Bump the version** in `package.json` to `2.1.0`, then run `npm run build` (this syncs the manifests).

- [ ] **Step 5: End-to-end check on the real vault**

```bash
hooks/scripts/build-memory-index.sh && wc -c ~/.total-recall/.index-cache.txt       # expect ≤ 7000
CLAUDE_PLUGIN_ROOT=$PWD hooks/scripts/load-memory-index.sh </dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).hookSpecificOutput.additionalContext.length))'
# expect a number ≤ 9500
```

Start a new Claude Code session in any project, then run `total-recall stats --today`. Expected: `truncated to preview: 0` for the new session. The new session's injection is not truncated.

- [ ] **Step 6: Full suite, typecheck, architecture, commit**

```bash
HOME=$(mktemp -d) npm test && npm run typecheck && npm run lint && npm run test:architecture-checks
git add README.md INSTALL.md package.json .claude-plugin/plugin.json gemini-extension.json ../../package.json
git commit -m "docs: document indexCharBudget/indexLineFormat; bump to 2.1.0"
```

---

## Phase B — Persisted telemetry

Design decisions (fixed; do not revisit while implementing):

- **One JSONL line per tool call**, appended with `fs.appendFileSync` to `~/.total-recall/telemetry/YYYY-MM.jsonl`. With O_APPEND, a single write under 4 KB is atomic on local Linux/macOS filesystems. That makes the file safe with one server process per session and needs no locking or aggregation state.
- **What is logged:** time, pid, tool, latency ms, result chars, ok flag, and for search/fetch tools the memory keys involved (at most 20). Arguments, queries and content are **never** logged. Keys are already file names on the same disk.
- **Search precision** = share of `search_index` calls where at least one returned key was fetched by the same pid within 10 minutes. A fetch is `get_memories_by_keys` or `recall_memory(full=true)`. `recall_memory` with the default `full=false` returns metadata only and does not bump access: it is another search, and counting it would score the decision tree's own fallback (search_index → recall_memory, overlapping results) as "used".
- **Retention:** files older than 3 months are deleted at server start. Turn it off with `"telemetry": false` in `config.json`.
- **Layering:** the registry may depend only on state and paths (`[TR-S6]`). It therefore exposes an observer callback, and `server.ts` connects it to `telemetry.ts`. This is the same pattern as the existing `setToolListener`. `telemetry.ts` is a core module and must not import from `tools/`, not even a type (`[TR-S2]`; archunit counts type-only imports). It declares its own event shape; TypeScript's structural typing lets `server.ts` pass the registry's `CallEvent` to it.

### Task B1: Call observer in the registry

**Files:**

- Modify: `src/tools/registry.ts` (after `setToolListener`, and inside `wrapHandler`)
- Test: `src/__tests__/registry-observer.test.ts` (new)

- [ ] **Step 1: Write the failing test**

```ts
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect, afterEach } from 'vitest';
import { wrapHandler, setCallObserver, type CallEvent } from '../tools/registry.js';

describe('registry call observer', () => {
  afterEach(() => setCallObserver(null));

  it('reports one event per successful call with result size', async () => {
    const seen: CallEvent[] = [];
    setCallObserver((e) => seen.push(e));
    await wrapHandler('search_index', () => [{ key: 'knowledge/a' }, { key: 'knowledge/b' }])({ query: 'secret' }, undefined);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ tool: 'search_index', ok: true, keys: ['knowledge/a', 'knowledge/b'] });
    expect(seen[0].outChars).toBeGreaterThan(0);
    expect(seen[0].ms).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(seen[0])).not.toContain('secret');   // arguments are never reported
  });

  it('reports failures with ok=false', async () => {
    const seen: CallEvent[] = [];
    setCallObserver((e) => seen.push(e));
    await wrapHandler('recall_memory', () => { throw new Error('boom'); })({}, undefined);
    expect(seen[0]).toMatchObject({ tool: 'recall_memory', ok: false });
  });

  it('takes fetched keys from get_memories_by_keys args and marks them fetched', async () => {
    const seen: CallEvent[] = [];
    setCallObserver((e) => seen.push(e));
    await wrapHandler('get_memories_by_keys', () => [])({ keys: ['knowledge/a'] }, undefined);
    expect(seen[0]).toMatchObject({ keys: ['knowledge/a'], fetched: true });
  });

  it('recall_memory is a fetch only with full=true', async () => {
    const seen: CallEvent[] = [];
    setCallObserver((e) => seen.push(e));
    await wrapHandler('recall_memory', () => [{ key: 'knowledge/a' }])({ query: 'q' }, undefined);
    await wrapHandler('recall_memory', () => [{ key: 'knowledge/a' }])({ query: 'q', full: true }, undefined);
    expect(seen.map((e) => e.fetched)).toEqual([undefined, true]);
  });

  it('an observer that throws never breaks the tool call', async () => {
    setCallObserver(() => { throw new Error('disk full'); });
    const r = await wrapHandler('get_stats', () => ({ total: 1 }))({}, undefined);
    expect(r.isError).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run it, expect failure**

Run: `HOME=$(mktemp -d) npx vitest run src/__tests__/registry-observer.test.ts`
Expected: FAIL (`setCallObserver` is not exported).

- [ ] **Step 3: Implement.** In `src/tools/registry.ts`, add after `setToolListener`:

```ts
// One event per tool call for persisted telemetry (server.ts wires it to telemetry.ts).
// Kept as a plain callback so the registry still depends only on State and Paths ([TR-S6]).
// Never carries arguments or content: only sizes, timing and the memory keys involved.
// fetched: the call returned memory content (get_memories_by_keys, recall_memory with full=true).
export interface CallEvent { tool: string; ms: number; outChars: number; ok: boolean; keys?: string[]; fetched?: true }
type CallObserver = (e: CallEvent) => void;
let callObserver: CallObserver | null = null;
export function setCallObserver(o: CallObserver | null): void { callObserver = o; }

const MAX_EVENT_KEYS = 20;
const SEARCH_TOOLS = new Set(['search_index', 'recall_memory', 'rerank_memories']);
function eventKeys(tool: string, args: any, result: any): string[] | undefined {
  if (tool === 'get_memories_by_keys' && Array.isArray(args?.keys)) return args.keys.slice(0, MAX_EVENT_KEYS).map(String);
  if (!SEARCH_TOOLS.has(tool)) return undefined;
  const list = Array.isArray(result) ? result : Array.isArray(result?.results) ? result.results : [];
  const keys = list.map((r: any) => r?.key).filter((k: unknown): k is string => typeof k === 'string');
  return keys.slice(0, MAX_EVENT_KEYS);
}
function isFetch(tool: string, args: any): boolean {
  return tool === 'get_memories_by_keys' || (tool === 'recall_memory' && args?.full === true);
}
function emit(e: CallEvent): void {
  try { callObserver?.(e); } catch (err: any) { recordError(`telemetry: ${err?.message ?? err}`); }
}
```

In `wrapHandler`, store the text once and emit on both paths:

```ts
      const result = await handler(args ?? {});
      const ms = Date.now() - start;
      recordPerfSample(ms);
      toolListener?.(name, args ?? {}, result);
      const text = JSON.stringify(result, null, 2);
      const keys = eventKeys(name, args, result);
      emit({ tool: name, ms, outChars: text.length, ok: true,
        ...(keys ? { keys } : {}), ...(isFetch(name, args) ? { fetched: true as const } : {}) });
      return { content: [{ type: 'text' as const, text }] };
    } catch (e: any) {
      recordError(`${name}: ${e.message}`);
      const text = `Error: ${redactPaths(String(e?.message ?? e))}`;
      emit({ tool: name, ms: Date.now() - start, outChars: text.length, ok: false });
      return { content: [{ type: 'text' as const, text }], isError: true };
    }
```

Note: `recall_memory` returns search results either way; only with `full=true` does it return content and bump access, so only then is it marked `fetched`. (`exactOptionalPropertyTypes` is on: spread optional fields in, never set them to `undefined`.) Watch `[TR-Q9]`: keep `eventKeys` and `isFetch` small so `wrapHandler` does not cross complexity 10.

- [ ] **Step 4: Run it, expect a pass.** Then run `HOME=$(mktemp -d) npx vitest run src/__tests__/architecture/fitness.test.ts -t TR-S6`. Expected: PASS (no new imports in the registry).

- [ ] **Step 5: Commit**

```bash
git add src/tools/registry.ts src/__tests__/registry-observer.test.ts
git commit -m "feat(registry): emit a CallEvent per tool call for telemetry"
```

### Task B2: `src/telemetry.ts`: append, read, retention

**Files:**

- Modify: `src/paths.ts` (`TELEMETRY_DIR`, config key `telemetry?: boolean`)
- Create: `src/telemetry.ts`
- Modify: `src/__tests__/architecture/components.ts`, `architecture/adl/structure.adl`, `src/__tests__/architecture/fitness.test.ts` (the former Task B6, moved here: `[TR-S12]` fails as soon as `telemetry.ts` exists without a component)
- Test: `src/__tests__/telemetry.test.ts`

- [ ] **Step 1: Add to `src/paths.ts`**

```ts
  telemetry?: boolean;          // in TotalRecallConfig: false disables ~/.total-recall/telemetry (default true)
```

```ts
export const TELEMETRY_DIR = path.join(TOTAL_RECALL_DIR, 'telemetry');   // next to INDEX_CACHE_PATH
```

- [ ] **Step 2: Write the failing test**

```ts
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

vi.hoisted(() => { process.env.HOME = '/tmp/tr-telemetry-' + process.pid; });

import { appendCallEvent, readEvents, pruneTelemetry, monthFile } from '../telemetry.js';
import { TELEMETRY_DIR } from '../paths.js';

describe('telemetry', () => {
  beforeEach(() => fs.rmSync(TELEMETRY_DIR, { recursive: true, force: true }));

  it('appends one JSON line per event into the month file', () => {
    const now = new Date('2026-12-15T10:00:00Z');
    appendCallEvent({ tool: 'search_index', ms: 12, outChars: 400, ok: true, keys: ['k/a'] }, now);
    appendCallEvent({ tool: 'get_stats', ms: 3, outChars: 80, ok: true }, now);
    const lines = fs.readFileSync(monthFile(now), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toMatchObject({ t: '2026-12-15T10:00:00.000Z', pid: process.pid, tool: 'search_index', keys: ['k/a'] });
  });

  it('readEvents returns only events inside [from, to] and skips corrupt lines', () => {
    appendCallEvent({ tool: 'a', ms: 1, outChars: 1, ok: true }, new Date('2026-11-30T23:00:00Z'));
    appendCallEvent({ tool: 'b', ms: 1, outChars: 1, ok: true }, new Date('2026-12-15T09:00:00Z'));
    fs.appendFileSync(monthFile(new Date('2026-12-15T00:00:00Z')), 'not json\n');
    const got = readEvents(new Date('2026-12-01T00:00:00Z'), new Date('2026-12-31T23:59:59Z'));
    expect(got.map((e) => e.tool)).toEqual(['b']);
  });

  it('pruneTelemetry deletes month files older than 3 months', () => {
    fs.mkdirSync(TELEMETRY_DIR, { recursive: true });
    fs.writeFileSync(path.join(TELEMETRY_DIR, '2026-08.jsonl'), '');
    fs.writeFileSync(path.join(TELEMETRY_DIR, '2026-10.jsonl'), '');
    pruneTelemetry(new Date('2026-12-15T00:00:00Z'));
    expect(fs.readdirSync(TELEMETRY_DIR).sort()).toEqual(['2026-10.jsonl']);
  });
});
```

- [ ] **Step 3: Run it, expect failure** (`../telemetry.js` does not exist).

Run: `HOME=$(mktemp -d) npx vitest run src/__tests__/telemetry.test.ts`

- [ ] **Step 4: Create `src/telemetry.ts`**

```ts
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import * as fs from 'fs';
import * as path from 'path';
import { TELEMETRY_DIR, loadConfig } from './paths.js';

// Persisted per-call telemetry: one JSON line per tool call in TELEMETRY_DIR/YYYY-MM.jsonl.
// O_APPEND writes under 4 KB are atomic on local filesystems, so the one-server-per-session
// processes can share a file without locks. Never holds arguments or memory content
// ([TR-S19]: depends only on paths). The event shape is declared here, not imported from
// tools/registry.ts ([TR-S2]); the registry's CallEvent matches it structurally.

export interface CallRecord {
  tool: string; ms: number; outChars: number; ok: boolean;
  keys?: string[]; fetched?: true;
  cache?: { hits: number; misses: number };   // only on the '_cache' shutdown record
}
export interface TelemetryEvent extends CallRecord { t: string; pid: number }

const RETAIN_MONTHS = 3;

export function telemetryEnabled(): boolean {
  return loadConfig().telemetry !== false;
}

export function monthFile(d: Date): string {
  return path.join(TELEMETRY_DIR, `${d.toISOString().slice(0, 7)}.jsonl`);
}

export function appendCallEvent(e: CallRecord, now: Date = new Date()): void {
  const line: TelemetryEvent = { t: now.toISOString(), pid: process.pid, ...e };
  fs.mkdirSync(TELEMETRY_DIR, { recursive: true });
  fs.appendFileSync(monthFile(now), JSON.stringify(line) + '\n');
}

export function readEvents(from: Date, to: Date): TelemetryEvent[] {
  let files: string[];
  try { files = fs.readdirSync(TELEMETRY_DIR).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort(); }
  catch { return []; }
  const lo = from.toISOString().slice(0, 7), hi = to.toISOString().slice(0, 7);
  const out: TelemetryEvent[] = [];
  for (const f of files) {
    const month = f.slice(0, 7);
    if (month < lo || month > hi) continue;
    for (const line of fs.readFileSync(path.join(TELEMETRY_DIR, f), 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const ev = JSON.parse(line) as TelemetryEvent;
        const t = new Date(ev.t).getTime();
        if (t >= from.getTime() && t <= to.getTime()) out.push(ev);
      } catch { /* a torn or corrupt line is skipped */ }
    }
  }
  return out;
}

export function pruneTelemetry(now: Date = new Date()): void {
  const cutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (RETAIN_MONTHS - 1), 1))
    .toISOString().slice(0, 7);
  let files: string[];
  try { files = fs.readdirSync(TELEMETRY_DIR); } catch { return; }
  for (const f of files) {
    if (/^\d{4}-\d{2}\.jsonl$/.test(f) && f.slice(0, 7) < cutoff) fs.rmSync(path.join(TELEMETRY_DIR, f), { force: true });
  }
}
```

(With `now` = 2026-12 the cutoff is `2026-10`, so 2026-10, -11 and -12 are kept, which matches the test.)

- [ ] **Step 5: Register the component and its rule** (`[TR-S18]` is already the K1 partition rule; use `[TR-S19]`).
  - `components.ts`: add `Telemetry: /^src\/telemetry\.ts$/` to `COMPONENT_FILES`, and make sure no other file-set (e.g. `CORE`-based ones) also claims it (`[TR-S12]`: exactly one).
  - `structure.adl`: add a `Telemetry` component next to the Tool Registry in the same syntax, and `ASSERT(Telemetry depends only on Paths; it holds usage events, never arguments or content) # [TR-S19]`.
  - `fitness.test.ts`, next to `[TR-S14]`, in the existing archunit style:

```ts
it('[TR-S19] telemetry depends on nothing but paths', async () => {
  const rule = projectFiles()
    .inPath(/^src\/telemetry\.ts$/)
    .shouldNot()
    .dependOnFiles()
    .inPath(/^src\/(?!__tests__\/|paths\.ts$|telemetry\.ts$)/);
  await expect(rule).toPassAsync();
});
```

- [ ] **Step 6: Run it and the architecture suite, expect a pass.**

Run: `HOME=$(mktemp -d) npx vitest run src/__tests__/telemetry.test.ts && HOME=$(mktemp -d) npm run test:architecture-checks`
`adl-coverage` / `adl-consistency` fail if the ADL and the test ids disagree: fix the id or name until both agree.

- [ ] **Step 7: Commit**

```bash
git add src/paths.ts src/telemetry.ts src/__tests__/telemetry.test.ts architecture/adl/structure.adl src/__tests__/architecture
git commit -m "feat(telemetry): append-only per-call JSONL with 3-month retention; add Telemetry component and [TR-S19]"
```

### Task B3: Aggregation (usage per tool and search precision)

**Files:**

- Modify: `src/telemetry.ts` (add `aggregate`)
- Test: `src/__tests__/telemetry.test.ts` (append)

- [ ] **Step 1: Write the failing test**

```ts
import { aggregate, type TelemetryEvent } from '../telemetry.js';

describe('telemetry aggregate', () => {
  const ev = (o: Partial<TelemetryEvent>): TelemetryEvent =>
    ({ t: '2026-12-15T10:00:00.000Z', pid: 1, tool: 'x', ms: 10, outChars: 400, ok: true, ...o });

  it('sums calls, errors, tokens and latency percentiles per tool', () => {
    const a = aggregate([
      ev({ tool: 'search_index', ms: 10, outChars: 4000 }),
      ev({ tool: 'search_index', ms: 30, outChars: 4000, ok: false }),
    ]);
    expect(a.tools.search_index).toEqual({ calls: 2, errors: 1, tokensOut: 2000, p50: 30, p95: 30 });
    expect(a.totals).toEqual({ calls: 2, errors: 1, tokensOut: 2000 });
  });

  it('search precision: a search counts as used when the same pid fetches one of its keys within 10 minutes', () => {
    const a = aggregate([
      ev({ tool: 'search_index', t: '2026-12-15T10:00:00.000Z', keys: ['k/a', 'k/b'] }),
      ev({ tool: 'get_memories_by_keys', t: '2026-12-15T10:03:00.000Z', keys: ['k/b'], fetched: true }),
      ev({ tool: 'search_index', t: '2026-12-15T11:00:00.000Z', keys: ['k/c'] }),
      ev({ tool: 'get_memories_by_keys', t: '2026-12-15T11:30:00.000Z', keys: ['k/c'], fetched: true }), // too late
      ev({ tool: 'search_index', pid: 2, t: '2026-12-15T12:00:00.000Z', keys: ['k/d'] }),
      ev({ tool: 'get_memories_by_keys', pid: 3, t: '2026-12-15T12:01:00.000Z', keys: ['k/d'], fetched: true }), // other session
      ev({ tool: 'search_index', pid: 4, t: '2026-12-15T13:00:00.000Z', keys: ['k/e'] }),
      ev({ tool: 'recall_memory', pid: 4, t: '2026-12-15T13:01:00.000Z', keys: ['k/e'] }), // metadata-only recall: not a fetch
    ]);
    expect(a.searchPrecision).toEqual({ searches: 4, used: 1, ratio: 0.25 });
  });
});
```

- [ ] **Step 2: Run it, expect failure** (`aggregate` is not exported).

- [ ] **Step 3: Implement** (append to `src/telemetry.ts`)

```ts
const CHARS_PER_TOKEN = 4;
const FOLLOW_UP_MS = 10 * 60 * 1000;

export interface ToolUsage { calls: number; errors: number; tokensOut: number; p50: number; p95: number }
export interface Usage {
  tools: Record<string, ToolUsage>;
  totals: { calls: number; errors: number; tokensOut: number };
  searchPrecision: { searches: number; used: number; ratio: number };
}

export function aggregate(events: TelemetryEvent[]): Usage {
  const byTool = new Map<string, TelemetryEvent[]>();
  for (const e of events) byTool.set(e.tool, [...(byTool.get(e.tool) ?? []), e]);
  const tools: Record<string, ToolUsage> = {};
  for (const [tool, list] of byTool) {
    const ms = list.map((e) => e.ms).sort((a, b) => a - b);
    const pct = (p: number) => ms[Math.min(ms.length - 1, Math.floor(ms.length * p))] ?? 0;
    tools[tool] = {
      calls: list.length,
      errors: list.filter((e) => !e.ok).length,
      tokensOut: Math.floor(list.reduce((s, e) => s + e.outChars, 0) / CHARS_PER_TOKEN),
      p50: pct(0.5),
      p95: pct(0.95),
    };
  }
  const totals = Object.values(tools).reduce(
    (s, u) => ({ calls: s.calls + u.calls, errors: s.errors + u.errors, tokensOut: s.tokensOut + u.tokensOut }),
    { calls: 0, errors: 0, tokensOut: 0 },
  );

  const searches = events.filter((e) => e.tool === 'search_index' && e.ok && (e.keys?.length ?? 0) > 0);
  const fetches = events.filter((e) => e.fetched && e.ok);
  const used = searches.filter((s) => {
    const t0 = new Date(s.t).getTime();
    const wanted = new Set(s.keys);
    return fetches.some((f) => {
      const t = new Date(f.t).getTime();
      return f.pid === s.pid && t >= t0 && t - t0 <= FOLLOW_UP_MS && (f.keys ?? []).some((k) => wanted.has(k));
    });
  }).length;
  const ratio = searches.length ? Math.round((used / searches.length) * 100) / 100 : 0;
  return { tools, totals, searchPrecision: { searches: searches.length, used, ratio } };
}
```

- [ ] **Step 4: Run it, expect a pass.**

- [ ] **Step 5: Commit**

```bash
git add src/telemetry.ts src/__tests__/telemetry.test.ts
git commit -m "feat(telemetry): aggregate per-tool usage and search precision"
```

### Task B4: Wire it in `server.ts` and persist the cache counters

**Files:**

- Modify: `src/server.ts` (inside `main()`, before `server.connect`)
- Modify: `src/index.ts` (signal handlers / shutdown path)
- Test: `src/__tests__/index.test.ts` or the existing server boot test (append)

- [ ] **Step 1: Write the failing test.** In the existing test that boots the server with a temp `HOME`, call any tool through the mocked server, then assert:

```ts
const files = fs.readdirSync(path.join(process.env.HOME!, '.total-recall', 'telemetry'));
expect(files.some((f) => /^\d{4}-\d{2}\.jsonl$/.test(f))).toBe(true);
```

Add a second case with `config.json` = `{"telemetry": false}` that asserts the directory does not exist.

- [ ] **Step 2: Run it, expect failure.**

- [ ] **Step 3: Implement in `src/server.ts`**

```ts
import { setCallObserver } from './tools/registry.js';
import { appendCallEvent, pruneTelemetry, telemetryEnabled } from './telemetry.js';

// in main(), before connecting the transport:
if (telemetryEnabled()) {
  try { pruneTelemetry(); } catch (e: any) { recordError(`telemetry prune: ${e?.message ?? e}`); }
  setCallObserver((e) => appendCallEvent(e));
}
```

Process-lifetime cache counters: in `src/index.ts`, in the existing shutdown path (the SIGINT/SIGTERM/stdin-end handler that already flushes pending saves), add before exit:

```ts
import { contentCache } from './lru-cache.js';
import { appendCallEvent, telemetryEnabled } from './telemetry.js';
// …inside the shutdown handler, after flushPending():
if (telemetryEnabled()) {
  const c = contentCache.stats();
  try { appendCallEvent({ tool: '_cache', ms: 0, outChars: 0, ok: true, cache: { hits: c.hits, misses: c.misses } }); } catch { /* best effort */ }
}
```

The pseudo-tool name `_cache` is excluded from `totals` in Task B5.

- [ ] **Step 4: Run it, expect a pass.** Also run `HOME=$(mktemp -d) npm run test:integration`. Expected: PASS, and the spawned server writes telemetry under the temp `HOME`.

- [ ] **Step 5: Commit**

```bash
git add src/server.ts src/index.ts src/__tests__/index.test.ts
git commit -m "feat(server): persist tool-call telemetry and cache counters"
```

### Task B5: `get_stats` reports persisted usage

**Files:**

- Modify: `src/tools/query.ts` (`getStats` and its `registerTool` schema, about lines 115–175 and 339–345)
- Test: `src/__tests__/query.test.ts` (append)

- [ ] **Step 1: Write the failing test**

```ts
it('get_stats(period) returns persisted usage and search precision', async () => {
  appendCallEvent({ tool: 'search_index', ms: 5, outChars: 400, ok: true, keys: ['knowledge/a'] });
  appendCallEvent({ tool: 'get_memories_by_keys', ms: 2, outChars: 100, ok: true, keys: ['knowledge/a'], fetched: true });
  appendCallEvent({ tool: '_cache', ms: 0, outChars: 0, ok: true, cache: { hits: 3, misses: 1 } });
  const s = await getStats({ period: 'today' });
  expect(s.usage.period).toBe('today');
  expect(s.usage.tools.search_index.calls).toBe(1);
  expect(s.usage.tools._cache).toBeUndefined();
  expect(s.usage.cache).toEqual({ hits: 3, misses: 1 });
  expect(s.usage.searchPrecision).toEqual({ searches: 1, used: 1, ratio: 1 });
});

it('get_stats() without period keeps the old shape (back-compat)', async () => {
  const s = await getStats({});
  expect(s).toHaveProperty('performance');
  expect(s.usage.period).toBe('7d');
});
```

- [ ] **Step 2: Run it, expect failure.**

- [ ] **Step 3: Implement.** In `src/tools/query.ts`:

```ts
import { readEvents, aggregate, telemetryEnabled } from '../telemetry.js';

const PERIOD_DAYS = { today: 0, '7d': 6, '30d': 29 } as const;
type Period = keyof typeof PERIOD_DAYS;

function usageFor(period: Period) {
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
```

Change the signature to `export async function getStats(args: any = {}): Promise<any>`. Compute `const period: Period = args?.period in PERIOD_DAYS ? args.period : '7d';` and add `usage: usageFor(period),` to the returned object, after `performance`. In `register`, give `get_stats` the input schema:

```ts
inputSchema: { period: z.enum(['today', '7d', '30d']).default('7d').describe('Window for persisted usage statistics.') },
```

and update the description: `'Total memories, by-category breakdown, cache stats, performance percentiles, and persisted usage (calls, tokens returned, latency, search precision) for a period.'`

- [ ] **Step 4: Run it, expect a pass.** Then run `HOME=$(mktemp -d) npx vitest run src/__tests__/contract-fixtures.test.ts`. If it pins the `get_stats` schema, regenerate or update the fixture the way that test file describes.

- [ ] **Step 5: Commit**

```bash
git add src/tools/query.ts src/__tests__/query.test.ts src/__tests__/fixtures
git commit -m "feat(get_stats): report persisted usage per period, cache counters and search precision"
```

### Task B6: Architecture rule and ADL — moved into Task B2 (step 5)

`[TR-S12]` fails as soon as `src/telemetry.ts` exists without a component, so the component, the ADL entry and `[TR-S19]` ship in the same commit as the file.

---

## Phase C — Access counting and oversized memories

### Task C1: Pin what `accessCount` means

**Files:**

- Test: `src/__tests__/persistence-access.test.ts` (append)
- Modify: `src/tools/query.ts` (`getStats`: add `neverFetched`)

- [ ] **Step 1: Write the tests** (they document behaviour; the first two should already pass). Add a third pinning test: `recall_memory({ query: 'a' })` (default `full=false`) leaves `accessCount` unchanged.

```ts
it('search_index does not bump accessCount', async () => {
  const before = memIndex['knowledge/a'].accessCount;
  await searchIndex({ query: 'a' });
  expect(memIndex['knowledge/a'].accessCount).toBe(before);
});

it('get_memories_by_keys bumps accessCount once per key', async () => {
  const before = memIndex['knowledge/a'].accessCount;
  await getMemoriesByKeys({ keys: ['knowledge/a'] });
  expect(memIndex['knowledge/a'].accessCount).toBe(before + 1);
});

it('get_stats reports neverFetched = memories with accessCount 0', async () => {
  const s = await getStats({});
  expect(s.neverFetched).toBe(Object.values(memIndex).filter((m) => !m.accessCount).length);
});
```

- [ ] **Step 2: Run them.** Expected: the first two PASS (confirming that `search_index` does not count) and the third FAILS.

- [ ] **Step 3: Implement.** In `getStats`, add to the returned object:

```ts
    // accessCount moves only on get_memories_by_keys and recall_memory(full=true), not on
    // search_index or a metadata-only recall. So this counts memories never fetched, not never seen.
    neverFetched: Object.values(memIndex).filter((m) => !m.accessCount).length,
```

- [ ] **Step 4: Run the tests, expect a pass. Commit.**

```bash
git add src/tools/query.ts src/__tests__/persistence-access.test.ts
git commit -m "feat(get_stats): report neverFetched and pin accessCount semantics"
```

### Task C2: Warn about oversized memories

**Files:**

- Modify: `src/paths.ts` (`largeMemoryTokens?: number`)
- Modify: `src/tools/store.ts` and `src/tools/mutate.ts` (the return objects of `storeMemory` / `updateMemory`)
- Modify: `src/tools/query.ts` (`getStats`: `largest`, `oversized`)
- Test: `src/__tests__/store.test.ts` (or the file that holds the `storeMemory` tests), `src/__tests__/query.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
it('store_memory returns a warning above largeMemoryTokens (default 4000)', async () => {
  const r = await storeMemory({ title: 'big', content: 'word '.repeat(20_000), category: 'knowledge' });
  expect(r.warning).toMatch(/~\d+ tokens.*split it or keep an executive summary at the top/);
});

it('store_memory has no warning for normal content', async () => {
  const r = await storeMemory({ title: 'small', content: 'short', category: 'knowledge' });
  expect(r.warning).toBeUndefined();
});

it('get_stats lists the 5 largest memories and counts the oversized ones', async () => {
  const s = await getStats({});
  expect(s.largest.length).toBeLessThanOrEqual(5);
  expect(s.largest[0]).toEqual(expect.objectContaining({ key: expect.any(String), tokens: expect.any(Number) }));
  expect(typeof s.oversized).toBe('number');
});
```

- [ ] **Step 2: Run them, expect failure.**

- [ ] **Step 3: Implement**

`src/paths.ts` (TotalRecallConfig): `largeMemoryTokens?: number;   // warn above this many tokens (default 4000)`, plus:

```ts
export function largeMemoryTokens(): number {
  const v = loadConfig().largeMemoryTokens;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 4000;
}
```

In `storeMemory` and `updateMemory`, after the memory's `tokenEstimate` is computed (both already call `tokenEstimate` from `vault-scan.ts`), add to the returned object:

```ts
    ...(tokens > largeMemoryTokens()
      ? { warning: `This memory is ~${tokens} tokens; fetching it in full costs that much every time. Consider: split it or keep an executive summary at the top.` }
      : {}),
```

(`tokens` is the local variable holding the estimate; name it that if it is inlined today.)

In `getStats`:

```ts
    largest: Object.values(memIndex)
      .sort((a, b) => (b.tokenEstimate ?? 0) - (a.tokenEstimate ?? 0))
      .slice(0, 5)
      .map((m) => ({ key: m.key, tokens: m.tokenEstimate ?? 0 })),
    oversized: Object.values(memIndex).filter((m) => (m.tokenEstimate ?? 0) > largeMemoryTokens()).length,
```

- [ ] **Step 4: Run the tests, expect a pass. Commit.**

```bash
git add src/paths.ts src/tools/store.ts src/tools/mutate.ts src/tools/query.ts src/__tests__
git commit -m "feat: warn on oversized memories and list the largest in get_stats"
```

### Task C3: Clean up the existing oversized memories (data task, needs the user's decision)

There is no code here. Do it after Phase C ships, with the user present.

- [ ] **Step 1: List the candidates**

```bash
total-recall stats --limit 0 | grep 'largest memories'
node -e 'const e=require(process.env.HOME+"/.total-recall/index.json").entries;Object.values(e).filter(m=>m.tokenEstimate>4000).sort((a,b)=>b.tokenEstimate-a.tokenEstimate).forEach(m=>console.log(m.tokenEstimate,m.key))'
```

- [ ] **Step 2: Decide per group with the user** (ask; do not act unilaterally):
  - `architecture/arch-index-*`: written by `index_architecture`. Check whether `get_architecture_context` reads it whole. If yes, it is a working file, not a memory: propose tagging it `no-prune` and leaving it out of `get_memories_by_keys` fetches. If no, re-run `index_architecture` after Phase A to see whether its size changes.
  - `org/knowledge/apache-flink-2-3-docs-*`: imported docs. Options: (a) keep them and accept the cost because they are fetched rarely; (b) replace each with a summary memory plus a link or path to the local Markdown mirror; (c) delete them. These are org memories, so any change is pushed to teammates: confirm with the user before touching them.

- [ ] **Step 3: Apply the chosen option** with `update_memory` / `delete_memory` from a Claude Code session, then re-run Step 1. Expected: the `oversized` count drops by the number of handled memories.

---

## Phase D — Personal CLI follows the server (outside the repo)

### Task D1: `~/bin/total-recall stats` reads telemetry

**Files:** `~/bin/total-recall` (personal script, not in git)

- [ ] **Step 1:** In `cmd_stats`, when `~/.total-recall/telemetry/` exists, read the `YYYY-MM.jsonl` files for the period and print a "Server telemetry" section: calls, errors, tokensOut, p50 and p95 per tool, plus search precision. Use the same rules as `aggregate` in `src/telemetry.ts`: same pid, 10-minute window, only events with `fetched: true` count as fetches, `_cache` excluded from tools and its `cache` field summed into hits/misses. Keep the transcript-based section, because only the transcripts show what reached the model (index truncation).
- [ ] **Step 2:** Change the vault label from "never accessed" to "never fetched (search_index hits are not counted)".
- [ ] **Step 3:** Run `total-recall stats --today` after one session on the new build. Expected: the telemetry section shows the same tool-call counts as the transcript section for that session.

---

## Definition of done

- [ ] `total-recall stats --days 1` after a fresh session shows `truncated to preview: 0`, and the delivered index is at most 9,500 chars.
- [ ] `get_stats({period:"7d"})` returns `usage.tools`, `usage.cache`, `usage.searchPrecision`, `neverFetched`, `largest` and `oversized`, and the values survive a server restart.
- [ ] `HOME=$(mktemp -d) npm test`, `npm run typecheck`, `npm run lint`, `npm run test:architecture-checks` and `npm run test:integration` are green. The PR's quality gate is green.
- [ ] With an index larger than the room left, the delivered context still contains a closed `<org-memory-data>` block, and the truncation note sits outside it.
- [ ] No text the model reads still says the index is "free" or "already in context" (hook, `SKILL.md`, `WORKFLOW_RULES`, plugin `CLAUDE.md`).
- [ ] README and INSTALL document `indexCharBudget`, `indexLineFormat`, `telemetry` and `largeMemoryTokens`. The version is 2.1.0.
