// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
// [TR-P6]/[TR-P7] at smoke scale: run scripts/loadtest.ts (LT_N=250, TF-IDF only) in a
// throwaway HOME against the smoke budget. The full 20k run stays in quality-gate.yml benchmark-full.
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const PLUGIN = path.resolve(__dirname, '../../..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-capability-bench-'));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

interface Result { profile: string; targets: { check: string; pass: boolean }[]; targetsPass: boolean; operationalErrors: number }

function runSmoke(name: string, budgetPath?: string): { status: number | null; result: Result } {
  const home = path.join(TMP, name);
  fs.mkdirSync(home, { recursive: true });
  const out = path.join(TMP, `${name}.json`);
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/loadtest.ts'], {
    cwd: PLUGIN,
    encoding: 'utf8',
    timeout: 120_000,
    env: {
      ...process.env, HOME: home, NODE_ENV: 'test', LT_NO_VECTORS: '1',
      LT_N: '250', LT_PROFILE: 'smoke', LT_RESULT_JSON: out,
      ...(budgetPath ? { LT_BUDGET: budgetPath } : {}),
    },
  });
  return { status: r.status, result: JSON.parse(fs.readFileSync(out, 'utf8')) as Result };
}

describe('[TR-P6] [TR-P7] store rate and recall p95 hold the budget at smoke scale', () => {
  it('[TR-P6] [TR-P7] known-pass: the real smoke budget passes both targets', () => {
    const { status, result } = runSmoke('pass');
    expect(result.profile).toBe('smoke');
    expect(result.operationalErrors).toBe(0);
    expect(result.targets.map(t => [t.check, t.pass])).toEqual([['store_rate', true], ['recall_p95', true]]);
    expect(status).toBe(0);
  }, 150_000);

  it('[TR-P6] [TR-P7] known-fail: an impossible budget misses both targets and exits 3', () => {
    const budget = path.join(TMP, 'impossible-budget.json');
    fs.writeFileSync(budget, JSON.stringify({ profiles: {
      smoke: { lt_n: 250, min_store_writes_per_sec: 1e9, max_recall_p95_ms: 0.000001, tolerance: 1 },
    } }));
    const { status, result } = runSmoke('fail', budget);
    expect(result.operationalErrors).toBe(0);
    expect(result.targets.map(t => [t.check, t.pass])).toEqual([['store_rate', false], ['recall_p95', false]]);
    expect(result.targetsPass).toBe(false);
    expect(status).toBe(3);
  }, 150_000);
});
