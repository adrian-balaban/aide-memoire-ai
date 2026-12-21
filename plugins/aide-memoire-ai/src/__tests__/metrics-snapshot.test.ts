// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect } from 'vitest';
// @ts-expect-error — scripts/ sits outside the typechecked src tree
import { diffSnapshots, diffMarkdown, bySemver, scoreFromReport } from '../../scripts/metrics-snapshot.ts';

describe('metrics snapshot diff', () => {
  it('known-pass: a synthetic pair diffs to the changed fields only', () => {
    const before = { version: '1.9.1', coverage: { lines: 97.9, branches: 90.9 }, startupMs: 99 };
    const after = { version: '1.10.0', coverage: { lines: 98.7, branches: 90.9 }, startupMs: 99 };
    expect(diffSnapshots(before, after)).toEqual([
      { field: 'coverage.lines', before: 97.9, after: 98.7 },
      { field: 'version', before: '1.9.1', after: '1.10.0' },
    ]);
  });

  it('known-fail: identical snapshots give an empty diff and no table', () => {
    const snap = { version: '1.10.0', coverage: { lines: 98.7 }, mutationScore: null };
    expect(diffSnapshots(snap, { ...snap })).toEqual([]);
    expect(diffMarkdown(diffSnapshots(snap, { ...snap }))).toBe('');
  });

  it('renders a Markdown table and orders versions by semver, not as text', () => {
    expect(diffMarkdown([{ field: 'startupMs', before: 99, after: 110 }])).toBe(
      '| Field | Before | After |\n|---|---|---|\n| startupMs | `99` | `110` |');
    expect(['1.10.0', '1.9.1', '1.2.0'].sort(bySemver)).toEqual(['1.2.0', '1.9.1', '1.10.0']);
  });

  it('scores mutants the way Stryker does: runtime errors, compile errors and ignored mutants do not count', () => {
    const mutants = [
      ...Array(6).fill({ status: 'Killed' }), { status: 'Timeout' },
      { status: 'Survived' }, { status: 'NoCoverage' },
      { status: 'RuntimeError' }, { status: 'CompileError' }, { status: 'Ignored' },
    ];
    expect(scoreFromReport({ files: { 'a.ts': { mutants } } })).toBe(77.78); // 7 detected of 9 counted
    expect(scoreFromReport({ files: {} })).toBeNull();
    expect(scoreFromReport(null)).toBeNull();
  });
});
