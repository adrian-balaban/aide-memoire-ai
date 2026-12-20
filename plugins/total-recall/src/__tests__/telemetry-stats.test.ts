// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

vi.hoisted(() => { process.env.HOME = '/tmp/tr-telemetry-stats-' + process.pid; });

import { appendCallEvent } from '../telemetry.js';
import { getStats } from '../tools/query.js';
import { recordCacheStats } from '../server.js';
import { TELEMETRY_DIR, CONFIG_PATH } from '../paths.js';

describe('get_stats persisted usage', () => {
  beforeEach(() => {
    fs.rmSync(TELEMETRY_DIR, { recursive: true, force: true });
    fs.rmSync(CONFIG_PATH, { force: true });
  });

  it('get_stats(period) returns persisted usage, cache counters and search precision', async () => {
    appendCallEvent({ tool: 'search_index', ms: 5, outChars: 400, ok: true, keys: ['knowledge/a'] });
    appendCallEvent({ tool: 'get_memories_by_keys', ms: 2, outChars: 100, ok: true, keys: ['knowledge/a'], fetched: true });
    appendCallEvent({ tool: '_cache', ms: 0, outChars: 0, ok: true, cache: { hits: 3, misses: 1 } });
    const s = await getStats({ period: 'today' });
    expect(s.usage.period).toBe('today');
    expect(s.usage.tools.search_index.calls).toBe(1);
    expect(s.usage.tools._cache).toBeUndefined();
    expect(s.usage.cache).toEqual({ hits: 3, misses: 1 });
    expect(s.usage.searchPrecision).toEqual({ searches: 1, used: 1, ratio: 1 });
  });

  it('get_stats() without a period keeps the old shape and defaults to 7d', async () => {
    const s = await getStats({});
    expect(s).toHaveProperty('performance');
    expect(s.usage.period).toBe('7d');
  });

  it('reports usage as disabled when telemetry is off', async () => {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify({ telemetry: false }));
    expect((await getStats({})).usage).toEqual({ period: '7d', disabled: true });
  });
});

describe('recordCacheStats', () => {
  beforeEach(() => {
    fs.rmSync(TELEMETRY_DIR, { recursive: true, force: true });
    fs.rmSync(CONFIG_PATH, { force: true });
  });

  it('writes one _cache record at shutdown', () => {
    recordCacheStats();
    const file = fs.readdirSync(TELEMETRY_DIR)[0]!;
    const rec = JSON.parse(fs.readFileSync(path.join(TELEMETRY_DIR, file), 'utf8').trim());
    expect(rec).toMatchObject({ tool: '_cache', cache: { hits: expect.any(Number), misses: expect.any(Number) } });
  });

  it('writes nothing when telemetry is off', () => {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify({ telemetry: false }));
    recordCacheStats();
    expect(fs.existsSync(TELEMETRY_DIR)).toBe(false);
  });
});
