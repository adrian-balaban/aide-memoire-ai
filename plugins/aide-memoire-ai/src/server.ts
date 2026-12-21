// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import * as path from 'path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { PERSONAL_VAULT, ORG_VAULT, DEFAULT_CATEGORIES, ensureDir, loadConfig } from './paths.js';
import { recordError } from './state.js';
import { parseSpecConfig } from './spec/config.js';
import { loadIndexes, scheduleSave, recalcIdfNow, markIndexFresh } from './persistence.js';
import { reconcileIndex } from './vault-scan.js';
import { startAutoReconcile } from './auto-reconcile.js';
import { autoInstallVectorDeps } from './vectorStore.js';
import { depsInstalled } from './embeddings.js';
// Phase 6.1-6.3: each tools/*.ts module owns its Zod schema + handler + a
// `register(server)` that wires them onto the McpServer via registerTool.
// server.ts no longer holds a monolithic hand-written schema block (6.3) nor a
// CallTool dispatch table (6.1) — the schema is co-located with the handler it
// validates, and registerTool's Zod safeParse closes the T3 scalar-tags class
// at the dispatch boundary (6.2). The CallToolResult envelope + the
// perf/error instrumentation that the old setRequestHandler(CallTool) owned
// live in tools/registry.ts wrapHandler.
import { register as registerStore } from './tools/store.js';
import { register as registerRecall } from './tools/recall.js';
import { register as registerQuery } from './tools/query.js';
import { register as registerMutate } from './tools/mutate.js';
import { register as registerRerank } from './tools/rerank.js';
import { register as registerBulk } from './tools/bulk.js';
import { register as registerArchitecture } from './tools/architecture.js';
import { register as registerHostContext, registerLegacyResourceAliases } from './host-context.js';
import { setToolListener, setCallObserver } from './tools/registry.js';
import { appendCallEvent, pruneTelemetry, telemetryEnabled } from './telemetry.js';
import { contentCache } from './lru-cache.js';
import { afterToolResult } from './org-sync.js';

// ─── Plugin metadata ─────────────────────────────────────────────────────────

// Injected at build time from package.json via esbuild --define. Falls back to
// reading package.json at runtime under `npm run dev` (tsx), where no define is set.
declare const __PLUGIN_VERSION__: string | undefined;
const PLUGIN_VERSION: string =
  typeof __PLUGIN_VERSION__ === 'string'
    ? __PLUGIN_VERSION__
    : require('../package.json').version;

// ─── Server setup ─────────────────────────────────────────────────────────────

// 6.1: McpServer (the high-level API) replaces the deprecated low-level Server
// + setRequestHandler(ListTools/CallTool). registerTool validates the caller's
// arguments against the Zod inputSchema BEFORE invoking the callback
// (McpServer.validateToolInput → safeParseAsync), so malformed calls are
// rejected uniformly at the dispatch boundary (6.2) with a parse-error
// CallToolResult — a scalar `tags` no longer reaches the handler via MCP.
// `capabilities.tools` is advertised automatically by McpServer; only the
// `instructions` banner is passed here.
//
// specDriven (spec/config.ts) is read once here: tool schemas and the tool list are
// fixed for the life of the process, so a change to that block needs a restart.
const spec = parseSpecConfig(loadConfig().specDriven);
const TOOL_COUNT = 17 + spec.tools.length;

const server = new McpServer(
  { name: 'aide-memoire-ai', version: PLUGIN_VERSION },
  {
    instructions:
      `aide-memoire-ai v${PLUGIN_VERSION} — persistent memory MCP server (${TOOL_COUNT} tools). ` +
      `Retrieval order: search_index → recall_memory → get_memories_by_keys. Rerank with rerank_memories. ` +
      `Bulk operations: export_memories / import_memories / delete_memories. Confirm with confirm_memory. ` +
      `Capture: store_memory from the main agent, executive summary (WHY), dedup first. ` +
      `Hookless hosts: read resource aide-memoire-ai://index and prompt memory-workflow.` +
      (spec.tools.length
        ? ` Architecture (spec-driven): index_architecture, then get_architecture_context / trace / get_architecture_history; validate_architecture for checks.`
        : ''),
  }
);

