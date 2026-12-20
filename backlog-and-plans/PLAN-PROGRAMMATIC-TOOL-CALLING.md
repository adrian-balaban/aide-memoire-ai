# PLAN — Programmatic tool calling: composite tools, then a read-only script tool

**Status:** proposed (revised after review, see §7) · **Date:** 2026-12-15 · **Paths:** `src/`, `scripts/`, `architecture/`, `hooks/`, `skills/` are relative to `plugins/total-recall/` · **Branches:** one per PR, each cut from `main` after its dependency is merged (four PRs, see §5)
**Goal:** cut the round trips and context that the retrieval chain costs today (`search_index` → `recall_memory` → `rerank_memories` → `get_memories_by_keys`), by moving multi-call work into the server. Stage 1 hard-codes the common chains as tools. Stage 3 lets the model write a short script against a read-only API that runs in a sandbox and returns only its final result (the "programmatic tool calling" / "code mode" pattern).
**Out of scope:** any write from a script (Stage 4 is a proposal only, not scheduled); network or filesystem access from a script; changing existing tool schemas.

## §1 Current state (facts from the repo)

| Fact | Evidence |
|---|---|
| 22 tools: 17 core + 5 spec-driven | `src/server.ts` (registerStore … registerArchitecture); `src/__tests__/index.test.ts:1759` "returns exactly 22 tools" |
| Tool count is asserted in 4 places | `index.test.ts:1762`, `integration/server.integration.test.ts:109`, `integration/schema-parity.integration.test.ts:271-272` (instructions say "(22 tools)"), `plugin-manifest.test.ts:11` (comment) |
| Tool count is written in docs | `README.md`, `docs/TOOLS.md`, `plugins/total-recall/CLAUDE.md`, `plugins/total-recall/GEMINI.md`, server instructions string in `src/server.ts` |
| Every tool needs an annotation entry | `src/tools/registry.ts` `TOOL_ANNOTATIONS` |
| `recall_memory` and `get_memories_by_keys` are **not** read-only: they bump access counts | `registry.ts:67-68`; `query.ts:57-75` (bump deferred until a read succeeds) |
| `search_index` is read-only and does no file reads | `registry.ts:57`; `recall.ts` description |
| `rerank_memories` caps candidates at 200 | `rerank.ts` schema `.max(200)`; ADL `MAX_RERANK_KEYS`, `[TR-P1]`. In TypeScript the constant is the private `MAX_KEYS` (`rerank.ts:40`), not exported |
| `recall_memory` bumps access counts only with `full: true` | `recall.ts:126-132`; with `full: false` it returns index metadata (which carries `key`) and bumps nothing |
| `rerankMemories` does **not** throw when no embedder is available: it returns every candidate key at score 0 in input order, **without applying `limit`** | `rerank.ts:78-88` ("always answer" contract) |
| `rerankMemories` embeds at most 50 missing vectors per call; the rest score 0 this call. It persists re-embedded vectors (so it writes) | `rerank.ts:49` `MAX_FRESH_EMBEDS_PER_CALL`; registry annotation `hints(false, false, true)` |
| Handlers are plain exported functions, callable in-process | `recallMemory`, `searchIndex` (`recall.ts`), `getMemoriesByKeys` (`query.ts`), `rerankMemories` (`rerank.ts`), architecture handlers (`architecture.ts`) |
| Registry may depend only on state and paths | `[TR-S6]`, `fitness.test.ts:135`, `k1-structure.test.ts:107` |
| Config is read from `~/.total-recall/config.json` via `loadConfig()`; typed in `TotalRecallConfig` | `src/paths.ts:18,65` |
| Runtime dependencies today: only `@modelcontextprotocol/sdk` and `zod` | `package.json` |
| Highest assertion IDs in use: `TR-P9`, `TR-S18`, `TR-W12`, `TR-Q17` | `grep -rhoE "\[TR-[A-Z]+[0-9]+\]" architecture/adl` |

## §2 Stage 1 — Composite tools (one PR, no new dependency)

### 1.1 New module `src/tools/composite.ts`

