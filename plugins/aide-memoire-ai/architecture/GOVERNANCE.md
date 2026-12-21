# Governance register — aide-memoire-ai

**Owner:** Adrian Balaban (maintainer) · **Established:** 2026-11-21 (WP-4 of applied/PLAN-ARCHITECTURE-AS-CODE-COMPLIANCE.md) · **Review record:** `architecture/REVIEW.md`

## 1. Fitness-function register

Every ADL assertion is a fitness function enforced by a test that carries its ID (`adl-coverage.test.ts` keeps the two in step). This register says, per family, who owns it, where the threshold lives, what triggers it, and what happens when it fails.

| ADL file (family) | Owner | Threshold lives in | Trigger | Data source | Remediation on failure |
|---|---|---|---|---|---|
| `structure.adl` (`TR-S*`) | maintainer | the assertions + `components.ts` sets | every push/PR (`architecture-checks.yml`) | ArchUnitTS import graph | fix the import; or revise `structure.adl` + `components.ts` together |
| `data-governance.adl` (`TR-D*`) | maintainer (org sync: same) | the assertions | every push/PR | unit + e2e sync tests | fix the code path; a deliberate policy change revises the ADL first |
| `runtime-safety.adl` (`TR-R*`) | maintainer | the assertions + `package.json` build flags (`[TR-R7]`) | every push/PR | unit tests, bundle checks | fix the code/build; never widen the rule to get green |
| `workflows.adl` (`TR-W*`) | maintainer (shutdown / org sync per GOVERNANCE §2) | the assertions | every push/PR | unit + integration + e2e tests | fix the workflow code; crash-matrix row updated in REVIEW §4 |
| `contracts.adl` (`TR-C*`) | maintainer (contracts) | the assertions + the golden schema fixture + `src/__tests__/fixtures/contracts/` (version fixtures) | every push/PR (incl. `schema-parity` integration test; TR-C13 warns only) | integration suite | fix the schema/code; additive-only changes, never silent growth |
| `capabilities.adl` (`TR-P*`) | maintainer (benchmark: same) | the assertions + `scripts/loadtest-budget.json` (`full`, `smoke`, `startup`) | every push/PR (smoke, `LT_N=250`, and startup median) + weekly schedule (full 20k) | `loadtest.ts` and `startup-bench.ts` JSON artifacts | a miss with a calibrated budget is a real regression: fix or exempt with expiry; an uncalibrated miss recalibrates first |
| `code-quality.adl` (`TR-Q*`) | maintainer | the assertions + `stryker.conf.json` + `vitest.config.ts` thresholds + `complexity-baseline.json` | every push/PR | CI runs (coverage, Stryker, source checks) | fix the code or shrink the baseline; the baseline only shrinks |
| `system.adl` (landscape) | maintainer | endpoint consistency + edge labels | every push/PR | `adl-consistency.test.ts` | declare the new edge/element or fix the drift |
| `system.adl` (quanta, `TR-A*`) | maintainer | the `# quantum` declarations (`[TR-A1]`) + the hook/server coupling (`[TR-A2]`) | every push/PR | `adl-consistency.test.ts` + `adl-repo-rules.test.ts` | add the element to its one quantum, or declare a new quantum; fix the cross-quantum import |
| `architecture-style.adl` (stressors) | maintainer | the stressor/residue format (`[TR-E1]`) | every push/PR | `stressor-residues.test.ts` | add the missing residue as a tagged assertion before merging |
| `governance.adl` (`TR-G*`) | maintainer | BACKLOG `Expiry:` lines + git tags (`[TR-G2]`) | every push/PR | `backlog-expiry.test.ts` (BACKLOG.md + `git log`) | pick up or close the expired/stale item; an expiry only moves forward |
| `structure-kata.adl` (kata sketch, `K1-*`) | maintainer | the sketch assertions | every push/PR (`architecture-checks.yml`) | `k1-structure.test.ts` | the K12 disposition is applied (REVIEW.md); a promoted rule fails under its `TR-*` ID, so fix it as that family says. A sketch-only check that fails: fix the code or retire the check in REVIEW.md |
| `code-quality-kata.adl` (kata sketch, `K2-*`) | maintainer | the sketch assertions | every push/PR (`architecture-checks.yml`) | `k2-code-quality.test.ts` | the K12 disposition is applied (REVIEW.md); a promoted rule fails under its `TR-*` ID, so fix it as that family says. A sketch-only check that fails: fix the code or retire the check in REVIEW.md |
| `contracts-kata.adl` (kata sketch, `K3-*`) | maintainer | the sketch assertions | every push/PR (`architecture-checks.yml`) | `k3-contracts.test.ts` | the K12 disposition is applied (REVIEW.md); a promoted rule fails under its `TR-*` ID, so fix it as that family says. A sketch-only check that fails: fix the code or retire the check in REVIEW.md |
| `repo-topology-kata.adl` (kata sketch, `K4-*`) | maintainer | the sketch assertions | every push/PR (`architecture-checks.yml`) | `k4-repo-topology.test.ts` | the K12 disposition is applied (REVIEW.md); a promoted rule fails under its `TR-*` ID, so fix it as that family says. A sketch-only check that fails: fix the code or retire the check in REVIEW.md |
| `write-matrix-kata.adl` (kata sketch, `K5-*`) | maintainer | the sketch assertions | every push/PR (`architecture-checks.yml`) | `k5-write-matrix.test.ts` | the K12 disposition is applied (REVIEW.md); a promoted rule fails under its `TR-*` ID, so fix it as that family says. A sketch-only check that fails: fix the code or retire the check in REVIEW.md |
| `saga-kata.adl` (kata sketch, `K6-*`) | maintainer | the sketch assertions | every push/PR (`architecture-checks.yml`) | `k6-org-sync-saga.test.ts` | the K12 disposition is applied (REVIEW.md); a promoted rule fails under its `TR-*` ID, so fix it as that family says. A sketch-only check that fails: fix the code or retire the check in REVIEW.md |
| `quanta-kata.adl` (kata sketch, `K7-*`) | maintainer | the sketch assertions | every push/PR (`architecture-checks.yml`) | `k7-quanta-coupling.test.ts` | the K12 disposition is applied (REVIEW.md); a promoted rule fails under its `TR-*` ID, so fix it as that family says. A sketch-only check that fails: fix the code or retire the check in REVIEW.md |
| `stressors-kata.adl` (kata sketch, `K8-*`) | maintainer | the sketch assertions | every push/PR (`architecture-checks.yml`) | `k8-stressors.test.ts` | the K12 disposition is applied (REVIEW.md); a promoted rule fails under its `TR-*` ID, so fix it as that family says. A sketch-only check that fails: fix the code or retire the check in REVIEW.md |
| `fitness-first-kata.adl` (kata sketch, `K9-*`) | maintainer | the sketch assertions | every push/PR (`architecture-checks.yml`) | `k9-fitness-first.test.ts` | the K12 disposition is applied (REVIEW.md); a promoted rule fails under its `TR-*` ID, so fix it as that family says. A sketch-only check that fails: fix the code or retire the check in REVIEW.md |
| `no-lost-memory-kata.adl` (kata sketch, `K10-*`) | maintainer | the sketch assertions | every push/PR (`architecture-checks.yml`) | `k10-no-lost-memory.test.ts` | the K12 disposition is applied (REVIEW.md); a promoted rule fails under its `TR-*` ID, so fix it as that family says. A sketch-only check that fails: fix the code or retire the check in REVIEW.md |
| `team-kata.adl` (kata sketch, `K11-*`) | maintainer | the sketch assertions | every push/PR (`architecture-checks.yml`) | `k11-team.test.ts` | the K12 disposition is applied (REVIEW.md); a promoted rule fails under its `TR-*` ID, so fix it as that family says. A sketch-only check that fails: fix the code or retire the check in REVIEW.md |