// Wire the 17 core tools, then the spec-driven ones listed in specDriven.tools.
// The order is stable (store → recall → query → mutate → rerank → bulk →
// architecture); the SDK returns tools/list in registration order.
registerStore(server, spec.enabled);
registerRecall(server, spec.enabled);
registerQuery(server);
registerMutate(server, spec.enabled);
registerRerank(server);
registerBulk(server);
registerArchitecture(server, spec);
// Resources + prompts for hosts without SessionStart hooks; never touch tools/list ([TR-C7]).
registerHostContext(server);
// remove in 4.0: the 2.x total-recall:// resource URIs, for hookless hosts configured before the rename.
registerLegacyResourceAliases(server);
// orgSync "server": push org writes from here on hosts that run no hooks (no-op in the default "hook" mode).
setToolListener(afterToolResult);

// ─── Boot ─────────────────────────────────────────────────────────────────────

// Persisted per-call telemetry (config `telemetry: false` turns it off). Best effort: a
// failure to write never reaches the tool call (the registry guards the observer).
function startTelemetry(): void {
  if (!telemetryEnabled()) return;
  try { pruneTelemetry(); } catch (e: any) { recordError(`telemetry prune: ${e?.message ?? e}`); }
  setCallObserver((e) => appendCallEvent(e));
}

// Process-lifetime cache counters, written once at shutdown as the '_cache' pseudo-tool.
export function recordCacheStats(): void {
  if (!telemetryEnabled()) return;
  const c = contentCache.stats();
  try { appendCallEvent({ tool: '_cache', ms: 0, outChars: 0, ok: true, cache: { hits: c.hits, misses: c.misses } }); }
  catch { /* best effort */ }
}

export async function main() {
  process.stderr.write(`aide-memoire-ai v${PLUGIN_VERSION} starting\n`);
  ensureDir(PERSONAL_VAULT);
  ensureDir(ORG_VAULT);
  for (const cat of DEFAULT_CATEGORIES) ensureDir(path.join(PERSONAL_VAULT, cat));
  // Spec-driven categories (specDriven.categories; none when specDriven is off).
  for (const cat of spec.categories) ensureDir(path.join(PERSONAL_VAULT, cat));
  loadIndexes();
  // Always reconcile against disk so orphaned files (from a missed flush on a
  // previous exit) and newly pulled org memories surface. Preserves access stats.
  reconcileIndex();
  // #18: synchronously rebuild + persist the inverted index + cache at boot.
  // loadIndexes no longer reads invertedIndex.json (a dead load — JSON.parse +
  // populate that the immediately-following rebuild discards), so this is the
  // single source that materializes the inverted index from the reconciled
  // memIndex. Persists invertedIndex.json now, before any
  // tool call can arrive.
  recalcIdfNow();
  // Flush the reconciled memIndex to index.json (debounced 1s). The +2s
  // scheduleIdfRecalc chain is gated on dirtyTokens; markIndexFresh clears it
  // so the boot timer writes index.json only and skips the now-redundant
  // inverted-index rebuild (recalcIdfNow just did it synchronously).
  scheduleSave();
  markIndexFresh();
  startTelemetry();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Polling reconcile trigger: SessionStart hooks drop a marker file when the
  // org vault changes (e.g. after a git pull); the server picks it up without
  // requiring a restart.
  startAutoReconcile();
  // After `claude plugin update` the version dir has no optional vector deps:
  // install them in the background (no prompt; opt out with
  // autoInstallVectorDeps: false), then backfill the vectors via reconcile.
  // Promise.resolve().then: a synchronous throw lands in .catch instead of
  // rejecting main() (whose catch exits the process).
  void Promise.resolve()
    .then(() => autoInstallVectorDeps(loadConfig().autoInstallVectorDeps !== false, depsInstalled))
    .then((installed) => { if (installed) reconcileIndex(); })
    .catch((e) => recordError(`autoInstallVectorDeps: ${e?.message ?? e}`));
}