#!/usr/bin/env bash
#
# install.sh — aide-memoire-ai complete install & setup
#
# One-shot, state-aware setup for the aide-memoire-ai plugin.
# Runs the full first-run initialization in one go:
#   1. Detect plugin path
#   2. Create vault directories
#   3. Register the MCP server
#   4. Build the initial index
#   5b. Statusline         (optional, --statusline)
#   5d. VS Code MCP entry  (optional, --vscode)
#   6. Org vault            (optional)
#   7. Vector search        (default on; provider auto-detected)
#   7b. Gemini extension   (optional, --gemini; after 7 so the copy has the vector deps)
#   8. Verify
#
# Every step checks current state before acting, so the script is SAFE TO
# RE-RUN on a partially set-up installation.
#
# Usage:
#   ./install.sh [options]
#
# On start (interactive, unless a profile flag or --vector/--no-vector/-y is
# given) the script asks which install profile you want:
#   a. Minimal  — no optional dependencies, no local LLM. TF-IDF + Ebbinghaus
#                 search only; smallest footprint, works air-gapped.
#   b. Complete — DEFAULT. Hybrid vector search. Embeddings come from a local
#                 in-process HuggingFace MiniLM via @huggingface/transformers
#                 (~450 MB multilingual model on first use); sqlite-vec + better-sqlite3 back the
#                 vector store. No external service, no daemon to run.
#
# Options:
#   --complete                Non-interactive profile b (hybrid vector search,
#                             local HuggingFace embeddings). Same as --vector.
#                             This is the default when no profile is chosen.
#   --default                 Alias for --complete (the default profile = hybrid
#                             vector search with the local embedder). Kept so a
#                             bare "install the default" maps to semantic-on.
#   --plugin-root PATH        Path to the aide-memoire-ai plugin dir
#                             (default: this script's own directory)
#   --statusline              Install the aide-memoire-ai status line: copies
#                             statusline.sh to ~/.claude/aide-memoire-ai-statusline.sh
#                             and wires `statusLine` into ~/.claude/settings.json
#                             (shows the plugin version in the bottom bar). Skipped
#                             if a statusLine is already configured.
#   --gemini                  Install the plugin as a Gemini CLI extension.
#                             Equivalent to `agy plugin install <plugin-root>`
#                             — copies the dir into ~/.gemini/extensions/aide-memoire-ai/
#                             and registers the MCP server + hooks (hooks/hooks.gemini.json)
#                             automatically. Requires the `agy` CLI on PATH.
#   --vscode                  Register the MCP server in VS Code's user mcp.json
#                             (Copilot / agent mode), by absolute path, via the
#                             node-resolving launcher scripts/start-server.sh. Needed only
#                             when VS Code agent plugins are off. Also prints the
#                             Visual Studio .mcp.json snippet.
#   --org-repo URL            Enable the shared org vault from this git repo.
#                             Any git host works (GitHub, GitLab, Bitbucket,
#                             self-hosted): pass an https:// URL (typically
#                             ending in .git) or a git@ SSH URL. `gh` is used
#                             for authentication when the host is GitHub and
#                             falls back to plain git otherwise.
#   --allowed-email-domain D  Allow this work-email domain through the org-vault
#                             privacy filter (default blocks ALL emails)
#   --vector                  Enable hybrid vector search (local HuggingFace
#                             multilingual MiniLM embeddings, ~450 MB on first use)
#   --no-vector               Skip vector search without prompting
#   --rebuild                 Force a rebuild (npm ci && npm run build) even if
#                             dist/ already has all 6 build artifacts. Useful
#                             after a `git pull` when you want a clean rebuild.
#   --strict                  Exit non-zero if the Step 8 verification finds the
#                             install incomplete (dist/index.js missing, or the
#                             MCP server not registered). Intended for unattended
#                             installs (CI, provisioning) with -y, which cannot
#                             otherwise detect failure — without it the script
#                             only warns and still exits 0.
#   -y, --yes                 Non-interactive: take defaults (Complete profile
#                             with vector search), skip optional prompts (org
#                             vault) unless their flags were given
#   -h, --help                Show this help and exit
#
# Windows:
#   Run this script from Git Bash (ships with Git for Windows). Claude Code on
#   Windows also runs the plugin hooks through Git Bash, so having it installed
#   covers both. Notes:
#     - `flock` is not available in Git Bash — org-sync coalescing degrades
#       gracefully to one sync per write (handled in sync-org-memory.sh).
#     - Use a Windows Node.js (node.exe on PATH); WSL node won't be visible.
#
# Prerequisites:
#   - Node.js v18+
#   - gh CLI authenticated (`gh auth status`) — only for a GitHub-hosted org
#     vault; other hosts just need working git credentials for the remote
#   - agy CLI on PATH — only for --gemini
#
# --------------------------------------------------------------------------
# What the script does — each checking state first so
# it's safe to re-run:
#
#   1. Detect plugin path — --plugin-root → $CLAUDE_PLUGIN_ROOT → the script's
#      own dir (it ships at the plugin root) → claude mcp get → prompt.
#   2. Create vault dirs — ~/.aide-memoire-ai/personal-vault/{architecture,
#      decisions,…} + org/; skips if already populated.
#   3. Register MCP server — skips if present; else
#      claude mcp add-json … --scope user, then checks for "Failed to connect".
#   4. Build initial index via hooks/scripts/build-memory-index.sh.
#   5b. Statusline (optional, --statusline) — copies statusline.sh to
#      ~/.claude/aide-memoire-ai-statusline.sh and wires `statusLine` into
#      ~/.claude/settings.json (shows the plugin version in the bottom bar).
#      Skipped if a statusLine is already configured.
#   6. Org vault (optional) — prompts or --org-repo/--allowed-email-domain;
#      writes config.json, runs pull-org-vault.sh.
#   7. Vector search (default on) — --vector/--no-vector or the profile choice;
#      installs sqlite-vec + better-sqlite3 + @huggingface/transformers (local
#      HuggingFace MiniLM embedder), then npm run build.
#   7b. Gemini CLI extension (optional, --gemini) — runs after 7, then
#      `agy plugin install <plugin-root>`, which copies the plugin
#      dir into ~/.gemini/extensions/aide-memoire-ai/ and registers the MCP
#      server (from gemini-extension.json) and the hooks (from
#      hooks/hooks.gemini.json) automatically. Skipped if `agy` is not
#      on PATH. The hooks file uses Gemini's event-name renames
#      (PostToolUse→AfterTool, PreCompact→PreCompress) and a full
#      mcp_aide-memoire-ai_* matcher; the script bodies are the same as
#      the Claude Code hook scripts.
#   8. Verify + a summary of what was set up vs. skipped.
#
# It adds a prerequisite check (Node ≥18, gh auth), flags for non-interactive
# use (-y, --vector, --org-repo, …), and --help.
# --------------------------------------------------------------------------
set -uo pipefail

