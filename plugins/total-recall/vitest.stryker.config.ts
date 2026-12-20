// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { defineConfig } from 'vitest/config';
import baseConfig from './vitest.config.ts';

// Stryker-only vitest config. The mutation audit targets unit logic across all
// source modules. Server-boot tests (index.test.ts, index-stdin-end.test.ts)
// and env-sensitive e2e / flush / load-error tests that rely on import-order +
// HOME-isolation are excluded — Stryker's instrumented runner perturbs module
// init order (e.g. the A3 org-vault guard test reads a stale loadConfig mtime
// cache). integration/** and sync-org-memory.e2e.test.ts are also excluded.
// coverageAnalysis: perTest ensures only tests covering a mutated line are
// re-run for that mutant, so excluded tests add zero coverage to their targets.
export default defineConfig({
  ...baseConfig,
  test: {
    ...(baseConfig.test as object),
    // Explicit allow-list of unit test files covering the mutated source files.
    // Server-boot / e2e / integration tests are excluded to keep the dry-run
    // stable under Stryker's instrumented runner.
    include: [
      'src/__tests__/contract-fixtures.test.ts',
      'src/__tests__/ebbinghaus.test.ts',
      'src/__tests__/tfidf-search.test.ts',
      'src/__tests__/rrf.test.ts',
      'src/__tests__/recall.test.ts',
      'src/__tests__/persistence.test.ts',
      'src/__tests__/persistence-readonly-flush.test.ts',
      'src/__tests__/persistence-loadmemindex-error.test.ts',
      'src/__tests__/persistence-access.test.ts',
      'src/__tests__/persistence-hardening.test.ts',
      'src/__tests__/atomic-write.test.ts',
      'src/__tests__/vectorStore.test.ts',
      'src/__tests__/vectorStore-reupsert.test.ts',
      'src/__tests__/vectorStore-getVectors.test.ts',
      'src/__tests__/vectorStore-selfheal.test.ts',
      'src/__tests__/vectorStore-autoinstall.test.ts',
      'src/__tests__/vectorStore-meta.test.ts',
      'src/__tests__/vectorStore-rebuild.test.ts',
      'src/__tests__/dates.test.ts',
      'src/__tests__/frontmatter.test.ts',
      'src/__tests__/frontmatter.property.test.ts',
      'src/__tests__/paths.test.ts',
      'src/__tests__/auto-reconcile.test.ts',
      'src/__tests__/journal.test.ts',
      'src/__tests__/vault-scan.test.ts',
      'src/__tests__/vault-scan-reconcile.test.ts',
      'src/__tests__/index-cache.test.ts',
      'src/__tests__/vector-model-switch.test.ts',
      'src/__tests__/state.test.ts',
      'src/__tests__/lru-cache.test.ts',
      'src/__tests__/errors.test.ts',
      'src/__tests__/embeddings.test.ts',
      'src/__tests__/bulk.test.ts',
      'src/__tests__/confirm.test.ts',
      'src/__tests__/mutate.test.ts',
      'src/__tests__/privacy-routing.test.ts',
      'src/__tests__/query.test.ts',
      'src/__tests__/rebuild-index-reembed.test.ts',
      'src/__tests__/rerank.test.ts',
      'src/__tests__/reserved-keys.test.ts',
      'src/__tests__/spec-architecture.test.ts',
      'src/__tests__/spec-edges.test.ts',
      'src/__tests__/spec-fields.test.ts',
      'src/__tests__/spec-guardrails.test.ts',
      'src/__tests__/tfidf-multilingual.test.ts',
      'src/__tests__/vault-scan-realbase.test.ts',
      'src/__tests__/registry-redaction.test.ts',
      'src/__tests__/registry-observer.test.ts',
      'src/__tests__/telemetry.test.ts',
      'src/__tests__/telemetry-stats.test.ts',
      'src/__tests__/phase-c.test.ts',
      'src/__tests__/org-sync.test.ts',
      'src/__tests__/atomic-write-src.test.ts',
      'src/__tests__/paths-values.test.ts',
      'src/__tests__/embeddings-behaviour.test.ts',
    ],
    // Coverage analysis is driven by Stryker (perTest); disable vitest's own
    // coverage thresholds so the dry-run doesn't fail on the reduced file set.
    coverage: { enabled: false },
    // Pin the reporter. Vitest's DEFAULT reporter set auto-adds `github-actions`
    // when GITHUB_ACTIONS=true, which appends a "Vitest Test Report" block to
    // $GITHUB_STEP_SUMMARY on every run. Stryker runs vitest once per mutant
    // (hundreds of times), so the job summary filled up with reports whose ❌
    // means "mutant killed" — the SUCCESS case — making a green job read as
    // broken. Setting `reporters` explicitly replaces the defaults, so the
    // github-actions reporter is never added. Do not remove.
    reporters: ['dot'],
  },
});