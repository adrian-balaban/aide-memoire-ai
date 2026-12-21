#!/usr/bin/env bash
set -euo pipefail

. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)/_resolve-node.sh"   # sets NODE_BIN (nvm/stripped-PATH safe)
. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)/_resolve-data-dir.sh"   # sets AIDE_MEMOIRE_AI_DIR (migrates ~/.total-recall once)

# Claude Code delivers the PostToolUse payload as JSON on STDIN, not as argv.
# The old code read "$1" (always empty here) and then a nonexistent "tool_result"
# field, so KEY was always empty, the early-return fired, and org sync was a
# silent no-op for EVERY store/update/delete. Read stdin once and parse it for
# real. `--drain` (TR-W9) never reads stdin — it is a recovery command, not a
# hook, and reading stdin would block forever on a terminal (see the drain block
# below, after drain_queue is defined).
if [ "${1:-}" = "--drain" ]; then
  HOOK_INPUT=""
else
  HOOK_INPUT=$(cat)
fi

# tool_name is "mcp__plugin_<plugin>_<server>__<tool>" for plugin-bundled MCP
# tools (here mcp__plugin_aide-memoire-ai_aide-memoire-ai__<tool>); the PostToolUse
# matcher in hooks.json targets the "(store_memory|update_memory|delete_memory)"
# suffix as a regex. tool_response for an MCP tool arrives in THREE shapes, all
# of which must yield the tool's own JSON return (e.g. {"key":"org/architecture/foo",...}):
#   1. RAW CONTENT ARRAY (what Claude Code's PostToolUse actually delivers):
#        [{"type":"text","text":"<json>"}]   — the content array WITHOUT an envelope.
#   2. MCP envelope: {"content":[{"type":"text","text":"<json>"}]}
#   3. unwrapped object: {"key":"..."}        (some transports).
# Handle ALL THREE, then fall back to tool_input.key (present on the request side)
# if the response carried no key. Shape 1 is the production path — the original
# parser only handled shapes 2 and 3 (it gated on `!Array.isArray(resp)`), so the
# raw array Claude Code sends skipped extraction entirely, KEY stayed empty, the
# -z guard fired, and org sync was a SILENT NO-OP on every real store/update/delete.
# The unit tests used shape 2, so the gap was invisible. Pinned by
# sync-org-memory-hook.test.ts "raw content array" (shape 1) regression case.
# Emit "<key>\x1f<delete-flag>\x1f<force-flag>" (\x1f = ASCII unit separator) so
# bash can split it without a second parse call — see the comment at the `read`
# below for why \x1f (not a tab) is the delimiter.
# Parse via node (node is this plugin's hard dependency; python3 is not guaranteed,
# so a python3 parser would silently no-op org sync on python3-less systems — the
# same silent-no-op class the other hooks were fixed to avoid).
PARSED=$(printf '%s' "$HOOK_INPUT" | "$NODE_BIN" -e '
let s = "";
process.stdin.on("data", d => s += d).on("end", () => {
  let d = {};
  try { d = JSON.parse(s); } catch {}
  // Host-tolerant field names (TR-C4 filtering lives here, not only in hooks.json,
  // because some hosts ignore matchers): Claude Code is snake_case, VS Code/Copilot
  // payloads may be camelCase. Do NOT alias the old "tool_result" field (regression).
  const tn = d.tool_name || d.toolName || "";
  const tin = d.tool_input || d.toolInput;
  let key = "";
  let resp = d.tool_response !== undefined ? d.tool_response : d.toolResponse;
  // A host may deliver the response as a JSON string.
  if (typeof resp === "string") { try { resp = JSON.parse(resp); } catch { resp = undefined; } }
  // Tool-name match: a named tool must end in a aide-memoire-ai write tool. A missing
  // name is tolerated (matcher-less/legacy payloads); a foreign tool is a no-op.
  if (tn && !/(^|[^A-Za-z0-9])(store_memory|update_memory|delete_memory)$/.test(tn)) {
    process.stdout.write("\x1f0\x1f0");
    return;
  }
  // Three tool_response shapes (see the comment above): raw content array
  // (the actual Claude Code PostToolUse shape), the {content:[...]} MCP envelope,
  // and an unwrapped {key:...} object. Extract the text items from whichever
  // array form is present and parse each for a key.
  let content = null;
  if (Array.isArray(resp)) {
    content = resp;                              // shape 1: raw content array
  } else if (resp && typeof resp === "object") {
    if (Array.isArray(resp.content)) content = resp.content;  // shape 2: envelope
    else if (resp.key) key = resp.key;           // shape 3: unwrapped object
  }
  if (Array.isArray(content)) {
    for (const it of content) {
      if (it && it.type === "text") {
        let p = null;
        try { p = JSON.parse(it.text || ""); } catch {}
        if (p && p.key) { key = p.key; break; }
      }
    }
  }
  if (!key && tin && tin.key) key = tin.key;
  const flag = tn.endsWith("delete_memory") ? 1 : 0;
  const force = tin && tin.force === true ? 1 : 0;
  process.stdout.write(key + "\x1f" + flag + "\x1f" + force);
});
' 2>/dev/null || true)

# \x1f (ASCII unit separator) is non-whitespace. bash `read` strips a LEADING
# IFS-whitespace delimiter, so a TAB here would turn an empty key into the delete-flag
# value and the -z guard would misfire (running the sync with "0"/"1" as the key).
# With \x1f an empty key stays empty. Keys are slugified paths and never contain \x1f,
# so the delimiter is collision-free. Three fields: KEY, DELETE_FLAG, FORCE_FLAG.
IFS=$'\x1f' read -r KEY DELETE_FLAG FORCE_FLAG <<< "$PARSED"

# In drain mode there is no hook payload: fall through to the drain block below
# (after drain_queue is defined) instead of the hook's empty-key early return.
if [ -z "$KEY" ] && [ "${1:-}" != "--drain" ]; then
  echo '{"continue":true}'
  exit 0
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
QUEUE_DIR="$AIDE_MEMOIRE_AI_DIR/org/.sync-queue"
LOCK="$AIDE_MEMOIRE_AI_DIR/org/.sync.lock"
SYNC_LOG="$AIDE_MEMOIRE_AI_DIR/org/.sync.log"
mkdir -p "$(dirname "$QUEUE_DIR")"
mkdir -p "$QUEUE_DIR"

# F4: every line in .sync.log carries a UTC timestamp (MTBF/MTTR need it), and the
# log is capped to its last 1,000 lines so it cannot grow without bound.
ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }
stamp_log() {
  local l
  while IFS= read -r l; do printf '%s %s\n' "$(ts)" "$l" >>"$SYNC_LOG"; done
}
if [ -f "$SYNC_LOG" ] && [ "$(wc -l <"$SYNC_LOG")" -gt 1000 ]; then
  _LOG_TMP=$(mktemp "${SYNC_LOG}.tmp.XXXXXXXXXX")
  tail -n 1000 "$SYNC_LOG" >"$_LOG_TMP" && mv -f "$_LOG_TMP" "$SYNC_LOG" || rm -f "$_LOG_TMP"
