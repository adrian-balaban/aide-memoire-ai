#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C.UTF-8   # ${#var} must count characters, not bytes

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)"
. "$SCRIPT_DIR/_resolve-node.sh"   # sets NODE_BIN (nvm/stripped-PATH safe; see statusline.sh)
. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)/_resolve-data-dir.sh"   # sets AIDE_MEMOIRE_AI_DIR (migrates ~/.total-recall once)
CACHE="$AIDE_MEMOIRE_AI_DIR/.index-cache.txt"

# 8.4 (REVIEW 9.4): hook-level dedup. If two aide-memoire-ai servers are running
# in the same session (two CLI clients, or a multi-instance setup), SessionStart
# fires once per hook registration and would inject the memory index TWICE —
# a doubled "Active Memory Index" block in the session context. When the hook
# runtime forwards the accumulated additionalContext from prior hooks on
# stdin, an already-injected index carries our "## aide-memoire-ai v" marker.
# Detect it and emit a bare {"continue":true} (no additionalContext) so only
# the first injection wins. Stdin is otherwise unused by this hook, so
# consuming it here is safe; if stdin carries no marker we fall through to
# normal injection (no regression for runtimes that don't forward context).
if [ ! -t 0 ]; then
  HOOK_STDIN=$(cat 2>/dev/null || true)
  if printf '%s' "$HOOK_STDIN" | grep -q '## aide-memoire-ai v'; then
    echo '{"continue":true}'
    exit 0
  fi
fi

# Plugin version — single-sourced from package.json (same source the MCP server
# reports in its initialize handshake). node is this plugin's hard dependency;
# falls back to "unknown" if package.json can't be read.
PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-$SCRIPT_DIR/../..}"
# Pass $PLUGIN_ROOT to node via env, not by interpolating it into the JS string
# literal: a single quote or backtick in the install path would break the
# `require('...')` literal (silent 'unknown' today) and is a JS-injection vector
# if the path were ever attacker-controlled. env-pass is injection-safe.
VERSION=$(PLUGIN_ROOT="$PLUGIN_ROOT" "$NODE_BIN" -e "try{process.stdout.write(String(require(process.env.PLUGIN_ROOT+'/package.json').version||'unknown'))}catch{process.stdout.write('unknown')}" 2>/dev/null || echo unknown)

# Announce the version on every session start, even before any memories exist.
if [ -f "$CACHE" ] && [ -r "$CACHE" ]; then
  # `cat` can still fail on a race (file deleted between -f and read) or a
  # permission issue; fall back to a hint instead of letting `set -e` abort the
  # hook (which would drop the whole SessionStart context injection).
  INDEX_CONTENT=$(cat "$CACHE" 2>/dev/null) || INDEX_CONTENT="(memory index unreadable — run rebuild_index)"
else
  INDEX_CONTENT="(no memories yet — store one with store_memory)"
fi

# Spec-driven (specDriven.sessionSummary): a short architecture summary when the
# working directory holds ADL files; empty otherwise, so other projects
# see exactly the output below. Best-effort: a failure adds nothing.
ARCH_SUMMARY=$(printf '%s' "${HOOK_STDIN:-}" | "$NODE_BIN" "$SCRIPT_DIR/architecture-summary.mjs" 2>/dev/null || true)

# The plugin's .mcp.json is the only thing that starts the MCP server of a
# plugin-managed install. If it exists but no longer declares `aide-memoire-ai`
# (it has been emptied to {"mcpServers": {}} three times), the hooks keep
# injecting this index while every tool is gone. Say so instead of failing
# silently. No .mcp.json at all means another host registers the server: no alarm.
MCP_WARNING=""
if [ -f "$PLUGIN_ROOT/.mcp.json" ] \
  && ! MCP_JSON_PATH="$PLUGIN_ROOT/.mcp.json" "$NODE_BIN" -e 'try{const d=JSON.parse(require("fs").readFileSync(process.env.MCP_JSON_PATH,"utf8"));process.exit(d&&d.mcpServers&&d.mcpServers["aide-memoire-ai"]?0:1)}catch{process.exit(1)}' 2>/dev/null; then
  MCP_WARNING="
### ⚠ MCP server not declared
$PLUGIN_ROOT/.mcp.json does not declare the aide-memoire-ai server, so no aide-memoire-ai MCP tools are available in this session (store, recall, search, org sync). Tell the user. Fix: run 'claude plugin update aide-memoire-ai', or restore .mcp.json from the plugin's release branch, then start a new session.
"
fi

# 3.0 rename: when ~/.total-recall could not be moved to ~/.aide-memoire-ai (both hold
# data, or the move failed), the plugin keeps using the old directory. Say so.
DATA_DIR_WARNING=""
case "${AIDE_MEMOIRE_AI_DIR_STATE:-}" in
  conflict) DATA_DIR_WARNING="
