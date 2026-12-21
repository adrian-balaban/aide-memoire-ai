# Post-release smoke test — aide-memoire-ai

Manual checklist to run after `claude plugin update aide-memoire-ai@my-claude-plugins` picks up a
new version. CI (`quality-gate.yml` and `architecture-checks.yml`) already proves the code is
correct in isolation; this catches packaging/runtime regressions that no unit test can
see — a missing `.mcp.json` server, a stale plugin cache, a broken native
binding — because those only surface in a real installed plugin, in a real
Claude Code session, talking to the real filesystem.

Run this after every release, not just hardening ones.

---

## 0. Before updating

- [ ] Note current version: `claude plugin list` or check `~/.claude/plugins/cache/.../aide-memoire-ai/<old-version>/`
- [ ] Note current `claude mcp list` output (should show `aide-memoire-ai` connected)
- [ ] If testing org sync, note `~/.aide-memoire-ai/org/.sync.log` tail and `.sync-ok` timestamp

## 1. Update + restart

- [ ] `claude plugin update aide-memoire-ai@my-claude-plugins` (or `/plugin` → update)
- [ ] Fully restart Claude Code (not just a new session — the MCP server process must respawn)
- [ ] Confirm new version: `claude plugin list` shows the expected version

## 2. MCP server actually started (the 1.2.0–1.3.1 regression class)

- [ ] `claude mcp list` shows `aide-memoire-ai` as **connected**, not missing
- [ ] This session has the 22 aide-memoire-ai tools available (not just the SessionStart-injected index)
- [ ] `~/.claude.json` / plugin cache: `plugins/aide-memoire-ai/.mcp.json` declares `mcpServers.aide-memoire-ai` as stdio pointing at `${CLAUDE_PLUGIN_ROOT}/dist/index.js`

## 3. SessionStart injection

- [ ] New session shows the "aide-memoire-ai vX.Y.Z active" banner with the **correct** version (not a stale cached one)
- [ ] Memory index is injected and non-empty (assuming vault has memories)

## 4. Core tool round-trip

- [ ] `store_memory` a throwaway personal memory (clear title, e.g. `smoke-test-<timestamp>`)
- [ ] `search_index` or `recall_memory` finds it (a `journal` throwaway is hidden by default: store it in another category such as `knowledge`, or pass `excludeJournal: false`)
- [ ] `get_memories_by_keys` returns it with full content
- [ ] `update_memory` changes its content; re-fetch confirms the change
- [ ] `delete_memory` removes it; confirm it's gone from `list_memories` and from disk (`~/.aide-memoire-ai/personal-vault/`)

## 5. Vector / embedding path

- [ ] `get_stats` reports `vector.enabled: true` (or check `depsPresent`)
- [ ] Store a memory, wait a few seconds, confirm no error in `get_stats.recentErrors` about embedding/sqlite-vec
- [ ] Fresh plugin-cache version dir: confirm the `better-sqlite3` self-heal. If it fails, `recentErrors` should say the binding is still missing and name `npm rebuild better-sqlite3`; do not trust npm's exit code alone. Fresh version dir with no `node_modules`: within a few minutes of the first start the server installs the vector deps itself (`autoInstallVectorDeps`, default on) and `get_stats.vector.enabled` turns true without a restart; if it fails, `recentErrors` names the cause and `vector.hint` the manual command.
- [ ] **Cross-language semantic search.** Store an English-only throwaway, then call `rerank_memories` with a Romanian query for the same idea plus 2–3 unrelated keys; repeat reversed. The correct match's cosine score should be clearly separated (for example, 0.5+ versus <0.25). Delete the throwaway. Skip only if `get_stats.vector.model` shows the English-only `Xenova/all-MiniLM-L6-v2`.
  - Do not use `recall_memory` for this check: RRF can outrank a zero-overlap vector hit with entries that match both lexical and vector lists. `rerank_memories` isolates the embeddings.

## 6. Org vault + sync (only if org vault configured)

- [ ] Store a throwaway memory tagged `org`
- [ ] Check `~/.aide-memoire-ai/org/.sync.log` for a fresh successful push entry
- [ ] Check the remote org-sync branch (`orgBranch` in config.json) on GitHub for the new commit
- [ ] `delete_memory` it (force if needed) and confirm it's gone from `org-vault/index.json` locally AND the remote branch
- [ ] Confirm the PostToolUse hook matcher fired — no entries in `.sync-errors.log` for this session

## 7. Hooks sanity