Imports only sibling handlers (`./recall.js`, `./rerank.js`, `./query.js`) and `./registry.js`. Exports `recallPipeline`, `dedupCheck`, `register(server, specFields)`.

**`recall_pipeline`**

```ts
const recallPipelineSchema = {
  query: z.string(),
  limit: z.number().int().min(1).max(20).default(5).describe('Memories returned after reranking.'),
  candidates: z.number().int().min(1).max(MAX_RERANK_KEYS).default(30).describe('Keys taken from recall_memory before reranking.'),
  summary: z.boolean().default(true).describe('Return summaries (default) or full bodies.'),
  maxChars: z.number().int().min(500).max(50_000).default(8_000).describe('Hard cap on the total characters returned.'),
  since: z.string().optional(),
  before: z.string().optional(),
  excludeJournal: z.boolean().default(true),
};
```

`MAX_RERANK_KEYS`: export it from `rerank.ts` (`export const MAX_RERANK_KEYS = MAX_KEYS`) rather than duplicating the number.

Steps, in order:

1. `recallMemory({ query, limit: candidates, since, before, excludeJournal, full: false })` → candidate keys. With `full: false` this bumps nothing (`recall.ts:126`).
2. If ≥ 2 candidates: `rerankMemories({ query, keys, limit })`. Without an embedder it does **not** throw: it returns every key at score 0, in recall order, and ignores `limit`. So `recall_pipeline` must (a) set `reranked = results.some(r => r.score > 0)`, and (b) always `slice(0, limit)` itself. With a cold vector store and `candidates` > 50, only 50 candidates get a fresh embedding per call (`MAX_FRESH_EMBEDS_PER_CALL`); the rest score 0 and sink. The default `candidates: 30` stays under that. Say so in the `candidates` description.
3. `getMemoriesByKeys({ keys: top, summary })`: this is the only step that bumps access counts, and only for the keys returned.
4. Truncate bodies so the sum stays ≤ `maxChars`; set `truncated: true` when it did.

Result: `{ query, reranked, truncated, results: [{ key, title, category, tags, updated, score, body }] }`.
Annotation: `hints(false, false, false)` (same as `get_memories_by_keys`: it bumps access counts; through rerank it may also persist vectors).

**`dedup_check`**

```ts
const dedupCheckSchema = {
  title: z.string(),
  body: z.string().optional(),
  category: z.string().optional(),
  threshold: z.number().min(0).max(1).default(0.6),
};
```

Steps:

1. `searchIndex({ query: title + ' ' + first 300 chars of body, limit: 10, category })` — read-only, no file reads.
2. Score each hit by cosine similarity between term-frequency vectors of the candidate text and the hit's `title + preview`. `src/tfidf.ts` exports only `tokenize`, `tfidfSearch` and index maintenance, no similarity function, so add a small private `cosine(a: string, b: string)` in `composite.ts` built on `tokenize`. Do not use embeddings here (keeps it deterministic and fast).
3. Verdict: `duplicate` if best ≥ threshold and titles normalise equal; `similar` if best ≥ threshold; `new` otherwise. "Normalise" means: lower-case, Unicode NFKD with diacritics stripped (vault content includes Romanian), punctuation and repeated whitespace collapsed. Put it in a named function so the tests can target it.
4. `cosine` returns 0, never `NaN`, when either side has no tokens (empty body, a title made only of stopwords or punctuation).

Result: `{ verdict, best: { key, title, score } | null, others: [...] (max 5) }`.
Annotation: `READ`.

### 1.2 Wiring

- `src/server.ts`: `import { register as registerComposite } from './tools/composite.js'`; call `registerComposite(server, spec.enabled)` after `registerRerank(server)`.
- `src/tools/registry.ts`: add `recall_pipeline: hints(false, false, false)` and `dedup_check: READ` to `TOOL_ANNOTATIONS`.
- `src/server.ts` instructions string: "(22 tools)" → "(24 tools)"; add one sentence: "For a single question prefer recall_pipeline; before store_memory call dedup_check."
- The capture rule "Check for duplicates before storing" is changed once, in step 1.2b, not by hand in four places.