## 2. Named ownership

One stream-aligned maintainer owns the system end to end. Per-area owners (same person today, recorded so a second maintainer starts from clarity):

- **Shutdown (`TR-W2`)** and the crash matrix — the release owner.
- **Org sync (`TR-W5`, `TR-W9`, `TR-W10`)** — the durability owner.
- **Contracts (`TR-C*`)** — the compatibility owner.
- **Benchmark (`TR-P6`, `TR-P7`, budget file)** — the performance owner.

**Agents** are contributors with a bounded scope, never approvers: they may not approve their own exemptions, may not remove or weaken tests to make the build pass (`[TR-Q2]`, `[TR-Q4]`, `[TR-Q5]` enforce the mechanical part), and a generated fitness function ships only with a known-passing and a known-failing fixture that demonstrate it can both pass and fail. `[TR-Q17]` warns when a new agent-authored function reaches complexity 5 (`MAX_CC_AGENT`); a commit whose body says it was generated with Claude Code must carry a `Co-Authored-By: Claude` trailer (`commit-trailer-check.yml`, `scripts/check-commit-trailers.mjs`).

## 3. Dispositions for a failed assertion

1. **Fix the implementation** — the default; the architecture was right, the code drifted.
2. **Revise the architecture** — the rule was wrong or the world changed: edit the ADL *and* the enforcing test in the same change, with the reasoning recorded here or in a BACKLOG entry.
3. **Explicit, time-bounded exemption** — record it as a `DEFERRED` entry in `backlog-and-plans/BACKLOG.md` **with an Expiry date** (the legend in that file). An expired entry is a Fail at the next REVIEW pass, not an indefinite deferment.

A newly introduced pre-code objective may temporarily live as `it.fails('[TR-…] …')` (sanctioned by `docs/SPEC-DRIVEN.md`); a release-gating failure must never be parked there. REVIEW.md tracks any `it.fails` ID older than one release cycle.

## 4. Cadence

| Check class | When |
|---|---|
| Static + structural + contract + crash-safety gates (architecture tests) | every push/PR (`architecture-checks.yml`, required by `release.yml`) |
| Smoke benchmark (budget-enforced) | every push/PR (`benchmark-smoke` job) |
| Full 20k benchmark | weekly schedule + `workflow_dispatch`, before a release (RELEASE-SMOKE-TEST §10) |
| Trend metrics (QUALITY.md refresh, DORA, NDQMS) | per release, or quarterly — whichever comes first (WP-5); `npm run metrics` writes `metrics/<version>.json`, and the release notes get the diff against the previous snapshot |
| REVIEW.md pass | every release and at major architecture changes |

## 5. Governance boundary

The stable governance boundary for this repository is the `quality-gate.yml` workflow together with `architecture-checks.yml`: everything load-bearing fails in one of them, and `release.yml` publishes only a SHA on which both are green. The shipped spec-driven MCP tools (`validate_architecture`, `index_architecture`) expose the same governance model to users' own repositories — the tool is its own dogfood.

## 6. Reevaluation triggers

Reopen the architecture conversation when any of these changes — not on a calendar: the deployment model (a second deployable, a hosted variant), vault scale (multi-GB vaults, a server DB), the maintainer count, a second consumer of the MCP tools or the org memory format, or a new release channel. The N/A register in PLAN §2 lists what each trigger reopens.
