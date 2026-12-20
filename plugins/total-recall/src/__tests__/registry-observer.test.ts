// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect, afterEach } from 'vitest';
import { wrapHandler, setCallObserver, type CallEvent } from '../tools/registry.js';

describe('registry call observer', () => {
  afterEach(() => setCallObserver(null));

  it('reports one event per successful call with result size', async () => {
    const seen: CallEvent[] = [];
    setCallObserver((e) => seen.push(e));
    await wrapHandler('search_index', () => [{ key: 'knowledge/a' }, { key: 'knowledge/b' }] as any)({ query: 'secret' }, undefined);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ tool: 'search_index', ok: true, keys: ['knowledge/a', 'knowledge/b'] });
    expect(seen[0]!.outChars).toBeGreaterThan(0);
    expect(seen[0]!.ms).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(seen[0])).not.toContain('secret');
  });

  it('reports failures with ok=false', async () => {
    const seen: CallEvent[] = [];
    setCallObserver((e) => seen.push(e));
    await wrapHandler('recall_memory', () => { throw new Error('boom'); })({}, undefined);
    expect(seen[0]).toMatchObject({ tool: 'recall_memory', ok: false });
  });

  it('takes fetched keys from get_memories_by_keys args and marks them fetched', async () => {
    const seen: CallEvent[] = [];
    setCallObserver((e) => seen.push(e));
    await wrapHandler('get_memories_by_keys', () => [] as any)({ keys: ['knowledge/a'] }, undefined);
    expect(seen[0]).toMatchObject({ keys: ['knowledge/a'], fetched: true });
  });

  it('recall_memory is a fetch only with full=true', async () => {
    const seen: CallEvent[] = [];
    setCallObserver((e) => seen.push(e));
    await wrapHandler('recall_memory', () => [{ key: 'knowledge/a' }] as any)({ query: 'q' }, undefined);
    await wrapHandler('recall_memory', () => [{ key: 'knowledge/a' }] as any)({ query: 'q', full: true }, undefined);
    expect(seen.map((e) => e.fetched)).toEqual([undefined, true]);
  });

  it('an observer that throws never breaks the tool call', async () => {
    setCallObserver(() => { throw new Error('disk full'); });
    const r = await wrapHandler('get_stats', () => ({ total: 1 }) as any)({}, undefined);
    expect((r as any).isError).toBeUndefined();
  });
});