### 1.2b One duplicate check in code, one source for the rule text

The rule appears today in four places, with wording that has already drifted:

| Place | Kind | Current text |
|---|---|---|
| `src/host-context.ts:21` (`WORKFLOW_RULES`) | generated at runtime (MCP resource/prompt for hookless hosts) | "Check for duplicates with search_index before storing." |
| `hooks/scripts/load-memory-index.sh:81-85` | generated at runtime (SessionStart hook, hard-coded in a bash string) | "Check for duplicates before storing" — and this copy lacks the importanceScore and `org` rules that `host-context.ts` has |
| `plugins/total-recall/CLAUDE.md:154` | static Markdown read by the host | "Check for duplicates with `search_index` before storing." |
| `skills/memory-workflow/SKILL.md:28` | static Markdown read as a skill | "**Check for duplicates** with `search_index` before storing" |

Three layers, in this order:

**(a) The check runs inside `store_memory` (the guardrail; the text becomes advice).**

- `src/tools/store.ts` `storeMemory`: before writing, call `dedupCheck({ title, body: content, category })` from `./composite.js`.
- New optional schema field `onDuplicate: z.enum(['warn', 'refuse']).default('warn')` in `storeMemorySchema`.
- `warn`: write as today and add `possibleDuplicates: [{ key, title, score }]` (only when the verdict is `duplicate` or `similar`) to the result at `store.ts:377`. `refuse` with verdict `duplicate`: throw `Error('Possible duplicate of <key>; update_memory it or pass onDuplicate=warn')`, nothing written.
- Skip the check on the `import_memories` path (it calls `storeMemory` directly; add an internal `skipDedup: true` argument, not in the Zod schema. 1b introduces this pattern; §3.3 reuses it later for `trackAccess`, which does not exist yet when 1b is built).
- Dependency direction: `store.ts` → `composite.ts` → `recall.ts`. Confirm `composite.ts` does not import `store.ts` (no cycle); add both to the allowed list in `src/__tests__/architecture/k1-structure.test.ts`.
- Performance: `dedupCheck` uses `search_index` only (no file reads). Re-run the `[TR-P6]` load test (`scripts/loadtest.ts`, budget in `scripts/loadtest-budget.json`); if store throughput drops under budget, gate the check on `memIndex` size or make it `onDuplicate: 'off'` by default and record that decision here. If `off` becomes the default, the release note and `docs/TOOLS.md` must say that `store_memory` no longer checks duplicates unless asked. The capture-rule text in (b) must then drop "store_memory also reports possible duplicates itself", and the sync test in (c) must check for that.
- ADL (`capabilities.adl` or `data-governance.adl`, wherever store rules live):

  ```text
  ASSERT(store_memory reports possible duplicates found by dedup_check, and with onDuplicate=refuse writes nothing for a duplicate) # [TR-W13]
  ```

  Because this takes `TR-W13`, the Stage 3 IDs in §3.5 shift to `TR-W14` / `TR-W15`.
- Tests in `src/__tests__/composite.test.ts`: `[TR-W13]` warn path returns `possibleDuplicates` and writes; refuse path writes no file and leaves `memIndex` unchanged; import path writes without checking.

**(b) One source for the runtime-generated text (two places).**

- New leaf module `src/capture-rules.ts` (no local imports, like `src/spec/config.ts`):

  ```ts
  export const CAPTURE_RULES: readonly string[] = [
    'Call store_memory directly from the main agent, never from a subagent.',
    'Before storing, call dedup_check; store_memory also reports possible duplicates itself.',
    'Start every memory with an Executive Summary that says WHY it matters, not just WHAT.',
    'Set importanceScore (0.3 low, 0.7 high, 1.0 critical).',
    'Preferred categories: architecture, decisions, troubleshooting, meetings, knowledge, journal.',
    'Tag a memory `org` only if it is meant for teammates; never put secrets or personal data in it.',
  ];
  export const renderCaptureRules = (heading = '### Capture rules') =>
    [heading, ...CAPTURE_RULES.map((r) => `- ${r}`)].join('\n');
  ```

