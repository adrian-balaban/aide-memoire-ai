// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

vi.hoisted(() => { process.env.HOME = '/tmp/tr-telemetry-' + process.pid; });

import { appendCallEvent, readEvents, pruneTelemetry, monthFile, aggregate, type TelemetryEvent } from '../telemetry.js';
import { TELEMETRY_DIR } from '../paths.js';

describe('telemetry', () => {
  beforeEach(() => fs.rmSync(TELEMETRY_DIR, { recursive: true, force: true }));

  it('appends one JSON line per event into the month file', () => {
    const now = new Date('2026-12-15T10:00:00Z');
    appendCallEvent({ tool: 'search_index', ms: 12, outChars: 400, ok: true, keys: ['k/a'] }, now);
    appendCallEvent({ tool: 'get_stats', ms: 3, outChars: 80, ok: true }, now);
    const lines = fs.readFileSync(monthFile(now), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ t: '2026-12-15T10:00:00.000Z', pid: process.pid, tool: 'search_index', keys: ['k/a'] });
  });

  it('readEvents returns only events inside [from, to] and skips corrupt lines', () => {
    appendCallEvent({ tool: 'a', ms: 1, outChars: 1, ok: true }, new Date('2026-11-30T23:00:00Z'));
    appendCallEvent({ tool: 'b', ms: 1, outChars: 1, ok: true }, new Date('2026-12-15T09:00:00Z'));
    fs.appendFileSync(monthFile(new Date('2026-12-15T00:00:00Z')), 'not json\n');
    const got = readEvents(new Date('2026-12-01T00:00:00Z'), new Date('2026-12-31T23:59:59Z'));
    expect(got.map((e) => e.tool)).toEqual(['b']);
  });

  it('pruneTelemetry deletes month files older than 3 months', () => {
    fs.mkdirSync(TELEMETRY_DIR, { recursive: true });
    fs.writeFileSync(path.join(TELEMETRY_DIR, '2026-08.jsonl'), '');
    fs.writeFileSync(path.join(TELEMETRY_DIR, '2026-10.jsonl'), '');
    pruneTelemetry(new Date('2026-12-15T00:00:00Z'));
    expect(fs.readdirSync(TELEMETRY_DIR).sort()).toEqual(['2026-10.jsonl']);
  });
});

describe('telemetry aggregate', () => {
  const ev = (o: Partial<TelemetryEvent>): TelemetryEvent =>
    ({ t: '2026-12-15T10:00:00.000Z', pid: 1, tool: 'x', ms: 10, outChars: 400, ok: true, ...o });

  it('sums calls, errors, tokens and latency percentiles per tool', () => {
    const a = aggregate([
      ev({ tool: 'search_index', ms: 10, outChars: 4000 }),
      ev({ tool: 'search_index', ms: 30, outChars: 4000, ok: false }),
    ]);
    expect(a.tools.search_index).toEqual({ calls: 2, errors: 1, tokensOut: 2000, p50: 30, p95: 30 });
    expect(a.totals).toEqual({ calls: 2, errors: 1, tokensOut: 2000 });
  });

  it('search precision: used when the same pid fetches one of its keys within 10 minutes', () => {
    const a = aggregate([
      ev({ tool: 'search_index', t: '2026-12-15T10:00:00.000Z', keys: ['k/a', 'k/b'] }),
      ev({ tool: 'get_memories_by_keys', t: '2026-12-15T10:03:00.000Z', keys: ['k/b'], fetched: true }),
      ev({ tool: 'search_index', t: '2026-12-15T11:00:00.000Z', keys: ['k/c'] }),
      ev({ tool: 'get_memories_by_keys', t: '2026-12-15T11:30:00.000Z', keys: ['k/c'], fetched: true }),
      ev({ tool: 'search_index', pid: 2, t: '2026-12-15T12:00:00.000Z', keys: ['k/d'] }),
      ev({ tool: 'get_memories_by_keys', pid: 3, t: '2026-12-15T12:01:00.000Z', keys: ['k/d'], fetched: true }),
      ev({ tool: 'search_index', pid: 4, t: '2026-12-15T13:00:00.000Z', keys: ['k/e'] }),
      ev({ tool: 'recall_memory', pid: 4, t: '2026-12-15T13:01:00.000Z', keys: ['k/e'] }),
    ]);
    expect(a.searchPrecision).toEqual({ searches: 4, used: 1, ratio: 0.25 });
  });
});