# --------------------------------------------------------------------------
# Setup / helpers
# --------------------------------------------------------------------------
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)"
VAULT_HOME="$HOME/.aide-memoire-ai"
CONFIG_FILE="$VAULT_HOME/config.json"
SETTINGS_FILE="$HOME/.claude/settings.json"

# Defaults / flag state
PLUGIN_ROOT=""
STATUSLINE=0
ORG_REPO=""
ORG_DOMAIN=""
ORG_DOMAIN_CLEARED=0  # set to 1 only when the user explicitly blanks the work domain
VECTOR=""        # "" = ask, "yes" = install, "no" = skip
ASSUME_YES=0
GEMINI=0         # --gemini: install the extension into ~/.gemini/extensions/
VSCODE=0         # --vscode: register the MCP server in VS Code's user mcp.json
STRICT=0         # --strict: exit non-zero if Step 8 finds the install incomplete
REBUILD=0        # --rebuild: force a rebuild even if dist/ already has all artifacts

# Step 8 records verification failures here. The script deliberately has no
# `set -e` (every step must run so the summary is complete), so a failed verify
# cannot abort mid-way — it is collected and acted on at the very end.
VERIFY_FAILURES=()
verify_fail() { VERIFY_FAILURES+=("$1"); warn "$1"; }

if [ -t 1 ]; then
  C_BOLD=$'\033[1m'; C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_RED=$'\033[31m'; C_RST=$'\033[0m'
else
  C_BOLD=""; C_GREEN=""; C_YELLOW=""; C_RED=""; C_RST=""
fi

step() { printf '\n%s== %s ==%s\n' "$C_BOLD" "$1" "$C_RST"; }
info() { printf '  %s\n' "$1"; }
ok()   { printf '  %s✓%s %s\n' "$C_GREEN" "$C_RST" "$1"; }
warn() { printf '  %s!%s %s\n' "$C_YELLOW" "$C_RST" "$1"; }
err()  { printf '  %sx%s %s\n' "$C_RED" "$C_RST" "$1" >&2; }
die()  { err "$1"; exit 1; }

# Track what happened for the closing summary
SUMMARY=()
note() { SUMMARY+=("$1"); }

# Run `claude mcp …` from an empty folder. From a folder holding a .mcp.json —
# the plugin root ships one, and users run ./install.sh from there — `claude mcp
# get aide-memoire-ai` resolves the PROJECT-scope server declared in it, and an
# unscoped `claude mcp remove aide-memoire-ai` rewrote that file to
# {"mcpServers": {}}, silently removing every MCP tool of the installed plugin.
MCP_CWD=$(mktemp -d)
trap 'rm -rf "$MCP_CWD"' EXIT
claude_mcp() { ( cd "$MCP_CWD" && claude mcp "$@" ); }

usage() { sed -n '2,/^set -uo/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//; s/^#$//; /^set -uo/d'; }

# Ask a yes/no question. Honors --yes (returns the supplied default).
# Usage: ask_yes_no "Question?" "y|n"   -> returns 0 for yes, 1 for no
ask_yes_no() {
  local q="$1" default="${2:-n}" reply
  if [ "$ASSUME_YES" -eq 1 ] || [ ! -t 0 ]; then
    [ "$default" = "y" ]; return
  fi
  read -rp "  $q [$([ "$default" = y ] && echo Y/n || echo y/N)] " reply
  reply="${reply:-$default}"
  [[ "$reply" =~ ^[Yy] ]]
}

# Prompt for a value (skipped under --yes / non-tty; returns empty there)
ask_value() {
  local q="$1" __var="$2" reply
  if [ "$ASSUME_YES" -eq 1 ] || [ ! -t 0 ]; then return; fi
  read -rp "  $q " reply
  printf -v "$__var" '%s' "$reply"
}

# --------------------------------------------------------------------------
# Parse args
# --------------------------------------------------------------------------
while [ $# -gt 0 ]; do
  case "$1" in
    --plugin-root)         PLUGIN_ROOT="${2:?--plugin-root needs a path}"; shift 2;;
    --statusline)          STATUSLINE=1; shift;;
    --gemini)              GEMINI=1; shift;;
    --vscode)              VSCODE=1; shift;;
    --org-repo)            ORG_REPO="${2:?--org-repo needs a URL}"; shift 2;;
    --allowed-email-domain) ORG_DOMAIN="${2:?--allowed-email-domain needs a domain}"; shift 2;;
    --vector|--complete|--default)   VECTOR="yes"; shift;;
    --no-vector) VECTOR="no"; shift;;
    --strict)              STRICT=1; shift;;
    --rebuild)              REBUILD=1; shift;;
    -y|--yes)              ASSUME_YES=1; shift;;
    -h|--help)             usage; exit 0;;
    *) die "Unknown option: $1  (try --help)";;
  esac
done

# --------------------------------------------------------------------------
# Step 0 — Install profile
# --------------------------------------------------------------------------
# Ask up front which profile to install, unless the choice is already implied
# by a flag (--vector/--no-vector/--complete) or -y (defaults apply).
if [ -z "$VECTOR" ] && [ "$ASSUME_YES" -ne 1 ] && [ -t 0 ]; then
  step "Install profile"
  info "a. Minimal  — no optional dependencies, no local LLM (TF-IDF search only)"
  info "b. Complete — hybrid vector search; local multilingual MiniLM embeddings (~450 MB on first use, no external service)"
  read -rp "  Which profile? [a/B] " PROFILE_REPLY
  case "${PROFILE_REPLY:-b}" in
    [Aa]*) VECTOR="no";  ok "Profile: minimal (no optional dependencies)";;
    *)     VECTOR="yes"; ok "Profile: complete (hybrid vector search)";;
  esac
