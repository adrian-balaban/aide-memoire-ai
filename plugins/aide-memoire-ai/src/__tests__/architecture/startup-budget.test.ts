// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
// [TR-P9]: the startup target in capabilities.adl is the number the startup benchmark enforces.
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const PLUGIN = path.resolve(__dirname, '../../..');
const read = (rel: string) => fs.readFileSync(path.join(PLUGIN, rel), 'utf8');

function startupDrift(adl: string, budgetJson: string): string[] {
  const m = adl.match(/DEFINE CONST MAX_STARTUP_MS = (\d+)/);
  if (!m) return ['MAX_STARTUP_MS is not declared in capabilities.adl'];
  const budgetMs = JSON.parse(budgetJson).profiles?.startup?.max_startup_ms;
  if (budgetMs === undefined) return ['no startup profile in the budget file'];
  return Number(m[1]) === budgetMs ? [] : [`startup ms: ADL ${m[1]}, budget ${budgetMs}`];
}

describe('[TR-P9] the ADL startup target equals the enforced budget', () => {
  it('[TR-P9] known-pass: the same number in the ADL and the budget has no drift', () => {
    expect(startupDrift('DEFINE CONST MAX_STARTUP_MS = 500\n', '{"profiles":{"startup":{"max_startup_ms":500}}}')).toEqual([]);
  });
  it('[TR-P9] known-fail: a budget of 900 against an ADL of 500 is reported as drift', () => {
    expect(startupDrift('DEFINE CONST MAX_STARTUP_MS = 500\n', '{"profiles":{"startup":{"max_startup_ms":900}}}')).toEqual([
      'startup ms: ADL 500, budget 900']);
  });
  it('[TR-P9] known-pass: on the real ADL and budget file the numbers agree', () => {
    const adl = read('architecture/adl/capabilities.adl');
    expect(adl).toMatch(/DEFINE CONST MAX_STARTUP_MS = 500/); // the constant was really read
    expect(startupDrift(adl, read('scripts/loadtest-budget.json'))).toEqual([]);
  });
});
