// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
// Runs before every test file. An explicit data dir in the environment wins over HOME
// (rule 1 of scripts/data-dir.mjs), so a developer shell that exports one would point
// the suite's temp-HOME tests at the real data dir. Tests that need it set it themselves.
delete process.env.AIDE_MEMOIRE_AI_DIR;
delete process.env.AIDE_MEMOIRE_AI_DIR_STATE;
delete process.env.TOTAL_RECALL_DIR;