fi
# Non-interactive (-y or no tty) with no explicit --vector/--no-vector flag:
# the default profile is Complete (hybrid vector search).
[ -z "$VECTOR" ] && VECTOR="yes"

# --------------------------------------------------------------------------
# Prerequisites
# --------------------------------------------------------------------------
step "Prerequisites"
# Windows (Git Bash / MSYS) awareness — the script works there, with caveats.
case "$(uname -s 2>/dev/null)" in
  MINGW*|MSYS*|CYGWIN*)
    info "Windows (Git Bash) detected."
    command -v flock >/dev/null 2>&1 \
      || warn "'flock' not available — org-sync coalescing degrades to one sync per write (safe)."
    ;;
esac
command -v node >/dev/null 2>&1 || die "Node.js not found on PATH (need v18+)."
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
if [ "$NODE_MAJOR" -lt 18 ]; then
  die "Node.js v18+ required (found $(node -v))."
fi
ok "Node.js $(node -v)"
# The VS Code extension's bundled claude is not on PATH: resolve it and expose it as `claude`.
. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)/hooks/scripts/_resolve-claude.sh"
if [ -n "$CLAUDE_BIN" ] && ! command -v claude >/dev/null 2>&1; then
  claude() { "$CLAUDE_BIN" "$@"; }
  ok "claude CLI: $CLAUDE_BIN (not on PATH)"
fi
command -v claude >/dev/null 2>&1 || warn "'claude' CLI not found — MCP registration (Step 3) will be skipped."
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  ok "gh CLI authenticated"
else
  warn "gh CLI not authenticated — needed only for a GitHub-hosted org vault (Step 6); other hosts use plain git."
fi
# `agy` is optional — only required if --gemini is passed. Warn-but-don't-fail
# so non-Gemini users don't see a hard error.
command -v agy >/dev/null 2>&1 || warn "'agy' CLI not found on PATH — required only for --gemini (Step 7b)."

# --------------------------------------------------------------------------
# Step 1 — Detect plugin path
# --------------------------------------------------------------------------
step "Step 1 — Detect plugin path"
# `dist/` is gitignored and built by CI, so a git checkout has no dist/index.js
# to detect against. The stable marker for "this is the plugin root" is the
# manifest, which is tracked; dist/ is then built below if it is missing.
PLUGIN_MARKER=".claude-plugin/plugin.json"
if [ -z "$PLUGIN_ROOT" ]; then
  # Prefer an explicit env var, otherwise this script's own directory
  # (install.sh ships at the plugin root).
  PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-$SCRIPT_DIR}"
  if [ ! -f "$PLUGIN_ROOT/$PLUGIN_MARKER" ] && command -v claude >/dev/null 2>&1; then
    FROM_MCP=$(claude_mcp get aide-memoire-ai 2>/dev/null \
      | grep -o '"[^"]*dist/index.js"' | sed 's|/dist/index.js"||; s|^"||')
    [ -n "$FROM_MCP" ] && PLUGIN_ROOT="$FROM_MCP"
  fi
fi
if [ ! -f "$PLUGIN_ROOT/$PLUGIN_MARKER" ]; then
  ask_value "Path to the aide-memoire-ai plugin directory?" PLUGIN_ROOT
fi
[ -f "$PLUGIN_ROOT/$PLUGIN_MARKER" ] \
  || die "Could not locate $PLUGIN_MARKER under '$PLUGIN_ROOT'. Pass --plugin-root."
PLUGIN_ROOT="$(cd -- "$PLUGIN_ROOT" && pwd -P)"
ok "Plugin root: $PLUGIN_ROOT"

# Build the bundle when it is absent (or any of its 6 artifacts is), or when
# --rebuild was passed. Release zips ship a prebuilt dist/; a marketplace/
# git-subdir install or a manual clone does not, because dist/ is gitignored
# — so this is the step that makes those paths runnable at all.
DIST_ARTIFACTS=(index.js frontmatter.mjs build-index-cache.mjs privacy-filter.mjs spec-config.mjs spec-fields.mjs)
DIST_INCOMPLETE=0
for f in "${DIST_ARTIFACTS[@]}"; do
  [ -f "$PLUGIN_ROOT/dist/$f" ] || DIST_INCOMPLETE=1
done
if [ "$DIST_INCOMPLETE" -eq 1 ] || [ "$REBUILD" -eq 1 ]; then
  if [ ! -f "$PLUGIN_ROOT/package.json" ]; then
    die "dist/ is missing build artifacts and '$PLUGIN_ROOT' has no package.json to build from."
  fi
  if [ "$REBUILD" -eq 1 ]; then
    info "--rebuild — building the plugin bundle (npm ci && npm run build)"
  else
    info "dist/ incomplete — building the plugin bundle (npm ci && npm run build)"
  fi
  ( cd "$PLUGIN_ROOT" && npm ci --no-audit --no-fund && npm run build ) \
    || die "Build failed in '$PLUGIN_ROOT'. Run 'npm ci && npm run build' there and re-run install.sh."
  ok "Built dist/index.js"
fi
for f in "${DIST_ARTIFACTS[@]}"; do
  [ -f "$PLUGIN_ROOT/dist/$f" ] \
    || die "Build completed but dist/$f is still missing under '$PLUGIN_ROOT'."
done

