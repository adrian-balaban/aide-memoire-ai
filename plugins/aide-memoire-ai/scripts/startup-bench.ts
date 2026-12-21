// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
/**
 * [TR-P9] Startup time of the built MCP server: spawn dist/index.js with a throwaway HOME,
 * time from spawn to the first listTools() reply, repeat, and compare the median with the
 * `startup` profile of scripts/loadtest-budget.json (max_startup_ms × tolerance).
 *
 *   npm run build && npx tsx scripts/startup-bench.ts
 *
 * Exit 3 on a miss, like loadtest.ts. LT_RESULT_JSON (optional) receives the result.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const PLUGIN = fileURLToPath(new URL('..', import.meta.url));
const DIST = path.join(PLUGIN, 'dist', 'index.js');
const RUNS = 5;

const budget = JSON.parse(fs.readFileSync(fileURLToPath(new URL('./loadtest-budget.json', import.meta.url)), 'utf8'));
const { max_startup_ms: maxMs, tolerance } = budget.profiles.startup as { max_startup_ms: number; tolerance: number };

async function timeOnce(home: string): Promise<number> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
  env.HOME = home;
  const transport = new StdioClientTransport({ command: 'node', args: [DIST], env, stderr: 'ignore' });
  const client = new Client({ name: 'tr-startup-bench', version: '0.0.1' }, {});
  const t0 = performance.now();
  try {
    await client.connect(transport);
    await client.listTools();
    return performance.now() - t0;
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  if (!fs.existsSync(DIST)) throw new Error(`${DIST} not found: run npm run build first`);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-startup-'));
  const times: number[] = [];
  try {
    for (let i = 0; i < RUNS; i++) times.push(await timeOnce(home));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  const sorted = [...times].sort((a, b) => a - b);
  const median = sorted[Math.floor(RUNS / 2)]!;
  const limit = maxMs * tolerance;
  const pass = median <= limit;
  console.log(`startup: median ${median.toFixed(0)} ms over ${RUNS} runs (budget ${maxMs} ms × ${tolerance} = ${limit} ms): ${pass ? 'PASS' : 'MISS'}`);
  if (process.env.LT_RESULT_JSON) {
    fs.mkdirSync(path.dirname(process.env.LT_RESULT_JSON), { recursive: true });
    fs.writeFileSync(process.env.LT_RESULT_JSON, JSON.stringify({ generatedAt: new Date().toISOString(), startup_median_ms: Math.round(median), runs_ms: times.map(Math.round), budget_ms: maxMs, tolerance, pass }, null, 2) + '\n');
  }
  if (!pass) process.exitCode = 3;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
