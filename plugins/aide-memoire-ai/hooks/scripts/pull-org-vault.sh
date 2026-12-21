#!/usr/bin/env bash
set -euo pipefail

. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)/_resolve-node.sh"   # sets NODE_BIN (nvm/stripped-PATH safe)
. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)/_resolve-data-dir.sh"   # sets AIDE_MEMOIRE_AI_DIR (migrates ~/.total-recall once)

ORG_VAULT="$AIDE_MEMOIRE_AI_DIR/org"
BRANCH="knowledge"
CONFIG_FILE="$AIDE_MEMOIRE_AI_DIR/config.json"

if [ -f "$CONFIG_FILE" ]; then
  ORG_VAULT=$("$NODE_BIN" -e "try { const c=JSON.parse(require('fs').readFileSync('$CONFIG_FILE','utf8')); let p=c.orgVault; if(p){ p=p.replace(/^~(?=\/|$)/, require('os').homedir()); p=require('path').dirname(require('path').resolve(p)); } console.log(p || '$ORG_VAULT'); } catch { console.log('$ORG_VAULT'); }")
  # Honor an explicit orgBranch in config.json (same key sync-org-memory.mjs reads).
  # Falls back to the `knowledge` default above on any error/absence — the same
  # fallback sync-org-memory.mjs and install.sh use. This keeps the pull hook and the
  # PostToolUse sync hook on the SAME branch — the two previously disagreed (pull
  # defaulted to `knowledge`, sync to `org-vault`), so a store pushed to a branch the
  # pull never cloned. env-pass is injection-safe
  # (mirrors the orgRepo read below): a quote/backtick in $HOME can't break the read.
  ORG_BRANCH=$(CONFIG_FILE="$CONFIG_FILE" "$NODE_BIN" -e "try{process.stdout.write(String(JSON.parse(require('fs').readFileSync(process.env.CONFIG_FILE,'utf8')).orgBranch||''))}catch{}" 2>/dev/null || echo "")
  [ -n "$ORG_BRANCH" ] && BRANCH="$ORG_BRANCH"
fi
# Read orgRepo from config.json via node (node is a hard dependency of this
# plugin; python3 is not guaranteed). Falls back to '' on any error.
# Pass $CONFIG_FILE to node via env, not by interpolating it into the JS string
# literal (mirrors load-memory-index.sh): a quote/backtick in $HOME would break
# the readFileSync literal and silently skip org sync. env-pass is injection-safe.
ORG_REPO=$(CONFIG_FILE="$CONFIG_FILE" "$NODE_BIN" -e "try{process.stdout.write(String(JSON.parse(require('fs').readFileSync(process.env.CONFIG_FILE,'utf8')).orgRepo||''))}catch{}" 2>/dev/null || echo "")
if [ -z "$ORG_REPO" ]; then
  echo '{"continue":true,"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"Org vault skipped: orgRepo not set in ~/.aide-memoire-ai/config.json"}}'
  exit 0
fi

# Reject a non-URL orgRepo early. A typo or a local path in config.json would
# hand `gh repo clone` / `git clone` an unusable argument (confusing error) or,
# for a path that happens to exist locally, attempt a clone of an unintended
# source. Only https:// and git@ SSH URLs are valid remotes.
case "$ORG_REPO" in
  https://*|git@*) ;;
  *) echo '{"continue":true,"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"Org vault skipped: orgRepo in config.json is not an https:// or git@ SSH URL."}}'; exit 0 ;;
esac

