// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect } from 'vitest';
// @ts-expect-error — .mjs sibling script, no types
import { missingTrailer } from '../../scripts/check-commit-trailers.mjs';

describe('agent commit trailers', () => {
  it('known-pass: an agent commit with the trailer and a human commit both pass', () => {
    const commits = [
      { sha: 'a1', body: 'feat: x\n\nGenerated with [Claude Code]\n\nCo-Authored-By: Claude Haiku 5.5 <noreply@anthropic.com>' },
      { sha: 'b2', body: 'fix: plain human change' },
    ];
    expect(missingTrailer(commits)).toEqual([]);
  });

  it('known-fail: a body that says Generated with Claude Code but has no trailer is named', () => {
    const commits = [{ sha: 'c3', body: 'feat: y\n\nGenerated with [Claude Code]' }];
    expect(missingTrailer(commits)).toEqual(['c3']);
  });
});