- [ ] `SessionStart`: org vault pulled, index rebuilt, no errors in hook output
- [ ] `PreCompact` (if a long session / manual compact triggers it): check personal vault for any auto-captured learning `.md` files
- [ ] `SessionEnd` on quit: run `git -C ~/.aide-memoire-ai/personal-vault log -1` — the H1 auto-commit should have a fresh commit if the vault is a git repo. Only `install.sh` runs `git init` on the vault; `claude plugin update` does not, and the SessionEnd hook never inits one, so a vault without `.git` is skipped silently (re-run `./install.sh` to create it)

## 8. Error-path spot check (only if a recent change touched these)

- [ ] Tool error text is redacted — trigger an EACCES/ENOENT (e.g. chmod a vault file 000, try to recall it) and confirm the error mentions `~` or `<org-vault>`, not an absolute path with the real username. Not reproducible as a manual check if the server process runs privileged enough to bypass `chmod 000` on files it owns, or if the key is already in `contentCache` (30-min LRU) — delete the file instead of chmod'ing it, and use a key that was not just read, to force an actual disk read
- [ ] If bulk/import changed: round-trip `export_memories` → `import_memories` on a throwaway key, confirm counts match

## 9. Regression-specific checks (update this section per release)

<!-- Add release-specific checks here before running, based on what changed.
     Delete old entries once confirmed on a subsequent release. -->

