#!/usr/bin/env bash
# session-end.sh — SessionEnd hook for aide-memoire-ai
#
# Runs when Claude Code ends a session. Three responsibilities:
#
#   1. Log a session-end marker to ~/.aide-memoire-ai/.session-end.log so the user
#      can answer "did the session even reach the SessionEnd hook?" without
#      reasoning about MCP stdio timing. The MCP server's stdin-end handler
#      (src/index.ts) is the primary flush trigger; this log is observability
#      for that path, not the flush itself.
#
#   2. Belt-and-braces SIGTERM to the running MCP child process. The stdio-end
#      handler is the main path; SIGTERM here is the backup if the stdio
#      streams are held open for any reason (e.g. a stuck transport). The MCP
#      child has SIGTERM/SIGINT wired to shutdown() (src/index.ts:30-31), so
#      flushPending → flushEmbeddings → process.exit(0) run either way.
#
#   3. Emit a valid SessionEnd stdout envelope. UNLIKE SessionStart, the
#      SessionEnd event does NOT accept `hookSpecificOutput.additionalContext`
#      (there is no ongoing conversation to inject context into at teardown) —
#      emitting that shape makes Claude Code REJECT the output with
#      "Hook JSON output validation failed — (root): Invalid input", which
#      surfaced as a "hook failed" warning on every session end (observed 92×
#      in ~/.aide-memoire-ai/.extract.log) and could abort the hook before its
#      SIGTERM-flush side effect. The universally-valid envelope for any hook
#      event is `{"continue":true}`; the hook's real work is the side effects
#      above (log + SIGTERM), not stdout. See hook-scripts.test.ts.
#
# Idempotent. No required tools beyond bash; uses ps + grep + kill which are
# available on every Unix. Every action is best-effort: a miss (no MCP child
# running, permission denied on .aide-memoire-ai/) is silent — the SessionEnd
# hook is observability, not correctness, and a non-zero exit here would
# surface as a "hook failed" warning in Claude Code on every session end,
# which is more noise than value.

set -euo pipefail

. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)/_resolve-data-dir.sh"   # sets AIDE_MEMOIRE_AI_DIR (migrates ~/.total-recall once)
LOG="$AIDE_MEMOIRE_AI_DIR/.session-end.log"

