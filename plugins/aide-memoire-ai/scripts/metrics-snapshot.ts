// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
/**
 * Trend metrics (WP-5 / P7). Two modes, both advisory (exit 0):
 *
 *   npm run metrics            write ../../metrics/<version>.json from what is on disk
 *   npm run metrics -- --diff  print a Markdown table of the fields that changed between the
 *                              two newest committed snapshots (empty output when fewer than two)
 *
 * Inputs that need a long run are read only if a previous step produced them, else the field is null:
 *   coverage/coverage-summary.json   after `npm run test:coverage`
 *   reports/mutation/mutation.json   after a Stryker run with the json reporter
 *   LT_RESULT_JSON, STARTUP_RESULT_JSON   result files of loadtest.ts and startup-bench.ts
 * Not computed here: abstractness/instability/distance (docs/QUALITY.md "Components"); the
 * component entry holds only the number of production files per component.
 */
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { measureComplexity } from '../src/__tests__/architecture/complexity.js';
import { COMPONENT_FILES } from '../src/__tests__/architecture/components.js';

const PLUGIN = fileURLToPath(new URL('..', import.meta.url));
const REPO = path.resolve(PLUGIN, '../..');
const METRICS_DIR = path.join(REPO, 'metrics');
const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/;

export type Snapshot = Record<string, unknown>;
export interface Change { field: string; before: unknown; after: unknown }

function flatten(value: unknown, prefix = ''): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      for (const [fk, fv] of flatten(v, prefix ? `${prefix}.${k}` : k)) out.set(fk, fv);
    }
  } else {
    out.set(prefix, value);
  }
  return out;
}

export function diffSnapshots(before: Snapshot, after: Snapshot): Change[] {
  const a = flatten(before);
  const b = flatten(after);
  const fields = [...new Set([...a.keys(), ...b.keys()])].sort();
  return fields
    .filter((f) => JSON.stringify(a.get(f) ?? null) !== JSON.stringify(b.get(f) ?? null))
    .map((field) => ({ field, before: a.get(field) ?? null, after: b.get(field) ?? null }));
}

export function diffMarkdown(changes: Change[]): string {
  if (changes.length === 0) return '';
  const cell = (v: unknown) => `\`${JSON.stringify(v)}\``;
  return ['| Field | Before | After |', '|---|---|---|', ...changes.map((c) => `| ${c.field} | ${cell(c.before)} | ${cell(c.after)} |`)].join('\n');
}

function semverKey(v: string): number[] {
  const m = SEMVER.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

export function bySemver(a: string, b: string): number {
  const x = semverKey(a);
  const y = semverKey(b);
  return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!;
}

function readJson(file: string | undefined): any {
  if (!file) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function dora(): { releases: number; meanDaysBetween: number | null } | null {
  try {
    const tags = git('tag', '--list', 'v*').split('\n').filter((t) => /^v\d+\.\d+\.\d+$/.test(t)).sort(bySemver);
    const times = tags.map((t) => Number(git('log', '-1', '--format=%ct', t)));
    const gaps = times.slice(1).map((t, i) => (t - times[i]!) / 86400);
    const mean = gaps.length ? gaps.reduce((s, g) => s + g, 0) / gaps.length : null;
    return { releases: tags.length, meanDaysBetween: mean === null ? null : Number(mean.toFixed(2)) };
  } catch {
    return null;
  }
}

function components(): Record<string, number> {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== '__tests__') walk(p); }
      else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) files.push(path.relative(PLUGIN, p).split(path.sep).join('/'));
    }
  };
  walk(path.join(PLUGIN, 'src'));
  return Object.fromEntries(Object.entries(COMPONENT_FILES).map(([name, re]) => [name, files.filter((f) => re.test(f)).length]));
}

function coverage(): Snapshot | null {
  const total = readJson(path.join(PLUGIN, 'coverage', 'coverage-summary.json'))?.total;
  if (!total) return null;
  return { statements: total.statements.pct, branches: total.branches.pct, functions: total.functions.pct, lines: total.lines.pct };
}

// Stryker's own formula: Killed and Timeout are detected; Survived and NoCoverage are not;
// Ignored, CompileError and RuntimeError mutants are left out of the total.
export function scoreFromReport(report: { files?: Record<string, { mutants: { status: string }[] }> } | null): number | null {
  if (!report?.files) return null;
  let detected = 0;
  let total = 0;
  for (const f of Object.values(report.files)) {
    for (const m of f.mutants) {
      if (['Ignored', 'CompileError', 'RuntimeError'].includes(m.status)) continue;
      total++;
      if (['Killed', 'Timeout'].includes(m.status)) detected++;
    }
  }
  return total ? Number(((detected / total) * 100).toFixed(2)) : null;
}

function mutationScore(): number | null {
  return scoreFromReport(readJson(path.join(PLUGIN, 'reports', 'mutation', 'mutation.json')));
}

export function takeSnapshot(): Snapshot {
  const version = readJson(path.join(PLUGIN, 'package.json')).version as string;
  const fns = measureComplexity(PLUGIN).sort((a, b) => b.cc - a.cc);
  let commit: string | null = null;
  try { commit = git('rev-parse', '--short', 'HEAD'); } catch { /* not a git checkout */ }
  const loadtest = readJson(process.env.LT_RESULT_JSON);
  const startup = readJson(process.env.STARTUP_RESULT_JSON);
  return {
    version,
    commit,
    date: new Date().toISOString().slice(0, 10),
    coverage: coverage(),
    mutationScore: mutationScore(),
    complexity: { functions: fns.length, atOrAbove10: fns.filter((f) => f.cc >= 10).length, top10: fns.slice(0, 10).map((f) => ({ key: f.key, cc: f.cc })) },
    components: components(),
    dora: dora(),
    startupMs: startup?.startup_median_ms ?? null,
    // lt_n is per vault; the benchmark fills a personal and an org vault, so `memories` is twice that.
    loadtest: loadtest
      ? { store_writes_per_sec: loadtest.store_writes_per_sec, recall_p95_ms: loadtest.recall_p95_ms, lt_n: loadtest.lt_n, memories: loadtest.lt_n * 2 }
      : null,
  };
}

function committedSnapshots(): Snapshot[] {
  if (!fs.existsSync(METRICS_DIR)) return [];
  return fs.readdirSync(METRICS_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJson(path.join(METRICS_DIR, f)) as Snapshot)
    .filter((s) => s && typeof s.version === 'string')
    .sort((a, b) => bySemver(a.version as string, b.version as string));
}

function main(): void {
  if (process.argv.includes('--diff')) {
    const all = committedSnapshots();
    if (all.length >= 2) {
      const md = diffMarkdown(diffSnapshots(all[all.length - 2]!, all[all.length - 1]!));
      if (md) console.log(md);
    }
    return;
  }
  const snap = takeSnapshot();
  fs.mkdirSync(METRICS_DIR, { recursive: true });
  const file = path.join(METRICS_DIR, `${snap.version}.json`);
  fs.writeFileSync(file, JSON.stringify(snap, null, 2) + '\n');
  console.log(`wrote ${path.relative(REPO, file)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