fi

log_warn() {
  printf '%s warning: %s\n' "$(ts)" "$1" >>"$SYNC_LOG"
}

# Run the mjs git sync for a single queued org key.
run_queued_sync() {
  local q_key="$1" q_delete="$2" q_force="$3"
  if [ "$q_delete" = "1" ]; then
    if [ "$q_force" = "1" ]; then
      "$NODE_BIN" "$PLUGIN_ROOT/scripts/sync-org-memory.mjs" "$q_key" --delete --force
    else
      "$NODE_BIN" "$PLUGIN_ROOT/scripts/sync-org-memory.mjs" "$q_key" --delete
    fi
  else
    "$NODE_BIN" "$PLUGIN_ROOT/scripts/sync-org-memory.mjs" "$q_key"
  fi
}

# Process every job file currently in the queue directory. Each job file is an
# atomic, complete record created by the hook via mktemp+rename (same-fs, see
# 4.3 below), so a concurrent hook can add new files while we drain without
# corrupting the queue. Returns non-zero if a sync FAILED and a job was left
# for retry, so start_worker can stop instead of busy-looping on the same
# failing job.
drain_queue() {
  local job_files=()
  while IFS= read -r -d '' f; do
    job_files+=("$f")
  done < <(find "$QUEUE_DIR" -maxdepth 1 -type f -print0 2>/dev/null)

  for job in "${job_files[@]}"; do
    [ -f "$job" ] || continue
    local q_key="" q_delete="0" q_force="0"
    IFS=$'\t' read -r q_key q_delete q_force < "$job" || true
    # 4.2: drop un-retryable malformed jobs immediately (empty key / non-org) so
    # they can't block the queue forever — a bad key never becomes valid by
    # retrying. Valid org/* jobs are removed only AFTER a successful sync.
    if [ -z "$q_key" ] || [[ "$q_key" != org/* ]]; then
      rm -f "$job"
      continue
    fi
    # 4.2: rm the job only AFTER a successful sync. The old code did `rm -f` then
    # ran the sync, so a failed push (network/auth down) permanently dropped the
    # org memory with no retry. Leaving the job re-queues it for the next drain
    # (the next PostToolUse org write re-acquires the lock and retries once the
    # network/auth is back). Return non-zero on the first failure so start_worker
    # breaks instead of re-reading the same failing job in a tight loop.
    if run_queued_sync "$q_key" "${q_delete:-0}" "${q_force:-0}"; then
      rm -f "$job"
    else
      printf '%s sync failed for %s (job left for retry: %s)\n' "$(ts)" "$q_key" "$(basename "$job")" >>"$SYNC_LOG"
      return 1
    fi
  done
  return 0
}

# Background worker: holds the exclusive lock, drains the queue repeatedly, and
# rebuilds the injected memory index once after the queue is quiet. Because the
# lock is advisory, the queue is implemented as a directory of atomic job files
# so appends never race with the drain.
start_worker() {
  (
    while true; do
      # 4.2: drain_queue returns non-zero when a sync failed and the job was
      # left for retry. Stop the worker instead of busy-looping on the same
      # failing job — the next PostToolUse org write re-acquires the lock and
      # retries once the network/auth is back.
      if ! drain_queue; then
        break
      fi
      # After draining, see if more jobs arrived during the last pass.
      any_jobs=$(find "$QUEUE_DIR" -maxdepth 1 -type f -print0 2>/dev/null | head -c 1)
      if [ -z "$any_jobs" ]; then
        # Queue is quiet — rebuild the injected index, then check one last time
        # in case a hook appended a job just before we released the lock.
        bash "$PLUGIN_ROOT/hooks/scripts/build-memory-index.sh"
        any_jobs=$(find "$QUEUE_DIR" -maxdepth 1 -type f -print0 2>/dev/null | head -c 1)
        [ -z "$any_jobs" ] && break
      fi
    done
    # Release the inherited lock before exiting.
    flock -u 9
  ) 2>&1 | stamp_log &
}

# --drain (TR-W9): retry pending org sync work WITHOUT a new org write. The
# queue is normally drained by the background worker a PostToolUse org write
# starts; when the last sync failed (network/auth down), pending work waits for
# the NEXT org write. This mode breaks that dependency. Two layers, in order:
#   1. drain_queue — retry jobs that never ran or crashed; each still goes
#      through the real sync-org-memory.mjs, so the privacy/tag checks of
#      [TR-D3] apply to retried jobs too.
#   2. sync-org-memory.mjs --drain — commit and push whatever an earlier FAILED
#      push left staged (the .mjs exits 0 even on a failed push, so those jobs
#      leave the queue and their changes stay staged).
# Non-blocking by house style: exits 0 even when a job fails again (it stays
# queued with a .sync.log line). Stdin is never read, so this is safe to run
# from a terminal or a recovery script.
if [ "${1:-}" = "--drain" ]; then
  if command -v flock >/dev/null 2>&1; then
    exec 9>"$LOCK"
    if flock -w 30 -x 9; then
      drain_queue || log_warn "drain: a queued job failed again; it stays queued for retry"
      "$NODE_BIN" "$PLUGIN_ROOT/scripts/sync-org-memory.mjs" --drain || log_warn "drain: the staged-sync pass could not run (see .sync-errors.log)"
      flock -u 9
    else
      log_warn "drain: org sync lock busy after 30s; queue left untouched"
    fi
  else
    # No flock (the same degraded path the enqueue case takes): drain inline.
    drain_queue || log_warn "drain: a queued job failed again; it stays queued for retry"
    "$NODE_BIN" "$PLUGIN_ROOT/scripts/sync-org-memory.mjs" --drain || log_warn "drain: the staged-sync pass could not run (see .sync-errors.log)"
  fi
  exit 0
fi

# orgSync "server" (config.json): the MCP server pushes org writes itself (src/org-sync.ts runs
# this very script with a synthesized payload and ORG_SYNC_FROM_SERVER=1). Any other caller, i.e.
# the PostToolUse hook, does nothing for org keys, so a write is never pushed twice.
ORG_SYNC_MODE=$(CONFIG_FILE="$AIDE_MEMOIRE_AI_DIR/config.json" "$NODE_BIN" -e "try{process.stdout.write(String(JSON.parse(require('fs').readFileSync(process.env.CONFIG_FILE,'utf8')).orgSync||''))}catch{}" 2>/dev/null || echo "")
if [ "$ORG_SYNC_MODE" = "server" ] && [ "${ORG_SYNC_FROM_SERVER:-}" != "1" ]; then
  case "$KEY" in org/*) echo '{"continue":true}'; exit 0;; esac
fi

case "$KEY" in
  org/*)
    # Coalesce org syncs: append an atomic job record, then start a background
    # worker only if none is already running (flock -n). The worker drains the
    # entire queue, so a burst of org writes results in one git sync process per
    # session instead of one per key.
    # 4.3 (REVIEW 1.6): mktemp in the org dir (the queue's PARENT, same fs) so the
    # `mv` into the queue is a rename (atomic). The old `mktemp` defaulted to
    # /tmp (often tmpfs, a different fs from $HOME), making `mv` a copy+unlink —
    # a concurrent drain could read a partially-written job. Same-fs rename
    # closes that window: the job appears in the queue only once it's complete.
    ORG_DIR="$(dirname "$QUEUE_DIR")"
    JOB_TMP=$(mktemp "$ORG_DIR/.job.XXXXXXXX")
    printf '%s\t%s\t%s\n' "$KEY" "$DELETE_FLAG" "$FORCE_FLAG" > "$JOB_TMP"
    mv "$JOB_TMP" "$QUEUE_DIR/"

    if command -v flock >/dev/null 2>&1; then
      exec 9>"$LOCK"
      if flock -n -x 9; then
        # Pass the open fd 9 (and the lock) to the background worker, then close
        # our copy. The worker holds the lock until it drains the queue and exits.
        start_worker
        exec 9>&-
      fi
    else
      log_warn "'flock' not found; org sync running without coalescing lock"
      run_queued_sync "$KEY" "$DELETE_FLAG" "$FORCE_FLAG" || true
      bash "$PLUGIN_ROOT/hooks/scripts/build-memory-index.sh" 2>&1 | stamp_log &
    fi
    ;;
  *)
    # Personal memory store/update/delete: no org-vault git sync, but rebuild
    # the local injected index so the new/deleted memory reflects immediately.
    bash "$PLUGIN_ROOT/hooks/scripts/build-memory-index.sh" 2>&1 | stamp_log &
    ;;
esac

echo '{"continue":true}'
