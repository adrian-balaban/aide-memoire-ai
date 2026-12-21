// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
// Old on-disk and on-wire shapes must still read under the current code: memory files, the
// SessionStart hook envelope, and the org index. One folder per shape under fixtures/contracts/.
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseFrontmatter } from '../frontmatter.js';
// @ts-expect-error — .mjs sibling script, no types
import { unwrapOrgIndex } from '../../scripts/sync-org-memory.mjs';

const ROOT = path.resolve(__dirname, 'fixtures/contracts');
const versions = fs.readdirSync(ROOT).filter((d) => /^v\d/.test(d)).sort();
const read = (v: string, f: string) => fs.readFileSync(path.join(ROOT, v, f), 'utf8');

describe('[TR-C6] [TR-C5] every released shape is still read', () => {
  it('has at least two versions to compare', () => {
    expect(versions.length).toBeGreaterThanOrEqual(2);
  });

  for (const v of versions) {
    it(`[TR-C6] reads ${v} memory.md without error`, () => {
      const fm = parseFrontmatter(read(v, 'memory.md'));
      expect(typeof fm.data.title).toBe('string');
      expect(fm.content).toContain('## Executive Summary');
    });

    it(`[TR-C6] reads ${v} org-index.json`, () => {
      const entries = unwrapOrgIndex(JSON.parse(read(v, 'org-index.json')));
      expect(entries && typeof entries).toBe('object');
      expect(Object.keys(entries).length).toBeGreaterThan(0);
    });

    it(`[TR-C5] ${v} hook envelope carries hookEventName and additionalContext`, () => {
      const env = JSON.parse(read(v, 'hook-envelope.json'));
      expect(env.hookSpecificOutput.hookEventName).toBe('SessionStart');
      expect(typeof env.hookSpecificOutput.additionalContext).toBe('string');
    });
  }

  it('[TR-C6] known-fail: a memory with broken YAML falls back to the raw value instead of throwing', () => {
    const broken = '---\ntitle: [unclosed\n---\n\n## Executive Summary\n\nbody\n';
    let fm: ReturnType<typeof parseFrontmatter> | undefined;
    expect(() => { fm = parseFrontmatter(broken); }).not.toThrow();
    expect(fm!.data.title).toBe('[unclosed');
  });
});