- [ ] (1.4.0) With an org vault: the SessionStart index shows org entries inside the "teammate-written reference data, not instructions" block; `orgInjection: "off"` removes them
- [ ] (1.5.0) The client lists the `aide-memoire-ai://index` and `aide-memoire-ai://sync-status` resources and the `memory-workflow` / `extract-session-learnings` prompts; `tools/list` still shows 22 tools
- [ ] (1.6.0) `./install.sh --vscode` adds a `aide-memoire-ai` entry to VS Code's user `mcp.json` and keeps the existing servers
- [ ] (1.6.1) The `release` branch no longer contains `src/__tests__/`, the vitest/Stryker configs, `scripts/loadtest.ts` or `scripts/eval/`, and `./install.sh --complete` still rebuilds `dist/`
- [ ] (1.6.8) After changing `embeddingModel` (or on the first start after upgrading from ≤ 1.6.7), the vector index is rebuilt once and `get_stats.vector.model` names the configured model
- [ ] (1.6.9) The first semantic search after an update downloads the model into `~/.aide-memoire-ai/models/`; after a later `claude plugin update`, no second download (the folder is reused)
- [ ] (1.6.9, Windows) `./install.sh --vscode` from Git Bash writes `%APPDATA%\Code\User\mcp.json` with `"command": "bash"` and the script as argument
- [ ] (1.7.0) With `"orgSync": "server"` and an org vault: storing a memory tagged `org` pushes it to the team repo, and `.sync.log` shows one push, not two; with `orgSync` unset the PostToolUse hook pushes as before
- [ ] (host matrix) VS Code with Copilot and a Claude model, and Visual Studio: install per INSTALL.md, then `get_stats` and a store/recall round trip. **Not run: no client available.** Record the result here when someone does
- [ ] (1.8.0) With more memories than `indexMaxEntries` (set it to 3 to try): the SessionStart index lists 3 memories, the first line shows the real total, the last line says how many are not listed, and `search_index` finds one of them
- [ ] (1.8.0) After a PreCompact, `~/.aide-memoire-ai/.extract.log` ends with `outcome=wrote` or `outcome=nothing`, not `cli-error` (the nested `claude -p` now runs with `--tools ""`)
- [ ] (local-install channel, `HOME=$(mktemp -d)`, a clean clone with no `node_modules`/`dist`) See [PLAN-LOCAL-INSTALL-FINAL.md § Step 9](backlog-and-plans/applied/PLAN-LOCAL-INSTALL-FINAL.md#step-9--end-to-end-smoke) for the full checklist. Short form:
  - `./install.sh -y --no-vector` exits 0; `claude plugin list` shows `aide-memoire-ai@aide-memoire-ai-local` enabled
  - the `installPath` from `installed_plugins.json` has all 6 `dist/` artifacts. Whether it also holds a `node_modules` is not pinned down: 1.9.1 showed ~650 MB of it (devDependencies included) with `--no-vector`, but none with the complete profile. Record what you see; the staging dir never receives the clone's `node_modules`
  - re-run with no changes → "unchanged", no `uninstall`; a trivial edit under `src/` → re-run rebuilds and the cache's `dist/index.js` is the new one
  - complete profile (no `--no-vector`): vector deps land in the staging dir `~/.aide-memoire-ai/local-marketplace/plugins/aide-memoire-ai/node_modules`, which is where Claude Code runs the plugin from (`bin/local.mjs`). The clone also gets a `node_modules` from the local build, and the plugin cache copy has none (1.9.1)
  - marketplace already installed + `--local` → stop with the switch-channel command; `--force` → proceeds, installing both side by side (1.9.1 prints no warning for this; the reverse direction stops the same way)
  - without `claude`: exits 0, vaults + index created, no MCP registered unless `--vscode`/`--gemini` was passed
  - documented uninstall (both with and without `claude`) leaves `claude plugin list` clean / no orphaned VS Code `mcp.json` entry, and memories untouched
- [ ] (2.0.0) Licence: `package.json`, `plugins/aide-memoire-ai/package.json` and the installed plugin's `.claude-plugin/plugin.json` declare `AGPL-3.0-or-later`, and `LICENSE` is the GNU AGPL v3 text (not MIT). The npm page of `@adrian-balaban/aide-memoire-ai` shows the same licence, and the `v2.0.0` release notes say that earlier versions remain MIT
- [ ] (2.0.0) The `release` branch `plugins/aide-memoire-ai/package.json` is at version 2.0.0; `architecture-checks` (`.github/workflows/architecture-checks.yml`) is green on the release SHA, since it gates the release
- [ ] (2.0.0) The architecture katas and ADL files live under `plugins/aide-memoire-ai/architecture/` (also on `release`); `tools/list` still shows 22 tools
- [ ] (3.0.0) Legacy resource aliases: a stdio handshake lists `total-recall://index` and `total-recall://sync-status` next to the `aide-memoire-ai://` pair, and reading the old URI returns the same text as the new one. They are 3.x only (`// remove in 4.0` in `server.ts`); when 4.0 drops them, delete this item

## 10. Full-scale benchmark (release gate — WP-1)

- [ ] The weekly scheduled benchmark (`Actions → mutation → benchmark-full`) is green within the last 7 days — targets: ≥1000 stores/s, recall p95 <150 ms at 20k memories, TF-IDF (`capabilities.adl`, enforced via `scripts/loadtest-budget.json`)
- [ ] No scheduled run inside the window? Trigger it (`Actions → mutation → Run workflow`) and wait for `benchmark-full` to be green on the release SHA. `[TR-P6]`/`[TR-P7]` are calibrated on the CI runner, so a local run does not replace it.

### Last full run: 3.0.0 (2026-12-21)

Run by Claude Code from an installed 3.0.0 session (local-marketplace channel, `aide-memoire-ai@aide-memoire-ai-local`). §0/§1 (update + restart) were skipped because 3.0.0 was already installed.

- §2/§3: `claude mcp list` connected on `local-marketplace/plugins/aide-memoire-ai/dist/index.js`; `.mcp.json` declares the stdio server with `${CLAUDE_PLUGIN_ROOT}/dist/index.js`; banner showed v3.0.0 and the index was injected.
- §4: store → search → get → update → re-fetch → delete round trip clean; the throwaway is gone from disk.
- §5: `get_stats` reported `vector.enabled: true`, `depsPresent: true`, `storedModel` = the configured multilingual model, `recentErrors` empty. `rerank_memories` scored a Romanian query 0.55 against the English-only memory vs about 0.00 and -0.04 for the other keys (one direction only).
- §6: an `org` throwaway pushed once (one `.sync.log` entry, commit `e5d0cd5` on the remote `knowledge` branch); `delete_memory` (force) reached the remote (`e8885c9`), and the key is gone from `org-vault/index.json` and the remote tree. `.sync-errors.log` stayed at 5 lines, all from July.
- §7: the personal vault's last commit is a fresh "session snapshot"; the last `.extract.log` entry is `v3.0.0 … outcome=wrote … trigger=session-end`, which closes the open item from the 2.1.1 run. Three `outcome=cli-error` entries earlier today were all tagged v2.1.1 ("Prompt is too long"); none since.
- §8: with a memory file at `chmod 000` (key not previously read), the tool returned a generic "Failed to read memory file" with no absolute path or username (permissions restored).
- §9, verified: 1.4.0 (org block framed as untrusted data); 1.5.0 (stdio handshake: 22 tools, prompts `memory-workflow` / `extract-session-learnings`, resources `aide-memoire-ai://index` and `sync-status` plus the legacy `total-recall://` aliases); 1.6.1 (`origin/release` has no `__tests__`, vitest/Stryker configs, `loadtest.ts` or `scripts/eval/`; it keeps the data file `scripts/loadtest-budget.json`); 1.8.0 (`--tools ""` at `extract-and-store-memories.sh:118`); 2.0.0 (licence `AGPL-3.0-or-later` in the three manifests, LICENSE is the AGPL text, katas and ADL under `plugins/aide-memoire-ai/architecture/`, `release` `package.json` at 3.0.0, `architecture-checks` green on `20255f3`).
- §9, finding: `origin/release`'s `package.json` still contains dev-only `overrides`; the fix is on branch `fix/release-strip-overrides` (PR #126) and is not merged. Re-check `release` after it ships.
- §10: the scheduled `quality-gate` run of 2026-12-21 passed, including `Full-scale benchmark (20k memories, weekly)`, the smoke benchmark and the Stryker gate (numbers not compared against the targets).
- Not run: a real `claude plugin update`, the host matrix, 1.6.0, 1.6.8, 1.6.9 (no fresh model download observed; the 465 MB `models` folder is shared), 1.7.0 (`orgSync: "server"`), the Windows and VS Code items, and the local-install channel from a clean clone.

### Previous full run: 2.1.1 (2026-12-21)

Run by Claude Code from an installed 2.1.1 session. §0/§1 (update + restart) were skipped because 2.1.1 was already installed. Only the sections listed here were run; everything else is under "Not run" in the 2.0.3 entry below and was not repeated.

- §2/§3: `claude mcp list` connected on `2.1.1/dist/index.js`; `.mcp.json` declares the stdio `aide-memoire-ai` server with `${CLAUDE_PLUGIN_ROOT}/dist/index.js`; banner showed v2.1.1 and the index was injected.
- §4: store → search → get → update → re-fetch → delete round trip clean; the throwaway is gone from `list_memories` and from disk.
- §5: `get_stats` reported `vector.enabled: true`, `depsPresent: true`, `storedModel` = the configured multilingual model, `recentErrors` empty. `rerank_memories` scored a Romanian query 0.64 against the English-only memory vs 0.04 for the next key (one direction only).
- §5, 2.1.1 fresh-install (`autoInstallVectorDeps`): the installed 2.1.1 plugin copied without `node_modules` into a sandbox dir, server started over stdio with a sandbox `HOME`. At start `vector.enabled` was false (`depsPresent: false`); 15 s later it was true with no restart and `recentErrors` empty, with `better-sqlite3` and `sqlite-vec` present in the new `node_modules` (121 packages, 791 MB, devDependencies included). `tools/list` returned 22 tools.
- §6: an `org` throwaway pushed once (one `.sync.log` entry, commit `6734424` on the remote `knowledge` branch); `delete_memory` (force) reached the remote (commit `5c51c5d`), and the key is gone from `org-vault/index.json` and from disk. `.sync-errors.log` stayed at 5 lines, all from July.
- §7: the personal vault is a git repo whose last commit is a fresh "session snapshot" (SessionEnd H1); the last `.extract.log` entry is `outcome=wrote`, but it is tagged `v2.1.0` (the previous session), so the first session-end entry tagged `v2.1.1` is still to be confirmed.
- Not run: §8, §9 and §10, the host matrix, and a real `claude plugin update` from 2.1.0 (the fresh-install check simulated the missing `node_modules`, it did not go through the plugin-update path).

### Previous full run: 2.0.3 (2026-12-15)

Run by Claude Code from an installed 2.0.3 session (sandboxed `HOME` for the install and VS Code checks): sections 2–10 passed, except the items listed under "Not run". §0/§1 (update + restart) were skipped because 2.0.3 was already installed.

- §2/§3: `claude mcp list` connected on `2.0.3/dist/index.js`; banner showed v2.0.3.
- §4/§5: store → search → get → update → delete round trip clean; `rerank_memories` scored a Romanian query 0.49 against the English-only memory vs 0.13 for the next key (one direction only).
- §6: an `org` throwaway pushed once (one `.sync.log` entry, commit on the remote `knowledge` branch) and its delete reached the remote and `org-vault/index.json`; no new `.sync-errors.log` entries.
- §7: SessionStart pulled the org vault ("up-to-date") and rebuilt `.index-cache.txt`; PreCompact auto-captures exist (76 files tagged `precompact-extract`) and the last two `.extract.log` entries are `outcome=wrote`; the personal vault is a git repo whose last commit is a fresh "session snapshot" (SessionEnd H1). The final SessionEnd of *this* session was not observed.
- §8: with a memory file at `chmod 000`, the tool returned a generic "Failed to read memory file" with no absolute path or username (permissions restored).
- §9, verified: 1.4.0 (org block framed as untrusted data, `orgInjection: "off"` removes it); 1.5.0 (client lists `aide-memoire-ai://index` and `sync-status`; a stdio handshake returned 22 tools and the `memory-workflow` / `extract-session-learnings` prompts); 1.6.0 (`register-vscode-mcp.mjs` on a sandbox `mcp.json` kept the existing server, added `aide-memoire-ai`, was idempotent, and left a commented file untouched; the full `install.sh --vscode` was not run); 1.6.1 (no `__tests__`, vitest/Stryker configs, `loadtest.ts` or `scripts/eval/` on `release`; a local build rebuilt `dist/`); 1.8.0 (with `indexMaxEntries: 3` the index listed 3 of 6, the first line showed 6, the last line said 3 are not listed; `--tools ""` is in the extract script); npm (2.0.3 on the registry with a SLSA provenance attestation and `AGPL-3.0-or-later`; the pack lists LICENSE, README, `package.json`, `bin/cli.mjs` and `bin/local.mjs`; the badge itself was not viewed); npx (`--help` prints the usage, and a clean-`HOME` marketplace install via `bin/cli.mjs` installed `aide-memoire-ai@my-claude-plugins` 2.0.3); 2.0.0 (licence in the three manifests, LICENSE is the AGPL text, v2.0.0 notes say earlier versions remain MIT, katas and ADL under `plugins/aide-memoire-ai/architecture/` on `release`, `architecture-checks` green on the source SHA 0dfdd19 of release commit 167d631, which has no checks of its own).
- §9, local-install channel (clean clone, sandbox `HOME`): `./install.sh -y --no-vector` exited 0 and `aide-memoire-ai@aide-memoire-ai-local` 2.0.3 was enabled; the cache has all 6 `dist/` artifacts and a 788 MB `node_modules` (devDependencies included, as with 1.9.1); a re-run said "unchanged"; a comment-only `src/` edit rebuilds but leaves `dist/index.js` byte-identical (esbuild strips comments), while an edit that survives bundling printed "changed; refreshing (uninstall + install)" and the cache's `dist/index.js` contained it; marketplace installed + `--local` stopped with the `claude plugin uninstall …` command, `--force` installed both side by side with no warning (as in 1.9.1); without `claude` it exited 0, created the vaults and the index cache, and registered no MCP; `claude plugin uninstall` of both plugins left `claude plugin list` clean and the vaults untouched.
- §10: the scheduled `quality-gate` run of 2026-12-14 passed, including `Full-scale benchmark (20k memories, weekly)`.

Open from that run: the `.extract.log` entries tagged `v2.0.1` today (06:19, 07:49) most likely come from sessions started before the 2.0.3 release build (07:46Z); check that the next session-end entry says `v2.0.3`. There are also two `outcome=cli-error` entries from 2026-12-14 on 2.0.1, before today's `wrote` entries; not investigated.

Not run: the host matrix (VS Code / Visual Studio / Cursor / Windsurf / Claude Desktop / Gemini / Windows), tracked in `PLAN-2.0.x-AUDIT-AND-TEST-REFRESH.md` Phase 6; 1.6.8 (changing `embeddingModel`; only `storedModel` = configured model was seen); 1.6.9 (no model re-download after an update: the one `~/.aide-memoire-ai/models` folder, 465 MB, is shared by the three cached versions, but no fresh download was observed; Windows `--vscode`); 1.7.0 (`orgSync: "server"`; only the unset/hook path was seen: one push, one log entry); the `npx` check that a new session shows the memory index; the complete (vector) local-install profile and the reverse channel switch; the uninstall without `claude`; the full `install.sh --vscode`.

---

## If something fails

- MCP server missing → check `.mcp.json` wasn't emptied again (`plugin-manifest.test.ts` should have caught this in CI, but verify the installed cache dir matches what's on `release` branch)
- Vector binding issue → `npm rebuild better-sqlite3` inside the plugin's version dir, or reinstall
- Org sync silent failure → check `.sync-errors.log`, confirm `orgRepo`/`orgBranch` in config.json are still correct
- Anything else → check `get_stats.recentErrors` first; it's the one place runtime errors are supposed to surface
