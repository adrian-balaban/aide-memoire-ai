# ♊ aide-memoire-ai — Gemini/Antigravity working notes

This plugin runs in Gemini/Antigravity. The 22 tools (17 memory + 5 spec-driven architecture tools, see `../../docs/SPEC-DRIVEN.md`) are exposed as
`mcp_aide-memoire-ai_<tool>` and invoked in plain English ("recall X",
"store a memory about Y", "list memories tagged Z") — same surface as
Claude Code.

> **Install, client-compatibility, and the full gotchas list live in one place
> now.** See `../../README.md` → *Quick start* and *Supported assistants* for Gemini/Antigravity install, and `../../docs/HOW-IT-WORKS.md` → *Hooks* for the
> event renames (`PostToolUse` → `AfterTool`, `PreCompact` → `PreCompress`),
> and `CLAUDE.md` → *Key Gotchas* for the tag-routing / author /
> duplicates / date-filter / frontmatter rules that apply to *both* clients.
> The notes below are only the Gemini/Antigravity-specific deltas not covered there.

## 🔀 Gemini/Antigravity-specific deltas

- **Tool namespace:** `mcp_aide-memoire-ai_<tool>` (single underscore). The full
  matcher is wired in `hooks/hooks.gemini.json`.
- **Event renames:** Gemini/Antigravity's `AfterTool` / `PreCompress` map to Claude Code's
  `PostToolUse` / `PreCompact`. Both hook manifests (`hooks/hooks.json` and
  `hooks/hooks.gemini.json`) must stay in sync — see `CLAUDE.md` → Hooks and `hooks-parity.test.ts`.
- **No `Skill` tool in Gemini/Antigravity.** The Claude-specific skills
  (`memory-workflow`, `spec-driven-workflow`) ship in `skills/` but are **not loadable** in Gemini/Antigravity —
  Gemini/Antigravity silently drops them. If a task needs the retrieval tree or the
  "memorize more proactively" loop, or the spec-driven loop, ask the user to paste the `SKILL.md`
  body and proceed as a one-shot knowledge injection.
- **Spec-driven hooks are wired but silent.** `architecture-change.sh` runs on
  `AfterTool` (`write_file|replace`) and the SessionStart summary is built, but
  Gemini/Antigravity drops `additionalContext`, so neither reaches the model. Call
  `index_architecture` / `get_architecture_context` yourself after editing
  an `.adl` file.
- **Install:** `./install.sh --gemini` runs `agy plugin install <plugin-root>`,
  which registers the server from `gemini-extension.json` and the hooks from
  `hooks/hooks.gemini.json`. The hooks' side effects (org sync, index cache,
  PreCompress capture) run; their `additionalContext` is dropped, so read the
  index from the `aide-memoire-ai://index` resource or call `search_index`.
