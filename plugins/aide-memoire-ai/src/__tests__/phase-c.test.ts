// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'fs';

vi.hoisted(() => { process.env.HOME = '/tmp/tr-phase-c-' + process.pid; });

// No model load or vector DB: this file is about counters and sizes.
vi.mock('../embeddings.js', async (orig) => ({
  ...(await orig<typeof import('../embeddings.js')>()),
  embed: vi.fn(async () => null),
  isVectorAvailable: () => false,
  depsInstalled: async () => false,
}));
vi.mock('../vectorStore.js', async (orig) => ({
  ...(await orig<typeof import('../vectorStore.js')>()),
  searchVector: vi.fn(async () => []),
}));

import { storeMemory } from '../tools/store.js';
import { updateMemory } from '../tools/mutate.js';
import { getMemoriesByKeys, getStats } from '../tools/query.js';
import { searchIndex, recallMemory } from '../tools/recall.js';
import { memIndex } from '../state.js';
import { AIDE_MEMOIRE_AI_DIR, CONFIG_PATH } from '../paths.js';

const reset = () => {
  fs.rmSync(AIDE_MEMOIRE_AI_DIR, { recursive: true, force: true });
  for (const k of Object.keys(memIndex)) delete memIndex[k];
};

describe('accessCount semantics', () => {
  beforeEach(reset);
  const seed = () => storeMemory({ title: 'access alpha', content: 'alpha body text', category: 'knowledge' }).key as string;

  it('search_index does not bump accessCount', () => {
    const key = seed();
    searchIndex({ query: 'alpha' });
    expect(memIndex[key]!.accessCount).toBe(0);
  });

  it('recall_memory with the default full=false does not bump accessCount', async () => {
    const key = seed();
    await recallMemory({ query: 'alpha' });
    expect(memIndex[key]!.accessCount).toBe(0);
  });

  it('get_memories_by_keys bumps accessCount once per key', () => {
    const key = seed();
    getMemoriesByKeys({ keys: [key] });
    expect(memIndex[key]!.accessCount).toBe(1);
  });

  it('get_stats reports neverFetched = memories with accessCount 0', async () => {
    const a = seed();
    storeMemory({ title: 'access beta', content: 'beta body', category: 'knowledge' });
    getMemoriesByKeys({ keys: [a] });
    expect((await getStats({})).neverFetched).toBe(1);
  });
});

describe('oversized memories', () => {
  beforeEach(reset);

  it('store_memory warns above largeMemoryTokens (default 4000) and update_memory too', () => {
    const r = storeMemory({ title: 'big', content: 'word '.repeat(20_000), category: 'knowledge' });
    expect(r.warning).toMatch(/~\d+ tokens.*split it or keep an executive summary at the top/);
    const u = updateMemory({ key: r.key, content: 'word '.repeat(20_000) });
    expect(u.warning).toMatch(/~\d+ tokens/);
  });

  it('no warning for normal content', () => {
    expect(storeMemory({ title: 'small', content: 'short', category: 'knowledge' }).warning).toBeUndefined();
  });

  it('largeMemoryTokens in config.json moves the threshold', () => {
    fs.mkdirSync(AIDE_MEMOIRE_AI_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify({ largeMemoryTokens: 10 }));
    expect(storeMemory({ title: 'mid', content: 'word '.repeat(100), category: 'knowledge' }).warning).toBeDefined();
  });

  it('get_stats lists the 5 largest memories and counts the oversized ones', async () => {
    for (let i = 0; i < 7; i++) storeMemory({ title: `m${i}`, content: 'x '.repeat(50 * (i + 1)), category: 'knowledge' });
    storeMemory({ title: 'huge', content: 'word '.repeat(20_000), category: 'knowledge' });
    const s = await getStats({});
    expect(s.largest).toHaveLength(5);
    expect(s.largest[0]).toEqual({ key: 'knowledge/huge', tokens: expect.any(Number) });
    expect(s.largest[0].tokens).toBeGreaterThanOrEqual(s.largest[1].tokens);
    expect(s.oversized).toBe(1);
  });
});
