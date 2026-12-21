#!/usr/bin/env bash
# _resolve-data-dir.sh — the data directory, SOURCED (not executed) by hook scripts.
#
# Exports AIDE_MEMOIRE_AI_DIR (and AIDE_MEMOIRE_AI_DIR_STATE) by the rule in
# scripts/data-dir.mjs, which also moves a 2.x ~/.total-recall to ~/.aide-memoire-ai on
# first use after the 3.0 upgrade. The shell answers the common cases itself
# and starts node only when a real legacy directory is present (the move, or a
# conflict). Child processes inherit AIDE_MEMOIRE_AI_DIR, so they resolve the same dir.
# Source _resolve-node.sh first when possible; otherwise `node` on PATH is tried.
_am_resolve_data_dir() {
  local new="$HOME/.aide-memoire-ai" old="$HOME/.total-recall" root out
  if [ -n "${AIDE_MEMOIRE_AI_DIR:-}" ]; then AIDE_MEMOIRE_AI_DIR_STATE=env; return; fi
  if [ -n "${TOTAL_RECALL_DIR:-}" ]; then AIDE_MEMOIRE_AI_DIR="$TOTAL_RECALL_DIR"; AIDE_MEMOIRE_AI_DIR_STATE=env; return; fi
  if ! [ -d "$old" ] || [ -L "$old" ]; then
    # No real legacy directory. A legacy symlink with no new dir is the user's own setup.
    if [ -L "$old" ] && ! [ -e "$new" ] && ! [ -L "$new" ]; then
      AIDE_MEMOIRE_AI_DIR="$old"; AIDE_MEMOIRE_AI_DIR_STATE=legacy-link
    else
      AIDE_MEMOIRE_AI_DIR="$new"; AIDE_MEMOIRE_AI_DIR_STATE=current
    fi
    return
  fi
  root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." >/dev/null 2>&1 && pwd -P)"
  local node="${NODE_BIN:-$(command -v node 2>/dev/null || true)}"
  if [ -n "$node" ] && out=$("$node" "$root/scripts/data-dir.mjs" --resolve) && [ -n "$out" ]; then
    AIDE_MEMOIRE_AI_DIR="${out%%$'\n'*}"
    AIDE_MEMOIRE_AI_DIR_STATE="${out#*$'\n'}"
    AIDE_MEMOIRE_AI_DIR_STATE="${AIDE_MEMOIRE_AI_DIR_STATE%$'\n'}"
  else
    # No node: leave the legacy directory where it is and use it.
    AIDE_MEMOIRE_AI_DIR="$old"; AIDE_MEMOIRE_AI_DIR_STATE=no-node
  fi
}
_am_resolve_data_dir
unset -f _am_resolve_data_dir
export AIDE_MEMOIRE_AI_DIR AIDE_MEMOIRE_AI_DIR_STATE