- `src/host-context.ts`: replace the six capture lines inside `WORKFLOW_RULES` with `renderCaptureRules()`.
- `package.json`: new script `"build:capture-rules": "./node_modules/.bin/esbuild src/capture-rules.ts --bundle --platform=node --format=esm --outfile=dist/capture-rules.mjs"`, appended to the `build` chain.
- `install.sh:311`: add `capture-rules.mjs` to `DIST_ARTIFACTS`.
- New `hooks/scripts/print-capture-rules.mjs`: `import { renderCaptureRules } from '../../dist/capture-rules.mjs'; process.stdout.write(renderCaptureRules('### Capture Rules'));` (same import pattern as `architecture-summary.mjs:14`).
- `hooks/scripts/load-memory-index.sh`: before building `INSTRUCTIONS`, `CAPTURE_RULES=$("$NODE_BIN" "$SCRIPT_DIR/print-capture-rules.mjs" 2>/dev/null || printf '%s' '### Capture Rules\n- Check for duplicates before storing')` and put `$CAPTURE_RULES` where lines 81-85 are. The fallback keeps the hook working if `dist/` is missing. Note: the hook's text gains the importanceScore and `org` lines; this is intended (it ends the drift).
- Tests: extend `src/__tests__/spec-hooks.test.ts` (or a new `capture-rules.test.ts`): run the hook script against a temp vault and assert its output contains every `CAPTURE_RULES` line; assert `WORKFLOW_RULES` contains every line.

**(c) A sync test for the two static Markdown files.**

- New test `src/__tests__/capture-rules-sync.test.ts`: read `plugins/total-recall/CLAUDE.md` and `skills/memory-workflow/SKILL.md`; for each, assert it mentions `dedup_check` and does not still say "with `search_index` before storing". Keep the check to key phrases, not whole lines, so the Markdown can keep its own formatting.
- Then edit both files by hand once: `CLAUDE.md:154` → "Check for duplicates with `dedup_check` before storing (store_memory also reports them)."; `SKILL.md:28` → "**Check for duplicates** with `dedup_check` before storing; `store_memory` also reports possible duplicates".
- Not chosen: regenerating the Markdown between `<!-- capture-rules:start/end -->` markers. More machinery for two files; revisit if a third static copy appears.

Result: the duplicate check has one implementation, called by `dedup_check` and by `store_memory`; the rule text has one source for the two runtime places, and a test guards the two static ones.

### 1.3 Count and doc updates (mechanical)

| File | Change |
|---|---|
| `src/__tests__/index.test.ts:1759-1762` | 22 → 24 |
| `src/__tests__/integration/server.integration.test.ts:109` | "22 documented tools (17 core + 5 spec-driven …)" → "24 … (19 core + 5 spec-driven …)"; add both names to the expected list |
| `src/__tests__/integration/schema-parity.integration.test.ts:271-272` | `/\(22 tools\)/` → `/\(24 tools\)/` |
| `src/__tests__/plugin-manifest.test.ts:11` | comment 22 → 24 |
| `README.md`, `README-ro.md`, `docs/TOOLS.md`, `plugins/total-recall/CLAUDE.md`, `plugins/total-recall/GEMINI.md` | tool count, plus a `docs/TOOLS.md` entry for each new tool (schema, result, annotation) |
| Code comments saying "17 core tools" / "the 17 tool handlers" | `grep -rn "17 " src/server.ts src/tools/registry.ts` → 19 |

### 1.4 ADL and tests

Add to `architecture/adl/capabilities.adl`:

```text
ASSERT(recall_pipeline returns at most limit memories, reranks at most MAX_RERANK_KEYS candidates and never exceeds maxChars) # [TR-P10]
ASSERT(recall_pipeline and dedup_check call only existing handlers and add no file reads beyond get_memories_by_keys) # [TR-P11]
```

New test file `src/__tests__/composite.test.ts`, every `it` carries its ID:

