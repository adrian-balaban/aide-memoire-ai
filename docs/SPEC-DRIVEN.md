# 📐 Spec-driven work and architecture as code (ADL)

aide-memoire-ai can tie memories to a spec, and, when a project keeps its architecture in ADL files (plain-text pseudocode that names the components and states the rules between them, see [ADL in one paragraph](#adl-in-one-paragraph)), link each rule to the tests that enforce it. The ADL files stay in your repository as the source of truth. The memories hold what the files do not: why a rule exists, what was rejected, which checks failed and how they were fixed.

[← README](../README.md)

## Two levels

- **Memories only (no ADL needed).** Any memory can carry optional frontmatter fields: `system`, `artifact` (`spec`, `adl`, `adr`, `fitness-result`), `elements` (`adl:<domain>.<component>`, `assert:<ID>`), `requirements`, `sourcePath`, `sourceRev`, `status` (`proposed`, `accepted`, `superseded`, `failed`, `resolved`) and `supersedes`. `recall_memory` and `search_index` filter on `elements`, `get_related_memories` follows shared elements, and a requirement ID ties its decisions together.
- **With ADL files.** The five architecture tools index the files and connect rules, tests, decisions and failures.

## ⏱️ Five-minute walkthrough on your own project

1. **Write one ADL file**, for example `architecture/adl/structure.adl` (start from [starter.adl.template](../plugins/aide-memoire-ai/skills/spec-driven-workflow/templates/starter.adl.template)):

   ```text
   DEFINE SYSTEM Orders AS ord
       DEFINE COMPONENT Api AS api
       DEFINE COMPONENT DomainCore AS domain
   ASSERT(DomainCore HAS NO DEPENDENCY ON Api) # [ORD-S1]
   ```

   The `# [ORD-S1]` tag is the assertion ID. Give every assertion one. Each element's ID comes from its `AS` alias, not its name: `DomainCore` becomes `adl:domain`.

2. **Write a test that carries the ID.** Any framework works: any line of a test file that contains the ID **in square brackets**, `[ORD-S1]`, links that test to the assertion. The test name is the clearest place; where a name cannot hold brackets (pytest or Go function names), use a docstring, a comment, or `pytest.param(..., id="[ORD-S1]")`. `@Tag("ORD-S1")` and Playwright's `tag: '@ORD-S1'` have no brackets, so they do not match. Matching is per line, and one line may carry several IDs. The indexer looks in `*.test.*` / `*.spec.*` (JS/TS), `*Test` / `*Tests` `.java` `.kt` `.cs`, `*_test.go`, `*_test.py` and `test_*.py`. It does not look at `*IT.java`, Spock or Kotest `*Spec` files, Scala, Cucumber `.feature` files, `.sql` or `.yml`, so dbt tests and data contracts cannot be linked yet:

   ```java
   @Test
   @DisplayName("[ORD-S1] domain never depends on the api layer")
   void domainDoesNotDependOnApi() { /* an ArchUnit rule */ }
   ```

3. **Ask Claude**, in a session opened in that project:
   - _"index the architecture of this repo"_ → `index_architecture(path="/abs/path/to/repo")` stores one summary memory for the system. Re-running it updates that memory in place and writes nothing when the files have not changed. Use an absolute path (on Windows, `C:/Users/me/repo`): a relative one is resolved against the MCP server's working directory, which differs between assistants. The path is not limited to the current project: any directory the server can read is accepted. The scan reads at most 5,000 files and skips `node_modules`, `.git`, `dist`, `build` and `coverage`; add `target`, `out` or `vendor` to `specDriven.excludeDirs` if you have them.
   - _"validate the architecture"_ → `validate_architecture(path="/abs/path/to/repo")` lists any tagged assertion with no test and stores it as a `fitness-result` memory; a later pass marks it resolved. The result is `{ ok, systems: [{ system, ok, passed, failed, recorded }] }`; pass `record: false` for a dry run that stores nothing.
   - **See a failure once:** remove `[ORD-S1]` from the test, validate again (the assertion appears under `failed`), then restore the tag.
   - _"trace ORD-S1"_ → `trace(id="ORD-S1")` shows the assertion, its tests, past failures and the decisions linked to it.
   - Before you change a component: _"what do we know about the Domain component of ord?"_ → `get_architecture_context(system="ord", element="adl:domain")`. The system is named by its `AS` id (`ord`) and is a namespace, not part of the element ID. Element IDs are `adl:<alias>`, or `adl:<domain>.<alias>` when the component sits inside a `DEFINE DOMAIN`.

4. **Record decisions** as you go: _"store the decision to split Domain from Api, linked to ORD-S1"_. The `spec-driven-workflow` skill describes the whole loop (spec → requirement IDs → ADL → tagged tests → code → validation → captured decisions) and ships a [spec template](../plugins/aide-memoire-ai/skills/spec-driven-workflow/templates/spec.md).

**What `validate_architecture` checks and what it doesn't.** It checks **coverage**: every tagged assertion has at least one test file line containing its ID. That match is purely textual, so a comment or a disabled test counts too. It does not run your tests or read their results; the rules are enforced by your own tests running in your CI. Untagged assertions are skipped, an ID found in tests with no matching assertion is not reported, and results (`fitness-result` memories) go to your personal vault, so teammates do not see each other's failures. There is no CLI and no exit code: for a CI gate, copy this repository's [adl-coverage.test.ts](../plugins/aide-memoire-ai/src/__tests__/architecture/adl-coverage.test.ts) into your test suite.

## ADL in one paragraph

ADL is the notation from Neal Ford's masterclass [How to Teach Your Agents About Architecture](https://codecamp.ro/masterclasses/how-to-teach-your-agents-about-architecture-iasi-2026/) (Codecamp Iași, Romania, October 2026). It is pseudocode with no formal grammar: `DEFINE` lines name the system, domains and components; `ASSERT(…)` lines state the rules the code must keep; `DEFINE COMMUNICATION <from> TO <to> AS <style>` describes the runtime connections. An ADL file is never executed: each assertion is checked by a test written for it (a fitness function). The `# [ID]` tag is a aide-memoire-ai convention, not part of ADL. The course material is not published here; every example is from this repository.

**What the indexer reads.** Header directives (`DESCRIPTION`, `CATEGORY`, `NAMESPACE`, `TYPE`, `CAPABILITY`); `DEFINE <KIND> <Name> AS <id>`, nested by indentation (any kind: `SYSTEM`, `DOMAIN`, `COMPONENT`, `SERVICE`, `DATABASE`, …); value definitions such as `DEFINE CAPABILITY <Name> AS <text> FOR <element>` and `DEFINE CONTRACT <name> BETWEEN {A, B} AS …`; `DEFINE CONST`; `DEFINE COMMUNICATION`; `FOREACH … DO … END` blocks; and `ASSERT(…)` with an optional trailing `# [ID]`. A line it does not recognise is kept as text, never an error. An `ASSERT` without a tag is not checked.

## This repository's own ADL

aide-memoire-ai describes itself in ten ADL files under [plugins/aide-memoire-ai/architecture/adl/](../plugins/aide-memoire-ai/architecture/adl/), each assertion enforced by a tagged test (ArchUnitTS for the dependency rules). The repository's own gate, `adl-coverage.test.ts`, is stricter than the shipped `validate_architecture`: it counts an ID only in a test name (an `it(…)` call), and it also fails when a test name carries an ID that no assertion defines.

| File                                                                                      | What it governs                                                                                                  |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| [structure.adl](../plugins/aide-memoire-ai/architecture/adl/structure.adl)                   | Allowed dependencies between the modules (`[TR-S*]`)                                                             |
| [data-governance.adl](../plugins/aide-memoire-ai/architecture/adl/data-governance.adl)       | Which vault a memory lands in, and what may leave the machine (`[TR-D*]`)                                        |
| [runtime-safety.adl](../plugins/aide-memoire-ai/architecture/adl/runtime-safety.adl)         | Optional native dependencies and the stdio transport (`[TR-R*]`)                                                 |
| [workflows.adl](../plugins/aide-memoire-ai/architecture/adl/workflows.adl)                   | Asynchronous workflows and what survives a crash (`[TR-W*]`)                                                     |
| [contracts.adl](../plugins/aide-memoire-ai/architecture/adl/contracts.adl)                   | Contracts at the boundaries: strict where one release controls both ends, tolerant where it does not (`[TR-C*]`) |
| [capabilities.adl](../plugins/aide-memoire-ai/architecture/adl/capabilities.adl)             | Bounded work per tool call, and every tool call observed (`[TR-P*]`)                                             |
| [code-quality.adl](../plugins/aide-memoire-ai/architecture/adl/code-quality.adl)             | Complexity, file size, duplication, mutation gate (`[TR-Q*]`)                                                    |
| [system.adl](../plugins/aide-memoire-ai/architecture/adl/system.adl)                         | The runtime landscape: who talks to whom, and the architecture quanta (`[TR-A*]`)                                |
| [architecture-style.adl](../plugins/aide-memoire-ai/architecture/adl/architecture-style.adl) | The architecture style, the capabilities it favours, and the stressors it must survive (`[TR-E*]`)               |
| [governance.adl](../plugins/aide-memoire-ai/architecture/adl/governance.adl)                 | Deferred work does not outlive its expiry date, and an `it.fails` rule does not outlive a release (`[TR-G*]`)    |

The same folder also holds eleven `*-kata.adl` sketches from the architecture katas. They are kept as the record of how the rules above were found; each kept rule was promoted into one of the ten files with a `TR-*` ID.

### Adding a module or rule here

- **A new source file** must belong to exactly one component: add it to the matching pattern in [components.ts](../plugins/aide-memoire-ai/src/__tests__/architecture/components.ts), or the partition rule `[TR-S12]` fails.
- **A new rule** is an `ASSERT(…)` in the ADL file it belongs to, tagged with the next free ID of that file's prefix (`TR-S` structure, `TR-D` data governance, `TR-R` runtime safety, `TR-W` workflows, `TR-C` contracts, `TR-P` capabilities, `TR-Q` code quality, `TR-A` quanta in `system.adl`, `TR-E` architecture style, `TR-G` governance).
- **Its test** carries the ID in its name, `it('[TR-S15] …')`. A rule the code does not meet yet can start as `it.fails('[TR-…] …')` and be switched to `it` once the code complies.
- **A generated fitness function** ships only together with a known-passing and a known-failing fixture that demonstrate the test can both pass and fail — a checker that has never failed cannot be trusted (see `architecture/GOVERNANCE.md`).
- **A new runtime edge** in `system.adl` carries a `# edge: sync` or `# edge: async` comment on the line directly above its `DEFINE COMMUNICATION` (enforced by `adl-consistency.test.ts`); the stressor/residue list in `architecture-style.adl` is machine-checked by `[TR-E1]`.

## Org guardrails

Memories tagged `guardrail` (a reusable ADL assertion, the reason, and the incident behind it) are returned by `get_architecture_context` for every system. Store them with the `org` tag to share them with the team. Their bodies reach the model as written, not framed as teammate data (see [SECURITY.md](../SECURITY.md)), so they are only as trustworthy as the people who can push to the team repo. An org memory with `artifact: "spec"` is refused when it names a credential, a term in `orgBlockedTerms`, or a host name on a common top-level domain, so specs stay personal; the host check is a fixed list, not a guarantee.

## ⚙️ Configuration (`specDriven`)

On by default. Every key is optional. `"specDriven": {"enabled": false}` gives back the plain 17-tool behaviour.

```json
{
  "specDriven": {
    "enabled": true,
    "tools": [
      "index_architecture",
      "get_architecture_context",
      "trace",
      "get_architecture_history",
      "validate_architecture"
    ],
    "categories": ["specs", "architecture-changes"],
    "adlExtensions": [".adl"],
    "excludeDirs": ["node_modules", ".git", "dist", "build", "coverage"],
    "sessionSummary": true,
    "sessionSummaryMaxChars": 1500,
    "captureChanges": true,
    "extractDecisions": true,
    "guardrails": true,
    "orgBlockedTerms": []
  }
}
```

| Key                                        | Effect                                                                                                          |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `enabled`                                  | `false` switches everything below off: 17 tools, no extra schema fields, no extra hook output                   |
| `tools`                                    | Only the listed architecture tools are registered (`[]` for none). Read at server start: restart after a change |
| `categories`                               | Extra category folders created at start                                                                         |
| `adlExtensions`, `excludeDirs`             | What a project scan picks up and skips                                                                          |
| `sessionSummary`, `sessionSummaryMaxChars` | The architecture summary added at SessionStart, and its size                                                    |
| `captureChanges`                           | The prompt to record a change after an ADL edit                                                                 |
| `extractDecisions`                         | Ask PreCompact capture for decisions with element IDs                                                           |
| `guardrails`                               | Org guardrails in `get_architecture_context`                                                                    |
| `orgBlockedTerms`                          | Client names and other terms an org spec memory must not contain                                                |

On Gemini/Antigravity the tools and filters work, but the session summary and the change prompt are not shown, because Gemini drops hook context.

Earlier versions also read a [CALM](https://calm.finos.org/) document for the system level; that was removed in 1.3.0. Use `DEFINE COMMUNICATION` in an `.adl` file instead.
