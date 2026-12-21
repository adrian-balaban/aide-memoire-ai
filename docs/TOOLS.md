# 🛠️ The 22 MCP tools

You rarely call these by name: say *"remember that…"*, *"what did we decide about…"*, *"forget …"* and the model picks the tool. Searches run against an in-memory index; only the tools that return a full body (`get_memories_by_keys`, `recall_memory` with `full=true`) read the files.

[← README](../README.md)

| Tool | Group | What it does | Notes |
| --- | --- | --- | --- |
| `store_memory` | Store | Create a memory | Goes to the org vault when tagged `org`. Overwriting needs `force=true` and archives the old version; refused on `no-prune` memories |
| `recall_memory` | Search | Hybrid search | TF-IDF × decay, fused with vectors (RRF) when semantic search is on |
| `search_index` | Search | Metadata search | Reads no files and does not count as an access |
| `list_memories` | Read | Browse | Paginated, filter by tag or category |
| `get_memories_by_keys` | Read | Fetch by key | Full body or executive summary; LRU-cached |
| `get_stats` | Read | Health check | Totals, cache, latency percentiles, the last 10 errors, and whether vector search is on |
| `get_timeline` | Read | Chronological view | Grouped by modification date |
| `get_related_memories` | Read | Find related | Tag similarity with a category boost, plus shared `elements` |
| `update_memory` | Modify | Edit | Keeps `created`, appends to session history (last 50), re-embeds when needed |
| `delete_memory` | Modify | Delete | Refuses `no-prune` memories unless `force=true` |
| `confirm_memory` | Modify | Feedback | `useful=true` / `false` raises or lowers retention |
| `rebuild_index` | Modify | Rescan the vaults | Keeps access statistics |
| `prune_memories` | Modify | List stale memories | Lists candidates only; never deletes. Skips `no-prune` |
| `rerank_memories` | Re-rank | Semantic rerank | Reorders up to 200 keys by similarity to a query |
| `export_memories` | Bulk | Export to JSON | Filter by keys, category or tag. An unreadable body becomes an `{key, error}` entry, never empty content |
| `import_memories` | Bulk | Import from JSON | Skips existing keys unless `force=true`; skips error entries |
| `delete_memories` | Bulk | Delete many | Needs `confirm=true`; a protected key is reported and the rest continue |
| `index_architecture` | Architecture | Index ADL files | One summary memory per system. See [SPEC-DRIVEN.md](SPEC-DRIVEN.md) |
| `get_architecture_context` | Architecture | Element context | Rules, relationships, decisions, failures and guardrails for one element |
| `trace` | Architecture | Requirement → tests | Requirement, assertion or element → assertions → tests → results and decisions |
| `get_architecture_history` | Architecture | Change log | Architecture changes in time order |
| `validate_architecture` | Architecture | Coverage check | Every tagged assertion has a test carrying its ID; failures are stored |

**Context cost.** The definitions the server sends with `tools/list` are about 16,800 characters for all 22 tools, roughly 4,200 to 4,800 tokens (a characters-per-token estimate, measured on 1.6.8; the 1.8.x index cap changes configuration, not tool schemas). With `specDriven.enabled: false` there are 17 tools and about 11,200 characters, roughly 2,800 to 3,200 tokens, so switching spec-driven off saves about 1,400 to 1,600 tokens per session. `store_memory` alone is about 2,700 characters.

The five architecture tools are on by default. Switch them off one by one (`specDriven.tools`) or all together (`specDriven.enabled: false`, which also removes the optional spec fields from the other tools).

## Retrieval order (cheapest first)

1. Read the index injected at session start (already in context, free).
2. `get_memories_by_keys(summary=true)` for a key you found there.
3. `get_memories_by_keys(summary=false)` when you need the full text.
4. `search_index` when the key is not in the index (metadata only, no file reads).
5. `recall_memory(full=false)`, then `full=true` if you need content.

The source is [the memory-workflow skill](../plugins/aide-memoire-ai/skills/memory-workflow/SKILL.md).

## Export format