### ⚠ Two data directories
Both ~/.total-recall and ~/.aide-memoire-ai hold data, so aide-memoire-ai is still using ~/.total-recall and has moved nothing. Tell the user. Fix: merge the two by hand, remove one of them, then start a new session.
" ;;
  error|no-node) DATA_DIR_WARNING="
### ⚠ Data directory not moved
~/.total-recall could not be moved to ~/.aide-memoire-ai (see the hook's stderr), so aide-memoire-ai is still using ~/.total-recall. Tell the user.
" ;;
esac

INSTRUCTIONS_HEAD="## aide-memoire-ai v$VERSION — Active Memory Index
$MCP_WARNING$DATA_DIR_WARNING
aide-memoire-ai v$VERSION active. The index below lists the top memories by importance, not the whole vault.

### Retrieval Decision Tree
1. The index below lists the top memories by importance (first line = total in the vault). Scan it first.
2. If a key fits → get_memories_by_keys(summary=true); summary=false only when full depth is needed
3. If no key fits → search_index (cheap), then recall_memory

### Capture Rules
- Call store_memory DIRECTLY from main agent (never delegate to subagent)
- Check for duplicates before storing
- Always include executive summary with WHY, not just WHAT
- Preferred categories: architecture, decisions, troubleshooting, meetings, knowledge, journal

### Memory Index
"

# Claude Code replaces hook context above 10,000 chars with a short preview, so the model would
# see almost nothing. Keep the total under 9,500: the architecture summary is capped on its own,
# and the raw index is trimmed to the room that is left BEFORE org framing, so the
# <org-memory-data> block is always closed ([TR-D12]).
HOOK_CONTEXT_LIMIT=9500
ORG_FRAMING_RESERVE=400          # the org block heading, notice and the two tags
ARCH_SUMMARY_MAX=2000
ARCH_SUMMARY=$(printf '%s' "$ARCH_SUMMARY" | head -c "$ARCH_SUMMARY_MAX")
FIXED_LEN=$(( ${#INSTRUCTIONS_HEAD} + ${#ARCH_SUMMARY} + ORG_FRAMING_RESERVE ))
INDEX_ROOM=$(( HOOK_CONTEXT_LIMIT - FIXED_LEN ))
INDEX_CONTENT=$(printf '%s' "$INDEX_CONTENT" | INDEX_ROOM="$INDEX_ROOM" "$NODE_BIN" -e '
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  const room = Math.max(0, Number(process.env.INDEX_ROOM));
  const note = "(index truncated to fit the session-start limit: use search_index or recall_memory for the rest)";
  if (s.length <= room) { process.stdout.write(s); return; }
  // Org lines are read first: they are kept before any personal line, then personal lines
  // fill what is left. The original order is preserved in the output.
  const lines = s.split("\n");
  const keep = new Set();
  let used = note.length + 1;
  const take = (wantOrg) => lines.forEach((l, i) => {
    if (i === 0 || l.startsWith("- org/") !== wantOrg || used + l.length + 1 > room) return;
    keep.add(i); used += l.length + 1;
  });
  take(true); take(false);
  const out = lines.filter((_, i) => i === 0 || keep.has(i));
  // The note is a personal (non "- org/") line, so framing keeps it outside the org block.
  process.stdout.write([...out, note].join("\n"));
})') || INDEX_CONTENT=""

# [TR-D12] Org entries are teammate-written: frame them as data (or drop/shorten
# them per config orgInjection). If framing fails, fail closed: drop org lines.
FRAMED=$(printf '%s\n' "$INDEX_CONTENT" | CONFIG_FILE="$AIDE_MEMOIRE_AI_DIR/config.json" "$NODE_BIN" "$SCRIPT_DIR/frame-org-index.mjs" 2>/dev/null) \
  && INDEX_CONTENT="$FRAMED" \
  || INDEX_CONTENT=$(printf '%s\n' "$INDEX_CONTENT" | grep -v '^- org/' || true)

INSTRUCTIONS="$INSTRUCTIONS_HEAD$INDEX_CONTENT"
if [ -n "$ARCH_SUMMARY" ]; then
  INSTRUCTIONS="$INSTRUCTIONS

$ARCH_SUMMARY"
fi

# hookSpecificOutput REQUIRES hookEventName:"SessionStart" or additionalContext is
# silently dropped (verified against the Claude Code hooks reference). Without it,
# the injected memory index — the plugin's core feature — never reached Claude.
# JSON-encode via node (node is this plugin's hard dependency; python3 is not).
ADDCONTEXT=$(printf '%s' "$INSTRUCTIONS" | "$NODE_BIN" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(s)))') || ADDCONTEXT='""'
echo "{\"continue\":true,\"hookSpecificOutput\":{\"hookEventName\":\"SessionStart\",\"additionalContext\":$ADDCONTEXT}}"
