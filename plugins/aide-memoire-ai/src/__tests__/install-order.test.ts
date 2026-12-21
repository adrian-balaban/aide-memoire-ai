// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const installSh = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'install.sh'),
  'utf8',
);

describe('install.sh step order', () => {
  it('installs the Gemini extension after the vector dependencies', () => {
    const vector = installSh.indexOf('step "Step 7 — Vector search"');
    const gemini = installSh.indexOf('step "Step 7b — Gemini CLI extension (optional)"');
    expect(vector).toBeGreaterThan(-1);
    expect(gemini).toBeGreaterThan(vector);
  });
});