`export_memories` returns the archive in its answer (there is no file argument, so a large vault passes through the model's context):

```json
{
  "count": 1,
  "errors": 0,
  "memories": [
    {
      "key": "decisions/db-choice",
      "title": "Prefer PostgreSQL for relational data",
      "content": "## Executive Summary\n\nPrefer PostgreSQL…",
      "category": "decisions",
      "tags": ["architecture", "database"],
      "importanceScore": 0.8,
      "author": "adrianb",
      "sessions": ["…"],
      "created": "2026-06-01T10:00:00Z",
      "updated": "2026-06-15T14:30:00Z",
      "isOrg": false
    }
  ]
}
```

Spec-driven fields (`system`, `elements`, …) are added when the memory has them. Not exported: `accessCount`, `lastAccessed`, `confirmations`, `flags`, `supersededAt` and the archived versions in `.superseded/`, so retention scoring starts again after an import. It is plain JSON, so `jq '.memories[] | {key, title}'` or DuckDB's `read_json` work on it directly.

## Argument reference

Generated from the server's own `tools/list` schemas (22 tools, 98 arguments) so it matches the code. Error responses are not described by the schemas; check each tool's result for an error flag before relying on it. Regenerate after changing a tool: build the plugin, send `initialize` then `tools/list` to `node dist/index.js` over stdio, and render the schemas.

### `store_memory`

Store a new memory in the vault. Routes to org vault if tagged "org". Errors if a memory with the same key already exists — use update_memory, or pass force=true to overwrite (preserves created/accessCount). force=true is refused if the existing memory is tagged "no-prune" (immortal) — use update_memory to amend or delete_memory(force=true) then re-store.

| Argument | Type | Required | Description |
|---|---|---|---|
| `title` | string | yes |  |
| `content` | string | yes | Full markdown content including executive summary. |
| `tags` | array | no |  |
| `category` | string | no | Default: `"knowledge"`. |
| `importanceScore` | number | no | Default: `0.5`. |
| `sessionId` | string | no |  |
| `author` | string | no |  |
| `force` | boolean | no | Overwrite an existing memory with the same key (preserves created/accessCount). Default: `false`. |
| `key` | string | no | Explicit memory key (overrides the title/category-derived key). Used by import_memories to preserve the original location on a round-trip; rarely set by hand. |
| `created` | string | no | ISO timestamp to record as the creation time (import_memories round-trip). Omit to stamp now. |
| `updated` | string | no | ISO timestamp to record as the last-updated time (import_memories round-trip). Omit to stamp now. |
| `sessions` | array | no | Pre-existing session history to carry over (import_memories round-trip). The current sessionId is appended (deduped, capped at 50). |
| `system` | string | no | System the memory belongs to, e.g. "make-the-grade". |
| `artifact` | string | no | Kind of artifact the memory is about. |
| `elements` | array | no | Architecture elements it is about: "adl:&lt;component&gt;", "assert:&lt;ID&gt;". |
| `requirements` | array | no | Requirement IDs from the spec, e.g. "REQ-7". |
| `sourcePath` | string | no | Repo-relative path of the spec/ADL file this memory summarises (a pointer, not a copy). |
| `sourceRev` | string | no | Git commit of that file when the memory was written. |
| `status` | string | no | Decision/spec status, or failed/resolved for a fitness result. |
| `supersedes` | string | no | Key of the memory this one replaces. |

### `recall_memory`

Full-text TF-IDF search with Ebbinghaus decay. Fuses with vector search via Reciprocal Rank Fusion when the optional embedding deps are installed (set hybrid=false to force TF-IDF only).

| Argument | Type | Required | Description |
|---|---|---|---|
| `query` | string | yes |  |
| `full` | boolean | no | Default: `false`. |
| `since` | string | no | Relative (7d, 2w, 1m) or ISO date. Lower bound on updated. |
| `before` | string | no | Relative (7d, 2w, 1m) or ISO date. Upper bound on updated (exclusive); combine with since for a date range. |
| `minScore` | number | no | Minimum score; drop results below this. Default 0 = no filtering. Scores are NOT comparable across hybrid modes (RRF-fused scores are tiny; use hybrid=false for predictable TF-IDF thresholds). Default: `0`. |
| `limit` | number | no | Default: `10`. |
| `excludeJournal` | boolean | no | Default: `true`. |
| `hybrid` | boolean | no | Fuse TF-IDF with vector search (RRF) when available. Default: `true`. |
| `elements` | array | no | Only memories linked to one of these architecture elements (e.g. "adl:org-vault", "assert:TR-S2", "REQ-7"); a parent such as "adl:testing" also matches its children. |

### `search_index`

Lightweight metadata-only search (no file reads). Returns key, title, preview, score.

| Argument | Type | Required | Description |
|---|---|---|---|
| `query` | string | yes |  |
| `limit` | number | no | Default: `20`. |
| `since` | string | no | Relative or ISO date. Lower bound on updated. |
| `before` | string | no | Relative or ISO date. Upper bound on updated (exclusive); combine with since for a date range. |
| `minScore` | number | no | Minimum TF-IDF score; drop results below this. Default 0 = no filtering. Default: `0`. |
| `excludeJournal` | boolean | no | Drop journal entries (auto-appended daily logs). Default true. Default: `true`. |
| `category` | string | no |  |
| `tags` | array | no |  |
| `elements` | array | no | Only memories linked to one of these architecture elements (e.g. "adl:org-vault", "assert:TR-S2", "REQ-7"); a parent such as "adl:testing" also matches its children. |

### `list_memories`

Metadata-only listing with optional category/tag filter.

| Argument | Type | Required | Description |
|---|---|---|---|
| `category` | string | no |  |
| `tag` | string | no |  |
| `limit` | number | no | Default: `50`. |
| `offset` | number | no | Skip the first N results (for pagination; combine with limit). Default: `0`. |

### `get_memories_by_keys`

Batch fetch by keys. Use summary=true for executive summary only (~500 chars).

| Argument | Type | Required | Description |
|---|---|---|---|
| `keys` | array | yes |  |
| `summary` | boolean | no | Default: `false`. |

### `get_stats`

Total memories, by-category breakdown, cache stats, performance percentiles.

*No arguments.*

### `get_timeline`

Chronological view with date grouping and optional filtering.

| Argument | Type | Required | Description |
|---|---|---|---|
| `since` | string | no | Relative or ISO date. Lower bound on updated. |
| `before` | string | no | Relative or ISO date. Upper bound on updated (exclusive); combine with since for a date range. |
| `limit` | number | no | Default: `50`. |
| `offset` | number | no | Skip the first N results (for pagination; combine with limit). Default: `0`. |
| `category` | string | no |  |

### `get_related_memories`

Jaccard similarity on tags with same-category boost.

| Argument | Type | Required | Description |
|---|---|---|---|
| `key` | string | yes |  |
| `limit` | number | no | Default: `10`. |
| `includeContent` | boolean | no | Default: `false`. |

### `prune_memories`

List low-retention candidates using Ebbinghaus model. Does NOT auto-delete. Excludes memories tagged "no-prune" (immortal, e.g. ADRs).

| Argument | Type | Required | Description |
|---|---|---|---|
| `threshold` | number | no | Default: `0.1`. |
| `limit` | number | no | Default: `20`. |

### `update_memory`

Update content, tags, or importanceScore of an existing memory.

| Argument | Type | Required | Description |
|---|---|---|---|
| `key` | string | yes |  |
| `content` | string | no |  |
| `tags` | array | no |  |
| `importanceScore` | number | no |  |
| `sessionId` | string | no |  |
| `system` | string | no | System the memory belongs to, e.g. "make-the-grade". |
| `artifact` | string | no | Kind of artifact the memory is about. |
| `elements` | array | no | Architecture elements it is about: "adl:&lt;component&gt;", "assert:&lt;ID&gt;". |
| `requirements` | array | no | Requirement IDs from the spec, e.g. "REQ-7". |
| `sourcePath` | string | no | Repo-relative path of the spec/ADL file this memory summarises (a pointer, not a copy). |
| `sourceRev` | string | no | Git commit of that file when the memory was written. |
| `status` | string | no | Decision/spec status, or failed/resolved for a fitness result. |
| `supersedes` | string | no | Key of the memory this one replaces. |

### `delete_memory`

Delete a memory from the vault and index. Refuses memories tagged "no-prune" unless force=true is passed.

| Argument | Type | Required | Description |
|---|---|---|---|
| `key` | string | yes |  |
| `force` | boolean | no | Override the no-prune tag guard (use to delete an immortal memory). Default: `false`. |

### `confirm_memory`

Confirm or flag a memory. useful=true increments confirmations (reinforces retention); useful=false increments flags (accelerates decay).

| Argument | Type | Required | Description |
|---|---|---|---|
| `key` | string | yes |  |
| `useful` | boolean | no | true = confirmation, false = flag. Default: `true`. |

### `rebuild_index`

Full re-scan of both vaults. Rebuilds inverted index. Pass forceReembed=true to additionally drop and re-embed every memory's vector at the current embedding model (one-shot bulk re-embed after a model switch).

| Argument | Type | Required | Description |
|---|---|---|---|
| `forceReembed` | boolean | no | Drop every stored vector and re-embed all memories at the current embedding model's dimension (one-shot bulk re-embed, e.g. after switching embedding model). Default false keeps rebuild_index cheap (reconcile + inverted rebuild only). Refuses without dropping if the embedder is unavailable. Default: `false`. |

### `rerank_memories`

Reorder a candidate list of memory keys by semantic similarity to a query using embeddings. Returns the same keys sorted by cosine score; pass full=true to include the memory body.

| Argument | Type | Required | Description |
|---|---|---|---|
| `query` | string | yes | The query to compare each candidate memory against. |
| `keys` | array | yes | Candidate memory keys (e.g. the top-N results from recall_memory or search_index). Capped at 200 keys; extras are dropped (preserving original order). |
| `limit` | number | no | Maximum number of keys to return. Default 0 returns all provided keys. Default: `0`. |
| `full` | boolean | no | Include the full memory content in the result. Default: `false`. |

### `export_memories`

Export memories as a portable JSON archive. Optionally filter by keys, category, or tag. Each entry includes the full body content and metadata needed for import_memories.

| Argument | Type | Required | Description |
|---|---|---|---|
| `keys` | array | no | Optional subset of memory keys to export. |
| `category` | string | no | Filter by category. |
| `tag` | string | no | Filter by tag (any memory that includes this tag). |

### `import_memories`

Import memories from a JSON archive produced by export_memories. Skips existing keys unless force=true.

| Argument | Type | Required | Description |
|---|---|---|---|
| `memories` | array | yes | Array of memory objects (key, title, content, category, tags, importanceScore, ...). |
| `force` | boolean | no | Overwrite existing memories with the same derived key. Default: `false`. |

### `delete_memories`

Bulk delete memories by key. Requires confirm=true. Refuses no-prune memories in the batch unless force=true is passed.

| Argument | Type | Required | Description |
|---|---|---|---|
| `keys` | array | yes |  |
| `force` | boolean | no | Override the no-prune tag guard for the batch. Default: `false`. |
| `confirm` | boolean | yes | Must be true to confirm the bulk deletion. |

### `index_architecture`

Index the ADL (*.adl) files of a project: stores or updates one architecture-index memory per system with its elements, assertions, relationships (from DEFINE COMMUNICATION) and the tests tagged with each assertion ID. Records the repo-relative path and commit, never the files. Re-running on unchanged files writes nothing.

| Argument | Type | Required | Description |
|---|---|---|---|
| `path` | string | yes | Project directory to scan (absolute, or relative to the server working directory). |
| `system` | string | no | System name to file everything under. Default: the ADL DEFINE SYSTEM id, else the directory name. |

### `get_architecture_context`

Architecture context from the index: without element, the system summary (domains, components, relationships, untested assertions, open failures, recent decisions and changes); with element, its ADL rules, relationships, linked decisions, failures and open questions, newest first.

| Argument | Type | Required | Description |
|---|---|---|---|
| `system` | string | yes |  |
| `element` | string | no | An element: "adl:&lt;domain&gt;.&lt;component&gt;", "assert:&lt;ID&gt;" (or a bare assertion ID). |
| `limit` | number | no | Default: `10`. |

### `trace`

Trace a requirement (REQ-7), assertion (TR-S2) or element (adl:org-vault) through ADL assertions to the tests that carry the assertion ID, recorded fitness results and decisions.

| Argument | Type | Required | Description |
|---|---|---|---|
| `id` | string | yes |  |
| `system` | string | no |  |

### `get_architecture_history`

architecture-changes memories for a system (optionally one element) in time order: what changed and why, plus when the architecture index was rebuilt.

| Argument | Type | Required | Description |
|---|---|---|---|
| `system` | string | yes |  |
| `element` | string | no | An element: "adl:&lt;domain&gt;.&lt;component&gt;", "assert:&lt;ID&gt;" (or a bare assertion ID). |
| `limit` | number | no | Default: `50`. |

### `validate_architecture`

Run the architecture check on a project: ADL coverage (every tagged assertion has a test carrying its ID). Each failure is stored as a fitness-result memory linked to its element; a later pass marks it resolved. CI stays the authority.

| Argument | Type | Required | Description |
|---|---|---|---|
| `path` | string | yes |  |
| `system` | string | no |  |
| `resolvedBy` | string | no | Key of the decision memory that fixed a previously failing check. |
| `record` | boolean | no | Store failures and resolutions as memories. Default: `true`. |