# Claude Code passes the hook input as JSON on stdin (session_id, transcript_path,
# reason). CLAUDE_SESSION_ID is never set, so every marker used to read
# "claude_session_id=unknown". Never block on a terminal; bash-only parsing keeps
# this hook free of a node dependency (the values are UUIDs / plain paths).
HOOK_INPUT=""
if [ ! -t 0 ]; then HOOK_INPUT=$(cat 2>/dev/null || true); fi
json_str() {
  printf '%s' "$HOOK_INPUT" | sed -nE "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"([^\"]*)\".*/\1/p" | head -1
}
SESSION_ID=$(json_str session_id | tr -cd 'A-Za-z0-9_-')
SESSION_ID=${SESSION_ID:-${CLAUDE_SESSION_ID:-unknown}}

# Append-only, no rotation. One line per session end. The mtime is also a
# "last clean session" timestamp you can correlate with index.json's mtime
# to detect missed flushes.
mkdir -p "$AIDE_MEMOIRE_AI_DIR" 2>/dev/null || true
printf '%s pid=%s ppid=%s claude_session_id=%s\n' \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  "${$:-unknown}" \
  "${PPID:-unknown}" \
  "$SESSION_ID" \
  >> "$LOG" 2>/dev/null || true

# Find the running MCP child of THIS Claude Code process (PPID = our parent).
# Match the node entry by argv — the dist path is the production entry. The
# `head -1` is defensive in case multiple processes match (shouldn't happen
# in normal use, but a SIGTERM to the wrong pid is worse than no SIGTERM).
MCP_PID=""
if [ -n "${PPID:-}" ] && [ "$PPID" != "unknown" ]; then
  # Match a child of our parent whose command line contains the MCP entry point.
  # `pgrep -P` lists children of PPID; the pattern is anchored to the node/tsx
  # binary and the canonical dist/index.js path to avoid false positives.
  MCP_PID="$(pgrep -P "$PPID" -fa "(node|tsx).*(dist/index\.js|src/index\.ts)" 2>/dev/null | awk '{print $1}' | head -1 || true)"
fi
if [ -n "$MCP_PID" ]; then
  # -TERM (not -KILL): gives the MCP child a chance to run shutdown() and
  # flush. -KILL would skip the flush and reintroduce the original bug.
  kill -TERM "$MCP_PID" 2>/dev/null || true
fi

# Capture learnings from sessions that never compacted. Until 1.10 the only
# automatic capture was PreCompact, so a long session that ended without
# compaction (2026-11-12, repo aide-memoire-ai, ~6 h of work) stored nothing.
# Re-use the PreCompact extractor with the same stdin JSON, DETACHED: this hook
# has a 5 s timeout and `claude -p` takes longer. Skipped when:
#   - TR_EXTRACT_RUNNING=1: we ARE the nested `claude -p` of an extraction
#     (it fires SessionEnd too) — without this, extraction recurses forever;
#   - TR_SESSION_END_EXTRACT=0: user opt-out (each run is one model call);
#   - no readable transcript_path.
# Duplicates with a PreCompact run of the same session are bounded by
# store-learning.mjs skipping existing slugs.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TRANSCRIPT_PATH=$(json_str transcript_path)
if [ "${TR_EXTRACT_RUNNING:-}" != "1" ] \
   && [ "${TR_SESSION_END_EXTRACT:-1}" != "0" ] \
   && [ -n "$TRANSCRIPT_PATH" ] && [ -f "$TRANSCRIPT_PATH" ] \
   && [ -f "$SCRIPT_DIR/extract-and-store-memories.sh" ]; then
  DETACH=""
  command -v setsid >/dev/null 2>&1 && DETACH="setsid"
  # Own session (setsid) so Claude Code tearing down its process group does not
  # kill the run; all std streams detached so the hook's stdout stays pure JSON.
  printf '%s' "$HOOK_INPUT" \
    | TR_EXTRACT_TRIGGER=session-end $DETACH nohup bash "$SCRIPT_DIR/extract-and-store-memories.sh" \
      >/dev/null 2>&1 &
  disown 2>/dev/null || true
fi

# H1: local-only durability snapshot of the personal vault. Root cause of the
# 2026-07-31 personal-vault loss: it had NO git and NO backup, so when its .md
# files were cleared out-of-band the self-healing index (which rebuilds FROM the
# .md files) had nothing to heal from — recovery required mining session
# transcripts. A local git repo turns any future loss into `git restore`.
#
# STRICTLY LOCAL: this repo must never gain a remote (it holds private memories).
# We only auto-commit an EXISTING repo — we do NOT `git init` here (that's a
# one-time setup step, so a user who deliberately un-inited stays un-inited), and
# a pre-push hook in the repo hard-blocks pushes as belt-and-suspenders. Entirely
# best-effort: any failure is swallowed so session end never breaks.
PERSONAL_VAULT="$AIDE_MEMOIRE_AI_DIR/personal-vault"
if [ -d "$PERSONAL_VAULT/.git" ]; then
  # Only commit if there is something to commit; --quiet keeps the log clean.
  # `git -C` avoids a cd that could confuse later steps. No remote is ever touched.
  if [ -n "$(git -C "$PERSONAL_VAULT" status --porcelain 2>/dev/null)" ]; then
    git -C "$PERSONAL_VAULT" add -A 2>/dev/null || true
    git -C "$PERSONAL_VAULT" commit -q \
      -m "session snapshot $(date -u +%Y-%m-%dT%H:%M:%SZ)" 2>/dev/null || true
  fi
fi

# Emit a valid SessionEnd envelope. SessionEnd does NOT accept
# additionalContext (see the header note) — the only universally-accepted
# shape is {"continue":true}. The mcp_child / log detail lives in
# .session-end.log (written above), not stdout, so no observability is lost.
printf '{"continue":true}\n'
