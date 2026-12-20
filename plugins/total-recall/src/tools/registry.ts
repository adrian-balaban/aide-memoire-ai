// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
// ─── Tool registration helper (Phase 6.1-6.3) ───────────────────────────────
//
// Co-locating each tool's Zod schema + handler in its own tools/*.ts module
// (6.3) means server.ts no longer owns a monolithic schema block or a
// CallTool dispatch table. Each module exports a `register(server)` that
// calls `server.registerTool(name, { description, inputSchema }, cb)`.
//
// `registerTool` (the high-level McpServer API, 6.1) validates the caller's
// arguments against the Zod `inputSchema` BEFORE invoking the callback
// (McpServer.validateToolInput → safeParseAsync), so malformed calls are
// rejected uniformly at the dispatch boundary (6.2) with a parse-error
// CallToolResult — the root cause of the T3 scalar-tags class is closed:
// a scalar `tags` no longer reaches the handler via MCP.
//
// `wrapHandler` preserves the exact CallToolResult shape the old
// setRequestHandler(CallTool) produced: a successful handler return is
// JSON.stringify(result, null, 2) into a single text content block; a throw
// becomes an `isError: true` text block and is recorded via recordError.
// `recordPerfSample` is taken on the same (start, end) window as before.
//
// The handler defensive coercion (e.g. `String(args.title ?? '')` in
// store.ts) is INTENTIONALLY kept: handlers are also called directly by
// import_memories' round-trip and by unit tests, neither of which routes
// through the Zod boundary. The coercion is now belt-and-suspenders for the
// MCP path and the sole guard for the internal path — never remove it.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { recordError, recordPerfSample } from '../state.js';
import { redactPaths } from '../paths.js';

// The 17 tool handlers all share this shape: take a plain args object, return
// a JSON-serializable result, throw on failure. `any` is deliberate — the
// handlers pre-date the Zod boundary and coerce defensively (see above).
export type ToolHandler = (args: any) => any;

// A register function exported by each tools/*.ts module. server.ts calls
// these in order to wire the 17 tools onto the McpServer.
export type RegisterFn = (server: McpServer) => void;

// A listener told about every successful tool call (server.ts wires org sync to it).
// It lives here as a plain callback so the registry keeps depending only on State and Paths ([TR-S6]).
type ToolListener = (tool: string, args: any, result: any) => void;
let toolListener: ToolListener | null = null;
export function setToolListener(l: ToolListener | null): void { toolListener = l; }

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
function resultKeys(result: any): string[] {
  const list = Array.isArray(result) ? result : (result?.results ?? []);
  return list.map((r: any) => r?.key).filter((k: unknown): k is string => typeof k === 'string');
}
function eventKeys(tool: string, args: any, result: any): string[] | undefined {
  const fetched = tool === 'get_memories_by_keys' ? args?.keys : undefined;
  if (Array.isArray(fetched)) return fetched.slice(0, MAX_EVENT_KEYS).map(String);
  return SEARCH_TOOLS.has(tool) ? resultKeys(result).slice(0, MAX_EVENT_KEYS) : undefined;
}
function isFetch(tool: string, args: any): boolean {
  return tool === 'get_memories_by_keys' || (tool === 'recall_memory' && args?.full === true);
}
function emit(e: CallEvent): void {
  try { callObserver?.(e); } catch (err: any) { recordError(`telemetry: ${err?.message ?? err}`); }
}
function emitSuccess(name: string, args: any, result: any, ms: number, outChars: number): void {
  const keys = eventKeys(name, args, result);
  emit({ tool: name, ms, outChars, ok: true,
    ...(keys ? { keys } : {}), ...(isFetch(name, args) ? { fetched: true as const } : {}) });
}

// MCP tool annotations: all four hints, explicit, for every tool. They are hints for
// the client, not an access control. readOnly means no change to anything stored, so a
// tool that bumps access counts or warms the vector store is not read-only. openWorld
// marks the three tools whose `org` writes are synced to the shared git repository.
const hints = (readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint = false) =>
  ({ readOnlyHint, destructiveHint, idempotentHint, openWorldHint });
const READ = hints(true, false, true);

export const TOOL_ANNOTATIONS = {
  search_index: READ,
  list_memories: READ,
  get_stats: READ,
  get_timeline: READ,
  get_related_memories: READ,
  prune_memories: READ,
  export_memories: READ,
  get_architecture_context: READ,
  trace: READ,
  get_architecture_history: READ,
  recall_memory: hints(false, false, false),
  get_memories_by_keys: hints(false, false, false),
  rerank_memories: hints(false, false, true),
  confirm_memory: hints(false, false, false),
  rebuild_index: hints(false, false, true),
  validate_architecture: hints(false, false, false),
  index_architecture: hints(false, true, true),
  import_memories: hints(false, true, false),
  delete_memories: hints(false, true, true),
  store_memory: hints(false, true, false, true),
  update_memory: hints(false, true, false, true),
  delete_memory: hints(false, true, true, true),
};

// Wrap a tool handler in the CallToolResult envelope + the perf/error
// instrumentation that the old CallTool setRequestHandler owned. The
// returned callback is what `server.registerTool` receives as its third arg.
export function wrapHandler(name: string, handler: ToolHandler) {
  return async (args: any, _extra: unknown) => {
    const start = Date.now();
    try {
      // `args` is the Zod-parsed shape from McpServer.validateToolInput
      // (always an object in the real path; at minimum `{}` for the no-arg
      // tools). `args ?? {}` is a safety net for the unit-test mock path,
      // which invokes the callback directly without validation.
      const result = await handler(args ?? {});
      // #21: route through the shared bounded-append helper (amortized-O(1)
      // trim) — perfSamples is read only by getStats for the percentile calc.
      const ms = Date.now() - start;
      recordPerfSample(ms);
      toolListener?.(name, args ?? {}, result);
      const text = JSON.stringify(result, null, 2);
      emitSuccess(name, args, result, ms, text.length);
      return { content: [{ type: 'text' as const, text }] };
    } catch (e: any) {
      recordError(`${name}: ${e.message}`);
      const errText = `Error: ${redactPaths(String(e?.message ?? e))}`;
      emit({ tool: name, ms: Date.now() - start, outChars: errText.length, ok: false });
      return {
        // Filesystem paths in an error (EACCES, ENOENT, ...) are redacted the same
        // way get_stats redacts recentErrors: the caller learns which vault, not the
        // user's home layout. recordError above keeps the raw text for local debugging.
        content: [{ type: 'text' as const, text: errText }],
        isError: true,
      };
    }
  };
}