- `[TR-P10]` limit, candidate cap (pass `candidates: 500` → rejected by schema), `maxChars` truncation, `truncated` flag.
- `[TR-P10]` no embedder (mock `embed()` to return `null`) → `reranked: false`, recall order kept, no error, **and `results.length ≤ limit`** (rerank ignores `limit` in that branch; this test catches a pipeline that trusts it).
- `[TR-P11]` access counts change only for returned keys (snapshot `memIndex[key].accessCount` before/after), including when there is no embedder.
- `[TR-P11]` `dedup_check` leaves every `accessCount` and the index files untouched.
- `dedup_check` verdicts: identical title → `duplicate`; same title with different case, punctuation or diacritics → `duplicate`; paraphrase → `similar`; unrelated → `new`.
- `dedup_check` edge cases: no `body`; title made only of stopwords (score 0, no `NaN`); `category` filter excludes a matching memory from another category; `threshold: 0` (every hit counts as at least `similar`) and `threshold: 1` (only an exact token match counts); empty vault → `new`, `best: null`.

Run: `npm test`, `npm run lint` (biome), the architecture check (`validate_architecture` must stay green: both new IDs have tests).

### 1.5 Measurement (decides whether Stage 3 is worth it)

Add `scripts/measure-retrieval.ts` (tsx), run on a copy of a real vault (`PERSONAL_VAULT` pointed at a temp copy). The script measures two different things; only the second decides Stage 3.

**(A) What Stage 1 saves** (reported, not a gate):

- For 20 fixed queries, compute (a) the JSON characters a client receives for the manual chain `search_index`(20) + `recall_memory`(10) + `rerank_memories` + `get_memories_by_keys(summary)`(5), and (b) the same for one `recall_pipeline` call.

**(B) What Stage 3 would add over Stage 1** (the gate):

- For each §3.4 use case, write it twice in the script: (i) as the sequence of MCP tool calls a model would make with the existing tools plus `recall_pipeline`/`dedup_check`, counting calls and the JSON characters returned to the client at each step; (ii) as one TypeScript function that calls the same handlers in-process and returns only the final answer. That function stands in for a `run_memory_script` body; no sandbox is needed to measure it.
- Record per use case: calls (i) vs 1, characters (i) vs (ii).

**Inputs, so the numbers can be reproduced:**

- The 20 queries and the §3.4 parameters (project, date, system ID) are fixed in the script, not typed at run time.
- Vault: at least 200 memories across at least 4 categories, plus an ADL system with at least 10 requirements for the "requirements without a test" case. Record the memory count per category and whether an embedder was available. If the real vault is smaller, say so in the metrics file rather than padding it with synthetic memories.
- Run once with the embedder and once without (rerank degrades to recall order), since the character counts differ.

Write `metrics/retrieval-pipeline-YYYY-MM-DD.json` with: vault description, (A) per-query and median ratios with call counts (4 vs 1), and (B) per use case calls and characters.

**Gate for Stage 3:** go ahead only if, for at least one §3.4 use case, (B) shows ≥ 5 tool calls replaced by one **and** ≥ 3× fewer characters reaching the client, **and** the maintainer confirms that use case has come up in real sessions (name one, or a memory that records one). A high (A) ratio alone is not a reason for Stage 3: it shows that Stage 1 already covers that chain. Record the decision as a `decisions` memory and in this plan.

## §3 Stage 3 — `run_memory_script` (experimental, off by default)

(Stage 2 is the measurement above; it has no code of its own.)

### 3.1 Dependency decision

Use **`quickjs-emscripten`** (MIT, WebAssembly, no native build, works on every platform the plugin supports). Do **not** use `node:vm` (not a security boundary) and do not use `isolated-vm` (native addon, build failures on install, would join `better-sqlite3` as a second native optional dependency).