# Use gh for authenticated git operations
export GIT_ASKPASS=""
export GIT_TERMINAL_PROMPT=0
# Defense-in-depth against a teammate-pushed .gitmodules with an ext:: submodule
# URL (ext:: is literal command execution — never legitimate). The orgRepo clone
# URL is already constrained to https/git@ above, so ext:: can't enter via
# ORG_REPO; this closes the submodule-transport class. GIT_CONFIG_* env covers
# gh clone, git clone, and git pull uniformly (gh spawns git as a subprocess that
# inherits the env). --no-recurse-submodules on the direct git clone/pull below
# ensures a pushed .gitmodules is never fetched even if a future change recursed.
# protocol.file is intentionally left at its default so local-path clones (and
# the e2e test's bare remote) keep working — the submodule fetch path is closed
# by --no-recurse-submodules, not by blocking file://.
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0=protocol.ext.allow
export GIT_CONFIG_VALUE_0=never
GH_TOKEN=$(gh auth token 2>/dev/null || echo "")
[ -n "$GH_TOKEN" ] && export GITHUB_TOKEN="$GH_TOKEN"

mkdir -p "$ORG_VAULT"

# Emit a SessionStart context line; node JSON-encodes it so git error text with
# quotes/backslashes can't break the envelope.
emit_ctx() {
  MSG="$1" "$NODE_BIN" -e 'process.stdout.write(JSON.stringify({continue:true,hookSpecificOutput:{hookEventName:"SessionStart",additionalContext:process.env.MSG}}))'
  echo
}

if [ ! -d "$ORG_VAULT/.git" ]; then
  # The MCP server ensureDir()s the org vault subdirectory (e.g. org/org-vault/)
  # at boot, so this clone target is often non-empty before the first clone ever
  # succeeds — and `git clone` refuses a non-empty destination, failing on every
  # session forever. Empty directories are safe to drop (the clone recreates
  # them); anything containing a file is left untouched and reported.
  if [ -n "$(find "$ORG_VAULT" -mindepth 1 ! -type d -print -quit 2>/dev/null)" ]; then
    emit_ctx "Failed to clone org vault: $ORG_VAULT contains files but is not a git repo. Move it aside to let the next session clone it."
    exit 0
  fi
  find "$ORG_VAULT" -mindepth 1 -depth -type d -empty -delete 2>/dev/null || true

  if ! gh repo clone "$ORG_REPO" "$ORG_VAULT" -- --no-recurse-submodules --branch "$BRANCH" --depth 1 2>/dev/null; then
    if ! CLONE_ERR=$(git clone --no-recurse-submodules --branch "$BRANCH" --depth 1 "$ORG_REPO" "$ORG_VAULT" 2>&1 >/dev/null); then
      LAST=$(printf '%s\n' "$CLONE_ERR" | grep -v '^[[:space:]]*$' | tail -n 1)
      emit_ctx "Failed to clone org vault${LAST:+: $LAST}"
      exit 0
    fi
  fi
  # The server polls for this marker; drop it so a running session reconciles
  # the newly cloned org memories without requiring a restart.
  touch "$AIDE_MEMOIRE_AI_DIR/.reconcile-requested"
  echo '{"continue":true,"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"Org vault cloned."}}'
  exit 0
fi

cd "$ORG_VAULT"
BEFORE=$(git rev-parse HEAD 2>/dev/null || echo "")
# Pull with a real success/failure branch. The old form `git pull ... || true`
# swallowed pull failures and then reported "up-to-date" whenever BEFORE==AFTER —
# so a network/auth error looked identical to "nothing new", silently leaving the
# vault stale. Now a failed pull is reported as such (and the local copy is used).
if git pull --ff-only --no-recurse-submodules origin "$BRANCH" 2>/dev/null; then
  AFTER=$(git rev-parse HEAD 2>/dev/null || echo "")
  if [ "$BEFORE" = "$AFTER" ]; then
    echo '{"continue":true,"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"Org vault up-to-date."}}'
  else
    # Ask the running server to reconcile so teammates' pushed memories surface
    # without a session restart.
    touch "$AIDE_MEMOIRE_AI_DIR/.reconcile-requested"
    echo "{\"continue\":true,\"hookSpecificOutput\":{\"hookEventName\":\"SessionStart\",\"additionalContext\":\"Org vault updated: $BEFORE -> $AFTER\"}}"
  fi
else
  echo '{"continue":true,"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"Org vault pull failed (network/auth) — using local copy."}}'
fi