# Surface which version is actually being installed. A resolved PLUGIN_ROOT
# inside the Claude plugin cache is pinned to the git SHA of the last
# `claude plugin update` and can silently lag a newer checkout.
PLUGIN_VERSION=$(node -e 'try{process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1]+"/.claude-plugin/plugin.json","utf8")).version||"unknown")}catch{process.stdout.write("unknown")}' "$PLUGIN_ROOT" 2>/dev/null || echo unknown)
info "Plugin version: $PLUGIN_VERSION"
case "$PLUGIN_ROOT" in
  */.claude/plugins/cache/aide-memoire-ai-local/*)
    info "Local build (aide-memoire-ai-local) — after 'git pull', re-run ./install.sh in your clone."
    ;;
  */.claude/plugins/cache/*)
    warn "PLUGIN_ROOT is inside the Claude plugin cache — this copy is pinned to the last 'claude plugin update' and may lag the repo."
    warn "If you have a checkout, re-run this script from there (or pass --plugin-root <checkout>/plugins/aide-memoire-ai)."
    ;;
esac

# Detect an active plugin-manager install of aide-memoire-ai. When present, the
# plugin's own .mcp.json already provides the MCP server, so Step 3 skips the
# user-scope registration to avoid running TWO servers / double index injection.
PLUGIN_MANAGED=0
INSTALLED_PLUGINS_FILE="$HOME/.claude/plugins/installed_plugins.json"
if [ -f "$INSTALLED_PLUGINS_FILE" ]; then
  if node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(Object.keys(d.plugins||{}).some(k=>k.split("@")[0]==="aide-memoire-ai")?0:1)' "$INSTALLED_PLUGINS_FILE" 2>/dev/null; then
    PLUGIN_MANAGED=1
  fi
fi

# --------------------------------------------------------------------------
# Step 2 — Create vault directories
# --------------------------------------------------------------------------
step "Step 2 — Create vault directories"
# 3.0 rename: move a 2.x ~/.total-recall to ~/.aide-memoire-ai BEFORE creating anything
# here; creating ~/.aide-memoire-ai first would turn the move into a two-directory conflict.
# shellcheck source=hooks/scripts/_resolve-data-dir.sh
. "$PLUGIN_ROOT/hooks/scripts/_resolve-data-dir.sh"
VAULT_HOME="$AIDE_MEMOIRE_AI_DIR"
CONFIG_FILE="$VAULT_HOME/config.json"
case "$AIDE_MEMOIRE_AI_DIR_STATE" in
  migrated) ok "Moved ~/.total-recall to ~/.aide-memoire-ai (the old path is now a symlink)";;
  conflict) warn "Both ~/.total-recall and ~/.aide-memoire-ai hold data; using ~/.total-recall. Merge them by hand and remove one.";;
  error|no-node) warn "Could not move ~/.total-recall to ~/.aide-memoire-ai; using ~/.total-recall.";;
esac
PERSONAL_VAULT="$VAULT_HOME/personal-vault"
ORG_VAULT="$VAULT_HOME/org/org-vault"
ORG_DIR="$VAULT_HOME/org"

# Initialize config.json defaults if they do not exist
mkdir -p "$VAULT_HOME"
NODE_BIN=$(command -v node || echo "")
if [ -n "$NODE_BIN" ]; then
  "$NODE_BIN" - "$CONFIG_FILE" "$VECTOR" <<'NODE'
const fs = require('fs');
const [, , cfgPath, vector] = process.argv;
let c = {};
try { c = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (_) {}
let modified = false;
if (c.enableMultilingualSearch === undefined) { c.enableMultilingualSearch = true; modified = true; }
// The server installs missing vector deps on boot unless this is false (after
// `claude plugin update` the new version dir has none). Record the profile choice.
const autoInstall = vector !== 'no';
if (c.autoInstallVectorDeps !== autoInstall) { c.autoInstallVectorDeps = autoInstall; modified = true; }
if (modified) {
  const tmp = cfgPath + '.tmp.' + Math.random().toString(36).slice(2);
  fs.writeFileSync(tmp, JSON.stringify(c, null, 2) + '\n');
  fs.renameSync(tmp, cfgPath);
}
NODE
fi

if [ -f "$CONFIG_FILE" ]; then
  NODE_BIN=$(command -v node || echo "")
  if [ -n "$NODE_BIN" ]; then
    PERSONAL_VAULT=$("$NODE_BIN" -e "try { const c=JSON.parse(require('fs').readFileSync('$CONFIG_FILE','utf8')); let p=c.personalVault; if(p){ p=p.replace(/^~(?=\/|$)/, require('os').homedir()); p=require('path').resolve(p); } console.log(p || '$PERSONAL_VAULT'); } catch { console.log('$PERSONAL_VAULT'); }")
    ORG_VAULT=$("$NODE_BIN" -e "try { const c=JSON.parse(require('fs').readFileSync('$CONFIG_FILE','utf8')); let p=c.orgVault; if(p){ p=p.replace(/^~(?=\/|$)/, require('os').homedir()); p=require('path').resolve(p); } console.log(p || '$ORG_VAULT'); } catch { console.log('$ORG_VAULT'); }")
    ORG_DIR=$(dirname "$ORG_VAULT")
  fi
fi

if [ -d "$PERSONAL_VAULT" ] && [ -n "$(ls -A "$PERSONAL_VAULT" 2>/dev/null)" ]; then
  ok "Vault directories already exist."
else
  mkdir -p "$PERSONAL_VAULT"/{architecture,decisions,troubleshooting,meetings,knowledge,journal}
  mkdir -p "$ORG_DIR"
  ok "Created $PERSONAL_VAULT/{architecture,decisions,troubleshooting,meetings,knowledge,journal} and $ORG_DIR/"
  note "Vault directories created."
fi

# H1 durability: make the personal vault a LOCAL-ONLY git repo so an out-of-band
# file loss is recoverable (`git -C … restore`). The self-healing index rebuilds
# FROM the .md files, so if the files vanish there is nothing to heal from — a
# 2026-07-31 incident that required mining session transcripts to recover.
# session-end.sh auto-commits this repo each session (it only commits an EXISTING
# repo — this is the one-time init). STRICTLY LOCAL: no remote is ever added, and
# a pre-push hook hard-blocks pushes (the vault holds private memories). Idempotent
# and best-effort: skipped if git is unavailable or the repo already exists.
if command -v git >/dev/null 2>&1 && [ -d "$PERSONAL_VAULT" ] && [ ! -d "$PERSONAL_VAULT/.git" ]; then
  if git -C "$PERSONAL_VAULT" init -q 2>/dev/null; then
    git -C "$PERSONAL_VAULT" config user.email "local@aide-memoire-ai" 2>/dev/null || true
    git -C "$PERSONAL_VAULT" config user.name "aide-memoire-ai-local" 2>/dev/null || true
    printf '.superseded/\n*.tmp.*\nvectors.db*\n' > "$PERSONAL_VAULT/.gitignore"
    mkdir -p "$PERSONAL_VAULT/.git/hooks"
    printf '#!/bin/sh\necho "aide-memoire-ai: personal-vault is LOCAL-ONLY — push is blocked by design." >&2\nexit 1\n' \
      > "$PERSONAL_VAULT/.git/hooks/pre-push"
    chmod +x "$PERSONAL_VAULT/.git/hooks/pre-push" 2>/dev/null || true
    git -C "$PERSONAL_VAULT" add -A 2>/dev/null || true
    git -C "$PERSONAL_VAULT" commit -q -m "personal-vault baseline" 2>/dev/null || true
    ok "Personal vault is now a local-only git repo (durability snapshots on session end)."
  fi
fi

# --------------------------------------------------------------------------
# Step 3 — Register MCP server
# --------------------------------------------------------------------------
step "Step 3 — Register MCP server"
# 3.0 rename: 2.x registered a user-scope server named `total-recall`; left in place it
# would start the old plugin's server next to this one. User scope only, never unscoped.
if command -v claude >/dev/null 2>&1 && claude_mcp get total-recall >/dev/null 2>&1; then
  if claude_mcp remove total-recall -s user >/dev/null 2>&1; then
    ok "Removed the 2.x user-scope MCP registration 'total-recall' (renamed to aide-memoire-ai)."
  else
    warn "An MCP server 'total-recall' is still registered (not in user scope). Remove it with: claude mcp remove total-recall -s <scope>"
  fi
fi
if ! command -v claude >/dev/null 2>&1; then
  warn "'claude' CLI unavailable — skipping MCP registration."
  note "MCP registration skipped (no claude CLI)."
elif [ "$PLUGIN_MANAGED" -eq 1 ]; then
  # The plugin manager already provides the server via the plugin's .mcp.json —
  # a user-scope registration on top of it would start a second server and
  # inject the memory index twice per session. Clean up any stale one instead.
  # Always -s user: an unscoped remove deletes whichever scope matches first,
  # including a project-scope .mcp.json.
  if claude_mcp get aide-memoire-ai >/dev/null 2>&1; then
    info "Removing user-scope MCP registration (duplicate of the plugin-managed server)."
    claude_mcp remove aide-memoire-ai -s user 2>/dev/null || true
  fi
  ok "Plugin-managed install — MCP server comes from the plugin's .mcp.json; skipping user-scope registration."
  note "MCP registration skipped (plugin-managed)."
else
  if claude_mcp get aide-memoire-ai >/dev/null 2>&1; then
    info "MCP server 'aide-memoire-ai' already registered — removing for clean re-install."
    claude_mcp remove aide-memoire-ai -s user 2>/dev/null || true
    ok "Removed existing registration."
  fi
  # Pick the highest-versioned nvm node, else whatever is on PATH.
  # (The skill's one-liner accidentally *executed* the node binaries; we list
  # the paths instead, which is the intended behavior.)
  NODE_BIN=$(ls ~/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1)
  [ -n "$NODE_BIN" ] || NODE_BIN="$(command -v node)"
  info "Using node binary: $NODE_BIN"
  # Build the MCP registration JSON via node + JSON.stringify, passing the two
  # paths through env rather than interpolating them into the literal: a `"` or
  # `\` in $NODE_BIN or $PLUGIN_ROOT (a Windows-style path, an escaped char, an
  # apostrophe in a username) would break the hand-rolled JSON and make
  # `claude mcp add-json` fail — silently skipping registration. JSON.stringify
  # guarantees valid JSON regardless of path content; env-pass avoids any
  # shell/JS injection from the path (mirrors load-memory-index.sh).
  MCP_JSON=$(NODE_BIN="$NODE_BIN" PLUGIN_ROOT="$PLUGIN_ROOT" node -e 'process.stdout.write(JSON.stringify({type:"stdio",command:process.env.NODE_BIN,args:[process.env.PLUGIN_ROOT+"/dist/index.js"]}))')
  if claude_mcp add-json aide-memoire-ai "$MCP_JSON" --scope user; then
    # Capture `claude mcp get` output BEFORE grepping. This script runs under
    # `set -o pipefail` (line 78), and in the real failure case this guard is
    # meant to catch (wrong node path → stdio server unreachable) `claude mcp get`
    # prints "Failed to connect" AND exits non-zero. A bare `claude mcp get … |
    # grep -qi 'failed to connect'` pipeline then exits non-zero (pipefail takes
    # the rightmost non-zero stage = claude), the `if` is false, and the script
    # prints a FALSE `ok "Registered MCP server …"` while skipping the warning
    # that tells the user the node path is wrong — the guard could only ever fire
    # when claude exits 0 AND prints "Failed to connect", which is contradictory.
    # Capturing first (with `|| true` so a non-zero claude doesn't trip set -e
    # elsewhere) and grepping the captured string makes the match independent of
    # claude's exit status.
    MCP_GET_OUT=$(claude_mcp get aide-memoire-ai 2>&1 || true)
    if printf '%s' "$MCP_GET_OUT" | grep -qi 'failed to connect'; then
      warn "MCP server shows 'Failed to connect' — the node path may be wrong: $NODE_BIN"
      warn "Re-run with the correct node, or fix via 'claude mcp remove aide-memoire-ai -s user' + 'claude mcp add-json ...'."
    else
      ok "Registered MCP server 'aide-memoire-ai' (user scope)."
    fi
    note "MCP server registered."
  else
    warn "claude mcp add-json failed — register manually if needed."
  fi
fi

# --------------------------------------------------------------------------
# Step 4 — Build initial index
# --------------------------------------------------------------------------
step "Step 4 — Build initial index"
if [ -x "$PLUGIN_ROOT/hooks/scripts/build-memory-index.sh" ]; then
  if bash "$PLUGIN_ROOT/hooks/scripts/build-memory-index.sh" >/dev/null 2>&1; then
    ok "Built initial memory index."
  else
    warn "build-memory-index.sh exited non-zero (empty vault is fine on first run)."
  fi
else
  warn "build-memory-index.sh not found — skipping index build."
fi

# --------------------------------------------------------------------------
# Step 5 — Hooks
# --------------------------------------------------------------------------
# Hooks (SessionStart/PostToolUse/PreCompact/SessionEnd) auto-load from the
# plugin manifest's hooks/hooks.json — no wiring needed. A manual clone gets
# the same by installing the checkout as a local plugin:
#   claude plugin install "$(pwd)"
# which loads hooks/hooks.json exactly like a marketplace install (see
# INSTALL.md). There is no user-scope settings.json hook merge to maintain.
step "Step 5 — Hooks"
ok "Hooks auto-load from hooks/hooks.json (plugin install). Manual clone: run 'claude plugin install \"\$(pwd)\"'."

# --------------------------------------------------------------------------
# Step 5b — Statusline (optional, --statusline)
# --------------------------------------------------------------------------
step "Step 5b — Statusline (optional)"
if [ "$STATUSLINE" -ne 1 ]; then
  ok "Statusline skipped. (Pass --statusline to show the aide-memoire-ai version in the bottom bar.)"
elif [ ! -f "$PLUGIN_ROOT/statusline.sh" ]; then
  warn "statusline.sh not found at $PLUGIN_ROOT/statusline.sh — skipping."
  note "Statusline skipped (source missing)."
else
  LAUNCHER="$HOME/.claude/aide-memoire-ai-statusline.sh"
  mkdir -p "$(dirname "$LAUNCHER")"
  if cp -f "$PLUGIN_ROOT/statusline.sh" "$LAUNCHER" && chmod +x "$LAUNCHER"; then
    ok "Installed statusline launcher: $LAUNCHER"
  else
    warn "Could not install $LAUNCHER — statusline wiring skipped."
    note "Statusline skipped (copy failed)."
    LAUNCHER=""
  fi
  if [ -n "$LAUNCHER" ]; then
    # Wire `statusLine` into settings.json idempotently — skip if the user
    # already has any statusLine configured (don't clobber a custom one).
    # Mirrors the Step 5 hook-wiring node block: JSON.stringify guarantees
    # valid JSON regardless of the launcher path content.
    node - "$SETTINGS_FILE" "$LAUNCHER" <<'NODE'
const fs = require('fs');
const path = require('path');
const [, , settingsPath, launcher] = process.argv;
let s = {};
try { s = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch (_) {}
// A 2.x launcher (~/.claude/total-recall-statusline.sh) is ours to replace; any other is the user's.
if (s.statusLine && s.statusLine.command && !/total-recall-statusline\.sh$/.test(s.statusLine.command)) {
  console.log('SKIP: a statusLine is already configured in settings.json.');
  process.exit(0);
}
s.statusLine = { type: 'command', command: launcher };
fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
fs.writeFileSync(settingsPath, JSON.stringify(s, null, 2) + '\n');
console.log('WROTE: statusLine wired into settings.json.');
NODE
    if [ $? -eq 0 ]; then
      ok "Wired statusLine into $SETTINGS_FILE"
      note "Statusline installed (shows aide-memoire-ai version in the bottom bar)."
    else
      warn "settings.json wiring failed — add statusLine manually (see INSTALL.md)."
      note "Statusline launcher installed but settings wiring failed."
    fi
  fi
fi

# --------------------------------------------------------------------------
# Step 5d — VS Code MCP entry (optional, --vscode)
# --------------------------------------------------------------------------
step "Step 5d — VS Code MCP entry (optional)"
if [ "$VSCODE" -ne 1 ]; then
  ok "VS Code entry skipped. (Pass --vscode to register in VS Code's user mcp.json.)"
else
  VSCODE_ROOT="$PLUGIN_ROOT"
  case "$(uname -s)" in
    Darwin) VSCODE_MCP="$HOME/Library/Application Support/Code/User/mcp.json";;
    MINGW*|MSYS*|CYGWIN*)
      # Git Bash on Windows: VS Code reads %APPDATA%\Code\User, and node needs Windows-style paths.
      VSCODE_MCP="$(cygpath -u "${APPDATA:-$HOME/AppData/Roaming}")/Code/User/mcp.json"
      VSCODE_ROOT="$(cygpath -m "$PLUGIN_ROOT")";;
    *)      VSCODE_MCP="${XDG_CONFIG_HOME:-$HOME/.config}/Code/User/mcp.json";;
  esac
  if [ ! -x "$PLUGIN_ROOT/scripts/start-server.sh" ]; then
    warn "scripts/start-server.sh not found or not executable under $PLUGIN_ROOT — skipping."
  else
    VSCODE_RESULT=$(node "$PLUGIN_ROOT/scripts/register-vscode-mcp.mjs" "$VSCODE_MCP" "$VSCODE_ROOT" 2>/dev/null)
    case "$VSCODE_RESULT" in
      written)   ok "Registered aide-memoire-ai in $VSCODE_MCP"; note "VS Code MCP entry written.";;
      unchanged) ok "aide-memoire-ai already registered in $VSCODE_MCP";;
      *)         warn "$VSCODE_MCP is not strict JSON (comments?) — left untouched. Add this under \"servers\":"
                 info "\"aide-memoire-ai\": { \"type\": \"stdio\", \"command\": \"bash\", \"args\": [\"$VSCODE_ROOT/scripts/start-server.sh\"] }";;
    esac
  fi
  info "Visual Studio: put this in <solution>/.mcp.json (unverified, see plan step 1):"
  info "{ \"servers\": { \"aide-memoire-ai\": { \"type\": \"stdio\", \"command\": \"bash\", \"args\": [\"$VSCODE_ROOT/scripts/start-server.sh\"] } } }"
fi

# --------------------------------------------------------------------------
# Step 6 — Org vault (optional)
# --------------------------------------------------------------------------
step "Step 6 — Org vault (optional)"
ENABLE_ORG=0
if [ -n "$ORG_REPO" ]; then
  ENABLE_ORG=1
elif ask_yes_no "Enable the shared org vault (sync 'org'-tagged memories to a shared git repo)?" "n"; then
  ENABLE_ORG=1
  EXISTING_REPO=""
  if [ -f "$CONFIG_FILE" ]; then
    EXISTING_REPO=$("$NODE_BIN" -e "try { const c=JSON.parse(require('fs').readFileSync('$CONFIG_FILE','utf8')); console.log(c.orgRepo || ''); } catch { console.log(''); }")
  fi
  if [ -n "$EXISTING_REPO" ]; then
    ask_value "Git repo URL for the org vault (any host; https:// or git@ SSH)? [default: $EXISTING_REPO]" ORG_REPO
    [ -z "$ORG_REPO" ] && ORG_REPO="$EXISTING_REPO"
  else
    ask_value "Git repo URL for the org vault (any host; https:// or git@ SSH)?" ORG_REPO
  fi
  warn "The 'knowledge' branch (or the one set as orgBranch in config.json) must already exist with at least one commit."
  if [ -z "$ORG_DOMAIN" ]; then
    info "The privacy filter blocks all email addresses by default before pushing."
    info "You can specify a domain (e.g., company.com) to allow work emails to bypass the filter."
    ask_value "Work email domain to allow in org-vault sync (blank = block all)?" ORG_DOMAIN
    [ -z "$ORG_DOMAIN" ] && ORG_DOMAIN_CLEARED=1
  fi
fi

if [ "$ENABLE_ORG" -eq 1 ] && [ -n "$ORG_REPO" ]; then
  node - "$CONFIG_FILE" "$ORG_REPO" "$ORG_DOMAIN" "$ORG_DOMAIN_CLEARED" <<'NODE'
const fs = require('fs');
const [, , cfgPath, repo, domain, clearDomain] = process.argv;
let c = {};
try { c = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (_) {}
c.orgRepo = repo;
if (domain) c.allowedEmailDomains = [domain];
else if (clearDomain === '1') delete c.allowedEmailDomains;
// otherwise preserve the existing allowedEmailDomains array (safe re-run)
fs.writeFileSync(cfgPath, JSON.stringify(c, null, 2) + '\n');
NODE
  ok "Wrote orgRepo to $CONFIG_FILE${ORG_DOMAIN:+ (allowing @$ORG_DOMAIN)}"
  if [ -x "$PLUGIN_ROOT/hooks/scripts/pull-org-vault.sh" ]; then
    if bash "$PLUGIN_ROOT/hooks/scripts/pull-org-vault.sh"; then
      ok "Org vault cloned/pulled."
    else
      case "$ORG_REPO" in
        *github.com*) warn "Clone failed. Check: 'git ls-remote $ORG_REPO knowledge' and 'gh auth status'." ;;
        *)            warn "Clone failed. Check: 'git ls-remote $ORG_REPO knowledge' and your git credentials for this host." ;;
      esac
    fi
  fi
  note "Org vault enabled ($ORG_REPO)."
else
  ok "Org vault skipped. Enable later by setting 'orgRepo' in $CONFIG_FILE."
  note "Org vault skipped."
fi

# --------------------------------------------------------------------------
# Step 7 — Vector search (optional)
# --------------------------------------------------------------------------
step "Step 7 — Vector search"
if [ "$VECTOR" = "yes" ]; then
  # The local HuggingFace MiniLM embedder needs all three: sqlite-vec +
  # better-sqlite3 back the vector store, @huggingface/transformers serves the
  # in-process embeddings. There is no external daemon, so there is no provider
  # branch — every Complete install pulls the same dep set.
  VEC_DEPS="@huggingface/transformers sqlite-vec better-sqlite3"
  info "Installing vector-search dependencies (local HuggingFace MiniLM) in $PLUGIN_ROOT ..."
  # --no-save: these deps are ALREADY declared in package.json `optionalDependencies`
  # (so the bundle externalizes them and the plugin loads without them). A bare
  # `npm install <pkg>` (npm 7+) defaults to --save, which would duplicate them into
  # `dependencies` — and if the maintainer ever committed that locally-mutated
  # package.json, consumers' `claude plugin update` would treat them as required,
  # defeating graceful degradation. --no-save installs into node_modules only,
  # leaving package.json untouched.
  # shellcheck disable=SC2086  # VEC_DEPS is an intentional word-split list
  # --no-audit/--no-fund/--loglevel=error: keep the install log readable. EBADENGINE
  # warnings come from dev-only tooling (vite/vitest/stryker) and do not affect the
  # runtime; real errors still print.
  if ( cd "$PLUGIN_ROOT" && npm install --no-save --no-audit --no-fund --loglevel=error $VEC_DEPS && npm run --silent build ); then
    # Verify the better-sqlite3 native binding actually loads. npm install runs
    # prebuild-install as better-sqlite3's postinstall, but a source-only dir
    # (e.g. a `claude plugin update` landing without a matching prebuild, or a
    # musl/glibc mismatch) leaves the .node file absent — `require()` throws.
    # The runtime getDb() self-heal + honest "still missing" error in
    # vectorStore.ts is the backstop; this install-time check catches it now and
    # compiles the binding here, where a multi-minute build is expected, instead of
    # leaving it to the server's first start (where a synchronous rebuild blocks the
    # MCP handshake past the client's timeout).
    #
    # better-sqlite3 is an optionalDependency, so when its install script fails
    # (e.g. no prebuild for this exact Node version and the source build errors)
    # npm drops it and STILL exits 0 — the check below is the only signal.
    # The test must also open a DB: require() alone succeeds without the .node
    # file, the binding is only loaded on `new Database()`.
    BSQL_CHECK="new (require('better-sqlite3'))(':memory:').close()"
    if ( cd "$PLUGIN_ROOT" && node -e "$BSQL_CHECK" ) 2>/dev/null; then
      ok "Vector search enabled (TF-IDF + local HuggingFace embeddings via RRF)."
      note "Vector search enabled (local HuggingFace embeddings)."
    else
      warn "better-sqlite3 native binding missing — building it from source (can take a few minutes) ..."
      # `npm rebuild` uses npm's bundled node-gyp. The previous
      # `npx --no-install node-gyp rebuild` always failed: node-gyp is not a local
      # bin in the plugin's node_modules, and 2>/dev/null hid why.
      BSQL_LOG="$(mktemp "${TMPDIR:-/tmp}/aide-memoire-ai-bsql.XXXXXX")"
      if ( cd "$PLUGIN_ROOT" && npm rebuild better-sqlite3 ) >"$BSQL_LOG" 2>&1 && \
         ( cd "$PLUGIN_ROOT" && node -e "$BSQL_CHECK" ) 2>/dev/null; then
        ok "Vector search enabled (native binding built from source)."
        note "Vector search enabled (local HuggingFace embeddings)."
        rm -f "$BSQL_LOG"
      else
        tail -n 20 "$BSQL_LOG" >&2
        warn "better-sqlite3 native binding still missing (full build log: $BSQL_LOG) — plugin will run TF-IDF only."
        warn "Fix the build error above, then run: (cd \"$PLUGIN_ROOT\" && npm rebuild better-sqlite3)"
        note "Vector search unavailable — native binding missing."
      fi
    fi
  else
    warn "npm install/build failed — plugin will fall back to TF-IDF only."
  fi
else
  ok "Vector search skipped. Plugin uses TF-IDF + Ebbinghaus decay only."
  note "Vector search skipped."
fi

# --------------------------------------------------------------------------
# Step 7b — Gemini CLI extension (optional, --gemini)
# Runs after Step 7 so the copy agy makes includes the vector dependencies.
# --------------------------------------------------------------------------
step "Step 7b — Gemini CLI extension (optional)"
# 3.0 rename: a 2.x extension would load the old plugin next to this one.
if [ -d "$HOME/.gemini/extensions/total-recall" ]; then
  warn "The 2.x Gemini extension is still installed at ~/.gemini/extensions/total-recall."
  info "  Remove it with agy's uninstall command for 'total-recall', or: rm -rf ~/.gemini/extensions/total-recall"
fi
if [ "$GEMINI" -ne 1 ]; then
  ok "Gemini extension skipped. (Pass --gemini to install as a Gemini CLI extension.)"
elif ! command -v agy >/dev/null 2>&1; then
  warn "'agy' CLI not found on PATH — cannot install as an extension."
  warn "Install agy CLI first, then re-run with --gemini."
  note "Gemini extension skipped (agy CLI not on PATH)."
elif [ ! -f "$PLUGIN_ROOT/gemini-extension.json" ]; then
  warn "gemini-extension.json not found at $PLUGIN_ROOT/gemini-extension.json — skipping."
  note "Gemini extension skipped (manifest missing)."
elif [ ! -f "$PLUGIN_ROOT/hooks/hooks.gemini.json" ]; then
  warn "hooks/hooks.gemini.json not found at $PLUGIN_ROOT/hooks/hooks.gemini.json — skipping."
  note "Gemini extension skipped (hooks/hooks.gemini.json missing)."
else
  # The actual extension install command is INTERACTIVE: it prompts
  # "Do you trust the files in this folder?" even with --consent, and there
  # is no documented flag to bypass that prompt (the top-level `--skip-trust`
  # is a session flag, not an install subcommand flag). We can't pipe "y"
  # blindly — the prompt has a security policy reason. Instead, do the
  # automatable checks (idempotency) and print the exact command for the
  # user to run, with `--consent` so the SECOND prompt is auto-accepted.
  # Re-running the script is a no-op once the user has installed it.
  GEMINI_EXT_DIR="$HOME/.gemini/extensions/aide-memoire-ai"
  if [ -d "$GEMINI_EXT_DIR" ] && [ -f "$GEMINI_EXT_DIR/gemini-extension.json" ]; then
    ok "Gemini extension already installed at $GEMINI_EXT_DIR"
    note "Gemini extension already installed."
  else
    info "Run the following command to install (it will ask you to trust the folder once):"
    info "  agy plugin install $PLUGIN_ROOT"
    # Try anyway, in case a future agy CLI version adds a non-interactive
    # flag. If it succeeds, great; if it hangs on the trust prompt, the user
    # will see the message above and can run the command themselves.
    if [ "$ASSUME_YES" -ne 1 ] && [ -t 0 ]; then
      # Interactive: try with consent; if it hangs the user can Ctrl-C and
      # the script will fall through to the manual command.
      if ( cd "$PLUGIN_ROOT" && agy plugin install "$PLUGIN_ROOT" 2>&1 ); then
        ok "Installed Gemini extension from $PLUGIN_ROOT"
        note "Gemini extension installed (run 'agy' to start a session with 22 tools + hooks)."
      else
        warn "Install did not complete — run manually: agy plugin install $PLUGIN_ROOT"
        note "Gemini extension install did not complete (run manually)."
      fi
    else
      # Non-interactive: skip the attempt entirely. The user has the command.
      note "Gemini extension not yet installed — run: agy plugin install $PLUGIN_ROOT"
    fi
  fi
fi

# --------------------------------------------------------------------------
# Step 8 — Verify
# --------------------------------------------------------------------------
step "Step 8 — Verify"
if [ -f "$PLUGIN_ROOT/dist/index.js" ]; then
  ok "dist/index.js present"
else
  verify_fail "dist/index.js missing — run 'npm run build' in $PLUGIN_ROOT"
fi
if command -v claude >/dev/null 2>&1; then
  # A plugin-managed install's server is named plugin:aide-memoire-ai:aide-memoire-ai.
  if [ "$PLUGIN_MANAGED" -eq 1 ]; then MCP_NAME="plugin:aide-memoire-ai:aide-memoire-ai"; else MCP_NAME="aide-memoire-ai"; fi
  if claude_mcp get "$MCP_NAME" >/dev/null 2>&1; then
    ok "MCP server '$MCP_NAME' is registered"
  else
    verify_fail "MCP server '$MCP_NAME' not registered"
  fi
fi

# --------------------------------------------------------------------------
# Summary
# --------------------------------------------------------------------------
step "Summary"
if [ "${#SUMMARY[@]}" -eq 0 ]; then
  info "Nothing to do — installation already complete."
else
  for line in "${SUMMARY[@]}"; do info "• $line"; done
fi
info ""
if [ "${#VERIFY_FAILURES[@]}" -gt 0 ]; then
  info "Verification found ${#VERIFY_FAILURES[@]} problem(s):"
  for line in "${VERIFY_FAILURES[@]}"; do err "• $line"; done
  if [ "$STRICT" -eq 1 ]; then
    die "Install incomplete (--strict)."
  fi
  info "Re-run with --strict to make this exit non-zero (useful for unattended installs)."
fi
info "Done. Start a new Claude Code session to load the injected memory index."
