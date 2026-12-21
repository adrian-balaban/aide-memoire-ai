// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect } from 'vitest';

// Node rejects a NUL in argv, so the CLI cannot reach this guard; it is tested directly.
// @ts-expect-error — .mjs sibling script, no types
import { hasNulByte } from '../../scripts/sync-org-memory.mjs';

describe('sync-org-memory NUL-byte guard (Rejecting suspicious org key)', () => {
  it('flags a key with an embedded NUL byte', () => {
    expect(hasNulByte('architecture/a\0b')).toBe(true);
    expect(hasNulByte('\0')).toBe(true);
  });
  it('lets a clean key through', () => {
    expect(hasNulByte('architecture/clean-key')).toBe(false);
    expect(hasNulByte('')).toBe(false);
  });
  it('treats a non-string as not containing a NUL', () => {
    expect(hasNulByte(undefined)).toBe(false);
  });
});