- Add to `optionalDependencies` in `package.json`, exactly like the embedding deps; if it fails to load, the tool is not registered and `get_stats` reports `scriptTool: "unavailable"`.
- Load it with a dynamic `import()` inside `registerScript`, which runs only when `config.scriptTool === true`. With the flag off, the server never loads the WebAssembly module, so startup time is unchanged (check with `scripts/startup-bench.ts`). Install size still grows for everyone who installs optional deps; record the measured size in the PR.
- Add its typing to `src/optional-deps.d.ts`.
- Run `license-checker` (already a dev dependency) and record the result in the PR.

### 3.2 Config flag

`src/paths.ts` `TotalRecallConfig`: add

```ts
// Experimental: register run_memory_script. Off unless set to true.
scriptTool?: boolean;
```

`src/server.ts`: `if (loadConfig().scriptTool === true) registerScript(server)`. With the flag off, the tool count stays 24 and every count test above is unchanged. Add one integration test that turns the flag on and expects 25.

### 3.3 Module `src/tools/script.ts`

Schema:

```ts
const runMemoryScriptSchema = {
  code: z.string().max(8_000).describe('JavaScript (ES2023) body of an async function. Use the global `memory` API; `return` the result.'),
  timeoutMs: z.number().int().min(100).max(5_000).default(2_000),
};
```

Execution, step by step:

1. Create a fresh QuickJS runtime per call. Limits: memory 32 MiB, stack 512 KiB, interrupt handler that stops at `timeoutMs`.
2. Expose **one** global, `memory`, with these async functions, each a thin bridge to an existing handler, with its arguments validated by that handler's existing Zod schema before the call:
   - `memory.search(args)` → `searchIndex`
   - `memory.recall(args)` → `recallMemory` **with access-count bumps suppressed** (see 3.3.4)
   - `memory.get(keys, { summary })` → `getMemoriesByKeys`, bumps suppressed
   - `memory.related(key)` → `getRelatedMemories`
   - `memory.timeline(args)` → `getTimeline`
   - `memory.list(args)` → `listMemories`
   - `memory.trace(id)`, `memory.architecture(args)` → only when the spec-driven tools are enabled
   No `store`, `update`, `delete`, `import`, `prune`, `rebuild`, `confirm`, `index_architecture`, `validate_architecture`.
3. No `require`, `import`, `fetch`, timers, `process`, or filesystem exist in the runtime (QuickJS provides none unless added; add none).
4. Access counts: add an internal option `{ trackAccess: false }` to `recallMemory` and `getMemoriesByKeys` (default `true`, so every existing caller is unchanged). The script bridge always passes `false`. This keeps `run_memory_script` truly read-only, so its annotation is `READ`. `rerank_memories` is deliberately not bridged: it persists vectors (`rerank.ts`), which would break `[TR-W15]`.
5. Cap per call: at most 50 bridge calls and 200 000 characters returned across all bridge calls; past either, the script is stopped with an error naming the cap.
6. The value the script returns is JSON-serialised; if it is longer than 20 000 characters, it is truncated and `truncated: true` is set.
7. Errors from the script come back as a normal `isError` result through `wrapHandler` (paths already redacted there).

Result: `{ result, truncated, bridgeCalls, elapsedMs }`.

### 3.4 Use cases to cover in docs and tests

- "All decisions about project X since a date, grouped by tag": `search` + `get` in a loop, grouped in the script.
- "Requirements without a test": `trace` over every requirement of a system, filter in the script.
- "Candidate duplicates": pairwise compare of titles inside one category.

### 3.5 ADL and tests

New file `architecture/adl/script-sandbox.adl` (component `Script Sandbox AS script`, inside `Tools`):

```text
DEFINE CONST MAX_SCRIPT_MS = 5000
DEFINE CONST MAX_BRIDGE_CALLS = 50
ASSERT(run_memory_script exposes no write handler to the script) # [TR-W14]
ASSERT(run_memory_script leaves memory files, index files and access counts unchanged) # [TR-W15]
ASSERT(A script stops within MAX_SCRIPT_MS and after at most MAX_BRIDGE_CALLS bridge calls) # [TR-P12]
ASSERT(Script Sandbox depends only on the tool handlers, registry and the optional QuickJS module) # [TR-S19]
ASSERT(run_memory_script is registered only when config.scriptTool is true and QuickJS loads) # [TR-C14]
```

