# 🧠 aide-memoire-ai

[![CI](https://github.com/adrian-balaban/aide-memoire-ai/actions/workflows/quality-gate.yml/badge.svg?branch=main)](https://github.com/adrian-balaban/aide-memoire-ai/actions/workflows/quality-gate.yml) [![Release](https://img.shields.io/github/v/release/adrian-balaban/aide-memoire-ai)](https://github.com/adrian-balaban/aide-memoire-ai/releases) [![License: AGPL-3.0-or-later](https://img.shields.io/github/license/adrian-balaban/aide-memoire-ai)](LICENSE)

**Your AI assistant forgets everything at the end of each session. This plugin fixes that.**

Persistent, searchable memory for AI coding assistants. **Supported and tested:** Claude Code and Google Antigravity/Gemini. **Implemented, not yet tested:** any other client that speaks the Model Context Protocol (MCP), such as GitHub Copilot agent mode. Memories are plain Markdown files on your disk that you can read, edit, grep and version with git, or open as an [Obsidian](docs/HOW-IT-WORKS.md#-obsidian) vault. Edits made by hand show up after a new session in Claude Code, or after a restart or `rebuild_index` in other assistants.

🇬🇧 English · [🇷🇴 Romanian](README-ro.md)

- **What you get:** your assistant can save what you tell it ("remember that…"), find it again in any later session, and update or forget it. In Claude Code it also sees an index of its memories at the start of every session and saves 0–3 lessons on its own before the context is compacted and when the session ends.
- **Where it lives:** `~/.aide-memoire-ai/`, one `.md` file per memory, one vault for all your projects. No external server or account to manage. Memories you tag `org` can go to a shared Git repo (optional), after a privacy filter that blocks secrets, card and IBAN numbers, formatted phone numbers and email addresses outside your allowed domains. It matches patterns only: names, addresses and national ID numbers are not caught (see [Privacy](#privacy-what-leaves-your-machine)).
- **Cost:** free and open source (AGPL-3.0-or-later from 2.0.0; earlier versions MIT). The plugin is ~1–2 MB; the default profile downloads a local multilingual model on first use (449 MB; 87 MB for the English-only one; `--no-vector` skips it).

![Session loop](docs/diagrams/session-loop-en.svg)

## Origin

aide-memoire-ai is an independent project written from scratch. Its basic design — Markdown memories, an MCP server, hooks at session start and before compaction, personal and org memories in a shared GitHub repository — and its first name, total-recall, were inspired by an internal plugin the author contributed to on a client project. No code, documentation, configuration or data from that project is part of aide-memoire-ai. Renamed from total-recall to aide-memoire-ai in 3.0.0.

## At a glance

- **License:** AGPL-3.0-or-later, free (versions up to 1.10.0 are MIT). **Maintainer:** one person, [Adrian Balaban](https://github.com/adrian-balaban), best-effort — issues welcome; outside pull requests wait for the CLA ([CONTRIBUTING](CONTRIBUTING.md)). There is no SLA and no release schedule is promised; only the latest release gets fixes ([SECURITY](SECURITY.md)).
- **Maturity:** tagged releases since August 2026. Latest measured baseline (v2.0.0): 1,095 unit tests (plus 162 architecture checks and 26 integration tests), 97% coverage, 86% mutation score across 19 modules. Releases build on GitHub Actions from `main` after the test gate and are published to the `release` branch; the plugin is **not signed** (only the npx launcher has npm provenance).
- **Files stay local** by default. The model provider sees what the assistant reads, and Claude Code sends the last 1 MiB of the transcript to `claude -p` for automatic capture (the session-end part can be switched off with `TR_SESSION_END_EXTRACT=0`; the part before compaction cannot yet). The only other outbound traffic is package and model downloads at setup (Complete profile) and, if you opt in, your own team's git repo.
- **Team vault risk:** anyone with push access to the team repo can edit any memory, and nothing is reviewed before it goes live ([details](#team-setup-org-vault)). Team sync is automatic in Claude Code and Gemini/Antigravity; on other assistants set `"orgSync": "server"` so the server pushes, and pull teammates' memories by hand.
- **The index fits the session-start limit:** it lists keys only (`indexLineFormat: "compact"`, or `"full"` for title/tags/category) and stops at `indexCharBudget` characters (default 7,000, about 1.8k tokens; about 80 keys with typical slug-length keys); `indexMaxEntries` (default 300) still caps the count. No-prune memories go first, then the most important, then the newest; the rest stay findable through search.
- **Spec-driven tools (on by default; aimed at architects and dev/test leads):** link decisions to requirement IDs, and report any tagged rule in your ADL files (ADL = plain-text architecture rules) whose `[ID]` appears in no test file. This is a text match: your tests are not run, and a disabled test still counts. Five of the 22 tools, about 1,400–1,600 tokens of definitions per session. Not using ADL files? Ignore them, or set `"specDriven": {"enabled": false}` in `~/.aide-memoire-ai/config.json`. [Spec-driven work](docs/SPEC-DRIVEN.md).

Full numbers: [Quality metrics](docs/QUALITY.md) · [Limits](#limits) below.

## Quick start

**You need:** Node.js 22+, git, the `claude` CLI for Claude Code, and Linux, macOS or Windows with Git Bash (plus a Windows `node.exe` on PATH; Node installed only inside WSL does not count). Run `install.sh` in Git Bash, not PowerShell. The npx launcher looks for Git Bash itself, but on a machine with WSL it may pick WSL's bash instead. The maintainer has not tested on Windows.

### From source / fork

`git clone https://github.com/adrian-balaban/aide-memoire-ai.git && cd aide-memoire-ai && ./install.sh` builds the plugin from your clone and installs it, instead of fetching the marketplace's `release` build. For forks and code on `main` ahead of the last release: [INSTALL.md § Install from a local clone](plugins/aide-memoire-ai/INSTALL.md#-install-from-a-local-clone-build-it-yourself).

### Claude Code

**One command instead of steps 1 and 2:** `npx @adrian-balaban/aide-memoire-ai` adds the marketplace, installs the plugin and runs the setup script; it accepts the same flags as `install.sh` (`-y`, `--strict`, `--no-vector`, `--vscode`, `--org-repo …`). Use the scoped name: the unscoped `aide-memoire-ai` on npm is an unrelated tool. The npm package holds only this launcher; the plugin itself still comes from this repository's `release` branch. Then continue at step 3.

1. Type these in the Claude Code chat (or run `claude plugin …` in a terminal). Use the full ID, because other plugins share the name:

   ```text
   /plugin marketplace add adrian-balaban/aide-memoire-ai
   /plugin install aide-memoire-ai@my-claude-plugins
   ```

2. In a terminal (on Windows: Git Bash), run the setup script once. It creates the vaults, registers the MCP server and builds the index, and asks for the profile (**complete**, the default, adds local semantic search; **minimal**, or `--no-vector`, is text search only) and whether to add a team vault (default no). `-y` accepts both defaults; put it after the closing quote. For unattended installs add `--strict` (see [Fleet and unattended installs](plugins/aide-memoire-ai/INSTALL.md#-fleet-and-unattended-installs)). The command finds the latest cached plugin version:

   ```bash
   bash "$(ls -d ~/.claude/plugins/cache/my-claude-plugins/aide-memoire-ai/*/ | sort -V | tail -1)install.sh"
   ```

3. Tell Claude to use aide-memoire-ai instead of its built-in `MEMORY.md` files. Add this to `~/.claude/CLAUDE.md` (create the file if it doesn't exist. On Linux and macOS, `~` is your home folder, so `mkdir -p ~/.claude && nano ~/.claude/CLAUDE.md` creates and opens it, with any editor. On Windows `~` is `C:\Users\<you>`):

   ```markdown
   ## Memory

   Use aide-memoire-ai exclusively for all memories, in every project.

   - Store via `store_memory` / `update_memory`; recall via `search_index` / `recall_memory` / `get_memories_by_keys`. Tools are namespaced `mcp__plugin_aide-memoire-ai_aide-memoire-ai__*` — use that prefix in CLAUDE.md permission allowlists.
   - NEVER use the harness file-based memory (`memory/`, `MEMORY.md`) or `.remember/`.
   - If aide-memoire-ai is unavailable, tell me and skip persisting — do not silently fall back.
   ```

   This step is required: without it, Claude Code keeps using its own file-based memory alongside aide-memoire-ai; remove the block to undo. If you also run the official `remember` plugin, disable it: both do the same job.

4. Restart Claude Code (`/exit`, then `claude`; approve the aide-memoire-ai tools when asked) and check it works: say _"remember that this project uses Gradle 8 and JUnit 5"_. A new file appears in a subfolder of `~/.aide-memoire-ai/personal-vault/`. In a new session, ask _"what build tool does this project use?"_. Then ask the assistant to call `get_stats`: it lists totals and recent errors, and whether semantic search is on. If the tools are missing, run `/mcp` and look for `aide-memoire-ai`.

### Other assistants

Gemini/Antigravity, VS Code, Codex, Cursor, Windsurf, Claude Desktop. INSTALL.md has steps for Gemini/Antigravity, VS Code and Codex, plus Windows notes and every flag: [INSTALL.md](plugins/aide-memoire-ai/INSTALL.md). For the other clients, use the block below.

<details>
<summary>Any MCP client: the short version</summary>

```bash
git clone --depth 1 -b release https://github.com/adrian-balaban/aide-memoire-ai.git ~/aide-memoire-ai-plugin
cd ~/aide-memoire-ai-plugin/plugins/aide-memoire-ai && ./install.sh -y
```

Without the `claude` CLI the script warns that it skipped MCP registration: that is expected (for VS Code, add `--vscode`). Then register the server in your client's MCP configuration (command `bash`, argument the absolute path of `scripts/start-server.sh`), for example in the `mcpServers` format:

```json
{
  "mcpServers": {
    "aide-memoire-ai": {
      "command": "bash",
      "args": [
        "/home/you/aide-memoire-ai-plugin/plugins/aide-memoire-ai/scripts/start-server.sh"
      ]
    }
  }
}
```

For Codex, the same command and argument go in `~/.codex/config.toml`. Add the `## Memory` instructions from step 3 above to the assistant's instruction file. Without hooks, the assistant reads the `aide-memoire-ai://index` resource and the `memory-workflow` prompt instead of an injected index. To check it works, ask the assistant to call `get_stats`.

</details>

## Daily use

| You say                                                  | What happens                                                                                                             | Tool                              |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| _"remember that we chose PostgreSQL because of JSONB"_   | A memory is written to `~/.aide-memoire-ai/personal-vault/`                                                                 | `store_memory`                    |
| _"remember for the team that we deploy to eu-central-1"_ | Tagged `org`, filtered and pushed to the team repo                                                                       | `store_memory`                    |
| _"what did we decide about the database?"_               | The assistant searches and reads the matching memories                                                                   | `search_index`, `recall_memory`   |
| _"that memory is outdated, update it"_ / _"delete it"_   | The file is edited or deleted                                                                                            | `update_memory`, `delete_memory`  |
| nothing (Claude Code)                                    | 0–3 lessons from the session are saved before compaction and when the session ends (opt out: `TR_SESSION_END_EXTRACT=0`) | `PreCompact` / `SessionEnd` hooks |

All projects share one vault. Name the project in the memory ("in the billing service, …") to keep projects apart in search results.

## Your data

Each memory is one Markdown file with a small YAML header:

```markdown
---
title: "Prefer PostgreSQL for relational data"
tags: [architecture, database]
importanceScore: 0.8
updated: 2026-06-15T14:30:00Z
---

## Executive Summary

Prefer PostgreSQL over MySQL for new projects because of JSONB support…
```

`## Executive Summary` is the part the assistant reads first; it says why the memory matters.

| Kind        | Files                                                                | If lost                                                                                                                                                                                       |
| ----------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Source**  | the `.md` files in `~/.aide-memoire-ai/personal-vault/`                 | gone, unless you restore them from the vault's local git repo                                                                                                                                 |
| **Derived** | `index.json`, `invertedIndex.json`, `.index-cache.txt`, `vectors.db` | rebuilt from the `.md` files (access counts reset; `.index-cache.txt` only at session start, in Claude Code and Gemini). The org `index.json` in the team repo is not rebuilt: leave it alone |

Export is plain JSON (`export_memories`). It comes back in the assistant's answer, so it passes through the model's context, and it leaves out access counts, confirmations, flags and archived versions ([Export format](docs/TOOLS.md#export-format)). For a backup, copy `personal-vault/` and `config.json` from `~/.aide-memoire-ai/`; the vault's local git repo sits on the same disk, so it is not a backup by itself. To move to another machine: install, copy those two into `~/.aide-memoire-ai/`, re-run the setup script, then ask for _"rebuild the index"_. Org memories come back from the team repo.

## Languages

Text search works in any language written in the Latin alphabet, with most accents ignored, as long as the question and the memory use the same words; it cannot see other scripts. Optional semantic search (on by default in the "complete" profile) supports cross-language matching across the 50+ languages covered by the default model, including Cyrillic, Greek, Arabic, Chinese and Japanese: since 1.6.8 it is multilingual.

English only? A smaller model (87 MB vs. 449 MB) is one config line: [How it works → Languages](docs/HOW-IT-WORKS.md#languages).

## Supported assistants

| Assistant                                                      | Tools | Index at session start                                     | Automatic capture                                                      | Team sync                                      | Tested |
| -------------------------------------------------------------- | ----- | ---------------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------- | ------ |
| **Claude Code**                                                | ✅    | ✅                                                         | ✅                                                                     | ✅ automatic                                   | ✅     |
| **Gemini/Antigravity** (`--gemini`, needs the `agy` CLI; semantic search may be missing, see [INSTALL.md](plugins/aide-memoire-ai/INSTALL.md#geminiantigravity))       | ✅    | ⚠️ through the instruction file (Gemini drops hook output) | ⚠️ only if the `claude` CLI is installed (capture then runs on Claude) | ✅ automatic                                   | ✅     |
| **VS Code, Copilot** (`--vscode`)                              | ✅    | ⚠️ through the instruction file                            | ❌ use the `extract-session-learnings` prompt                          | ⚠️ push with `orgSync: "server"`, pull by hand | ❌     |
| **Codex, Cursor, Windsurf, Claude Desktop, other MCP clients** | ✅    | ⚠️ through the instruction file                            | ❌ use the `extract-session-learnings` prompt                          | ⚠️ push with `orgSync: "server"`, pull by hand | ❌     |

All 22 tools work everywhere. "Through the instruction file" means you add the `## Memory` block from step 3 to your assistant's own instruction file, and the assistant then reads `aide-memoire-ai://index` or calls `search_index` as it says. **Tested** means the install was run end to end. The maintainer had no Cursor, Windsurf, Claude Desktop, VS Code/Copilot or Windows machine to test on, so those rows are untested: the server was checked over stdio (`initialize`, `tools/list`, `get_stats`), and the client config shown is the standard `mcpServers` form. Reports are welcome.

## How it's built

- Flat Markdown files are the source of truth; every index is derived and rebuilt from them.
- A stdio MCP server (TypeScript) plus lifecycle hooks; it starts in about 0.15 s (median 140 ms on a GitHub runner, [Quality](docs/QUALITY.md)).
- Search is TF-IDF with a forgetting curve, optionally fused with local vectors. No LLM call is in the search path.
- The privacy filter fails closed before anything is pushed.
- C4 diagrams and invariants: [Architecture](plugins/aide-memoire-ai/ARCHITECTURE.md).

## Privacy: what leaves your machine

- **The files stay local.** The personal vault is never pushed anywhere; its local git repo blocks pushes. The files are not encrypted: use full-disk encryption and restrict file permissions on the machine.
- **Automatic capture reads what the session read** (web pages, tool output) and saves its lessons without review. They appear in later sessions in every project, so check them now and then with _"list my recent memories"_.
- **The model sees what it reads:** the index, recalled memories and, in Claude Code, the last 1 MiB of the transcript (sent to `claude -p` for automatic capture; see [At a glance](#at-a-glance) for what can be switched off).
- **Other network calls:** the semantic model downloads from Hugging Face once (kept in `~/.aide-memoire-ai/models/`); after a plugin update the server installs the vector search packages from npm (turn off with `autoInstallVectorDeps: false`); the team vault uses git. No telemetry.
- **Only `org`-tagged memories are shared**, and only after the privacy filter passes. The assistant chooses the tag, and a tagged memory is pushed without asking. The filter fails closed: if it cannot check a memory, nothing is pushed. It catches patterns, not meaning: internal host names, client names, business facts, names, addresses and national ID numbers get through, so don't tag those `org`.
- **Teammates' memories reach your model.** Their entries in the index are marked as reference data, not instructions; full memories you recall are not, and `orgInjection` does not cover them. That lowers the prompt-injection risk but does not remove it: give push access only to people you trust, or set `orgInjection` to `titles` or `off`. See [SECURITY.md](SECURITY.md) and [known vulnerabilities](VULNERABILITIES.md).
- **Stopping is painless.** Your memories stay as `.md` files you keep (`export_memories` also gives you JSON, with fewer fields). To uninstall in Claude Code: `claude plugin uninstall aide-memoire-ai@my-claude-plugins` (memories stay in `~/.aide-memoire-ai/`). Also remove the `## Memory` block from `~/.claude/CLAUDE.md`; delete `~/.aide-memoire-ai/` to remove all data. To erase one memory completely, follow [Erasing a memory](SECURITY.md#erasing-a-memory).

### Data protection facts

| Question | Answer |
|---|---|
| Is personal data in scope? | Yes. A memory can hold names and client details, so you decide what you save. |
| Where it lives | On your disk in `~/.aide-memoire-ai/`. The team git repo holds only `org` memories. |
| Who receives data | Your model provider: what the assistant reads, and in Claude Code the last 1 MiB of the transcript for automatic capture. On Gemini/Antigravity, automatic capture also sends the transcript to Claude through `claude -p` when the `claude` CLI is installed. The team git host for `org` memories. Hugging Face and package hosts receive download requests (your IP address and user agent), not memory content. The maintainer receives nothing: there is no telemetry and no server. |
| Retention | Nothing expires automatically. A deleted memory stays in git history and `.superseded/` until erased ([runbook](SECURITY.md#erasing-a-memory)). Retention of the local logs is not documented. |
| Encryption | None by the plugin. Use full-disk encryption. |
| Transfers | Set by your model provider, git host and Hugging Face. The plugin sends nothing else. Check their terms. |

## Team setup (org vault)

**Access control is weak: anyone with push access to the team repo can edit or impersonate any memory, and nothing is reviewed before it goes live for the whole team.** Treat it like a shared wiki.

In short: create a private Git repo with a `knowledge` branch (no required pull requests), then each teammate re-runs the setup script with `--org-repo <url> --allowed-email-domain <domain>`. From then on, memories tagged `org` sync automatically in Claude Code and Gemini/Antigravity; on other assistants set `"orgSync": "server"` so the server pushes them, and pull by hand. Steps, check and rollout checklist: [INSTALL.md → Org vault](plugins/aide-memoire-ai/INSTALL.md#-org-vault-team-memory).

Start solo and add the team later: `install.sh` is safe to re-run. Settings (`orgBranch`, `orgSync`, `allowedEmailDomains`, `orgInjection`, vault paths): [How it works → Configuration](docs/HOW-IT-WORKS.md#configuration).

## Upgrade, backup and troubleshooting

- **Upgrade (Claude Code):** `claude plugin update aide-memoire-ai@my-claude-plugins`, restart, then run the setup script again (an update does not run it).
- **Other assistants:** upgrade and uninstall steps are in [INSTALL.md → Install without Claude Code](plugins/aide-memoire-ai/INSTALL.md#-install-without-claude-code).
- **Restore a memory:** in Claude Code and Gemini the personal vault is committed to its local git repo at the end of each session: `git -C ~/.aide-memoire-ai/personal-vault log`, `git restore` what you need, then ask for _"rebuild the index"_ (`rebuild_index`). With other assistants, commit the vault yourself. Archived versions (`.superseded/`) and `vectors.db` are not in that repo.
- **Something looks off:** `get_stats` shows recent errors and whether semantic search is on. In Claude Code, the session start warns when team pushes or automatic capture keep failing. If semantic search is off after an update, run `npm rebuild better-sqlite3` in the plugin folder.

## Limits

- **The injected index is capped at `indexCharBudget` characters and `indexMaxEntries` entries** (defaults 7,000 and 300; `0` = no cap; cost in [At a glance](#at-a-glance)). Clean up with `prune_memories`: it lists candidates and deletes nothing.
- **Text search reads the title, the tags and the first 500 characters** of each memory, not the whole body. Put the key fact first.
- **Several sessions at once** write separate files (one per memory), but a memory stored in one can be missing from another's search until it restarts ([details](docs/HOW-IT-WORKS.md)).
- **Nothing is deleted automatically.** The forgetting curve only ranks results. A deleted memory stays in the vault's local git history and in `.superseded/`.
- **Automatic capture** runs only where the `claude` CLI is installed, and only the session-end part can be switched off (`TR_SESSION_END_EXTRACT=0`).
- **Retrieval quality is not yet measured** against an evaluation set; it is on the [backlog](backlog-and-plans/BACKLOG.md).

## License

From version 2.0.0, aide-memoire-ai is licensed under the [GNU Affero General Public License v3.0 or later](LICENSE) (AGPL-3.0-or-later). Versions up to and including 1.10.0, and every commit made before the relicensing, remain under the [MIT License (Expat)](https://directory.fsf.org/wiki/License:Expat). The MCP server runs locally over stdio. The AGPL network clause applies if you run a modified version as a network service.

Third-party components:

- **npm dependencies** are MIT, ISC, BSD-2/3-Clause, Apache-2.0, 0BSD, or dual-licensed (MIT/Apache, MIT/WTFPL, CC0), with one exception: `@img/sharp-libvips-*` (LGPL-3.0-or-later), a native library pulled in through `@huggingface/transformers` → `sharp`. It is used unmodified, and the LGPL terms apply to it.
- **Hugging Face models** are downloaded by you on first use. They are not part of this repository and are not covered by the AGPL:
  - `Xenova/paraphrase-multilingual-MiniLM-L12-v2` (default): the Xenova conversion declares no license of its own; the upstream model `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` is Apache-2.0.
  - `Xenova/all-MiniLM-L6-v2` (English-only option): Apache-2.0.

Contributions will require a signed Contributor License Agreement, set up before the first external pull request is accepted; see [CONTRIBUTING.md](CONTRIBUTING.md).

## More

- [How it works](docs/HOW-IT-WORKS.md): storage, frontmatter fields, configuration, search and the forgetting curve, hooks, Obsidian
- [The 22 tools](docs/TOOLS.md) and the export format
- [Spec-driven work and ADL](docs/SPEC-DRIVEN.md): link decisions to requirements and architecture rules to tests, with a five-minute walkthrough
- [Architecture](plugins/aide-memoire-ai/ARCHITECTURE.md): C4 diagrams, data model, write path
- [Quality metrics](docs/QUALITY.md): tests, mutation score, complexity, coupling, delivery, scale
- [Similar projects](docs/COMPARISON.md) · [Security](SECURITY.md) · [Known vulnerabilities](VULNERABILITIES.md) · [Threat model](docs/THREAT-MODEL.md) · [Install guide](plugins/aide-memoire-ai/INSTALL.md)
