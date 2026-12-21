// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { defineConfig, configDefaults } from 'vitest/config';

// Dedicated config for ALL architecture tests (src/__tests__/architecture/**): the ADL
// gates and the kata fitness functions. The default suite excludes them
// (vitest.config.ts); this config runs them via `npm run test:architecture-checks`
// and .github/workflows/architecture-checks.yml. See backlog-and-plans/applied/PLAN-ARCHITECTURE-KATAS.md §8.2.
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['src/__tests__/setup-env.ts'],   // strips AIDE_MEMOIRE_AI_DIR / TOTAL_RECALL_DIR
    pool: 'forks',
    maxWorkers: 1,
    include: ['src/__tests__/architecture/**/*.test.ts'],
    exclude: [...configDefaults.exclude, '**/.stryker-tmp/**'],
    // The kata tests exist; a pattern that matches nothing is a broken config,
    // so it must fail instead of passing silently.
    passWithNoTests: false,
  },
});