Before writing, re-check that these IDs are still free (`grep -rn "TR-W13\|TR-W14\|TR-W15\|TR-P12\|TR-S19\|TR-C14" architecture`).

Tests (`src/__tests__/script.test.ts`, IDs in each `it`):

- `[TR-W14]` `typeof memory.store === 'undefined'` for every write name; attempting `globalThis.require`, `fetch`, `process` → undefined.
- `[TR-W15]` hash every file in a temp vault plus `index.json` before/after a script that calls every bridge function → identical.
- `[TR-P12]` `while(true){}` stops by `timeoutMs`; a 51-call loop stops at the cap; a 1 GiB string allocation stops at the memory limit.
- `[TR-S19]` add the module to `k1-structure.test.ts` with its allowed imports.
- `[TR-C14]` flag off → tool absent; flag on and QuickJS missing (mock the import) → tool absent and `get_stats` says unavailable.
- Mutation testing: add `src/tools/script.ts` to the Stryker config the repo already uses; the guards in 3.3 (caps, missing write functions) must survive no mutant.

Docs: `docs/TOOLS.md` (flag, API, limits, examples from 3.4), `docs/THREAT-MODEL.md` (new entry: untrusted model-written code; mitigations = no write bridge, no I/O, CPU/memory/call caps, off by default).

## §4 Stage 4 — Proposed writes as a plan (not scheduled)

The script may return `{ plan: [{ op: 'store' | 'update' | 'delete', args }] }`. The server validates each entry with the target tool's schema and returns it **without applying it**. The client applies it with the existing tools, so `confirm=true`, the `no-prune` guard and the privacy filter keep applying. Decide after Stage 3 has been used for a while.

## §5 Order and done criteria

Four PRs, merged in the order **1a → 2 → 1b → 3**. 2 and 1b both depend only on 1a, so they can be worked on in parallel. Cut each branch from `main` once the PR it depends on is merged; do not stack branches on unmerged work.

| # | PR | Branch | Scope (plan sections) | Depends on | Done when |
|---|---|---|---|---|---|
| **1a** | composite tools | `feat/ptc-1a-composite-tools` | §2 1.1, 1.2 (wiring only, without 1.2b), 1.3, 1.4 | — | 24 tools; `recall_pipeline` and `dedup_check` documented in `docs/TOOLS.md`; `[TR-P10]` `[TR-P11]` tests green; `npm test`, lint and architecture check green. Adds tools only, changes no existing behaviour. |
| **2** | measurement | `feat/ptc-2-measure-retrieval` | §2 1.5 | 1a | `scripts/measure-retrieval.ts` and `metrics/retrieval-pipeline-*.json` committed, with both (A) and (B) from §2 1.5 and the vault description; go/no-go for Stage 3 recorded in this plan and as a `decisions` memory |
| **1b** | duplicate check in `store_memory` + one source for capture rules | `feat/ptc-1b-store-dedup-capture-rules` | §2 1.2b (a), (b), (c) | 1a (`composite.ts`) | `store_memory` reports `possibleDuplicates`, `onDuplicate=refuse` writes nothing; `[TR-W13]` tests green; `[TR-P6]` load budget green (or the `off` fallback decided, §6 item 4); hook and `host-context.ts` render rules from `dist/capture-rules.mjs`; `install.sh` ships it; sync test guards `CLAUDE.md` and `SKILL.md`. Changes existing behaviour: release note required. |
| **3** | `run_memory_script` (only if 2 says go) | `feat/ptc-3-run-memory-script` | §3 | 1a, 2 | flag off: tool list unchanged (24); flag on: 25 tools and the §3.5 tests green; `docs/THREAT-MODEL.md` updated |
| — | proposed writes | — | §4 | 3 | separate plan, if ever |

If 2 says no-go, the plan ends after 1b (three PRs).

### Model per PR

The plan describes code that was only partly read when it was written (three assumptions were already wrong: `tfidf.ts` has no similarity function, the capture rule lives in four files, and `rerankMemories` does not throw without an embedder). Whatever the model, it must stop and report when the code contradicts the plan, not follow the plan literally. Every PR gets a `/code-review` before merge.

| PR | Implement with | Review with | Why |
|---|---|---|---|
| **1a** | Haiku for the mechanical part (1.3 counts and docs, `TOOL_ANNOTATIONS`, wiring in `server.ts`); Sonnet for `composite.ts` and its tests | Sonnet | `recall_pipeline` has edge cases (rerank unavailable, `maxChars` truncation, access counts bumped only for returned keys) that `[TR-P11]` checks against internal state |
| **2** | Haiku | a person checks the numbers | Isolated script, no product effect; a wrong measurement would decide Stage 3 wrongly |
| **1b** | Sonnet | Opus | Changes `store_memory`, the SessionStart hook, the build and `install.sh`; needs the `[TR-P6]` load budget and no import cycle |
| **3** | Opus | Opus, plus a person on `docs/THREAT-MODEL.md` | Security code: sandbox limits, model-written code on the server, async QuickJS bridge, mutation testing must leave no surviving mutant in the guards |

Do not run 1b or 3 at low effort. Take the §6 decisions before starting 1b, so the implementing model does not silently adopt the plan's defaults.

## §6 Decisions for the maintainer

1. Names: `recall_pipeline` / `dedup_check` / `run_memory_script` — keep or rename.
2. Whether `recall_pipeline` bumps access counts (this plan: yes, for returned keys only, matching `get_memories_by_keys`).
3. The Stage 3 gate (§2 1.5 B): ≥ 5 calls replaced and ≥ 3× fewer characters for at least one §3.4 use case that has come up in real sessions. Before PR 2, also say which §3.4 use case you expect to matter most, so the measurement starts with it.
4. `store_memory`'s default when it finds a duplicate: `warn` (this plan) or `refuse`; and whether to fall back to `off` if the `[TR-P6]` load budget fails (1.2b a). `warn` is the default here because `refuse` would break existing callers that store and never read the result. `refuse` stays available per call.
5. QuickJS as an optional dependency (licence MIT, adds a WebAssembly blob of roughly 1 MB to installs that have optional deps enabled — confirm the size at PR time).

## §7 Review log

**2026-12-15: external LLM review.** It was mostly praise. What was taken, what was not:

| Point | Outcome |
|---|---|
| Gate: "real use case" is vague | Taken, and widened: the old gate measured what Stage 1 saves (A), which says nothing about Stage 3. The new gate (§2 1.5 B) measures the §3.4 use cases and needs one confirmed real occurrence. |
| Measurement vault must be big and varied enough | Taken: minimum size, fixed inputs, runs with and without an embedder, vault described in the metrics file (§2 1.5). "Statistically significant" over 20 queries was not taken: the gate uses medians and per-use-case counts, not a hypothesis test. |
| Release note if the dedup default falls back to `off` | Taken (§2 1.2b a), together with the effect on the capture-rule text and the sync test. |
| QuickJS must not burden users who don't enable Stage 3 | Taken: dynamic import behind the flag; startup bench (§3.1). |
| Access counts in `recall_pipeline` | The review's wording was confused (it said `getMemoriesByKeys` should "match the recallMemory call"), but checking it turned up a real error the review missed: `rerankMemories` does not throw without an embedder and ignores `limit` in that case. Fixed in §2 1.1 step 2, §1 and the `[TR-P10]` test. |
| `dedup_check` tests must be thorough | Taken, with specific cases (§2 1.4): normalisation including diacritics, empty or stopword-only input, threshold bounds, category filter, empty vault. |
| Decide `warn` vs `refuse` | Already in §6; reason for `warn` added. |

Found while checking the review (not raised by it): `MAX_RERANK_KEYS` is not exported in TypeScript; 1b's `skipDedup` cited a `trackAccess` pattern that only exists after Stage 3; `rerank_memories` writes vectors, so it is kept out of the script bridge.
